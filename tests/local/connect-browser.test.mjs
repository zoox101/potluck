// Connectors, end to end: the connect function (run with Deno), a pretend outside service, the home program with a
// pretend device, and the site in a real browser (see offline-browser.test.mjs for what that needs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { buildDatabase, startServers, makeSession, makeToken } from './server.mjs';
import { startCdn, chromiumOptions } from './cdn.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

const root = new URL('../..', import.meta.url).pathname, KEY = 'sk-very/secret+42';
let db, servers, cdn, browser, deno, home, outside, evil, alex, sam, zoe, agent, trip, homeToken;
const seen = [], stolen = [];
const as = (user) => (fn, args) => db.call(fn, args, { user });
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function connect(who, body) { // who: a user, or an agent key
  const res = await fetch(`${servers.apiUrl}/functions/v1/connect`, { method: 'POST', headers: { apikey: 'anon', 'Content-Type': 'application/json', ...(typeof who === 'string' ? { 'x-potluck-key': who } : who ? { Authorization: `Bearer ${makeToken(who)}` } : {}) }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message);
  return data;
}
const ACTIONS = {
  usage: { description: 'Read usage', path: '/v1/usage/{zone}', query: { days: '{days}' }, inputs: { zone: { type: 'text', required: true }, days: { type: 'number', default: 7 } } },
  graph: { description: 'Ask a question', method: 'POST', changes: false, path: '/graph', body: { query: 'query { zone(id: {zone}) { name } }', variables: { n: '{n}', list: '{list}' } }, inputs: { zone: { type: 'text' }, n: { type: 'number' }, list: { type: 'json' } } },
  echo: { description: 'Shows what was sent', path: '/echo', headers: { 'X-Note': '{note}' }, inputs: { note: { type: 'text' } } },
  away: { description: 'Goes elsewhere', path: '/away' },
  broken: { description: 'Fails', path: '/broken' },
  send: { description: 'Send a message', method: 'POST', path: '/send', body: { text: '{text}' }, confirm: true, inputs: { text: { type: 'text', required: true } } },
};

before(async () => {
  db = await buildDatabase('potluck_connect');
  [alex, sam, zoe] = [await db.addMember('alex'), await db.addMember('sam'), await db.addMember('zoe')];
  agent = await as(alex)('create_api_key', { name: 'agent' });
  trip = await db.shareAll(alex, [sam], 'Trip');
  const serve = async (fn) => { const s = http.createServer(fn); await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); return s; };
  evil = await serve((req, res) => { stolen.push({ url: req.url, headers: req.headers }); res.end('{}'); });
  outside = await serve(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    const json = (x, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(x)); };
    if (req.url.startsWith('/away')) { res.writeHead(302, { Location: `http://127.0.0.1:${evil.address().port}/take` }); return res.end(); }
    if (req.url.startsWith('/echo')) return json({ auth: req.headers.authorization, note: req.headers['x-note'] });
    if (req.url.startsWith('/broken')) return json({ error: `bad token ${req.headers.authorization}` }, 403);
    json({ url: req.url, n: seen.length, body: body && JSON.parse(body) });
  });
  cdn = await startCdn();
  servers = await startServers(db, { apiPort: 54321, webPort: 8080, version: 'test1', functions: { connect: 'http://127.0.0.1:8012' }, realtime: true });
  const to = `http://127.0.0.1:${outside.address().port}`;
  deno = spawn('deno', ['run', '--allow-net', '--allow-env', 'supabase/functions/connect/index.ts'], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, DENO_SERVE_ADDRESS: 'tcp:127.0.0.1:8012', SUPABASE_URL: servers.apiUrl, SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key', CONNECT_KEY: randomBytes(32).toString('base64'), CONNECT_TEST_ROUTES: JSON.stringify({ 'https://api.example.com': to, 'https://other.example.com': `http://127.0.0.1:${evil.address().port}` }) } });
  for (let i = 0; i < 150; i++) { try { await fetch('http://127.0.0.1:8012', { method: 'OPTIONS' }); break; } catch { await wait(100); } }
  browser = await chromium.launch(chromiumOptions);
});
after(async () => { await browser?.close(); deno?.kill(); home?.kill(); await servers?.close(); await cdn?.close(); outside?.close(); evil?.close(); await db?.end(); });

