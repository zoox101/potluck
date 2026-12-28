-- Groups: every app, table and file belongs to exactly one group, and only that group's members can reach it.
--  * Everyone has a personal group, "Just me", where new things go. Sharing means moving something to a
--    group with other people in it.
--  * An app reaches only the tables and websites approved for it (app.gui_tables, app.gui_sites). A table made
--    for the app is approved at once; anything else waits until a person approves it on the site.
--  * What shares data (adding people, moving things to a group with others, approving) needs a signed-in
--    person: agent keys are refused.
--  * query() runs as the role potluck_sql, which may only read, and only what a signed note from query()
--    allows. SQL can't forge that note, so it can't pass itself off as another member or another app.
-- Existing apps, tables and files go into the group "Ha Family" with every current member.

-- ---------- groups ----------

create table app.groups (
  id uuid primary key default gen_random_uuid(),
  name text not null check (btrim(name) <> ''),
  owner uuid not null references app.users on delete cascade,
  personal boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index groups_personal on app.groups (owner) where personal;

create table app.group_members (
  group_id uuid not null references app.groups on delete cascade,
  user_id uuid not null references app.users on delete cascade,
  added_at timestamptz not null default now(),
  primary key (group_id, user_id)
);
create index group_members_user on app.group_members (user_id);

create table app.tables (
  table_name text primary key,  -- owner.table
  group_id uuid not null references app.groups
);

-- What an app may use. approved = false: asked for, waiting for a person.
create table app.gui_tables (
  gui_id uuid not null references app.guis on delete cascade,
  table_name text not null references app.tables on delete cascade,
  approved boolean not null default false,
  primary key (gui_id, table_name)
);
create table app.gui_sites (
  gui_id uuid not null references app.guis on delete cascade,
  site text not null,  -- https://host, https://*.host or wss://host
  approved boolean not null default false,
  primary key (gui_id, site)
);

-- Files in storage. One without a row here is its owner's alone.
create table app.files (
  path text primary key,
  group_id uuid not null references app.groups,
  gui_id uuid references app.guis on delete set null  -- the app that stored it
);

-- "Give a copy": waits until the other person takes it.
create table app.copy_offers (
  id uuid primary key default gen_random_uuid(),
  gui_id uuid not null references app.guis on delete cascade,
  from_user uuid not null references app.users on delete cascade,
  to_user uuid not null references app.users on delete cascade,
  created_at timestamptz not null default now(),
  unique (gui_id, to_user)
);

alter table app.guis add column group_id uuid references app.groups;

create function app.personal_group(uid uuid) returns uuid language plpgsql security definer set search_path = '' as $$
declare gid uuid;
begin
  select id into gid from app.groups where owner = uid and personal;
  if gid is null then
    insert into app.groups (name, owner, personal) values ('Just me', uid, true) returning id into gid;
    insert into app.group_members (group_id, user_id) values (gid, uid);
  end if;
  return gid;
end $$;

-- ---------- who may do what ----------

create function app.in_group(gid uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select app.is_member() and exists (select 1 from app.group_members m where m.group_id = gid and m.user_id = app.uid())
$$;
create function app.can_see(tbl text) returns boolean language sql stable security definer set search_path = '' as $$
  select app.in_group((select t.group_id from app.tables t where t.table_name = tbl))
$$;
create function app.can_see_file(p text) returns boolean language sql stable security definer set search_path = '' as $$
  select app.is_member() and (split_part(p, '/', 1) = app.me()
    or app.in_group((select f.group_id from app.files f where f.path = p)))
$$;

-- Sharing is a person's decision, made on the site. An agent key has no signed-in session.
create function app.require_person(what text) returns void language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_user();
  if auth.uid() is null then
    raise exception 'Only a person can %. Ask them to do it on https://zoox101.github.io/potluck/ (an app''s Sharing button, or Groups in Settings).', what;
  end if;
end $$;

-- The group to put something in: the one asked for (which the caller must be in), or "Just me".
create function app.pick_group(gid uuid) returns uuid language plpgsql security definer set search_path = '' as $$
begin
  if gid is null then return app.personal_group(app.uid()); end if;
  if not app.in_group(gid) then raise exception 'Unknown group %', gid; end if;
  return gid;
end $$;
create function app.has_others(gid uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from app.group_members m where m.group_id = gid and m.user_id <> app.uid())
$$;

-- A table the caller can't see doesn't exist for them. Every function that takes a table name comes through here.
create or replace function app.resolve(table_name text) returns text language plpgsql stable security definer set search_path = '' as $$
declare s text := split_part(table_name, '.', 1); n text := split_part(table_name, '.', 2);
begin
  perform app.require_user();
  if table_name is null or table_name !~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'
     or not app.can_see(table_name)
     or to_regclass(format('%I.%I', s, n)) is null then
    raise exception 'Unknown table "%" (expected owner.table)', table_name;
  end if;
  return format('%I.%I', s, n);
end $$;

create or replace function app.guard(table_name text, force boolean) returns text language plpgsql stable security definer set search_path = '' as $$
declare fq text := app.resolve(table_name); readers text;
begin
  if split_part(table_name, '.', 1) <> app.require_user() then
    raise exception 'Only % can change the schema of %', split_part(table_name, '.', 1), table_name;
  end if;
  select string_agg(case when app.in_group(g.group_id) then format('"%s" (%s)', g.name, u.username) else 'an app in another group' end, ', ')
    into readers
    from app.gui_tables x join app.guis g on g.id = x.gui_id join app.users u on u.id = g.owner where x.table_name = guard.table_name;
  if readers is not null and not force then
    raise exception 'These GUIs use %: %. Pass force=true to change it anyway.', table_name, readers;
  end if;
  return fq;
end $$;

-- ---------- SQL ----------

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'potluck_sql') then create role potluck_sql nologin; end if;
end $$;

create table app.secrets (name text primary key, value bytea not null);
insert into app.secrets values ('sql', extensions.gen_random_bytes(32));

-- The note: member | app (or nothing) | signature, good for this transaction only.
create function app.sql_note(uid uuid, gui uuid) returns text language sql stable security definer set search_path = '' as $$
  select concat_ws('|', uid::text, coalesce(gui::text, ''), encode(extensions.hmac(
    convert_to(concat_ws('|', uid::text, coalesce(gui::text, ''), extract(epoch from now())::text, pg_backend_pid()::text), 'UTF8'),
    (select value from app.secrets where name = 'sql'), 'sha256'), 'hex'))
$$;
create function app.sql_reader(out uid uuid, out gui uuid) language plpgsql stable security definer set search_path = '' as $$
declare note text := current_setting('potluck.sql', true); parts text[] := string_to_array(note, '|');
begin
  if note is null or note !~ '^[0-9a-f-]{36}\|([0-9a-f-]{36})?\|[0-9a-f]{64}$' then return; end if;
  if app.sql_note(parts[1]::uuid, nullif(parts[2], '')::uuid) is distinct from note then return; end if;
  uid := parts[1]::uuid;
  gui := nullif(parts[2], '')::uuid;
end $$;
create function app.sql_can_see(tbl text) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from app.sql_reader() r
    join app.group_members m on m.user_id = r.uid
    join app.tables t on t.group_id = m.group_id and t.table_name = tbl
    where app.approved(r.uid)
      and (r.gui is null or exists (select 1 from app.gui_tables x where x.gui_id = r.gui and x.table_name = tbl and x.approved)))
