-- Approvals protect people's private data from other people, and nothing more:
--  * An app may use any table in its own group that it lists: everyone who has the app can see that data anyway.
--  * A table from another group still waits for a person who can see it. Without that, someone who can edit the
--    app could have it copy out data that was never shared with them.
--  * Websites are no longer restricted, so `sites` is gone.

create function app.approve_own_group() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update app.gui_tables x set approved = true from app.guis g, app.tables t
    where not x.approved and g.id = x.gui_id and t.table_name = x.table_name and t.group_id = g.group_id;
  return null;
end $$;
revoke execute on function app.approve_own_group from public;
create trigger approve_own_group after insert on app.gui_tables for each statement execute function app.approve_own_group();
create trigger approve_own_group after update of group_id on app.guis for each statement execute function app.approve_own_group();
create trigger approve_own_group after update of group_id on app.tables for each statement execute function app.approve_own_group();
update app.gui_tables x set approved = true from app.guis g, app.tables t
  where not x.approved and g.id = x.gui_id and t.table_name = x.table_name and t.group_id = g.group_id;

-- Set the tables an app uses.
create or replace function app.ask_tables(gui uuid, wanted text[]) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare t text;
begin
  if wanted is null then return; end if;
  -- Leave tables the caller can't see: they may not know the app has them.
  delete from app.gui_tables x where x.gui_id = gui and x.table_name <> all(wanted) and app.can_see(x.table_name);
  foreach t in array wanted loop
    perform app.resolve(t);
    insert into app.gui_tables (gui_id, table_name, approved) values (gui, t, false) on conflict do nothing;
  end loop;
end $$;

-- A person allows (or refuses, which also withdraws the request) tables from other groups for an app. Allowing
-- one takes someone who can see it.
drop function public.approve_app(uuid, text[], text[], boolean);
create function public.approve_app(id uuid, tables text[] default '{}', allow boolean default true) returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare t text;
begin
  perform app.require_person('decide what an app can use');
  if not app.in_group((select g.group_id from app.guis g where g.id = id)) then raise exception 'GUI % not found', id; end if;
  foreach t in array coalesce(tables, '{}') loop perform app.resolve(t); end loop;
  if allow then
    update app.gui_tables x set approved = true where x.gui_id = id and x.table_name = any(tables);
  else
    delete from app.gui_tables x where x.gui_id = id and x.table_name = any(tables);
  end if;
  return public.describe_gui(id);
end $$;

