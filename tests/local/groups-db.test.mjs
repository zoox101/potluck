// Groups, app limits and attempts to get around them, against a local Postgres: npm run test:local
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDatabase } from './server.mjs';

let db, alex, sam, jo, trip, alexKey;
const as = (user) => (fn, args) => db.call(fn, args, { user });
const agent = (key) => (fn, args) => db.call(fn, args, { key });
const me = async (user) => as(user)('describe');
const app = async (user, id) => (await me(user)).guis.find((g) => g.id === id);
const code = (body) => `<!doctype html><script>${body}</script>`;
before(async () => {
  db = await buildDatabase('potluck_groups_db');
  [alex, sam, jo] = [await db.addMember('alex'), await db.addMember('sam'), await db.addMember('jo')];
  alexKey = await as(alex)('create_api_key', { name: 'agent' });
  trip = await as(alex)('create_group', { name: 'Trip' });
  await as(alex)('add_to_group', { group_id: trip, username: 'sam' });
  await as(alex)('create_table', { name: 'diary', columns: [{ name: 'text', type: 'text', required: true }] });
  await as(alex)('insert_row', { table_name: 'alex.diary', data: { text: 'secret' } });
  await as(alex)('create_table', { name: 'places', columns: [{ name: 'name', type: 'text' }], group_id: trip });
  await as(alex)('insert_row', { table_name: 'alex.places', data: { name: 'Taipei 101' } });
});
after(() => db?.end());

test('everyone starts with a private group, and new things go there', async () => {
  const d = await me(sam);
  assert.deepEqual(d.groups.map((g) => [g.name, g.personal, g.members]), [['Just me', true, ['sam']], ['Trip', false, ['alex', 'sam']]]);
  assert.deepEqual((await me(jo)).tables, []);
  assert.deepEqual(d.tables.map((t) => t.table), ['alex.places']);
  assert.deepEqual((await me(alex)).tables.map((t) => t.table), ['alex.diary', 'alex.places']);
});

test('a table in another group is out of reach through every function', async () => {
  const [{ id }] = (await db.pool.query('select id from alex.diary')).rows;
  const t = { table_name: 'alex.diary' };
  for (const [fn, args] of [
    ['sync_table', t], ['insert_row', { ...t, data: { text: 'x' } }], ['insert_rows', { ...t, rows: [{ text: 'x' }] }],
    ['update_row', { ...t, id, data: { text: 'x' } }], ['delete_row', { ...t, id }], ['row_history', { ...t, id }],
    ['restore_row', { ...t, version: 1 }], ['add_column', { ...t, column_spec: { name: 'x', type: 'text' } }], ['drop_column', { ...t, column_name: 'text', force: true }],
    ['drop_table', { ...t, force: true }], ['set_table_options', { ...t, shared: true }], ['set_row_owner', { ...t, ids: [id], username: 'sam' }],
    ['move_table', { ...t, group_id: trip }], ['create_gui', { name: 'x', code: 'x', reads: ['alex.diary'] }],
  ]) await assert.rejects(as(sam)(fn, args), /Unknown table/, fn);
  const pulled = await as(sam)('sync_pull', { since: 0 });
  assert.deepEqual([...new Set(pulled.changes.map((c) => c.t))], ['alex.places']);
  assert.deepEqual(await as(alex)('query', { sql: 'select text from alex.diary' }), [{ text: 'secret' }]);
  assert.deepEqual(await as(sam)('query', { sql: 'select text from alex.diary' }), []);
  assert.deepEqual(await as(sam)('query', { sql: 'select name from alex.places' }), [{ name: 'Taipei 101' }]);
});

