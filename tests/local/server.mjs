// A local stand-in for the Supabase project, for tests that must not touch the live site:
//  * builds a fresh Postgres database from tests/local/supabase-stub.sql and supabase/migrations
//    (needs a local Postgres server; PGHOST/PGPORT/PGUSER as for psql, default 127.0.0.1:54329 postgres),
//  * answers /rest/v1/rpc/<fn> the way PostgREST does (role and request.jwt.claims per call, so the
//    functions' own checks and row rules apply), a few /auth/v1 calls, and nothing else,
//  * optionally serves web/ with config.js pointing at itself.
// Sessions are unsigned fake JWTs: makeToken(user) returns one, and the server trusts it.
import http from 'node:http';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import pg from 'pg';
import { pglitePool } from './pglite-pool.mjs';

const root = new URL('../..', import.meta.url).pathname;
const conn = (database) => ({
  host: process.env.PGHOST || '127.0.0.1', port: +(process.env.PGPORT || 54329),
  user: process.env.PGUSER || 'postgres', database,
});

async function serverPool(name) {
  const admin = new pg.Client(conn('postgres'));
  await admin.connect();
  await admin.query(`drop database if exists ${name} with (force)`);
  await admin.query(`create database ${name}`);
  await admin.end();
  return new pg.Pool(conn(name));
}

// Build database `name` with every migration applied; `before(db)` runs before migrations named >= `until`.
export async function buildDatabase(name, { until = null, before = null } = {}) {
  const pool = process.env.POTLUCK_PGLITE ? await pglitePool() : await serverPool(name);
  await pool.query(readFileSync(join(root, 'tests/local/supabase-stub.sql'), 'utf8'));
  const files = readdirSync(join(root, 'supabase/migrations')).filter((f) => f.endsWith('.sql')).sort();
  let ranBefore = false;
  for (const f of files) {
    if (until && !ranBefore && f >= until) { ranBefore = true; await before?.(api(pool)); }
    await pool.query(readFileSync(join(root, 'supabase/migrations', f), 'utf8'));
  }
  if (!ranBefore) await before?.(api(pool));
  return api(pool);
}

