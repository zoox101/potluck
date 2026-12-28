// Home screens, against a local database built from the migrations: npm run test:local
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDatabase } from './server.mjs';

let db, alex, sam, bot, ids;
const as = (user) => (fn, args) => db.call(fn, args, { user });
const home = async (user) => (await as(user)('describe', {})).home_screen;
before(async () => {
  db = await buildDatabase('potluck_home_db');
  alex = await db.addMember('alex'); sam = await db.addMember('sam');
  const key = await as(alex)('create_api_key', { name: 'bot' });
  bot = (fn, args) => db.call(fn, args, { key });
  ids = [];
  for (const name of ['A', 'B', 'C']) ids.push((await as(alex)('create_gui', { name, code: 'x' })).id);
});
after(() => db?.end());

test('each person keeps their own arrangement, of apps they can see', async () => {
  assert.equal(await home(alex), null);
  const [a, b, c] = ids, theirs = (await as(sam)('create_gui', { name: 'S', code: 'x' })).id;
  const kept = await as(alex)('arrange_home', { home: { pages: [[b, a, b, theirs, 'nonsense'], [], [a]], removed: [c, a], fresh: [b] } });
  assert.deepEqual(kept, { pages: [[b, a]], removed: [c], fresh: [b] });
  assert.deepEqual([await home(alex), await home(sam)], [kept, null]);
  await assert.rejects(as(alex)('arrange_home', { home: { pages: 'x' } }), /needs pages/);
  await assert.rejects(as(alex)('arrange_home', { home: { pages: [a] } }), /list of app ids/);
});

test('an agent can arrange it, and that can be undone', async () => {
  const was = await home(alex), changes = () => as(alex)('recent_changes', {}).then((r) => r.filter((c) => /home screen/.test(c.what)));
  assert.equal((await changes()).length, 0, 'a person\'s own moves aren\'t listed');
  await bot('arrange_home', { home: { pages: [[ids[2]], [ids[0], ids[1]]] } });
  assert.deepEqual((await home(alex)).pages, [[ids[2]], [ids[0], ids[1]]]);
  const [c] = await changes();
  await as(alex)(c.undo.fn, c.undo.args);
  assert.deepEqual(await home(alex), was);
});

test('groups have colors, changed by whoever made them and undoable', async () => {
  const of = async (who, name) => (await as(who)('describe', {})).groups.find((g) => g.name === name);
  const id = await as(alex)('create_group', { name: 'Trip' });
  await as(alex)('create_group', { name: 'Band' });
  assert.notEqual((await of(alex, 'Trip')).color, (await of(alex, 'Band')).color);
  assert.equal((await as(alex)('describe', {})).groups[0].color, '#8e8e93');
  const was = (await of(alex, 'Trip')).color;
  await as(alex)('color_group', { group_id: id, color: '#AA00BB' });
  assert.equal((await of(alex, 'Trip')).color, '#aa00bb');
  await assert.rejects(as(sam)('color_group', { group_id: id, color: '#000000' }), /Only the person who made/);
  await assert.rejects(as(alex)('color_group', { group_id: id, color: 'red' }), /must look like/);
  const change = (await as(alex)('recent_changes', {})).find((c) => /color of Trip/.test(c.what));
  await as(alex)(change.undo.fn, change.undo.args);
  assert.equal((await of(alex, 'Trip')).color, was);
});
