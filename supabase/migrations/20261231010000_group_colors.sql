-- Each group has a color, drawn around the icons of its apps so people can tell where an app belongs.
--   describe().groups[].color
--   color_group(group_id, color)   the person who made the group; for "Just me", its owner
alter table app.groups add column color text check (color ~ '^#[0-9a-f]{6}$');

-- "Just me" is gray; other groups get the first color their maker's groups don't use yet.
create function app.pick_color() returns trigger language plpgsql security definer set search_path = '' as $$
declare colors text[] := array['#2f6fd6', '#d9622b', '#2e9d6a', '#8a4fd6', '#d63f7a', '#2c9ab0', '#d6a531'];
begin
  if new.color is null then
    new.color := case when new.personal then '#8e8e93' else coalesce(
      (select c from unnest(colors) with ordinality x(c, n) where not exists (
        select 1 from app.groups g join app.group_members m on m.group_id = g.id where m.user_id = new.owner and g.color = c) order by n limit 1), colors[1]) end;
  end if;
  return new;
end $$;
revoke execute on function app.pick_color from public;
create trigger pick_color before insert or update on app.groups for each row execute function app.pick_color();
do $$ declare gid uuid; begin
  for gid in select id from app.groups order by personal desc, created_at loop update app.groups set color = null where id = gid; end loop;
end $$;
alter table app.groups alter column color set not null;

create function public.color_group(group_id uuid, color text) returns void language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare g app.groups;
begin
  perform app.require_user();
  select x.* into g from app.groups x where x.id = group_id and x.owner = app.uid();
  if g.id is null then raise exception 'Only the person who made a group can change its color'; end if;
  if color is null or lower(color) !~ '^#[0-9a-f]{6}$' then raise exception 'color must look like #2f6fd6'; end if;
  if lower(color) = g.color then return; end if;
  update app.groups x set color = lower(color) where x.id = g.id;
  perform app.log_change('color_group', format('Changed the color of %s', g.name), null, jsonb_build_object('group', g.id, 'color', g.color));
end $$;
revoke execute on function public.color_group from public;
grant execute on function public.color_group to anon, authenticated;

create or replace function pg_temp.patch(fn regprocedure, was text, becomes text) returns void language plpgsql as $$
declare code text := pg_get_functiondef(fn);
begin
  if strpos(code, was) = 0 then raise exception '% has no "%"', fn, was; end if;
  execute replace(code, was, becomes);
end $$;
select pg_temp.patch('public.describe_all()', '''id'', g.id, ''name'', g.name, ''personal'', g.personal,', '''id'', g.id, ''name'', g.name, ''color'', g.color, ''personal'', g.personal,');
select pg_temp.patch('public.undo_change(bigint)', 'when ''rename_group'' then', 'when ''color_group'' then
    perform public.color_group((d->>''group'')::uuid, d->>''color'');
  when ''rename_group'' then');
drop function pg_temp.patch;
