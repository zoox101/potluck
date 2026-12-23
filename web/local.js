// The device copy of Potluck, so the site opens at once and works with no connection, a bad one, or a
// Wi-Fi network that looks connected but isn't.
//
//  * Every member table is copied into PGlite (Postgres in WebAssembly, stored in IndexedDB), so apps'
//    db.query() SQL runs on the device. Usernames (app.users) are copied too, for the usual joins.
//  * Writes change the device copy at once and wait in an outbox. Syncing replays them, oldest first,
//    through the same API functions as before, so the server still decides who may change what. A write
//    the server refuses is undone on the device and reported.
//  * Syncing then pulls every row changed since the last sync (sync_pull) and keeps app code and the
//    describe() result. It runs whenever a connection seems to work; every request has a short timeout,
//    and nothing on screen waits for it.
//  * Starting PGlite takes a while (it loads all its files), so results of apps' queries are kept too, and
//    answer the same queries at startup, as long as no table they read has changed since.
//  * Apps are kept in the Cache API with their CDN scripts and stylesheets inlined (an app's sandboxed
//    iframe is out of the service worker's reach, so those files couldn't be served offline otherwise).
const PGLITE = 'https://cdn.jsdelivr.net/npm/@electric-sql/pglite@0.6.2/dist/';
const VERSION = 'dev'; // replaced on deploy, like ?v=dev

const qi = (s) => `"${String(s).replace(/"/g, '""')}"`;
const fq = (name) => name.split('.').map(qi).join('.');
const TABLE_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const SYSTEM = ['id', 'owned_by', 'created_at', 'updated_at'];
const TYPES = new Set(['text', 'integer', 'bigint', 'numeric', 'boolean', 'date', 'timestamp with time zone', 'jsonb', 'uuid']);
const BULK = 50; // more changes than this to one table in one sync: subscribers get one 'SYNC' event instead

// Kept query results: at most this many, none longer than this (characters of JSON). A query that depends
// on the time or chance, or that looks at more than member tables, is never kept.
const KEEP_RESULTS = 150, KEEP_LENGTH = 4_000_000;
const UNKEEPABLE = /\b(now|today|tomorrow|yesterday|age|current_\w+|local_?time\w*|\w+_timestamp|timeofday|random\w*|gen_random_uuid|setseed|nextval|_potluck|pg_\w+|information_schema)\b/i;

// Row ids made on the device: milliseconds since 2026-01-01 times 4096, plus 12 random bits. The server's
// app.new_id() makes the same kind, so ids sort by creation time wherever a row was made.
let lastId = 0;
export function newId() {
  let id = (Date.now() - 1767225600000) * 4096 + Math.floor(Math.random() * 4096);
  if (id <= lastId) id = lastId + 1;
  return (lastId = id);
}

// Network failures (no connection, timeouts, server unreachable) are marked `offline`: try again later.
export const isOffline = (err) => !!err?.offline;
export function offlineError(message = 'No connection right now') { return Object.assign(new Error(message), { offline: true }); }

export async function fetchWithTimeout(url, options = {}, ms = 15000) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(ms) });
  } catch (err) {
    throw offlineError(`Could not reach ${new URL(url, location.href).host} (${err.name === 'TimeoutError' ? 'timed out' : err.message})`);
  }
}

