-- Row history and table keys, both opt-in per table with set_table_options (table owner only):
--  * history: before a row is edited or deleted, the row as it was goes to app.row_history, with who changed it
--    and when. Reads of the table see only current rows; row_history lists a row's earlier versions and
--    restore_row puts one back (which itself saves the version it replaces). The newest 50 versions of each
--    row are kept.
--  * key: columns whose values identify a row, so the table holds at most one row per value (one plan per
--    day, say). It's a unique index, so the database refuses a second row whatever writes it.
--  * shared: any member can edit and delete any row, not only their own (rows keep their owner). Meant to go
--    with history, so nothing anyone changes is lost.
-- describe() shows each table's settings. Nothing changes for a table until its owner turns these on.

create table app.row_history (
  version bigint generated always as identity primary key,
  table_name text not null,             -- owner.table
  row_id bigint not null,
  op text not null check (op in ('update', 'delete')),
  row jsonb not null,                   -- the row before the change
  changed_by uuid,                      -- null for changes made outside the API (an admin, a migration)
  changed_at timestamptz not null default now()
);
create index row_history_row on app.row_history (table_name, row_id, version desc);
revoke all on app.row_history from public, anon, authenticated;

create function app.keep_history() returns trigger language plpgsql security definer set search_path = '' as $$
declare tbl text := tg_table_schema || '.' || tg_table_name; cutoff bigint;
begin
  -- An edit that changes nothing but updated_at isn't worth a version.
  if tg_op = 'UPDATE' and (to_jsonb(old) - 'updated_at') = (to_jsonb(new) - 'updated_at') then return null; end if;
  insert into app.row_history (table_name, row_id, op, row, changed_by)
    values (tbl, old.id, lower(tg_op), to_jsonb(old), app.uid());
  select h.version into cutoff from app.row_history h
    where h.table_name = tbl and h.row_id = old.id order by h.version desc offset 50 limit 1;
  if cutoff is not null then
    delete from app.row_history h where h.table_name = tbl and h.row_id = old.id and h.version <= cutoff;
  end if;
  return null;
end $$;

-- The key's index is named after the table, so it can be found again (and dropped) by name.
create function app.key_index(fq text) returns text language sql immutable set search_path = '' as $$
  select left('potluck_key_' || split_part(replace(fq, '"', ''), '.', 2), 63)
$$;

-- {history, key, shared} for one table (key is null when it has none).
create function app.table_options(fq text) returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'history', exists (select 1 from pg_trigger where tgrelid = fq::regclass and tgname = 'history' and not tgisinternal),
    'key', (select to_jsonb(array_agg(a.attname order by k.ord))
            from pg_index i
            join pg_class ic on ic.oid = i.indexrelid
            cross join lateral unnest(i.indkey) with ordinality k(attnum, ord)
            join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
            where i.indrelid = fq::regclass and ic.relname = app.key_index(fq)),
    'shared', exists (select 1 from pg_policy where polrelid = fq::regclass and polname = 'edit_shared'))
$$;