// Calls as a user ({id, email}) or an agent key, through the same path the HTTP server uses.
function api(pool) {
  const argTypes = new Map();
  async function typesOf(fn) {
    if (!argTypes.has(fn)) {
      const { rows } = await pool.query(
        `select p.proargnames as names, array(select format_type(t, null) from unnest(p.proargtypes) t) as types
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = $1`, [fn]);
      if (!rows.length) throw Object.assign(new Error(`Could not find the function public.${fn}`), { status: 404 });
      argTypes.set(fn, Object.fromEntries((rows[0].names || []).map((n, i) => [n, rows[0].types[i]])));
    }
    return argTypes.get(fn);
  }
  async function call(fn, args = {}, { user = null, key = null, run = null, service = false } = {}) {
    if (!/^[a-z_][a-z0-9_]*$/.test(fn)) throw new Error('bad function name');
    const types = await typesOf(fn);
    const names = Object.keys(args);
    for (const n of names) if (!(n in types)) throw Object.assign(new Error(`Could not find the function public.${fn}(${names.join(', ')})`), { status: 404 });
    const values = names.map((n) => {
      const v = args[n];
      if (v === null || v === undefined) return null;
      if (types[n].endsWith('[]')) return v; // node-postgres sends JS arrays as Postgres arrays
      return typeof v === 'object' ? JSON.stringify(v) : v;
    });
    const sql = `select to_jsonb(public.${fn}(${names.map((n, i) => `${n} => $${i + 1}::${types[n]}`).join(', ')})) as r`;
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('role', $1, true), set_config('request.jwt.claims', $2, true), set_config('request.headers', $3, true)`,
        [service ? 'service_role' : user ? 'authenticated' : 'anon', JSON.stringify(user ? { sub: user.id, email: user.email, role: 'authenticated' } : { role: 'anon' }),
         JSON.stringify({ ...(key && { 'x-potluck-key': key }), ...(run && { 'x-potluck-run': run }) })]);
      const { rows } = await client.query(sql, values);
      await client.query('commit');
      return rows[0].r;
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    } finally { client.release(); }
  }
  // Admin setup straight in SQL: an approved member with a schema.
  async function addMember(username) {
    const email = `${username}@example.com`;
    const { rows: [{ id }] } = await pool.query(`insert into auth.users (email) values ($1) returning id`, [email]);
    await pool.query(`select public.allow_email($1, $2)`, [email, username]);
    const user = { id, email, username };
    await call('claim_username', {}, { user });
    return user;
  }
  // A group with everyone in it, for tests about people sharing things. Returns its id.
  async function shareAll(owner, others, name = 'Everyone') {
    const id = await call('create_group', { name }, { user: owner });
    for (const u of others) await call('add_to_group', { group_id: id, username: u.username }, { user: owner });
    return id;
  }
  return { pool, call, addMember, shareAll, end: () => pool.end() };
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
export const makeToken = (user, expiresIn = 3600) =>
  `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: user.id, email: user.email, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + expiresIn })}.fake`;
// What supabase-js keeps in localStorage for a signed-in user.
export const makeSession = (user, expiresIn = 3600) => ({
  access_token: makeToken(user, expiresIn), token_type: 'bearer', expires_in: expiresIn,
  expires_at: Math.floor(Date.now() / 1000) + expiresIn, refresh_token: `refresh-${user.id}`,
  user: { id: user.id, aud: 'authenticated', role: 'authenticated', email: user.email, app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() },
});
const userFromToken = (auth) => {
  const token = (auth || '').replace(/^Bearer /i, '');
  try { const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')); return p.sub ? { id: p.sub, email: p.email } : null; } catch { return null; }
};

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.txt': 'text/plain', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml' };

// Start the API on apiPort and (optionally) the shell on webPort. Returns {close, apiUrl, webUrl, stats}.
// version: serve the shell as a deploy would (?v=dev and VERSION = 'dev' replaced), so the service worker
// runs as it does on the live site; change it later with setVersion().
export async function startServers(db, { apiPort = 54321, webPort = null, version = 'dev', functions = {}, realtime = false } = {}) {
  const stats = { rpc: [] };
  const stored = new Map(); // file storage: path -> Buffer; reads are counted in stats.files
  stats.files = [];
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS', 'Access-Control-Expose-Headers': '*' };
  const json = (res, status, body) => { res.writeHead(status, { ...cors, 'Content-Type': 'application/json' }); res.end(body === undefined ? '' : JSON.stringify(body)); };
  const apiServer = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks), body = raw.toString();
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(/^\/rest\/v1\/rpc\/([a-z_0-9]+)$/);
    if (m && req.method === 'POST') {
      stats.rpc.push(m[1]);
      try {
        const data = await db.call(m[1], body ? JSON.parse(body) : {}, { user: userFromToken(req.headers.authorization), key: req.headers['x-potluck-key'], run: req.headers['x-potluck-run'], service: req.headers.apikey === 'test-service-key' });
        return json(res, 200, data);
      } catch (err) {
        return json(res, err.status || 400, { message: err.message, code: err.code || '' });
      }
    }
    const f = functions[url.pathname.match(/^\/functions\/v1\/([a-z]+)$/)?.[1]]; // functions run with Deno by a test
    if (f) {
      const r = await fetch(f, { method: req.method, headers: Object.fromEntries(['apikey', 'authorization', 'content-type', 'x-potluck-key', 'x-potluck-run'].filter((h) => req.headers[h]).map((h) => [h, req.headers[h]])), body: raw });
      res.writeHead(r.status, { ...cors, 'Content-Type': 'application/json' });
      return res.end(await r.text());
    }
    if (url.pathname === '/realtime/v1/api/broadcast') {
      for (const m of JSON.parse(body).messages) for (const [ws, topics] of sockets) if (topics.has(`realtime:${m.topic}`)) ws.send(JSON.stringify({ topic: `realtime:${m.topic}`, event: 'broadcast', payload: { event: m.event, payload: m.payload, type: 'broadcast' }, ref: null }));
      return json(res, 202);
    }
    if (url.pathname === '/storage/v1/object/sign/files' && req.method === 'POST') {
      const { paths } = JSON.parse(body);
      const allowed = await db.call('allowed_files', { paths }, { user: userFromToken(req.headers.authorization) }); // the storage rule
      return json(res, 200, paths.map((path) => (stored.has(path) && path in allowed
        ? { path, error: null, signedURL: `/object/sign/files/${path}?token=t` } : { path, error: 'Either the object does not exist or you do not have access to it', signedURL: null })));
    }
    // Members add, copy and move files within their own folder, as the storage policies allow; nobody deletes.
    if (/^\/storage\/v1\/object\/(copy|move)$/.test(url.pathname) && req.method === 'POST') {
      const { sourceKey: from, destinationKey: to } = JSON.parse(body);
      const user = userFromToken(req.headers.authorization), own = (p) => p.startsWith(`${user?.username ?? user?.email?.split('@')[0]}/`);
      if (!own(from) || !own(to)) return json(res, 400, { statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy' });
      if (!stored.has(from)) return json(res, 400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
      if (stored.has(to)) return json(res, 400, { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' });
      stored.set(to, stored.get(from));
      if (url.pathname.endsWith('move')) stored.delete(from);
      return json(res, 200, { Key: `files/${to}` });
    }
    if (url.pathname.startsWith('/storage/v1/object/files/') && req.method !== 'GET') {
      if (req.method === 'DELETE') return json(res, 400, { statusCode: '403', error: 'Unauthorized', message: 'not allowed' });
      const form = await new Response(raw, { headers: { 'Content-Type': req.headers['content-type'] } }).formData();
      const path = decodeURIComponent(url.pathname.slice('/storage/v1/object/files/'.length));
      stored.set(path, Buffer.from(await [...form.values()].find((v) => typeof v !== 'string').arrayBuffer()));
      return json(res, 200, { Id: '1', Key: `files/${path}` });
    }
    if (url.pathname.startsWith('/storage/v1/object/sign/files/')) {
      const path = decodeURIComponent(url.pathname.slice('/storage/v1/object/sign/files/'.length));
      stats.files.push(path);
      res.writeHead(stored.has(path) ? 200 : 404, { ...cors, 'Content-Type': 'application/octet-stream' });
      return res.end(stored.get(path));
    }
    if (url.pathname === '/auth/v1/logout') return json(res, 204);
    if (url.pathname === '/auth/v1/token') {
      const { refresh_token } = body ? JSON.parse(body) : {};
      const id = String(refresh_token || '').replace(/^refresh-/, '');
      const { rows } = await db.pool.query('select id, email from auth.users where id::text = $1', [id]);
      if (!rows.length) return json(res, 400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' });
      return json(res, 200, makeSession(rows[0]));
    }
    if (url.pathname === '/auth/v1/user') {
      const user = userFromToken(req.headers.authorization);
      return user ? json(res, 200, makeSession(user).user) : json(res, 401, { message: 'no session' });
    }
    json(res, 404, { message: `Not in the mock: ${req.method} ${url.pathname}` });
  });
  const sockets = new Map(); // ws -> topics joined
  if (realtime) {
    const { WebSocketServer } = await import('ws');
    new WebSocketServer({ server: apiServer }).on('connection', (ws) => {
      sockets.set(ws, new Set());
      ws.on('close', () => sockets.delete(ws));
      ws.on('message', (text) => {
        const m = JSON.parse(text);
        if (m.event === 'phx_join') sockets.get(ws).add(m.topic);
        ws.send(JSON.stringify({ topic: m.topic, event: 'phx_reply', ref: m.ref, payload: { status: 'ok', response: {} } }));
      });
    });
  }
  await new Promise((ok) => apiServer.listen(apiPort, '127.0.0.1', ok));
  const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;

  let webServer = null;
  if (webPort !== null) {
    webServer = http.createServer((req, res) => {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/\/$/, '/index.html');
      if (path === '/config.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-cache' });
        return res.end(`export const SUPABASE_URL = '${apiUrl}';\nexport const SUPABASE_KEY = 'test-anon-key';\n`);
      }
      const file = join(root, 'web', path);
      if (!file.startsWith(join(root, 'web')) || !existsSync(file)) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      let body = readFileSync(file);
      if (/\.(html|js)$/.test(file)) body = body.toString().replaceAll('?v=dev', `?v=${version}`).replaceAll("VERSION = 'dev'", `VERSION = '${version}'`);
      res.end(body);
    });
    await new Promise((ok) => webServer.listen(webPort, '127.0.0.1', ok));
  }
  return {
    apiUrl, stats, stored, setVersion: (v) => { version = v; },
    webUrl: webServer && `http://127.0.0.1:${webServer.address().port}`,
    close: async () => { apiServer.closeAllConnections?.(); webServer?.closeAllConnections?.(); await Promise.all([new Promise((ok) => apiServer.close(ok)), webServer && new Promise((ok) => webServer.close(ok))]); },
  };
}

// `node tests/local/server.mjs` builds a demo database and serves the shell at http://127.0.0.1:8080.
if (import.meta.url === `file://${process.argv[1]}`) {
  const db = await buildDatabase('potluck_dev');
  const alex = await db.addMember('alex');
  await db.call('create_table', { name: 'notes', columns: [{ name: 'text', type: 'text' }] }, { user: alex });
  await db.call('insert_row', { table_name: 'alex.notes', data: { text: 'hello' } }, { user: alex });
  const s = await startServers(db, { apiPort: 54321, webPort: 8080 });
  console.log(`API ${s.apiUrl}, shell ${s.webUrl}. Session for alex (paste into localStorage key sb-127-auth-token):`);
  console.log(JSON.stringify(makeSession(alex, 7 * 24 * 3600)));
}
