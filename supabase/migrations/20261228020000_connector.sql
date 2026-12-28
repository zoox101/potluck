-- For agents that can't hold a key or run commands:
--  * The connector (supabase/functions/mcp) lets a chat agent sign in through the site. The person allows it there,
--    which makes a short-lived code; the agent trades it for an agent key of its own, listed and revoked in
--    Settings like any other. So a connected agent has an agent's rights, never the person's.
--  * Reading and changing part of an app's code, so that an edit doesn't mean sending the whole app.

create table app.connect_codes (
  code_hash text primary key,
  user_id uuid not null references app.users on delete cascade,
  name text not null,
  client_id text not null,
  redirect_uri text not null,
  challenge text not null,       -- PKCE, S256
  expires_at timestamptz not null default now() + interval '5 minutes'
);
revoke all on app.connect_codes from public, anon, authenticated;

create function public.whoami() returns text language sql stable security definer set search_path = '' as $$
  select case when app.is_member() then app.me() end
$$;

create function public.connect_agent(name text, client_id text, redirect_uri text, challenge text) returns text
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare code text := 'pc_' || encode(extensions.gen_random_bytes(32), 'hex');
begin
  perform app.require_person('connect an agent');
  if redirect_uri !~ '^https://' and redirect_uri !~ '^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$)' then
    raise exception 'That address can''t be connected';
  end if;
  if challenge !~ '^[A-Za-z0-9_-]{43}$' then raise exception 'The agent didn''t send a valid challenge'; end if;
  delete from app.connect_codes c where c.expires_at < now();
  insert into app.connect_codes (code_hash, user_id, name, client_id, redirect_uri, challenge)
    values (encode(extensions.digest(code, 'sha256'), 'hex'), app.uid(), left(coalesce(nullif(btrim(name), ''), 'Connected agent'), 80), client_id, redirect_uri, challenge);
  return code;
end $$;

-- The agent's side: the code, once, with proof that it started this. Returns its key, or null.
create function public.redeem_connect_code(code text, verifier text, client_id text, redirect_uri text) returns text
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare c app.connect_codes; key text := 'pk_' || encode(extensions.gen_random_bytes(24), 'hex');
begin
  delete from app.connect_codes x where x.code_hash = encode(extensions.digest(code, 'sha256'), 'hex') returning * into c;
  if c.user_id is null or c.expires_at < now() or c.client_id is distinct from client_id or c.redirect_uri is distinct from redirect_uri
     or c.challenge is distinct from rtrim(translate(encode(extensions.digest(verifier, 'sha256'), 'base64'), '+/', '-_'), '=') then
    return null;
  end if;
  insert into app.api_keys (user_id, name, key_hash) values (c.user_id, c.name, encode(extensions.digest(key, 'sha256'), 'hex'));
  return key;
end $$;

-- ---------- part of an app's code ----------

-- Lines of an app's latest code: those containing `find` (with `around` lines on each side), or from_line to to_line.
create function public.get_gui_lines(id uuid, find text default null, from_line int default 1, to_line int default null, around int default 3)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_variable
declare v record; lines text[]; n int; hits int[]; upto int := coalesce(to_line, from_line + 199);
begin
  perform app.require_user();
  select x.version, x.code into v from app.gui_versions x join app.guis g on g.id = x.gui_id
    where x.gui_id = id and app.in_group(g.group_id) order by x.version desc limit 1;
  if v.code is null then raise exception 'GUI % not found', id; end if;
  lines := string_to_array(v.code, E'\n'); n := cardinality(lines);
  if nullif(find, '') is not null then
    select array_agg(i) into hits from (select i from generate_subscripts(lines, 1) i where strpos(lower(lines[i]), lower(find)) > 0 limit 50) h;
  end if;
  return jsonb_build_object('id', id, 'version', v.version, 'lines', n, 'found', case when nullif(find, '') is not null then coalesce(cardinality(hits), 0) end,
    'code', (select coalesce(string_agg(i || E'\t' || left(lines[i], 4000), E'\n' order by i), '') from generate_series(1, n) i
             where case when nullif(find, '') is null then i between from_line and upto
                        else exists (select 1 from unnest(hits) h where i between h - around and h + around) end));
end $$;

-- Replace exact pieces of an app's code: [{old, new}], each `old` found exactly once. Saves one new version.
create function public.edit_gui_code(id uuid, edits jsonb, base_version int, reads text[] default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare v record; body text; e jsonb; i int := 0; n int;
begin
  perform app.require_user();
  perform 1 from app.guis g where g.id = id and app.in_group(g.group_id) for update;
  if not found then raise exception 'GUI % not found', id; end if;
  select x.version, x.code into v from app.gui_versions x where x.gui_id = id order by x.version desc limit 1;
  if v.version is distinct from base_version then
    raise exception 'The app is at version %, not %. Read the lines you are changing again.', v.version, base_version;
  end if;
  if jsonb_typeof(edits) is distinct from 'array' or jsonb_array_length(edits) = 0 then raise exception 'edits must be a list of {old, new}'; end if;
  body := v.code;
  for e in select * from jsonb_array_elements(edits) loop
    i := i + 1;
    if coalesce(e->>'old', '') = '' or e->>'new' is null then raise exception 'Edit % needs both old and new (new may be empty)', i; end if;
    n := (length(body) - length(replace(body, e->>'old', ''))) / length(e->>'old');
    if n <> 1 then
      raise exception 'Nothing was changed: the old text of edit % is in the code % times, not once. %', i, n,
        case when n = 0 then 'Copy it exactly, without line numbers.' else 'Include more of the text around it.' end;
    end if;
    body := replace(body, e->>'old', e->>'new');
  end loop;
  if body = v.code then raise exception 'These edits change nothing'; end if;
  return public.update_gui_code(id, body, reads);
end $$;

revoke execute on function public.whoami, public.connect_agent, public.redeem_connect_code, public.get_gui_lines, public.edit_gui_code from public;
grant execute on function public.whoami, public.connect_agent, public.redeem_connect_code, public.get_gui_lines, public.edit_gui_code to anon, authenticated;
