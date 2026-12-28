-- Agents write JSX out of habit, and an app with it opens blank. Say so when it is saved.
create or replace function app.review(gui uuid, code text) returns text[] language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_variable
declare out text[] := '{}'; missing text;
begin
  select string_agg(t.table_name, ', ' order by t.table_name) into missing from app.tables t
    where strpos(code, t.table_name) > 0 and code ~ ('[''"`]' || replace(t.table_name, '.', '\.') || '[''"`]')
      and app.can_see(t.table_name) and not exists (select 1 from app.gui_tables x where x.gui_id = gui and x.table_name = t.table_name);
  if missing is not null then out := out || format('The code names %s, which the app may not use: add to `reads`.', missing); end if;
  if code ~ '\mdb\.query\(' and code !~ '\mdb\.(live|rows)\(' then
    out := out || 'It reads only with db.query, which needs a connection. Show what opens first with db.live.'::text;
  end if;
  if code ~ '\mimport\M[^;\n]{0,200}[''"]https?://' then
    out := out || 'It imports a module from a web address, which fails offline. Load the library with <script src="https://..."> instead.'::text;
  end if;
  if code ~ '\m(localStorage|sessionStorage|indexedDB)\M' and code !~ '\mtry\M' then
    out := out || 'It uses browser storage, which apps can''t reach (it throws an error). Keep data in a table.'::text;
  end if;
  if code ~ '[;{\s](min-)?width:\s*([4-9][0-9]{2}|[0-9]{4,})px' and code !~ '@media' then
    out := out || 'It sets a fixed width wider than a phone. Use max-width, or width: 100%.'::text;
  end if;
  if code ~ '(\mreturn\s*\(?|=>\s*\(?)\s*<[A-Za-z>]' then
    out := out || 'It has JSX, which a browser can''t run. Write html`<${Button} onClick=${save}>Save<//>`, with the library in the guide''s "The ui library".'::text;
  end if;
  return out;
end $$;
