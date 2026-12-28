-- Undo: nothing an app, an agent or a member does through Potluck destroys anything.
--  * Rows: every table keeps the earlier versions of its rows (it used to be a setting). undo_rows puts back a
--    whole stretch of edits and deletes at once.
--  * app.changes records everything else that replaces or removes something, with what it takes to reverse it.
--    A deleted table moves, whole, to a schema nobody can reach; a deleted app or column is kept as data; a
--    deleted or replaced file is moved aside in storage, under <owner>/.trash.
--  * recent_changes lists it all, each entry with the call that undoes it. Undoing follows the same rules as doing: what shares something needs a person.

create table app.changes (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  by_user uuid references app.users on delete cascade,
  by_agent boolean not null default false,
  kind text not null,
  what text not null,                                        -- for people: 'Deleted the app Trip'
  gui_id uuid,                                               -- set for changes any member of the app's group can undo
  data jsonb not null,
  undone_at timestamptz
);
create index changes_by on app.changes (by_user, id desc);
create index changes_gui on app.changes (gui_id, id desc);
create index row_history_when on app.row_history (changed_at desc);
revoke all on app.changes from public, anon, authenticated;

create function app.log_change(kind text, what text, gui uuid, data jsonb) returns bigint language sql security definer set search_path = '' as $$
  insert into app.changes (by_user, by_agent, kind, what, gui_id, data)
    values (app.uid(), auth.uid() is null, kind, what, gui, data) returning id
$$;

-- A group the caller may put something back into: the one it was in, or "Just me" if they've left it.
create function app.group_or_mine(gid uuid) returns uuid language sql security definer set search_path = '' as $$
  select case when app.in_group(gid) then gid else app.personal_group(app.uid()) end
$$;

-- ---------- rows ----------

create or replace function app.enable_sync(fq text) returns void language plpgsql security definer set search_path = '' as $$
begin
  execute format('alter table %s alter column id drop identity if exists', fq);
  execute format('alter table %s alter column id set default app.new_id()', fq);
  execute format('drop trigger if exists track on %s', fq);
  execute format('create trigger track after insert or update or delete on %s for each row execute function app.track_change()', fq);
  execute format('drop trigger if exists history on %s', fq);
  execute format('create trigger history after update or delete on %s for each row execute function app.keep_history()', fq);
end $$;
do $$ declare t record; begin
  for t in select table_name from app.tables loop
    perform app.enable_sync(format('%I.%I', split_part(t.table_name, '.', 1), split_part(t.table_name, '.', 2)));
  end loop;
end $$;