$$;
create function app.sql_can_see_gui(gid uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from app.sql_reader() r
    join app.group_members m on m.user_id = r.uid and m.group_id = gid
    where r.gui is null and app.approved(r.uid))
$$;

create function app.run_sql(sql text) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare r jsonb;
begin
  execute format('select coalesce(jsonb_agg(q), ''[]''::jsonb) from (%s) q', rtrim(btrim(sql), '; ')) into r;
  return r;
end $$;

drop function public.query(text);
create function public.query(sql text, gui uuid default null) returns jsonb
language plpgsql stable security definer set search_path = '' set statement_timeout = '5s' as $$
begin
  perform app.require_user();
  if gui is not null and not app.in_group((select g.group_id from app.guis g where g.id = gui)) then
    raise exception 'GUI % not found', gui;
  end if;
  perform set_config('potluck.sql', app.sql_note(app.uid(), gui), true);
  return app.run_sql(sql);
end $$;

-- ---------- row rules ----------

create function app.row_rules(fq text, shared boolean) returns void language plpgsql security definer set search_path = '' as $$
declare see text := format('(select app.can_see(%L))', replace(fq, '"', '')); p text;
begin
  foreach p in array array['read', 'add', 'edit', 'remove', 'edit_shared', 'remove_shared', 'sql_read'] loop
    execute format('drop policy if exists %I on %s', p, fq);
  end loop;
  execute format('create policy read on %s for select to anon, authenticated using (%s)', fq, see);
  execute format('create policy sql_read on %s for select to potluck_sql using ((select app.sql_can_see(%L)))', fq, replace(fq, '"', ''));
  execute format('create policy add on %s for insert to anon, authenticated with check (owned_by = (select app.uid()) and %s)', fq, see);
  if shared then  -- every member of the table's group edits every row
    execute format('create policy edit_shared on %s for update to anon, authenticated using (%2$s) with check (%2$s)', fq, see);
    execute format('create policy remove_shared on %s for delete to anon, authenticated using (%s)', fq, see);
  else
    execute format('create policy edit on %s for update to anon, authenticated using (owned_by = (select app.uid()) and %2$s) with check (owned_by = (select app.uid()) and %2$s)', fq, see);
    execute format('create policy remove on %s for delete to anon, authenticated using (owned_by = (select app.uid()) and %s)', fq, see);
  end if;
