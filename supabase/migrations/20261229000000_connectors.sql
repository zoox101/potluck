-- Connectors: how apps reach things outside Potluck without holding a key.
--  * A connector is a description, never code: an address, and the named actions apps may ask of it. The `connect`
--    function (supabase/functions/connect) carries them out. Its owner writes it (or their agent); like a table it
--    is in one group, and that group's people and apps use it. An app from another group needs a person's yes.
--  * A web connector may need a key. Only its owner, in person, enters that, for the address they are shown. It is
--    stored sealed by the function, whose sealing key the database doesn't have, for that connector and address
--    only: change the address and the key no longer opens. Nothing ever returns it.
--  * A home connector is carried out by a program on someone's own computer (home/), which connects out to
--    Potluck, says what it can do, and picks its calls up from app.calls. Nobody else can add to what it does.

create table app.homes (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references app.users on delete cascade,
  name text not null,
  token_hash text not null unique,
  topic text not null default 'home:' || encode(extensions.gen_random_bytes(24), 'hex'), -- where it is told to look
  last_seen timestamptz,
  created_at timestamptz not null default now()
);
create table app.connectors (
  name text primary key,                                     -- 'will.cloudflare'
  owner uuid not null references app.users on delete cascade,
  group_id uuid not null references app.groups on delete cascade,
  home uuid references app.homes on delete cascade,          -- null: a web connector
  address text,                                              -- 'https://api.cloudflare.com'; null for a home one
  description text not null default '',
  actions jsonb not null,
  key jsonb,                                                 -- where its key goes: {header, value: 'Bearer {key}'} or {query}
  updated_at timestamptz not null default now(),
  check ((home is null) = (address is not null))
);
create table app.connector_keys (
  connector text primary key references app.connectors on delete cascade,
  address text not null,                                     -- the only place it may be sent
  sealed text not null,
  created_at timestamptz not null default now()
);
create table app.gui_connectors (
  gui_id uuid not null references app.guis on delete cascade,
  connector text not null references app.connectors on delete cascade,
  approved boolean not null,
  primary key (gui_id, connector)
);
-- Every call: the queue home programs work from, and a record, for 30 days, of what was done.
create table app.calls (
  id uuid primary key default gen_random_uuid(),
  at timestamptz not null default now(),
  connector text not null,
  action text not null,
  by_user uuid not null references app.users on delete cascade,
  by_agent boolean not null,
  gui_id uuid,
  home uuid references app.homes on delete cascade,
  changes boolean not null,
  args jsonb,
  status text not null default 'waiting',                    -- waiting, running, done, failed, expired
  result jsonb,
  error text
);
create index calls_by on app.calls (by_user, at desc);
create index calls_connector on app.calls (connector, at desc);
create index calls_waiting on app.calls (home, at) where status = 'waiting';
revoke all on app.homes, app.connectors, app.connector_keys, app.gui_connectors, app.calls from public, anon, authenticated;

-- ---------- describing one ----------

create function app.is_change(action jsonb) returns boolean language sql immutable set search_path = '' as $$
  select coalesce((action->>'changes')::boolean, coalesce(action->>'method', 'GET') <> 'GET')
$$;

