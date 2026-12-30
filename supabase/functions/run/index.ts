// Carries out app functions. Every call runs at most one that is due (claim_run decides), so a call says nothing about
// what to run and can do no harm: the database makes them every minute (app.tick), one for each due function.
//
// Function code is never trusted. It runs in sandbox.ts and reaches only the `db` below, which uses the same API
// functions as apps and agents, as the person it runs for (x-potluck-run), and only the tables its app may use.
import { run, type Host } from "./sandbox.ts";
import { select, pick } from "./rows.ts";

const API = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const LIMITS = { cpu: 500, wall: 90_000 }; // a run that isn't finished after 3 minutes counts as lost

async function post(path: string, body: unknown, headers: Record<string, string>) {
  const res = await fetch(`${API}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(45_000) })
    .catch(() => { throw new Error("Potluck didn't answer"); });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) throw new Error(data?.message ?? `Potluck answered ${res.status}`);
  return data;
}
const admin = (fn: string, args: unknown) => post(`/rest/v1/rpc/${fn}`, args, { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` });

type Claim = { run: string; token: string; gui: string; name: string; code: string; reason: string; me: string; tables: string[] };
const text = (s: string) => `'${s.replaceAll("'", "''")}'`;

function database(c: Claim): Host {
  const headers = { apikey: ANON, "x-potluck-run": c.token }, tables = new Set(c.tables);
  const rpc = (fn: string, args: unknown) => post(`/rest/v1/rpc/${fn}`, args, headers);
  const mine = (table: unknown) => { if (typeof table !== "string" || !tables.has(table)) throw new Error(`This app may not use ${table}: add it to \`reads\``); return table; };
  return {
    // The same options as in a page. What can be is filtered by the database, so big tables aren't fetched whole.
    "db.rows": async (table, options = {}) => {
      const [owner, name] = mine(table).split("."), where = [];
      for (const [column, want] of Object.entries(options?.where ?? {})) {
        if (!/^[a-z][a-z0-9_]*$/.test(column)) continue;
        const wanted = Array.isArray(want) ? want : [want], some = wanted.filter((v) => v !== null && v !== undefined);
        where.push(`(${[some.length ? `to_jsonb(t."${column}") in (${some.map((v) => `${text(JSON.stringify(v))}::jsonb`).join(", ")})` : "", some.length < wanted.length ? `t."${column}" is null` : ""].filter(Boolean).join(" or ") || "false"})`);
      }
      const rows = await rpc("query", { sql: `select t.*, u.username as _by from "${owner}"."${name}" t left join app.users u on u.id = t.owned_by${where.length ? ` where ${where.join(" and ")}` : ""}`, gui: c.gui });
      return pick(select(rows, options ?? {}), options?.columns);
    },
    "db.query": (sql) => rpc("query", { sql: String(sql), gui: c.gui }),
    "db.insert": (table, data) => rpc("insert_row", { table_name: mine(table), data }),
    "db.update": (table, id, data) => rpc("update_row", { table_name: mine(table), id, data }),
    "db.remove": (table, id) => rpc("delete_row", { table_name: mine(table), id }),
    "db.me": () => c.me,
    "db.connect": async (connector, action, args) => {
      const r = await post("/functions/v1/connect", { connector, action, args: args ?? {}, gui: c.gui }, headers);
      if (r.refused || r.unavailable || r.confirm) throw new Error(r.refused ?? r.unavailable ?? "That needs a person to say yes, so a function can't do it");
      return r.data ?? null;
    },
  };
}

async function carryOut(c: Claim) {
  const r = await run(c.code, database(c), LIMITS, { reason: c.reason });
  await admin("finish_run", { run: c.run, answer: r.value ?? null, error: r.error ?? null, log: r.log, cpu: r.cpu, calls: r.calls });
}

Deno.serve(async (req) => {
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if (req.method !== "POST") return reply({ message: "Use POST" }, 405);
  try {
    const claim: Claim | null = await admin("claim_run", {});
    if (!claim) return reply({ started: 0 });
    const work = carryOut(claim).catch((err) => console.error(`run ${claim.run}: ${err.message}`)); // it is then counted as lost
    const runtime = (globalThis as any).EdgeRuntime; // answers at once and carries on, where that is possible
    if (runtime?.waitUntil) runtime.waitUntil(work); else await work;
    return reply({ started: 1 });
  } catch (err) {
    console.error((err as Error).message);
    return reply({ message: "Something went wrong" }, 500);
  }
});
