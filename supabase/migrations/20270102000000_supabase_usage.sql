-- Connectors may reach Supabase's Management API, for the Usage app. Every other Supabase address stays refused:
-- that is where Potluck itself lives. This one is public and does nothing without a key of the owner's own.
do $$
declare code text := pg_get_functiondef('app.check_address(text)'::regprocedure); was text := 'if a ~ ''\.(supabase';
begin
  if strpos(code, was) = 0 then raise exception 'check_address has no "%"', was; end if;
  execute replace(code, was, 'if a <> ''https://api.supabase.com'' and a ~ ''\.(supabase');
end $$;