create function app.check_actions(actions jsonb, web boolean) returns void language plpgsql stable security definer set search_path = '' as $$
declare a record; i record;
begin
  if jsonb_typeof(actions) is distinct from 'object' or actions = '{}' then raise exception 'actions must be an object: {"getUsage": {...}}'; end if;
  if length(actions::text) > 100000 or (select count(*) from jsonb_object_keys(actions)) > 60 then raise exception 'Too many actions for one connector'; end if;
  for a in select * from jsonb_each(actions) loop
    if a.key !~ '^[a-zA-Z][a-zA-Z0-9_]{0,60}$' then raise exception 'Bad action name "%": use letters, digits and _', a.key; end if;
    if jsonb_typeof(a.value) <> 'object' or coalesce(a.value->>'description', '') = '' then raise exception 'Action % needs a description', a.key; end if;
    if jsonb_typeof(coalesce(a.value->'changes', 'true')) <> 'boolean' or jsonb_typeof(coalesce(a.value->'confirm', 'true')) <> 'boolean' then
      raise exception 'Action %: changes and confirm are true or false', a.key;
    end if;
    if jsonb_typeof(coalesce(a.value->'inputs', '{}')) <> 'object' then raise exception 'Action %: inputs must be an object: {"days": {"type": "number"}}', a.key; end if;
    for i in select * from jsonb_each(coalesce(a.value->'inputs', '{}')) loop
      if i.key !~ '^[a-zA-Z][a-zA-Z0-9_]{0,60}$' or jsonb_typeof(i.value) <> 'object' or coalesce(i.value->>'type', '') not in ('text', 'number', 'boolean', 'json') then
        raise exception 'Action %, input %: give a type, one of text, number, boolean, json', a.key, i.key;
      end if;
    end loop;
    if web then
      if coalesce(a.value->>'path', '') !~ '^/' or a.value->>'path' ~ '^//|\\|[[:space:]]' then raise exception 'Action % needs a path starting with /', a.key; end if;
      if coalesce(a.value->>'method', 'GET') not in ('GET', 'POST', 'PUT', 'PATCH', 'DELETE') then raise exception 'Action %: unknown method', a.key; end if;
      if jsonb_typeof(coalesce(a.value->'query', '{}')) <> 'object' or jsonb_typeof(coalesce(a.value->'headers', '{}')) <> 'object' then
        raise exception 'Action %: query and headers must be objects', a.key;
      end if;
    end if;
  end loop;
end $$;

-- A public web address, and nothing of Potluck's own. (The function also checks where the name leads.)
create function app.check_address(address text) returns text language plpgsql immutable set search_path = '' as $$
declare a text := lower(rtrim(btrim(address), '/'));
begin
  if a is null or a !~ '^https://([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$' then
    raise exception 'address must be a site and nothing more, like https://api.example.com (paths belong to actions)';
  end if;
  if a ~ '\.(supabase\.(co|in|com|net)|local|localhost|internal|lan|home|arpa|test|ts\.net)$' then raise exception 'Connectors can''t reach %', a; end if;
  return a;
end $$;

create function app.check_key(key jsonb) returns jsonb language plpgsql immutable set search_path = '' as $$
begin
  if key is null or key = 'null' or key = '{}' then return null; end if;
  if key ? 'query' and key->>'query' ~ '^[A-Za-z0-9_.-]{1,60}$' then return jsonb_build_object('query', key->>'query'); end if;
  if key->>'header' ~ '^[A-Za-z0-9-]{1,60}$' and lower(key->>'header') not in ('host', 'content-length', 'connection', 'transfer-encoding')
     and coalesce(key->>'value', '{key}') ~ '^[ -~]*\{key\}[ -~]*$' then
    return jsonb_build_object('header', key->>'header', 'value', coalesce(key->>'value', '{key}'));
  end if;
  raise exception 'key says where the key goes: {"header": "Authorization", "value": "Bearer {key}"} or {"query": "api_key"}. Never put the key itself here: its owner enters it on the site.';
end $$;

create function app.my_connector(name text) returns app.connectors language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_variable
declare c app.connectors;
begin
  perform app.require_user();
  select * into c from app.connectors x where x.name = name and app.in_group(x.group_id);
  if c.name is null then raise exception 'No connector named %', name; end if;
  if c.owner <> app.uid() then raise exception 'Only % can change %', split_part(name, '.', 1), name; end if;
  return c;
end $$;

create function app.connector_info(c app.connectors) returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object('connector', c.name, 'owner', split_part(c.name, '.', 1), 'group', c.group_id, 'address', c.address,
    'description', c.description, 'actions', c.actions, 'key_goes', c.key,
    'needs_key', case when c.key is not null then not exists (select 1 from app.connector_keys k where k.connector = c.name and k.address = c.address) end,
    'home', (select jsonb_build_object('name', h.name, 'connected', coalesce(h.last_seen > now() - interval '90 seconds', false)) from app.homes h where h.id = c.home)))
