// Carries out connectors: the one way an app or agent reaches something outside Potluck that needs a key, or that
// a browser may not fetch. POST /functions/v1/connect, as a member (session or agent key), with
//   {connector, action, args?, gui?, confirmed?}  -> {data, changes} | {refused} | {unavailable} | {confirm}
//   {set_key: connector, address, key}            -> {ok}   (its owner, in person)
//
// A connector is data, written by a member or their agent, so nothing in one is trusted: only its own public
// https address is ever asked, inputs can't leave the place they were put, and answers never contain the key.
// The database decides who may call what (start_call), and queues calls for homes.
// Keys are sealed with CONNECT_KEY, which only this function has, for one connector and one address.
const API = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TEST_ROUTES = JSON.parse(Deno.env.get("CONNECT_TEST_ROUTES") ?? "{}"); // tests only: {"https://api.example.com": "http://127.0.0.1:1234"}
const TIMEOUT = 20_000, MAX_BYTES = 5_000_000, HOME_START = 8_000, HOME_TIMEOUT = 25_000;
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "apikey, authorization, content-type, x-potluck-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

class Refusal extends Error {
  constructor(message: string, public status = 400) { super(message); }
}
async function rpc(fn: string, args: unknown, headers: Record<string, string>) {
  const res = await fetch(`${API}/rest/v1/rpc/${fn}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(args) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) throw new Refusal(data?.message ?? "The database refused", res.status >= 500 ? 503 : 403);
  return data;
}
const admin = (fn: string, args: unknown) => rpc(fn, args, { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` });
function caller(req: Request) {
  const key = req.headers.get("x-potluck-key"), run = req.headers.get("x-potluck-run"), auth = req.headers.get("authorization");
  const headers: Record<string, string> = { apikey: ANON };
  if (run) headers["x-potluck-run"] = run; // an app's function, from supabase/functions/run
  else if (key) headers["x-potluck-key"] = key;
  else if (auth && auth !== `Bearer ${ANON}`) headers.Authorization = auth;
  else throw new Refusal("Sign in, or send your agent key in the x-potluck-key header", 401);
  return (fn: string, args: unknown) => rpc(fn, args, headers);
}

// ---------- keys ----------

const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const bound = (connector: string, address: string) => new TextEncoder().encode(`${connector}|${address}`);
let sealing: Promise<CryptoKey> | null = null;
function sealingKey() {
  const raw = Deno.env.get("CONNECT_KEY");
  if (!raw) throw new Refusal("Potluck can't keep keys yet: its admin has to set CONNECT_KEY", 503);
  return sealing ??= crypto.subtle.importKey("raw", fromB64(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function seal(key: string, connector: string, address: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const out = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bound(connector, address) }, await sealingKey(), new TextEncoder().encode(key));
  return `v1.${toB64(iv)}.${toB64(new Uint8Array(out))}`;
}
async function unseal(sealed: string, connector: string, address: string) {
  const [, iv, body] = sealed.split(".");
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv), additionalData: bound(connector, address) }, await sealingKey(), fromB64(body)));
  } catch { throw new Refusal(`The key for ${connector} can't be used here. Its owner has to enter it again.`); }
}

// ---------- building a request ----------