end $$;

create or replace function app.secure_table(fq text) returns void language plpgsql security definer set search_path = '' as $$
begin
  execute format('alter table %s alter column owned_by set default app.uid()', fq);
  execute format('alter table %s enable row level security', fq);
  perform app.row_rules(fq, false);
  execute format('grant select, insert, update, delete on %s to anon, authenticated', fq);
  execute format('grant select on %s to potluck_sql', fq);
end $$;

-- As before, except that sharing for editing goes through app.row_rules.
create or replace function public.set_table_options(table_name text, history boolean default null, key text[] default null,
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
  return jsonb_build_object('table', table_name) || app.table_options(fq);
end $$;

-- Rows can only go to someone who can see the table.
create or replace function public.set_row_owner(table_name text, ids bigint[], username text) returns int
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare fq text := app.resolve(table_name); me text := app.require_user(); target uuid; n int;
begin
  if split_part(table_name, '.', 1) <> me then
    raise exception 'Only % can reassign rows of %', split_part(table_name, '.', 1), table_name;
  end if;
  select u.id into target from app.users u
    join app.group_members m on m.user_id = u.id
    join app.tables t on t.group_id = m.group_id and t.table_name = table_name
    where u.username = username;
  if target is null then raise exception 'No member named "%" in this table''s group', username; end if;
  execute format('update %s set owned_by = $1 where id = any($2)', fq) using target, coalesce(ids, '{}');
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------- tables ----------

drop function public.create_table(text, jsonb);
-- Goes into `group_id` (default "Just me"). With `gui`, the table is made by that app: it goes into the app's
-- group and the app may use it.
create function public.create_table(name text, columns jsonb default '[]', group_id uuid default null, gui uuid default null) returns text
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare owner text := app.require_user(); fq text; cols text := ''; spec jsonb; gid uuid;
begin
  if name is null or name !~ '^[a-z][a-z0-9_]{0,62}$' then raise exception 'Invalid table name "%"', name; end if;
  fq := format('%I.%I', owner, name);
  if to_regclass(fq) is not null then raise exception 'Table %.% already exists', owner, name; end if;
  if gui is not null then select g.group_id into gid from app.guis g where g.id = gui and app.in_group(g.group_id); end if;
  if gui is not null and gid is null then raise exception 'GUI % not found', gui; end if;
  gid := app.pick_group(coalesce(gid, group_id));
  for spec in select * from jsonb_array_elements(columns) loop
    cols := cols || ', ' || app.column_sql(spec);
  end loop;
  execute format('create table %s (
      id bigint primary key default app.new_id(),
      owned_by uuid not null references app.users,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()%s)', fq, cols);
  insert into app.tables (table_name, group_id) values (owner || '.' || name, gid);
  if gui is not null then insert into app.gui_tables (gui_id, table_name, approved) values (gui, owner || '.' || name, true); end if;
  perform app.secure_table(fq);
  perform app.enable_sync(fq);
  execute format('create trigger touch before update on %s for each row execute function app.touch()', fq);
  execute format('alter publication supabase_realtime add table %s', fq);
  return owner || '.' || name;
end $$;

create or replace function public.drop_table(table_name text, force boolean default false) returns text language plpgsql security definer set search_path = '' as $$
declare fq text := app.guard(table_name, force);
begin
  execute format('drop table %s', fq);
  delete from app.row_history h where h.table_name = drop_table.table_name;
  delete from app.tables t where t.table_name = drop_table.table_name;
  return table_name;
end $$;

-- ---------- what an app may use ----------

-- "Example.com", "https://example.com/x" and "*.example.com" -> https://example.com, https://*.example.com.
-- These end up in the app's content security policy, so nothing else gets through.
create function app.clean_site(site text) returns text language plpgsql immutable set search_path = '' as $$
declare s text := lower(btrim(site)); scheme text; host text;
begin
  scheme := case when s like 'wss://%' then 'wss://' else 'https://' end;
  host := split_part(regexp_replace(s, '^(https|wss)://', ''), '/', 1);
  if host !~ '^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])(:[0-9]{1,5})?$' then
    raise exception 'Invalid website "%" (use e.g. https://api.example.com or https://*.example.com)', site;
  end if;
  return scheme || host;
end $$;

-- Set the tables an app uses. A table made for this app (the caller's own, in the app's group, used by no other
-- app) is approved at once; the rest wait for a person.
create function app.ask_tables(gui uuid, wanted text[]) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare t text; gid uuid;
begin
  if wanted is null then return; end if;
  select g.group_id into gid from app.guis g where g.id = gui;
  -- Leave tables the caller can't see: they may not know the app has them.
  delete from app.gui_tables x where x.gui_id = gui and x.table_name <> all(wanted) and app.can_see(x.table_name);
  foreach t in array wanted loop
    perform app.resolve(t);
    insert into app.gui_tables (gui_id, table_name, approved)
      select gui, t, split_part(t, '.', 1) = app.me() and a.group_id = gid
                     and not exists (select 1 from app.gui_tables o where o.table_name = t and o.gui_id <> gui)
      from app.tables a where a.table_name = t
      on conflict do nothing;
  end loop;
end $$;

create function app.ask_sites(gui uuid, wanted text[]) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare clean text[];
begin
  if wanted is null then return; end if;
  select coalesce(array_agg(distinct app.clean_site(s)), '{}') into clean from unnest(wanted) s;
  delete from app.gui_sites x where x.gui_id = gui and x.site <> all(clean);
  insert into app.gui_sites (gui_id, site) select gui, s from unnest(clean) s on conflict do nothing;
end $$;

-- After someone changes what an app does: tables borrowed from a group they aren't in need approving again, so
-- nobody can change an app to pass on data they can't see themselves.
create function app.recheck_borrowed(gui uuid) returns void language sql security definer set search_path = '' as $$
  update app.gui_tables x set approved = false where x.gui_id = gui and x.approved and not app.can_see(x.table_name)
$$;

-- A person allows (or refuses, which also withdraws the request) tables and websites for an app. Allowing a
-- table takes someone who can see it.
create function public.approve_app(id uuid, tables text[] default '{}', sites text[] default '{}', allow boolean default true) returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare t text;
begin
  perform app.require_person('decide what an app can use');
  if not app.in_group((select g.group_id from app.guis g where g.id = id)) then raise exception 'GUI % not found', id; end if;
  foreach t in array coalesce(tables, '{}') loop perform app.resolve(t); end loop;
  if allow then
    update app.gui_tables x set approved = true where x.gui_id = id and x.table_name = any(tables);
    update app.gui_sites x set approved = true where x.gui_id = id and x.site = any(sites);
    if cardinality(sites) > 0 then perform app.recheck_borrowed(id); end if;
  else
    delete from app.gui_tables x where x.gui_id = id and x.table_name = any(tables);
    delete from app.gui_sites x where x.gui_id = id and x.site = any(sites);
  end if;
  return public.describe_gui(id);
end $$;

-- ---------- apps ----------

drop function public.create_gui(text, text, text, text[], text, text, text);
create function public.create_gui(name text, code text, description text default null, reads text[] default null,
                                  icon text default null, color text default null, visibility text default null,
                                  sites text[] default null, group_id uuid default null)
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
  perform app.ask_sites(gid, sites);
  return jsonb_build_object('id', gid, 'version', 1) || app.waiting(gid);
end $$;

-- What still needs a person, as part of a reply (empty when nothing does).
create function app.waiting(gui uuid) returns jsonb language sql stable security definer set search_path = '' as $$
  select case when w is null then '{}'::jsonb else jsonb_build_object('waiting_for_approval', w,
    'next', 'Ask the user to open https://zoox101.github.io/potluck/#/gui/' || gui || ' and allow these. Until then the app can''t use them.') end
  from (select jsonb_agg(n order by n) as w from (
    select x.table_name as n from app.gui_tables x where x.gui_id = gui and not x.approved and app.can_see(x.table_name)
    union all select x.site from app.gui_sites x where x.gui_id = gui and not x.approved) a) b
$$;

drop function public.update_gui_code(uuid, text, text[]);
create function public.update_gui_code(id uuid, code text, reads text[] default null, sites text[] default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare v int;
begin
  perform app.require_user();
  if code is null then raise exception 'code is required'; end if;
  update app.guis g set updated_at = now(), updated_by = app.uid() where g.id = id and app.in_group(g.group_id);
  if not found then raise exception 'GUI % not found', id; end if;
  perform app.ask_tables(id, reads);
  perform app.ask_sites(id, sites);
  perform app.recheck_borrowed(id);
  select coalesce(max(gv.version), 0) + 1 into v from app.gui_versions gv where gv.gui_id = id;
  insert into app.gui_versions (gui_id, version, code, saved_by) values (id, v, code, app.uid());
  return jsonb_build_object('id', id, 'version', v) || app.waiting(id);
end $$;

drop function public.update_gui_metadata(uuid, text, text, text[], text, text, text);
create function public.update_gui_metadata(id uuid, name text default null, description text default null,
                                           reads text[] default null, icon text default null, color text default null,
                                           visibility text default null, sites text[] default null)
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
  perform app.ask_sites(id, sites);
  return public.describe_gui(id);
end $$;

-- `reads`: the approved tables the caller can see. `asks`: tables and websites waiting for approval.
create or replace function public.describe_gui(id uuid) returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', g.id, 'name', g.name, 'description', g.description, 'owner', u.username, 'group', g.group_id,
    'icon', g.icon, 'color', g.color, 'visibility', g.visibility,
    'reads', (select coalesce(jsonb_agg(x.table_name order by x.table_name), '[]') from app.gui_tables x
              where x.gui_id = g.id and x.approved and app.can_see(x.table_name)),
    'sites', (select coalesce(jsonb_agg(x.site order by x.site), '[]') from app.gui_sites x where x.gui_id = g.id and x.approved),
    'asks', jsonb_build_object(
      'tables', (select coalesce(jsonb_agg(x.table_name order by x.table_name), '[]') from app.gui_tables x
                 where x.gui_id = g.id and not x.approved and app.can_see(x.table_name)),
      'sites', (select coalesce(jsonb_agg(x.site order by x.site), '[]') from app.gui_sites x where x.gui_id = g.id and not x.approved)),
    'forked_from', g.forked_from, 'updated_at', g.updated_at, 'updated_by', ub.username,
    'version', (select max(v.version) from app.gui_versions v where v.gui_id = g.id))
  from app.guis g join app.users u on u.id = g.owner left join app.users ub on ub.id = g.updated_by
  where g.id = describe_gui.id and app.in_group(g.group_id)
$$;

create or replace function public.get_gui(id uuid, version int default null) returns jsonb language sql stable security definer set search_path = '' as $$
  select public.describe_gui(v.gui_id) || jsonb_build_object('version', v.version, 'code', v.code,
    'saved_by', s.username, 'saved_at', v.created_at,
    'versions', (select count(*) from app.gui_versions x where x.gui_id = v.gui_id))
  from app.gui_versions v left join app.users s on s.id = v.saved_by
  where v.gui_id = get_gui.id and (get_gui.version is null or v.version = get_gui.version)
    and public.describe_gui(get_gui.id) is not null
  order by v.version desc limit 1
$$;

create or replace function public.delete_gui(id uuid) returns uuid language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.require_user();
  delete from app.guis g where g.id = id and g.owner = app.uid() and app.in_group(g.group_id);
  if not found then raise exception 'GUI % not found or not yours', id; end if;
  return id;
end $$;

-- ---------- copies ----------

-- A copy of an app for the caller, in their "Just me" group, with its own empty tables: same columns and
-- settings, and the code pointed at them. Callers check that this member may have it.
create function app.copy_app(src uuid, new_name text) returns jsonb language plpgsql security definer set search_path = '' as $$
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
  -- A person taking a copy takes the websites it was allowed; an agent's copy asks again.
  insert into app.gui_sites (gui_id, site, approved)
    select new_gui, s.site, s.approved and auth.uid() is not null from app.gui_sites s where s.gui_id = src;
  return jsonb_build_object('id', new_gui, 'version', 1, 'tables', to_jsonb(made)) || app.waiting(new_gui);
end $$;

create or replace function public.fork_gui(id uuid, name text default null) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_user();
  if public.describe_gui(id) is null then raise exception 'GUI % not found', id; end if;
  return app.copy_app(id, name);
end $$;

create function public.offer_copy(id uuid, username text) returns uuid language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare target uuid; oid uuid;
begin
  perform app.require_person('give someone a copy');
  if public.describe_gui(id) is null then raise exception 'GUI % not found', id; end if;
  select u.id into target from app.users u where u.username = lower(btrim(username));
  if target is null then raise exception 'No member named "%"', username; end if;
  if target = app.uid() then raise exception 'That''s you'; end if;
  insert into app.copy_offers (gui_id, from_user, to_user) values (id, app.uid(), target)
    on conflict (gui_id, to_user) do update set from_user = excluded.from_user, created_at = now()
    returning app.copy_offers.id into oid;
  return oid;
end $$;

create function public.answer_copy(offer uuid, take boolean) returns jsonb language plpgsql security definer set search_path = '' as $$
declare src uuid;
begin
  perform app.require_person('take a copy');
  delete from app.copy_offers o where o.id = offer and o.to_user = app.uid() returning o.gui_id into src;
  if src is null then raise exception 'That copy is no longer on offer'; end if;
  return case when take then app.copy_app(src, null) end;
end $$;

-- ---------- moving and people ----------

create function app.check_move(gid uuid) returns void language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_user();
  if gid is null or not app.in_group(gid) then raise exception 'Unknown group %', gid; end if;
  if app.has_others(gid) then perform app.require_person('share something with a group'); end if;
end $$;

create function public.move_table(table_name text, group_id uuid) returns text language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.check_move(group_id);
  perform app.resolve(table_name);
  if split_part(table_name, '.', 1) <> app.me() then raise exception 'Only % can move %', split_part(table_name, '.', 1), table_name; end if;
  update app.tables t set group_id = group_id where t.table_name = table_name;
  return table_name;
end $$;

-- Move an app, with `tables` (default: every table it uses that is the caller's and in the same group) and the
-- files it stored.
create function public.move_app(id uuid, group_id uuid, tables text[] default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare old uuid; t text;
begin
  perform app.check_move(group_id);
  select g.group_id into old from app.guis g where g.id = id and g.owner = app.uid() and app.in_group(g.group_id);
  if old is null then raise exception 'GUI % not found or not yours', id; end if;
  if tables is null then
    select coalesce(array_agg(x.table_name), '{}') into tables
      from app.gui_tables x join app.tables a on a.table_name = x.table_name
      where x.gui_id = id and x.approved and a.group_id = old and split_part(x.table_name, '.', 1) = app.me();
  end if;
  foreach t in array tables loop perform public.move_table(t, group_id); end loop;
  update app.files f set group_id = group_id where f.gui_id = id and split_part(f.path, '/', 1) = app.me();
  update app.guis g set group_id = group_id, updated_at = now(), updated_by = app.uid() where g.id = id;
  return public.describe_gui(id);
end $$;

create function public.create_group(name text) returns uuid language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare gid uuid;
begin
  perform app.require_user();
  if nullif(btrim(name), '') is null then raise exception 'name is required'; end if;
  insert into app.groups (name, owner) values (btrim(name), app.uid()) returning app.groups.id into gid;
  insert into app.group_members (group_id, user_id) values (gid, app.uid());
  return gid;
end $$;

create function app.own_group(gid uuid, what text) returns void language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_person(what);
  if not exists (select 1 from app.groups g where g.id = gid and g.owner = app.uid() and not g.personal) then
    raise exception 'Only the person who made a group can %', what;
  end if;
end $$;

create function public.rename_group(group_id uuid, name text) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.own_group(group_id, 'rename it');
  if nullif(btrim(name), '') is null then raise exception 'name is required'; end if;
  update app.groups g set name = btrim(name) where g.id = group_id;
end $$;

create function public.add_to_group(group_id uuid, username text) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare target uuid;
begin
  perform app.own_group(group_id, 'add people');
  select u.id into target from app.users u where u.username = lower(btrim(username));
  if target is null then raise exception 'No member named "%". New people join Potluck first, approved by the admin.', username; end if;
  insert into app.group_members (group_id, user_id) values (group_id, target) on conflict do nothing;
end $$;

-- What a member put in a group goes back to their own "Just me".
create function app.take_back(gid uuid, uid uuid) returns void language plpgsql security definer set search_path = '' as $$
declare home uuid := app.personal_group(uid); u text;
begin
  select username into u from app.users where id = uid;
  update app.guis g set group_id = home where g.group_id = gid and g.owner = uid;
  update app.tables t set group_id = home where t.group_id = gid and split_part(t.table_name, '.', 1) = u;
  update app.files f set group_id = home where f.group_id = gid and split_part(f.path, '/', 1) = u;
end $$;

-- The group's maker removes someone, or a member leaves.
create function public.remove_from_group(group_id uuid, username text) returns void language plpgsql security definer set search_path = '' as $$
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
end $$;

create function public.delete_group(group_id uuid) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare m record;
begin
  perform app.own_group(group_id, 'delete it');
  for m in select x.user_id from app.group_members x where x.group_id = group_id loop
    perform app.take_back(group_id, m.user_id);
  end loop;
  delete from app.groups g where g.id = group_id;
end $$;

-- ---------- files ----------

-- Say which group a file belongs to, before storing it: the app's group, the one asked for, or "Just me".
create function public.register_file(path text, group_id uuid default null, gui uuid default null) returns text
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare gid uuid; old uuid;
begin
  if split_part(path, '/', 1) is distinct from app.require_user() then raise exception 'You can only store files in your own folder'; end if;
  select f.group_id into old from app.files f where f.path = path;
  if gui is not null then
    select g.group_id into gid from app.guis g where g.id = gui and app.in_group(g.group_id);
    if gid is null then raise exception 'GUI % not found', gui; end if;
    if old is not null and old <> gid then raise exception 'A file named % already belongs to another group', path; end if;
  else
    gid := coalesce(group_id, old, app.personal_group(app.uid()));
    if gid is distinct from old then
      if old is null then gid := app.pick_group(gid); else perform app.check_move(gid); end if;
    end if;
  end if;
  insert into app.files (path, group_id, gui_id) values (path, gid, gui)
    on conflict on constraint files_pkey do update set group_id = excluded.group_id, gui_id = coalesce(excluded.gui_id, app.files.gui_id);
  return path;
end $$;

-- Which of these files the caller may read, as {path: group}. For an app: only files in the app's own group.
create function public.allowed_files(paths text[], gui uuid default null) returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(p, x.gid), '{}') from unnest(paths) p left join app.files f on f.path = p
  cross join lateral (select coalesce(f.group_id, (select g.id from app.groups g where g.owner = app.uid() and g.personal)) as gid) x
  where app.can_see_file(p)
    and (gui is null or x.gid = (select g.group_id from app.guis g where g.id = gui and app.in_group(g.group_id)))
$$;

drop policy "members read files" on storage.objects;
create policy "members read files" on storage.objects for select to authenticated
  using (bucket_id = 'files' and app.can_see_file(name));

-- ---------- sync ----------

create or replace function public.sync_pull(since bigint default 0, max_changes int default 1000) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare lim int := least(greatest(coalesce(max_changes, 1000), 1), 5000); last bigint := coalesce(since, 0);
        c record; n int := 0; more boolean := false; r jsonb; changes jsonb[] := '{}'; mine text[];
begin
  perform app.require_user();
  select coalesce(array_agg(t.table_name), '{}') into mine
    from app.tables t join app.group_members m on m.group_id = t.group_id and m.user_id = app.uid();
  for c in select v.table_name, v.row_id, v.seq from app.row_versions v
           where v.seq > last and v.table_name = any(mine) order by v.seq limit lim + 1 loop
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

create or replace function public.describe_all() returns jsonb language sql stable security definer set search_path = '' as $$
  with mine as (select g.* from app.groups g join app.group_members m on m.group_id = g.id and m.user_id = app.uid())
  select jsonb_build_object(
    'me', app.me(),
    'groups', coalesce((select jsonb_agg(jsonb_build_object(
        'id', g.id, 'name', g.name, 'personal', g.personal, 'owner', (select u.username from app.users u where u.id = g.owner),
        'members', (select jsonb_agg(u.username order by u.username) from app.group_members m join app.users u on u.id = m.user_id where m.group_id = g.id))
        order by g.personal desc, g.name) from mine g), '[]'),
    'tables', coalesce((
      select jsonb_agg(jsonb_build_object(
          'table', c.tbl, 'owner', c.owner, 'group', c.group_id, 'columns', c.cols,
          'read_by', (select coalesce(jsonb_agg(x.gui_id), '[]') from app.gui_tables x join app.guis g on g.id = x.gui_id
                      where x.table_name = c.tbl and app.in_group(g.group_id)))
          || app.table_options(format('%I.%I', c.owner, c.name))
        order by c.tbl)
      from (
        select i.table_schema as owner, i.table_name as name, t.table_name as tbl, t.group_id,
               jsonb_agg(jsonb_build_object('name', i.column_name, 'type', i.data_type) order by i.ordinal_position) as cols
        from app.tables t join mine on mine.id = t.group_id
        join information_schema.columns i on i.table_schema = split_part(t.table_name, '.', 1) and i.table_name = split_part(t.table_name, '.', 2)
        group by 1, 2, 3, 4) c), '[]'),
    'guis', coalesce((select jsonb_agg(public.describe_gui(g.id) order by g.updated_at desc) from app.guis g join mine on mine.id = g.group_id), '[]'),
    'offers', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'app', g.name, 'from', u.username) order by o.created_at)
      from app.copy_offers o join app.guis g on g.id = o.gui_id join app.users u on u.id = o.from_user where o.to_user = app.uid()), '[]'))