test('SQL can\'t pass itself off as someone else, or as no app at all', async () => {
  const claims = JSON.stringify({ sub: alex.id, email: alex.email });
  const tries = [
    `select set_config('request.jwt.claims', '${claims}', true) as x, (select max(text) from alex.diary) as got`,
    `select set_config('request.jwt.claims', '${claims}', true) as x, query_to_xml('select text from alex.diary', true, true, '')::text as got`,
    `select set_config('potluck.sql', '${alex.id}||' || repeat('0', 64), true) as x, query_to_xml('select text from alex.diary', true, true, '')::text as got`,
    `select set_config('potluck.sql', replace(current_setting('potluck.sql'), '${sam.id}', '${alex.id}'), true) as x, query_to_xml('select text from alex.diary', true, true, '')::text as got`,
  ];
  for (const sql of tries) assert.doesNotMatch(JSON.stringify(await as(sam)('query', { sql })), /secret/, sql);
  for (const sql of [
    `select set_config('request.jwt.claims', '${claims}', true), public.query('select text from alex.diary')`,
    `select set_config('request.jwt.claims', '${claims}', true), public.describe()`,
    `select public.delete_row('alex.places', 1)`,
    `select set_config('role', 'postgres', true)`, `select set_config('role', 'authenticated', true)`,
    `select 1) q; set role postgres; select count(*) from (select 1`,
    `select 1) q; delete from alex.places; select count(*) from (select 1`,
    `select * from app.secrets`, `select * from app.api_keys`, `select * from auth.users`, `select * from app.group_members`,
    `select app.sql_note('${alex.id}', null)`, `select app.secure_table('alex.places')`, `select app.uid()`,
  ]) await assert.rejects(as(sam)('query', { sql }), /permission denied|cannot set parameter|read-only|non-volatile/, sql);
  assert.equal((await db.pool.query('select count(*)::int n from alex.places')).rows[0].n, 1);
});

test('the SQL role can call nothing of Potluck\'s but its own two checks', async () => {
  const { rows } = await db.pool.query(`select n.nspname || '.' || p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('app', 'public', 'auth') and has_schema_privilege('potluck_sql', n.oid, 'usage') and has_function_privilege('potluck_sql', p.oid, 'execute') order by 1`);
  assert.deepEqual(rows.map((r) => r.f), ['app.run_sql', 'app.sql_can_see', 'app.sql_can_see_gui', 'public.ping']); // ping: just the time
  const { rows: open } = await db.pool.query(`select p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'app' and has_function_privilege('anon', p.oid, 'execute') order by 1`);
  assert.deepEqual(open.map((r) => r.f), ['approved', 'can_see', 'can_see_file', 'data_columns', 'in_group', 'is_member', 'me', 'new_id', 'require_user', 'resolve', 'uid']);
});

test('an app\'s SQL reaches only its approved tables', async () => {
  const { id } = await as(alex)('create_gui', { name: 'Map', code: code('alex.places'), reads: ['alex.places'], group_id: trip });
  assert.deepEqual(await as(alex)('query', { sql: 'select name from alex.places', gui: id }), [{ name: 'Taipei 101' }]);
  assert.deepEqual(await as(alex)('query', { sql: 'select text from alex.diary', gui: id }), []);
  assert.deepEqual(await as(alex)('query', { sql: `select set_config('potluck.sql', '', true) x, text from alex.diary`, gui: id }), []);
  await assert.rejects(as(jo)('query', { sql: 'select 1', gui: id }), /not found/);
});

test('apps are private to their group, and any member of it can edit them', async () => {
  const { id } = await as(alex)('create_gui', { name: 'Mine', code: code('1') });
  for (const [fn, args] of [['update_gui_code', { id, code: 'x' }], ['update_gui_metadata', { id, name: 'x' }], ['delete_gui', { id }], ['fork_gui', { id }]]) {
    await assert.rejects(as(sam)(fn, args), /not found/, fn);
  }
  assert.equal(await as(sam)('get_gui', { id }), null);
  assert.equal(await as(sam)('describe_gui', { id }), null);
  assert.deepEqual(await as(sam)('query', { sql: `select code from app.gui_versions where gui_id = '${id}'` }), []);
  await as(alex)('move_app', { id, group_id: trip });
  assert.equal((await as(sam)('update_gui_code', { id, code: code('2') })).version, 2);
  assert.equal(await as(jo)('get_gui', { id }), null);
  await assert.rejects(as(sam)('delete_gui', { id }), /not yours/);
  await assert.rejects(as(sam)('move_app', { id, group_id: (await me(sam)).groups[0].id }), /not yours/);
});

