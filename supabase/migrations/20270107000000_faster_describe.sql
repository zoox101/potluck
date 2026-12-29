-- describe() asked can_see_file about every file of every app, one at a time, and reached the 3 seconds an agent's
-- call may take. The rule is the same (your own files, and those of your groups), but your groups are looked up once.
do $$
declare code text := pg_get_functiondef('public.describe_gui(uuid)'::regprocedure); was text := 'app.can_see_file(x.path)';
begin
  if (length(code) - length(replace(code, was, ''))) / length(was) <> 2 then raise exception 'describe_gui should have "%" twice', was; end if;
  execute replace(code, was, '(f.group_id in (select m.group_id from app.group_members m where m.user_id = (select app.uid())) or split_part(x.path, ''/'', 1) = (select app.me()))');
end $$;