$$;

-- ---------- joining and leaving Potluck ----------

create or replace function app.join(uid uuid, e text) returns text language plpgsql security definer set search_path = '' as $$
declare name text; problem text; current text;
begin
  select username into current from app.users where id = uid;
  if current is not null then return current; end if;
  select a.username into name from app.allowed_emails a where a.email = lower(e);
  if name is null then raise exception 'No username has been set for %. Ask the group admin to approve it with one.', e; end if;
  problem := app.username_problem(name, e);
  if problem is not null then raise exception 'The username "%" can''t be used (%). Ask the group admin to pick another.', name, problem; end if;
  insert into app.users (id, username) values (uid, name);
  execute format('create schema %I', name);
  execute format('grant usage on schema %I to anon, authenticated, potluck_sql', name);
  perform app.personal_group(uid);
  return name;
end $$;

-- Removing a user deletes their tables, apps and rows. Groups they made pass to the member who joined them first.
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

-- ---------- what exists already ----------

do $$
declare t record; ha uuid; boss uuid; shared boolean; name text;
begin
  for t in select id, username from app.users loop
    perform app.personal_group(t.id);
    execute format('grant usage on schema %I to potluck_sql', t.username);
  end loop;
  select id into boss from app.users order by username <> 'will', created_at limit 1;
  if boss is null then return; end if;
  insert into app.groups (name, owner) values ('Ha Family', boss) returning id into ha;
  insert into app.group_members (group_id, user_id) select ha, id from app.users;
  for t in select i.table_schema as s, i.table_name as n from information_schema.tables i
           where i.table_schema in (select username from app.users) and i.table_type = 'BASE TABLE' loop
    name := t.s || '.' || t.n;
    shared := (app.table_options(format('%I.%I', t.s, t.n))->>'shared')::boolean;
    insert into app.tables (table_name, group_id) values (name, ha);
    perform app.secure_table(format('%I.%I', t.s, t.n));
    if shared then perform app.row_rules(format('%I.%I', t.s, t.n), true); end if;
  end loop;
  update app.guis set group_id = ha;
  -- Apps keep what they use today: tables they list or name in their code, and websites their code names.
  insert into app.gui_tables (gui_id, table_name, approved)
    select g.id, a.table_name, true
    from app.guis g
    cross join lateral (select v.code from app.gui_versions v where v.gui_id = g.id order by v.version desc limit 1) c
    join app.tables a on a.table_name = any(g.reads) or c.code ~ ('\m' || replace(a.table_name, '.', '\.') || '\M');
  insert into app.gui_sites (gui_id, site, approved)
    select distinct g.id, m[1] || '://' || case when m[2] like '{%' or m[2] like '${%' then '*.' || m[3] else coalesce(m[2], '') || m[3] end, true
    from app.guis g
    cross join lateral (select v.code from app.gui_versions v where v.gui_id = g.id order by v.version desc limit 1) c
    cross join lateral regexp_matches(c.code, '(https|wss)://(\$?\{[a-z]+\}\.)?((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9])', 'g') m;
  insert into app.files (path, group_id)
    select o.name, ha from storage.objects o where o.bucket_id = 'files' and split_part(o.name, '/', 1) in (select username from app.users);
