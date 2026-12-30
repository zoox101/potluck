-- Functions: the part of an app that runs in the cloud, with nobody looking.
--  * A function is written in the app's own code, as <script type="potluck/function" name="..." data-watch="owner.table">,
--    so it is versioned, undone and copied with the app. app.functions holds what was read from the latest version.
--  * It runs when there is a reason to: a table it watches changed, the time it last asked for has come, or its fixed
--    schedule says so. Each has one next_run; app.tick, every minute, starts the `run` function only for what is due.
--  * It runs as the person who last changed it or turned it on, with an agent's rights (what needs a person is
--    refused), and reaches only what its app may use. While it runs, its x-potluck-run token stands for that person;
--    the token stays in supabase/functions/run, which hands the function's code nothing but `db`.
--  * One that fails is tried again, later each time. One that never finishes, 3 times in a row, is turned off.

create table app.functions (
  gui_id uuid not null references app.guis on delete cascade,
  name text not null,
  code text not null,
  watches text[] not null default '{}',
  every text,                    -- '30 minutes'
  daily text,                    -- '06:30 America/Los_Angeles'
  turned_on boolean not null default true,
  stopped text,                  -- why Potluck turned it off
  run_as uuid references app.users on delete set null,
  changed_at timestamptz,        -- due because its data (or its code) changed
  wake_at timestamptz,           -- due because it asked, or by its schedule
  retry_at timestamptz,          -- due because it failed
  next_run timestamptz generated always as (least(changed_at, wake_at, retry_at)) stored,
  hold_until timestamptz,        -- not before this, whatever is due
  last_start timestamptz,
  failures int not null default 0,
  lost int not null default 0,   -- runs in a row that never finished
  primary key (gui_id, name)
);
create index functions_due on app.functions (next_run) where turned_on;

create table app.runs (
  id uuid primary key default gen_random_uuid(),
  gui_id uuid not null,
  name text not null,
  user_id uuid not null references app.users on delete cascade,
  token_hash text unique,        -- only while it runs
  reason text not null,          -- data, time or retry
  status text not null default 'running' check (status in ('running', 'done', 'failed', 'lost')),
  started_at timestamptz not null default now(),
  ended_at timestamptz,
  error text,
  log jsonb,
  cpu int, calls int,
  foreign key (gui_id, name) references app.functions on delete cascade
);
create index runs_of on app.runs (gui_id, name, started_at desc);
create index runs_running on app.runs (started_at) where status = 'running';
revoke all on app.functions, app.runs from public, anon, authenticated;

-- ---------- who a run is ----------

create function app.current_run() returns app.runs language sql stable security definer set search_path = '' as $$
  select r from app.runs r where r.status = 'running' and r.started_at > now() - interval '3 minutes'
    and r.token_hash = encode(extensions.digest(nullif(current_setting('request.headers', true), '')::json->>'x-potluck-run', 'sha256'), 'hex')
$$;
create or replace function app.uid() returns uuid language plpgsql stable security definer set search_path = '' as $$
declare h json := nullif(current_setting('request.headers', true), '')::json; k text := h->>'x-potluck-key';
begin
  if auth.uid() is not null then return auth.uid(); end if;
  if h->>'x-potluck-run' is not null then return (app.current_run()).user_id; end if;
  if k is null then return null; end if;
  return (select user_id from app.api_keys where key_hash = encode(extensions.digest(k, 'sha256'), 'hex'));
end $$;

-- ---------- reading them from an app's code ----------

create function app.functions_in(code text) returns table (name text, code text, watches text[], every text, daily text)
language sql immutable set search_path = '' as $$
  select btrim(coalesce(substring(a from '(?:^|\s)name\s*=\s*["'']([^"'']*)["'']'), '')), btrim(body, E' \t\r\n'),
    array_remove(regexp_split_to_array(btrim(coalesce(substring(a from 'data-watch\s*=\s*["'']([^"'']*)["'']'), '')), '[\s,]+'), ''),
    nullif(btrim(substring(a from 'data-every\s*=\s*["'']([^"'']*)["'']')), ''),
    nullif(btrim(substring(a from 'data-daily\s*=\s*["'']([^"'']*)["'']')), '')
  from (select m[1] as a, m[2] as body from regexp_matches(functions_in.code, '<script([^>]*?)>(.*?)</script>', 'gi') m) x
  where a ~* 'type\s*=\s*["'']potluck/function["'']'
