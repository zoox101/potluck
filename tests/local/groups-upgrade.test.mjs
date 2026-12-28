// The groups migration on a site that already has members, apps, tables and files, applied the way Supabase
// applies it: by an admin that isn't a superuser.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { buildDatabase } from './server.mjs';

let db, will, kevin, map, hidden;
const as = (user) => (fn, args) => db.call(fn, args, { user });
before(async () => {
  db = await buildDatabase('potluck_upgrade_db', {
    until: '20261227000000_groups.sql',
    before: async (old) => {
      kevin = await old.addMember('kevin');
      will = await old.addMember('will');
      const w = (fn, args) => old.call(fn, args, { user: will });
      await w('create_table', { name: 'places', columns: [{ name: 'name', type: 'text' }] });
      await w('create_table', { name: 'plans', columns: [{ name: 'name', type: 'text' }] });
      await w('set_table_options', { table_name: 'will.plans', shared: true, history: true });
      await w('insert_row', { table_name: 'will.places', data: { name: 'A' } });
      await w('insert_row', { table_name: 'will.plans', data: { name: 'P' } });
      map = (await w('create_gui', { name: 'Map', reads: ['will.places'], code: `<script>L.tileLayer('https://{s}.tile.example.org/{z}'); fetch("https://api.example.com/v1"); 'will.plans'; 'will.plans_old'; 'https://\${s}.cdn.example.net/'</script>` })).id;
      hidden = (await w('create_gui', { name: 'Draft', visibility: 'hidden', code: 'x' })).id;
      await old.pool.query(`insert into storage.objects (bucket_id, name) values ('files', 'will/a.jpg')`);
    },
  });
});
after(() => db?.end());

test('everything goes into Ha Family, made by will, with every member', async () => {
  const d = await as(kevin)('describe');
  const ha = d.groups.find((g) => g.name === 'Ha Family');
  assert.deepEqual([ha.owner, ha.members, ha.personal], ['will', ['kevin', 'will'], false]);
  assert.deepEqual(d.tables.map((t) => [t.table, t.group]), [['will.places', ha.id], ['will.plans', ha.id]]);
  assert.deepEqual(d.guis.map((g) => g.group), [ha.id, ha.id]);
  assert.deepEqual(await as(kevin)('allowed_files', { paths: ['will/a.jpg'] }), { 'will/a.jpg': ha.id });
});

test('apps keep the tables they use, including ones they never listed', async () => {
  const g = await as(kevin)('describe_gui', { id: map });
  assert.deepEqual(g.reads, ['will.places', 'will.plans']);
  assert.deepEqual(g.asks, { files: [], tables: [], connectors: [] });
});

test('hidden apps become ordinary ones, and nothing can be hidden any more', async () => {
  assert.equal((await as(will)('describe_gui', { id: hidden })).visibility, 'default');
  await assert.rejects(as(will)('update_gui_metadata', { id: hidden, visibility: 'hidden' }), /check constraint/);
  assert.equal((await as(will)('update_gui_metadata', { id: hidden, visibility: 'starred' })).visibility, 'starred');
});

test('row rules survive: shared tables stay shared, others stay their owners\'', async () => {
  const id = async (t) => (await db.pool.query(`select id from ${t}`)).rows[0].id;
  await as(kevin)('update_row', { table_name: 'will.plans', id: await id('will.plans'), data: { name: 'K' } });
  await assert.rejects(as(kevin)('update_row', { table_name: 'will.places', id: await id('will.places'), data: { name: 'K' } }), /not yours/);
  assert.equal((await as(kevin)('sync_pull', { since: 0 })).changes.length, 2);
});

test('someone who joins later sees nothing until they\'re added', async () => {
  const dana = await db.addMember('dana');
  assert.deepEqual((await as(dana)('describe')).tables, []);
  await as(will)('add_to_group', { group_id: (await as(will)('describe')).groups.find((g) => g.name === 'Ha Family').id, username: 'dana' });
  assert.equal((await as(dana)('describe')).tables.length, 2);
});

test('the migration needs no superuser', async () => {
  const other = await buildDatabase('potluck_owner_db', {
    until: '20261227000000_groups.sql',
    before: async (old) => {
      await old.addMember('will');
      // Hand everything to an ordinary admin, as on Supabase, and carry on as that role.
      await old.pool.query(`create role site_admin createrole nologin;
        grant anon, authenticated, service_role to site_admin with admin option;
        do $$ declare r record; begin
          for r in select nspname from pg_namespace where nspname in ('app', 'public', 'will') loop execute format('alter schema %I owner to site_admin', r.nspname); end loop;
          for r in select schemaname s, tablename t from pg_tables where schemaname in ('app', 'will') loop execute format('alter table %I.%I owner to site_admin', r.s, r.t); end loop;
          for r in select oid::regprocedure as f from pg_proc where pronamespace in ('app'::regnamespace, 'public'::regnamespace) loop execute format('alter function %s owner to site_admin', r.f); end loop;
        end $$;
        alter table storage.objects owner to site_admin; alter publication supabase_realtime owner to site_admin;
        grant usage on schema auth, extensions, storage to site_admin; grant select on all tables in schema auth to site_admin;
        grant create on database postgres to site_admin;
        set role site_admin;`);
    },
  }).catch((err) => { throw new Error(`as an ordinary admin: ${err.message} ${err.where ?? ''}`); });
  const { rows } = await other.pool.query(`select current_user as who, pg_get_userbyid(proowner) as owner from pg_proc where proname = 'run_sql'`);
  assert.deepEqual(rows, [{ who: 'site_admin', owner: 'potluck_sql' }]);
  await other.end();
});
