-- Files work the way tables do: several apps can use one file.
--  * app.gui_files says which apps use which files, as app.gui_tables does for tables. A file joins an app's list
--    when the app stores it, when it first opens it, or through link_files.
--  * An app may use the files of its own group. One from another group waits for a person who can see it, and
--    needs approving again after someone who can't see it changes the app. A file that is on an app's list stays
--    usable by it when either of them moves to another group.
--  * Moving an app takes the files it uses (the caller's own, in the same group), like its tables. `shared: false`
--    leaves behind the tables and files that other apps there use too.

create table app.gui_files (
  gui_id uuid not null references app.guis on delete cascade,
  path text not null references app.files on delete cascade,
  approved boolean not null default false,
  primary key (gui_id, path)
);
create index gui_files_path on app.gui_files (path);
revoke all on app.gui_files from public, anon, authenticated;

insert into app.gui_files (gui_id, path, approved) select f.gui_id, f.path, true from app.files f where f.gui_id is not null;

create function app.approve_own_files() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update app.gui_files x set approved = true from app.guis g, app.files f
    where not x.approved and g.id = x.gui_id and f.path = x.path and f.group_id = g.group_id;
  return null;
end $$;
revoke execute on function app.approve_own_files from public;
create trigger approve_own_files after insert on app.gui_files for each statement execute function app.approve_own_files();
create trigger approve_own_files after update of group_id on app.guis for each statement execute function app.approve_own_files();
create trigger approve_own_files after update of group_id on app.files for each statement execute function app.approve_own_files();

create or replace function app.recheck_borrowed(gui uuid) returns void language sql security definer set search_path = '' as $$
  update app.gui_tables x set approved = false where x.gui_id = gui and x.approved and not app.can_see(x.table_name);
  update app.gui_files x set approved = false where x.gui_id = gui and x.approved and not app.can_see_file(x.path);
$$;

-- ---------- using files ----------

create or replace function public.register_file(path text, group_id uuid default null, gui uuid default null) returns text
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare gid uuid; old uuid;
begin
  if split_part(path, '/', 1) is distinct from app.require_user() then raise exception 'You can only store files in your own folder'; end if;
  select f.group_id into old from app.files f where f.path = path;
  if gui is not null then
    select g.group_id into gid from app.guis g where g.id = gui and app.in_group(g.group_id);
    if gid is null then raise exception 'GUI % not found', gui; end if;
    if exists (select 1 from app.gui_files x where x.gui_id = gui and x.path = path and x.approved) then gid := old; end if;  -- borrowed
    if old is not null and old <> gid then raise exception 'A file named % already belongs to another group', path; end if;
  else
    gid := coalesce(group_id, old, app.personal_group(app.uid()));
    if gid is distinct from old then
      if old is null then gid := app.pick_group(gid); else perform app.check_move(gid); end if;
    end if;
  end if;
  insert into app.files (path, group_id) values (path, gid)
    on conflict on constraint files_pkey do update set group_id = excluded.group_id where app.files.group_id <> excluded.group_id;
  if gui is not null then insert into app.gui_files (gui_id, path) values (gui, path) on conflict do nothing; end if;
  return path;
end $$;

-- Which of these files the caller may read, as {path: group}. For an app: those of its own group, and those from
-- another group it was allowed.
create or replace function public.allowed_files(paths text[], gui uuid default null) returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(p, x.gid), '{}') from unnest(paths) p left join app.files f on f.path = p
  cross join lateral (select coalesce(f.group_id, (select g.id from app.groups g where g.owner = app.uid() and g.personal)) as gid) x
  where app.can_see_file(p)
    and (gui is null or exists (select 1 from app.guis g where g.id = gui and app.in_group(g.group_id)
      and (g.group_id = x.gid or exists (select 1 from app.gui_files l where l.gui_id = gui and l.path = p and l.approved))))
$$;