$$;
-- The app's page alone, for the checks that are about pages.
create function app.page_of(code text) returns text language sql immutable set search_path = '' as $$
  select regexp_replace(code, '<script[^>]*?potluck/function[^>]*?>.*?</script>', '', 'gi')
$$;

create function app.is_zone(z text) returns boolean language plpgsql stable set search_path = '' as $$
begin
  if z is null or (z !~ '^[A-Z][A-Za-z_]+/' and z <> 'UTC') then return false; end if;
  perform now() at time zone z;
  return true;
exception when invalid_parameter_value then return false;
end $$;

-- The next time a schedule falls due, or null without one. Wrong ones raise an error.
create function app.next_time(every text, daily text, after timestamptz default now()) returns timestamptz language plpgsql stable set search_path = '' as $$
declare m text[]; a timestamptz; b timestamptz; d date;
begin
  if every is not null then
    m := regexp_match(every, '^(\d{1,4}) ?(minute|hour|day)s?$');
    if m is null or (m[1] || ' ' || m[2])::interval < interval '5 minutes' then raise exception 'data-every must look like "30 minutes" or "2 hours", and be at least 5 minutes'; end if;
    a := after + (m[1] || ' ' || m[2])::interval;
  end if;
  if daily is not null then
    m := regexp_match(daily, '^([01]\d|2[0-3]):([0-5]\d) (\S+)$');
    if m is null or not app.is_zone(m[3]) then raise exception 'data-daily must look like "06:30 America/Los_Angeles"'; end if;
    d := (after at time zone m[3])::date;
    b := (d + (m[1] || ':' || m[2])::time) at time zone m[3];
    if b <= after then b := (d + 1 + (m[1] || ':' || m[2])::time) at time zone m[3]; end if;
  end if;
  return least(a, b);
end $$;

-- When a run asked to be woken: {"wake": "2026-12-31T06:30", "zone": "America/Los_Angeles"}, or a time with its own offset.
create function app.wake_time(answer jsonb) returns timestamptz language plpgsql stable set search_path = '' as $$
declare w text := case when jsonb_typeof(answer) = 'object' then answer->>'wake' end; z text := case when jsonb_typeof(answer) = 'object' then answer->>'zone' end;
begin
  if w is null then return null; end if;
  if w ~ '^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)$' then return w::timestamptz; end if;
  if w ~ '^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?$' and app.is_zone(z) then return w::timestamp at time zone z; end if;
  raise exception 'It returned a wake time Potluck can''t read. Return {wake: "2026-12-31T06:30", zone: "America/Los_Angeles"}, or a Date as wake';
end $$;