type Input = { type: string; required?: boolean; default?: unknown };
function checkArgs(inputs: Record<string, Input>, args: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(args)) if (!Object.hasOwn(inputs, name)) throw new Refusal(`Unknown input "${name}". It takes: ${Object.keys(inputs).join(", ") || "none"}`);
  for (const [name, spec] of Object.entries(inputs)) {
    const v = args[name] ?? spec.default ?? null;
    if (v === null) { if (spec.required) throw new Refusal(`"${name}" is required`); continue; }
    const ok = spec.type === "json" || (spec.type === "text" ? typeof v === "string" : spec.type === "number" ? typeof v === "number" && Number.isFinite(v) : typeof v === "boolean");
    if (!ok) throw new Refusal(`"${name}" must be ${spec.type === "text" ? "text" : `a ${spec.type}`}`);
    out[name] = v;
  }
  return out;
}
const HOLE = /\{([a-zA-Z][a-zA-Z0-9_]*)\}/g;
// Put inputs into a template. A string that is only "{x}" becomes the value itself; objects are filled in throughout,
// and a field whose input wasn't given is left out. Braces that name no input (as in GraphQL) stay as they are.
function fill(t: unknown, inputs: Record<string, Input>, args: Record<string, unknown>, encode: (s: string) => string = (s) => s): unknown {
  if (typeof t === "string") {
    const only = t.match(/^\{([a-zA-Z][a-zA-Z0-9_]*)\}$/)?.[1];
    if (only && Object.hasOwn(inputs, only) && encode("/") === "/") return args[only];
    return t.replace(HOLE, (whole, name) => {
      if (!Object.hasOwn(inputs, name)) return whole;
      const v = args[name];
      return encode(v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
    });
  }
  if (Array.isArray(t)) return t.map((x) => fill(x, inputs, args, encode)).filter((x) => x !== undefined);
  if (t && typeof t === "object") return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, fill(v, inputs, args, encode)]).filter(([, v]) => v !== undefined));
  return t;
}
const segment = (s: string) => {
  if (s === "" || s === "." || s === "..") throw new Refusal("An input that goes in the address can't be empty, . or ..");
  return encodeURIComponent(s);
};

const PRIVATE4 = /^(0|10|127|169\.254|192\.168|192\.0\.0|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|198\.1[89]|2(2[4-9]|[34]\d|5[0-5]))\./;
const isPrivate = (ip: string) => {
  const v4 = ip.match(/(?:^|:)(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  return v4 ? PRIVATE4.test(v4) : !/^[23][0-9a-f]{3}:/i.test(ip); // only global addresses begin with 2 or 3
};
async function mustBePublic(host: string) {
  const ask = (type: "A" | "AAAA") => Deno.resolveDns(host, type).catch((err) => { if (err instanceof Deno.errors.NotFound) return [] as string[]; throw err; });
  let found: string[];
  try { found = (await Promise.all([ask("A"), ask("AAAA")])).flat(); } catch { return; } // can't look names up here: the platform's own network limits apply
  if (found.some(isPrivate)) throw new Refusal(`${host} isn't a public address`);
}

async function read(res: Response) {
  const parts: Uint8Array[] = []; let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_BYTES) { throw new Refusal("The answer was too big (5 MB at most)"); }
    parts.push(chunk);
  }
  return new TextDecoder().decode(await new Blob(parts as BlobPart[]).arrayBuffer());
}