-- The same, when an app opens them: they join its list.
create function public.open_files(paths text[], gui uuid) returns jsonb language plpgsql security definer set search_path = '' as $$
declare ok jsonb := public.allowed_files(paths, gui);
begin
  insert into app.gui_files (gui_id, path)
    select open_files.gui, f.path from app.files f where f.path in (select jsonb_object_keys(ok))
      and not exists (select 1 from app.gui_files x where x.gui_id = open_files.gui and x.path = f.path)
    on conflict do nothing;
  return ok;
end $$;

-- Let an app use files that are already stored. Those from another group wait for a person.
create function public.link_files(id uuid, paths text[]) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare p text;
begin
  perform app.require_user();
  if not app.in_group((select g.group_id from app.guis g where g.id = id)) then raise exception 'GUI % not found', id; end if;
  select x into p from unnest(paths) x where not app.can_see_file(x) or not exists (select 1 from app.files f where f.path = x) limit 1;
  if p is not null then raise exception 'File not found: %', p; end if;
  insert into app.gui_files (gui_id, path) select distinct id, x from unnest(paths) x on conflict do nothing;
  return jsonb_build_object('id', id) || app.waiting(id);
end $$;

create function app.folder(path text) returns text language sql immutable set search_path = '' as $$
  select regexp_replace(path, '/[^/]*$', '')
$$;

-- A person allows (or refuses, which also withdraws the request) tables, and files by folder, from other groups.
drop function public.approve_app(uuid, text[], boolean);
create or replace function public.approve_app(id uuid, tables text[] default '{}', allow boolean default true, folders text[] default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare t text;
begin
  perform app.require_person('decide what an app can use');
  if not app.in_group((select g.group_id from app.guis g where g.id = id)) then raise exception 'GUI % not found', id; end if;
  foreach t in array coalesce(tables, '{}') loop perform app.resolve(t); end loop;
  if allow then
    update app.gui_tables x set approved = true where x.gui_id = id and x.table_name = any(tables);
    update app.gui_files x set approved = true where x.gui_id = id and app.folder(x.path) = any(folders) and app.can_see_file(x.path);
  else
    delete from app.gui_tables x where x.gui_id = id and x.table_name = any(tables);
    delete from app.gui_files x where x.gui_id = id and not x.approved and app.folder(x.path) = any(folders) and app.can_see_file(x.path);
  end if;
  return public.describe_gui(id);
end $$;

create or replace function app.waiting(gui uuid) returns jsonb language sql stable security definer set search_path = '' as $$
  select case when w is null then '{}'::jsonb else jsonb_build_object('waiting_for_approval', w,
    'next', 'Ask the user to open https://zoox101.github.io/potluck/#/gui/' || gui || ' and allow these. Until then the app can''t use them.') end
  from (select jsonb_agg(n order by n) as w from (
    select x.table_name as n from app.gui_tables x where x.gui_id = gui and not x.approved and app.can_see(x.table_name)
    union select 'files in ' || app.folder(x.path) from app.gui_files x where x.gui_id = gui and not x.approved and app.can_see_file(x.path)) a) b
$$;

-- `borrows`: files from other groups it was allowed, for devices to check their own copies by.
create or replace function public.describe_gui(id uuid) returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', g.id, 'name', g.name, 'description', g.description, 'owner', u.username, 'group', g.group_id,
    'icon', g.icon, 'color', g.color, 'visibility', g.visibility,
    'reads', (select coalesce(jsonb_agg(x.table_name order by x.table_name), '[]') from app.gui_tables x
              where x.gui_id = g.id and x.approved and app.can_see(x.table_name)),
    'asks', jsonb_build_object(
      'tables', (select coalesce(jsonb_agg(x.table_name order by x.table_name), '[]') from app.gui_tables x
                 where x.gui_id = g.id and not x.approved and app.can_see(x.table_name)),
      'files', (select coalesce(jsonb_agg(jsonb_build_object('folder', y.folder, 'files', y.n, 'group', y.group_id) order by y.folder), '[]') from (
                  select app.folder(x.path) as folder, count(*) as n, min(f.group_id::text) as group_id from app.gui_files x join app.files f on f.path = x.path
                  where x.gui_id = g.id and not x.approved and app.can_see_file(x.path) group by 1) y)),
    'borrows', (select coalesce(jsonb_agg(x.path order by x.path), '[]') from app.gui_files x join app.files f on f.path = x.path
                where x.gui_id = g.id and x.approved and f.group_id <> g.group_id and app.can_see_file(x.path)),
    'forked_from', g.forked_from, 'updated_at', g.updated_at, 'updated_by', ub.username,
    'version', (select max(v.version) from app.gui_versions v where v.gui_id = g.id))
  from app.guis g join app.users u on u.id = g.owner left join app.users ub on ub.id = g.updated_by
  where g.id = describe_gui.id and app.in_group(g.group_id)