-- Put back every row edited or deleted in a table between two moments (by one member, if given), as it was
-- before. Only rows the caller could edit. Rows added in that time stay. Returns {restored, skipped}.
create function public.undo_rows(table_name text, since timestamptz, until timestamptz default null, username text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare fq text := app.resolve(table_name); h record; who uuid; done int := 0; skipped int := 0; cur uuid;
        mine boolean := split_part(table_name, '.', 1) = app.require_user();
begin
  if since is null then raise exception 'since is required'; end if;
  if username is not null then
    select u.id into who from app.users u where u.username = username;
    if who is null then raise exception 'No member named "%"', username; end if;
  end if;
  for h in select distinct on (x.row_id) x.version, x.row_id, (x.row->>'owned_by')::uuid as owner from app.row_history x
           where x.table_name = table_name and x.changed_at >= since and x.changed_at <= coalesce(until, now())
             and (who is null or x.changed_by = who)
           order by x.row_id, x.version loop
    begin
      if mine then  -- the table's owner may also have reassigned the row
        execute format('select owned_by from %s where id = $1', fq) into cur using h.row_id;
        if cur is distinct from h.owner and h.owner = app.uid() and cur is not null then
          execute format('update %s set owned_by = $1 where id = $2', fq) using h.owner, h.row_id;
        end if;
      end if;
      perform public.restore_row(table_name, h.version);
      done := done + 1;
    exception when others then skipped := skipped + 1;  -- not theirs, or its key is taken by a newer row
    end;
  end loop;
  return jsonb_build_object('restored', done, 'skipped', skipped);
end $$;

-- ---------- table settings ----------

create or replace function public.set_table_options(table_name text, history boolean default null, key text[] default null,
                                                    shared boolean default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare fq text := app.resolve(table_name); idx text := app.key_index(fq); col text; dupes bigint; cols text; was jsonb := app.table_options(fq);
        sname text := split_part(table_name, '.', 1); tname text := split_part(table_name, '.', 2);
begin
  if sname <> app.require_user() then
    raise exception 'Only % can change the settings of %', sname, table_name;
  end if;
  if history is false then raise exception 'Every table keeps history, so that anything can be undone'; end if;
  if shared is not null then perform app.row_rules(fq, shared); end if;
  if key is not null then
    if cardinality(key) = 0 then
      execute format('drop index if exists %I.%I', sname, idx);
    else
      foreach col in array key loop
        if col in ('id', 'owned_by', 'created_at', 'updated_at') then
          raise exception '% can''t be part of a key: % is set automatically', col, col;
        end if;
        if not exists (select 1 from information_schema.columns c
                       where c.table_schema = sname and c.table_name = tname and c.column_name = col) then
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
  if app.table_options(fq) <> was then
    perform app.log_change('table_settings', 'Changed the settings of the table ' || table_name, null, was || jsonb_build_object('table', table_name));
  end if;
  return jsonb_build_object('table', table_name) || app.table_options(fq);
end $$;

-- ---------- deleted tables and columns ----------

create or replace function public.drop_table(table_name text, force boolean default false) returns text language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare fq text := app.guard(table_name, force); c bigint; bin text;
begin
  c := app.log_change('delete_table', 'Deleted the table ' || table_name, null, jsonb_build_object('table', table_name,
    'group', (select t.group_id from app.tables t where t.table_name = table_name),
    'apps', (select coalesce(jsonb_agg(jsonb_build_object('gui_id', x.gui_id, 'approved', x.approved)), '[]') from app.gui_tables x where x.table_name = table_name)));
  bin := 'app_trash_' || c;
  execute format('create schema %I', bin);
  execute format('alter publication supabase_realtime drop table %s', fq);
  execute format('alter table %s set schema %I', fq, bin);
  update app.row_history h set table_name = bin || '.' || split_part(table_name, '.', 2) where h.table_name = table_name;
  delete from app.tables t where t.table_name = table_name;
  return table_name;
end $$;

create or replace function public.drop_column(table_name text, column_name text, force boolean default false) returns text language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare fq text := app.guard(table_name, force); a record; vals jsonb; key jsonb := app.table_options(fq)->'key';
begin
  if column_name in ('id', 'owned_by', 'created_at', 'updated_at') then raise exception 'Cannot drop %', column_name; end if;
  select format_type(x.atttypid, x.atttypmod) as type, x.attnotnull as required into a
    from pg_catalog.pg_attribute x where x.attrelid = fq::regclass and x.attname = column_name and x.attnum > 0 and not x.attisdropped;
  if a is null then raise exception 'Unknown column "%" in %', column_name, table_name; end if;
  execute format('select coalesce(jsonb_object_agg(t.id, to_jsonb(t.%1$I)), ''{}'') from %2$s t where t.%1$I is not null', column_name, fq) into vals;
  perform app.log_change('delete_column', format('Deleted the column %s of %s', column_name, table_name), null, jsonb_build_object(
    'table', table_name, 'column', column_name, 'type', a.type, 'required', a.required, 'values', vals,
    'key', case when key ? column_name then key end));
  execute format('alter table %s drop column %I', fq, column_name);
  return table_name;
end $$;

-- ---------- apps ----------

create or replace function public.delete_gui(id uuid) returns uuid language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare g app.guis;
begin
  perform app.require_user();
  select * into g from app.guis x where x.id = id and x.owner = app.uid() and app.in_group(x.group_id);
  if g.id is null then raise exception 'GUI % not found or not yours', id; end if;
  perform app.log_change('delete_app', 'Deleted the app ' || g.name, null, jsonb_build_object('app', to_jsonb(g),
    'versions', (select jsonb_agg(to_jsonb(v)) from app.gui_versions v where v.gui_id = id),
    'tables', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from app.gui_tables x where x.gui_id = id),
    'files', (select coalesce(jsonb_agg(f.path), '[]') from app.files f where f.gui_id = id)));
  delete from app.guis x where x.id = id;
  return id;
end $$;

-- New code, and new names, icons and so on, however they were made.
create function app.note_code() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.version > 1 then
    perform app.log_change('code', format('Changed the code of %s (now version %s)', (select g.name from app.guis g where g.id = new.gui_id), new.version),
      new.gui_id, jsonb_build_object('version', (select max(v.version) from app.gui_versions v where v.gui_id = new.gui_id and v.version < new.version)));
  end if;
  return null;
end $$;
create function app.note_settings() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform app.log_change('app_settings', 'Changed the settings of ' || old.name, old.id, jsonb_build_object('name', old.name,
    'description', old.description, 'icon', coalesce(old.icon, ''), 'color', coalesce(old.color, ''), 'visibility', old.visibility));
  return null;
end $$;

-- ---------- moving and groups ----------

create function app.put_table(tbl text, gid uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app.check_move(gid);
  perform app.resolve(tbl);
  if split_part(tbl, '.', 1) <> app.me() then raise exception 'Only % can move %', split_part(tbl, '.', 1), tbl; end if;
  update app.tables t set group_id = gid where t.table_name = tbl;
end $$;

create or replace function public.move_table(table_name text, group_id uuid) returns text language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare old uuid := (select t.group_id from app.tables t where t.table_name = table_name);
begin
  perform app.put_table(table_name, group_id);
  if old <> group_id then
    perform app.log_change('move', format('Moved the table %s to %s', table_name, (select g.name from app.groups g where g.id = group_id)), null,
      jsonb_build_object('tables', jsonb_build_object(table_name, old)));
  end if;
  return table_name;
end $$;

create or replace function public.move_app(id uuid, group_id uuid, tables text[] default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare old uuid; t text; was jsonb;
begin
  perform app.check_move(group_id);
  select g.group_id into old from app.guis g where g.id = id and g.owner = app.uid() and app.in_group(g.group_id);
  if old is null then raise exception 'GUI % not found or not yours', id; end if;
  if tables is null then
    select coalesce(array_agg(x.table_name), '{}') into tables
      from app.gui_tables x join app.tables a on a.table_name = x.table_name
      where x.gui_id = id and x.approved and a.group_id = old and split_part(x.table_name, '.', 1) = app.me();
  end if;
  select coalesce(jsonb_object_agg(a.table_name, a.group_id), '{}') into was from app.tables a where a.table_name = any(tables);
  foreach t in array tables loop perform app.put_table(t, group_id); end loop;
  update app.files f set group_id = group_id where f.gui_id = id and split_part(f.path, '/', 1) = app.me();
  update app.guis g set group_id = group_id, updated_at = now(), updated_by = app.uid() where g.id = id;
  if old <> group_id then
    perform app.log_change('move', format('Moved %s to %s', (select g.name from app.guis g where g.id = id), (select g.name from app.groups g where g.id = group_id)),
      null, jsonb_build_object('app', id, 'group', old, 'tables', was));
  end if;
  return public.describe_gui(id);
end $$;

create or replace function public.rename_group(group_id uuid, name text) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare old text := (select g.name from app.groups g where g.id = group_id);
begin
  perform app.own_group(group_id, 'rename it');
  if nullif(btrim(name), '') is null then raise exception 'name is required'; end if;
  update app.groups g set name = btrim(name) where g.id = group_id;
  perform app.log_change('rename_group', format('Renamed the group %s to %s', old, btrim(name)), null, jsonb_build_object('group', group_id, 'name', old));
end $$;

create or replace function public.remove_from_group(group_id uuid, username text) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare target uuid;
begin
  select u.id into target from app.users u where u.username = lower(btrim(username));
  if target = app.uid() then
    perform app.require_person('leave a group');
    if exists (select 1 from app.groups g where g.id = group_id and g.owner = target) then
      raise exception 'You made this group, so you can''t leave it. Delete it instead.';
    end if;
  else
    perform app.own_group(group_id, 'remove people');
  end if;
  if not exists (select 1 from app.group_members m where m.group_id = group_id and m.user_id = target) then
    raise exception '% isn''t in this group', username;
  end if;
  perform app.take_back(group_id, target);
  delete from app.group_members m where m.group_id = group_id and m.user_id = target;
  if target <> app.uid() then
    perform app.log_change('remove_member', format('Removed %s from %s', lower(btrim(username)), (select g.name from app.groups g where g.id = group_id)),
      null, jsonb_build_object('group', group_id, 'username', lower(btrim(username))));
  end if;
end $$;

create or replace function public.delete_group(group_id uuid) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare m record;
begin
  perform app.own_group(group_id, 'delete it');
  -- What to put back is only the caller's own: other people's things went back to them, and are theirs to share.
  perform app.log_change('delete_group', 'Deleted the group ' || g.name, null, jsonb_build_object('group', to_jsonb(g),
      'members', (select jsonb_agg(x.user_id) from app.group_members x where x.group_id = group_id),
      'apps', (select coalesce(jsonb_agg(x.id), '[]') from app.guis x where x.group_id = group_id and x.owner = app.uid()),
      'tables', (select coalesce(jsonb_agg(x.table_name), '[]') from app.tables x where x.group_id = group_id and split_part(x.table_name, '.', 1) = app.me()),
      'files', (select coalesce(jsonb_agg(x.path), '[]') from app.files x where x.group_id = group_id and split_part(x.path, '/', 1) = app.me())))
    from app.groups g where g.id = group_id;
  for m in select x.user_id from app.group_members x where x.group_id = group_id loop
    perform app.take_back(group_id, m.user_id);
  end loop;
  delete from app.groups g where g.id = group_id;
end $$;

-- Only now, so the functions above aren't noted twice: settings are what a person sees, not the group or dates.
create trigger note_code after insert on app.gui_versions for each row execute function app.note_code();
create trigger note_settings after update on app.guis for each row
  when ((old.name, old.description, old.icon, old.color, old.visibility) is distinct from (new.name, new.description, new.icon, new.color, new.visibility))
  execute function app.note_settings();

-- ---------- files ----------

-- A file was moved or copied aside to `trash` (by the shell or the files function, which do the storage part),
-- because it was deleted (`removed`) or is about to be replaced.
create function public.file_set_aside(path text, trash text, removed boolean) returns bigint
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare me text := app.require_user(); c bigint;
begin
  if split_part(path, '/', 1) <> me or trash not like me || '/.trash/%' then raise exception 'You can only change your own files'; end if;
  c := app.log_change('file', case when removed then 'Deleted the file ' else 'Replaced the file ' end || path, null,
    jsonb_build_object('path', path, 'trash', trash, 'removed', removed) || coalesce(
      (select jsonb_build_object('group', f.group_id, 'gui', f.gui_id) from app.files f where f.path = path), '{}'));
  if removed then delete from app.files f where f.path = path; end if;
  return c;
end $$;

-- The storage part of undoing a file change: {path, trash}. Then file_restored(change) once it's back.
create function public.file_to_restore(change bigint) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r jsonb;
begin
  perform app.require_user();
  select jsonb_build_object('path', c.data->'path', 'trash', c.data->'trash') into r from app.changes c
    where c.id = change and c.kind = 'file' and c.by_user = app.uid() and c.undone_at is null;
  if r is null then raise exception 'Nothing to undo: change % isn''t yours or was already undone', change; end if;
  return r;
end $$;
create function public.file_restored(change bigint) returns text language plpgsql security definer set search_path = '' as $$
declare d jsonb; p text := public.file_to_restore(change)->>'path';
begin
  select c.data into d from app.changes c where c.id = change;
  if d ? 'group' then
    insert into app.files (path, group_id, gui_id)
      values (p, app.group_or_mine((d->>'group')::uuid), (select g.id from app.guis g where g.id = (d->>'gui')::uuid)) on conflict do nothing;
  end if;
  update app.changes c set undone_at = now() where c.id = change;
  return p;
end $$;

-- Nobody deletes a stored file for good through the site.
drop policy "members delete own files" on storage.objects;

-- ---------- undo ----------

create function public.undo_change(change bigint) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare c app.changes; d jsonb; e record; t text; fq text; bin text; gid uuid; g app.guis; note text;
begin
  perform app.require_user();
  select * into c from app.changes x where x.id = change
    and (x.by_user = app.uid() or exists (select 1 from app.guis a where a.id = x.gui_id and app.in_group(a.group_id))) for update;
  if c.id is null then raise exception 'No change % that you can undo', change; end if;
  if c.undone_at is not null then raise exception 'This was already undone'; end if;
  d := c.data; t := d->>'table';
  case c.kind
  when 'delete_table' then
    fq := format('%I.%I', split_part(t, '.', 1), split_part(t, '.', 2)); bin := 'app_trash_' || c.id;
    if to_regclass(fq) is not null then raise exception 'There is a new table named %. Delete that one first.', t; end if;
    execute format('alter table %I.%I set schema %I', bin, split_part(t, '.', 2), split_part(t, '.', 1));
    execute format('drop schema %I', bin);
    execute format('alter publication supabase_realtime add table %s', fq);
    update app.row_history h set table_name = t where h.table_name = bin || '.' || split_part(t, '.', 2);
    insert into app.tables (table_name, group_id) values (t, app.group_or_mine((d->>'group')::uuid));
    insert into app.gui_tables (gui_id, table_name, approved)
      select (x->>'gui_id')::uuid, t, (x->>'approved')::boolean from jsonb_array_elements(d->'apps') x
      where exists (select 1 from app.guis a where a.id = (x->>'gui_id')::uuid) on conflict do nothing;
  when 'delete_column' then
    fq := app.guard(t, true);
    execute format('alter table %s add column %I %s', fq, d->>'column', d->>'type');
    -- Devices sync the values, but the rows weren't edited: no history, no new updated_at.
    execute format('alter table %1$s disable trigger history, disable trigger touch', fq);
    execute format('update %1$s t set %2$I = ($1->>t.id::text)::%3$s where $1 ? t.id::text', fq, d->>'column', d->>'type') using d->'values';
    execute format('alter table %1$s enable trigger history, enable trigger touch', fq);
    if (d->>'required')::boolean then
      begin execute format('alter table %s alter column %I set not null', fq, d->>'column');
      exception when not_null_violation then note := 'Rows added since have no value in it, so it is no longer required.'; end;
    end if;
    if jsonb_typeof(d->'key') = 'array' and jsonb_typeof(app.table_options(fq)->'key') <> 'array' then
      begin perform public.set_table_options(t, null, array(select jsonb_array_elements_text(d->'key')));
      exception when others then note := 'The table''s key could not be set again: ' || sqlerrm; end;
    end if;
  when 'table_settings' then
    perform public.set_table_options(t, null, case when jsonb_typeof(d->'key') = 'array' then array(select jsonb_array_elements_text(d->'key')) else '{}'::text[] end,
      (d->>'shared')::boolean);
  when 'delete_app' then
    g := jsonb_populate_record(null::app.guis, d->'app');
    g.group_id := app.group_or_mine(g.group_id);
    if not exists (select 1 from app.guis a where a.id = g.forked_from) then g.forked_from := null; end if;
    insert into app.guis select g.*;
    alter table app.gui_versions disable trigger note_code;
    insert into app.gui_versions select * from jsonb_populate_recordset(null::app.gui_versions, d->'versions');
    alter table app.gui_versions enable trigger note_code;
    insert into app.gui_tables (gui_id, table_name, approved)
      select g.id, x->>'table_name', (x->>'approved')::boolean from jsonb_array_elements(d->'tables') x
      where exists (select 1 from app.tables a where a.table_name = x->>'table_name') on conflict do nothing;
    update app.files f set gui_id = g.id where f.gui_id is null and f.path in (select jsonb_array_elements_text(d->'files'));
  when 'code' then
    perform public.update_gui_code(c.gui_id, (select v.code from app.gui_versions v where v.gui_id = c.gui_id and v.version = (d->>'version')::int));
  when 'app_settings' then
    perform public.update_gui_metadata(c.gui_id, d->>'name', d->>'description', null, d->>'icon', d->>'color', d->>'visibility');
  when 'move' then
    if d ? 'app' then perform public.move_app((d->>'app')::uuid, (d->>'group')::uuid, '{}'); end if;
    for e in select * from jsonb_each_text(d->'tables') loop perform app.put_table(e.key, e.value::uuid); end loop;
  when 'rename_group' then
    perform public.rename_group((d->>'group')::uuid, d->>'name');
  when 'remove_member' then
    perform public.add_to_group((d->>'group')::uuid, d->>'username');
    note := 'What they had shared there is still private to them; they can share it again.';
  when 'delete_group' then
    perform app.require_person('bring a group back');
    gid := (d->'group'->>'id')::uuid;
    insert into app.groups select * from jsonb_populate_record(null::app.groups, d->'group');
    insert into app.group_members (group_id, user_id) select gid, u.id from app.users u where to_jsonb(u.id::text) in (select jsonb_array_elements(d->'members'));
    -- Only things still in "Just me": anything moved elsewhere since stays there.
    update app.guis x set group_id = gid where x.owner = app.uid() and x.group_id = app.personal_group(app.uid()) and x.id::text in (select jsonb_array_elements_text(d->'apps'));
    update app.tables x set group_id = gid where split_part(x.table_name, '.', 1) = app.me() and x.group_id = app.personal_group(app.uid()) and x.table_name in (select jsonb_array_elements_text(d->'tables'));
    update app.files x set group_id = gid where split_part(x.path, '/', 1) = app.me() and x.group_id = app.personal_group(app.uid()) and x.path in (select jsonb_array_elements_text(d->'files'));
    note := 'What other people had shared there is still private to them; they can share it again.';
  else
    raise exception 'Undo this one with the files function: {"action": "restore", "change": %}', change;
  end case;
  update app.changes x set undone_at = now() where x.id = change;
  return jsonb_strip_nulls(jsonb_build_object('undone', c.what, 'note', note));
end $$;

-- What was changed lately and can still be undone, newest first: [{at, by, agent, what, undo}]. `undo` is the call
-- that reverses it: {fn, args}, where fn 'files' means the files function. Edits and deletes of rows are grouped
-- by table, person and hour, and listed only where the caller could edit those rows.
create function public.recent_changes(max_changes int default 50) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare lim int := least(greatest(coalesce(max_changes, 50), 1), 500); open_tables text[]; mine text[];
begin
  perform app.require_user();
  select coalesce(array_agg(t.table_name), '{}'),
         coalesce(array_agg(t.table_name) filter (where exists (select 1 from pg_catalog.pg_policy p where p.polrelid = to_regclass(format('%I.%I', split_part(t.table_name, '.', 1), split_part(t.table_name, '.', 2))) and p.polname = 'edit_shared')), '{}')
    into mine, open_tables from app.tables t where app.in_group(t.group_id);
  return coalesce((select jsonb_agg(to_jsonb(z) - 'n' order by z.at desc) from (
    select * from (
      select c.at, u.username as by, c.by_agent as agent, c.what, c.id as n,
             case when c.kind = 'file' then jsonb_build_object('fn', 'files', 'args', jsonb_build_object('action', 'restore', 'change', c.id))
                  else jsonb_build_object('fn', 'undo_change', 'args', jsonb_build_object('change', c.id)) end as undo
      from app.changes c left join app.users u on u.id = c.by_user
      where c.undone_at is null
        and (c.by_user = app.uid() or exists (select 1 from app.guis g where g.id = c.gui_id and app.in_group(g.group_id)))
      order by c.id desc limit lim) a
    union all select * from (
      select max(h.changed_at), u.username, null::boolean,
             format('%s in %s', concat_ws(' and ',
               case when count(distinct h.row_id) filter (where h.op = 'update') > 0 then 'Edited ' || count(distinct h.row_id) filter (where h.op = 'update') || ' row(s)' end,
               case when count(*) filter (where h.op = 'delete') > 0 then 'Deleted ' || count(distinct h.row_id) filter (where h.op = 'delete') || ' row(s)' end), h.table_name),
             0, jsonb_build_object('fn', 'undo_rows', 'args', jsonb_strip_nulls(jsonb_build_object('table_name', h.table_name, 'since', min(h.changed_at), 'until', max(h.changed_at), 'username', u.username)))
      from app.row_history h left join app.users u on u.id = h.changed_by
      where h.table_name = any(mine) and (h.table_name = any(open_tables) or h.row->>'owned_by' = app.uid()::text)
      group by h.table_name, u.username, date_trunc('hour', h.changed_at)
      order by 1 desc limit lim) b
    order by 1 desc limit lim) z), '[]');
end $$;

-- ---------- leaving Potluck ----------

create or replace function public.remove_user(email text) returns text language plpgsql security definer set search_path = '' as $$
declare uid uuid; u text; t record;
begin
  select id into uid from auth.users where auth.users.email = lower(remove_user.email);
  if uid is null then raise exception 'No user with email %', email; end if;
  select username into u from app.users where id = uid;
  for t in select table_schema, table_name from information_schema.tables
           where table_schema in (select username from app.users) and table_schema is distinct from u loop
    execute format('delete from %I.%I where owned_by = $1', t.table_schema, t.table_name) using uid;
  end loop;
  -- The same for tables in the trash: theirs go, and their rows in other people's.
  for t in select x.id, x.by_user, split_part(x.data->>'table', '.', 2) as name from app.changes x where x.kind = 'delete_table' and x.undone_at is null loop
    if t.by_user = uid then
      execute format('drop schema %I cascade', 'app_trash_' || t.id);
      delete from app.row_history h where h.table_name = 'app_trash_' || t.id || '.' || t.name;
    else
      execute format('delete from %I.%I where owned_by = $1', 'app_trash_' || t.id, t.name) using uid;
    end if;
  end loop;
  if u is not null then execute format('drop schema %I cascade', u); end if;
  delete from app.tables a where split_part(a.table_name, '.', 1) = u;
  delete from app.row_history h where split_part(h.table_name, '.', 1) = u;
  delete from app.files f where split_part(f.path, '/', 1) = u;
  delete from app.guis where owner = uid;
  update app.groups g set owner = m.user_id
    from (select distinct on (x.group_id) x.group_id, x.user_id from app.group_members x where x.user_id <> uid order by x.group_id, x.added_at, x.user_id) m
    where m.group_id = g.id and g.owner = uid and not g.personal;
  delete from app.users where id = uid;
  delete from auth.users where id = uid;
  return coalesce(u, email);
end $$;

revoke execute on function app.log_change, app.group_or_mine, app.note_code, app.note_settings, app.put_table from public;
revoke execute on function public.undo_rows, public.undo_change, public.recent_changes, public.file_set_aside, public.file_to_restore, public.file_restored from public;
grant execute on function public.undo_rows, public.undo_change, public.recent_changes, public.file_set_aside, public.file_to_restore, public.file_restored to anon, authenticated;
