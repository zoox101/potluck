// describe() with many files, against a local database built from the migrations: npm run test:local
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDatabase } from './server.mjs';

let db, alex, sam, key, album, other;
before(async () => {
  db = await buildDatabase('potluck_describe_db');
  alex = await db.addMember('alex'); sam = await db.addMember('sam');
  key = await db.call('create_api_key', { name: 'bot' }, { user: sam });
  const us = await db.shareAll(alex, [sam], 'Us');
  album = (await db.call('create_gui', { name: 'Album', code: 'x', group_id: us }, { user: alex })).id;
  other = await db.call('create_group', { name: 'Only Alex' }, { user: alex });
  // 500 photos of the app's own, 2 borrowed from a group Sam isn't in, and 1 of Sam's own there. Borrowed and asked for.
  await db.pool.query(`insert into app.files (path, group_id) select 'alex/pics/' || i || '.jpg', '${us}' from generate_series(1, 500) i`);
  await db.pool.query(`insert into app.files (path, group_id) values ('alex/private/1.jpg', '${other}'), ('alex/asked/1.jpg', '${other}'), ('sam/mine/1.jpg', '${other}')`);
  await db.pool.query(`insert into app.gui_files (gui_id, path, approved) select '${album}', path, path <> 'alex/asked/1.jpg' from app.files`);
});
after(() => db?.end());

test('it shows only the files the caller may see', async () => {
  const get = async (who) => (await db.call('describe', {}, who)).guis.find((g) => g.id === album);
  const a = await get({ user: alex }), s = await get({ key });
  assert.deepEqual(a.borrows, ['alex/private/1.jpg', 'sam/mine/1.jpg']);
  assert.deepEqual(a.asks.files.map((f) => [f.folder, f.files]), [['alex/asked', 1]]);
  assert.deepEqual(s.borrows, ['sam/mine/1.jpg']); // a person's own files are always theirs to see
  assert.deepEqual(s.asks.files, []);
});

test('its work doesn\'t grow with the number of files', async () => {
  const client = await db.pool.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('track_functions', 'all', true), set_config('request.headers', $1, true)`, [JSON.stringify({ 'x-potluck-key': key })]);
    await client.query('select public.describe()');
    const { rows: [{ n }] } = await client.query(`select coalesce(sum(calls), 0)::int as n from pg_stat_xact_user_functions where schemaname = 'app'`);
    assert.ok(n > 0, 'calls are counted');
    assert.ok(n < 400, `${n} checks for 503 files`);
  } finally { await client.query('rollback'); client.release(); }
});
