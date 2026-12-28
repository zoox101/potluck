// Undo, against a local database built from the migrations: npm run test:local
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDatabase } from './server.mjs';

let db, alex, sam, bot, trip;
const as = (user) => (fn, args) => db.call(fn, args, { user });
const q = async (sql, args) => (await db.pool.query(sql, args)).rows;
const changes = (who) => as(who)('recent_changes', {});
const undo = async (who, re) => { const c = (await changes(who)).find((x) => re.test(x.what)); assert.ok(c, `no change like ${re}: ${JSON.stringify((await changes(who)).map((x) => x.what))}`); return as(who)(c.undo.fn, c.undo.args); };
const app = (who, id) => as(who)('get_gui', { id });
before(async () => {
  db = await buildDatabase('potluck_undo_db');
  alex = await db.addMember('alex'); sam = await db.addMember('sam');
  const key = await as(alex)('create_api_key', { name: 'bot' });
  bot = (fn, args) => db.call(fn, args, { key });
  trip = await db.shareAll(alex, [sam], 'Trip');
  await as(alex)('create_table', { name: 'places', group_id: trip, columns: [{ name: 'name', type: 'text', required: true }, { name: 'info', type: 'jsonb' }, { name: 'day', type: 'date' }] });
  await as(alex)('set_table_options', { table_name: 'alex.places', key: ['name'], shared: true });
  for (const [name, day] of [['A', '2026-12-01'], ['B', null], ['C', '2026-12-03']]) await as(alex)('insert_row', { table_name: 'alex.places', data: { name, day, info: { n: [name, 1] } } });
});
after(() => db?.end());
const places = () => q('select id, name, info, day::text, owned_by, updated_at::text from alex.places order by id');

test('a deleted table comes back whole: rows, settings, history, group and apps', async () => {
  const was = await places(), { id } = await as(alex)('create_gui', { name: 'Map', code: 'x', reads: ['alex.places'], group_id: trip });
  await as(sam)('update_row', { table_name: 'alex.places', id: was[0].id, data: { day: '2026-12-02' } });
  const now = await places(), before = (await as(sam)('describe')).tables, hist = await as(sam)('row_history', { table_name: 'alex.places', id: was[0].id });
  assert.equal(hist.length, 1, 'history is on without asking');
  await bot('drop_table', { table_name: 'alex.places', force: true });
  assert.deepEqual((await as(alex)('describe')).tables, []);
  await assert.rejects(as(alex)('query', { sql: 'select * from alex.places' }), /does not exist/);
  const [{ s }] = await q(`select nspname as s from pg_namespace where nspname like 'app_trash_%'`);
  await assert.rejects(as(alex)('query', { sql: `select * from ${s}.places` }), /permission denied/);
  assert.ok(!(await changes(sam)).some((c) => /Deleted the table/.test(c.what)), 'sam isn\'t offered it');
  // A new table of the same name is in the way, and has its own history.
  await bot('create_table', { name: 'places', columns: [{ name: 'x', type: 'text' }] });
  await assert.rejects(undo(alex, /Deleted the table alex.places/), /new table named alex.places/);
  await bot('drop_table', { table_name: 'alex.places' });
  const both = (await changes(alex)).filter((c) => /Deleted the table alex.places/.test(c.what));
  assert.equal(both.length, 2);
  await bot(both[1].undo.fn, both[1].undo.args);
  assert.deepEqual(await places(), now);
  assert.deepEqual((await as(sam)('describe')).tables, before);
  assert.deepEqual(await as(sam)('row_history', { table_name: 'alex.places', id: was[0].id }), hist);
  await assert.rejects(as(alex)('insert_row', { table_name: 'alex.places', data: { name: 'A' } }), /duplicate|unique/);
  assert.equal((await as(sam)('sync_table', { table_name: 'alex.places' })).rows.length, 3);
  await as(alex)('delete_gui', { id });
});