create function public.set_table_options(table_name text, history boolean default null, key text[] default null,
                                         shared boolean default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare fq text := app.resolve(table_name); idx text := app.key_index(fq); col text; dupes bigint; cols text;
        sname text := split_part(table_name, '.', 1); tname text := split_part(table_name, '.', 2);
begin
  if sname <> app.require_user() then
    raise exception 'Only % can change the settings of %', sname, table_name;
  end if;
  if history is true then
    execute format('drop trigger if exists history on %s', fq);
    execute format('create trigger history after update or delete on %s for each row execute function app.keep_history()', fq);
  elsif history is false then
    execute format('drop trigger if exists history on %s', fq);
  end if;
  if shared is not null then
    execute format('drop policy if exists edit on %1$s; drop policy if exists remove on %1$s; '
                   'drop policy if exists edit_shared on %1$s; drop policy if exists remove_shared on %1$s', fq);
    if shared then
      execute format('create policy edit_shared on %s for update to anon, authenticated using ((select app.is_member())) with check ((select app.is_member()))', fq);
      execute format('create policy remove_shared on %s for delete to anon, authenticated using ((select app.is_member()))', fq);
    else  -- as app.secure_table makes them
      execute format('create policy edit on %s for update to anon, authenticated using (owned_by = (select app.uid())) with check (owned_by = (select app.uid()))', fq);
      execute format('create policy remove on %s for delete to anon, authenticated using (owned_by = (select app.uid()))', fq);
    end if;
  end if;
  if key is not null then
    if cardinality(key) = 0 then
      execute format('drop index if exists %I.%I', sname, idx);
    else
      foreach col in array key loop
        if col in ('id', 'owned_by', 'created_at', 'updated_at') then
          raise exception '% can''t be part of a key: % is set automatically', col, col;
        end if;
        if not exists (select 1 from information_schema.columns c
                       where c.table_schema = sname and c.table_name = tname
                         and c.column_name = col) then
          raise exception 'Unknown column "%" in %', col, table_name;
        end if;
      end loop;
      select string_agg(format('%I', k), ', ') into cols from unnest(key) k;
      execute format('select count(*) from (select 1 from %s group by %s having count(*) > 1) d', fq, cols) into dupes;
      if dupes > 0 then
        raise exception '% has % values of (%) shared by more than one row; keep one row for each before setting the key',
          table_name, dupes, array_to_string(key, ', ');
      end if;
      execute format('drop index if exists %I.%I', sname, idx);
      execute format('create unique index %I on %s (%s)', idx, fq, cols);
    end if;
  end if;
  return jsonb_build_object('table', table_name) || app.table_options(fq);
end $$;

-- Earlier versions of one row, newest first: [{version, op, changed_by, changed_at, row}], where op says what
-- replaced it (an edit or a delete) and changed_by is a username. Anyone who can read the table can read them.
create function public.row_history(table_name text, id bigint, max_versions int default 50) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare fq text := app.resolve(table_name); tbl text := replace(fq, '"', '');
begin
  perform app.require_user();
  return coalesce((
    select jsonb_agg(jsonb_build_object('version', h.version, 'op', h.op, 'changed_by', u.username,
                                        'changed_at', h.changed_at, 'row', h.row) order by h.version desc)
    from (select * from app.row_history h where h.table_name = tbl and h.row_id = id
          order by h.version desc limit least(greatest(coalesce(max_versions, 50), 1), 500)) h
    left join app.users u on u.id = h.changed_by), '[]');
end $$;

-- Puts an earlier version back: the row is edited back to it, or added again if it was deleted (with its old
-- id). Whoever could edit the row can: its owner, or any member in a shared table. Returns the row as it now is.
create function public.restore_row(table_name text, version bigint) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare fq text := app.resolve(table_name); tbl text := replace(fq, '"', ''); h record; cur jsonb; data jsonb; cols text; r jsonb;
        anyone boolean := (app.table_options(fq)->>'shared')::boolean;
begin
  perform app.require_user();
  select * into h from app.row_history x where x.version = restore_row.version and x.table_name = tbl;
  if h is null then raise exception 'No version % of a row in %', version, table_name; end if;
  if not anyone and (h.row->>'owned_by')::uuid is distinct from app.uid() then
    raise exception 'Only the row''s owner can restore it';
  end if;
  execute format('select to_jsonb(t) from %s t where t.id = $1', fq) using h.row_id into cur;
  if not anyone and cur is not null and (cur->>'owned_by')::uuid is distinct from app.uid() then
    raise exception 'Only the row''s owner can restore it';
  end if;
  -- Columns the table still has (some may have been dropped since).
  select jsonb_object_agg(e.key, e.value) into data
    from jsonb_each(h.row) e
    where e.key in (select c.column_name from information_schema.columns c
                    where c.table_schema = split_part(tbl, '.', 1) and c.table_name = split_part(tbl, '.', 2));
  if cur is not null then
    data := data - 'id' - 'owned_by' - 'created_at' - 'updated_at';
    select string_agg(format('%I', k), ', ') into cols from jsonb_object_keys(data) k;
    execute format('update %1$s as t set (%2$s) = (select %2$s from jsonb_populate_record(null::%1$s, $1)) where t.id = $2 returning to_jsonb(t)', fq, cols)
      using data, h.row_id into r;
  else
    data := data - 'updated_at';
    select string_agg(format('%I', k), ', ') into cols from jsonb_object_keys(data) k;
    execute format('insert into %1$s as t (%2$s) select %2$s from jsonb_populate_record(null::%1$s, $1) returning to_jsonb(t)', fq, cols)
      using data into r;
  end if;
  return r;
end $$;

revoke execute on function public.set_table_options, public.row_history, public.restore_row from public;
grant execute on function public.set_table_options, public.row_history, public.restore_row to anon, authenticated;
revoke execute on function app.keep_history, app.table_options, app.key_index from public;

-- A dropped table takes its history with it (a new table of the same name starts clean).
create or replace function public.drop_table(table_name text, force boolean default false) returns text language plpgsql security definer set search_path = '' as $$
declare fq text := app.guard(table_name, force);
begin
  execute format('drop table %s', fq);
  delete from app.row_history h where h.table_name = drop_table.table_name;
  return table_name;
end $$;

-- describe(): each table also says whether it keeps history and what its key is.
create or replace function public.describe_all() returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'me', app.me(),
    'tables', coalesce((
      select jsonb_agg(jsonb_build_object(
          'table', c.tbl, 'owner', c.owner, 'columns', c.cols,
          'read_by', (select coalesce(jsonb_agg(g.id), '[]') from app.guis g where c.tbl = any(g.reads)))
          || app.table_options(format('%I.%I', c.owner, c.name))
        order by c.tbl)
      from (
        select table_schema as owner, table_name as name, table_schema || '.' || table_name as tbl,
               jsonb_agg(jsonb_build_object('name', column_name, 'type', data_type) order by ordinal_position) as cols
        from information_schema.columns
        where table_schema in (select username from app.users)
        group by table_schema, table_name) c), '[]'),
    'guis', coalesce((
      select jsonb_agg(public.describe_gui(g.id) order by g.updated_at desc) from app.guis g), '[]'))
$$;
