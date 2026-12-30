// App functions, end to end: saved with an app, woken by data or time, and carried out by supabase/functions/run (with
// Deno) as the person, through the real rules. Time is moved by changing the rows that say when something is due.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { buildDatabase, startServers } from './server.mjs';

const root = new URL('../..', import.meta.url).pathname;
let db, servers, outside, alex, sam, zoe, group, agent, down = false;
const denos = [], garden = [];
const as = (user) => (fn, args) => db.call(fn, args, { user });
const sql = async (text, values) => (await db.pool.query(text, values)).rows;

before(async () => {
  db = await buildDatabase('potluck_functions');
  [alex, sam, zoe] = [await db.addMember('alex'), await db.addMember('sam'), await db.addMember('zoe')];
  group = await db.shareAll(alex, [sam], 'Home');
  agent = await as(alex)('create_api_key', { name: 'agent' });
  outside = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    if (down) { res.writeHead(503); return res.end('{}'); }
    if (req.method === 'POST') garden.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ schedule: garden.at(-1) ?? null }));
  });
  await new Promise((ok) => outside.listen(0, '127.0.0.1', ok));
  servers = await startServers(db, { apiPort: 54341, functions: { run: 'http://127.0.0.1:8023', connect: 'http://127.0.0.1:8024' } });
  for (const [name, port] of [['run', 8023], ['connect', 8024]]) {
    denos.push(spawn('deno', ['run', '--no-lock', '--node-modules-dir=none', '--allow-net', '--allow-env', `supabase/functions/${name}/index.ts`], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'],
      env: { ...process.env, DENO_SERVE_ADDRESS: `tcp:127.0.0.1:${port}`, SUPABASE_URL: servers.apiUrl, SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key', CONNECT_KEY: randomBytes(32).toString('base64'),
        CONNECT_TEST_ROUTES: JSON.stringify({ 'https://garden.example.com': `http://127.0.0.1:${outside.address().port}` }) } }));
    for (let i = 0; i < 150; i++) { try { await fetch(`http://127.0.0.1:${port}`, { method: 'OPTIONS' }); break; } catch { await new Promise((ok) => setTimeout(ok, 100)); } }
  }
  const a = as(alex);
  await a('create_table', { name: 'visits', columns: [{ name: 'active', type: 'boolean' }, { name: 'ends', type: 'text' }, { name: 'normal', type: 'jsonb' }], group_id: group });
  await a('set_table_options', { table_name: 'alex.visits', shared: true });
  await a('create_table', { name: 'log', columns: [{ name: 'text', type: 'text' }], group_id: group });
  await a('create_table', { name: 'private', columns: [{ name: 'text', type: 'text' }] });
  await a('insert_row', { table_name: 'alex.private', data: { text: 'secret' } });
  await a('create_connector', { name: 'garden', address: 'https://garden.example.com', group_id: group, actions: {
    schedule: { description: 'Set the schedule', method: 'POST', path: '/schedule', body: '{schedule}', inputs: { schedule: { type: 'json', required: true } } },
    reset: { description: 'Wipe it', method: 'POST', path: '/reset', confirm: true } } });
});
after(async () => { for (const d of denos) d.kill(); await servers?.close(); outside?.close(); await db?.end(); });

const fn = (name, body, attrs = '') => `<script type="potluck/function" name="${name}" ${attrs}>export default async ({ db, time, reason }) => { ${body} }</script>`;
const app = (code, reads = [], more = {}) => as(alex)('create_gui', { name: 'x', code: `<p>page</p>${code}`, reads, group_id: group, ...more });
const state = async (id, name) => (await sql('select * from app.functions where gui_id = $1 and name = $2', [id, name]))[0];
const described = async (id, who = alex) => (await as(who)('describe')).guis.find((g) => g.id === id).functions;
// Whatever is due (now, or soon because of a change) runs, as the minute's tick would make it.
async function pass() {
  await sql(`update app.functions set last_start = null, changed_at = case when changed_at is not null then least(changed_at, now()) end where turned_on`);
  for (let i = 0; i < 20; i++) if (!(await (await fetch(`${servers.apiUrl}/functions/v1/run`, { method: 'POST', body: '{}' })).json()).started) return;
  assert.fail('it never stopped');
}
const last = async (id, name = null) => (await as(alex)('recent_runs', { id, name, max_runs: 1 }))[0];