$$;

-- ---------- moving ----------

-- What moving an app would take: {tables, files, shared: [{app, tables, files}]}, where `shared` lists the other
-- apps in its group that use some of the same.
create function public.move_preview(id uuid) returns jsonb language sql stable security definer set search_path = '' as $$
  with g as (select * from app.guis x where x.id = move_preview.id and app.in_group(x.group_id)),
  t as (select x.table_name from g join app.gui_tables x on x.gui_id = g.id join app.tables a on a.table_name = x.table_name
        where x.approved and a.group_id = g.group_id and split_part(x.table_name, '.', 1) = app.me()),
  f as (select x.path from g join app.gui_files x on x.gui_id = g.id join app.files a on a.path = x.path
        where a.group_id = g.group_id and split_part(x.path, '/', 1) = app.me()),
  o as (select o.name, (select coalesce(jsonb_agg(x.table_name order by x.table_name), '[]') from app.gui_tables x join t using (table_name) where x.gui_id = o.id) as tables,
               (select count(*) from app.gui_files x join f using (path) where x.gui_id = o.id) as files
        from app.guis o join g on g.group_id = o.group_id and g.id <> o.id)
  select jsonb_build_object('tables', (select coalesce(jsonb_agg(table_name order by table_name), '[]') from t), 'files', (select count(*) from f),
    'shared', (select coalesce(jsonb_agg(jsonb_build_object('app', name, 'tables', tables, 'files', files) order by name), '[]') from o where files > 0 or tables <> '[]'))
$$;

drop function public.move_app(uuid, uuid, text[]);
create or replace function public.move_app(id uuid, group_id uuid, tables text[] default null, shared boolean default true) returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare old uuid; t text; was jsonb; files text[];
begin
  perform app.check_move(group_id);
  select g.group_id into old from app.guis g where g.id = id and g.owner = app.uid() and app.in_group(g.group_id);
  if old is null then raise exception 'GUI % not found or not yours', id; end if;
  if tables is null then
    select coalesce(array_agg(x.table_name), '{}') into tables
      from app.gui_tables x join app.tables a on a.table_name = x.table_name
      where x.gui_id = id and x.approved and a.group_id = old and split_part(x.table_name, '.', 1) = app.me()
        and (shared or not exists (select 1 from app.gui_tables y join app.guis o on o.id = y.gui_id where y.table_name = x.table_name and o.id <> id and o.group_id = old));
  end if;
  select coalesce(array_agg(x.path), '{}') into files
    from app.gui_files x join app.files a on a.path = x.path
    where x.gui_id = id and a.group_id = old and split_part(x.path, '/', 1) = app.me()
      and (shared or not exists (select 1 from app.gui_files y join app.guis o on o.id = y.gui_id where y.path = x.path and o.id <> id and o.group_id = old));
  select coalesce(jsonb_object_agg(a.table_name, a.group_id), '{}') into was from app.tables a where a.table_name = any(tables);
  foreach t in array tables loop perform app.put_table(t, group_id); end loop;
  update app.files f set group_id = group_id where f.path = any(files);
  update app.guis g set group_id = group_id, updated_at = now(), updated_by = app.uid() where g.id = id;
  if old <> group_id then
    perform app.log_change('move', format('Moved %s to %s', (select g.name from app.guis g where g.id = id), (select g.name from app.groups g where g.id = group_id)),
      null, jsonb_build_object('app', id, 'group', old, 'tables', was, 'files', to_jsonb(files)));
  end if;
  return public.describe_gui(id);