export class Store {
  // rpc(fn, args, {timeout}) calls the API, throwing errors marked `offline` for network failures.
  constructor({ uid, rpc }) {
    this.uid = uid;
    this.rpc = rpc;
    this.listeners = new Map(); // table -> Set(fn)
    this.statusListeners = new Set();
    this.infoListeners = new Set();
    this.infoKey = `potluck:describe:${uid}`;
    try { this.info = JSON.parse(localStorage.getItem(this.infoKey)); } catch { this.info = null; }
    this.status = { state: 'idle', pending: 0, lastSync: Number(localStorage.getItem(`potluck:lastSync:${uid}`)) || null, problems: [] };
    this.channel = new BroadcastChannel(`potluck:${uid}`);
    this.channel.onmessage = ({ data }) => {
      if (data.type === 'change') this.#dispatch(data.table, data.payloads, false);
      if (data.type === 'synced') { this.#loadInfo(); this.#setStatus({ ...data.status, state: this.status.state === 'syncing' ? 'syncing' : data.status.state }); }
    };
    this.opened = false;
    this.keeping = Promise.resolve(); // kept results are written one at a time
    this.written = new Set(); // tables this page has written to
    this.keptAs = new Map(); // query -> the table marks its kept result was stored with
    this.checking = Promise.resolve();
    this.ready = this.#open().then(() => { this.opened = true; });
    // With no device database nothing here would notice changes: forget the kept results.
    this.ready.catch(() => { this.opened = true; caches.delete(this.#resultsName()).catch(() => {}); });
  }

  async #open() {
    const { PGliteWorker } = await import(`${PGLITE}worker/index.js`);
    const worker = new Worker(new URL(`./pglite-worker.js?v=${VERSION}`, import.meta.url), { type: 'module' });
    // If the worker's files can't load (offline before they were kept, say), PGliteWorker would wait forever.
    const broken = new Promise((ok, fail) => worker.addEventListener('error', (e) => {
      fail(new Error(`The device database didn't start: ${e.message || 'its files could not be loaded'}`));
    }, { once: true }));
    broken.catch(() => {});
    this.pg = await Promise.race([PGliteWorker.create(worker, { dataDir: `idb://potluck-${this.uid}`, id: `potluck-${this.uid}` }), broken]);
    await this.pg.exec(`
      create schema if not exists _potluck;
      create table if not exists _potluck.meta (key text primary key, value jsonb);
      create table if not exists _potluck.tables (name text primary key, sig text not null, cols jsonb not null);
      create table if not exists _potluck.outbox (n bigserial primary key, method text not null, args jsonb not null,
        t text not null, ids bigint[] not null, created_at timestamptz not null default now());
      create schema if not exists app;
      create table if not exists app.users (id uuid primary key, username text not null, created_at timestamptz);`);
    await this.#loadColumns();
    this.#setStatus({ pending: await this.#pendingCount() });
  }

  async #loadColumns() {
    const { rows } = await this.pg.query('select name, cols from _potluck.tables');
    this.columns = new Map(rows.map((r) => [r.name, r.cols]));
  }

  async #meta(key) {
    const { rows } = await this.pg.query('select value from _potluck.meta where key = $1', [key]);
    return rows[0]?.value ?? null;
  }
  #setMeta(db, key, value) {
    return db.query('insert into _potluck.meta values ($1, $2) on conflict (key) do update set value = excluded.value', [key, JSON.stringify(value)]);
  }
  async #pendingCount() {
    const { rows } = await this.pg.query('select count(*)::int as n from _potluck.outbox');
    return rows[0].n;
  }

  // ---------- what apps call ----------

  // describe() as last synced (the device has no other source for it).
  describe() { return this.info && { me: this.info.me, tables: this.info.tables, guis: this.info.guis, help: this.info.help }; }

  // With `early`, while the database is starting, the last result will do even if its tables have changed since
  // (but not after a write to them from this page): the app hears of any difference through its subscriptions.
  async query(sql, { early = false } = {}) {
    const text = String(sql ?? '').trim().replace(/[;\s]+$/, '');
    if (!this.opened) {
      const kept = await this.#keptResult(text, early).catch(() => null);
      if (kept) { this.#check(text, kept); return kept.rows; }
    }
    return this.#run(text);
  }

  async #run(text) {
    await this.ready;
    const tables = this.#tablesIn(text);
    const marks = this.#marks(tables);
    const out = await this.pg.transaction(async (tx) => {
      await tx.exec('set transaction read only');
      const { rows } = await tx.query(`select coalesce(jsonb_agg(q), '[]'::jsonb) as r from (${text}) q`);
      return rows[0].r;
    });
    this.#keepResult(text, tables, marks, out);
    return out;
  }

  // ---------- kept query results (for startup) ----------

  // Each table has a mark in localStorage, replaced before and after every change to it on the device. A
  // kept result is used only while the marks of all its tables are the ones it was made with, so it's what
  // the device database would answer. The mark is replaced as soon as a write is asked for, so a query
  // made right after it waits for the database instead of showing the old rows.
  #markKey(table) { return `potluck:mark:${this.uid}:${table}`; }
  #touch(table) { try { localStorage.setItem(this.#markKey(table), Math.random().toString(36).slice(2)); } catch {} }
  #marks(tables) { return Object.fromEntries(tables.map((t) => [t, localStorage.getItem(this.#markKey(t)) ?? ''])); }

  // The member tables a query reads (or may read: any whose name appears in it), or none if its result can't be kept.
  #tablesIn(text) {
    if (UNKEEPABLE.test(text)) return [];
    const plain = text.toLowerCase().replace(/"/g, '').replace(/\s*\.\s*/g, '.');
    return [...this.columns.keys(), 'app.users'].filter((t) => plain.includes(t));
  }

  #resultsName() { return `potluck-results-${this.uid}`; }
  async #resultKey(text) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return new URL(`potluck-cache/${this.uid}/result/${hex}`, location.href).href;
  }

  async #keptResult(text, early) {
    const hit = await (await caches.open(this.#resultsName())).match(await this.#resultKey(text));
    if (!hit) return null;
    const kept = await hit.json();
    if (kept.text !== text) return null;
    const tables = Object.keys(kept.marks);
    kept.current = JSON.stringify(this.#marks(tables)) === JSON.stringify(kept.marks);
    return kept.current || (early && !tables.some((t) => this.written.has(t))) ? kept : null;
  }

  #keepResult(text, tables, marks, rows) {
    const as = JSON.stringify(marks);
    if (!tables.length || this.keptAs.get(text) === as || JSON.stringify(this.#marks(tables)) !== as) return;
    const body = JSON.stringify({ text, marks, rows }); // now, before the app gets the rows and may change them
    if (body.length > KEEP_LENGTH) return;
    this.keptAs.set(text, as);
    this.keeping = this.keeping.then(async () => {
      if (this.wiped) return;
      const cache = await caches.open(this.#resultsName());
      await cache.put(await this.#resultKey(text), new Response(body, { headers: { 'Content-Type': 'application/json' } }));
      const keys = await cache.keys(); // oldest first
      for (const key of keys.slice(0, Math.max(0, keys.length - KEEP_RESULTS))) await cache.delete(key);
    }).catch(() => { this.keptAs.delete(text); });
  }

  // Once the database is up, make sure a kept result was right (a phone can stop the page between a change
  // and its mark), or still is (`early`). If it isn't, subscribers reload.
  #check(text, kept) {
    const before = JSON.stringify(kept.rows), tables = Object.keys(kept.marks), marks = JSON.stringify(this.#marks(tables));
    this.checking = this.checking.then(async () => {
      const now = JSON.stringify(await this.#run(text));
      // Changed in the meantime: subscribers have heard already.
      if (now !== before && JSON.stringify(this.#marks(tables)) === marks) {
        // A result that passed for current was wrong, so others kept with the same marks may be too.
        if (kept.current) for (const t of tables) this.#touch(t);
        for (const t of tables) { this.#dispatch(t, [{ event: 'SYNC', new: null, old: null }], false); }
      }
    }).catch(() => {});
  }

  #table(name) {
    const cols = TABLE_RE.test(String(name)) && this.columns.get(name);
    if (!cols) throw new Error(`Unknown table "${name}" (expected owner.table)`);
    return cols;
  }
  #checkData(data, cols, allowId) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.keys(data).length) throw new Error('data must be a non-empty object');
    for (const k of Object.keys(data)) {
      if (SYSTEM.includes(k) && !(allowId && k === 'id')) {
        throw new Error('id, owned_by, created_at and updated_at are set automatically (a table\'s owner reassigns rows with set_row_owner)');
      }
      if (!cols.includes(k)) throw new Error(`column "${k}" does not exist`);
    }
    if (allowId && 'id' in data && !(Number.isSafeInteger(data.id) && data.id > 0)) throw new Error('id must be a positive whole number');
  }

  async insert(table, data) {
    return (await this.#insert(table, [data], 'insert_row'))[0];
  }

  async insertRows(table, rows) {
    return (await this.#insert(table, rows, 'insert_rows')).length;
  }

  #writing(table) { this.written.add(table); this.#touch(table); }

  // Mark a table as changed when a write to it is asked for, and again when it's done.
  async #marked(table, write) {
    this.#touch(table);
    try { return await write(); } finally { this.#touch(table); }
  }

  async #insert(table, rows, method) {
    this.#writing(table);
    await this.ready;
    const cols = this.#table(table);
    if (!Array.isArray(rows)) throw new Error('rows must be an array of objects');
    rows.forEach((r) => this.#checkData(r, cols, true));
    const now = new Date().toISOString();
    const full = rows.map((r) => ({ ...r, id: r.id ?? newId(), owned_by: this.uid, created_at: now, updated_at: now }));
    const out = await this.#marked(table, () => this.pg.transaction(async (tx) => {
      const { rows: made } = await tx.query(
        `insert into ${fq(table)} as t select * from jsonb_populate_recordset(null::${fq(table)}, $1) returning to_jsonb(t) as r`, [JSON.stringify(full)]);
      const sent = full.map(({ owned_by, created_at, updated_at, ...r }) => r);
      await tx.query('insert into _potluck.outbox (method, args, t, ids) values ($1, $2, $3, $4)', [
        method, JSON.stringify(method === 'insert_row' ? { table_name: table, data: sent[0] } : { table_name: table, rows: sent }), table, sent.map((r) => r.id)]);
      return made.map((m) => m.r);
    }));
    this.#changed(table, out.map((r) => ({ event: 'INSERT', new: r, old: {} })));
    return out;
  }

  // A row this member may change: their own, or any row of a table its owner shared for editing.
  async #ownRow(tx, table, id) {
    const shared = !!this.info?.tables?.find((t) => t.table === table)?.shared;
    const { rows } = await tx.query(`select to_jsonb(t) as r from ${fq(table)} t where t.id = $1 and ($3 or t.owned_by = $2)`, [id, this.uid, shared]);
    if (!rows.length) throw new Error(`Row ${id} of ${table} not found, or not yours`);
    return rows[0].r;
  }

  async update(table, id, data) {
    this.#writing(table);
    await this.ready;
    const cols = this.#table(table);
    this.#checkData(data, cols, false);
    const keys = Object.keys(data).map(qi).join(', ');
    const [old, row] = await this.#marked(table, () => this.pg.transaction(async (tx) => {
      const before = await this.#ownRow(tx, table, id);
      const { rows } = await tx.query(
        `update ${fq(table)} t set (${keys}) = (select ${keys} from jsonb_populate_record(null::${fq(table)}, $1)), updated_at = now()
         where t.id = $2 returning to_jsonb(t) as r`, [JSON.stringify(data), id]);
      await tx.query('insert into _potluck.outbox (method, args, t, ids) values ($1, $2, $3, $4)',
        ['update_row', JSON.stringify({ table_name: table, id, data }), table, [id]]);
      return [before, rows[0].r];
    }));
    this.#changed(table, [{ event: 'UPDATE', new: row, old }]);
    return row;
  }

  async remove(table, id) {
    this.#writing(table);
    await this.ready;
    this.#table(table);
    const old = await this.#marked(table, () => this.pg.transaction(async (tx) => {
      const before = await this.#ownRow(tx, table, id);
      await tx.query(`delete from ${fq(table)} where id = $1`, [id]);
      await tx.query('insert into _potluck.outbox (method, args, t, ids) values ($1, $2, $3, $4)',
        ['delete_row', JSON.stringify({ table_name: table, id }), table, [id]]);
      return before;
    }));
    this.#changed(table, [{ event: 'DELETE', new: {}, old }]);
    return old;
  }

  // fn({event, new, old}) after any change to the table: this device's writes at once, everyone else's
  // when they sync in. A large batch arrives as one {event: 'SYNC'}.
  subscribe(table, fn) {
    if (!this.listeners.has(table)) this.listeners.set(table, new Set());
    this.listeners.get(table).add(fn);
    return () => this.listeners.get(table)?.delete(fn);
  }
  onStatus(fn) { this.statusListeners.add(fn); return () => this.statusListeners.delete(fn); }
  onInfo(fn) { this.infoListeners.add(fn); return () => this.infoListeners.delete(fn); }

  #changed(table, payloads) {
    this.#dispatch(table, payloads, true);
    this.#setStatus({ pending: this.status.pending + (payloads.length && 1) });
    this.syncSoon();
  }
  #dispatch(table, payloads, broadcast) {
    if (!payloads.length) return;
    const list = payloads.length > BULK ? [{ event: 'SYNC', new: null, old: null }] : payloads;
    for (const fn of this.listeners.get(table) ?? []) for (const p of list) { try { fn(p); } catch (err) { console.error(err); } }
    if (broadcast) this.channel.postMessage({ type: 'change', table, payloads: list });
  }
  #setStatus(patch) {
    this.status = { ...this.status, ...patch };
    for (const fn of this.statusListeners) fn(this.status);
  }
  #loadInfo() {
    try { this.info = JSON.parse(localStorage.getItem(this.infoKey)) ?? this.info; } catch {}
    for (const fn of this.infoListeners) fn(this.info);
  }

  // ---------- sync ----------

  syncSoon(ms = 300) {
    clearTimeout(this.soon);
    this.soon = setTimeout(() => this.sync().catch(() => {}), ms);
  }

  // One round: send waiting writes, refresh describe() and table shapes, pull changes, refresh apps.
  // Only one tab syncs at a time; the others hear about it. Resolves with the status.
  async sync() {
    try { await this.ready; } catch (err) { return this.#syncWithoutDatabase(err); }
    // Already syncing (maybe stuck on a request that will time out): run once more right after.
    if (this.running) return (this.queued ??= this.running.then(() => { this.queued = null; return this.sync(); }));
    this.running = navigator.locks.request(`potluck-sync:${this.uid}`, { ifAvailable: true }, async (lock) => {
      if (!lock) return this.status;
      this.#setStatus({ state: 'syncing' });
      try {
        await this.#push();
        await this.#reconcile();
        await this.#pull();
        await this.#push(); // anything written meanwhile
        await this.#refreshGuis();
        const lastSync = Date.now();
        localStorage.setItem(`potluck:lastSync:${this.uid}`, String(lastSync));
        this.#setStatus({ state: 'synced', lastSync, message: '' });
      } catch (err) {
        if (!isOffline(err)) console.error('[potluck] sync failed', err);
        this.#setStatus({ state: isOffline(err) ? 'offline' : 'error', message: err.message });
      }
      this.#setStatus({ pending: await this.#pendingCount() });
      this.channel.postMessage({ type: 'synced', status: this.status });
      return this.status;
    }).finally(() => { this.running = null; });
    return this.running;
  }

  // This browser couldn't open the device database (storage blocked, say): keep describe() and the apps
  // fresh so the site still works online, with reads and writes going straight to the server.
  async #syncWithoutDatabase(err) {
    try {
      const info = await this.rpc('describe');
      if (info?.me) {
        const changed = JSON.stringify(info) !== JSON.stringify(this.info);
        localStorage.setItem(this.infoKey, JSON.stringify(info));
        this.info = info;
        if (changed) for (const fn of this.infoListeners) fn(info);
      }
      this.#setStatus({ state: 'error', message: `This browser can't keep an offline copy, so Potluck works online only here (${err.message}).` });
    } catch (e) {
      this.#setStatus({ state: isOffline(e) ? 'offline' : 'error', message: e.message });
    }
    return this.status;
  }

  // Replay the outbox in order. Stops at the first network failure; a refused write is dropped, undone
  // on the device (by fetching those rows as the server has them) and reported.
  async #push() {
    for (;;) {
      const { rows: [entry] } = await this.pg.query('select * from _potluck.outbox order by n limit 1');
      if (!entry) return;
      if (entry.method === 'revert') {
        await this.#refetch(entry.t, entry.ids);
      } else {
        try {
          await this.rpc(entry.method, entry.args);
        } catch (err) {
          if (isOffline(err)) throw err;
          const gone = entry.method === 'delete_row' && /not found/.test(err.message)
            && !(await this.rpc('sync_table', { table_name: entry.t, ids: entry.ids })).rows.length;
          if (!gone) {
            this.#problem(`A change to ${entry.t} couldn't be saved and was undone: ${err.message}`);
            await this.pg.query(`insert into _potluck.outbox (method, args, t, ids) values ('revert', '{}', $1, $2)`, [entry.t, entry.ids]);
          }
        }
      }
      await this.pg.query('delete from _potluck.outbox where n = $1', [entry.n]);
      this.#setStatus({ pending: await this.#pendingCount() });
    }
  }

  #problem(message) {
    const problems = [{ at: Date.now(), message }, ...this.status.problems].slice(0, 10);
    this.#setStatus({ problems });
    for (const fn of this.problemListeners ?? []) fn(message);
  }
  onProblem(fn) { (this.problemListeners ??= new Set()).add(fn); return () => this.problemListeners.delete(fn); }

  // Rows as the server has them now (missing ids were deleted).
  async #refetch(table, ids) {
    if (!this.columns.has(table)) return;
    const { rows } = await this.rpc('sync_table', { table_name: table, ids }, { timeout: 30000 });
    const found = new Set(rows.map((r) => r.id));
    await this.#apply([...rows.map((r) => ({ t: table, id: r.id, row: r })),
      ...ids.filter((id) => !found.has(id)).map((id) => ({ t: table, id, row: null }))], { skipPending: false });
  }

  // describe(): keep it for the shell and apps, and make every table on the device match its columns.
  async #reconcile() {
    const info = await this.rpc('describe');
    if (!info?.me) throw new Error('This account is not a Potluck member any more');
    const changedInfo = JSON.stringify(info) !== JSON.stringify(this.info);
    localStorage.setItem(this.infoKey, JSON.stringify(info));
    this.info = info;
    const firstSync = (await this.#meta('cursor')) === null;
    const wanted = new Map(info.tables.map((t) => [t.table, t.columns]));
    for (const [name, columns] of wanted) {
      const sig = columns.map((c) => `${c.name} ${c.type}`).join(', ');
      const { rows } = await this.pg.query('select sig from _potluck.tables where name = $1', [name]);
      if (rows[0]?.sig === sig) continue;
      // New table, or its columns changed: rebuild it and fetch all its rows (on the first sync the pull
      // brings everything anyway). Writes still waiting for this table are applied again on top.
      const defs = columns.map((c) => `${qi(c.name)} ${TYPES.has(c.type) ? c.type : 'text'}${c.name === 'id' ? ' primary key' : ''}`);
      await this.#marked(name, () => this.pg.transaction(async (tx) => {
        await tx.exec(`create schema if not exists ${qi(name.split('.')[0])}; drop table if exists ${fq(name)}; create table ${fq(name)} (${defs.join(', ')});`);
        // Until its rows have arrived, the stored shape is blank, so a failed fetch is retried next sync.
        await tx.query('insert into _potluck.tables values ($1, $2, $3) on conflict (name) do update set sig = excluded.sig, cols = excluded.cols',
          [name, firstSync ? sig : '', JSON.stringify(columns.map((c) => c.name))]);
      }));
      this.columns.set(name, columns.map((c) => c.name));
      if (!firstSync) {
        const { rows: all } = await this.rpc('sync_table', { table_name: name }, { timeout: 30000 });
        await this.#apply(all.map((r) => ({ t: name, id: r.id, row: r })), { skipPending: false });
        await this.#marked(name, () => this.#replayOutbox(name));
        await this.pg.query('update _potluck.tables set sig = $2 where name = $1', [name, sig]);
      }
    }
    for (const name of [...this.columns.keys()].filter((n) => !wanted.has(n))) {
      await this.#marked(name, () => this.pg.exec(`drop table if exists ${fq(name)}`));
      await this.pg.query('delete from _potluck.tables where name = $1', [name]);
      this.columns.delete(name);
    }
    if (changedInfo) for (const fn of this.infoListeners) fn(info);
  }

  // Re-apply waiting writes to a table that was just rebuilt from the server's copy.
  async #replayOutbox(table) {
    const { rows } = await this.pg.query(`select * from _potluck.outbox where t = $1 and method <> 'revert' order by n`, [table]);
    for (const e of rows) {
      const cols = this.columns.get(table);
      const keep = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => cols.includes(k)));
      if (e.method === 'insert_row' || e.method === 'insert_rows') {
        const list = (e.method === 'insert_row' ? [e.args.data] : e.args.rows).map((r) => keep({ ...r, owned_by: this.uid, created_at: e.created_at, updated_at: e.created_at }));
        await this.pg.query(`insert into ${fq(table)} select * from jsonb_populate_recordset(null::${fq(table)}, $1) on conflict (id) do nothing`, [JSON.stringify(list)]);
      } else if (e.method === 'update_row') {
        const data = keep(e.args.data);
        const keys = Object.keys(data).map(qi).join(', ');
        if (keys) await this.pg.query(`update ${fq(table)} set (${keys}) = (select ${keys} from jsonb_populate_record(null::${fq(table)}, $1)) where id = $2`, [JSON.stringify(data), e.args.id]);
      } else if (e.method === 'delete_row') {
        await this.pg.query(`delete from ${fq(table)} where id = $1`, [e.args.id]);
      }
    }
  }

  async #pull() {
    let cursor = Number(await this.#meta('cursor')) || 0;
    for (;;) {
      const res = await this.rpc('sync_pull', { since: cursor, max_changes: 1000 }, { timeout: 30000 });
      // Nothing new (the usual case): skip the write, which apps' queries would otherwise wait behind.
      const users = JSON.stringify(res.users ?? null);
      const usersKey = `potluck:users:${this.uid}`;
      if (res.changes.length || res.seq !== cursor || users !== localStorage.getItem(usersKey)) {
        // The member list only when it's different: writing it makes every kept result that names a member outdated.
        await this.#apply(res.changes, { skipPending: true, users: users === localStorage.getItem(usersKey) ? null : res.users, cursor: res.seq });
        localStorage.setItem(usersKey, users);
      }
      cursor = res.seq;
      if (!res.more) return;
    }
  }

  // Apply server rows ({t, id, row|null}) in one transaction, then tell subscribers. Rows with writes
  // still waiting in the outbox are left alone (skipPending): the device's version is newer, and the
  // server's will arrive once those writes are sent.
  async #apply(changes, { skipPending, users = null, cursor = null }) {
    const events = new Map();
    const touched = [...new Set(changes.map((c) => c.t)), ...(users ? ['app.users'] : [])];
    const mark = () => touched.forEach((t) => this.#touch(t));
    mark();
    try { await this.pg.transaction(async (tx) => {
      let pending = new Set();
      if (skipPending) {
        const { rows } = await tx.query('select t, ids from _potluck.outbox');
        pending = new Set(rows.flatMap((r) => r.ids.map((id) => `${r.t}:${id}`)));
      }
      const byTable = new Map();
      for (const c of changes) {
        if (!this.columns.has(c.t) || pending.has(`${c.t}:${c.id}`)) continue;
        if (!byTable.has(c.t)) byTable.set(c.t, new Map());
        byTable.get(c.t).set(c.id, c.row);
      }
      for (const [table, rows] of byTable) {
        const cols = this.columns.get(table).filter((c) => c !== 'id').map(qi);
        const ids = [...rows.keys()];
        const { rows: before } = await tx.query(`select to_jsonb(t) as r from ${fq(table)} t where t.id = any($1)`, [ids]);
        const old = new Map(before.map((b) => [b.r.id, b.r]));
        const upserts = [...rows.values()].filter(Boolean);
        const deletes = ids.filter((id) => !rows.get(id));
        if (upserts.length) {
          await tx.query(`insert into ${fq(table)} select * from jsonb_populate_recordset(null::${fq(table)}, $1)
            on conflict (id) do update set (${cols.join(', ')}) = (${cols.map((c) => `excluded.${c}`).join(', ')})`, [JSON.stringify(upserts)]);
        }
        if (deletes.length) await tx.query(`delete from ${fq(table)} where id = any($1)`, [deletes]);
        const list = [];
        for (const [id, row] of rows) {
          if (row) list.push({ event: old.has(id) ? 'UPDATE' : 'INSERT', new: row, old: old.get(id) ?? {} });
          else if (old.has(id)) list.push({ event: 'DELETE', new: {}, old: old.get(id) });
        }
        if (list.length) events.set(table, list);
      }
      if (users) {
        await tx.query('delete from app.users');
        await tx.query('insert into app.users select * from jsonb_populate_recordset(null::app.users, $1)', [JSON.stringify(users)]);
      }
      if (cursor !== null) await this.#setMeta(tx, 'cursor', cursor);
    }); } finally { mark(); }
    for (const [table, list] of events) this.#dispatch(table, list, true);
  }

  // ---------- apps (GUIs) ----------

  #guiKey(id) { return new URL(`potluck-cache/${this.uid}/gui/${encodeURIComponent(id)}`, location.href).href; }
  async #guiCache() { return caches.open(`potluck-guis-${this.uid}`); }

  // The app as kept on this device: {id, version, doc, ...metadata}, or null.
  async gui(id) {
    const hit = await (await this.#guiCache()).match(this.#guiKey(id));
    return hit ? hit.json() : null;
  }

  // Download an app (and the scripts and styles it loads from CDNs) and keep it.
  async fetchGui(id) {
    const g = await this.rpc('get_gui', { id }, { timeout: 30000 });
    if (!g) throw new Error('App not found');
    const { code, ...meta } = g;
    const { doc, complete } = await prepareDoc(code);
    const kept = { ...meta, doc, complete, tried: Date.now() };
    await (await this.#guiCache()).put(this.#guiKey(id), new Response(JSON.stringify(kept), { headers: { 'Content-Type': 'application/json' } }));
    return kept;
  }

  // The saved screen of an app that asked for one (db.keepScreen): {version, path, html, scroll}. It's only
  // shown for the version and the place inside the app it was made from.
  async #screenCache() { return caches.open(`potluck-screens-${this.uid}`); }
  async screen(id, version, path) {
    const kept = await (await (await this.#screenCache()).match(this.#guiKey(id)))?.json();
    return kept && kept.version === version && kept.path === path ? kept : null;
  }
  async keepScreen(id, screen) {
    const body = JSON.stringify(screen);
    if (this.wiped || body.length > KEEP_LENGTH) return;
    await (await this.#screenCache()).put(this.#guiKey(id), new Response(body, { headers: { 'Content-Type': 'application/json' } }));
  }

  // Keep every app's latest version; drop deleted ones. An app whose CDN files failed to download is
  // tried again after ten minutes.
  async #refreshGuis() {
    const cache = await this.#guiCache();
    const wanted = new Set((this.info?.guis ?? []).map((g) => this.#guiKey(g.id)));
    for (const req of await cache.keys()) if (!wanted.has(req.url)) await cache.delete(req);
    const screens = await this.#screenCache();
    for (const req of await screens.keys()) if (!wanted.has(req.url)) await screens.delete(req);
    for (const g of this.info?.guis ?? []) {
      const kept = await this.gui(g.id);
      if (kept && kept.version === g.version && (kept.complete || Date.now() - kept.tried < 600_000)) continue;
      try { await this.fetchGui(g.id); } catch (err) { if (isOffline(err)) throw err; console.warn('[potluck] could not keep app', g.id, err); }
    }
  }

  // ---------- leaving ----------

  // Delete everything this account keeps on the device.
  async wipe() {
    clearTimeout(this.soon);
    this.channel.close();
    try { await this.ready; await this.pg.close(); } catch {}
    await new Promise((ok) => { const r = indexedDB.deleteDatabase(`/pglite/potluck-${this.uid}`); r.onsuccess = r.onerror = r.onblocked = () => ok(); });
    this.wiped = true;
    await this.keeping;
    await caches.delete(this.#resultsName());
    await caches.delete(`potluck-screens-${this.uid}`);
    await caches.delete(`potluck-guis-${this.uid}`);
    await caches.delete(`potluck-files2-${this.uid}`);
    for (const k of Object.keys(localStorage)) if (k.startsWith('potluck:') && k.includes(this.uid)) localStorage.removeItem(k);
  }
}

// ---------- inlining an app's CDN files ----------

const ASSET_CACHE = 'potluck-assets';
const INLINE_BUDGET = 8 * 1024 * 1024; // per app, beyond which fonts and images stay remote

async function asset(url) {
  const cache = await caches.open(ASSET_CACHE);
  let res = await cache.match(url);
  if (!res) {
    res = await fetchWithTimeout(url, { mode: 'cors', credentials: 'omit' }, 20000);
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    await cache.put(url, res.clone());
  }
  return res;
}

const dataUrl = (blob) => new Promise((ok, fail) => {
  const r = new FileReader();
  r.onload = () => ok(r.result);
  r.onerror = () => fail(r.error);
  r.readAsDataURL(blob);
});

async function replaceAsync(text, re, fn) {
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(re)) { parts.push(text.slice(last, m.index), fn(...m)); last = m.index + m[0].length; }
  parts.push(text.slice(last));
  return (await Promise.all(parts)).join('');
}

// Inline <script src> and <link rel=stylesheet> from http(s) URLs: scripts as data: URLs (keeping
// attributes like defer and type), stylesheets as <style> with their fonts and images as data: URLs.
// Google Fonts' other-alphabet subsets stay remote. `complete` is false when a file couldn't be fetched
// (it is left as it was).
export async function prepareDoc(code) {
  let complete = true;
  const budget = { left: INLINE_BUDGET };
  const strip = (attrs) => attrs.replace(/\s(integrity|crossorigin)(\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/gi, '');
  let doc = await replaceAsync(code, /<script\b([^>]*?)\ssrc\s*=\s*(["'])(https?:\/\/[^"']+)\2([^>]*)>(\s*)<\/script>/gi, async (all, pre, q, url, post) => {
    try {
      const res = await asset(url);
      const src = await dataUrl(new Blob([await res.arrayBuffer()], { type: 'text/javascript' }));
      return `<script${strip(pre)} src="${src}"${strip(post)}></script>`;
    } catch (err) { complete = false; console.warn('[potluck] kept remote', url, err.message); return all; }
  });
  doc = await replaceAsync(doc, /<link\b[^>]*>/gi, async (tag) => {
    if (!/\srel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
    const url = tag.match(/\shref\s*=\s*(["'])(https?:\/\/[^"']+)\1/i)?.[2];
    if (!url) return tag;
    const media = tag.match(/\smedia\s*=\s*(["'])([^"']*)\1/i)?.[2];
    try {
      const res = await asset(url);
      const css = await inlineCss(await res.text(), url, budget);
      return `<style${media ? ` media="${media}"` : ''}>${css.replace(/<\/style/gi, '<\\/style')}</style>`;
    } catch (err) { complete = false; console.warn('[potluck] kept remote', url, err.message); return tag; }
  });
  return { doc, complete };
}

const KEEP_SUBSETS = new Set(['latin', 'latin-ext']);
async function inlineCss(css, base, budget) {
  // Google Fonts marks each @font-face with its subset: /* cyrillic */ @font-face {...}
  return replaceAsync(css, /(\/\*\s*([\w-]+)\s*\*\/\s*)?(@font-face\s*\{[^}]*\})|url\(\s*(["']?)[^"')]+\4\s*\)/g,
    async (all, comment, subset, face) => {
      if (face) {
        if (subset && !KEEP_SUBSETS.has(subset)) return absoluteUrls(all, base);
        return (comment || '') + await inlineUrls(face, base, budget);
      }
      return inlineUrls(all, base, budget);
    });
}
async function inlineUrls(css, base, budget) {
  return replaceAsync(css, /url\(\s*(["']?)([^"')]+)\1\s*\)/g,
    async (all, q, ref) => {
      if (/^(data:|#)/.test(ref)) return all;
      const url = new URL(ref, base).href;
      if (budget.left <= 0) return `url("${url}")`;
      try {
        const blob = await (await asset(url)).blob();
        budget.left -= blob.size;
        return `url("${await dataUrl(blob)}")`;
      } catch { return `url("${url}")`; }
    });
}
const absoluteUrls = (css, base) => css.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (all, q, ref) => (/^(data:|#)/.test(ref) ? all : `url("${new URL(ref, base).href}")`));