test('the garden: visitor mode ends by itself, however the date is changed', async () => {
  const g = await app(fn('end-visits', `
    const [v] = await db.rows('alex.visits', { where: { active: true } });
    if (!v) return;
    const now = time.in('America/Los_Angeles');
    if (now.day + 'T' + now.time < v.ends) return { wake: v.ends, zone: 'America/Los_Angeles' };
    await db.connect('alex.garden', 'schedule', { schedule: v.normal });
    await db.update('alex.visits', v.id, { active: false });`, 'data-watch="alex.visits"'), ['alex.visits']);
  assert.equal(g.fix, undefined);
  await pass();
  assert.equal((await state(g.id, 'end-visits')).next_run, null, 'nothing to do, so nothing is planned');

  const row = await as(sam)('insert_row', { table_name: 'alex.visits', data: { active: true, ends: '2099-12-31T06:30', normal: { light: 7 } } });
  await pass();
  assert.equal((await state(g.id, 'end-visits')).next_run.toISOString(), '2099-12-31T14:30:00.000Z', 'woken by the change, it asked for the end');
  await as(sam)('update_row', { table_name: 'alex.visits', id: row.id, data: { ends: '2099-07-01T06:30' } });
  await pass();
  assert.equal((await state(g.id, 'end-visits')).next_run.toISOString(), '2099-07-01T13:30:00.000Z', 'the new date replaced the old one, in summer time');
  assert.equal(garden.length, 0);

  down = true; // the garden can't be reached when the time comes
  await as(sam)('update_row', { table_name: 'alex.visits', id: row.id, data: { ends: '2020-01-01T06:30' } });
  await pass();
  let f = await state(g.id, 'end-visits');
  assert.equal(f.failures, 1); assert.ok(f.retry_at > new Date());
  assert.match((await as(alex)('check_app', { id: g.id })).fix.join(), /end-visits failed/);
  down = false;
  await sql('update app.functions set retry_at = now() where gui_id = $1', [g.id]);
  await pass();
  assert.deepEqual(garden, [{ light: 7 }]);
  assert.equal((await as(sam)('query', { sql: 'select active from alex.visits' }))[0].active, false);
  f = await state(g.id, 'end-visits');
  assert.deepEqual([f.failures, f.next_run], [0, null], 'its own change did not wake it');
  assert.equal((await last(g.id)).reason, 'retry');
  const [who] = await sql(`select u.username from app.row_history h join app.users u on u.id = h.changed_by where h.table_name = 'alex.visits' order by version desc limit 1`);
  assert.equal(who.username, 'alex', 'it acted as the person who saved it');
});

test('it reaches only what its app may use, and nothing that needs a person', async () => {
  const tries = { rows: `return db.rows('alex.private')`, write: `return db.insert('alex.private', {text: 'x'})`, sql: `return db.query('select * from alex.private')`, confirm: `return db.connect('alex.garden', 'reset')`, none: `return db.nothing` };
  const g = await app(Object.entries(tries).map(([k, v]) => fn(k, v)).join(''), ['alex.log']);
  await pass();
  const runs = Object.fromEntries((await as(alex)('recent_runs', { id: g.id })).map((r) => [r.name, r]));
  assert.match(runs.rows.error, /may not use alex\.private/); assert.match(runs.write.error, /may not use alex\.private/);
  assert.match(runs.confirm.error, /person/);
  assert.equal(runs.none.status, 'done');
  assert.ok(runs.sql.status === 'failed' || !JSON.stringify(runs.sql).includes('secret'));
  assert.equal((await as(alex)('query', { sql: 'select * from alex.private' })).length, 1);
});

