// Injected into every GUI. GUIs run in a sandboxed iframe and reach the database
// only through `window.db`, which forwards calls to the shell over postMessage.
// The shell answers from the device copy of the database (local.js), so all of this works offline.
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
    if (m.type === 'screen-show') showScreen(m.scroll, m.tap);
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
  // The saved screen (see db.keepScreen). Only the shell's copy leaves the frame: the page as it looks now,
  // without its scripts, and where it is scrolled to.
  let screenTimer = 0, touchedAt = 0;
  for (const type of ['pointerdown', 'keydown']) addEventListener(type, () => { touchedAt = Date.now(); }, true);
  // Fonts are inlined in the styles, and slow to read in: leave out those the page hasn't used. document.fonts
  // lists the @font-face rules in the order they are written; if that doesn't add up, keep them all.
  const dropUnusedFonts = (root) => {
    const rule = /@font-face\\s*\\{[^}]*\\}/g, all = [...root.querySelectorAll('style')];
    const applies = (el) => !el.media || matchMedia(el.media).matches;
    const styles = all.filter(applies);
    const rules = styles.flatMap((el) => el.textContent.match(rule) || []), faces = [...document.fonts];
    const bare = (family) => family.trim().replace(/^["']|["']$/g, '');
    if (!rules.every((r, i) => faces[i] && bare(r.match(/font-family\\s*:([^;}]+)/)?.[1] || '') === bare(faces[i].family))) return;
    // The same file given for several weights is a variable font: once is enough, for the whole range.
    const weight = /font-weight\\s*:\\s*(\\d+)\\s*(?=[;}])/;
    const used = rules.filter((r, i) => faces[i].status !== 'unloaded');
    const weights = {};
    for (const r of used) if (weight.test(r)) (weights[r.replace(weight, '')] ||= []).push(+r.match(weight)[1]);
    for (const el of all) if (!applies(el)) el.textContent = el.textContent.replace(rule, '');
    let i = 0;
    const done = new Set();
    for (const el of styles) {
      el.textContent = el.textContent.replace(rule, (r) => {
        if (faces[i++].status === 'unloaded') return '';
        const key = r.replace(weight, ''), all = weights[key];
        if (!all || all.length < 2) return r;
        if (done.has(key)) return '';
        done.add(key);
        return r.replace(weight, 'font-weight: ' + Math.min(...all) + ' ' + Math.max(...all));
      });
    }
  };
  const keepScreen = () => {
    parent.postMessage({ type: 'screen-ready' }, '*');
    const asked = Date.now();
    clearTimeout(screenTimer);
    screenTimer = setTimeout(() => {
      if (document.hidden || touchedAt >= asked) return; // someone is using the page: not how it opens
      const root = document.documentElement.cloneNode(true);
      root.querySelectorAll('script, noscript, iframe, object, embed, base, meta[http-equiv]').forEach((el) => el.remove());
      root.querySelectorAll('[src^="blob:"]').forEach((el) => el.removeAttribute('src')); // gone with this page
      dropUnusedFonts(root);
      const els = {};
      document.querySelectorAll('[id]').forEach((el) => { if (el.scrollLeft || el.scrollTop) els[el.id] = [el.scrollLeft, el.scrollTop]; });
      parent.postMessage({ type: 'screen', html: root.outerHTML, scroll: { x: scrollX, y: scrollY, els } }, '*');
    }, 500);
  };
  // The shell is about to take the saved screen away: be where the person scrolled it to, drawn, then say so.
  // A tap they made on it is done here, if the same thing is in the same spot.
  const showScreen = (scroll, tap) => {
    if (scroll) {
      scrollTo({ left: scroll.x, top: scroll.y, behavior: 'instant' });
      for (const [id, [left, top]] of Object.entries(scroll.els)) document.getElementById(id)?.scrollTo({ left, top, behavior: 'instant' });
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      parent.postMessage({ type: 'screen-shown' }, '*');
      const el = tap && document.elementFromPoint(tap.x, tap.y);
      const target = el?.closest('a, button, summary, label, input, [role="button"]') || el;
      if (target && target.tagName === tap.tag && target.textContent === tap.text) { touchedAt = Date.now(); el.click(); }
    }));
  };
  window.db = {
    call,
    // Call it each time the page has drawn itself fully as it looks on opening. The shell keeps a picture of that
    // and shows it the next time the page opens, until this is called again.
    keepScreen,
    path: '', // what followed the id in the link that opened this app, e.g. 'Taipei' (set by the shell)
    setPath: (path) => parent.postMessage({ type: 'path', path: String(path ?? '') }, '*'),
    back: () => parent.postMessage({ type: 'back' }, '*'),
    // {early: true}: while the site is starting, take the last result this device has, even if it may be outdated.
    // Subscribe to the tables and query again on a change, which is how the page hears that it was.
    query: (sql, opts) => call('query', opts?.early ? { sql, early: true } : { sql }),
    insert: (table_name, data) => call('insert_row', { table_name, data }),
    update: (table_name, id, data) => call('update_row', { table_name, id, data }),
    remove: (table_name, id) => call('delete_row', { table_name, id }),
    createTable: (name, columns) => call('create_table', { name, columns }),
    addColumn: (table_name, column_spec) => call('add_column', { table_name, column_spec }),
    describe: () => call('describe'),
    me: () => call('describe').then((d) => d.me),
    subscribe: (table, fn) => { const sub = ++n; subs[sub] = fn; parent.postMessage({ type: 'subscribe', sub, table }, '*'); },
    upload: (path, file, contentType) => call('file_upload', { path, file, contentType }),
    fileUrl,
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
export const ALLOWED = new Set(['query', 'insert_row', 'insert_rows', 'update_row', 'delete_row', 'create_table', 'add_column', 'describe', 'sync_now']);