end $$;
alter table app.guis alter column group_id set not null, drop column reads;
drop function app.check_reads(text[]);

-- ---------- who may call what ----------

-- Nothing in schema app is for callers, except what the row rules and the row functions use themselves.
revoke execute on all functions in schema app from public, anon, authenticated;
grant execute on function app.uid, app.me, app.is_member, app.require_user, app.approved, app.resolve, app.data_columns, app.new_id,
  app.in_group, app.can_see, app.can_see_file to anon, authenticated;
grant execute on function app.sql_can_see, app.sql_can_see_gui to potluck_sql;

revoke all on app.groups, app.group_members, app.tables, app.gui_tables, app.gui_sites, app.files, app.copy_offers, app.secrets from public, anon, authenticated;
revoke all on app.guis, app.gui_versions from anon, authenticated;
grant usage on schema app to potluck_sql;
grant select on app.users, app.guis, app.gui_versions to potluck_sql;
alter table app.guis enable row level security;
alter table app.gui_versions enable row level security;
create policy sql_read on app.guis for select to potluck_sql using (app.sql_can_see_gui(group_id));
create policy sql_read on app.gui_versions for select to potluck_sql
  using (exists (select 1 from app.guis g where g.id = gui_id));

-- run_sql belongs to potluck_sql, so what runs in it has that role's rights and no more. (Changing the owner
-- needs create on the schema for a moment.) query() may still call it: its owner is a member of potluck_sql.
grant potluck_sql to current_user;
grant create on schema app to potluck_sql;
alter function app.run_sql owner to potluck_sql;
revoke create on schema app from potluck_sql;

revoke execute on function public.query, public.create_table, public.approve_app, public.create_gui, public.update_gui_code,
  public.update_gui_metadata, public.offer_copy, public.answer_copy, public.move_table, public.move_app, public.create_group,
  public.rename_group, public.add_to_group, public.remove_from_group, public.delete_group, public.register_file,
  public.allowed_files from public;
grant execute on function public.query, public.create_table, public.approve_app, public.create_gui, public.update_gui_code,
  public.update_gui_metadata, public.offer_copy, public.answer_copy, public.move_table, public.move_app, public.create_group,
  public.rename_group, public.add_to_group, public.remove_from_group, public.delete_group, public.register_file,
  public.allowed_files to anon, authenticated;
