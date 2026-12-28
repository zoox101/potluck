-- How much of the Supabase plan Potluck uses, as far as the database knows: totals only, for the Usage app
-- (db.call('usage_totals')). Supabase's own usage service isn't open to this account yet.
create function public.usage_totals() returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform app.require_user();
  return jsonb_build_object(
    'database', pg_database_size(current_database()),
    'files', (select coalesce(sum((o.metadata->>'size')::bigint), 0) from storage.objects o),
    'people', (select count(*) from auth.users u where u.last_sign_in_at > now() - interval '30 days'
      or exists (select 1 from auth.sessions s where s.user_id = u.id and coalesce(s.refreshed_at, s.updated_at) > now() - interval '30 days')));
end $$;
revoke execute on function public.usage_totals from public;
grant execute on function public.usage_totals to anon, authenticated;
