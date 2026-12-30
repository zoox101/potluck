-- A run that uses too much takes down whatever shares its worker, so when two are lost together nobody can say which one
-- did it. The next time, each runs alone: nothing starts beside it for 30 seconds (Supabase ends a runaway within a few),
-- and it waits until what is running could have ended. Then only the one at fault is lost again, and turned off.
create or replace function public.claim_run() returns jsonb language plpgsql security definer set search_path = '' as $$
declare alone boolean; f app.functions; g app.guis; why text; token text := encode(extensions.gen_random_bytes(24), 'hex'); id uuid;
begin
  perform pg_advisory_xact_lock(7243101); -- one at a time, so that what is alone stays alone
  perform app.give_up_runs();
  if exists (select 1 from app.runs r join app.functions x using (gui_id, name) where r.status = 'running' and x.lost > 0 and r.started_at > now() - interval '30 seconds') then return null; end if;
  alone := not exists (select 1 from app.runs r where r.status = 'running' and r.started_at > now() - interval '100 seconds');
  loop
    select * into f from app.functions x
      where x.turned_on and x.next_run <= now() and coalesce(x.hold_until, '-infinity') <= now()
        and coalesce(x.last_start, '-infinity') < now() - interval '30 seconds'
        and (x.lost = 0 or alone)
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