test('db works as it does in a page', async () => {
  const g = await app(fn('all', `
    for (const text of ['b', 'a', "it's"]) await db.insert('alex.log', { text });
    const rows = await db.rows('alex.log', { where: { text: ['a', "it's"], _by: 'alex' }, sort: '-text', columns: 'text' });
    const one = await db.rows('alex.log', { where: { text: 'b' } });
    await db.remove('alex.log', one[0].id);
    console.log(rows.map((r) => r.text), one[0]._by, await db.me(), (await db.rows('alex.log', { limit: 1 })).length, (await db.query('select count(*)::int as n from alex.log'))[0].n, reason, (await db.rows('alex.log', { where: { text: null } })).length);`), ['alex.log']);
  await pass();
  const r = await last(g.id);
  assert.equal(r.error, undefined);
  assert.equal(r.log[0], `["it's","a"] alex alex 1 2 data 0`);
});

test('rows are chosen by the same code as in a page', () => {
  const body = (file) => readFileSync(root + file, 'utf8').match(/export function select\(.*\n([\s\S]*?)\n}/)[1];
  assert.equal(body('supabase/functions/run/rows.ts'), body('web/local.js'));
});

test('a run is one person for a moment, and only the runner starts one', async () => {
  const g = await app(fn('quiet', ''));
  await sql(`update app.functions set turned_on = false where gui_id <> $1`, [g.id]);
  await assert.rejects(db.call('claim_run'), /permission denied/);
  await assert.rejects(as(alex)('claim_run'), /permission denied/);
  await assert.rejects(as(alex)('finish_run', { run: g.id }), /permission denied/);
  const c = await db.call('claim_run', {}, { service: true });
  assert.equal(c.name, 'quiet');
  assert.equal(await db.call('whoami', {}, { run: c.token }), 'alex');
  await assert.rejects(db.call('approve_app', { id: g.id }, { run: c.token }), /person/i);
  await assert.rejects(db.call('create_api_key', { name: 'x' }, { run: c.token }));
  assert.equal(await db.call('claim_run', {}, { service: true }), null, 'the same function never runs twice at once');
  await db.call('finish_run', { run: c.run }, { service: true });
  assert.equal(await db.call('whoami', {}, { run: c.token }), null);
  assert.equal(await db.call('whoami', {}, { run: 'made-up' }), null);
  assert.equal(await db.call('whoami', {}, { key: agent }), 'alex', 'agent keys still work');
});

test('schedules, wake times and what is wrong with them', async () => {
  const time = async (...a) => (await sql('select app.next_time($1, $2, $3) t', a))[0].t?.toISOString();
  assert.equal(await time('30 minutes', null, '2026-12-30T12:00Z'), '2026-12-30T12:30:00.000Z');
  assert.equal(await time(null, '06:30 America/Los_Angeles', '2026-12-30T12:00Z'), '2026-12-30T14:30:00.000Z');
  assert.equal(await time(null, '06:30 America/Los_Angeles', '2026-12-30T14:30Z'), '2026-12-31T14:30:00.000Z');
  assert.equal(await time(null, '06:30 America/Los_Angeles', '2027-03-13T15:00Z'), '2027-03-14T13:30:00.000Z', 'the clocks change that night');
  for (const [e, d] of [['1 minute', null], ['often', null], [null, '6:30 America/Los_Angeles'], [null, '06:30 Mars/Base'], [null, '06:30']]) await assert.rejects(time(e, d, new Date()), /must look like/);
  const g = await app(fn('daily', '', 'data-daily="06:30 America/Los_Angeles"') + fn('date', 'return { wake: new Date(Date.UTC(2090, 0, 1)) }') + fn('vague', `return { wake: '2090-01-01T06:30' }`));
  await pass();
  assert.ok((await state(g.id, 'daily')).next_run > new Date());
  assert.equal((await state(g.id, 'date')).next_run.toISOString(), '2090-01-01T00:00:00.000Z');
  assert.match((await last(g.id, 'vague')).error, /wake time/);
});

