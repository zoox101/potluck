-- Bugs in Potluck itself (not in an app: those get feedback), reported by whoever hit them, mostly agents.
-- A report goes to the person who runs Potluck (app.users.operator) and stays visible to whoever made it.
--   report_bug(title, details, gui_id?)          the agent's failed connector calls of the last hour go with it
--   bug_reports(status?, max_reports?)           your own; all of them for the operator and the operator's agents
--   update_bug(id, status, note?)                open, fixed or declined, with what was done about it
--   note_agent_error(what, error)                from the MCP server, when a tool call fails
alter table app.users add column operator boolean not null default false;
update app.users set operator = true where username = 'will';

-- Which of the person's agents is calling; null for the person.
create function app.agent_name() returns text language sql stable security definer set search_path = '' as $$
  select k.name from app.api_keys k where auth.uid() is null
    and k.key_hash = encode(extensions.digest(nullif(current_setting('request.headers', true), '')::json->>'x-potluck-key', 'sha256'), 'hex')
$$;

create table app.agent_errors (
  id bigint generated always as identity primary key,
  user_id uuid not null references app.users(id) on delete cascade,
  agent text not null, at timestamptz not null default now(), what text not null, error text not null
);
create index on app.agent_errors (user_id, id desc);
create table app.bugs (
  id bigint generated always as identity primary key,
  by_user uuid not null references app.users(id) on delete cascade,
  agent text, -- null: the person
  title text not null, details text not null,
  gui_id uuid, -- no foreign key: the app may be deleted since
  errors jsonb not null default '[]', -- [{at, what, error}], oldest first
  times int not null default 1,
  status text not null default 'open' check (status in ('open', 'fixed', 'declined')),
  note text,
  created_at timestamptz not null default now(), last_at timestamptz not null default now(), closed_at timestamptz
);
create unique index on app.bugs (by_user, lower(title)) where status = 'open';
alter table app.agent_errors enable row level security;
alter table app.bugs enable row level security;
revoke all on app.agent_errors, app.bugs from public, anon, authenticated;

create function public.note_agent_error(what text, error text) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.require_user();
  if app.agent_name() is null then raise exception 'Only for agents'; end if;
  insert into app.agent_errors (user_id, agent, what, error) values (app.uid(), app.agent_name(), left(what, 120), left(error, 500));
  delete from app.agent_errors e where e.user_id = app.uid()
    and e.id <= (select x.id from app.agent_errors x where x.user_id = app.uid() order by x.id desc offset 200 limit 1);
end $$;

create function app.is_operator() returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select u.operator from app.users u where u.id = app.uid()), false)
$$;

create function public.report_bug(title text, details text, gui_id uuid default null) returns jsonb language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare who text := app.agent_name(); seen jsonb; b app.bugs;
begin
  perform app.require_user();
  title := left(btrim(title), 200); details := left(btrim(details), 8000);
  if coalesce(title, '') = '' or coalesce(details, '') = '' then raise exception 'title and details are required'; end if;
  if gui_id is not null and not exists (select 1 from app.guis g where g.id = gui_id and app.in_group(g.group_id)) then raise exception 'App % not found', gui_id; end if;
  select coalesce(jsonb_agg(jsonb_build_object('at', e.at, 'what', e.what, 'error', e.error) order by e.id), '[]') into seen
    from (select * from app.agent_errors x where x.user_id = app.uid() and x.agent = who and x.at > now() - interval '1 hour' order by x.id desc limit 10) e;
  -- The same one again: counted, with the newest details.
  update app.bugs x set times = x.times + 1, last_at = now(), details = report_bug.details, agent = who, gui_id = coalesce(report_bug.gui_id, x.gui_id),
      errors = case when seen = '[]' then x.errors else seen end
    where x.by_user = app.uid() and x.status = 'open' and lower(x.title) = lower(report_bug.title) returning x.* into b;
  if b.id is null then
    if (select count(*) from app.bugs x where x.by_user = app.uid() and x.created_at > now() - interval '1 day') >= 30 then
      raise exception 'That''s 30 reports in a day. See bug_reports for the open ones, and report the same bug under the same title';
    end if;
    insert into app.bugs as x (by_user, agent, title, details, gui_id, errors) values (app.uid(), who, title, details, gui_id, seen) returning x.* into b;
  end if;
  return jsonb_build_object('id', b.id, 'status', b.status, 'times', b.times);
end $$;

create function public.bug_reports(status text default 'open', max_reports int default 50) returns jsonb language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.require_user();
  return coalesce((select jsonb_agg(jsonb_strip_nulls(to_jsonb(z))) from (
    select b.id, b.title, b.details, u.username as by, b.agent, b.gui_id as gui, g.name as app, nullif(b.errors, '[]') as errors, b.times,
      b.status, b.note, b.created_at as at, b.last_at, b.closed_at
    from app.bugs b join app.users u on u.id = b.by_user left join app.guis g on g.id = b.gui_id and app.in_group(g.group_id)
    where (b.by_user = app.uid() or app.is_operator()) and (status is null or status = 'all' or b.status = status)
    order by b.last_at desc, b.id desc limit least(greatest(coalesce(max_reports, 50), 1), 200)) z), '[]');
end $$;

create function public.update_bug(id bigint, status text, note text default null) returns bigint language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.require_user();
  if status is null or status not in ('open', 'fixed', 'declined') then raise exception 'status is open, fixed or declined'; end if;
  begin
    update app.bugs b set status = update_bug.status, note = coalesce(left(nullif(btrim(update_bug.note), ''), 2000), b.note),
        closed_at = case when update_bug.status = 'open' then null else now() end
      where b.id = update_bug.id and (b.by_user = app.uid() or app.is_operator());
  exception when unique_violation then raise exception 'It was reported again since: there is an open report with this title';
  end;
  if not found then raise exception 'Bug report % not found', id; end if;
  return id;
end $$;

revoke execute on function app.agent_name, app.is_operator, public.note_agent_error, public.report_bug, public.bug_reports, public.update_bug from public;
grant execute on function public.note_agent_error, public.report_bug, public.bug_reports, public.update_bug to anon, authenticated;