test('tables in the app\'s own group work at once; one from another group waits for a person', async () => {
  const bot = agent(alexKey);
  await bot('create_table', { name: 'fresh', columns: [{ name: 'x', type: 'text' }] });
  const one = await bot('create_gui', { name: 'One', code: code('alex.fresh'), reads: ['alex.fresh', 'alex.diary'] });
  assert.equal(one.waiting_for_approval, undefined);
  const two = await bot('create_gui', { name: 'Two', code: code('alex.fresh'), reads: ['alex.fresh', 'alex.places'] });
  assert.deepEqual(two.waiting_for_approval, ['alex.places']);
  assert.deepEqual((await app(alex, two.id)).reads, ['alex.fresh']);
  await assert.rejects(bot('approve_app', { id: two.id, tables: ['alex.places'] }), /Only a person can/);
  await assert.rejects(as(sam)('approve_app', { id: two.id, tables: ['alex.places'] }), /not found/);
  const ok = await as(alex)('approve_app', { id: two.id, tables: ['alex.places'] });
  assert.deepEqual([ok.reads, ok.asks], [['alex.fresh', 'alex.places'], { files: [], tables: [], connectors: [] }]);
  await bot('update_gui_metadata', { id: one.id, reads: ['alex.fresh', 'alex.places'] });
  const no = await as(alex)('approve_app', { id: one.id, tables: ['alex.places'], allow: false });
  assert.deepEqual([no.reads, no.asks.tables], [['alex.fresh'], []]);
  // In a shared group, another member's table needs no approval either; a private one does.
  const shared = await as(sam)('create_gui', { name: 'Ours', code: code('1'), reads: ['alex.places'], group_id: trip });
  assert.equal(shared.waiting_for_approval, undefined);
  await assert.rejects(as(sam)('update_gui_code', { id: shared.id, code: code('2'), reads: ['alex.diary'] }), /Unknown table/);
  // Moving a table into the app's group settles what was waiting for it.
  await bot('create_table', { name: 'later', columns: [{ name: 'x', type: 'text' }] });
  assert.deepEqual((await as(alex)('update_gui_code', { id: shared.id, code: code('3'), reads: ['alex.places', 'alex.later'] })).waiting_for_approval, ['alex.later']);
  await as(alex)('move_table', { table_name: 'alex.later', group_id: trip });
  assert.deepEqual((await app(sam, shared.id)).reads, ['alex.later', 'alex.places']);
  for (const id of [one.id, two.id]) await as(alex)('delete_gui', { id });
  await as(sam)('delete_gui', { id: shared.id });
  await as(alex)('drop_table', { table_name: 'alex.later' });
});

test('a borrowed table needs approving again after someone who can\'t see it changes the app', async () => {
  const { id } = await as(alex)('create_gui', { name: 'Borrower', code: code('1'), reads: ['alex.places', 'alex.diary'], group_id: trip });
  await as(alex)('approve_app', { id, tables: ['alex.diary', 'alex.places'] });
  assert.deepEqual((await app(alex, id)).reads, ['alex.diary', 'alex.places']);
  assert.deepEqual((await app(sam, id)).reads, ['alex.places'], 'sam isn\'t told about the diary');
  await assert.rejects(as(sam)('approve_app', { id, tables: ['alex.diary'] }), /Unknown table/);
  await as(alex)('update_gui_code', { id, code: code('2') });
  assert.deepEqual((await app(alex, id)).reads, ['alex.diary', 'alex.places'], 'its owner\'s own edits keep it');
  await as(sam)('update_gui_code', { id, code: code('send the diary to me'), reads: ['alex.places'] });
  assert.deepEqual((await app(alex, id)).reads, ['alex.places']);
  assert.deepEqual((await app(alex, id)).asks.tables, ['alex.diary']);
  assert.deepEqual(await as(alex)('query', { sql: 'select text from alex.diary', gui: id }), []);
});