test('saving says what to fix', async () => {
  const fixes = async (code, reads = []) => (await app(code, reads)).fix?.join('\n') ?? '';
  assert.equal(await fixes(fn('ok', `await db.query('select 1'); await db.rows('alex.log')`), ['alex.log']), '', 'what is wrong in a page is fine in a function');
  assert.match(await fixes(fn('Bad Name', '')), /name must be/);
  assert.match(await fixes(fn('a', '') + fn('a', '')), /Two functions/);
  assert.match(await fixes(fn('a', '', 'data-watch="alex.log"')), /watches alex\.log/);
  assert.match(await fixes(fn('a', `await db.rows('alex.log')`)), /names alex\.log/);
  assert.match(await fixes(fn('a', `await fetch('https://x.example')`)), /fetch/);
  assert.match(await fixes(fn('a', '', 'data-every="1 minute"')), /at least 5 minutes/);
  assert.match(await fixes('<script type="potluck/function" name="a">const x = 1</script>'), /export default/);
});

test('functions follow the app: changed, removed, undone, copied and deleted with it', async () => {
  const a = as(alex), s = as(sam), one = fn('one', 'return'), g = await app(one + fn('two', ''));
  await pass();
  await s('update_gui_code', { id: g.id, code: `<p>new look</p>${one}` });
  assert.deepEqual((await described(g.id)).map((f) => [f.name, f.runs_as, f.next_run]), [['one', 'alex', undefined]], 'unchanged: still as alex, and not run again');
  await s('update_gui_code', { id: g.id, code: fn('one', 'return 1') });
  assert.equal((await described(g.id))[0].runs_as, 'sam', 'who changes it is who it runs as');
  await a('update_gui_code', { id: g.id, code: '<p>' });
  assert.deepEqual(await described(g.id), []);
  const undo = async () => { const u = (await a('recent_changes', { max_changes: 1 }))[0].undo; return a(u.fn, u.args); };
  await undo();
  assert.deepEqual((await described(g.id)).map((f) => f.name), ['one']);
  const copy = await s('fork_gui', { id: g.id });
  assert.deepEqual((await described(copy.id, sam)).map((f) => f.runs_as), ['sam']);
  await a('delete_gui', { id: g.id });
  assert.equal(await state(g.id, 'one'), undefined);
  await undo();
  assert.equal((await described(g.id)).length, 1);
});

test('a burst of changes is one run, and tables it does not watch do not wake it', async () => {
  const g = await app(fn('watcher', '', 'data-watch="alex.log"'), ['alex.log', 'alex.visits']);
  await pass();
  await as(alex)('insert_row', { table_name: 'alex.visits', data: { active: false } });
  assert.equal((await state(g.id, 'watcher')).next_run, null);
  for (let i = 0; i < 5; i++) await as(sam)('insert_row', { table_name: 'alex.log', data: { text: `${i}` } });
  await as(sam)('insert_rows', { table_name: 'alex.log', rows: [{ text: 'p' }, { text: 'q' }] });
  assert.ok((await state(g.id, 'watcher')).next_run > new Date(), 'a few seconds later, not at once');
  await pass();
  assert.equal((await as(alex)('recent_runs', { id: g.id })).length, 2);
});

test('turning off and on, and who may', async () => {
  const g = await app(fn('f', '', 'data-watch="alex.log" data-every="1 hour"'), ['alex.log']);
  await assert.rejects(as(zoe)('set_function', { id: g.id, name: 'f', turned_on: false }), /no function/);
  await assert.rejects(as(zoe)('run_function', { id: g.id, name: 'f' }), /no function/);
  assert.deepEqual(await as(zoe)('recent_runs', { id: g.id }), []);
  await db.call('set_function', { id: g.id, name: 'f', turned_on: false }, { key: agent });
  await as(alex)('insert_row', { table_name: 'alex.log', data: { text: 'x' } });
  await pass();
  assert.equal(await last(g.id), undefined);
  await assert.rejects(as(sam)('run_function', { id: g.id, name: 'f' }), /is off/);
  await as(sam)('set_function', { id: g.id, name: 'f', turned_on: true });
  await pass();
  assert.equal((await last(g.id)).as, 'sam');
  await as(sam)('run_function', { id: g.id, name: 'f' });
  await pass();
  assert.equal((await as(alex)('recent_runs', { id: g.id })).length, 2);
  await as(alex)('remove_from_group', { group_id: group, username: 'sam' });
  await as(alex)('run_function', { id: g.id, name: 'f' });
  await pass();
  const [f] = await described(g.id);
  assert.equal(f.on, false); assert.match(f.stopped, /can no longer use/);
  await as(alex)('add_to_group', { group_id: group, username: 'sam' });
});

