// The connector (supabase/functions/mcp), run with Deno, from discovery to editing an app, with the person allowing
// it in a real browser (see offline-browser.test.mjs for what that needs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { buildDatabase, startServers, makeSession } from './server.mjs';
import { startCdn, chromiumOptions } from './cdn.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

const MCP = 'http://127.0.0.1:8011/mcp', CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
let db, servers, cdn, browser, page, deno, alex, key, landed;
const as = (user) => (fn, args) => db.call(fn, args, { user });
const send = (body, token = key, headers = {}) => fetch(MCP, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify(body) });
let n = 0;
const rpc = async (method, params, token) => (await (await send({ jsonrpc: '2.0', id: ++n, method, params }, token)).json());
const tool = async (name, args = {}) => { const { result } = await rpc('tools/call', { name, arguments: args }); const text = result.content[0].text; if (result.isError) throw new Error(text); try { return JSON.parse(text); } catch { return text; } };

before(async () => {
  db = await buildDatabase('potluck_connector'); alex = await db.addMember('alex');
  cdn = await startCdn();
  servers = await startServers(db, { apiPort: 54321, webPort: 8080, version: 'test1' });
  deno = spawn('deno', ['run', '--allow-net', '--allow-env', 'supabase/functions/mcp/index.ts'], { cwd: new URL('../..', import.meta.url).pathname, stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, DENO_SERVE_ADDRESS: 'tcp:127.0.0.1:8011', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_ANON_KEY: 'anon', MCP_URL: MCP, MCP_SITE: `${servers.webUrl}/` } });
  for (let i = 0; i < 600; i++) { try { await fetch(MCP); break; } catch { await new Promise((ok) => setTimeout(ok, 100)); } }
  browser = await chromium.launch(chromiumOptions);
  const context = await browser.newContext({ viewport: { width: 390, height: 800 } });
  page = await context.newPage();
  await context.route(/^https:\/\/(claude\.ai|evil\.example)\//, (r) => { landed = new URL(r.request().url()); r.fulfill({ body: 'back' }); });
});
after(async () => { await browser?.close(); deno?.kill(); await servers?.close(); await cdn?.close(); await db?.end(); });

let auth, client;
const verifier = randomBytes(32).toString('base64url'), challenge = createHash('sha256').update(verifier).digest('base64url');
const authorize = (over = {}) => `${auth.authorization_endpoint}&${new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 's 1&', resource: MCP, ...over })}`;
const redeem = async (over = {}) => { const r = await fetch(auth.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: landed.searchParams.get('code'), code_verifier: verifier, client_id: client.client_id, redirect_uri: CALLBACK, ...over }) }); return [r.status, await r.json()]; };

test('an agent finds out how to sign in, and registers', async () => {
  const no = await send({ jsonrpc: '2.0', id: 1, method: 'initialize' }, null);
  assert.equal(no.status, 401);
  const where = no.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1];
  const resource = await (await fetch(where)).json();
  assert.equal(resource.resource, MCP);
  auth = await (await fetch(`${resource.authorization_servers[0]}/.well-known/openid-configuration`)).json();
  assert.equal(auth.issuer, resource.authorization_servers[0]);
  for (const k of ['jwks_uri', 'subject_types_supported', 'id_token_signing_alg_values_supported']) assert.ok(auth[k], `${k}, which clients require at this address`);
  const reg = (uris) => fetch(auth.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude <b>', redirect_uris: uris }) });
  for (const bad of ['javascript:alert(1)', 'http://evil.example/', 'http://localhost.evil.example/', 'data:text/html,x']) assert.equal((await reg([bad])).status, 400, bad);
  client = await (await reg([CALLBACK, 'http://localhost/callback'])).json();
  assert.equal(client.token_endpoint_auth_method, 'none');
});

