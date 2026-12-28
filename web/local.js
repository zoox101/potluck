// The device copy of Potluck, so the site opens at once and works with no connection, a bad one, or a
// Wi-Fi network that looks connected but isn't.
//
//  * Every member table's rows are kept as plain objects in IndexedDB, one record a row, and a table is read
//    into memory when an app first asks for it. There is no database engine on the device: apps ask for rows
//    (filtered, sorted, the newest per key) and SQL runs on the server.
//  * Writes change the device copy at once and wait in an outbox. Syncing replays them, oldest first,
//    through the API functions, so the server still decides who may change what. A write the server refuses
//    is undone on the device and reported.
//  * Syncing then pulls every row changed since the last sync (sync_pull) and keeps app code and the
//    describe() result. It runs whenever a connection seems to work; every request has a short timeout,
//    and nothing on screen waits for it.
//  * iOS cuts storage off when it suspends the site, and later calls on the same connection fail. So every
//    step opens a new connection and tries again; if storage still doesn't work, reads and writes go
//    straight to the server until it does.
//  * Apps are kept in the Cache API with their CDN scripts and stylesheets inlined (an app's sandboxed
//    iframe is out of the service worker's reach, so those files couldn't be served offline otherwise).
const TABLE_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const SYSTEM = ['id', 'owned_by', 'created_at', 'updated_at'];
const BULK = 50; // more changes than this to one table in one sync: subscribers get one 'SYNC' event instead
const KEEP_RESULTS = 100, KEEP_LENGTH = 4_000_000; // results of SQL kept for offline: how many, and characters of JSON each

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

const done = (request) => new Promise((ok, fail) => { request.onsuccess = () => ok(request.result); request.onerror = () => fail(request.error); });
const inTime = (promise, ms, what) => new Promise((ok, fail) => {
  const timer = setTimeout(() => fail(new DOMException(`${what} took too long`, 'TimeoutError')), ms);
  promise.then((v) => { clearTimeout(timer); ok(v); }, (e) => { clearTimeout(timer); fail(e); });
});
const isStorageError = (err) => err instanceof DOMException;
const wholeTable = (table) => IDBKeyRange.bound([table], [table, []]); // keys are [table, id]
const list = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

// Rows as an app asked for them. where: {column: value, or a list of values}; latest: a column or columns, to keep
// only the newest row for each value; startsWith: {column: text, or a list of texts}; sort: a column or columns, '-column' for descending, empty values last;
// limit: at most this many.
export function select(rows, { where, startsWith, latest, sort, limit } = {}) {
  let out = rows;
  for (const [column, want] of Object.entries(startsWith ?? {})) {
    const starts = list(want).map(String);
    out = out.filter((r) => typeof r[column] === 'string' && starts.some((s) => r[column].startsWith(s)));
  }
  for (const [column, want] of Object.entries(where ?? {})) {
    const wanted = new Set((Array.isArray(want) ? want : [want]).map((v) => v ?? null));
    out = out.filter((r) => wanted.has(r[column] ?? null));
  }
  if (latest) {
    const columns = list(latest), newest = new Map();
    for (const r of out) {
      const key = JSON.stringify(columns.map((c) => r[c] ?? null)), other = newest.get(key);
      if (!other || r.id > other.id) newest.set(key, r);
    }
    out = [...newest.values()];
  }
  const order = [...list(sort), 'id'].map((s) => (s[0] === '-' ? [s.slice(1), -1] : [s, 1]));
  out = [...out].sort((a, b) => {
    for (const [c, way] of order) {
      const x = a[c] ?? null, y = b[c] ?? null;
      if (x === y) continue;
      if (x === null) return 1;
      if (y === null) return -1;
      if (x < y) return -way;
      if (x > y) return way;
    }
    return 0;
  });
  return limit === undefined ? out : out.slice(0, limit);
}

// describe() with a feedback note written on this device put in (or put in again: the server may not have it yet).
function withNote(info, { method, args }) {
  for (const g of info?.guis ?? []) {
    const list = g.feedback ?? [];
    if (method === 'update_feedback') g.feedback = list.map((n) => (n.id === args.id ? { ...n, done: args.done } : n));
    else if (g.id === args.gui_id && !list.some((n) => n.id === args.id)) {
      g.feedback = [{ id: args.id, note: args.note, by: info.me, at: new Date().toISOString(), done: false, path: args.path, version: args.version }, ...list];
    }
  }
  return info;
}

