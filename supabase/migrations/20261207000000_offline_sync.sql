-- Offline sync. The shell keeps a full copy of every member table on the device (in PGlite) and syncs
-- whenever a connection works:
--  * Every row change takes the next number of one global sequence and records it in app.row_versions.
--    sync_pull returns the changes after a device's cursor; a deleted row comes back with row = null.
--    Writers take numbers one transaction at a time (held until commit), so numbers become visible in
--    order: a device that has seen change n has seen every change before it.
--  * Row ids are made on the device, so a row added offline keeps its id. They are time-ordered bigints:
--    milliseconds since 2026-01-01 times 4096 plus 12 random bits. app.new_id() makes the same kind on
--    the server for rows added without an id, so newer rows always have larger ids.
--  * insert_row accepts an `id`. If that row already exists and is the caller's, it is returned
--    unchanged, so a device can safely retry an insert whose reply it never got.

create function app.new_id() returns bigint language sql volatile set search_path = '' as $$
  select ((extract(epoch from clock_timestamp()) * 1000)::bigint - 1767225600000) * 4096 + floor(random() * 4096)::bigint
$$;
grant execute on function app.new_id to anon, authenticated;

create sequence app.change_seq;
create table app.row_versions (
  table_name text not null,  -- owner.table
  row_id bigint not null,
  seq bigint not null,
  primary key (table_name, row_id)
);
create index row_versions_seq on app.row_versions (seq);

create function app.track_change() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(7243100);  -- one writer at a time until commit; see the top of this file
  insert into app.row_versions (table_name, row_id, seq)
    values (tg_table_schema || '.' || tg_table_name, case when tg_op = 'DELETE' then old.id else new.id end, nextval('app.change_seq'))
    on conflict (table_name, row_id) do update set seq = excluded.seq;
  return null;
end $$;

-- Device-made ids and change tracking for one table.
create function app.enable_sync(fq text) returns void language plpgsql security definer set search_path = '' as $$
begin
  execute format('alter table %s alter column id drop identity if exists', fq);
  execute format('alter table %s alter column id set default app.new_id()', fq);
  execute format('drop trigger if exists track on %s', fq);
  execute format('create trigger track after insert or update or delete on %s for each row execute function app.track_change()', fq);
end $$;

create or replace function public.create_table(name text, columns jsonb default '[]') returns text language plpgsql security definer set search_path = '' as $$
declare owner text := app.require_user(); fq text; cols text := ''; spec jsonb;
begin
  if name !~ '^[a-z][a-z0-9_]{0,62}$' then raise exception 'Invalid table name "%"', name; end if;
  fq := format('%I.%I', owner, name);
  if to_regclass(fq) is not null then raise exception 'Table %.% already exists', owner, name; end if;
  for spec in select * from jsonb_array_elements(columns) loop
    cols := cols || ', ' || app.column_sql(spec);
  end loop;
  execute format('create table %s (
      id bigint primary key default app.new_id(),
      owned_by uuid not null references app.users,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()%s)', fq, cols);
  perform app.secure_table(fq);
  perform app.enable_sync(fq);
  execute format('create trigger touch before update on %s for each row execute function app.touch()', fq);
  execute format('alter publication supabase_realtime add table %s', fq);
  return owner || '.' || name;
end $$;

-- Existing tables: switch to app.new_id(), track changes, and record every current row as a change.
do $$
declare t record;
begin
  for t in select table_schema, table_name from information_schema.tables
           where table_schema in (select username from app.users) and table_type = 'BASE TABLE' order by 1, 2 loop
    perform app.enable_sync(format('%I.%I', t.table_schema, t.table_name));
    execute format('insert into app.row_versions (table_name, row_id, seq) select %L, id, nextval(''app.change_seq'') from %I.%I order by id',
                   t.table_schema || '.' || t.table_name, t.table_schema, t.table_name);
  end loop;
end $$;

create or replace function public.insert_row(table_name text, data jsonb) returns jsonb language plpgsql set search_path = '' as $$
declare fq text := app.resolve(table_name); rid bigint; owner uuid; cols text; r jsonb;
begin
  perform app.require_user();
  if jsonb_typeof(data) = 'object' and data ? 'id' then
    if coalesce(data->>'id', '') !~ '^[1-9][0-9]{0,17}$' then raise exception 'id must be a positive whole number'; end if;
    rid := (data->>'id')::bigint;
    execute format('select to_jsonb(t), t.owned_by from %s t where t.id = $1', fq) using rid into r, owner;
    if r is not null then
      if owner = app.uid() then return r; end if;  -- a retried insert
      raise exception 'Row id % of % is already taken', rid, table_name;
    end if;
    data := data - 'id';
  end if;
  cols := app.data_columns(data);
  execute format('insert into %1$s as t (id, %2$s) select coalesce($2, app.new_id()), %2$s from jsonb_populate_record(null::%1$s, $1) returning to_jsonb(t)', fq, cols)
    using data, rid into r;
  return r;
end $$;

-- Changes after `since` (a sequence number; 0 for everything), oldest first, at most max_changes per call:
-- {seq: the cursor to send next time, more: whether more changes are waiting, changes: [{t, id, row}],
--  users: [{id, username, created_at}]}. row is the row as it is now, or null once deleted.
create function public.sync_pull(since bigint default 0, max_changes int default 1000) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare lim int := least(greatest(coalesce(max_changes, 1000), 1), 5000); last bigint := coalesce(since, 0);
        c record; n int := 0; more boolean := false; r jsonb; changes jsonb[] := '{}';
begin
  perform app.require_user();
  for c in select v.table_name, v.row_id, v.seq from app.row_versions v where v.seq > last order by v.seq limit lim + 1 loop
    n := n + 1;
    if n > lim then more := true; exit; end if;
    last := c.seq;
    if to_regclass(c.table_name) is null then continue; end if;  -- the table was dropped
    execute format('select to_jsonb(t) from %I.%I t where t.id = $1', split_part(c.table_name, '.', 1), split_part(c.table_name, '.', 2))
      using c.row_id into r;
    changes := changes || jsonb_build_object('t', c.table_name, 'id', c.row_id, 'row', r);
  end loop;
  return jsonb_build_object('seq', last, 'more', more, 'changes', to_jsonb(changes),
    'users', (select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'username', u.username, 'created_at', u.created_at)), '[]') from app.users u));
end $$;

-- Every row of one table, or only the rows with these ids (ids that are missing were deleted):
-- {seq: the latest change number, rows: [...]}. Devices use it after a table's columns change.
create function public.sync_table(table_name text, ids bigint[] default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare fq text := app.resolve(table_name); r jsonb;
begin
  perform app.require_user();
  execute format('select coalesce(jsonb_agg(to_jsonb(t) order by t.id), ''[]'') from %s t where $1 is null or t.id = any($1)', fq)
    using ids into r;
  return jsonb_build_object('seq', (select coalesce(max(v.seq), 0) from app.row_versions v), 'rows', r);
end $$;

revoke execute on function public.sync_pull, public.sync_table from public;
grant execute on function public.sync_pull, public.sync_table to anon, authenticated;