create function app.function_problems(gui uuid, code text) returns text[] language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_variable
declare out text[] := '{}'; f record; seen text[] := '{}'; missing text;
begin
  for f in select * from app.functions_in(code) loop
    if f.name !~ '^[a-z][a-z0-9-]{0,39}$' then out := out || format('A function''s name must be lowercase letters, digits and -: "%s" is not, so it won''t run.', f.name); continue; end if;
    if f.name = any (seen) then out := out || format('Two functions are named %s. Only the first runs.', f.name); continue; end if;
    seen := seen || f.name;
    if cardinality(seen) = 11 then out := out || 'An app can have 10 functions. The rest won''t run.'::text; end if;
    if f.code !~ '\mexport\s+default\M' then out := out || format('The function %s must "export default" a function.', f.name); end if;
    if f.code ~ '\mimport\M\s*[({''"\w*]' then out := out || format('The function %s imports something. Functions can''t: write what it needs into it.', f.name); end if;
    if f.code ~ '\m(fetch|setTimeout|setInterval|Intl|localStorage)\M\s*[(.]' then out := out || format('The function %s uses something functions don''t have (fetch, timers, Intl or storage). Use db.connect, return a wake time, or time.in.', f.name); end if;
    select string_agg(w, ', ') into missing from unnest(f.watches) w where not exists (select 1 from app.gui_tables x where x.gui_id = gui and x.table_name = w);
    if missing is not null then out := out || format('The function %s watches %s, which the app may not use: add to `reads`.', f.name, missing); end if;
    select string_agg(t.table_name, ', ' order by t.table_name) into missing from app.tables t
      where strpos(f.code, t.table_name) > 0 and f.code ~ ('[''"`]' || replace(t.table_name, '.', '\.') || '[''"`]') and t.table_name <> all (f.watches)
        and app.can_see(t.table_name) and not exists (select 1 from app.gui_tables x where x.gui_id = gui and x.table_name = t.table_name);
    if missing is not null then out := out || format('The function %s names %s, which the app may not use: add to `reads`.', f.name, missing); end if;
    begin perform app.next_time(f.every, f.daily); exception when others then out := out || format('The function %s: %s.', f.name, sqlerrm); end;
  end loop;
  return out;
end $$;
alter function app.review(uuid, text) rename to review_page;
create function app.review(gui uuid, code text) returns text[] language sql stable security definer set search_path = '' as $$
  select app.review_page(gui, app.page_of(code)) || app.function_problems(gui, code)
$$;

-- A change to a watched table makes its functions due, a few seconds later so that a burst of changes is one run.
-- A function's own changes don't wake it.
create function app.wake_watchers() returns trigger language plpgsql security definer set search_path = '' as $$
declare me app.runs := app.current_run(); tbl text := tg_table_schema || '.' || tg_table_name;
begin
  update app.functions f set changed_at = now() + interval '5 seconds'
    where f.turned_on and tbl = any (f.watches) and f.changed_at is null
      and exists (select 1 from app.gui_tables x where x.gui_id = f.gui_id and x.table_name = tbl and x.approved)
      and (me.id is null or (f.gui_id, f.name) <> (me.gui_id, me.name));
  return null;
end $$;

-- New code: its functions are read, and each new or changed one runs once soon, so it can say when it next wants to.
create function app.read_functions() returns trigger language plpgsql security definer set search_path = '' as $$
declare f record; w text; seen text[] := '{}'; who uuid := coalesce(app.uid(), new.saved_by); fq text;
begin
  if new.version <> (select max(v.version) from app.gui_versions v where v.gui_id = new.gui_id) then return null; end if;
  for f in select * from app.functions_in(new.code) loop
    continue when f.name !~ '^[a-z][a-z0-9-]{0,39}$' or f.name = any (seen) or cardinality(seen) >= 10;
    begin perform app.next_time(f.every, f.daily); exception when others then f.every := null; f.daily := null; end; -- `fix` says so
    seen := seen || f.name;
    insert into app.functions as x (gui_id, name, code, watches, every, daily, run_as, changed_at)
      values (new.gui_id, f.name, f.code, f.watches, f.every, f.daily, who, now())
      on conflict (gui_id, name) do update set code = excluded.code, watches = excluded.watches, every = excluded.every, daily = excluded.daily,
        run_as = excluded.run_as, changed_at = excluded.changed_at, wake_at = null, retry_at = null, hold_until = null, failures = 0, lost = 0,
        turned_on = x.turned_on or x.stopped is not null, stopped = null
        where (x.code, x.watches, x.every, x.daily) is distinct from (excluded.code, excluded.watches, excluded.every, excluded.daily);
    foreach w in array f.watches loop
      fq := (select format('%I.%I', split_part(t.table_name, '.', 1), split_part(t.table_name, '.', 2)) from app.tables t where t.table_name = w);
      if fq is not null and not exists (select 1 from pg_catalog.pg_trigger g where g.tgrelid = fq::regclass and g.tgname = 'wake') then
        execute format('create trigger wake after insert or update or delete on %s for each statement execute function app.wake_watchers()', fq);
      end if;
    end loop;
  end loop;
  delete from app.functions x where x.gui_id = new.gui_id and x.name <> all (seen);
  return null;