test('sharing takes a person: an agent key can\'t', async () => {
  const bot = agent(alexKey);
  const { id } = await bot('create_gui', { name: 'Private', code: code('1') });
  await assert.rejects(bot('move_app', { id, group_id: trip }), /Only a person/);
  await assert.rejects(bot('move_table', { table_name: 'alex.diary', group_id: trip }), /Only a person/);
  await assert.rejects(bot('add_to_group', { group_id: trip, username: 'jo' }), /Only a person/);
  await assert.rejects(bot('offer_copy', { id, username: 'jo' }), /Only a person/);
  await assert.rejects(as(sam)('add_to_group', { group_id: trip, username: 'jo' }), /Only the person who made/);
  await assert.rejects(as(alex)('add_to_group', { group_id: (await me(alex)).groups[0].id, username: 'jo' }), /Only the person who made/);
  await assert.rejects(as(jo)('create_table', { name: 'x', group_id: trip }), /Unknown group/);
});

test('moving an app shares its tables, and leaving a group takes your things with you', async () => {
  await as(sam)('create_table', { name: 'hikes', columns: [{ name: 'x', type: 'text' }] });
  const { id } = await as(sam)('create_gui', { name: 'Hikes', code: code('sam.hikes'), reads: ['sam.hikes'] });
  const g = await as(sam)('create_group', { name: 'Hikers' });
  await as(sam)('add_to_group', { group_id: g, username: 'jo' });
  assert.deepEqual((await me(jo)).tables, []);
  await as(sam)('move_app', { id, group_id: g });
  assert.deepEqual((await me(jo)).tables.map((t) => t.table), ['sam.hikes']);
  assert.equal((await me(jo)).guis[0].name, 'Hikes');
  await as(jo)('create_table', { name: 'boots', group_id: g });
  await assert.rejects(as(sam)('remove_from_group', { group_id: g, username: 'sam' }), /Delete it instead/);
  await as(jo)('remove_from_group', { group_id: g, username: 'jo' });
  assert.deepEqual((await me(jo)).tables.map((t) => t.table), ['jo.boots']);
  assert.deepEqual((await me(sam)).tables.map((t) => t.table), ['alex.places', 'sam.hikes']);
  assert.deepEqual(await as(jo)('query', { sql: 'select * from sam.hikes' }), []);
  await as(sam)('delete_group', { group_id: g });
  assert.equal((await app(sam, id)).group, (await me(sam)).groups[0].id);
});

test('a copy has its own empty tables, and nothing of the original', async () => {
  await as(alex)('create_table', { name: 'workouts', columns: [{ name: 'day', type: 'date', required: true }, { name: 'at', type: 'timestamptz' }] });
  await as(alex)('set_table_options', { table_name: 'alex.workouts', history: true, key: ['day'] });
  await as(alex)('insert_row', { table_name: 'alex.workouts', data: { day: '2026-12-01' } });
  const src = await as(alex)('create_gui', { name: 'Workouts', code: code(`db.live({w:'alex.workouts'}); 'alex.workouts_old'`), reads: ['alex.workouts'] });
  const offer = await as(alex)('offer_copy', { id: src.id, username: 'jo' });
  const [seen] = (await me(jo)).offers;
  assert.deepEqual([seen.app, seen.from], ['Workouts', 'alex']);
  await assert.rejects(as(sam)('answer_copy', { offer, take: true }), /no longer on offer/);
  const made = await as(jo)('answer_copy', { offer, take: true });
  assert.deepEqual(made.tables, ['jo.workouts']);
  const got = await as(jo)('get_gui', { id: made.id });
  assert.match(got.code, /'jo\.workouts'\}\); 'alex\.workouts_old'/);
  assert.deepEqual([got.reads, got.owner], [['jo.workouts'], 'jo']);
  const t = (await me(jo)).tables.find((x) => x.table === 'jo.workouts');
  assert.deepEqual([t.history, t.key], [true, ['day']]);
  assert.deepEqual(await as(jo)('query', { sql: 'select * from jo.workouts' }), []);
  assert.deepEqual((await me(jo)).offers, []);
  // Copying your own app again picks free names, without mixing up old and new.
  const again = await as(alex)('fork_gui', { id: src.id, name: 'Second' });
  assert.deepEqual(again.tables, ['alex.workouts_2']);
});

