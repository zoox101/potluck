-- What happened on a person's own devices, to find out why something did: apps opened, controls tapped (and whether
-- a finger or the app's own code pressed them), connectors called, errors. Never what anyone types.
-- Only that person, and agents acting as them, can read it. Kept for 90 days, at most the last 20,000 per person.
--   record_events(events)   from the site, in batches; sending one twice is harmless
--   recent_events(gui_id?, event?, since?, until?, max_events?)   newest first
create table app.events (
  id uuid primary key,
  user_id uuid not null references app.users(id) on delete cascade,
  at timestamptz not null,
  device text, device_id text, session text,
  gui_id uuid, -- no foreign key: what happened in a deleted app still did
  version int,
  event text not null, what text, detail jsonb, ms int
);
create index on app.events (user_id, at desc);
alter table app.events enable row level security;
revoke all on app.events from public, anon, authenticated;

create function public.record_events(events jsonb) returns int language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare n int;
begin
  perform app.require_person('record what happens on a device');
  if jsonb_typeof(events) is distinct from 'array' or jsonb_array_length(events) > 200 then raise exception 'events must be a list of at most 200'; end if;
  insert into app.events (id, user_id, at, device, device_id, session, gui_id, version, event, what, detail, ms)
    select (e->>'id')::uuid, app.uid(), greatest(least((e->>'at')::timestamptz, now()), now() - interval '90 days'),
      left(e->>'device', 40), left(e->>'device_id', 12), left(e->>'session', 12),
      (select g.id from app.guis g where g.id = (e->>'gui')::uuid and app.in_group(g.group_id)), (e->>'version')::int,
      left(e->>'event', 20), left(e->>'what', 120),
      case when length((e->'detail')::text) <= 1000 then e->'detail' end, (e->>'ms')::int
    from jsonb_array_elements(events) e where e->>'event' is not null
    on conflict do nothing;
  get diagnostics n = row_count;
  if random() < 0.02 then
    delete from app.events x where x.user_id = app.uid() and (x.at < now() - interval '90 days'
      or x.at < (select y.at from app.events y where y.user_id = app.uid() order by y.at desc offset 20000 limit 1));
  end if;
  return n;
end $$;

create function public.recent_events(gui_id uuid default null, event text default null, since timestamptz default null,
                                     until timestamptz default null, max_events int default 100)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.require_user();
  return coalesce((select jsonb_agg(jsonb_strip_nulls(to_jsonb(z))) from (
    select x.at, x.event, x.what, x.gui_id as gui, g.name as app, x.version, x.detail, x.ms, x.device, x.device_id, x.session
    from app.events x left join app.guis g on g.id = x.gui_id and app.in_group(g.group_id)
    where x.user_id = app.uid() and (gui_id is null or x.gui_id = gui_id) and (event is null or x.event = event)
      and (since is null or x.at >= since) and (until is null or x.at <= until)
    order by x.at desc limit least(greatest(coalesce(max_events, 100), 1), 1000)) z), '[]');
end $$;
revoke execute on function public.record_events, public.recent_events from public;
grant execute on function public.record_events, public.recent_events to anon, authenticated;
