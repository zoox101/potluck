-- Feedback belongs to its app: whoever sees an app sees the notes on it and can add or tick them off. So every app
-- has a feedback button, and its notes go with it when it moves to another group.
--   describe().guis[].feedback   every open note and the last 20 done, newest first: {id, note, by, at, done, path?, version?}
--   add_feedback(gui_id, note, path?, version?, id?)   id: made on the device, so sending it twice is harmless
--   update_feedback(id, done)
create table app.feedback (
  id bigint primary key default app.new_id(),
  gui_id uuid not null, -- no foreign key: a deleted app's notes wait here for its undo
  note text not null,
  path text,
  version int,
  done boolean not null default false,
  by_user uuid not null references app.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index on app.feedback (gui_id);
alter table app.feedback enable row level security;

create function app.feedback_on(gui uuid) returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id', f.id, 'note', f.note, 'by', u.username, 'at', f.created_at,
      'done', f.done, 'path', f.path, 'version', f.version)) order by f.id desc), '[]')
  from (select x.*, row_number() over (partition by x.done order by x.id desc) as n from app.feedback x where x.gui_id = gui) f
  join app.users u on u.id = f.by_user where not f.done or f.n <= 20
$$;

create function public.add_feedback(gui_id uuid, note text, path text default null, version int default null, id bigint default null)
returns bigint language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare made bigint := coalesce(id, app.new_id());
begin
  perform app.require_user();
  if not exists (select 1 from app.guis g where g.id = gui_id and app.in_group(g.group_id)) then raise exception 'App % not found', gui_id; end if;
  if nullif(btrim(note), '') is null then raise exception 'note is required'; end if;
  insert into app.feedback as f (id, gui_id, note, path, version, by_user) values (made, gui_id, btrim(note), path, version, app.uid())
    on conflict do nothing;
  return made;
end $$;

create function public.update_feedback(id bigint, done boolean) returns bigint language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
begin
  perform app.require_user();
  update app.feedback f set done = coalesce(update_feedback.done, false) from app.guis g
    where f.id = update_feedback.id and g.id = f.gui_id and app.in_group(g.group_id);
  if not found then raise exception 'Note % not found', id; end if;
  return id;
end $$;

revoke execute on function app.feedback_on, public.add_feedback, public.update_feedback from public;
grant execute on function public.add_feedback, public.update_feedback to anon, authenticated;

do $$
declare code text := pg_get_functiondef('public.describe_gui(uuid)'::regprocedure); was text := '''updated_by'', ub.username,';
begin
  if strpos(code, was) = 0 then raise exception 'describe_gui has no "%"', was; end if;
  execute replace(code, was, was || ' ''feedback'', app.feedback_on(g.id),');
end $$;