test('one that never finishes is tried again, then turned off; two that wake each other are held back', async () => {
  const g = await app(fn('stuck', ''));
  await sql(`update app.functions set turned_on = false where gui_id <> $1`, [g.id]);
  for (let i = 1; i <= 3; i++) {
    await sql(`update app.functions set last_start = null, retry_at = now() - interval '1 second' where gui_id = $1`, [g.id]);
    assert.ok(await db.call('claim_run', {}, { service: true }), `try ${i}`);
    await sql(`update app.runs set started_at = now() - interval '4 minutes' where status = 'running'`);
    assert.equal((await sql('select app.tick() n'))[0].n, 0);
  }
  const [f] = await described(g.id);
  assert.equal(f.on, false); assert.match(f.stopped, /3 times/);
  await as(alex)('update_gui_code', { id: g.id, code: fn('stuck', 'return') });
  assert.equal((await described(g.id))[0].on, true, 'changing it turns it on again');

  await sql(`insert into app.runs (gui_id, name, user_id, reason, status) select gui_id, name, run_as, 'data', 'done' from app.functions, generate_series(1, 60) where gui_id = $1`, [g.id]);
  await sql('update app.functions set last_start = null where gui_id = $1', [g.id]);
  assert.equal(await db.call('claim_run', {}, { service: true }), null);
  assert.ok((await state(g.id, 'stuck')).hold_until > new Date());
});

test('one lost beside a runaway is tried alone, so only the runaway is turned off', async () => {
  const g = await app(fn('fine', '') + fn('runaway', ''));
  await sql(`update app.functions set turned_on = false where gui_id <> $1`, [g.id]);
  await sql(`update app.runs set status = 'done' where status = 'running'`);
  const claim = () => db.call('claim_run', {}, { service: true });
  const pastTime = () => sql(`update app.runs set started_at = now() - interval '4 minutes' where status = 'running'`);
  const due = () => sql(`update app.functions set last_start = null, retry_at = now() - interval '1 second' where retry_at is not null and gui_id = $1`, [g.id]);
  assert.ok(await claim()); assert.ok(await claim(), 'at first both run together');
  await pastTime(); await claim(); // both are lost
  for (let i = 0; i < 12; i++) {
    await sql('select app.give_up_runs()'); await due();
    const c = await claim();
    if (!c) break;
    assert.equal(await claim(), null, 'nothing starts beside it');
    if (c.name === 'fine') await db.call('finish_run', { run: c.run }, { service: true }); else await pastTime();
  }
  assert.deepEqual((await described(g.id)).map((f) => [f.name, f.on]), [['fine', true], ['runaway', false]]);
});

test('idle costs one look a minute, and a call only when something is due', async () => {
  assert.deepEqual(await sql('select schedule, command from cron.job'), [{ schedule: '* * * * *', command: 'select app.tick()' }]);
  await sql('update app.functions set changed_at = null, wake_at = null, retry_at = null; truncate net.calls');
  assert.equal((await sql('select app.tick() n'))[0].n, 0);
  assert.equal((await sql('select * from net.calls')).length, 0);
  await sql('update app.functions set wake_at = now(), hold_until = null, turned_on = true where ctid = (select min(ctid) from app.functions)');
  await sql('select app.tick()');
  assert.match((await sql('select url from net.calls'))[0].url, /\/functions\/v1\/run$/);
});

test('an error is not shown to people who cannot see the data it may quote', async () => {
  await as(alex)('create_table', { name: 'diary', columns: [{ name: 'text', type: 'text' }] });
  const g = await app(fn('leaky', `throw new Error('secret words')`), ['alex.diary']);
  await as(alex)('approve_app', { id: g.id, tables: ['alex.diary'] });
  await pass();
  assert.match((await last(g.id)).error, /secret words/);
  assert.doesNotMatch(JSON.stringify([await as(sam)('recent_runs', { id: g.id }), await described(g.id, sam), await as(sam)('check_app', { id: g.id })]), /secret words/);
});