$$;

create function public.create_connector(name text, address text, actions jsonb, description text default '', key jsonb default null, group_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare me text := app.require_user(); c app.connectors; gid uuid;
begin
  if name !~ '^[a-z][a-z0-9_]{0,40}$' then raise exception 'name must be lowercase letters, digits and _, like cloudflare'; end if;
  if exists (select 1 from app.connectors x where x.name = me || '.' || name) then raise exception 'There is already a connector %.%', me, name; end if;
  if (select count(*) from app.connectors x where x.owner = app.uid()) >= 100 then raise exception 'You have too many connectors'; end if;
  perform app.check_actions(actions, true);
  gid := app.pick_group(group_id);
  if app.has_others(gid) then perform app.require_person('share a connector with a group'); end if;
  insert into app.connectors (name, owner, group_id, address, description, actions, key)
    values (me || '.' || name, app.uid(), gid, app.check_address(address), coalesce(description, ''), actions, app.check_key(key)) returning * into c;
  return app.connector_info(c) || case when c.key is null then '{}'::jsonb else jsonb_build_object('next',
    format('Ask the user to open https://zoox101.github.io/potluck/#/settings and enter the key for %s under Connectors. Never ask them to give the key to you.', c.name)) end;
end $$;

-- Omitted fields stay as they are; key '{}' means it needs none.
create function public.update_connector(name text, address text default null, actions jsonb default null, description text default null, key jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare old app.connectors := app.my_connector(name); c app.connectors;
begin
  if old.home is not null then raise exception '% is described by the program at home that carries it out. Change it there.', name; end if;
  if actions is not null then perform app.check_actions(actions, true); end if;
  update app.connectors x set address = case when address is null then x.address else app.check_address(address) end,
      actions = coalesce(actions, x.actions), description = coalesce(description, x.description),
      key = case when key is null then x.key else app.check_key(key) end, updated_at = now()
    where x.name = name returning * into c;
  perform app.log_change('connector', 'Changed the connector ' || name, null, to_jsonb(old));
  return app.connector_info(c);
end $$;

create function public.delete_connector(name text) returns text language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare c app.connectors := app.my_connector(name);
begin
  perform app.log_change('delete_connector', 'Deleted the connector ' || name, null, jsonb_build_object('connector', to_jsonb(c),
    'key', (select to_jsonb(k) from app.connector_keys k where k.connector = name),
    'apps', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from app.gui_connectors x where x.connector = name)));
  delete from app.connectors x where x.name = name;
  return name;
end $$;

create function public.move_connector(name text, group_id uuid) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare c app.connectors := app.my_connector(name); old uuid := c.group_id;
begin
  perform app.check_move(group_id);
  update app.connectors x set group_id = group_id where x.name = name returning * into c;
  if old <> group_id then
    perform app.log_change('move_connector', format('Moved the connector %s to %s', name, (select g.name from app.groups g where g.id = group_id)), null,
      jsonb_build_object('connector', name, 'group', old));
  end if;
  return app.connector_info(c);
end $$;

-- ---------- keys ----------

-- Called by the connect function, as the person, with the key already sealed. `address` is what they were shown.
create function public.save_connector_key(connector text, address text, sealed text) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare c app.connectors;
begin
  perform app.require_person('enter a connector''s key');
  c := app.my_connector(connector);
  if c.key is null then raise exception '% doesn''t use a key', connector; end if;
  if c.address is distinct from address then raise exception '% now goes to %. Check that and enter the key again.', connector, c.address; end if;
  if sealed !~ '^v1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$' then raise exception 'This key isn''t sealed'; end if;
  insert into app.connector_keys as k (connector, address, sealed) values (connector, address, sealed)
    on conflict on constraint connector_keys_pkey do update set address = excluded.address, sealed = excluded.sealed, created_at = now();
end $$;

create function public.remove_connector_key(connector text) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.my_connector(connector);
  delete from app.connector_keys k where k.connector = connector;
end $$;

-- ---------- calling one ----------

-- Is this person, with this app, allowed this action now? Answers {call, changes, home?}, or why not:
-- {refused}, {unavailable} (try later) or {confirm} (ask the person, then call again with confirmed).
create function public.start_call(connector text, action text, args jsonb default '{}', gui uuid default null, confirmed boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare c app.connectors; a jsonb; gg uuid; ok boolean; id uuid; h app.homes; n int;
begin
  perform app.require_user();
  select * into c from app.connectors x where x.name = connector and app.in_group(x.group_id);
  if c.name is null then raise exception 'No connector named %', connector; end if;
  a := c.actions->action;
  if a is null then raise exception '% has no action "%". It has: %', connector, action, (select string_agg(k, ', ') from jsonb_object_keys(c.actions) k); end if;
  if gui is not null then
    select g.group_id into gg from app.guis g where g.id = gui;
    if gg is null or not app.in_group(gg) then raise exception 'GUI % not found', gui; end if;
    insert into app.gui_connectors (gui_id, connector, approved) values (gui, connector, gg = c.group_id) on conflict do nothing;
    select x.approved or gg = c.group_id into ok from app.gui_connectors x where x.gui_id = gui and x.connector = connector;
    if not ok then return jsonb_build_object('refused', format('This app is waiting for permission to use %s', connector)); end if;
  end if;
  if coalesce((a->>'confirm')::boolean, false) then
    perform app.require_person('do this: ' || (a->>'description'));
    if not confirmed then return jsonb_build_object('confirm', a->>'description'); end if;
  end if;
  if c.key is not null and not exists (select 1 from app.connector_keys k where k.connector = connector and k.address = c.address) then
    return jsonb_build_object('refused', format('%s needs its key. %s enters it in Potluck''s Settings, under Connectors.', connector, split_part(connector, '.', 1)));
  end if;
  if length(args::text) > 200000 then raise exception 'That is too much to send'; end if;
  select count(*) into n from app.calls x where x.by_user = app.uid() and x.at > now() - interval '1 minute';
  if n >= 120 then return jsonb_build_object('unavailable', 'Too many connector calls. Wait a minute.'); end if;
  if c.home is not null then
    select * into h from app.homes x where x.id = c.home;
    if coalesce(h.last_seen < now() - interval '90 seconds', true) then return jsonb_build_object('unavailable', format('%s isn''t connected right now', h.name)); end if;
  end if;
  if random() < 0.01 then delete from app.calls x where x.at < now() - interval '30 days'; end if;
  insert into app.calls (connector, action, by_user, by_agent, gui_id, home, changes, args)
    values (connector, action, app.uid(), auth.uid() is null, gui, c.home, app.is_change(a), coalesce(args, '{}')) returning app.calls.id into id;
  return jsonb_strip_nulls(jsonb_build_object('call', id, 'changes', app.is_change(a), 'home', h.topic));
end $$;

-- What was done through connectors: the caller's own calls, and everyone's through the caller's connectors.
create function public.recent_calls(connector text default null, max_calls int default 50) returns jsonb language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.require_user();
  return coalesce((select jsonb_agg(to_jsonb(z)) from (
    select x.at, x.connector, x.action, case when x.changes then x.args end as args, u.username as by, x.by_agent as agent, x.gui_id as gui, x.changes, x.status, x.error
    from app.calls x join app.users u on u.id = x.by_user
    where (connector is null or x.connector = connector)
      and (x.by_user = app.uid() or exists (select 1 from app.connectors c where c.name = x.connector and c.owner = app.uid()))
    order by x.at desc limit least(greatest(coalesce(max_calls, 50), 1), 500)) z), '[]');
end $$;

-- For the connect function alone (service_role). A call is opened once.
create function public.open_call(call uuid) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare x app.calls; c app.connectors;
begin
  update app.calls y set status = 'running' where y.id = call and y.status = 'waiting' and y.home is null and y.at > now() - interval '30 seconds' returning * into x;
  if x.id is null then raise exception 'No such call'; end if;
  select * into c from app.connectors y where y.name = x.connector;
  return jsonb_build_object('connector', c.name, 'address', c.address, 'action', c.actions->x.action, 'args', x.args, 'key', c.key,
    'sealed', (select k.sealed from app.connector_keys k where k.connector = c.name and k.address = c.address));
end $$;
create function public.close_call(call uuid, error text default null) returns void language sql security definer set search_path = '' as $$
  update app.calls x set status = case when close_call.error is null then 'done' else 'failed' end, error = left(close_call.error, 300),
    args = case when x.changes then x.args end where x.id = close_call.call and x.status = 'running'
$$;
-- How a call to a home is going; its result is handed over once and not kept. `give_up`: don't start it later.
create function public.home_result(call uuid, give_up boolean default false) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare x app.calls;
begin
  if give_up then update app.calls y set status = 'expired', args = case when y.changes then y.args end where y.id = call and y.status = 'waiting'; end if;
  select * into x from app.calls y where y.id = call and y.home is not null;
  if x.status in ('done', 'failed') then update app.calls y set result = null where y.id = call; end if;
  return jsonb_build_object('status', x.status, 'result', x.result, 'error', x.error);
end $$;

-- ---------- homes ----------

-- The token is shown once, for the program at home. It can only offer connectors and answer their calls.
create function public.create_home(name text) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare token text := 'ph_' || encode(extensions.gen_random_bytes(24), 'hex'); id uuid;
begin
  perform app.require_user();
  if nullif(btrim(name), '') is null then raise exception 'name is required'; end if;
  if (select count(*) from app.homes h where h.owner = app.uid()) >= 10 then raise exception 'You have too many homes'; end if;
  insert into app.homes (owner, name, token_hash) values (app.uid(), left(btrim(name), 60), encode(extensions.digest(token, 'sha256'), 'hex')) returning app.homes.id into id;
  return jsonb_build_object('id', id, 'token', token);
end $$;
create function public.delete_home(id uuid) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform app.require_person('disconnect a home');
  delete from app.homes h where h.id = delete_home.id and h.owner = app.uid();
  if not found then raise exception 'No home % of yours', id; end if;
end $$;

create function app.home_of(token text) returns app.homes language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare h app.homes;
begin
  update app.homes x set last_seen = now() where x.token_hash = encode(extensions.digest(token, 'sha256'), 'hex') and app.approved(x.owner) returning * into h;
  if h.id is null then raise exception 'This home isn''t connected to Potluck any more'; end if;
  return h;
end $$;

-- What the program can do now: {lights: {description, actions}}. New ones start private to the home's owner.
create function public.home_hello(token text, connectors jsonb) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare h app.homes := app.home_of(token); e record; full_name text; c app.connectors;
begin
  for e in select * from jsonb_each(connectors) loop
    if e.key !~ '^[a-z][a-z0-9_]{0,40}$' then raise exception 'Bad connector name "%"', e.key; end if;
    perform app.check_actions(e.value->'actions', false);
    full_name := (select u.username from app.users u where u.id = h.owner) || '.' || e.key;
    select * into c from app.connectors x where x.name = full_name;
    if c.name is not null and c.home is distinct from h.id then raise exception '% is already another connector', full_name; end if;
    insert into app.connectors as x (name, owner, group_id, home, description, actions)
      values (full_name, h.owner, app.personal_group(h.owner), h.id, coalesce(e.value->>'description', ''), e.value->'actions')
      on conflict on constraint connectors_pkey do update set description = excluded.description, actions = excluded.actions, updated_at = now()
        where (x.description, x.actions) is distinct from (excluded.description, excluded.actions);
  end loop;
  return jsonb_build_object('topic', h.topic, 'name', h.name);
end $$;

-- Hand over the calls that are waiting, each once. Old ones are dropped: lights don't go on hours later.
create function public.home_take(token text) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare h app.homes := app.home_of(token); r jsonb;
begin
  update app.calls x set status = 'expired', args = case when x.changes then x.args end where x.home = h.id and x.status = 'waiting' and x.at < now() - interval '10 seconds';
  with t as (update app.calls x set status = 'running' where x.id in
      (select y.id from app.calls y where y.home = h.id and y.status = 'waiting' order by y.at limit 20 for update skip locked) returning x.*)
  select coalesce(jsonb_agg(jsonb_build_object('call', t.id, 'connector', split_part(t.connector, '.', 2), 'action', t.action, 'args', t.args) order by t.at), '[]') into r from t;
  return r;
end $$;
create function public.home_answer(token text, call uuid, result jsonb default null, error text default null) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare h app.homes := app.home_of(token);
begin
  if length(result::text) > 4000000 then result := null; error := 'The answer was too big'; end if;
  update app.calls x set status = case when error is null then 'done' else 'failed' end, result = result, error = left(error, 300), args = case when x.changes then x.args end
    where x.id = call and x.home = h.id and x.status = 'running';
end $$;

-- ---------- apps, groups and undo: as for tables ----------

drop function public.approve_app(uuid, text[], boolean, text[]);
create or replace function public.approve_app(id uuid, tables text[] default '{}', allow boolean default true, folders text[] default '{}', connectors text[] default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare t text;
begin
  perform app.require_person('decide what an app can use');
  if not app.in_group((select g.group_id from app.guis g where g.id = id)) then raise exception 'GUI % not found', id; end if;
  foreach t in array coalesce(tables, '{}') loop perform app.resolve(t); end loop;
  if allow then
    update app.gui_tables x set approved = true where x.gui_id = id and x.table_name = any(tables);
    update app.gui_connectors x set approved = true from app.connectors c where x.gui_id = id and x.connector = any(connectors) and c.name = x.connector and app.in_group(c.group_id);
    update app.gui_files x set approved = true where x.gui_id = id and app.folder(x.path) = any(folders) and app.can_see_file(x.path);
  else
    delete from app.gui_tables x where x.gui_id = id and x.table_name = any(tables);
    delete from app.gui_connectors x using app.connectors c where x.gui_id = id and x.connector = any(connectors) and c.name = x.connector and app.in_group(c.group_id);
    delete from app.gui_files x where x.gui_id = id and not x.approved and app.folder(x.path) = any(folders) and app.can_see_file(x.path);
  end if;
  return public.describe_gui(id);
end $$;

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
                  where x.gui_id = g.id and not x.approved and app.can_see_file(x.path) group by 1) y),
      'connectors', (select coalesce(jsonb_agg(c.name order by c.name), '[]') from app.gui_connectors x join app.connectors c on c.name = x.connector
                     where x.gui_id = g.id and not x.approved and c.group_id <> g.group_id and app.in_group(c.group_id))),
    'connectors', (select coalesce(jsonb_agg(c.name order by c.name), '[]') from app.gui_connectors x join app.connectors c on c.name = x.connector
                   where x.gui_id = g.id and (x.approved or c.group_id = g.group_id) and app.in_group(c.group_id)),
    'borrows', (select coalesce(jsonb_agg(x.path order by x.path), '[]') from app.gui_files x join app.files f on f.path = x.path
                where x.gui_id = g.id and x.approved and f.group_id <> g.group_id and app.can_see_file(x.path)),
    'forked_from', g.forked_from, 'updated_at', g.updated_at, 'updated_by', ub.username,
    'version', (select max(v.version) from app.gui_versions v where v.gui_id = g.id))
  from app.guis g join app.users u on u.id = g.owner left join app.users ub on ub.id = g.updated_by
  where g.id = describe_gui.id and app.in_group(g.group_id)