export class Store {
  // rpc(fn, args, {timeout}) calls the API, throwing errors marked `offline` for network failures.
  constructor({ uid, rpc }) {
    this.uid = uid;
    this.rpc = rpc;
    this.failed = null; // why storage doesn't work, while it doesn't
    this.tables = new Map(); // table -> Map(id -> row), for the tables read so far
    this.loading = new Map(); // table -> Promise of that, while it's being read
    this.outdated = new Set(); // tables that changed in storage while being read
    this.listeners = new Map(); // table -> Set(fn)
    this.statusListeners = new Set();
    this.infoListeners = new Set();
    this.infoKey = `potluck:describe:${uid}`;
    this.usersKey = `potluck:users:${uid}`;
    this.homeKey = `potluck:home:${uid}`; // a home screen not sent yet
    try { this.info = JSON.parse(localStorage.getItem(this.infoKey)); } catch { this.info = null; }
    this.#loadUsers();
    this.status = { state: 'idle', pending: 0, lastSync: Number(localStorage.getItem(`potluck:lastSync:${uid}`)) || null, problems: [] };
    this.channel = new BroadcastChannel(`potluck:${uid}`);
    this.channel.onmessage = ({ data }) => { // from the site's other tabs
      if (data.type === 'change') { this.tables.delete(data.table); this.outdated.add(data.table); this.#dispatch(data.table, data.payloads, false); }
      if (data.type === 'synced') { this.full = true; this.#loadInfo(); this.#loadUsers(); this.#setStatus({ ...data.status, state: this.status.state === 'syncing' ? 'syncing' : data.status.state }); }
    };
    this.started = this.#start();
    this.#forgetOldCopy();
  }

  // The person's home screen: a change shows here at once and is sent when there's a connection.
  get home() {
    try { return JSON.parse(localStorage.getItem(this.homeKey)) ?? this.info?.home_screen ?? null; } catch { return this.info?.home_screen ?? null; }
  }
  saveHome(home) { localStorage.setItem(this.homeKey, JSON.stringify(home)); this.syncSoon(); }
  async #sendHome() {
    const waiting = localStorage.getItem(this.homeKey);
    if (!waiting) return;
    try { this.info.home_screen = await this.rpc('arrange_home', { home: JSON.parse(waiting) }); } catch (err) {
      if (isOffline(err)) throw err;
      console.warn('[potluck] home screen not kept', err);
    }
    if (localStorage.getItem(this.homeKey) === waiting) localStorage.removeItem(this.homeKey); else this.syncSoon();
  }

  // Notes on apps: shown here at once, and sent from the outbox like any write.
  addFeedback(gui_id, note) { return this.#note('add_feedback', { gui_id, ...note, id: newId() }); }
  tickFeedback(id, done) { return this.#note('update_feedback', { id, done }); }
  async #note(method, args) {
    try {
      await this.#write(async (tx) => { tx.objectStore('outbox').add({ method, args, t: 'feedback', ids: [] }); });
      this.#setStatus({ pending: this.status.pending + 1 });
    } catch (err) {
      if (!isStorageError(err)) throw err;
      await this.rpc(method, args);
    }
    this.#keepInfo(withNote(structuredClone(this.info), { method, args }));
    this.syncSoon();
  }

  // Has every table been downloaded to this device once, and is anything waiting to be sent?
  #start() {
    return this.#read(async (tx) => {
      const [full, pending] = await Promise.all([done(tx.objectStore('meta').get('full')), done(tx.objectStore('outbox').count())]);
      this.full = !!full;
      if (pending) this.#setStatus({ pending });
    }).catch(() => {});
  }

  // Until December 2026 the device copy was a Postgres database. This can go in 2027.
  #forgetOldCopy() {
    indexedDB.deleteDatabase(`/pglite/potluck-${this.uid}`);
    for (const k of Object.keys(localStorage)) if (k.startsWith(`potluck:mark:${this.uid}:`)) localStorage.removeItem(k);
    caches.delete(`potluck-screens-${this.uid}`).catch(() => {});
    caches.open('potluck-cdn').then(async (c) => { for (const r of await c.keys()) if (r.url.includes('/pglite@')) await c.delete(r); }).catch(() => {});
  }

  // ---------- storage ----------

  #connect() {
    return (this.connection ??= inTime(new Promise((ok, fail) => {
      const request = indexedDB.open(`potluck-${this.uid}`, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('rows'); // [table, id] -> row
        request.result.createObjectStore('meta'); // cursor, full, tables
        request.result.createObjectStore('outbox', { autoIncrement: true }); // {method, args, t, ids}
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        db.onclose = () => { this.connection = null; };
        ok(db);
      };
      request.onerror = () => fail(request.error);
    }), 5000, 'Opening storage'));
  }

  #read(work) { return this.#transaction('readonly', work); }
  #write(work) { return this.#transaction('readwrite', work); }

  // Run work(tx) in one transaction: all of it is stored, or none. After a storage failure, once more on a new
  // connection (repeating a write is harmless: rows are put by id, and the server takes a repeated insert).
  async #transaction(mode, work) {
    for (let again = false; ; again = true) {
      let db;
      try {
        db = await this.#connect();
        const out = await inTime(new Promise((ok, fail) => {
          const tx = db.transaction(['rows', 'meta', 'outbox'], mode);
          let result, problem;
          tx.oncomplete = () => ok(result);
          tx.onabort = () => fail(problem ?? tx.error ?? new DOMException('Storage was interrupted', 'AbortError'));
          work(tx).then((v) => { result = v; }, (err) => { problem = err; try { tx.abort(); } catch {} fail(err); });
        }), 10000, 'Storage');
        this.failed = null;
        return out;
      } catch (err) {
        if (!isStorageError(err)) throw err;
        this.connection = null;
        try { db?.close(); } catch {}
        if (!again) continue;
        console.warn('[potluck] storage failed', err);
        this.failed = err;
        throw err;
      }
    }
  }

  // ---------- what apps call ----------

  // describe() as last synced (the device has no other source for it).
  describe() { return this.info && { me: this.info.me, tables: this.info.tables, guis: this.info.guis, help: this.info.help }; }
  users() { return this.members; }

  // Rows of a table as plain objects, each with its owner's username as _by.
  async rows(table, options) {
    const all = await this.#table(table);
    const found = select([...all.values()].map((r) => this.#named(r)), options);
    // Only the columns asked for: a page on a phone feels every kilobyte copied to it.
    const columns = options?.columns && ['id', ...list(options.columns)];
    const value = (row, column) => column.split('.').reduce((v, part) => v?.[part], row) ?? null; // 'photos.0': into jsonb
    return columns ? found.map((r) => Object.fromEntries(columns.map((c) => [c, value(r, c)]))) : found;
  }

  // Many at once, all from the same moment: {name: [table, options]} -> {name: rows}.
  async rowsOf(wanted) {
    const names = Object.keys(wanted);
    await Promise.all(names.map((n) => this.#table(wanted[n][0])));
    const got = await Promise.all(names.map((n) => this.rows(...wanted[n])));
    return Object.fromEntries(names.map((n, i) => [n, got[i]]));
  }

  // An app opens: start reading the tables it asked for last time, before it has loaded and asks again.
  warm(app) {
    for (const table of this.#uses()[app] ?? []) if (this.#columns(table)) this.#table(table).catch(() => {});
  }
  // The first thing an app asked for since it opened.
  used(app, tables) {
    const uses = this.#uses(), now = [...new Set(tables)].filter((t) => TABLE_RE.test(t)).sort();
    if (JSON.stringify(uses[app]) === JSON.stringify(now)) return;
    try { localStorage.setItem(`potluck:uses:${this.uid}`, JSON.stringify({ ...uses, [app]: now })); } catch {}
  }
  #uses() { try { return JSON.parse(localStorage.getItem(`potluck:uses:${this.uid}`)) ?? {}; } catch { return {}; } }

  // One SELECT, run on the server. Without a connection: its last result on this device, if there is one.
  // `gui`: the app asking, whose approved tables are all the server lets it read.
  async query(sql, gui = null) {
    const text = String(sql ?? '').trim().replace(/[;\s]+$/, ''), kept = `${gui ?? ''}\n${text}`;
    if (this.status.pending) await this.sync(); // so it sees what was just written here
    try {
      const rows = await this.rpc('query', { sql: text, gui });
      this.#keepResult(kept, rows).catch(() => {});
      return rows;
    } catch (err) {
      if (!isOffline(err)) throw err;
      const last = await this.#keptResult(kept).catch(() => null);
      if (last) return last.rows;
      throw err;
    }
  }
  // The same for other answers worth having offline (connectors'): kept under any text.
  keepResult(text, data) { return this.#keepResult(text, data).catch(() => {}); }
  async keptResult(text) { return (await this.#keptResult(text).catch(() => null))?.rows ?? null; }
  #resultsName() { return `potluck-results-${this.uid}`; }
  async #resultKey(text) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return new URL(`potluck-cache/${this.uid}/result/${hex}`, location.href).href;
  }
  async #keptResult(text) {
    const kept = await (await (await caches.open(this.#resultsName())).match(await this.#resultKey(text)))?.json();
    return kept?.text === text ? kept : null;
  }
  async #keepResult(text, rows) {
    const body = JSON.stringify({ text, rows });
    if (this.wiped || body.length > KEEP_LENGTH) return;
    const cache = await caches.open(this.#resultsName());
    await cache.put(await this.#resultKey(text), new Response(body, { headers: { 'Content-Type': 'application/json' } }));
    const keys = await cache.keys(); // oldest first
    for (const key of keys.slice(0, Math.max(0, keys.length - KEEP_RESULTS))) await cache.delete(key);
  }

  // The table in memory: Map(id -> row).
  async #table(table) {
    if (this.tables.has(table)) return this.tables.get(table);
    if (!TABLE_RE.test(table)) throw new Error(`Unknown table "${table}" (expected owner.table)`);
    if (!this.loading.has(table)) this.loading.set(table, this.#load(table).finally(() => this.loading.delete(table)));
    return this.loading.get(table);
  }
  async #load(table) {
    const read = () => { this.outdated.delete(table); return this.#read((tx) => done(tx.objectStore('rows').getAll(wholeTable(table)))); };
    let reading = read(); // at once: the device nearly always has everything
    reading.catch(() => {});
    await this.started;
    if (!this.full && !this.failed) await this.sync();
    if (!this.#columns(table)) { await this.sync(); this.#mustExist(table); }
    if (!this.full && !this.failed) throw offlineError("Potluck hasn't finished downloading to this device. Connect to the internet and try again.");
    let rows;
    try {
      rows = await reading;
      while (this.outdated.has(table)) rows = await read();
    } catch (err) {
      if (!isStorageError(err)) throw err;
      ({ rows } = await this.rpc('sync_table', { table_name: table }, { timeout: 30000 }));
    }
    const all = new Map(rows.map((r) => [r.id, r]));
    this.tables.set(table, all);
    return all;
  }

  #columns(table) { return this.info?.tables?.find((t) => t.table === table)?.columns; }
  #mustExist(table) {
    const columns = this.#columns(table);
    if (!columns) throw new Error(`There is no table ${table}`);
    return columns;
  }

  // An app's values, checked and made what the server will make of them.
  #clean(data, columns, isNew) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.keys(data).length) throw new Error('data must be a non-empty object');
    const out = {};
    for (const [k, v] of Object.entries(data)) {
      const column = columns.find((c) => c.name === k);
      if (SYSTEM.includes(k) && !(isNew && k === 'id')) throw new Error('id, owned_by, created_at and updated_at are set automatically (a table\'s owner reassigns rows with set_row_owner)');
      if (!column) throw new Error(`column "${k}" does not exist`);
      out[k] = v ?? null;
      if (out[k] === null || column.type === 'jsonb') continue;
      if (['integer', 'bigint', 'numeric'].includes(column.type)) {
        out[k] = v === '' ? NaN : Number(v);
        if (!Number.isFinite(out[k]) || (column.type !== 'numeric' && !Number.isInteger(out[k]))) throw new Error(`${k} must be a ${column.type === 'numeric' ? '' : 'whole '}number, not "${v}"`);
      } else if (column.type === 'boolean') {
        if (!['true', 'false'].includes(String(v))) throw new Error(`${k} must be true or false, not "${v}"`);
        out[k] = String(v) === 'true';
      } else if (typeof v === 'object') out[k] = v instanceof Date ? v.toISOString() : JSON.stringify(v);
      else out[k] = String(v);
    }
    if ('id' in out && !(Number.isSafeInteger(out.id) && out.id > 0)) throw new Error('id must be a positive whole number');
    return out;
  }

  async insert(table, data) { return (await this.#insert(table, [data], 'insert_row'))[0]; }
  async insertRows(table, rows) { return (await this.#insert(table, rows, 'insert_rows')).length; }

  async #insert(table, rows, method) {
    if (!Array.isArray(rows)) throw new Error('rows must be an array of objects');
    const all = await this.#table(table), columns = this.#mustExist(table);
    const now = new Date().toISOString();
    const sent = rows.map((r) => { const clean = this.#clean(r, columns, true); return { ...clean, id: clean.id ?? newId() }; });
    for (const r of sent) if (all.has(r.id)) throw new Error(`Row ${r.id} of ${table} already exists`);
    const blank = Object.fromEntries(columns.map((c) => [c.name, null]));
    const made = sent.map((r) => ({ ...blank, ...r, owned_by: this.uid, created_at: now, updated_at: now }));
    await this.#save(all, table, method, method === 'insert_row' ? { table_name: table, data: sent[0] } : { table_name: table, rows: sent }, made, []);
    this.#changed(table, made.map((r) => ({ event: 'INSERT', new: r, old: {} })));
    return made.map((r) => this.#named(r));
  }

  // A row this member may change: their own, or any row of a table its owner shared for editing.
  #ownRow(all, table, id) {
    const row = all.get(Number(id));
    const shared = !!this.info?.tables?.find((t) => t.table === table)?.shared;
    if (!row || !(shared || row.owned_by === this.uid)) throw new Error(`Row ${id} of ${table} not found, or not yours`);
    return row;
  }

  async update(table, id, data) {
    const all = await this.#table(table); // from here to #save's own memory nothing waits, so quick edits add up
    const old = this.#ownRow(all, table, id);
    const clean = this.#clean(data, this.#mustExist(table), false);
    const row = { ...old, ...clean, updated_at: new Date().toISOString() };
    await this.#save(all, table, 'update_row', { table_name: table, id: old.id, data: clean }, [row], []);
    this.#changed(table, [{ event: 'UPDATE', new: row, old }]);
    return this.#named(row);
  }

  async remove(table, id) {
    const all = await this.#table(table);
    const old = this.#ownRow(all, table, id);
    await this.#save(all, table, 'delete_row', { table_name: table, id: old.id }, [], [old.id]);
    this.#changed(table, [{ event: 'DELETE', new: {}, old }]);
    return this.#named(old);
  }

  // One write: into memory (so the next read has it, whatever storage is doing), then stored with its outbox
  // entry. If this device can't store it, it goes straight to the server.
  async #save(all, table, method, args, puts, deletes) {
    const before = [...puts.map((r) => r.id), ...deletes].map((id) => [id, all.get(id)]);
    this.#remember(all, puts, deletes);
    try {
      await this.#write(async (tx) => {
        const rows = tx.objectStore('rows');
        for (const r of puts) rows.put(r, [table, r.id]);
        for (const id of deletes) rows.delete([table, id]);
        tx.objectStore('outbox').add({ method, args, t: table, ids: before.map(([id]) => id) });
      });
      this.#setStatus({ pending: this.status.pending + 1 });
    } catch (err) {
      try {
        if (!isStorageError(err)) throw err;
        await this.rpc(method, args);
      } catch (refused) {
        for (const [id, row] of before) row ? all.set(id, row) : all.delete(id);
        throw refused;
      }
    }
  }
  #remember(all, puts, deletes) {
    for (const r of puts) all.set(r.id, r);
    for (const id of deletes) all.delete(id);
  }
  #named(row) { return { ...row, _by: this.names.get(row.owned_by) ?? null }; }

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
    this.syncSoon();
  }
  #dispatch(table, payloads, broadcast) {
    if (!payloads.length) return;
    const events = payloads.length > BULK ? [{ event: 'SYNC', new: null, old: null }] : payloads;
    for (const fn of this.listeners.get(table) ?? []) for (const p of events) { try { fn(p); } catch (err) { console.error(err); } }
    if (broadcast) this.channel.postMessage({ type: 'change', table, payloads: events });
  }
  #setStatus(patch) {
    this.status = { ...this.status, ...patch };
    for (const fn of this.statusListeners) fn(this.status);
  }
  #loadInfo() {
    try { this.info = JSON.parse(localStorage.getItem(this.infoKey)) ?? this.info; } catch {}
    for (const fn of this.infoListeners) fn(this.info);
  }
  #loadUsers() {
    try { this.members = JSON.parse(localStorage.getItem(this.usersKey)) ?? []; } catch { this.members = []; }
    this.names = new Map(this.members.map((u) => [u.id, u.username]));
  }

  // ---------- sync ----------

  syncSoon(ms = 300) {
    clearTimeout(this.soon);
    this.soon = setTimeout(() => this.sync().catch(() => {}), ms);
  }

  // One round: send waiting writes, refresh describe() and tables whose columns changed, pull changes, refresh
  // apps. Only one tab syncs at a time; the others hear about it. Resolves with the status.
  async sync() {
    await this.started;
    if (this.full === undefined) await (this.started = this.#start()); // storage didn't work when the site opened
    // Already syncing (maybe stuck on a request that will time out): run once more right after.
    if (this.running) return (this.queued ??= this.running.then(() => { this.queued = null; return this.sync(); }));
    this.running = navigator.locks.request(`potluck-sync:${this.uid}`, { ifAvailable: true }, async (lock) => {
      if (!lock) return this.status;
      this.#setStatus({ state: 'syncing' });
      try {
        await this.#push();
        await this.#sendHome();
        await this.#reconcile();
        await this.#pull();
        await this.#push(); // anything written meanwhile
        await this.#refreshGuis();
        const lastSync = Date.now();
        localStorage.setItem(`potluck:lastSync:${this.uid}`, String(lastSync));
        this.#setStatus({ state: 'synced', lastSync, message: '', pending: await this.#pendingCount() });
      } catch (err) {
        if (isStorageError(err)) await this.#syncWithoutStorage(err);
        else {
          if (!isOffline(err)) console.error('[potluck] sync failed', err);
          this.#setStatus({ state: isOffline(err) ? 'offline' : 'error', message: err.message });
        }
      }
      this.channel.postMessage({ type: 'synced', status: this.status });
      return this.status;
    }).finally(() => { this.running = null; });
    return this.running;
  }
  #pendingCount() { return this.#read((tx) => done(tx.objectStore('outbox').count())); }

  // This device's storage doesn't work right now: keep describe() and the tables in use fresh from the server.
  // The next sync tries storage again.
  async #syncWithoutStorage(err) {
    try {
      this.#keepInfo(await this.rpc('describe'));
      for (const [table, loaded] of [...this.tables]) {
        const { rows } = await this.rpc('sync_table', { table_name: table }, { timeout: 30000 });
        const now = new Map(rows.map((r) => [r.id, r]));
        const was = JSON.stringify([...loaded.values()].sort((a, b) => a.id - b.id));
        this.tables.set(table, now);
        if (was !== JSON.stringify(rows)) this.#dispatch(table, [{ event: 'SYNC', new: null, old: null }], false);
      }
      this.#setStatus({ state: 'error', message: `This device's storage isn't working right now, so Potluck needs a connection until it does. It keeps trying (${err.message}).` });
    } catch (e) {
      this.#setStatus({ state: isOffline(e) ? 'offline' : 'error', message: e.message });
    }
  }

  // Replay the outbox in order. Stops at the first network failure; a refused write is dropped, undone
  // on the device (by fetching those rows as the server has them) and reported.
  async #push() {
    for (;;) {
      const [n, entry] = await this.#read(async (tx) => {
        const cursor = await done(tx.objectStore('outbox').openCursor());
        return cursor ? [cursor.key, cursor.value] : [];
      });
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
            await this.#write((tx) => done(tx.objectStore('outbox').add({ method: 'revert', args: {}, t: entry.t, ids: entry.ids })));
          }
        }
      }
      const pending = await this.#write(async (tx) => {
        await done(tx.objectStore('outbox').delete(n));
        return done(tx.objectStore('outbox').count());
      });
      this.#setStatus({ pending });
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
    if (!this.#columns(table)) return;
    const { rows } = await this.rpc('sync_table', { table_name: table, ids }, { timeout: 30000 });
    const found = new Set(rows.map((r) => r.id));
    await this.#apply([...rows.map((r) => ({ t: table, id: r.id, row: r })),
      ...ids.filter((id) => !found.has(id)).map((id) => ({ t: table, id, row: null }))], { skipPending: false });
  }

  #keepInfo(info) {
    if (!info?.me) throw new Error('This account is not a Potluck member any more');
    const text = JSON.stringify(info), changed = text !== JSON.stringify(this.info);
    localStorage.setItem(this.infoKey, text);
    this.info = info;
    if (changed) for (const fn of this.infoListeners) fn(info);
  }

  // describe(): keep it for the shell and apps, fetch tables whose columns changed (the server doesn't count
  // that as a change to their rows), and forget those dropped or no longer shared with this member.
  async #reconcile() {
    const info = await this.rpc('describe');
    for (const e of await this.#read((tx) => done(tx.objectStore('outbox').getAll()))) if (e.t === 'feedback') withNote(info, e);
    this.#keepInfo(info);
    const now = Object.fromEntries(info.tables.map((t) => [t.table, t.columns.map((c) => `${c.name} ${c.type}`).join(', ')]));
    const known = await this.#read((tx) => done(tx.objectStore('meta').get('tables')));
    const outdated = known && this.full ? Object.keys(now).filter((t) => now[t] !== known[t]) : [];
    for (const table of outdated) {
      const { rows } = await this.rpc('sync_table', { table_name: table }, { timeout: 30000 });
      const have = new Set(rows.map((r) => r.id));
      const old = await this.#read((tx) => done(tx.objectStore('rows').getAllKeys(wholeTable(table))));
      await this.#apply([...rows.map((r) => ({ t: table, id: r.id, row: r })),
        ...old.filter(([, id]) => !have.has(id)).map(([, id]) => ({ t: table, id, row: null }))], { skipPending: true });
    }
    const dropped = Object.keys(known ?? {}).filter((t) => !(t in now));
    if (!known || outdated.length || dropped.length) {
      await this.#write(async (tx) => {
        for (const t of dropped) tx.objectStore('rows').delete(wholeTable(t));
        tx.objectStore('meta').put(now, 'tables');
      });
      for (const t of dropped) this.tables.delete(t);
      if (dropped.length) await caches.delete(this.#resultsName()); // they may hold rows of a table no longer shared
    }
  }

  async #pull() {
    let cursor = await this.#read((tx) => done(tx.objectStore('meta').get('cursor'))) ?? 0;
    for (;;) {
      const res = await this.rpc('sync_pull', { since: cursor, max_changes: this.full ? 1000 : 5000 }, { timeout: 30000 });
      const users = JSON.stringify(res.users ?? []);
      if (users !== localStorage.getItem(this.usersKey)) { localStorage.setItem(this.usersKey, users); this.#loadUsers(); }
      if (res.changes.length || res.seq !== cursor || !this.full) await this.#apply(res.changes, { skipPending: true, cursor: res.seq, full: !res.more });
      cursor = res.seq;
      if (!res.more) { this.full = true; return; }
    }
  }

  // Store server rows ({t, id, row|null}) in one transaction, then tell subscribers. Rows with writes still
  // waiting in the outbox are left alone (skipPending): the device's version is newer, and the server's will
  // arrive once those writes are sent.
  async #apply(changes, { skipPending, cursor = null, full = false }) {
    const byTable = new Map();
    for (const c of changes) {
      if (!this.#columns(c.t)) continue;
      if (!byTable.has(c.t)) byTable.set(c.t, new Map());
      byTable.get(c.t).set(c.id, c.row);
    }
    const stored = await this.#write(async (tx) => {
      const store = tx.objectStore('rows');
      const pending = new Set();
      if (skipPending) for (const e of await done(tx.objectStore('outbox').getAll())) for (const id of e.ids) pending.add(`${e.t}:${id}`);
      const out = [];
      for (const [table, rows] of byTable) {
        const puts = [], deletes = [];
        for (const [id, row] of rows) if (!pending.has(`${table}:${id}`)) row ? puts.push(row) : deletes.push(id);
        // Few enough to report one by one: those need the row as it was.
        const events = puts.length + deletes.length > BULK ? null : await Promise.all(
          [...puts, ...deletes.map((id) => ({ id, gone: true }))].map(async (row) => [row, await done(store.get([table, row.id]))]));
        for (const r of puts) store.put(r, [table, r.id]);
        for (const id of deletes) store.delete([table, id]);
        out.push({ table, puts, deletes, events });
      }
      if (cursor !== null) tx.objectStore('meta').put(cursor, 'cursor');
      if (full) tx.objectStore('meta').put(true, 'full');
      return out;
    });
    for (const { table, puts, deletes, events } of stored) {
      const all = this.tables.get(table);
      if (all) this.#remember(all, puts, deletes);
      else if (this.loading.has(table)) this.outdated.add(table);
      this.#dispatch(table, events
        ? events.filter(([row, old]) => (row.gone ? old : JSON.stringify(row) !== JSON.stringify(old)))
          .map(([row, old]) => (row.gone ? { event: 'DELETE', new: {}, old } : { event: old ? 'UPDATE' : 'INSERT', new: row, old: old ?? {} }))
        : [{ event: 'SYNC', new: null, old: null }], true);
    }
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

  // Keep every app's latest version; drop deleted ones. An app whose CDN files failed to download is
  // tried again after ten minutes.
  async #refreshGuis() {
    const cache = await this.#guiCache();
    const wanted = new Set((this.info?.guis ?? []).map((g) => this.#guiKey(g.id)));
    for (const req of await cache.keys()) if (!wanted.has(req.url)) await cache.delete(req);
    for (const g of this.info?.guis ?? []) {
      const kept = await this.gui(g.id);
      if (kept && kept.version === g.version && (kept.complete || Date.now() - kept.tried < 600_000)) continue;
      try { await this.fetchGui(g.id); } catch (err) { if (isOffline(err)) throw err; console.warn('[potluck] could not keep app', g.id, err); }
    }
  }

  // ---------- leaving ----------

  // Delete everything this account keeps on the device.
  async wipe() {
    this.wiped = true;
    clearTimeout(this.soon);
    this.channel.close();
    (await this.connection?.catch(() => null))?.close();
    await new Promise((ok) => { const r = indexedDB.deleteDatabase(`potluck-${this.uid}`); r.onsuccess = r.onerror = r.onblocked = () => ok(); });
    for (const kind of ['results', 'guis', 'files2']) await caches.delete(`potluck-${kind}-${this.uid}`);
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
// Potluck's own component library (ui/) isn't inlined here: the shell adds the one it came with (app.js, withLibrary).
export const LIBRARY = /^https:\/\/zoox101\.github\.io\/potluck\/ui\/(\d+\.(?:js|css))$/;
export async function prepareDoc(code) {
  let complete = true;
  const budget = { left: INLINE_BUDGET };
  const strip = (attrs) => attrs.replace(/\s(integrity|crossorigin)(\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/gi, '');
  let doc = await replaceAsync(code, /<script\b([^>]*?)\ssrc\s*=\s*(["'])(https?:\/\/[^"']+)\2([^>]*)>(\s*)<\/script>/gi, async (all, pre, q, url, post) => {
    if (LIBRARY.test(url)) return all;
    try {
      const res = await asset(url);
      const src = await dataUrl(new Blob([await res.arrayBuffer()], { type: 'text/javascript' }));
      return `<script${strip(pre)} src="${src}"${strip(post)}></script>`;
    } catch (err) { complete = false; console.warn('[potluck] kept remote', url, err.message); return all; }
  });
  doc = await replaceAsync(doc, /<link\b[^>]*>/gi, async (tag) => {
    if (!/\srel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
    const url = tag.match(/\shref\s*=\s*(["'])(https?:\/\/[^"']+)\1/i)?.[2];
    if (!url || LIBRARY.test(url)) return tag;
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