test('a deleted column comes back with its values, type and key', async () => {
  const was = await places();
  await bot('drop_column', { table_name: 'alex.places', column_name: 'info' });
  await bot('drop_column', { table_name: 'alex.places', column_name: 'name' });
  await undo(alex, /column name/); await undo(alex, /column info/);
  assert.deepEqual(await places(), was);
  assert.ok(!(await changes(alex)).some((c) => /Edited 3/.test(c.what)), 'not counted as edits');
  assert.deepEqual((await as(alex)('describe')).tables[0].key, ['name']);
  await assert.rejects(as(alex)('insert_row', { table_name: 'alex.places', data: { day: null } }), /null/);
  await assert.rejects(bot('drop_column', { table_name: 'alex.places', column_name: 'nope' }), /Unknown column/);
});

test('rows: a whole stretch of edits and deletes goes back at once', async () => {
  const was = await places();
  await q(`update app.row_history set changed_at = changed_at - interval '2 hours'`);
  for (const r of was) await bot('update_row', { table_name: 'alex.places', id: r.id, data: { day: '2030-01-01' } });
  await bot('delete_row', { table_name: 'alex.places', id: was[1].id });
  await as(alex)('insert_row', { table_name: 'alex.places', data: { name: 'New' } });
  const c = (await changes(sam))[0];
  assert.match(c.what, /Edited 3 row\(s\) and Deleted 1 row\(s\) in alex.places/);
  assert.deepEqual(await as(sam)(c.undo.fn, c.undo.args), { restored: 3, skipped: 0 });
  const now = await places();
  const values = (rows) => rows.map(({ updated_at, ...r }) => r);
  assert.deepEqual(values(now.filter((r) => r.name !== 'New')), values(was));
  assert.equal(now.length, 4, 'rows added meanwhile stay');
});

test('rows: nobody undoes what they couldn\'t edit', async () => {
  await as(alex)('create_table', { name: 'own', group_id: trip, columns: [{ name: 'x', type: 'text' }] });
  const r = await as(alex)('insert_row', { table_name: 'alex.own', data: { x: '1' } }), s = await as(sam)('insert_row', { table_name: 'alex.own', data: { x: 's' } });
  await as(alex)('update_row', { table_name: 'alex.own', id: r.id, data: { x: '2' } });
  assert.ok(!(await changes(sam)).some((c) => /alex.own/.test(c.what)));
  assert.deepEqual(await as(sam)('undo_rows', { table_name: 'alex.own', since: '2020-01-01' }), { restored: 0, skipped: 1 });
  assert.equal((await q('select x from alex.own where id = $1', [r.id]))[0].x, '2');
  await as(alex)('set_row_owner', { table_name: 'alex.own', ids: [r.id], username: 'sam' });
  await undo(alex, /in alex.own/);
  assert.deepEqual(await q('select x, owned_by from alex.own where id = $1', [r.id]), [{ x: '1', owned_by: alex.id }]);
  await assert.rejects(as(alex)('set_table_options', { table_name: 'alex.own', history: false }), /keeps history/);
  assert.ok(s.id);
});

test('apps: deleting, code and settings', async () => {
  const { id } = await as(alex)('create_gui', { name: 'Plan', code: 'one', reads: ['alex.places'], icon: 'map', group_id: trip });
  await as(alex)('register_file', { path: 'alex/p.jpg', gui: id });
  await as(sam)('update_gui_code', { id, code: 'broken' });
  await undo(alex, /Changed the code of Plan \(now version 2\)/); // any member of the group
  let g = await app(sam, id);
  assert.deepEqual([g.code, g.version, g.versions], ['one', 3, 3]);
  await bot('update_gui_metadata', { id, name: 'Oops', icon: '', visibility: 'starred' });
  await undo(sam, /settings of Plan/);
  g = await app(alex, id);
  assert.deepEqual([g.name, g.icon, g.visibility], ['Plan', 'map', 'default']);
  await bot('delete_gui', { id });
  assert.equal(await app(alex, id), null);
  await bot((await changes(alex))[0].undo.fn, (await changes(alex))[0].undo.args);
  const back = await app(sam, id);
  assert.deepEqual({ ...back, updated_at: 0 }, { ...(await app(alex, id)), updated_at: 0 });
  assert.deepEqual([back.code, back.versions, back.reads, back.group, back.owner], ['one', 3, ['alex.places'], trip, 'alex']);
  assert.equal((await q(`select gui_id from app.gui_files where path = 'alex/p.jpg'`))[0].gui_id, id);
  assert.equal((await as(sam)('update_gui_code', { id, code: 'four' })).version, 4);
  await as(alex)('delete_gui', { id });
});