drop function public.create_gui(text, text, text, text[], text, text, text, text[], uuid);
create function public.create_gui(name text, code text, description text default null, reads text[] default null,
                                  icon text default null, color text default null, visibility text default null,
                                  group_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare gid uuid;
begin
  perform app.require_user();
  if nullif(btrim(name), '') is null then raise exception 'name is required'; end if;
  if code is null then raise exception 'code is required'; end if;
  insert into app.guis (owner, name, description, icon, color, visibility, updated_by, group_id)
    values (app.uid(), name, coalesce(description, ''), nullif(icon, ''), nullif(color, ''),
            coalesce(visibility, 'default'), app.uid(), app.pick_group(group_id))
    returning app.guis.id into gid;
  insert into app.gui_versions (gui_id, version, code, saved_by) values (gid, 1, code, app.uid());
  perform app.ask_tables(gid, reads);
  return jsonb_build_object('id', gid, 'version', 1) || app.waiting(gid);
end $$;

create or replace function app.waiting(gui uuid) returns jsonb language sql stable security definer set search_path = '' as $$
  select case when w is null then '{}'::jsonb else jsonb_build_object('waiting_for_approval', w,
    'next', 'Ask the user to open https://zoox101.github.io/potluck/#/gui/' || gui || ' and allow these. Until then the app can''t use them.') end
  from (select jsonb_agg(x.table_name order by x.table_name) as w from app.gui_tables x where x.gui_id = gui and not x.approved and app.can_see(x.table_name)) b
$$;

drop function public.update_gui_code(uuid, text, text[], text[]);
create function public.update_gui_code(id uuid, code text, reads text[] default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare v int;
begin
  perform app.require_user();
  if code is null then raise exception 'code is required'; end if;
  update app.guis g set updated_at = now(), updated_by = app.uid() where g.id = id and app.in_group(g.group_id);
  if not found then raise exception 'GUI % not found', id; end if;
  perform app.ask_tables(id, reads);
  perform app.recheck_borrowed(id);
  select coalesce(max(gv.version), 0) + 1 into v from app.gui_versions gv where gv.gui_id = id;
  insert into app.gui_versions (gui_id, version, code, saved_by) values (id, v, code, app.uid());
  return jsonb_build_object('id', id, 'version', v) || app.waiting(id);
end $$;

drop function public.update_gui_metadata(uuid, text, text, text[], text, text, text, text[]);
create function public.update_gui_metadata(id uuid, name text default null, description text default null,
                                           reads text[] default null, icon text default null, color text default null,
                                           visibility text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.require_user();
  if name is not null and btrim(name) = '' then raise exception 'name can''t be empty'; end if;
  update app.guis g set
    name = coalesce(name, g.name),
    description = coalesce(description, g.description),
    icon = case when icon is null then g.icon else nullif(icon, '') end,
    color = case when color is null then g.color else nullif(color, '') end,
    visibility = coalesce(visibility, g.visibility),
    updated_at = now(), updated_by = app.uid()
    where g.id = id and app.in_group(g.group_id);
  if not found then raise exception 'GUI % not found', id; end if;
  perform app.ask_tables(id, reads);
  return public.describe_gui(id);
end $$;

-- `reads`: the approved tables the caller can see. `asks`: tables waiting for approval.
create or replace function public.describe_gui(id uuid) returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', g.id, 'name', g.name, 'description', g.description, 'owner', u.username, 'group', g.group_id,
    'icon', g.icon, 'color', g.color, 'visibility', g.visibility,
    'reads', (select coalesce(jsonb_agg(x.table_name order by x.table_name), '[]') from app.gui_tables x
              where x.gui_id = g.id and x.approved and app.can_see(x.table_name)),
    'asks', jsonb_build_object(
      'tables', (select coalesce(jsonb_agg(x.table_name order by x.table_name), '[]') from app.gui_tables x
                 where x.gui_id = g.id and not x.approved and app.can_see(x.table_name))),
    'forked_from', g.forked_from, 'updated_at', g.updated_at, 'updated_by', ub.username,
    'version', (select max(v.version) from app.gui_versions v where v.gui_id = g.id))
  from app.guis g join app.users u on u.id = g.owner left join app.users ub on ub.id = g.updated_by
  where g.id = describe_gui.id and app.in_group(g.group_id)
$$;

create or replace function app.copy_app(src uuid, new_name text) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare gid uuid := app.personal_group(app.uid()); g record; body text; new_gui uuid; t record; base text; n text; i int;
        cols jsonb; opts jsonb; made text[] := '{}'; k int := 0;
begin
  select * into g from app.guis where app.guis.id = src;
  select v.code into body from app.gui_versions v where v.gui_id = src order by v.version desc limit 1;
  insert into app.guis (owner, name, description, forked_from, icon, color, updated_by, group_id)
    values (app.uid(), coalesce(new_name, g.name), g.description, src, g.icon, g.color, app.uid(), gid) returning app.guis.id into new_gui;
  for t in select x.table_name from app.gui_tables x where x.gui_id = src and x.approved order by 1 loop
    base := split_part(t.table_name, '.', 2);
    n := base; i := 1;
    while to_regclass(format('%I.%I', app.me(), n)) is not null loop i := i + 1; n := left(base, 58) || '_' || i; end loop;
    select coalesce(jsonb_agg(jsonb_build_object('name', c.column_name,
             'type', case c.data_type when 'timestamp with time zone' then 'timestamptz' else c.data_type end,
             'required', c.is_nullable = 'NO') order by c.ordinal_position), '[]') into cols
      from information_schema.columns c
      where c.table_schema = split_part(t.table_name, '.', 1) and c.table_name = base
        and c.column_name not in ('id', 'owned_by', 'created_at', 'updated_at');
    n := public.create_table(n, cols, null, new_gui);
    opts := app.table_options(format('%I.%I', split_part(t.table_name, '.', 1), base));
    perform public.set_table_options(n, (opts->>'history')::boolean,
      case when jsonb_typeof(opts->'key') = 'array' then array(select jsonb_array_elements_text(opts->'key')) end, (opts->>'shared')::boolean);
    -- In two steps, so a new name that is also an old one isn't replaced twice.
    k := k + 1;
    made := made || n;
    body := regexp_replace(body, '\m' || replace(t.table_name, '.', '\.') || '\M', '@@potluck' || k || '@@', 'g');
  end loop;
  for i in 1..k loop body := replace(body, '@@potluck' || i || '@@', made[i]); end loop;
  insert into app.gui_versions (gui_id, version, code, saved_by) values (new_gui, 1, body, app.uid());
  return jsonb_build_object('id', new_gui, 'version', 1, 'tables', to_jsonb(made)) || app.waiting(new_gui);
end $$;

drop function app.ask_sites(uuid, text[]);
drop function app.clean_site(text);
drop table app.gui_sites;

revoke execute on function public.create_gui, public.update_gui_code, public.update_gui_metadata, public.approve_app from public;
grant execute on function public.create_gui, public.update_gui_code, public.update_gui_metadata, public.approve_app to anon, authenticated;