end $$;

-- ---------- undo ----------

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
    'files', (select coalesce(jsonb_agg(jsonb_build_object('path', x.path, 'approved', x.approved)), '[]') from app.gui_files x where x.gui_id = id)));
  delete from app.guis x where x.id = id;
  return id;
end $$;

create or replace function public.file_set_aside(path text, trash text, removed boolean) returns bigint
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare me text := app.require_user(); c bigint;
begin
  if split_part(path, '/', 1) <> me or trash not like me || '/.trash/%' then raise exception 'You can only change your own files'; end if;
  c := app.log_change('file', case when removed then 'Deleted the file ' else 'Replaced the file ' end || path, null,
    jsonb_build_object('path', path, 'trash', trash, 'removed', removed) || coalesce(
      (select jsonb_build_object('group', f.group_id, 'apps', (select coalesce(jsonb_agg(jsonb_build_object('gui_id', x.gui_id, 'approved', x.approved)), '[]') from app.gui_files x where x.path = f.path)) from app.files f where f.path = path), '{}'));
  if removed then delete from app.files f where f.path = path; end if;
  return c;
end $$;

create or replace function public.file_restored(change bigint) returns text language plpgsql security definer set search_path = '' as $$
declare d jsonb; p text := public.file_to_restore(change)->>'path';
begin
  select c.data into d from app.changes c where c.id = change;
  if d ? 'group' then
    insert into app.files (path, group_id) values (p, app.group_or_mine((d->>'group')::uuid)) on conflict do nothing;
    insert into app.gui_files (gui_id, path, approved)
      select g.id, p, (x->>'approved')::boolean from jsonb_array_elements(d->'apps') x join app.guis g on g.id = (x->>'gui_id')::uuid on conflict do nothing;
  end if;
  update app.changes c set undone_at = now() where c.id = change;
  return p;
end $$;

create or replace function public.undo_change(change bigint) returns jsonb language plpgsql security definer set search_path = '' as $$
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
    insert into app.gui_files (gui_id, path, approved)
      select g.id, f.path, (x->>'approved')::boolean from jsonb_array_elements(d->'files') x join app.files f on f.path = x->>'path' on conflict do nothing;
  when 'code' then
    perform public.update_gui_code(c.gui_id, (select v.code from app.gui_versions v where v.gui_id = c.gui_id and v.version = (d->>'version')::int));
  when 'app_settings' then
    perform public.update_gui_metadata(c.gui_id, d->>'name', d->>'description', null, d->>'icon', d->>'color', d->>'visibility');
  when 'move' then
    if d ? 'app' then
      perform app.check_move((d->>'group')::uuid);
      -- Only files still where that move put them.
      update app.files f set group_id = (d->>'group')::uuid from app.guis a where a.id = (d->>'app')::uuid and f.group_id = a.group_id
        and split_part(f.path, '/', 1) = app.me() and f.path in (select jsonb_array_elements_text(d->'files'));
      update app.guis a set group_id = (d->>'group')::uuid, updated_at = now(), updated_by = app.uid() where a.id = (d->>'app')::uuid and a.owner = app.uid();
    end if;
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

alter table app.files drop column gui_id;

revoke execute on function app.folder from public;
revoke execute on function public.open_files, public.link_files, public.move_preview, public.approve_app, public.move_app from public;
grant execute on function public.open_files, public.link_files, public.move_preview, public.approve_app, public.move_app to anon, authenticated;
