-- Everyone arranges their own home screen, like a phone's: pages of up to 20 apps, and apps taken off it (still
-- under All apps). It replaces stars, which were the same for everyone in a group.
--   describe().home_screen   {pages: [[app id, ...], ...], removed: [id, ...], fresh: [id, ...]}, or null if never kept.
--                            fresh: added since, not opened yet. Apps in none of them are new; the site finds them a place.
--   arrange_home(home)       keeps the caller's own; an agent's change can be undone
create table app.home_screens (
  user_id uuid primary key references app.users(id) on delete cascade,
  home jsonb not null,
  updated_at timestamptz not null default now()
);
alter table app.home_screens enable row level security;

-- The apps in a list that the caller can see, each once, leaving out those in `seen`.
create function app.known_apps(ids jsonb, seen jsonb) returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(y.id order by y.n), '[]') from (
    select x.id, min(x.n) as n from jsonb_array_elements_text(case when jsonb_typeof(ids) = 'array' then ids else '[]' end) with ordinality x(id, n)
    join app.guis g on g.id::text = x.id and app.in_group(g.group_id) where not seen ? x.id group by x.id) y
$$;

create function public.arrange_home(home jsonb) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare kept jsonb := '{"pages": []}'; page jsonb; ids jsonb; seen jsonb := '[]'; old jsonb;
begin
  perform app.require_user();
  if jsonb_typeof(home->'pages') is distinct from 'array' then raise exception 'home needs pages: a list of pages, each a list of app ids'; end if;
  for page in select x from jsonb_array_elements(home->'pages') x loop
    if jsonb_typeof(page) <> 'array' then raise exception 'Each page must be a list of app ids'; end if;
    ids := app.known_apps(page, seen);
    if jsonb_array_length(ids) > 20 then raise exception 'A page holds 20 apps'; end if;
    if ids <> '[]' then kept := jsonb_insert(kept, '{pages,-1}', ids, true); end if;
    seen := seen || ids;
  end loop;
  kept := kept || jsonb_build_object('removed', app.known_apps(home->'removed', seen), 'fresh', app.known_apps(home->'fresh', '[]'));
  select x.home into old from app.home_screens x where x.user_id = app.uid();
  insert into app.home_screens as x (user_id, home) values (app.uid(), kept)
    on conflict (user_id) do update set home = excluded.home, updated_at = now();
  if auth.uid() is null and old is distinct from kept then -- people see what they move
    perform app.log_change('home_screen', 'Rearranged your home screen', null, jsonb_build_object('home', old));
  end if;
  return kept;
end $$;
revoke execute on function app.known_apps, public.arrange_home from public;
grant execute on function public.arrange_home to anon, authenticated;

-- Everyone starts with what they had: starred apps first, then A to Z.
insert into app.home_screens (user_id, home)
  select p.user_id, jsonb_build_object('removed', '[]'::jsonb, 'fresh', '[]'::jsonb, 'pages', jsonb_agg(p.ids order by p.page))
  from (
    select a.user_id, (a.n - 1) / 20 as page, jsonb_agg(a.id order by a.n) as ids from (
      select m.user_id, g.id, row_number() over (partition by m.user_id order by g.visibility <> 'starred', lower(g.name)) as n
      from app.group_members m join app.guis g on g.group_id = m.group_id) a
    group by 1, 2) p
  group by p.user_id;

-- ---------- stars go ----------

-- Change part of a function as it is now; fails if that part isn't there.
create function pg_temp.patch(fn regprocedure, was text, becomes text) returns void language plpgsql as $$
declare code text := pg_get_functiondef(fn);
begin
  if strpos(code, was) = 0 then raise exception '% has no "%"', fn, was; end if;
  execute replace(code, was, becomes);
end $$;

select pg_temp.patch('public.describe_all()', '''me'', app.me(),', '''me'', app.me(),
    ''home_screen'', (select x.home from app.home_screens x where x.user_id = app.uid()),');
select pg_temp.patch('public.describe_gui(uuid)', ', ''visibility'', g.visibility', '');
select pg_temp.patch('public.undo_change(bigint)', ', d->>''visibility'')', ')');
select pg_temp.patch('public.undo_change(bigint)', 'when ''app_settings'' then', 'when ''home_screen'' then
    delete from app.home_screens x where x.user_id = c.by_user;
    if jsonb_typeof(d->''home'') = ''object'' then insert into app.home_screens (user_id, home) values (c.by_user, d->''home''); end if;
  when ''app_settings'' then');
select pg_temp.patch('app.note_settings()', ', ''visibility'', old.visibility', '');

drop trigger note_settings on app.guis;
create trigger note_settings after update on app.guis for each row
  when ((old.name, old.description, old.icon, old.color) is distinct from (new.name, new.description, new.icon, new.color))
  execute function app.note_settings();

drop function public.create_gui(text, text, text, text[], text, text, text, uuid);
create function public.create_gui(name text, code text, description text default null, reads text[] default null,
                                  icon text default null, color text default null, group_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare gid uuid;
begin
  perform app.require_user();
  if nullif(btrim(name), '') is null then raise exception 'name is required'; end if;
  if code is null then raise exception 'code is required'; end if;
  insert into app.guis (owner, name, description, icon, color, updated_by, group_id)
    values (app.uid(), name, coalesce(description, ''), nullif(icon, ''), nullif(color, ''), app.uid(), app.pick_group(group_id))
    returning app.guis.id into gid;
  insert into app.gui_versions (gui_id, version, code, saved_by) values (gid, 1, code, app.uid());
  perform app.ask_tables(gid, reads);
  return jsonb_build_object('id', gid, 'version', 1) || app.waiting(gid) || app.fixes(gid, code);
end $$;

drop function public.update_gui_metadata(uuid, text, text, text[], text, text, text);
create function public.update_gui_metadata(id uuid, name text default null, description text default null,
                                           reads text[] default null, icon text default null, color text default null)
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
    updated_at = now(), updated_by = app.uid()
    where g.id = id and app.in_group(g.group_id);
  if not found then raise exception 'GUI % not found', id; end if;
  perform app.ask_tables(id, reads);
  return public.describe_gui(id);
end $$;
revoke execute on function public.create_gui, public.update_gui_metadata from public;
grant execute on function public.create_gui, public.update_gui_metadata to anon, authenticated;

alter table app.guis drop column visibility;
