// Runs one app function in its own JavaScript engine (QuickJS, in WebAssembly). Its code is written by members and
// their agents, so nothing in it is trusted: it starts with no network, keys, files or modules, and reaches only what
// `host` offers. Every run gets a new engine, so nothing is left behind for the next one.
import { newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSHandle } from "npm:quickjs-emscripten-core@0.32.0";
import variant from "npm:@jitl/quickjs-singlefile-mjs-release-sync@0.32.0";

export type Host = Record<string, (...args: any[]) => unknown>; // e.g. {"db.rows": async (table) => [...]}; to allow the open web, offer a "web.fetch" here
export type Limits = { cpu?: number; wall?: number; memory?: number; calls?: number };
export type Outcome = { value?: unknown; error?: string; log: string[]; cpu: number; calls: number };

const DEFAULTS = { cpu: 500, wall: 60_000, memory: 32 * 1024 * 1024, calls: 200 };
const AT_ONCE = Number(Deno.env.get("RUN_AT_ONCE") ?? 3); // engines in one worker: Supabase ends a worker that uses too much memory, and every run in it
const MAX_TEXT = 2_000_000, MAX_LOG = 50, MAX_LINE = 500;

// What a function sees besides JavaScript itself. The engine has no Intl, so times in a place's zone come from the host.
const PRELUDE = `(names, call, print, clock, given) => {
  const { stringify, parse } = JSON, P = Promise;
  const text = (x) => typeof x === 'string' ? x : x instanceof Error ? String(x) : stringify(x) ?? String(x);
  const api = parse(given);
  for (const name of names) {
    const [group, method] = name.split('.');
    (api[group] ??= {})[method] = (...args) => new P((ok, no) => call(name, stringify(args), (r) => ok(r === undefined ? undefined : parse(r)), (m) => no(new Error(m))));
  }
  globalThis.console = Object.fromEntries(['log', 'info', 'warn', 'error'].map((k) => [k, (...a) => print(a.map(text).join(' '))]));
  api.time = { in: (zone, at = Date.now()) => parse(clock(zone, +new Date(at))) };
  for (const x of Object.values(api)) if (typeof x === 'object') Object.freeze(x);
  return (f) => {
    if (typeof f !== 'function') throw new Error('A function must "export default" a function');
    return P.resolve(f(api)).then((v) => stringify(v));
  };
}`;

// The wall clock in a zone, as {day: "2026-12-31", time: "06:30"}.
export function wallClock(zone: string, at: number) {
  const s = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(at);
  return { day: s.slice(0, 10), time: s.slice(11, 16) };
}

let running = 0;
const queue: (() => void)[] = [];
export async function run(code: string, host: Host, limits: Limits = {}, given: Record<string, unknown> = {}): Promise<Outcome> {
  if (running >= AT_ONCE) await new Promise<void>((ok) => queue.push(ok)); else running++;
  try { return await runNow(code, host, limits, given); } finally { const next = queue.shift(); if (next) next(); else running--; }
}