test('the person signs in, sees who is asking, and allows it', async () => {
  await page.goto(authorize());
  await page.waitForSelector('text=An agent wants to connect');
  assert.doesNotMatch(page.url(), /client_id/);
  await page.evaluate((s) => localStorage.setItem('sb-127-auth-token', JSON.stringify(s)), makeSession(alex, 30 * 24 * 3600));
  await page.goto(`${servers.webUrl}/?login=alex%40example.com`); // as the emailed link does, losing the request
  await page.waitForSelector('#connect');
  assert.match(await page.locator('#connect').textContent(), /Connect Claude <b>\?.*claude\.ai.*alex/s);
  await page.waitForTimeout(1500); // a sync in the background doesn't take the question away
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/9-connect.png` });
  await page.click('#allow');
  await page.waitForURL(/claude\.ai/);
  assert.equal(landed.searchParams.get('state'), 's 1&');
});

test('the code works once, only for whoever started it', async () => {
  const code = landed.searchParams.get('code');
  const again = async () => { landed = new URL(`${CALLBACK}?code=${await as(alex)('connect_agent', { name: 'x', client_id: client.client_id, redirect_uri: CALLBACK, challenge })}`); };
  for (const over of [{ code_verifier: 'wrong' }, { client_id: 'other' }, { redirect_uri: 'https://evil.example/' }]) { await again(); assert.deepEqual(await redeem(over), [400, { error: 'invalid_grant' }]); assert.equal((await redeem())[0], 400, 'and is spent'); }
  await again();
  await db.pool.query(`update app.connect_codes set expires_at = now() - interval '1 second'`);
  assert.equal((await redeem())[0], 400, 'too late');
  landed = new URL(`${CALLBACK}?code=${code}`);
  await db.pool.query('delete from app.connect_codes');
  assert.equal((await redeem())[0], 400);
  await again();
  const [status, t] = await redeem();
  assert.equal(status, 200);
  key = t.access_token;
  assert.match(key, /^pk_/);
  await assert.rejects(db.call('connect_agent', { name: 'x', client_id: 'c', redirect_uri: CALLBACK, challenge }, { key }), /Only a person/);
});

test('requests that could trick the person are refused', async () => {
  const evil = Buffer.from(JSON.stringify({ n: 'Claude', r: ['https://evil.example/'] })).toString('base64url');
  for (const over of [{ redirect_uri: 'https://evil.example/' }, { client_id: 'junk' }, { code_challenge_method: 'plain' }, { redirect_uri: 'javascript:alert(1)' }]) {
    await page.goto(authorize(over));
    await page.waitForSelector("text=That didn't work");
  }
  await page.goto(authorize({ client_id: evil, redirect_uri: 'https://evil.example/' }));
  assert.match(await page.locator('#connect').textContent(), /go to evil\.example/);
  await page.click('#deny');
  await page.waitForURL(/evil\.example/);
  assert.deepEqual([landed.searchParams.get('error'), landed.searchParams.get('code')], ['access_denied', null]);
  await page.goto(authorize({ redirect_uri: 'http://localhost:51234/callback' }));
  assert.match(await page.locator('#connect').textContent(), /an app on this computer/);
  await page.evaluate(() => localStorage.removeItem('potluck:connect'));
});

test('building and changing an app with the tools', async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal((await send({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  const { tools } = (await rpc('tools/list')).result;
  assert.ok(tools.length >= 10 && tools.every((t) => t.description && t.inputSchema.type === 'object'));
  assert.match(await tool('guide'), /Add a page/);
  assert.match(await tool('guide', { topic: 'files' }), /db\.upload/);
  const starter = await tool('guide', { topic: 'starter' });
  assert.match(starter, /<!doctype html>/i);
  assert.equal((await tool('describe')).me, 'alex');
  // The starter works as given: in a phone's width, live, with nothing to fix.
  await tool('create_table', { name: 'items', columns: [{ name: 'text', type: 'text', required: true }, { name: 'done', type: 'boolean' }] });
  await tool('insert_rows', { table_name: 'alex.items', rows: [{ text: 'Milk <b>' }] });
  const made = await tool('create_app', { name: 'Starter', code: starter.replaceAll('ME.items', 'alex.items'), description: 'x', icon: 'list-checks', reads: ['alex.items'] });
  assert.equal(made.fix, undefined);
  await page.evaluate((s) => localStorage.setItem('sb-127-auth-token', JSON.stringify(s)), makeSession(alex, 30 * 24 * 3600));
  await page.goto(made.open);
  const app = page.frameLocator('iframe');
  await app.locator('li', { hasText: 'Milk <b>' }).waitFor();
  await app.locator('input[type=text]').fill('Eggs');
  await app.locator('form button').click();
  await app.locator('li', { hasText: 'Eggs' }).waitFor();
  await app.locator('li', { hasText: 'Milk' }).locator('input').check();
  await app.locator('li', { hasText: 'Eggs' }).locator('button').click();
  await app.locator('li', { hasText: 'Eggs' }).waitFor({ state: 'detached' });
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/9-starter.png` });
  for (let i = 0; i < 40 && !(await tool('call', { function: 'check_app', args: { id: made.id } })).devices; i++) await page.waitForTimeout(200);
  const seen0 = await tool('call', { function: 'check_app', args: { id: made.id } });
  assert.deepEqual([seen0.devices, seen0.fix], [1, []]);
  await tool('create_table', { name: 'chores', columns: [{ name: 'what', type: 'text' }] });
  await tool('insert_rows', { table_name: 'alex.chores', rows: [{ what: 'Dishes' }] });
  assert.equal((await tool('query', { sql: 'select what from alex.chores' }))[0].what, 'Dishes');
  const code = ['<!doctype html>', '<h1>Chores</h1>', '<p>one</p>', '<p>two</p>', '<script>const a = "$1 \\\\1";</script>'].join('\n');
  const chores = await tool('create_app', { name: 'Chores', code, description: 'x', icon: 'broom', reads: ['alex.chores'] });
  assert.match(chores.open, new RegExp(`#/gui/${chores.id}`));
  const seen = await tool('read_app', { id: chores.id, find: 'CHORES', around: 0 });
  assert.deepEqual([seen.version, seen.found, seen.code], [1, 1, '2\t<h1>Chores</h1>']);
  assert.equal((await tool('read_app', { id: chores.id, from_line: 3, to_line: 4 })).code, '3\t<p>one</p>\n4\t<p>two</p>');
  await assert.rejects(tool('edit_app', { id: chores.id, base_version: 1, edits: [{ old: 'one', new: '1' }, { old: '<p>', new: '' }] }), /edit 2 is in the code 2 times/);
  await assert.rejects(tool('edit_app', { id: chores.id, base_version: 1, edits: [{ old: 'nope', new: '1' }] }), /0 times/);
  assert.equal((await tool('edit_app', { id: chores.id, base_version: 1, edits: [{ old: '<p>one</p>\n', new: '<p>$1 \\1 & &amp;</p>\n' }, { old: 'two', new: '2' }] })).version, 2);
  assert.equal((await as(alex)('get_gui', { id: chores.id })).code, code.replace('<p>one</p>', () => '<p>$1 \\1 & &amp;</p>').replace('two', '2'));
  await assert.rejects(tool('edit_app', { id: chores.id, base_version: 1, edits: [{ old: '2', new: '3' }] }), /at version 2, not 1/);
  const [change] = await tool('call', { function: 'recent_changes', args: { max_changes: 1 } });
  await tool('call', { function: change.undo.fn, args: change.undo.args });
  assert.equal((await as(alex)('get_gui', { id: chores.id })).code, code);
  await assert.rejects(tool('call', { function: 'move_app', args: {} }), /no function/);
  await assert.rejects(tool('call', { function: 'redeem_connect_code' }), /no function/);
  assert.equal((await rpc('nope')).error.code, -32601);
});