end $$;
create trigger read_functions after insert on app.gui_versions for each row execute function app.read_functions();

-- ---------- running them ----------

create function app.retry_after(failures int) returns interval language sql immutable set search_path = '' as $$
  select (array[1, 5, 15, 30])[least(failures, 4)] * interval '1 minute' * case when failures > 8 then 2 else 1 end
$$;

-- Runs that never answered: Supabase ended them, for what they used or for what a neighbour did.
create function app.give_up_runs() returns void language plpgsql security definer set search_path = '' as $$
declare r record; n int;
begin
  for r in update app.runs x set status = 'lost', ended_at = now(), token_hash = null, error = 'It never finished: it used too much, or something running beside it did'
           where x.status = 'running' and x.started_at < now() - interval '3 minutes' returning x.gui_id, x.name loop
    update app.functions f set failures = f.failures + 1, lost = f.lost + 1, retry_at = now() + app.retry_after(f.failures + 1),
        wake_at = coalesce(f.wake_at, app.next_time(f.every, f.daily))
      where f.gui_id = r.gui_id and f.name = r.name returning f.lost into n;
    if n >= 3 then
      update app.functions f set turned_on = false, stopped = 'It never finished, 3 times in a row. Change it, or turn it on to try again.'
        where f.gui_id = r.gui_id and f.name = r.name;
    end if;
  end loop;
end $$;

-- The next function to run, for supabase/functions/run (service_role), or null.
create function public.claim_run() returns jsonb language plpgsql security definer set search_path = '' as $$
declare f app.functions; g app.guis; why text; token text := encode(extensions.gen_random_bytes(24), 'hex'); id uuid;
begin
  perform app.give_up_runs();
  loop
    select * into f from app.functions x
      where x.turned_on and x.next_run <= now() and coalesce(x.hold_until, '-infinity') <= now()
        and coalesce(x.last_start, '-infinity') < now() - interval '30 seconds'
        and not exists (select 1 from app.runs r where r.gui_id = x.gui_id and r.name = x.name and r.status = 'running')
      order by x.next_run limit 1 for update skip locked;
    if f.name is null then return null; end if;
    select * into g from app.guis x where x.id = f.gui_id;
    if f.run_as is null or not app.approved(f.run_as) or not exists (select 1 from app.group_members m where m.group_id = g.group_id and m.user_id = f.run_as) then
      update app.functions x set turned_on = false, stopped = 'The person it ran as can no longer use this app. Turn it on to run it as you.' where x.gui_id = f.gui_id and x.name = f.name;
      continue;
    end if;
    -- Two functions that keep changing each other's tables would never stop.
    if (select count(*) from app.runs r where r.gui_id = f.gui_id and r.name = f.name and r.started_at > now() - interval '1 hour') >= 60 then
      update app.functions x set hold_until = now() + interval '30 minutes' where x.gui_id = f.gui_id and x.name = f.name;
      continue;
    end if;
    exit;
  end loop;
  why := case when f.changed_at <= now() then 'data' when f.wake_at <= now() then 'time' else 'retry' end;
  update app.functions x set changed_at = null, retry_at = null, wake_at = case when x.wake_at > now() then x.wake_at end, hold_until = null, last_start = now()
    where x.gui_id = f.gui_id and x.name = f.name;
  insert into app.runs (gui_id, name, user_id, reason, token_hash) values (f.gui_id, f.name, f.run_as, why, encode(extensions.digest(token, 'sha256'), 'hex')) returning runs.id into id;
  return jsonb_build_object('run', id, 'token', token, 'gui', f.gui_id, 'name', f.name, 'code', f.code, 'reason', why,
    'me', (select u.username from app.users u where u.id = f.run_as),
    'tables', (select coalesce(jsonb_agg(x.table_name), '[]') from app.gui_tables x where x.gui_id = f.gui_id and x.approved));
