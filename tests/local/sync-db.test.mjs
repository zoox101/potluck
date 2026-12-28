// Sync functions against a local Postgres built from the migrations (no live project): npm run test:local
// Tables made before the offline-sync migration are created first, so the migration's upgrade path runs too.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDatabase } from './server.mjs';

let db, alex, sam;
const as = (user) => (fn, args) => db.call(fn, args, { user });
before(async () => {
  db = await buildDatabase('potluck_sync_db', {
    until: '20261207000000_offline_sync.sql',
    before: async (old) => {
      alex = await old.addMember('alex');
      sam = await old.addMember('sam');
      await old.call('create_table', { name: 'places', columns: [{ name: 'name', type: 'text' }] }, { user: alex });
      await old.call('insert_rows', { table_name: 'alex.places', rows: [{ name: 'old one' }, { name: 'old two' }] }, { user: alex });
    },
  });
});
after(() => db?.end());
// Both members are in the group the groups migration makes.
const family = async () => (await db.pool.query(`select id from app.groups where name = 'Ha Family'`)).rows[0].id;

const deviceId = () => (Date.now() - 1767225600000) * 4096 + Math.floor(Math.random() * 4096);

test('the migration keeps existing rows and records them as changes', async () => {
  const pulled = await as(alex)('sync_pull', { since: 0 });
  const names = pulled.changes.filter((c) => c.t === 'alex.places').map((c) => c.row.name);
  assert.deepEqual(names, ['old one', 'old two']);
  assert.ok(pulled.seq > 0);
  assert.deepEqual(pulled.users.map((u) => u.username).sort(), ['alex', 'sam']);
});

test('new rows get time-ordered ids larger than old ones, made on the server or the device', async () => {
  const [{ max }] = (await db.pool.query('select max(id) from alex.places')).rows;
  const server = await as(sam)('insert_row', { table_name: 'alex.places', data: { name: 'from an agent' } });
  assert.ok(server.id > Number(max));
  assert.ok(Math.abs(server.id - deviceId()) < 4096 * 60_000, 'server ids use the same clock-based scheme');
  const id = deviceId();
  const row = await as(sam)('insert_row', { table_name: 'alex.places', data: { id, name: 'from a phone' } });
  assert.equal(row.id, id);
  assert.equal(row.owned_by, sam.id);
});

test('retrying an insert returns the existing row; someone else cannot reuse the id', async () => {
  const id = deviceId();
  const first = await as(sam)('insert_row', { table_name: 'alex.places', data: { id, name: 'once' } });
  const again = await as(sam)('insert_row', { table_name: 'alex.places', data: { id, name: 'once' } });
  assert.deepEqual(again, first);
  assert.equal((await db.pool.query('select count(*)::int as n from alex.places where id = $1', [id])).rows[0].n, 1);
  await assert.rejects(as(alex)('insert_row', { table_name: 'alex.places', data: { id, name: 'mine?' } }), /already taken/);
  await assert.rejects(as(sam)('insert_row', { table_name: 'alex.places', data: { id: 'abc', name: 'x' } }), /positive whole number/);
  await assert.rejects(as(sam)('insert_row', { table_name: 'alex.places', data: { owned_by: alex.id, name: 'x' } }), /set automatically/);
});

test('sync_pull returns updates and deletes after a cursor, in pages', async () => {
  const { seq: start } = await as(alex)('sync_pull', { since: 0, max_changes: 5000 });
  const a = await as(alex)('insert_row', { table_name: 'alex.places', data: { name: 'a' } });
  const b = await as(alex)('insert_row', { table_name: 'alex.places', data: { name: 'b' } });
  await as(alex)('update_row', { table_name: 'alex.places', id: a.id, data: { name: 'a2' } });
  await as(alex)('delete_row', { table_name: 'alex.places', id: b.id });
  const page1 = await as(sam)('sync_pull', { since: start, max_changes: 1 });
  assert.equal(page1.more, true);
  assert.equal(page1.changes.length, 1);
  const page2 = await as(sam)('sync_pull', { since: page1.seq });
  assert.equal(page2.more, false);
  const all = [...page1.changes, ...page2.changes];
  // One entry per row: its latest state. b was deleted, so its row is null.
  assert.deepEqual(all.map((c) => [c.id, c.row?.name ?? null]).sort(), [[a.id, 'a2'], [b.id, null]].sort());
  const none = await as(sam)('sync_pull', { since: page2.seq });
  assert.deepEqual([none.changes, none.seq], [[], page2.seq]);
});