$$;

create or replace function public.move_preview(id uuid) returns jsonb language sql stable security definer set search_path = '' as $$
  with g as (select * from app.guis x where x.id = move_preview.id and app.in_group(x.group_id)),
  t as (select x.table_name from g join app.gui_tables x on x.gui_id = g.id join app.tables a on a.table_name = x.table_name
        where x.approved and a.group_id = g.group_id and split_part(x.table_name, '.', 1) = app.me()),
  f as (select x.path from g join app.gui_files x on x.gui_id = g.id join app.files a on a.path = x.path
        where a.group_id = g.group_id and split_part(x.path, '/', 1) = app.me()),
  k as (select x.connector from g join app.gui_connectors x on x.gui_id = g.id join app.connectors a on a.name = x.connector
        where a.group_id = g.group_id and a.owner = app.uid()),
  o as (select o.name, (select coalesce(jsonb_agg(x.connector order by x.connector), '[]') from app.gui_connectors x join k using (connector) where x.gui_id = o.id) as connectors,
               (select coalesce(jsonb_agg(x.table_name order by x.table_name), '[]') from app.gui_tables x join t using (table_name) where x.gui_id = o.id) as tables,
               (select count(*) from app.gui_files x join f using (path) where x.gui_id = o.id) as files
        from app.guis o join g on g.group_id = o.group_id and g.id <> o.id)
  select jsonb_build_object('tables', (select coalesce(jsonb_agg(table_name order by table_name), '[]') from t), 'files', (select count(*) from f),
    'connectors', (select coalesce(jsonb_agg(connector order by connector), '[]') from k),
    'shared', (select coalesce(jsonb_agg(jsonb_build_object('app', name, 'tables', tables, 'files', files, 'connectors', connectors) order by name), '[]') from o where files > 0 or tables <> '[]' or connectors <> '[]'))
