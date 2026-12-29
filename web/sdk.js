// Injected into every GUI. GUIs run in a sandboxed iframe and reach the database
// only through `window.db`, which forwards calls to the shell over postMessage.
// The shell answers from the device's copy of the tables (local.js), so all of this works offline, except SQL.
// Tells `record(event, what, detail)` which control was pressed or changed, and by what: 'touch', 'mouse', 'pen',
// 'keyboard', or 'code' when the page pressed it itself. Never what is typed. The shell runs it too, and it is
// put into every app as text, so it uses nothing from outside.
export function watchTaps(record) {
  const clean = (t) => (t ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const nameOf = (el) => {
    const field = /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || el.isContentEditable;
    return clean(el.getAttribute('aria-label')) || clean(el.getAttribute('title')) || (field
      ? clean([...(el.labels ?? [])].map((l) => [...l.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join(' ')).join(' ')) || clean(el.getAttribute('placeholder')) || clean(el.name)
      : clean(el.innerText)) || clean(el.dataset.a || el.id) || el.tagName.toLowerCase();
  };
  const at = (target) => target?.closest?.('button,a[href],summary,input,select,textarea,label,[contenteditable],[role=button],[role=link],[role=tab],[role=menuitem],[role=switch],[role=checkbox],[role=radio],[data-a],[data-action],[onclick]');
  addEventListener('click', (e) => {
    const el = at(e.target);
    if (!el || (el.tagName === 'LABEL' && el.control)) return; // the browser presses the label's control next
    const by = !e.isTrusted ? 'code' : e.detail === 0 ? 'keyboard' : e.pointerType || 'mouse';
    record('tap', nameOf(el), { by, ...(by === 'code' || by === 'keyboard' ? {} : { x: Math.round(e.clientX), y: Math.round(e.clientY), of: [innerWidth, innerHeight] }) });
  }, true);
  addEventListener('change', (e) => {
    const el = e.target;
    if (el.tagName === 'SELECT') record('change', nameOf(el), { to: clean(el.selectedOptions[0]?.text) });
    else if (el.type === 'checkbox' || el.type === 'radio') record('change', nameOf(el), { to: el.checked });
  }, true);
}

export const SDK = `<script>
(() => {
  let n = 0; const pending = {}; const subs = {};
  let syncStatus = null; const syncFns = new Set();
  const geo = {};
  addEventListener('message', (e) => {
    if (e.source !== parent) return;
    const m = e.data || {};
    if (m.type === 'reply' && pending[m.id]) {
      const p = pending[m.id]; delete pending[m.id];
      m.error ? p.reject(new Error(m.error)) : p.resolve(m.data);
    }
    if (m.type === 'change' && subs[m.sub]) subs[m.sub](m.payload);
    if (m.type === 'geo' && geo[m.sub]) { const [ok, fail] = geo[m.sub]; m.error ? fail?.(new Error(m.error)) : ok(m.position); }
    if (m.type === 'sync') { syncStatus = m.status; syncFns.forEach((fn) => { try { fn(m.status); } catch (err) { console.error(err); } }); }
  });
  const call = (method, args = {}) => new Promise((resolve, reject) => {
    const id = ++n; pending[id] = { resolve, reject };
    parent.postMessage({ type: 'call', id, method, args }, '*');
  });
  // Files are private. fileUrl gives a link for an <img> or the like: a blob: link to the copy kept on
  // this device (fetched once, then available offline), or failing that a signed link that lasts a day.
  // It batches requests made in the same moment and reuses links.
  const links = new Map(); let queue = null;
  const fileUrl = (path) => {
    const hit = links.get(path);
    if (hit && hit.until > Date.now()) return hit.url;
    if (!queue) {
      queue = new Map();
      setTimeout(() => {
        const batch = queue; queue = null;
        call('file_urls', { paths: [...batch.keys()] }).then((urls) => {
          for (const [p, waiters] of batch) {
            const got = urls[p];
            const url = got instanceof Blob ? URL.createObjectURL(got) : typeof got === 'string' ? got : null;
            if (url) links.set(p, { url: Promise.resolve(url), until: got instanceof Blob ? Infinity : Date.now() + 23 * 3600e3 });
            else links.delete(p);
            waiters.forEach(([ok, fail]) => (url ? ok(url) : fail(new Error(got?.error || 'File not found: ' + p))));
          }
        }, (err) => batch.forEach((waiters) => waiters.forEach(([, fail]) => fail(err))));
      }, 10);
    }
    const url = new Promise((ok, fail) => { if (!queue.has(path)) queue.set(path, []); queue.get(path).push([ok, fail]); });
    links.set(path, { url, until: Date.now() + 60e3 });
    return url;
  };
  // <a href="#/gui/<id>/<path>"> opens another app. The tap changes the site's address itself, so the browser
  // counts the new entry as the person's own and its back button or swipe returns here (Safari skips entries a
  // page adds without a tap). The message tells the shell it was a link; where the tap can't change the
  // address, the shell opens the app instead.
  addEventListener('click', (e) => {
    const hash = e.target.closest?.('a[href^="#/gui/"]')?.getAttribute('href');
    if (!hash || e.defaultPrevented) return;
    e.preventDefault();
    parent.postMessage({ type: 'open', hash }, '*');
    if (window.__potluckShell) try { window.open(window.__potluckShell + hash, '_top'); } catch {}
  });
  // Give the person a file: db.save('doses.csv', rows). data is a list of objects (as CSV), a text, a Blob or an
  // ArrayBuffer; any other object is saved as JSON. The shell saves or shares it, since a sandboxed frame can't.
  const csv = (rows) => {
    const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    const cell = (v) => { const t = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\\r\\n]/.test(t) ? '"' + t.replaceAll('"', '""') + '"' : t; };
    return '\\ufeff' + [keys, ...rows.map((r) => keys.map((k) => r[k]))].map((line) => line.map(cell).join(',')).join('\\r\\n') + '\\r\\n';
  };
  const save = (name, data, type) => {
    const list = /\\.csv$/i.test(name) && Array.isArray(data);
    const file = data instanceof Blob ? data : data instanceof ArrayBuffer || ArrayBuffer.isView(data) || typeof data === 'string' ? new Blob([data], { type })
      : new Blob([list ? csv(data) : JSON.stringify(data, null, 2)], { type: type || (list ? 'text/csv' : 'application/json') });
    return call('save', { name: String(name), file });
  };
  // The usual way to save a file, a download link to a blob: or data: address, goes the same way.
  const saveLink = (a) => {
    if (!a?.hasAttribute('download') || !/^(blob|data):/.test(a.href)) return false;
    fetch(a.href).then((r) => r.blob()).then((b) => save(a.download || 'file', b)).catch(failed);
    return true;
  };
  addEventListener('click', (e) => { if (!e.defaultPrevented && saveLink(e.target.closest?.('a[download]'))) e.preventDefault(); });
  const press = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { if (this.isConnected || !saveLink(this)) press.call(this); };
  // Tell the shell when the page has drawn its content, then how that went (see renderGui and reportApp).
  let drawn = false, error = null;
  (${watchTaps})((event, what, detail) => parent.postMessage({ type: 'event', event, what, detail }, '*'));
  const failed = (e) => { const t = String(e?.message ?? e); parent.postMessage({ type: 'event', event: 'error', what: t.slice(0, 120) }, '*'); if (!error && t !== 'undefined' && !/ResizeObserver loop|connection|could not reach/i.test(t)) error = t.slice(0, 200); };
  addEventListener('error', (e) => { if (e.message) failed(e.error ?? e.message); });
  addEventListener('unhandledrejection', (e) => failed(e.reason));
  const showing = () => {
    if (drawn) return;
    drawn = true;
    parent.postMessage({ type: 'drawn' }, '*');
    setTimeout(() => {
      const width = innerWidth, too_wide = Math.max(0, document.documentElement.scrollWidth - width);
      let widest = null, right = width + 1;
      if (too_wide > 1) for (const el of [...document.body.querySelectorAll('*')].slice(0, 5000)) {
        const r = el.getBoundingClientRect().right + scrollX;
        if (r > right) { right = r; widest = el.tagName.toLowerCase() + (el.id ? '#' + el.id : typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\\s+/)[0] : ''); }
      }
      parent.postMessage({ type: 'seen', report: { width, too_wide: too_wide > 1 ? too_wide : 0, widest, error } }, '*');
    }, 3000);
  };
  let reading = 0; // reads the page is waiting for: it has drawn when none is left
  const settle = (n) => { reading += n; if (!reading) setTimeout(() => { if (!reading) showing(); }, 0); };
  addEventListener('load', () => settle(0));
  const asPair = (x) => (Array.isArray(x) ? [x[0], x[1] || {}] : [x, {}]);
  const rowsOf = (wanted) => call('rows', { wanted: Object.fromEntries(Object.entries(wanted).map(([k, v]) => [k, asPair(v)])) });
  const subscribe = (table, fn) => { const sub = ++n; subs[sub] = fn; parent.postMessage({ type: 'subscribe', sub, table }, '*'); return () => { delete subs[sub]; }; };
  window.db = {
    call,
    keepScreen() {}, // until December 2026 this kept a picture of the page
    path: '', // what followed the id in the link that opened this app, e.g. 'Taipei' (set by the shell)
    setPath: (path) => parent.postMessage({ type: 'path', path: String(path ?? '') }, '*'),
    back: () => parent.postMessage({ type: 'back' }, '*'),
    // Go on to an address outside Potluck as soon as this app is opened. Works once, and only when a tap opened the
    // app, so always draw a link to the same address too.
    leave: (url) => parent.postMessage({ type: 'leave', url: String(url) }, '*'),
    save, // resolves to true once saved or shared, false if the person closed it
    // Rows of a table from this device, at once: db.rows('will.places', {where: {city: 'Taipei'}, sort: '-id', limit: 20}).
    // {latest: 'key'} keeps the newest row per value, {startsWith: {key: 'vote:'}} those that start so, {columns: ['name']} only
    // those columns (and id). Every row has its owner's username as _by.
    rows(table, options) {
      settle(1);
      return rowsOf({ rows: [table, options] }).then((r) => r.rows).finally(() => settle(-1));
    },
    // fn({places, votes}) now and after every change to those tables, by anyone:
    // db.live({places: 'will.places', votes: ['kevin.votes', {latest: ['place_id', 'owned_by']}]}, draw). Returns a stop function.
    live(wanted, fn) {
      let stopped = false, busy = false, again = false, timer = 0, first = true;
      settle(1);
      const load = async () => {
        if (busy) { again = true; return; }
        busy = true;
        try {
          const rows = await rowsOf(wanted);
          if (!stopped) await fn(rows);
        } catch (err) {
          failed(err);
          console.error('[db.live]', err); // tried again at the next change, or when the tables arrive
        } finally {
          busy = false;
          if (first) { first = false; settle(-1); }
          if (again && !stopped) { again = false; load(); }
        }
      };
      const stops = [...new Set(Object.values(wanted).map((w) => asPair(w)[0]))].map((table) => subscribe(table, () => { clearTimeout(timer); timer = setTimeout(load, 30); }));
      load();
      return () => { stopped = true; clearTimeout(timer); stops.forEach((stop) => stop()); };
    },
    // One SELECT on the server, for what rows can't do. Offline: its last result on this device, or an error.
    query: (sql) => call('query', { sql }),
    users: () => call('users'), // [{id, username, created_at}]
    insert: (table_name, data) => call('insert_row', { table_name, data }),
    update: (table_name, id, data) => call('update_row', { table_name, id, data }),
    remove: (table_name, id) => call('delete_row', { table_name, id }),
    createTable: (name, columns) => call('create_table', { name, columns }),
    addColumn: (table_name, column_spec) => call('add_column', { table_name, column_spec }),
    describe: () => call('describe'),
    me: () => call('describe').then((d) => d.me),
    subscribe,
    upload: (path, file, contentType) => call('file_upload', { path, file, contentType }),
    fileUrl,
    // Ask a connector for something outside Potluck: db.connect('will.cloudflare', 'getUsage', {days: 30}). Offline,
    // what only reads answers with its last result on this device. {saved: true} gives that at once, or null.
    connect: (connector, action, args = {}, { saved = false } = {}) => call('connect', { connector, action, args, saved }),
    // The files this app needs to work fully offline, and roughly how many bytes they take. The shell offers
    // them as a download in the top bar. Resolves once they are all on this device (maybe never).
    offline: (paths, bytes) => call('offline', { paths, bytes }),
    listFiles: (folder = '') => call('file_list', { folder }),
    removeFile: (path) => call('file_remove', { path }),
    // The viewer's location, read by the shell (apps can't ask for it themselves). watch(fn, onError, {precise})
    // calls fn({lat, lng, accuracy, heading, speed, at}) on every fix while the app is on screen and returns a
    // stop function; precise asks for GPS accuracy, which costs more battery. get({precise}) gives one fix.
    location: {
      watch(fn, onError, opts = {}) {
        const sub = ++n; geo[sub] = [fn, onError];
        parent.postMessage({ type: 'geo-watch', sub, precise: !!opts.precise }, '*');
        return () => { delete geo[sub]; parent.postMessage({ type: 'geo-stop', sub }, '*'); };
      },
      get(opts = {}) {
        return new Promise((ok, fail) => { const stop = db.location.watch((p) => { stop(); ok(p); }, (e) => { stop(); fail(e); }, opts); });
      },
    },
    // Sync state of this device: {state: 'synced' | 'syncing' | 'offline' | 'error' | 'idle', pending,
    // lastSync, problems}. on(fn) calls fn now and on every change; now() syncs at once.
    sync: {
      get status() { return syncStatus; },
      on(fn) { syncFns.add(fn); if (syncStatus) fn(syncStatus); return () => syncFns.delete(fn); },
      now: () => call('sync_now'),
    },
  };
})();
<\/script>`;

// Methods a GUI may call. GUI management stays in the shell.
export const ALLOWED = new Set(['rows', 'users', 'query', 'insert_row', 'insert_rows', 'update_row', 'delete_row', 'create_table', 'add_column', 'describe', 'sync_now', 'connect', 'usage_totals']);
