// Bug reports about Potluck itself, against a local database built from the migrations: npm run test:local
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildDatabase } from './server.mjs';

let db, alex, kevin, sam, key, runner;
const as = (user) => (fn, args) => db.call(fn, args, { user });
const agent = (fn, args) => db.call(fn, args, { key });
before(async () => {
  db = await buildDatabase('potluck_bugs_db');
  [alex, kevin, sam] = [await db.addMember('alex'), await db.addMember('kevin'), await db.addMember('sam')];
  await db.pool.query(`update app.users set operator = true where username = 'alex'`);
  key = await as(kevin)('create_api_key', { name: 'Claude' });
  runner = await as(alex)('create_api_key', { name: 'Fixer' });
});
after(() => db?.end());

test('an agent reports, with its own failed calls; again only counts', async () => {
  const other = await as(kevin)('create_api_key', { name: 'Other' });
  await db.call('note_agent_error', { what: 'query', error: 'not mine' }, { key: other });
  await agent('note_agent_error', { what: 'call add_column', error: 'boom' });
  const r = await agent('report_bug', { title: 'add_column fails', details: 'called it' });
  assert.deepEqual([r.status, r.times], ['open', 1]);
  assert.equal((await agent('report_bug', { title: 'ADD_COLUMN fails ', details: 'and again' })).id, r.id);
  const [b, ...rest] = await agent('bug_reports');
  assert.equal(rest.length, 0);
  assert.deepEqual([b.by, b.agent, b.times, b.details, b.errors.map((e) => [e.what, e.error])], ['kevin', 'Claude', 2, 'and again', [['call add_column', 'boom']]]);
});

test('the operator and the operator\'s agent see it and settle it; other members don\'t', async () => {
  const [b] = await db.call('bug_reports', {}, { key: runner });
  assert.equal(b.by, 'kevin');
  assert.deepEqual(await as(sam)('bug_reports', { status: 'all' }), []);
  await assert.rejects(as(sam)('update_bug', { id: b.id, status: 'fixed' }), /not found/);
  await assert.rejects(db.call('bug_reports', {}, {}), /Sign in/);
  await assert.rejects(db.call('report_bug', { title: 'x', details: 'y' }, {}), /Sign in/);
  await db.call('update_bug', { id: b.id, status: 'fixed', note: 'Fixed in v88' }, { key: runner });
  assert.deepEqual(await agent('bug_reports'), []);
  const [done] = await agent('bug_reports', { status: 'fixed' });
  assert.equal(done.note, 'Fixed in v88');
  const again = await agent('report_bug', { title: 'add_column fails', details: 'back' });
  assert.notEqual(again.id, b.id, 'a new one after a fix');
  await assert.rejects(as(alex)('update_bug', { id: b.id, status: 'open' }), /reported again/);
});

test('a person can report; bad input, others\' apps and floods are refused', async () => {
  await as(sam)('report_bug', { title: 'Slow', details: 'very' });
  assert.equal((await as(sam)('bug_reports'))[0].agent, undefined);
  await assert.rejects(agent('report_bug', { title: ' ', details: 'x' }), /required/);
  await assert.rejects(agent('update_bug', { id: 1, status: 'gone' }), /status is/);
  await assert.rejects(as(sam)('note_agent_error', { what: 'x', error: 'y' }), /Only for agents/);
  const app = (await as(alex)('create_gui', { name: 'Private', code: '<!doctype html><p>x</p>' })).id;
  await assert.rejects(agent('report_bug', { title: 'a', details: 'b', gui_id: app }), /not found/);
  for (let i = 0; i < 28; i++) await agent('report_bug', { title: `n${i}`, details: 'x' });
  await assert.rejects(agent('report_bug', { title: 'one more', details: 'x' }), /30 reports/);
});
