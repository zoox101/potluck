// Feedback on apps, against a local database built from the migrations: npm run test:local
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDatabase } from './server.mjs';

let db, alex, sam, bot, app, group;
const as = (user) => (fn, args) => db.call(fn, args, { user });
const notes = async (user, id = app) => (await as(user)('describe', {})).guis.find((g) => g.id === id)?.feedback;
before(async () => {
  db = await buildDatabase('potluck_feedback_db');
  alex = await db.addMember('alex'); sam = await db.addMember('sam');
  const key = await as(alex)('create_api_key', { name: 'bot' });
  bot = (fn, args) => db.call(fn, args, { key });
  app = (await as(alex)('create_gui', { name: 'A', code: 'x' })).id;
  group = await as(alex)('create_group', { name: 'Us' }); group = group.id ?? group;
});
after(() => db?.end());

test('notes on a private app are only its owner\'s', async () => {
  assert.deepEqual(await notes(alex), []);
  const id = await as(alex)('add_feedback', { gui_id: app, note: ' bigger ', path: 'day/2', version: 1, id: 4096 });
  await as(alex)('add_feedback', { gui_id: app, note: 'bigger', id: 4096 }); // sent twice
  assert.deepEqual((await notes(alex)).map(({ at, ...n }) => n), [{ id: 4096, note: 'bigger', by: 'alex', done: false, path: 'day/2', version: 1 }]);
  assert.equal(await notes(sam), undefined);
  await assert.rejects(as(sam)('add_feedback', { gui_id: app, note: 'hi' }), /not found/);
  await assert.rejects(as(sam)('update_feedback', { id, done: true }), /not found/);
  await assert.rejects(as(sam)('add_feedback', { gui_id: app, note: 'hi', id }), /not found/);
  await assert.rejects(as(sam)('query', { sql: 'select * from app.feedback' }));
  await assert.rejects(as(alex)('add_feedback', { gui_id: app, note: ' ' }), /required/);
});

test('they go with the app to a group and back, and an agent can tick them off', async () => {
  await as(alex)('add_to_group', { group_id: group, username: 'sam' });
  await as(alex)('move_app', { id: app, group_id: group });
  assert.equal((await notes(sam)).length, 1);
  await as(sam)('add_feedback', { gui_id: app, note: 'from sam' });
  await bot('update_feedback', { id: 4096, done: true });
  assert.deepEqual((await notes(sam)).map((n) => [n.by, n.done]), [['sam', false], ['alex', true]]);
  await as(alex)('remove_from_group', { group_id: group, username: 'sam' });
  assert.equal(await notes(sam), undefined);
  assert.equal((await notes(alex)).length, 2);
});

test('undoing the deletion of an app brings its notes back', async () => {
  await as(alex)('delete_gui', { id: app });
  await assert.rejects(as(alex)('update_feedback', { id: 4096, done: false }), /not found/);
  const change = (await as(alex)('recent_changes', {})).find((c) => /Deleted the app/.test(c.what));
  await as(alex)(change.undo.fn, change.undo.args);
  assert.equal((await notes(alex)).length, 2);
});