async function runNow(code: string, host: Host, limits: Limits, given: Record<string, unknown>): Promise<Outcome> {
  const max = { ...DEFAULTS, ...limits }, log: string[] = [], began = Date.now();
  let cpu = 0, entered = 0, calls = 0, over = "", closed = false, wake = () => {};
  const module = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(max.memory);
  runtime.setMaxStackSize(256 * 1024);
  // Asked every few thousand steps. Once over, it stays over, so catching the error doesn't help. A step can itself be
  // slow (searching a huge string), so this can be passed: then Supabase's own limit (2 seconds) ends the worker, and
  // the other runs in it too. Whoever starts runs must notice ones that never finish, and try them again.
  runtime.setInterruptHandler(() => {
    if (!over && cpu + performance.now() - entered > max.cpu) over = `It used more than ${max.cpu} ms of processing time`;
    if (!over && Date.now() - began > max.wall) over = `It took longer than ${max.wall / 1000} seconds`;
    return Boolean(over);
  });
  const vm: QuickJSContext = runtime.newContext();
  // All time inside the engine is counted, whichever way it was entered.
  const inside = <T>(work: () => T): T => { entered = performance.now(); try { return work(); } finally { cpu += performance.now() - entered; } };
  const said = (h: QuickJSHandle) => { const e = vm.dump(h); h.dispose(); return over || (e?.message ? `${e.name && e.name !== "Error" ? `${e.name}: ` : ""}${e.message}` : String(e)); };
  const take = (r: ReturnType<QuickJSContext["evalCode"]>) => { if (r.error) throw new Error(said(r.error)); return r.value; };

  // Answers from the host wait here, and are handed over by the loop below, one at a time.
  const answers: (() => void)[] = [];
  const answer = (f: () => void) => { if (closed) return; answers.push(f); wake(); };
  const call = vm.newFunction("call", (name, args, ok, no) => {
    const f = vm.getString(name), given = vm.getString(args), yes = ok.dup(), bad = no.dup();
    const settle = (to: QuickJSHandle, text?: string) => answer(() => {
      const v = text === undefined ? vm.undefined : vm.newString(text);
      const r = vm.callFunction(to, vm.undefined, v);
      if (text !== undefined) v.dispose();
      yes.dispose(); bad.dispose();
      if (r.error) throw new Error(said(r.error));
      r.value.dispose();
    });
    (async () => {
      if (!Object.hasOwn(host, f)) throw new Error(`There is no ${f}`);
      if (++calls > max.calls) throw new Error(`One run can make ${max.calls} calls`);
      if (given.length > MAX_TEXT) throw new Error("That is too much to send");
      const text = JSON.stringify(await host[f](...JSON.parse(given)));
      if (text && text.length > MAX_TEXT) throw new Error("The answer was too big. Ask for less");
      return text;
    })().then((text) => settle(yes, text), (err) => settle(bad, String(err?.message ?? "It failed")));
  });
  const print = vm.newFunction("print", (line) => { if (log.length < MAX_LOG) log.push(vm.getString(line).slice(0, MAX_LINE)); });
  const clock = vm.newFunction("clock", (zone, at) => vm.newString(JSON.stringify(wallClock(vm.getString(zone), vm.getNumber(at)))));

  const out: Outcome = { log, cpu: 0, calls: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const start = inside(() => {
      const names = take(vm.evalCode(`(${JSON.stringify(Object.keys(host))})`));
      const setUp = take(vm.evalCode(`(${PRELUDE})`, "potluck.js"));
      return take(vm.callFunction(setUp, vm.undefined, names, call, print, clock, vm.newString(JSON.stringify(given))));
    });
    const exported = inside(() => take(vm.evalCode(code, "function.js", { type: "module" })));
    const settled = (h: QuickJSHandle) => { const s = vm.getPromiseState(h); if (s.type === "rejected") throw new Error(said(s.error)); return s.type === "fulfilled" ? s.value : null; };
    const finish = async (h: QuickJSHandle) => {
      for (;;) {
        inside(() => { const r = runtime.executePendingJobs(); if (r.error) throw new Error(said(r.error)); });
        if (over) throw new Error(over);
        const v = settled(h);
        if (v) return v;
        if (!answers.length) {
          const left = max.wall - (Date.now() - began);
          await new Promise<void>((ok) => { wake = ok; timer = setTimeout(ok, Math.max(left, 0)); });
          clearTimeout(timer);
          if (Date.now() - began >= max.wall) throw new Error(over = `It took longer than ${max.wall / 1000} seconds`);
        }
        const next = answers.shift();
        if (next) inside(next);
      }
    };
    const space = await finish(exported); // a module with a top-level await is a promise; others are ready
    const result = inside(() => take(vm.callFunction(start, vm.undefined, vm.getProp(space, "default"))));
    const value = await finish(result), text = vm.dump(value);
    if (typeof text === "string" && text.length > MAX_TEXT) throw new Error("It returned too much");
    out.value = text === undefined ? undefined : JSON.parse(text);
  } catch (err) {
    out.error = over || (err as Error).message || "It failed";
  }
  // The engine is dropped whole, with whatever the function left in it: nothing else holds on to it.
  closed = true;
  clearTimeout(timer);
  return Object.assign(out, { cpu: Math.round(cpu), calls });
}