type Opened = { connector: string; address: string; action: any; args: Record<string, unknown>; key: { header?: string; value?: string; query?: string } | null; sealed: string | null };
async function web(o: Opened) {
  const inputs: Record<string, Input> = o.action.inputs ?? {}, args = checkArgs(inputs, o.args ?? {});
  const url = new URL(o.address + fill(o.action.path, inputs, args, segment));
  if (url.origin !== o.address) throw new Refusal("That leads outside the connector's address");
  for (const [k, v] of Object.entries(fill(o.action.query ?? {}, inputs, args) as Record<string, unknown>)) url.searchParams.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  const headers = new Headers({ Accept: "application/json, */*", "User-Agent": "Mozilla/5.0 (compatible; Potluck)" });
  for (const [k, v] of Object.entries(fill(o.action.headers ?? {}, inputs, args) as Record<string, unknown>)) {
    if (/^(host|content-length|connection|transfer-encoding)$/i.test(k)) continue;
    headers.set(k, String(v).replace(/[\r\n]/g, " "));
  }
  let body: string | undefined;
  if (o.action.body !== undefined) {
    const b = fill(o.action.body, inputs, args);
    body = typeof b === "string" ? b : JSON.stringify(b);
    if (!headers.has("content-type")) headers.set("Content-Type", typeof b === "string" ? "text/plain" : "application/json");
  }
  const key = o.key ? await unseal(o.sealed ?? "", o.connector, o.address) : null;
  if (o.key && key) {
    if (o.key.header) headers.set(o.key.header, o.key.value!.replaceAll("{key}", () => key));
    else url.searchParams.set(o.key.query!, key);
  }
  const hide = (s: string) => !key ? s : [key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)].reduce((t, k) => t.replaceAll(k, "[key]"), s);
  const test = TEST_ROUTES[o.address];
  if (!test) await mustBePublic(url.hostname);
  let res: Response;
  try {
    let at = url;
    for (let hop = 0; ; hop++) {
      res = await fetch(test ? test + at.pathname + at.search : at, { method: o.action.method ?? "GET", headers, body, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT) });
      const to = res.headers.get("location");
      if (res.status < 300 || res.status > 399 || !to) break;
      at = new URL(to, at);
      await res.body?.cancel();
      // Never carried to another site: that could be anywhere, and would take the key along.
      if (at.origin !== o.address || hop >= 3 || (o.action.method ?? "GET") !== "GET") throw new Refusal(`${url.hostname} sent this on to ${hide(at.origin)}. Give the connector the address it should use.`);
    }
  } catch (err) {
    if (err instanceof Refusal) throw err;
    throw new Refusal((err as Error).name === "TimeoutError" ? `${url.hostname} took too long to answer` : `Could not reach ${url.hostname}`);
  }
  const text = hide(await read(res));
  let data: unknown = text;
  if (/json/i.test(res.headers.get("content-type") ?? "")) try { data = JSON.parse(text); } catch { /* as text */ }
  if (!res.ok) throw new Refusal(`${url.hostname} answered ${res.status}${text ? `: ${text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200)}` : ""}`);
  return data;
}

// A call for someone's home: tell its program to look, then wait for the answer.
async function home(call: string, topic: string) {
  await fetch(`${API}/realtime/v1/api/broadcast`, {
    method: "POST", headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ topic, event: "look", payload: {}, private: false }] }),
  }).then((r) => r.body?.cancel()).catch(() => {}); // it also looks by itself now and then
  const began = Date.now();
  for (;;) {
    const waited = Date.now() - began;
    const r = await admin("home_result", { call, give_up: waited > HOME_START });
    if (r.status === "done") return r.result;
    if (r.status === "failed") throw new Refusal(r.error ?? "It didn't work");
    if (r.status === "expired") throw new Refusal("Nothing at home picked this up, so it wasn't done", 503);
    if (waited > HOME_TIMEOUT) throw new Refusal("This is taking too long. It may still happen.", 503);
    await sleep(waited < 3000 ? 40 : 250);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  try {
    if (req.method !== "POST") throw new Refusal("Use POST", 405);
    const as = caller(req), b = await req.json().catch(() => null);
    if (!b || typeof b !== "object") throw new Refusal("Send a JSON object");
    if (b.set_key !== undefined) {
      const key = String(b.key ?? "").trim(), address = String(b.address ?? ""), connector = String(b.set_key);
      if (!key || key.length > 8000 || /[^\x20-\x7e]/.test(key)) throw new Refusal("That doesn't look like a key");
      await as("save_connector_key", { connector, address, sealed: await seal(key, connector, address) });
      return reply({ ok: true });
    }
    const started = await as("start_call", { connector: String(b.connector ?? ""), action: String(b.action ?? ""), args: b.args ?? {}, gui: b.gui ?? null, confirmed: b.confirmed === true });
    if (!started.call) return reply(started);
    if (started.home) return reply({ data: await home(started.call, started.home), changes: started.changes });
    try {
      const data = await web(await admin("open_call", { call: started.call }));
      await admin("close_call", { call: started.call });
      return reply({ data, changes: started.changes });
    } catch (err) {
      await admin("close_call", { call: started.call, error: err instanceof Refusal ? err.message : "Something went wrong" }).catch(() => {});
      throw err;
    }
  } catch (err) {
    if (err instanceof Refusal) return reply({ message: err.message }, err.status);
    console.error((err as Error).name); // never the message: it could hold a key
    return reply({ message: "Something went wrong; try again" }, 500);
  }
});
