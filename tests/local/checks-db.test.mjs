// What agents are told to fix: from an app's code when it's saved, and from the devices that opened it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildDatabase } from './server.mjs';

let db, alex, sam, a, s, group;
before(async () => {
  db = await buildDatabase('potluck_checks');
  alex = await db.addMember('alex'); sam = await db.addMember('sam');
  a = (fn, args) => db.call(fn, args, { user: alex }); s = (fn, args) => db.call(fn, args, { user: sam });
  group = await db.shareAll(alex, [sam]);
  await a('create_table', { name: 'notes', columns: [{ name: 'text', type: 'text' }] });
  await a('create_table', { name: 'health', columns: [{ name: 'text', type: 'text' }] });
  await s('create_table', { name: 'secret', columns: [{ name: 'text', type: 'text' }] });
});
after(() => db?.end());
const make = (code, reads, more = {}) => a('create_gui', { name: 'x', code, reads, ...more });

test('saving code answers with what to fix, and nothing when it is fine', async () => {
  const good = `<style>@media (min-width: 700px) { main { width: 640px } } p { max-width: 900px }</style><script>db.live({n: 'alex.notes'}, draw)</script>`;
  const g = await make(good, ['alex.notes']);
  assert.equal(g.fix, undefined);
  const say = async (code, reads) => (await a('update_gui_code', { id: g.id, code, reads })).fix ?? [];
  assert.match((await say(`db.live({n: "alex.health"}, draw)`))[0], /names alex\.health,/);
  assert.deepEqual(await say(`// not to be confused with alex.health\ndb.live({n: 'alex.notes'}, draw)`), []);
  assert.deepEqual(await say(`db.live({n: 'sam.secret'}, draw)`), [], 'says nothing about a table alex can\'t see');
  assert.match((await say(`db.query('select 1')`))[0], /db\.live/);
  assert.match((await say(`import x from 'https://esm.sh/x'; db.rows('alex.notes')`))[0], /<script src/);
  assert.match((await say(`localStorage.x = 1`))[0], /browser storage/);
  assert.deepEqual(await say(`try { localStorage.x = 1 } catch {}`), []);
  assert.match((await say(`<style>main { width: 900px }</style>`))[0], /fixed width/);
  assert.match((await say('const App = () => (\n  <div>Hi</div>)'))[0], /JSX/);
  assert.match((await say('function A() { return <Card>x</Card> }'))[0], /JSX/);
  assert.deepEqual(await say('const f = (a, b) => a <b; const r = () => html`<${Card}>x<//>`; const t = () => `<li>x</li>`'), []);
  await say(`<style>main { width: 900px }</style>`);
  const v = (await a('get_gui', { id: g.id })).version;
  assert.match((await a('edit_gui_code', { id: g.id, base_version: v, edits: [{ old: '900px', new: '800px' }] })).fix[0], /fixed width/);
});

test('devices report how an app opened, for its latest version', async () => {
  const { id } = await make('<p>', [], { group_id: null });
  const check = () => a('check_app', { id });
  assert.deepEqual((({ devices, fix }) => ({ devices, fix }))(await check()), { devices: 0, fix: [] });
  await a('report_app', { id, version: 1, report: { width: 375, too_wide: 0, ms: 90 } });
  assert.deepEqual([(await check()).devices, (await check()).slowest_ms, (await check()).fix], [1, 90, []]);
  await a('report_app', { id, version: 1, report: { width: 375, too_wide: 120, widest: 'table.big', ms: 1500, error: 'x is not defined' } });
  assert.match((await check()).fix.join('\n'), /375 px wide.*120 px.*table\.big[\s\S]*x is not defined[\s\S]*1500 ms/);
  await a('update_gui_code', { id, code: '<b>' });
  assert.deepEqual([(await check()).devices, (await check()).fix], [0, []], 'a new version starts clean');
});

test('reports stay within the group, and never quote borrowed data', async () => {
  const { id } = await make('<p>', []);
  await s('report_app', { id, version: 1, report: { width: 375, error: 'planted' } });
  assert.equal((await a('check_app', { id })).devices, 0, 'someone outside the group is ignored');
  await assert.rejects(s('check_app', { id }), /not found/);
  const key = await a('create_api_key', { name: 'k' });
  await assert.rejects(db.call('report_app', { id, version: 1, report: {} }, { key }), /person|permission/i);
  await assert.rejects(db.call('report_app', { id, version: 1, report: {} }), /person|permission/i);
  const shared = await make('<p>', ['alex.health'], { group_id: group });
  await a('report_app', { id: shared.id, version: 1, report: { width: 375, error: 'bad value: diagnosis' } });
  const seen = JSON.stringify(await s('check_app', { id: shared.id }));
  assert.doesNotMatch(seen, /diagnosis/);
  assert.match(seen, /an error/);
});