test('moves and groups; sharing again takes a person', async () => {
  const mine = (await as(alex)('describe')).groups.find((g) => g.personal).id;
  const { id } = await as(alex)('create_gui', { name: 'Hike', code: 'x', reads: ['alex.places'], group_id: trip });
  const groupOf = async (who = alex) => { const d = await as(who)('describe'); return [d.guis.find((g) => g.id === id)?.group, d.tables.find((t) => t.table === 'alex.places')?.group]; };
  await bot('move_app', { id, group_id: mine });
  assert.deepEqual(await groupOf(), [mine, mine]);
  const c = (await changes(alex))[0];
  await assert.rejects(bot(c.undo.fn, c.undo.args), /Only a person/);
  await undo(alex, /Moved Hike to Just me/);
  assert.deepEqual(await groupOf(sam), [trip, trip]);

  await as(alex)('rename_group', { group_id: trip, name: 'Tirp' });
  await undo(alex, /Renamed the group Trip to Tirp/);
  const own = await as(sam)('create_gui', { name: 'Sams', code: 'x', group_id: trip });
  await as(alex)('remove_from_group', { group_id: trip, username: 'sam' });
  assert.match((await undo(alex, /Removed sam from Trip/)).note, /still private to them/);
  assert.deepEqual(await groupOf(sam), [trip, trip]);
  await as(sam)('move_app', { id: own.id, group_id: trip });
  await as(alex)('delete_group', { group_id: trip });
  assert.deepEqual(await groupOf(), [mine, mine]);
  await undo(alex, /Deleted the group Trip/);
  assert.deepEqual(await groupOf(sam), [trip, trip]);
  const d = await as(alex)('describe');
  assert.deepEqual(d.groups.find((g) => g.id === trip).members, ['alex', 'sam']);
  assert.ok(!d.guis.some((g) => g.name === 'Sams'), 'sam\'s app stays sam\'s');
});

test('table settings, files, and doing it twice', async () => {
  await bot('set_table_options', { table_name: 'alex.places', shared: false, key: [] });
  await undo(alex, /settings of the table alex.places/);
  const t = (await as(alex)('describe')).tables.find((x) => x.table === 'alex.places');
  assert.deepEqual([t.shared, t.key], [true, ['name']]);

  await as(alex)('register_file', { path: 'alex/a.jpg', group_id: trip });
  await assert.rejects(as(sam)('file_set_aside', { path: 'alex/a.jpg', trash: 'sam/.trash/1/a.jpg', removed: true }), /your own/);
  const change = await as(alex)('file_set_aside', { path: 'alex/a.jpg', trash: 'alex/.trash/1/a.jpg', removed: true });
  assert.deepEqual(await as(sam)('allowed_files', { paths: ['alex/a.jpg', 'alex/.trash/1/a.jpg'] }), {});
  await assert.rejects(as(sam)('file_to_restore', { change }), /isn't yours/);
  assert.deepEqual((await changes(alex))[0].undo, { fn: 'files', args: { action: 'restore', change } });
  await as(alex)('file_restored', { change });
  assert.deepEqual(await as(sam)('allowed_files', { paths: ['alex/a.jpg'] }), { 'alex/a.jpg': trip });
  await assert.rejects(as(alex)('file_restored', { change }), /already undone/);
  await assert.rejects(as(alex)('undo_change', { change }), /already undone/);
  await assert.rejects(as(sam)('undo_change', { change }), /No change/);
});

test('someone removed from Potluck takes their trash with them', async () => {
  await as(sam)('create_table', { name: 'junk', columns: [{ name: 'x', type: 'text' }] });
  await as(sam)('drop_table', { table_name: 'sam.junk' });
  await db.pool.query(`select public.remove_user('sam@example.com')`);
  assert.deepEqual(await q(`select nspname from pg_namespace where nspname like 'app_trash_%'`), await q(`select 'app_trash_' || c.id as nspname from app.changes c where kind = 'delete_table' and undone_at is null`));
  assert.deepEqual(await q('select 1 from app.changes where by_user = $1', [sam.id]), []);
});