test('reassigning rows counts as a change', async () => {
  const r = await as(sam)('insert_row', { table_name: 'alex.places', data: { name: 'sam row' } });
  const { seq } = await as(sam)('sync_pull', { since: 0, max_changes: 5000 });
  await as(alex)('set_row_owner', { table_name: 'alex.places', ids: [r.id], username: 'alex' });
  const { changes } = await as(sam)('sync_pull', { since: seq });
  assert.deepEqual(changes.map((c) => [c.id, c.row.owned_by]), [[r.id, alex.id]]);
});

test('tables made after the migration are tracked, and sync_table returns all or some rows', async () => {
  assert.equal(await as(sam)('create_table', { name: 'votes', columns: [{ name: 'n', type: 'integer' }], group_id: await family() }), 'sam.votes');
  const { seq } = await as(sam)('sync_pull', { since: 0, max_changes: 5000 });
  const v = await as(alex)('insert_row', { table_name: 'sam.votes', data: { n: 1 } });
  const { changes } = await as(alex)('sync_pull', { since: seq });
  assert.deepEqual(changes.map((c) => c.t), ['sam.votes']);
  const all = await as(alex)('sync_table', { table_name: 'sam.votes' });
  assert.deepEqual(all.rows.map((r) => r.n), [1]);
  const some = await as(alex)('sync_table', { table_name: 'sam.votes', ids: [v.id, 12345] });
  assert.deepEqual(some.rows.map((r) => r.id), [v.id]);
});

test('a dropped table is skipped by later pulls', async () => {
  await as(sam)('create_table', { name: 'scratch', columns: [{ name: 'x', type: 'text' }], group_id: await family() });
  const { seq } = await as(sam)('sync_pull', { since: 0, max_changes: 5000 });
  await as(sam)('insert_row', { table_name: 'sam.scratch', data: { x: '1' } });
  await as(sam)('drop_table', { table_name: 'sam.scratch' });
  const pulled = await as(sam)('sync_pull', { since: seq });
  assert.deepEqual(pulled.changes, []);
  assert.ok(pulled.seq >= seq);
});

test('only members can sync, and row rules still hold', async () => {
  await assert.rejects(db.call('sync_pull', { since: 0 }), /claim a username/);
  await assert.rejects(db.call('sync_table', { table_name: 'alex.places' }), /claim a username/);
  const r = await as(alex)('insert_row', { table_name: 'alex.places', data: { name: 'alex only' } });
  await assert.rejects(as(sam)('update_row', { table_name: 'alex.places', id: r.id, data: { name: 'nope' } }), /not yours/);
  await assert.rejects(as(sam)('delete_row', { table_name: 'alex.places', id: r.id }), /not yours/);
});

test('change numbers become visible in commit order', async () => {
  // A transaction that took a number but has not committed holds back later writers.
  const slow = await db.pool.connect();
  await slow.query('begin');
  await slow.query(`select set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: alex.id, email: alex.email })]);
  await slow.query(`select public.insert_row('alex.places', '{"name": "slow"}')`);
  const fast = as(sam)('insert_row', { table_name: 'alex.places', data: { name: 'fast' } });
  const state = await Promise.race([fast.then(() => 'done'), new Promise((ok) => setTimeout(() => ok('waiting'), 300))]);
  assert.equal(state, 'waiting');
  await slow.query('commit');
  slow.release();
  await fast;
  const { rows } = await db.pool.query(`select t.name, v.seq from alex.places t join app.row_versions v on v.table_name = 'alex.places' and v.row_id = t.id where t.name in ('slow', 'fast') order by v.seq`);
  assert.deepEqual(rows.map((r) => r.name), ['slow', 'fast']);
});