test('files follow the group, and apps read only their own group\'s', async () => {
  const personal = (await me(alex)).groups[0].id;
  await as(alex)('register_file', { path: 'alex/private.jpg' });
  await as(alex)('register_file', { path: 'alex/trip.jpg', group_id: trip });
  await assert.rejects(as(sam)('register_file', { path: 'alex/evil.jpg' }), /your own folder/);
  const paths = ['alex/private.jpg', 'alex/trip.jpg', 'alex/unknown.jpg'];
  assert.deepEqual(await as(sam)('allowed_files', { paths }), { 'alex/trip.jpg': trip });
  assert.deepEqual(await as(jo)('allowed_files', { paths }), {});
  assert.deepEqual(await as(alex)('allowed_files', { paths }), { 'alex/private.jpg': personal, 'alex/trip.jpg': trip, 'alex/unknown.jpg': personal });
  const { id } = await as(alex)('create_gui', { name: 'Photos', code: code('1'), group_id: trip });
  assert.deepEqual(await as(alex)('allowed_files', { paths, gui: id }), { 'alex/trip.jpg': trip });
  await assert.rejects(as(alex)('register_file', { path: 'alex/private.jpg', gui: id }), /another group/);
  await assert.rejects(agent(alexKey)('register_file', { path: 'alex/private.jpg', group_id: trip }), /Only a person/);
  // The storage rule itself, as a signed-in member.
  const c = await db.pool.connect();
  try {
    await c.query('begin');
    await c.query(`insert into storage.objects (bucket_id, name) values ('files', 'alex/private.jpg'), ('files', 'alex/trip.jpg'), ('files', 'alex/unknown.jpg')`);
    await c.query('alter table storage.objects enable row level security; grant usage on schema storage to authenticated; grant select on storage.objects to authenticated');
    await c.query(`select set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: sam.id, email: sam.email })]);
    assert.deepEqual((await c.query('select name from storage.objects')).rows.map((r) => r.name), ['alex/trip.jpg']);
  } finally { await c.query('rollback'); c.release(); }
});

test('removing someone from Potluck leaves their groups to the others', async () => {
  const kim = await db.addMember('kim');
  const g = await as(kim)('create_group', { name: 'Kims' });
  await as(kim)('add_to_group', { group_id: g, username: 'jo' });
  await as(kim)('create_table', { name: 'stuff', group_id: g });
  await db.pool.query(`select public.remove_user('kim@example.com')`);
  const d = await me(jo);
  assert.equal(d.groups.find((x) => x.id === g).owner, 'jo');
  assert.ok(!d.tables.some((t) => t.table === 'kim.stuff'));
});

test('two apps share files as they share tables: linking, moving, borrowing, undo', async () => {
  const sue = await db.addMember('sue'), tom = await db.addMember('tom'), jon = await db.addMember('jon');
  const both = await as(sue)('create_group', { name: 'Both' });
  for (const username of ['tom', 'jon']) await as(sue)('add_to_group', { group_id: both, username });
  const mine = (await as(sue)('describe')).groups.find((g) => g.personal).id;
  const make = async (name) => (await as(sue)('create_gui', { name, code: 'x', group_id: both })).id;
  const album = await make('Album'), map = await make('Map');
  const pics = ['sue/pics/1.jpg', 'sue/pics/2.jpg'];
  for (const path of [...pics, 'sue/pics/own.jpg']) await as(sue)('register_file', { path, gui: album });
  const can = async (who, gui) => Object.keys(await as(who)('allowed_files', { paths: pics, gui })).length;
  const group = async (path) => (await db.pool.query('select group_id from app.files where path = $1', [path])).rows[0].group_id;
  const undoLast = async () => { const c = (await as(sue)('recent_changes', {}))[0]; await as(sue)(c.undo.fn, c.undo.args); return c.what; };

  // Opening a file links it; a listing alone doesn't.
  await as(tom)('allowed_files', { paths: pics, gui: map });
  assert.deepEqual((await as(sue)('move_preview', { id: album })).shared, []);
  await as(tom)('open_files', { paths: pics, gui: map });
  await as(tom)('open_files', { paths: pics, gui: map });
  assert.deepEqual(await as(sue)('move_preview', { id: album }), { tables: [], files: 3, connectors: [], shared: [{ app: 'Map', tables: [], files: 2, connectors: [] }] });

  // Leaving the shared ones behind: both apps go on working.
  await as(sue)('move_app', { id: album, group_id: mine, shared: false });
  assert.deepEqual([await group(pics[0]), await group('sue/pics/own.jpg')], [both, mine]);
  assert.deepEqual([await can(sue, album), await can(tom, map), await can(tom, album)], [2, 2, 0]);
  assert.deepEqual((await as(sue)('describe')).guis.find((g) => g.id === album).borrows, pics);
  await undoLast();
  assert.deepEqual([await group(pics[0]), await group('sue/pics/own.jpg'), await can(tom, album)], [both, both, 2]);

  // Taking them along: the other app keeps them only for people who can see them.
  await as(sue)('move_app', { id: album, group_id: mine });
  assert.deepEqual([await group(pics[0]), await can(sue, map), await can(tom, map)], [mine, 2, 0]);
  // Someone who can't see them changes that app: it needs asking again, by folder.
  await as(tom)('update_gui_code', { id: map, code: 'y' });
  assert.equal(await can(sue, map), 0);
  assert.deepEqual((await as(tom)('describe')).guis.find((g) => g.id === map).asks.files, [], 'tom isn\'t told');
  assert.deepEqual((await as(sue)('describe')).guis.find((g) => g.id === map).asks.files, [{ folder: 'sue/pics', files: 2, group: mine }]);
  await as(tom)('approve_app', { id: map, folders: ['sue/pics'] });
  assert.equal(await can(sue, map), 0, 'tom can\'t allow what he can\'t see');
  await as(sue)('approve_app', { id: map, folders: ['sue/pics'] });
  assert.equal(await can(sue, map), 2);
  await as(sue)('undo_change', { change: (await as(sue)('recent_changes', {})).find((c) => /Moved Album/.test(c.what)).undo.args.change });
  assert.equal(await can(jon, map), 2);

  // Asking for a file of another group waits; nobody can link one they can't see.
  await as(sue)('register_file', { path: 'sue/secret.txt' });
  await assert.rejects(as(tom)('link_files', { id: map, paths: ['sue/secret.txt'] }), /File not found/);
  assert.deepEqual((await as(sue)('link_files', { id: map, paths: ['sue/secret.txt'] })).waiting_for_approval, ['files in sue']);
  assert.deepEqual(await as(sue)('open_files', { paths: ['sue/secret.txt'], gui: map }), {});
  await as(sue)('approve_app', { id: map, folders: ['sue'], allow: false });
  assert.deepEqual((await as(sue)('describe')).guis.find((g) => g.id === map).asks.files, []);

  // Deleting a file or an app, and undoing it, brings every link back.
  const links = async () => (await db.pool.query('select gui_id, path, approved from app.gui_files where gui_id = any($1) order by 1, 2', [[album, map]])).rows, before = await links();
  const change = await as(sue)('file_set_aside', { path: pics[0], trash: 'sue/.trash/1/pics/1.jpg', removed: true });
  assert.equal((await links()).length, before.length - 2);
  await as(sue)('file_restored', { change });
  assert.deepEqual(await links(), before);
  await as(sue)('delete_gui', { id: map });
  assert.equal(await undoLast(), 'Deleted the app Map');
  assert.deepEqual(await links(), before);
});