$$;

create or replace function public.move_app(id uuid, group_id uuid, tables text[] default null, shared boolean default true) returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare old uuid; t text; was jsonb; files text[]; links text[];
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
  select coalesce(array_agg(x.connector), '{}') into links
    from app.gui_connectors x join app.connectors a on a.name = x.connector
    where x.gui_id = id and a.group_id = old and a.owner = app.uid()
      and (shared or not exists (select 1 from app.gui_connectors y join app.guis o on o.id = y.gui_id where y.connector = x.connector and o.id <> id and o.group_id = old));
  select coalesce(jsonb_object_agg(a.table_name, a.group_id), '{}') into was from app.tables a where a.table_name = any(tables);
  foreach t in array tables loop perform app.put_table(t, group_id); end loop;
  update app.files f set group_id = group_id where f.path = any(files);
  -- What it was using it keeps using, wherever that stays.
  update app.gui_connectors x set approved = true from app.connectors a where x.gui_id = id and a.name = x.connector and a.group_id = old;
  update app.connectors a set group_id = group_id where a.name = any(links);
  update app.guis g set group_id = group_id, updated_at = now(), updated_by = app.uid() where g.id = id;
  if old <> group_id then
    perform app.log_change('move', format('Moved %s to %s', (select g.name from app.guis g where g.id = id), (select g.name from app.groups g where g.id = group_id)),
      null, jsonb_build_object('app', id, 'group', old, 'tables', was, 'files', to_jsonb(files), 'connectors', to_jsonb(links)));
  end if;
  return public.describe_gui(id);
