// Telemetry, against a local database built from the migrations: npm run test:local
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildDatabase } from './server.mjs';

let db, alex, sam, bot, app, secret;
const as = (user) => (fn, args) => db.call(fn, args, { user });
const ev = (over) => ({ id: randomUUID(), at: new Date().toISOString(), device: 'iPhone app', event: 'tap', what: 'Go', gui: app, version: 1, ...over });
before(async () => {
  db = await buildDatabase('potluck_telemetry_db');
  alex = await db.addMember('alex'); sam = await db.addMember('sam');
  await db.shareAll(alex, [sam], 'Trip');
  const key = await as(alex)('create_api_key', { name: 'bot' });
  bot = (fn, args) => db.call(fn, args, { key });
  app = (await as(alex)('create_gui', { name: 'A', code: 'x' })).id;
  secret = (await as(sam)('create_gui', { name: 'Private', code: 'x' })).id;
});
after(() => db?.end());

test('only the person and their agents see what they did', async () => {
  const e = ev({ detail: { by: 'touch' } });
  assert.equal(await as(alex)('record_events', { events: [e] }), 1);
  assert.equal(await as(alex)('record_events', { events: [e] }), 0); // sent twice
  for (const see of [as(alex), bot]) assert.deepEqual((await see('recent_events', {})).map((x) => [x.event, x.what, x.app, x.detail.by]), [['tap', 'Go', 'A', 'touch']]);
  assert.deepEqual(await as(sam)('recent_events', {}), []);
  assert.deepEqual(await as(sam)('recent_events', { gui_id: app }), []);
  await assert.rejects(as(sam)('query', { sql: 'select * from app.events' }));
  await assert.rejects(db.call('recent_events', {}, {}));
  await assert.rejects(db.call('record_events', { events: [] }, {}));
  await assert.rejects(bot('record_events', { events: [ev()] }), /Only a person/);
});

test('someone else\'s private app stays unnamed, and limits hold', async () => {
  await as(alex)('record_events', { events: [ev({ gui: secret, what: 'peek' }), ev({ what: 'y'.repeat(500), detail: { a: 'z'.repeat(2000) }, at: '2999-01-01T00:00:00Z' })] });
  const list = await as(alex)('recent_events', {});
  const peek = list.find((x) => x.what === 'peek'), long = list.find((x) => x.what.startsWith('yy'));
  assert.deepEqual([peek.gui, peek.app], [undefined, undefined]);
  assert.deepEqual([long.what.length, long.detail], [120, undefined]);
  assert.ok(new Date(long.at) <= new Date(Date.now() + 5000));
  await assert.rejects(as(alex)('record_events', { events: Array.from({ length: 201 }, () => ev()) }), /at most 200/);
});

test('filters by app, event and time', async () => {
  await as(alex)('record_events', { events: [ev({ event: 'open', what: null, at: new Date(Date.now() - 3600e3).toISOString() })] });
  assert.equal((await as(alex)('recent_events', { gui_id: app, event: 'open' })).length, 1);
  assert.equal((await as(alex)('recent_events', { event: 'open', since: new Date(Date.now() - 60e3).toISOString() })).length, 0);
  assert.equal((await as(alex)('recent_events', { max_events: 1 })).length, 1);
});