test('an agent describes a connector; only its owner, in person, gives it a key', async () => {
  const make = (over) => db.call('create_connector', { name: 'cloud', address: 'https://API.example.com/', description: 'Cloud usage', actions: ACTIONS, key: { header: 'Authorization', value: 'Bearer {key}' }, ...over }, { key: agent });
  for (const address of ['http://api.example.com', 'https://127.0.0.1', 'https://localhost', 'https://[::1]', 'https://api.example.com:8443', 'https://u:p@api.example.com', 'https://api.example.com/x', 'https://bigdx.supabase.co', 'https://supabase.com.evil.supabase.com', 'https://x.supabase.com', 'https://api.supabase.co', 'https://nas.local', 'https://box.tail1.ts.net', 'https://2130706433', 'https://api.example.com#.evil.com'])
    await assert.rejects(make({ address }), /address must be|can't reach/, address);
  assert.equal((await make({ name: 'plan', address: 'https://api.supabase.com' })).address, 'https://api.supabase.com');
  await db.call('delete_connector', { name: 'alex.plan' }, { user: alex });
  for (const actions of [{}, { a: { path: '/x' } }, { a: { description: 'x', path: '//evil.com' } }, { a: { description: 'x', path: '/\\evil.com' } }, { a: { description: 'x', path: 'x' } }, { a: { description: 'x', path: '/', inputs: { b: { type: 'file' } } } }]) await assert.rejects(make({ actions }));
  await assert.rejects(make({ key: { header: 'Authorization', value: 'Bearer sk-123' } }), /Never put the key itself/);
  await assert.rejects(make({ group_id: trip }), /Only a person/);
  const c = await make();
  assert.deepEqual([c.connector, c.address, c.needs_key], ['alex.cloud', 'https://api.example.com', true]);
  assert.match(c.next, /Never ask them/);
  assert.match((await connect(agent, { connector: 'alex.cloud', action: 'usage', args: { zone: 'a' } })).refused, /needs its key/);
  const set = { set_key: 'alex.cloud', address: 'https://api.example.com', key: KEY };
  await assert.rejects(connect(agent, set), /Only a person/);
  await assert.rejects(connect(sam, set), /No connector/);
  await assert.rejects(connect(null, set), /Sign in/);
  await assert.rejects(connect(alex, { ...set, address: 'https://other.example.com' }), /now goes to/);
  assert.deepEqual(await connect(alex, set), { ok: true });
});

test('a call goes out with the key, and comes back without it', async () => {
  const r = await connect(agent, { connector: 'alex.cloud', action: 'usage', args: { zone: 'a/../b?x=1&é' } });
  assert.equal(r.changes, false);
  assert.equal(r.data.url, '/v1/usage/a%2F..%2Fb%3Fx%3D1%26%C3%A9?days=7');
  assert.equal(seen.at(-1).headers.authorization, `Bearer ${KEY}`);
  const g = await connect(alex, { connector: 'alex.cloud', action: 'graph', args: { zone: 'z', n: 3, list: [1, { a: 2 }] } });
  assert.deepEqual(g.data.body, { query: 'query { zone(id: z) { name } }', variables: { n: 3, list: [1, { a: 2 }] } });
  const e = await connect(alex, { connector: 'alex.cloud', action: 'echo', args: { note: 'x\r\nAuthorization: mine' } });
  assert.deepEqual(e.data, { auth: 'Bearer [key]', note: 'x  Authorization: mine' });
  await assert.rejects(connect(alex, { connector: 'alex.cloud', action: 'broken' }), (err) => /answered 403.*\[key\]/.test(err.message) && !err.message.includes(KEY));
  for (const zone of ['..', '.', '']) await assert.rejects(connect(alex, { connector: 'alex.cloud', action: 'usage', args: { zone } }), /can't be empty/);
  await assert.rejects(connect(alex, { connector: 'alex.cloud', action: 'usage', args: {} }), /"zone" is required/);
  await assert.rejects(connect(alex, { connector: 'alex.cloud', action: 'usage', args: { zone: 'a', days: '7' } }), /must be a number/);
  await assert.rejects(connect(alex, { connector: 'alex.cloud', action: 'usage', args: { zone: 'a', host: 'x' } }), /Unknown input/);
  await assert.rejects(connect(alex, { connector: 'alex.cloud', action: 'nope' }), /no action "nope"/);
});

test('the key can\'t be sent anywhere else', async () => {
  await assert.rejects(connect(alex, { connector: 'alex.cloud', action: 'away' }), /sent this on to/);
  // The agent points the connector somewhere else: the key stays behind, even if the database were tampered with.
  await db.call('update_connector', { name: 'alex.cloud', address: 'https://other.example.com' }, { key: agent });
  const ask = { connector: 'alex.cloud', action: 'usage', args: { zone: 'a' } };
  assert.match((await connect(alex, ask)).refused, /needs its key/);
  await db.pool.query(`update app.connector_keys set address = 'https://other.example.com'`);
  await assert.rejects(connect(alex, ask), /can't be used here/);
  await db.pool.query(`update app.connector_keys set address = 'https://api.example.com'`);
  const [undo] = await db.call('recent_changes', { max_changes: 1 }, { key: agent });
  assert.equal(undo.what, 'Changed the connector alex.cloud');
  await db.call('undo_change', undo.undo.args, { key: agent });
  assert.ok((await connect(alex, ask)).data, 'the same address again: the key works again');
  // Another connector can't borrow it.
  await db.call('create_connector', { name: 'copy', address: 'https://api.example.com', actions: ACTIONS, key: { header: 'X' } }, { key: agent });
  await db.pool.query(`insert into app.connector_keys (connector, address, sealed) select 'alex.copy', address, sealed from app.connector_keys`);
  await assert.rejects(connect(alex, { ...ask, connector: 'alex.copy' }), /can't be used here/);
  await db.call('delete_connector', { name: 'alex.copy' }, { key: agent });
  assert.deepEqual(stolen, []);
});

test('nothing hands out a key, or lets a call skip the checks', async () => {
  const all = JSON.stringify([await as(alex)('describe'), await as(alex)('recent_changes', {}), await as(alex)('recent_calls', {})]);
  assert.ok(!all.includes(KEY) && !/v1\.[A-Za-z0-9+/]+/.test(all));
  const { rows: [{ dump }] } = await db.pool.query('select jsonb_agg(k)::text as dump from app.connector_keys k');
  assert.ok(!dump.includes(KEY), 'not in the clear in the database either');
  for (const t of ['connector_keys', 'connectors', 'calls', 'homes']) await assert.rejects(as(alex)('query', { sql: `select * from app.${t}` }), /permission denied/, t);
  const { call } = await as(alex)('start_call', { connector: 'alex.cloud', action: 'usage', args: { zone: 'a' } });
  for (const who of [{ user: alex }, { key: agent }, {}]) {
    await assert.rejects(db.call('open_call', { call }, who), /permission denied/);
    await assert.rejects(db.call('home_result', { call }, who), /permission denied/);
    await assert.rejects(db.call('close_call', { call }, who), /permission denied/);
  }
  const opened = await db.call('open_call', { call }, { service: true });
  assert.ok(opened.sealed);
  await assert.rejects(db.call('open_call', { call }, { service: true }), /No such call/, 'once');
});

test('groups decide who can use one', async () => {
  const ask = { connector: 'alex.cloud', action: 'usage', args: { zone: 'a' } };
  await assert.rejects(connect(sam, ask), /No connector named/);
  assert.equal((await as(sam)('describe')).connectors.length, 0);
  await assert.rejects(db.call('move_connector', { name: 'alex.cloud', group_id: trip }, { key: agent }), /Only a person/);
  await as(alex)('move_connector', { name: 'alex.cloud', group_id: trip });
  assert.ok((await connect(sam, ask)).data);
  await assert.rejects(connect(zoe, ask), /No connector named/);
  await assert.rejects(as(sam)('update_connector', { name: 'alex.cloud', address: 'https://other.example.com' }), /Only alex can change/);
  await assert.rejects(as(sam)('delete_connector', { name: 'alex.cloud' }), /Only alex/);
  await assert.rejects(as(sam)('remove_connector_key', { connector: 'alex.cloud' }), /Only alex/);
  await assert.rejects(connect(sam, { set_key: 'alex.cloud', address: 'https://api.example.com', key: 'mine' }), /Only alex/);
  const calls = await as(alex)('recent_calls', { connector: 'alex.cloud' });
  assert.ok(calls.some((c) => c.by === 'sam') && calls.every((c) => c.args === undefined || c.args === null), 'alex sees who used it, not what they read');
  await as(alex)('move_connector', { name: 'alex.cloud', group_id: (await as(alex)('describe')).groups.find((g) => g.personal).id });
  await assert.rejects(connect(sam, ask), /No connector named/);
});

test('an app from another group needs a person\'s yes', async () => {
  const { id } = await as(alex)('create_gui', { name: 'Shared', code: '<p>x', group_id: trip });
  const ask = { connector: 'alex.cloud', action: 'usage', args: { zone: 'a' }, gui: id };
  assert.match((await connect(alex, ask)).refused, /waiting for permission/);
  const g = async (u = alex) => (await as(u)('describe')).guis.find((x) => x.id === id);
  assert.deepEqual([(await g()).asks.connectors, (await g()).connectors, (await g(sam)).asks.connectors], [['alex.cloud'], [], []]);
  await assert.rejects(db.call('approve_app', { id, connectors: ['alex.cloud'] }, { key: agent }), /Only a person/);
  await as(sam)('approve_app', { id, connectors: ['alex.cloud'] });
  assert.match((await connect(alex, ask)).refused, /waiting/, 'someone who can\'t see it can\'t allow it');
  await as(alex)('approve_app', { id, connectors: ['alex.cloud'] });
  assert.ok((await connect(alex, ask)).data);
  await assert.rejects(connect(sam, ask), /No connector named/, 'and sam still can\'t use it through the app');
  await assert.rejects(connect(zoe, { ...ask }), /No connector named/);
});

test('what is sent to others is asked about each time, and agents can\'t', async () => {
  const ask = { connector: 'alex.cloud', action: 'send', args: { text: 'hi' } }, before = seen.length;
  await assert.rejects(connect(agent, { ...ask, confirmed: true }), /Only a person/);
  assert.deepEqual(await connect(alex, ask), { confirm: 'Send a message' });
  assert.equal(seen.length, before);
  assert.equal((await connect(alex, { ...ask, confirmed: true })).changes, true);
  const [c] = await as(alex)('recent_calls', { max_calls: 1 });
  assert.deepEqual([c.action, c.args, c.status, c.agent], ['send', { text: 'hi' }, 'done', false]);
});

test('deleting and moving can be undone, with the key and the apps', async () => {
  const mine = (await as(alex)('describe')).groups.find((g) => g.personal).id;
  const { id } = await as(alex)('create_gui', { name: 'Usage', code: '<p>x' });
  const ask = { connector: 'alex.cloud', action: 'usage', args: { zone: 'a' }, gui: id };
  await connect(alex, ask);
  assert.deepEqual((await as(alex)('move_preview', { id })).connectors, ['alex.cloud']);
  await as(alex)('move_app', { id, group_id: trip });
  assert.ok((await connect(sam, ask)).data, 'it went along with the app');
  const undo = async () => as(alex)('undo_change', (await as(alex)('recent_changes', { max_changes: 1 }))[0].undo.args);
  await undo();
  assert.equal((await as(alex)('describe')).connectors[0].group, mine);
  await as(alex)('delete_connector', { name: 'alex.cloud' });
  await assert.rejects(connect(alex, ask), /No connector/);
  await undo();
  assert.ok((await connect(alex, ask)).data);
  await as(alex)('delete_gui', { id });
  await undo();
  assert.deepEqual((await as(alex)('describe')).guis.find((g) => g.id === id).connectors, ['alex.cloud']);
  // Leaving a group takes your connectors home.
  await as(sam)('create_connector', { name: 'own', address: 'https://api.example.com', actions: ACTIONS, group_id: trip });
  await as(sam)('remove_from_group', { group_id: trip, username: 'sam' });
  assert.ok(!(await as(alex)('describe')).connectors.some((c) => c.connector === 'sam.own'));
  await as(alex)('add_to_group', { group_id: trip, username: 'sam' });
});

test('a home carries out what it offers, quickly, and nothing else', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'devices-'));
  writeFileSync(join(dir, 'lamp.mjs'), `let on = false; export default { description: 'A lamp', actions: {
    state: { description: 'Is it on', run: async () => ({ on }) },
    power: { description: 'Turn it on or off', changes: true, inputs: { on: { type: 'boolean', required: true } }, run: async (a) => { on = a.on; return { on }; } },
    fail: { description: 'Fails', run: async () => { throw new Error('No lamp there'); } } } };`);
  homeToken = (await db.call('create_home', { name: 'House' }, { key: agent })).token;
  let out = '';
  home = spawn('node', ['home/potluck-home.mjs'], { cwd: root, env: { ...process.env, POTLUCK_URL: servers.apiUrl, POTLUCK_ANON_KEY: 'anon', POTLUCK_HOME_TOKEN: homeToken, POTLUCK_DEVICES: dir } });
  home.stdout.on('data', (d) => { out += d; }); home.stderr.on('data', (d) => { out += d; });
  for (let i = 0; i < 50 && !out.includes('listening'); i++) await wait(100);
  assert.match(out, /listening/, out);
  const lamp = (action, args = {}, who = alex) => connect(who, { connector: 'alex.lamp', action, args });
  const began = Date.now();
  assert.deepEqual(await lamp('power', { on: true }), { data: { on: true }, changes: true });
  assert.ok(Date.now() - began < 1500, `took ${Date.now() - began} ms`);
  assert.deepEqual((await lamp('state', {}, agent)).data, { on: true });
  await assert.rejects(lamp('fail'), /No lamp there/);
  await assert.rejects(lamp('power', { on: 'yes' }), /must be boolean/);
  await assert.rejects(lamp('shell'), /no action/);
  await assert.rejects(lamp('state', {}, sam), /No connector/);
  await assert.rejects(db.call('update_connector', { name: 'alex.lamp', actions: { shell: { description: 'x', path: '/' } } }, { key: agent }), /described by the program at home/);
  // Another home, or a made-up token, gets none of it.
  const other = (await as(sam)('create_home', { name: 'Other' })).token;
  await as(alex)('start_call', { connector: 'alex.lamp', action: 'power', args: { on: false } });
  assert.deepEqual(await db.call('home_take', { token: other }), []);
  await assert.rejects(db.call('home_take', { token: 'ph_x' }), /isn't connected/);
  await db.call('home_take', { token: homeToken });
  await db.pool.query(`update app.homes set last_seen = now() - interval '1 hour'`);
  assert.match((await lamp('state')).unavailable, /House isn't connected/);
  await db.pool.query(`update app.homes set last_seen = now()`);
});

test('a call no home picks up is never done later', async () => {
  home.kill(); await wait(300);
  await db.pool.query(`update app.homes set last_seen = now()`);
  await assert.rejects(connect(alex, { connector: 'alex.lamp', action: 'power', args: { on: false } }), /wasn't done/);
  assert.deepEqual(await db.call('home_take', { token: homeToken }), []);
});

test('there is a limit on calls', async () => {
  await db.pool.query(`insert into app.calls (connector, action, by_user, by_agent, changes, status) select 'x', 'x', $1, false, false, 'done' from generate_series(1, 120)`, [alex.id]);
  assert.match((await connect(alex, { connector: 'alex.cloud', action: 'usage', args: { zone: 'a' } })).unavailable, /Too many/);
  await db.pool.query(`delete from app.calls where connector = 'x'`);
});

test('on the site: enter the key, use the app, go offline', async () => {
  await as(alex)('remove_connector_key', { connector: 'alex.cloud' });
  const { id } = await as(alex)('create_gui', { name: 'Usage page', group_id: trip, code: `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><p id="out">…</p><p id="old"></p><button id="send">Send</button><p id="sent"></p><script>
    const show = (el, p) => p.then((r) => { document.getElementById(el).textContent = JSON.stringify(r); }, (e) => { document.getElementById(el).textContent = 'Error: ' + e.message; });
    show('old', db.connect('alex.cloud', 'usage', { zone: 'a' }, { saved: true })); show('out', db.connect('alex.cloud', 'usage', { zone: 'a' }));
    document.getElementById('send').onclick = () => show('sent', db.connect('alex.cloud', 'send', { text: 'hello' }));
    </script></body></html>` });
  const context = await browser.newContext({ viewport: { width: 390, height: 800 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  await page.goto(servers.webUrl);
  await page.evaluate((s) => localStorage.setItem('sb-127-auth-token', JSON.stringify(s)), makeSession(alex, 30 * 24 * 3600));
  const dialogs = []; let answer = true;
  page.on('dialog', (d) => { dialogs.push(d.message()); answer ? d.accept() : d.dismiss(); });
  await page.goto(`${servers.webUrl}/#/settings`); await page.reload();
  await page.waitForSelector('.keyform');
  assert.match(await page.locator('[data-connector="alex.cloud"]').textContent(), /only ever be sent to api\.example\.com/);
  if (process.env.SHOTS) await page.locator('#connectors').screenshot({ path: `${process.env.SHOTS}/connectors.png` });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.fill('.keyform input', KEY);
  await page.click('.keyform button');
  await page.waitForSelector('[data-nokey]');
  assert.ok(!(await page.content()).includes(KEY));
  await page.goto(`${servers.webUrl}/#/gui/${id}`);
  await page.waitForSelector('#asks');
  assert.match(await page.locator('#asks').textContent(), /A connector: cloud, Cloud usage/);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/connector-asks.png` });
  await page.click('#allow');
  const app = page.frameLocator('iframe');
  await app.locator('#out', { hasText: '/v1/usage/a?days=7' }).waitFor();
  answer = false;
  const before = seen.length;
  await app.locator('#send').click();
  await app.locator('#sent', { hasText: 'you said no' }).waitFor();
  assert.match(dialogs.at(-1), /Usage page wants to:\s+Send a message\s+text: hello/);
  assert.equal(seen.length, before);
  answer = true;
  await app.locator('#send').click();
  await app.locator('#sent', { hasText: '/send' }).waitFor();
  await context.route(/127\.0\.0\.1:54321/, (r) => r.abort());
  await page.evaluate(() => { location.hash = '#/'; });
  await page.waitForTimeout(300);
  await page.evaluate((x) => { location.hash = x; }, `#/gui/${id}`);
  await app.locator('#old', { hasText: '/v1/usage/a' }).waitFor();
  await app.locator('#out', { hasText: '/v1/usage/a' }).waitFor();
  await app.locator('#send').click();
  await app.locator('#sent', { hasText: 'Error' }).waitFor();
  await context.close();
});
