-- Just enough of Supabase for the migrations to apply to a plain local Postgres (tests only).
-- The mock API (server.mjs) sets role and request.jwt.claims per call, the way PostgREST does.
do $$ begin  -- roles belong to the whole server, so another test database may have made them already
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin; create role authenticated nologin;
    create role service_role nologin bypassrls; create role supabase_auth_admin nologin;
  end if;
end $$;
create schema extensions;
create extension pgcrypto schema extensions;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text unique, encrypted_password text, email_confirmed_at timestamptz, last_sign_in_at timestamptz, raw_user_meta_data jsonb, created_at timestamptz default now());
create table auth.sessions (id uuid primary key default gen_random_uuid(), user_id uuid references auth.users on delete cascade, updated_at timestamptz default now(), refreshed_at timestamp);
create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt()->>'sub', '')::uuid $$;
grant usage on schema auth, extensions to anon, authenticated, service_role;
create schema storage;
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, metadata jsonb);
create function storage.foldername(name text) returns text[] language sql immutable as $$ select string_to_array(name, '/') $$;
create publication supabase_realtime;
grant anon, authenticated, service_role to postgres;
-- pg_cron and pg_net: jobs and calls are only noted, and a test carries them out.
create schema cron;
create table cron.job (jobname text primary key, schedule text, command text);
create table cron.job_run_details (start_time timestamptz);
create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as $$ insert into cron.job values (job_name, schedule, command); select 1::bigint $$;
create schema net;
create table net.calls (id bigint generated always as identity, url text, body jsonb);
create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 5000) returns bigint language sql as $$
  insert into net.calls (url, body) values (url, body) returning id $$;