end $$;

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
    'connectors', (select coalesce(jsonb_agg(to_jsonb(x)), '[]') from app.gui_connectors x where x.gui_id = id),
    'files', (select coalesce(jsonb_agg(jsonb_build_object('path', x.path, 'approved', x.approved)), '[]') from app.gui_files x where x.gui_id = id)));
  delete from app.guis x where x.id = id;
  return id;
end $$;

create or replace function app.take_back(gid uuid, uid uuid) returns void language plpgsql security definer set search_path = '' as $$
declare own uuid := app.personal_group(uid); u text;
begin
  select username into u from app.users where id = uid;
  update app.guis g set group_id = own where g.group_id = gid and g.owner = uid;
  update app.tables t set group_id = own where t.group_id = gid and split_part(t.table_name, '.', 1) = u;
  update app.connectors c set group_id = own where c.group_id = gid and c.owner = uid;
  update app.files f set group_id = own where f.group_id = gid and split_part(f.path, '/', 1) = u;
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
      'connectors', (select coalesce(jsonb_agg(x.name), '[]') from app.connectors x where x.group_id = group_id and x.owner = app.uid()),
      'tables', (select coalesce(jsonb_agg(x.table_name), '[]') from app.tables x where x.group_id = group_id and split_part(x.table_name, '.', 1) = app.me()),
      'files', (select coalesce(jsonb_agg(x.path), '[]') from app.files x where x.group_id = group_id and split_part(x.path, '/', 1) = app.me())))
    from app.groups g where g.id = group_id;
  for m in select x.user_id from app.group_members x where x.group_id = group_id loop
    perform app.take_back(group_id, m.user_id);
  end loop;
  delete from app.groups g where g.id = group_id;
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
    insert into app.gui_connectors (gui_id, connector, approved)
      select g.id, a.name, (x->>'approved')::boolean from jsonb_array_elements(d->'connectors') x join app.connectors a on a.name = x->>'connector' on conflict do nothing;
  when 'connector' then
    perform public.update_connector(d->>'name', d->>'address', d->'actions', d->>'description', coalesce(nullif(d->'key', 'null'), '{}'));
  when 'delete_connector' then
    if exists (select 1 from app.connectors x where x.name = d->'connector'->>'name') then raise exception 'There is a new connector named %. Delete that one first.', d->'connector'->>'name'; end if;
    if d->'connector'->>'home' is not null and not exists (select 1 from app.homes h where h.id = (d->'connector'->>'home')::uuid) then raise exception 'The home it ran on is no longer connected'; end if;
    insert into app.connectors select * from jsonb_populate_record(null::app.connectors,
      d->'connector' || jsonb_build_object('group_id', app.group_or_mine((d->'connector'->>'group_id')::uuid)));
    insert into app.connector_keys select * from jsonb_populate_record(null::app.connector_keys, d->'key') r where r.connector is not null;
    insert into app.gui_connectors select r.* from jsonb_populate_recordset(null::app.gui_connectors, d->'apps') r join app.guis a on a.id = r.gui_id;
  when 'move_connector' then
    perform public.move_connector(d->>'connector', (d->>'group')::uuid);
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
      update app.connectors f set group_id = (d->>'group')::uuid from app.guis a where a.id = (d->>'app')::uuid and f.group_id = a.group_id
        and f.owner = app.uid() and f.name in (select jsonb_array_elements_text(d->'connectors'));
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
    update app.connectors x set group_id = gid where x.owner = app.uid() and x.group_id = app.personal_group(app.uid()) and x.name in (select jsonb_array_elements_text(d->'connectors'));
    note := 'What other people had shared there is still private to them; they can share it again.';
  else
    raise exception 'Undo this one with the files function: {"action": "restore", "change": %}', change;
  end case;
  update app.changes x set undone_at = now() where x.id = change;
  return jsonb_strip_nulls(jsonb_build_object('undone', c.what, 'note', note));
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
    'connectors', coalesce((select jsonb_agg(app.connector_info(c) order by c.name) from app.connectors c join mine on mine.id = c.group_id), '[]'),
    'homes', coalesce((select jsonb_agg(jsonb_build_object('id', h.id, 'name', h.name, 'last_seen', h.last_seen) order by h.name) from app.homes h where h.owner = app.uid()), '[]'),
    'offers', coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'app', g.name, 'from', u.username) order by o.created_at)
      from app.copy_offers o join app.guis g on g.id = o.gui_id join app.users u on u.id = o.from_user where o.to_user = app.uid()), '[]'))
$$;

revoke execute on function app.is_change, app.check_actions, app.check_address, app.check_key, app.my_connector, app.connector_info, app.home_of from public;
revoke execute on function public.create_connector, public.update_connector, public.delete_connector, public.move_connector, public.save_connector_key, public.remove_connector_key,
  public.start_call, public.recent_calls, public.create_home, public.delete_home, public.home_hello, public.home_take, public.home_answer, public.approve_app from public;
grant execute on function public.create_connector, public.update_connector, public.delete_connector, public.move_connector, public.save_connector_key, public.remove_connector_key,
  public.start_call, public.recent_calls, public.create_home, public.delete_home, public.home_hello, public.home_take, public.home_answer, public.approve_app to anon, authenticated;
revoke execute on function public.open_call, public.close_call, public.home_result from public, anon, authenticated;
grant execute on function public.open_call, public.close_call, public.home_result to service_role;