test('an agent reports a bug with the call that failed, and the person sees and closes it', async () => {
  await assert.rejects(tool('call', { function: 'update_row', args: { table_name: 'alex.chores', id: 'secret-value', data: {} } }));
  const r = await tool('report_bug', { title: 'update_row <b>fails</b>', details: 'Called update_row.\nExpected it to work.' });
  assert.deepEqual([r.status, r.times], ['open', 1]);
  const errors = (await tool('call', { function: 'bug_reports' }))[0].errors;
  assert.equal(errors.at(-1).what, 'call update_row');
  await page.goto(`${servers.webUrl}/#/settings`);
  const bug = page.locator('.bugs > li');
  await bug.locator('summary', { hasText: 'update_row <b>fails</b>' }).click();
  assert.match(await bug.textContent(), /for alex.*Expected it to work.*call update_row/s);
  if (process.env.SHOTS) { await page.locator('#bugs').scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.SHOTS}/bugs.png` }); }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await bug.locator('button').click();
  await page.waitForSelector('#bugs >> text=None open');
  assert.equal((await tool('call', { function: 'bug_reports', args: { status: 'fixed' } })).length, 1);
});

test('it is listed in Settings, and disconnecting it there ends it', async () => {
  await page.goto(`${servers.webUrl}/#/settings`);
  await page.waitForSelector('[data-revoke]');
  page.on('dialog', (d) => d.accept());
  await page.locator('[data-revoke]').first().click();
  await page.waitForSelector('text=No agent keys yet');
  const gone = await send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(gone.status, 401);
  assert.match(gone.headers.get('www-authenticate'), /invalid_token/);
});
