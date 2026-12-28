// Row history and table keys against a local Postgres built from the migrations: npm run test:local
// A table with rows is made before the migration, so turning the settings on for existing data is covered too.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDatabase } from './server.mjs';

let db, alex, sam;
const as = (user) => (fn, args) => db.call(fn, args, { user });
before(async () => {
  db = await buildDatabase('potluck_history_db', {
    until: '20261215000000_row_history_and_keys.sql',
    before: async (old) => {
      alex = await old.addMember('alex');
      sam = await old.addMember('sam');
      await old.call('create_table', { name: 'plans', columns: [{ name: 'day', type: 'date' }, { name: 'title', type: 'text' }] }, { user: alex });
      await old.call('insert_rows', { table_name: 'alex.plans', rows: [
        { id: 1, day: '2026-12-16', title: 'first try' }, { id: 2, day: '2026-12-16', title: 'second try' }, { id: 3, day: '2026-12-17', title: 'only one' },
      ] }, { user: alex });
    },
  });
});
after(() => db?.end());

const plans = async () => (await db.pool.query('select id, day::text, title from alex.plans order by id')).rows;

test('existing tables are unchanged until their owner turns the settings on', async () => {
  assert.equal((await plans()).length, 3);
  const t = (await as(alex)('describe')).tables.find((x) => x.table === 'alex.plans');
  assert.equal(t.history, false);
  assert.equal(t.key, null);
  const [first] = await plans();
  await as(alex)('update_row', { table_name: 'alex.plans', id: first.id, data: { title: 'edited, no history' } });
  assert.deepEqual(await as(alex)('row_history', { table_name: 'alex.plans', id: first.id }), []);
});

test('only the owner can change a table\'s settings', async () => {
  await assert.rejects(as(sam)('set_table_options', { table_name: 'alex.plans', history: true }), /Only alex/);
});

test('a key is refused while rows share it, and names the problem', async () => {
  await assert.rejects(as(alex)('set_table_options', { table_name: 'alex.plans', key: ['day'] }), /1 values of \(day\) shared by more than one row/);
  await assert.rejects(as(alex)('set_table_options', { table_name: 'alex.plans', key: ['nope'] }), /Unknown column "nope"/);
  await assert.rejects(as(alex)('set_table_options', { table_name: 'alex.plans', key: ['id'] }), /set automatically/);
});

test('with history on, edits and deletes keep the earlier versions', async () => {
  const opts = await as(alex)('set_table_options', { table_name: 'alex.plans', history: true });
  assert.deepEqual(opts, { table: 'alex.plans', history: true, key: null, shared: false });
  const [first, second] = await plans();
  await as(alex)('update_row', { table_name: 'alex.plans', id: second.id, data: { title: 'second, edited' } });
  await as(alex)('delete_row', { table_name: 'alex.plans', id: first.id });
  const h1 = await as(sam)('row_history', { table_name: 'alex.plans', id: first.id });
  assert.equal(h1.length, 1);
  assert.equal(h1[0].op, 'delete');
  assert.equal(h1[0].changed_by, 'alex');
  assert.equal(h1[0].row.title, 'edited, no history');
  const h2 = await as(sam)('row_history', { table_name: 'alex.plans', id: second.id });
  assert.equal(h2[0].op, 'update');
  assert.equal(h2[0].row.title, 'second try');
  // A deleted row stays out of normal reads and out of sync.
  assert.equal((await plans()).length, 2);
  const pulled = await as(sam)('sync_pull', { since: 0 });
  assert.equal(pulled.changes.find((c) => String(c.id) === String(first.id)).row, null);
});

test('history can\'t be read straight from the table, only through row_history', async () => {
  const c = await db.pool.connect();
  try {
    await c.query('begin; set local role authenticated');
    await assert.rejects(c.query('select * from app.row_history'), /permission denied/);
  } finally { await c.query('rollback'); c.release(); }
});

test('a key keeps one row per value once duplicates are gone', async () => {
  const opts = await as(alex)('set_table_options', { table_name: 'alex.plans', key: ['day'] });
  assert.deepEqual(opts.key, ['day']);
  await assert.rejects(as(alex)('insert_row', { table_name: 'alex.plans', data: { day: '2026-12-17', title: 'a second 17th' } }), /duplicate key|unique/);
  await assert.rejects(as(sam)('insert_row', { table_name: 'alex.plans', data: { day: '2026-12-17', title: 'sam too' } }), /duplicate key|unique/);
  const t = (await as(sam)('describe')).tables.find((x) => x.table === 'alex.plans');
  assert.deepEqual([t.history, t.key], [true, ['day']]);
});

test('restore puts an edited row back, and keeps the version it replaces', async () => {
  const second = (await plans()).find((r) => r.day === '2026-12-16');
  const [v] = await as(alex)('row_history', { table_name: 'alex.plans', id: second.id });
  await assert.rejects(as(sam)('restore_row', { table_name: 'alex.plans', version: v.version }), /owner/);
  const r = await as(alex)('restore_row', { table_name: 'alex.plans', version: v.version });
  assert.equal(r.title, 'second try');
  const h = await as(alex)('row_history', { table_name: 'alex.plans', id: second.id });
  assert.equal(h[0].row.title, 'second, edited');
  assert.equal(h.length, 2);
});