end $$;

create function public.finish_run(run uuid, answer jsonb default null, error text default null, log jsonb default null, cpu int default null, calls int default null)
returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare r app.runs; wake timestamptz;
begin
  if error is null then
    begin wake := app.wake_time(answer); exception when others then error := sqlerrm; end;
  end if;
  update app.runs x set status = case when error is null then 'done' else 'failed' end, ended_at = now(), token_hash = null,
      error = left(error, 500), log = log, cpu = cpu, calls = calls
    where x.id = run and x.status = 'running' returning * into r;
  if r.id is null then return; end if;
  if error is null then
    update app.functions f set failures = 0, lost = 0, retry_at = null, wake_at = least(case when wake is not null then greatest(wake, now() + interval '1 minute') end, app.next_time(f.every, f.daily))
      where f.gui_id = r.gui_id and f.name = r.name;
  else -- later each time, then hourly for about two days; after that only for a new reason
    update app.functions f set failures = f.failures + 1, lost = 0, retry_at = case when f.failures < 55 then now() + app.retry_after(f.failures + 1) end,
        wake_at = coalesce(f.wake_at, app.next_time(f.every, f.daily))
      where f.gui_id = r.gui_id and f.name = r.name;
  end if;
end $$;

-- ---------- for people and agents ----------

-- An error or a log can quote data, so those of an app that borrows another group's are for the person it ran as.
create function app.borrows_data(gui uuid) returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from app.gui_tables x join app.tables t on t.table_name = x.table_name join app.guis g on g.id = x.gui_id
                 where x.gui_id = gui and x.approved and t.group_id <> g.group_id)
$$;
create function app.run_info(r app.runs) returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object('at', r.started_at, 'status', r.status, 'reason', r.reason, 'ms', round(extract(epoch from r.ended_at - r.started_at) * 1000),
    'cpu', r.cpu, 'calls', r.calls, 'as', (select u.username from app.users u where u.id = r.user_id),
    'error', case when shown.yes or r.error is null then r.error else 'An error (its text is left out, since the app uses another group''s data)' end,
    'log', case when shown.yes and r.log <> '[]' then r.log end))
  from (select r.user_id = app.uid() or not app.borrows_data(r.gui_id) as yes) shown
$$;
create function app.functions_of(gui uuid) returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('name', f.name, 'on', f.turned_on, 'stopped', f.stopped, 'watches', to_jsonb(f.watches),
      'every', f.every, 'daily', f.daily, 'runs_as', u.username, 'failures', nullif(f.failures, 0),
      'next_run', case when f.turned_on and f.next_run is not null then greatest(f.next_run, f.hold_until) end,
      'last_run', (select app.run_info(r) - 'log' from app.runs r where r.gui_id = f.gui_id and r.name = f.name order by r.started_at desc limit 1))) order by f.name), '[]')
  from app.functions f left join app.users u on u.id = f.run_as where f.gui_id = gui
$$;

create function app.my_function(id uuid, name text) returns app.functions language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_variable
declare f app.functions;
begin
  perform app.require_user();
  select x.* into f from app.functions x join app.guis g on g.id = x.gui_id where x.gui_id = id and x.name = name and app.in_group(g.group_id);
  if f.name is null then raise exception 'That app has no function "%"', name; end if;
  return f;
end $$;

create function public.recent_runs(id uuid default null, name text default null, max_runs int default 20) returns jsonb language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.require_user();
  return coalesce((select jsonb_agg(jsonb_build_object('app', x.gui_id, 'name', x.name) || app.run_info(x) order by x.started_at desc) from (
    select r.* from app.runs r join app.guis g on g.id = r.gui_id
    where app.in_group(g.group_id) and (id is null or r.gui_id = id) and (name is null or r.name = name)
    order by r.started_at desc limit least(greatest(coalesce(max_runs, 20), 1), 200)) x), '[]');
end $$;

