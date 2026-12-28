// Potluck at home: carries out calls for things only this computer can reach, such as the lights. It connects out to
// Potluck, so nothing here is open to the internet, and does only what the files in devices/ offer.
//
// Set up: Node 22 or later. Get a token with create_home (see README), then
//   POTLUCK_HOME_TOKEN_FILE=~/.config/potluck/home.token node potluck-home.mjs
// A device is a file devices/<name>.mjs exporting {description, actions: {name: {description, inputs?, changes?, confirm?, run(args)}}}.
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const URL_ = process.env.POTLUCK_URL ?? 'https://bigdxbidkpteoxtnvdtp.supabase.co';
const KEY = process.env.POTLUCK_ANON_KEY ?? await publicKey();
const TOKEN = (process.env.POTLUCK_HOME_TOKEN ?? readFileSync(process.env.POTLUCK_HOME_TOKEN_FILE ?? join(homedir(), '.config/potluck/home.token'), 'utf8')).trim();
const LOOK_EVERY = 20_000, RUN_TIMEOUT = 20_000;
const log = (...a) => console.log(new Date().toISOString(), ...a);

// The site's own public key (it identifies the project and allows nothing by itself).
async function publicKey() {
  const text = await (await fetch('https://zoox101.github.io/potluck/config.js')).text();
  return text.match(/SUPABASE_KEY = '([^']+)'/)[1];
}
async function rpc(fn, args) {
  const res = await fetch(`${URL_}/rest/v1/rpc/${fn}`, {
    method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: TOKEN, ...args }), signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text(), data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.message ?? `Potluck answered ${res.status}`);
  return data;
}

const devices = {};
const dir = process.env.POTLUCK_DEVICES ?? new URL('devices/', import.meta.url).pathname;
for (const f of readdirSync(dir).filter((f) => /^[a-z][a-z0-9_]*\.mjs$/.test(f))) devices[f.slice(0, -4)] = (await import(join(dir, f))).default;
const offer = Object.fromEntries(Object.entries(devices).map(([name, d]) => [name, {
  description: d.description, actions: Object.fromEntries(Object.entries(d.actions).map(([k, { run, ...rest }]) => [k, { changes: false, ...rest }])),
}]));

function check(inputs = {}, args) {
  for (const k of Object.keys(args)) if (!Object.hasOwn(inputs, k)) throw new Error(`Unknown input "${k}"`);
  for (const [k, spec] of Object.entries(inputs)) {
    if (args[k] == null) { if (spec.required) throw new Error(`"${k}" is required`); continue; }
    if (spec.type !== 'json' && typeof args[k] !== (spec.type === 'text' ? 'string' : spec.type)) throw new Error(`"${k}" must be ${spec.type}`);
  }
  return args;
}
async function carryOut({ call, connector, action, args }) {
  const answer = {}, began = Date.now();
  let timer;
  try {
    const a = Object.hasOwn(devices, connector) && Object.hasOwn(devices[connector].actions, action) ? devices[connector].actions[action] : null;
    if (!a) throw new Error(`This home can't do ${connector} ${action}`);
    answer.result = await Promise.race([a.run(check(a.inputs, args ?? {})), new Promise((_, no) => { timer = setTimeout(() => no(new Error('It took too long')), RUN_TIMEOUT); })]) ?? null;
  } catch (err) { answer.error = err.message || 'It failed'; }
  clearTimeout(timer);
  log(connector, action, answer.error ? `failed: ${answer.error}` : 'done', `${Date.now() - began} ms`);
  await rpc('home_answer', { call, ...answer }).catch((err) => log('could not answer:', err.message));
}

// Take what is waiting. If told to look while looking, look once more.
let looking = false, again = false;
async function look() {
  if (looking) { again = true; return; }
  looking = true;
  try {
    do { again = false; for (const c of await rpc('home_take', {})) carryOut(c); } while (again);
  } catch (err) { log('could not look:', err.message); } finally { looking = false; }
}

// Supabase Realtime, by hand: one channel whose messages say only "look".
function listen(topic) {
  const ws = new WebSocket(`${URL_.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${encodeURIComponent(KEY)}&vsn=1.0.0`);
  let ref = 0, beat, unanswered = 0, over = false;
  const send = (t, event, payload) => ws.send(JSON.stringify({ topic: t, event, payload, ref: String(++ref) }));
  const end = () => { if (over) return; over = true; clearInterval(beat); try { ws.close(); } catch { /* already */ } setTimeout(() => listen(topic), 3000); };
  ws.onopen = () => {
    send(`realtime:${topic}`, 'phx_join', { config: { broadcast: { ack: false, self: false }, presence: { key: '' }, postgres_changes: [], private: false } });
    beat = setInterval(() => { if (++unanswered > 2) return end(); send('phoenix', 'heartbeat', {}); }, 20_000);
  };
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    unanswered = 0;
    if (m.event === 'broadcast') look();
    else if (m.event === 'phx_reply' && m.topic !== 'phoenix') { if (m.payload.status === 'ok') { log('listening'); look(); } else { log('could not listen:', JSON.stringify(m.payload.response)); end(); } }
    else if (m.event === 'phx_error' || m.event === 'phx_close') end();
  };
  ws.onclose = end; ws.onerror = end;
}

for (let wait = 2000; ; wait = Math.min(wait * 2, 60_000)) {
  try {
    const { topic, name } = await rpc('home_hello', { connectors: offer });
    log(`${name}: offering ${Object.keys(offer).join(', ')}`);
    listen(topic);
    break;
  } catch (err) { log('could not connect:', err.message); await new Promise((ok) => setTimeout(ok, wait)); }
}
setInterval(look, LOOK_EVERY);
