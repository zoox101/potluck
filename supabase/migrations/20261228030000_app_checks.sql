-- Apps are checked, so an agent hears what to fix without a person having to notice it:
--  * Saving code answers with `fix`: things in it that won't work offline, in an app's frame or on a phone.
--  * The site reports how an app opened on real devices (too wide, an error, how long it took), and check_app
--    returns those along with the rest.

create table app.app_reports (
  gui_id uuid not null references app.guis on delete cascade,
  version int not null,
  user_id uuid not null references app.users on delete cascade,
  phone boolean not null,
  at timestamptz not null default now(),
  width int, too_wide int, widest text, ms int, error text,
  primary key (gui_id, version, user_id, phone)
);
revoke all on app.app_reports from public, anon, authenticated;

-- What stands out in the code. Only things that are nearly always a mistake.
create function app.review(gui uuid, code text) returns text[] language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_variable
declare out text[] := '{}'; missing text;
begin
  select string_agg(t.table_name, ', ' order by t.table_name) into missing from app.tables t
    where strpos(code, t.table_name) > 0 and code ~ ('[''"`]' || replace(t.table_name, '.', '\.') || '[''"`]')
      and app.can_see(t.table_name) and not exists (select 1 from app.gui_tables x where x.gui_id = gui and x.table_name = t.table_name);
  if missing is not null then out := out || format('The code names %s, which the app may not use: add to `reads`.', missing); end if;
  if code ~ '\mdb\.query\(' and code !~ '\mdb\.(live|rows)\(' then
    out := out || 'It reads only with db.query, which needs a connection. Show what opens first with db.live.'::text;
  end if;
  if code ~ '\mimport\M[^;\n]{0,200}[''"]https?://' then
    out := out || 'It imports a module from a web address, which fails offline. Load the library with <script src="https://..."> instead.'::text;
  end if;
  if code ~ '\m(localStorage|sessionStorage|indexedDB)\M' and code !~ '\mtry\M' then
    out := out || 'It uses browser storage, which apps can''t reach (it throws an error). Keep data in a table.'::text;
  end if;
  if code ~ '[;{\s](min-)?width:\s*([4-9][0-9]{2}|[0-9]{4,})px' and code !~ '@media' then
    out := out || 'It sets a fixed width wider than a phone. Use max-width, or width: 100%.'::text;
  end if;
  return out;
end $$;
create function app.fixes(gui uuid, code text) returns jsonb language sql stable security definer set search_path = '' as $$
  select case when cardinality(r) = 0 then '{}'::jsonb else jsonb_build_object('fix', to_jsonb(r)) end from app.review(gui, code) r
$$;

-- From the site, a few seconds after a person opened an app.
create function public.report_app(id uuid, version int, report jsonb) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.require_person('report on an app');
  if not exists (select 1 from app.guis g join app.gui_versions v on v.gui_id = g.id where g.id = id and v.version = version and app.in_group(g.group_id)) then return; end if;
  delete from app.app_reports r where r.gui_id = id and r.version < version - 2;
  insert into app.app_reports (gui_id, version, user_id, phone, width, too_wide, widest, ms, error)
    values (id, version, app.uid(), coalesce((report->>'width')::int, 999) < 600, (report->>'width')::int, (report->>'too_wide')::int,
      left(report->>'widest', 80), (report->>'ms')::int,
      -- An error can quote data. Everyone who can edit the app sees its own group's data, but not what it borrows.
      case when report->>'error' is null then null
           when exists (select 1 from app.gui_tables x join app.tables t on t.table_name = x.table_name join app.guis g on g.id = x.gui_id
                        where x.gui_id = id and t.group_id <> g.group_id) then 'an error (its text is left out, since the app uses another group''s data)'
           else left(report->>'error', 200) end)
    on conflict on constraint app_reports_pkey do update set at = now(), width = excluded.width, too_wide = excluded.too_wide,
      widest = excluded.widest, ms = excluded.ms, error = excluded.error;
end $$;

-- What to fix in an app's latest version, from its code and from the devices that opened it.
create function public.check_app(id uuid) returns jsonb language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_variable
declare v record; found text[]; n int; r record;
begin
  perform app.require_user();
  select x.version, x.code into v from app.gui_versions x join app.guis g on g.id = x.gui_id
    where x.gui_id = id and app.in_group(g.group_id) order by x.version desc limit 1;
  if v.code is null then raise exception 'GUI % not found', id; end if;
  found := app.review(id, v.code);
  select count(*) into n from app.app_reports x where x.gui_id = id and x.version = v.version;
  for r in select max(x.too_wide) as px, (array_agg(x.widest order by x.too_wide desc))[1] as what, (array_agg(x.width order by x.too_wide desc))[1] as width
           from app.app_reports x where x.gui_id = id and x.version = v.version and x.too_wide > 0 having count(*) > 0 loop
    found := found || format('On a screen %s px wide, the page is %s px too wide%s.', r.width, r.px, coalesce(' (widest: ' || r.what || ')', ''));
  end loop;
  for r in select distinct x.error from app.app_reports x where x.gui_id = id and x.version = v.version and x.error is not null limit 3 loop
    found := found || format('It failed on someone''s device: %s', r.error);
  end loop;
  select max(x.ms) as ms into r from app.app_reports x where x.gui_id = id and x.version = v.version;
  if r.ms > 1000 then found := found || format('It took %s ms to show its content on someone''s device. Draw what is on screen first, and the rest after.', r.ms); end if;
  return jsonb_build_object('id', id, 'version', v.version, 'devices', n, 'slowest_ms', r.ms, 'fix', to_jsonb(found));
end $$;

create or replace function public.create_gui(name text, code text, description text default null, reads text[] default null,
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
  return jsonb_build_object('id', gid, 'version', 1) || app.waiting(gid) || app.fixes(gid, code);
end $$;

create or replace function public.update_gui_code(id uuid, code text, reads text[] default null)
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
  return jsonb_build_object('id', id, 'version', v) || app.waiting(id) || app.fixes(id, code);
end $$;

revoke execute on function app.review, app.fixes, public.report_app, public.check_app from public;
grant execute on function public.check_app to anon, authenticated;
grant execute on function public.report_app to authenticated;