-- Turning one on makes it run as the caller, soon.
create function public.set_function(id uuid, name text, turned_on boolean) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare f app.functions := app.my_function(id, name);
begin
  if turned_on is null then raise exception 'turned_on must be true or false'; end if;
  if f.turned_on is distinct from turned_on then
    update app.functions x set turned_on = turned_on, stopped = null, run_as = case when turned_on then app.uid() else x.run_as end, failures = 0, lost = 0, retry_at = null, hold_until = null,
      changed_at = case when turned_on then now() end, wake_at = null where x.gui_id = id and x.name = name;
  end if;
  return app.functions_of(id);
end $$;

create function app.runner() returns text language sql immutable set search_path = '' as $$ select 'https://bigdxbidkpteoxtnvdtp.supabase.co/functions/v1/run' $$;
create function app.start_runs(n int) returns void language plpgsql security definer set search_path = '' as $$
begin
  for i in 1..n loop perform net.http_post(url := app.runner(), body := '{}'::jsonb); end loop;
end $$;

create function public.run_function(id uuid, name text) returns text language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare f app.functions := app.my_function(id, name);
begin
  if not f.turned_on then raise exception '% is off. Turn it on with set_function, which also runs it', name; end if;
  update app.functions x set changed_at = now() where x.gui_id = id and x.name = name;
  perform app.start_runs(1);
  return 'It runs within a minute. See how it went with recent_runs';
end $$;

-- Every minute. Nothing leaves the database unless something is due; each call carries out one run.
create function app.tick() returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  perform app.give_up_runs();
  select count(*) into n from (select 1 from app.functions x where x.turned_on and x.next_run <= now() and coalesce(x.hold_until, '-infinity') <= now() limit 20) due;
  if n > 0 then perform app.start_runs(n); end if;
  if extract(minute from now()) = 0 then
    delete from app.runs r where r.started_at < now() - interval '30 days';
    delete from cron.job_run_details d where d.start_time < now() - interval '2 days';
  end if;
  return n;
end $$;

do $$ begin -- a test database has stand-ins for these two
  if exists (select 1 from pg_catalog.pg_available_extensions where name = 'pg_cron') and to_regnamespace('cron') is null then create extension pg_cron; end if;
  if exists (select 1 from pg_catalog.pg_available_extensions where name = 'pg_net') and to_regnamespace('net') is null then create extension pg_net; end if;
end $$;
select cron.schedule('potluck functions', '* * * * *', 'select app.tick()');

-- describe and check_app tell about functions.
do $$
declare code text := pg_get_functiondef('public.describe_gui(uuid)'::regprocedure); was text := '''updated_by'', ub.username,';
begin
  if strpos(code, was) = 0 then raise exception 'describe_gui has no "%"', was; end if;
  execute replace(code, was, was || ' ''functions'', app.functions_of(g.id),');
  code := pg_get_functiondef('public.check_app(uuid)'::regprocedure); was := 'found := app.review(id, v.code);';
  if strpos(code, was) = 0 then raise exception 'check_app has no "%"', was; end if;
  execute replace(code, was, was || '
  for r in select f->>''name'' as name, coalesce(f->>''stopped'', f->''last_run''->>''error'') as error from jsonb_array_elements(app.functions_of(id)) f
           where f ? ''stopped'' or f->''last_run''->>''status'' in (''failed'', ''lost'') loop
    found := found || format(''The function %s failed the last time it ran: %s'', r.name, r.error);
  end loop;');
end $$;

revoke execute on function app.current_run, app.functions_in, app.page_of, app.is_zone, app.next_time, app.wake_time, app.function_problems, app.review_page, app.review, app.wake_watchers, app.read_functions,
  app.retry_after, app.give_up_runs, app.borrows_data, app.run_info, app.functions_of, app.my_function, app.runner, app.start_runs, app.tick,
  public.claim_run, public.finish_run, public.recent_runs, public.set_function, public.run_function from public, anon, authenticated;
grant execute on function public.claim_run, public.finish_run to service_role;
grant execute on function public.recent_runs, public.set_function, public.run_function to anon, authenticated;