test('restore brings a deleted row back with its id, unless its key is taken', async () => {
  const [{ id: gone }] = (await db.pool.query(`select row_id as id from app.row_history where op = 'delete' and table_name = 'alex.plans'`)).rows;
  const [v] = await as(alex)('row_history', { table_name: 'alex.plans', id: gone });
  // Its day (the 16th) is taken by the other row now, so the key refuses it.
  await assert.rejects(as(alex)('restore_row', { table_name: 'alex.plans', version: v.version }), /duplicate key|unique/);
  await as(alex)('set_table_options', { table_name: 'alex.plans', key: [] });
  const r = await as(alex)('restore_row', { table_name: 'alex.plans', version: v.version });
  assert.equal(String(r.id), String(gone));
  assert.equal(r.title, 'edited, no history');
  assert.equal((await as(alex)('describe')).tables.find((x) => x.table === 'alex.plans').key, null);
});

test('edits that change nothing add no version, and each row keeps its newest 50', async () => {
  const row = (await plans()).find((r) => r.day === '2026-12-17');
  const before = (await as(alex)('row_history', { table_name: 'alex.plans', id: row.id })).length;
  await as(alex)('update_row', { table_name: 'alex.plans', id: row.id, data: { title: row.title } });
  assert.equal((await as(alex)('row_history', { table_name: 'alex.plans', id: row.id })).length, before);
  for (let i = 0; i < 55; i++) await as(alex)('update_row', { table_name: 'alex.plans', id: row.id, data: { title: `v${i}` } });
  const h = await as(alex)('row_history', { table_name: 'alex.plans', id: row.id, max_versions: 500 });
  assert.equal(h.length, 50);
  assert.equal(h[0].row.title, 'v53');
});

test('turning history off stops new versions; dropping the table clears its history', async () => {
  await as(alex)('set_table_options', { table_name: 'alex.plans', history: false });
  const row = (await plans())[0];
  const n = (await as(alex)('row_history', { table_name: 'alex.plans', id: row.id })).length;
  await as(alex)('update_row', { table_name: 'alex.plans', id: row.id, data: { title: 'no history now' } });
  assert.equal((await as(alex)('row_history', { table_name: 'alex.plans', id: row.id })).length, n);
  await as(alex)('drop_table', { table_name: 'alex.plans' });
  const [{ count }] = (await db.pool.query(`select count(*)::int as count from app.row_history where table_name = 'alex.plans'`)).rows;
  assert.equal(count, 0);
});

test('a shared table lets any member edit, delete and restore any row, with history of who did it', async () => {
  await as(alex)('create_table', { name: 'trip', columns: [{ name: 'day', type: 'date' }, { name: 'title', type: 'text' }],
    group_id: (await db.pool.query(`select id from app.groups where name = 'Ha Family'`)).rows[0].id });
  const row = await as(alex)('insert_row', { table_name: 'alex.trip', data: { day: '2026-12-16', title: 'alex plan' } });
  await assert.rejects(as(sam)('update_row', { table_name: 'alex.trip', id: row.id, data: { title: 'sam plan' } }), /not yours/);
  await assert.rejects(as(sam)('set_table_options', { table_name: 'alex.trip', shared: true }), /Only alex/);
  const opts = await as(alex)('set_table_options', { table_name: 'alex.trip', shared: true, history: true, key: ['day'] });
  assert.deepEqual(opts, { table: 'alex.trip', history: true, key: ['day'], shared: true });
  const edited = await as(sam)('update_row', { table_name: 'alex.trip', id: row.id, data: { title: 'sam plan' } });
  assert.equal(edited.title, 'sam plan');
  assert.equal(edited.owned_by, alex.id, 'the row keeps its owner');
  const [v] = await as(alex)('row_history', { table_name: 'alex.trip', id: row.id });
  assert.deepEqual([v.changed_by, v.row.title], ['sam', 'alex plan']);
  // Sam can't take the row over, and can't slip a second row in for the same day.
  await assert.rejects(as(sam)('update_row', { table_name: 'alex.trip', id: row.id, data: { owned_by: sam.id } }), /set automatically/);
  await assert.rejects(as(sam)('insert_row', { table_name: 'alex.trip', data: { day: '2026-12-16', title: 'dupe' } }), /duplicate key|unique/);
  const back = await as(sam)('restore_row', { table_name: 'alex.trip', version: v.version });
  assert.equal(back.title, 'alex plan');
  await as(sam)('delete_row', { table_name: 'alex.trip', id: row.id });
  const [gone] = await as(alex)('row_history', { table_name: 'alex.trip', id: row.id });
  assert.deepEqual([gone.op, gone.changed_by], ['delete', 'sam']);
  assert.equal((await as(alex)('restore_row', { table_name: 'alex.trip', version: gone.version })).title, 'alex plan');
  // Turned off, rows are their owners' again.
  await as(alex)('set_table_options', { table_name: 'alex.trip', shared: false });
  await assert.rejects(as(sam)('update_row', { table_name: 'alex.trip', id: row.id, data: { title: 'again' } }), /not yours/);
  assert.equal((await as(alex)('update_row', { table_name: 'alex.trip', id: row.id, data: { title: 'mine' } })).title, 'mine');
});
