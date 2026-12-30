import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js?v=dev';
import { SDK, ALLOWED, watchTaps } from './sdk.js?v=dev';
import { PAGE, layoutOf, mountHome } from './home.js?v=dev';
import { Store, isOffline, offlineError, fetchWithTimeout, LIBRARY } from './local.js?v=dev';

// The service worker keeps the shell's files so the site opens with no connection (see sw.js). A new version
// downloads in the background and takes over at once, but this page keeps running what it started with: the next
// start has the new one, and until then the top bar offers it. Nothing reloads unless the person asks.
let newShell = false;
if ('serviceWorker' in navigator) {
  const hadWorker = !!navigator.serviceWorker.controller;
  // Libraries loaded from the CDN before the worker took over (a first visit, or a second right after it) are fetched again through it, to keep them for offline use.
  // Scripts' own imports are followed, since not every module import is listed as a resource.
  const seen = new Set();
  const fetched = new Set();
  const fetchToKeep = async (url) => {
    if (fetched.has(url) || !url.startsWith('https://cdn.jsdelivr.net/npm/')) return;
    fetched.add(url);
    try {
      const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
      if (!res.ok || !/javascript/.test(res.headers.get('content-type') ?? '')) return;
      for (const m of (await res.text()).matchAll(/\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+|\/npm\/[^"']+)["']/g)) {
        fetchToKeep(new URL(m[1], url).href);
      }
    } catch {}
  };
  const keep = (entries) => {
    for (const { name, workerStart } of entries) if (!workerStart && name.startsWith('https://cdn.jsdelivr.net/npm/')) seen.add(name);
    if (navigator.serviceWorker.controller) for (const url of seen) fetchToKeep(url);
  };
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadWorker) { newShell = true; return drawShellVersion(); }
    keep(performance.getEntriesByType('resource'));
  });
  if (hadWorker) keep(performance.getEntriesByType('resource'));
  navigator.serviceWorker.register('sw.js').then((r) => {
    shellReg = r;
    const takeOver = () => { if (hadWorker) r.waiting?.postMessage('activate'); drawShellVersion(); };
    r.addEventListener('updatefound', () => r.installing?.addEventListener('statechange', takeOver));
    if (r.waiting) takeOver();
    if (!hadWorker && r.active) r.active.postMessage('claim');
  }).catch((err) => console.warn('[potluck] no offline shell', err));
}

// Sign-in links come back as ?login=<email>, plus #error_code=... when the link had expired or was
// already used. Note both before Supabase reads the URL, then tidy the address bar.
const arrival = (() => {
  const login = new URLSearchParams(location.search).get('login') || '';
  const failed = /(^|&)error(_code)?=/.test(location.hash.slice(1));
  if (login || failed) history.replaceState(null, '', location.pathname + (failed ? '#/view' : location.hash));
  return { login, expired: failed };
})();
// An agent asking to be connected (see supabase/functions/mcp) sends the person here as ?connect=1&client_id=...
// Kept for a while, since signing in may leave the page and come back.
const CONNECT = 'potluck:connect';
if (new URLSearchParams(location.search).get('connect')) {
  localStorage.setItem(CONNECT, JSON.stringify({ at: Date.now(), ...Object.fromEntries(new URLSearchParams(location.search)) }));
  history.replaceState(null, '', location.pathname + '#/connect');
}
function connectRequest() {
  try { const r = JSON.parse(localStorage.getItem(CONNECT)); if (Date.now() - r.at < 900_000) return r; } catch {}
  localStorage.removeItem(CONNECT);
  return null;
}
const CONNECTOR = `${SUPABASE_URL}/functions/v1/mcp`;
const loginRedirect = (email) => `${location.origin}${location.pathname}?login=${encodeURIComponent(email)}`;

// Every request gives up after a while, so a network that looks connected but isn't (a hotspot with
// no internet) fails fast instead of hanging. Nothing on screen waits for the network anyway.
const TIMEOUT = 10000;
const timedFetch = (input, init = {}) => fetch(input, { ...init, signal: init.signal ?? AbortSignal.timeout(TIMEOUT) });
const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { global: { fetch: timedFetch } });
const withTimeout = (promise, ms = TIMEOUT) => Promise.race([promise, new Promise((_, fail) => setTimeout(() => fail(offlineError('Timed out')), ms))]);
const main = document.getElementById('main');
// iPhones zoom in on small text fields and stay zoomed. This stops that, in apps too; pinching still zooms.
if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
  document.querySelector('meta[name=viewport]').content += ', maximum-scale=1';
}
const topBar = document.getElementById('top');
const drawer = document.getElementById('drawer');
let cleanup = () => {};
let info = null; // latest describe() result while signed in; feeds the drawer
// This copy of the site: BUILD counts the commits it was made from, COMMIT names the last (both set on deploy).
const BUILD = 'dev', COMMIT = 'dev';
let shellReg = null, shellChecked = 0;
let store = null; // the signed-in member's device copy (local.js)
let renders = 0; // bumped by every render, so a slow one can tell it was superseded

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Call an API function as the signed-in member. Network trouble (no connection, a timeout, the server
// unreachable or erroring, an expired session) throws an error marked `offline`; anything else is the
// server's answer.
async function rpc(fn, args = {}, { timeout = TIMEOUT } = {}) {
  const session = (await withTimeout(sb.auth.getSession()).catch(() => null))?.data?.session;
  if (!session) throw offlineError('Not signed in right now');
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  }, timeout);
  let data;
  try { const text = await res.text(); data = text ? JSON.parse(text) : null; } catch { throw offlineError('Unexpected reply from the server'); }
  if (res.ok) return data;
  const message = data?.message ?? res.statusText;
  if (res.status >= 500 || res.status === 408 || res.status === 429 || (res.status === 401 && /jwt/i.test(message))) throw offlineError(message);
  throw new Error(message);
}

// Run an async action, showing any error in the page instead of failing silently.
const act = (fn) => async (e) => {
  e?.preventDefault?.();
  try { await fn(e); } catch (err) { showError(err); }
};
function showError(err) {
  let box = document.getElementById('error');
  if (!box) { box = document.createElement('p'); box.id = 'error'; box.className = 'error'; main.prepend(box); }
  box.textContent = err.message;
}

// ---------- icons (Lucide, https://lucide.dev/icons) ----------

const ICONS = 'https://cdn.jsdelivr.net/npm/lucide-static@0.460.0/icons/';
const ICON_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// Icons used before are kept as text, so they are drawn with the page instead of appearing a moment later.
const icons = (() => { try { return JSON.parse(localStorage.getItem('potluck:icons')) ?? {}; } catch { return {}; } })();
const fetching = new Map(); // icon name -> Promise<does it exist>
function keepIcon(name) {
  if (icons[name]) return Promise.resolve(true);
  if (!fetching.has(name)) {
    fetching.set(name, fetch(`${ICONS}${name}.svg`).then(async (r) => {
      if (!r.ok) return false;
      icons[name] = (await r.text()).replace(/<!--[\s\S]*?-->/g, '').replace(/\s+/g, ' ').trim();
      try { localStorage.setItem('potluck:icons', JSON.stringify(icons)); } catch {}
      return true;
    }).catch(() => { fetching.delete(name); return false; }));
  }
  return fetching.get(name);
}
const icon = (name) => {
  if (!icons[name]) keepIcon(name);
  const url = icons[name] ? `data:image/svg+xml,${encodeURIComponent(icons[name]).replace(/['()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}` : `${ICONS}${name}.svg`;
  return `<span class="ico" style="--icon:url('${url}')" aria-hidden="true"></span>`;
};

// Apps without a color get a stable one picked from their name.
const PALETTE = ['#2f6fd6', '#d65a31', '#2e9d6a', '#8a4fd6', '#d6a531', '#d63f7a', '#2c9ab0', '#6b7a2e'];
const colorFor = (g) => g.color || PALETTE[[...g.name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % PALETTE.length];

// An app's tile shows its initial until its icon is confirmed to exist (unknown names 404).
function tile(g, size = '') {
  const initial = esc([...(g.name || '?').trim()][0]?.toUpperCase() ?? '?');
  const name = ICON_RE.test(g.icon ?? '') ? g.icon : '';
  const group = info?.groups && g.group && groupOf(g)?.color;
  return `<span class="tile ${size} ${group ? 'of-group' : ''}" style="--c:${colorFor(g)}${group ? `;--g:${group}` : ''}" data-icon="${icons[name] ? '' : name}">${icons[name] ? icon(name) : initial}</span>`;
}
function hydrateTiles(root) {
  root.querySelectorAll('.tile[data-icon]:not([data-icon=""])').forEach(async (el) => {
    const name = el.dataset.icon;
    el.removeAttribute('data-icon');
    if (await keepIcon(name)) el.innerHTML = icon(name);
  });
}

// ---------- routing ----------

async function render() {
  cleanup(); cleanup = () => {};
  closeDrawer();
  closeSyncPanel();
  main.className = '';
  const turn = ++renders;
  const [, route, id, ...rest] = location.hash.split('/');
  if (route === 'edit') { info = null; renderSignedOutTop(); return renderEditGuide(); }
  // Signed in as far as this device knows: the session supabase-js keeps, read straight from storage so
  // starting never waits on the network (an expired token is renewed in the background once online).
  let user = storedSession()?.user;
  if (!user) {
    // A sign-in link leaves its tokens in the address for supabase-js to pick up.
    user = (await withTimeout(sb.auth.getSession()).catch(() => null))?.data?.session?.user;
    if (turn !== renders) return;
  }
  if (!user) {
    info = null;
    renderSignedOutTop();
    if (arrival.expired) {
      arrival.expired = false;
      return renderLogin(arrival.login, 'That sign-in link has expired or was already used. Tap the button for a new one.');
    }
    if (connectRequest()) return renderLogin('', 'An agent wants to connect to your Potluck. Sign in to decide.');
    return route === 'view' ? renderLogin() : renderStart();
  }
  if (store?.uid !== user.id) openStore(user);
  if (!store.info?.me) return renderSetup(user, turn);
  info = { ...store.info, email: user.email };
  if (connectRequest()) return renderConnect(connectRequest());
  rememberPlace(user.id);
  if (route === 'gui' && id) return renderGui(id, turn, rest.join('/'));
  if (route === 'settings') return renderSettings();
  renderDashboard();
}

function storedSession() {
  try { return JSON.parse(localStorage.getItem(sb.auth.storageKey)); } catch { return null; }
}

// First visit on this device: join (take the username the admin set) and download everything.
async function renderSetup(user, turn) {
  info = null;
  topBar.className = '';
  topBar.innerHTML = `<a href="#/" class="brand"><img src="icons/icon-192.png" class="brand-mark" alt="">Potluck</a><span><span class="muted">${esc(user.email)}</span> <button id="out">Sign out</button></span>`;
  topBar.querySelector('#out').onclick = act(signOut);
  main.innerHTML = `<div class="login"><h2>Getting Potluck ready on this device…</h2><p class="muted">Downloading the apps and their data so they also work offline.</p></div>`;
  const s = store;
  try {
    const described = await rpc('describe');
    if (!described.me) {
      try { await rpc('claim_username'); } catch (err) { if (isOffline(err)) throw err; return renderJoinProblem(err); }
    }
    const status = await s.sync();
    if (s !== store) return;
    if (!s.info?.me || (status.state !== 'synced' && !s.failed)) throw Object.assign(new Error(status.message), { offline: status.state === 'offline' });
    if (turn === renders) render();
  } catch (err) {
    if (s !== store || turn !== renders) return;
    main.innerHTML = `
      <div class="login">
        <h2>Couldn't finish setting up</h2>
        <p class="error"></p>
        <div class="row"><button id="retry">Try again</button></div>
      </div>`;
    main.querySelector('.error').textContent = isOffline(err)
      ? 'Potluck needs a working internet connection the first time it opens on a device. Connect and try again.'
      : err.message;
    main.querySelector('#retry').onclick = act(render);
  }
}

// Sign out deletes everything this account keeps on the device. With no connection the server isn't
// told, but the session is forgotten here all the same.
async function signOut() {
  const s = store;
  store = null;
  await s?.wipe();
  localStorage.removeItem('potluck:icons');
  if (s) forgetEvents(s.uid);
  for (const name of Object.keys(icons)) delete icons[name];
  const { error } = await withTimeout(sb.auth.signOut()).catch((err) => ({ error: err }));
  if (error) localStorage.removeItem(sb.auth.storageKey);
  location.hash = '#/';
  location.reload();
}

function renderSignedOutTop() {
  topBar.className = '';
  topBar.innerHTML = '<a href="#/" class="brand"><img src="icons/icon-192.png" class="brand-mark" alt="">Potluck</a>';
}

// The one bar for signed-in pages: menu button and the current page's title, and for an app the version
// of it running on this device.
function renderTop(title, g = null, version = null, versionTitle = '') {
  topBar.className = 'signed-in';
  topBar.innerHTML = `
    <button class="icon-button" id="menu" aria-label="Open menu" aria-controls="drawer">${icon('menu')}</button>
    <a href="#/" class="top-title">${g ? tile(g, 'sm') : '<img src="icons/icon-192.png" class="brand-mark" alt="">'}<span>${esc(title)}</span></a>
    <span class="ver-state" id="verstate" data-label="${version ? `${/^\d+$/.test(version) ? 'v' : ''}${esc(version)}` : ''}" data-about="${esc(versionTitle || `Version ${version} of this app is running on this device`)}"></span>
    <button class="icon-button sync-status" id="syncstatus" aria-controls="syncpanel"><svg viewBox="0 0 24 24" aria-hidden="true">${CLOUDS.idle}</svg><span class="count"></span><span class="dl" aria-hidden="true"></span></button>
    ${g ? `<button class="icon-button feedback" id="feedback" aria-controls="feedbackpanel" aria-label="Feedback on this app" title="Feedback on this app">${icon('message-square-plus')}<span class="count"></span></button>` : ''}
    ${g ? `<button class="icon-button functions" id="functions" aria-controls="functionspanel" hidden>${icon('timer')}<span class="dot"></span></button>` : ''}
    ${g ? `<button class="icon-button" id="share" aria-controls="sharepanel" aria-label="Sharing" title="Sharing">${icon(groupOf(g)?.personal ? 'lock' : 'users')}</button>` : ''}
    <button class="icon-button" id="copylink" aria-label="Copy link to this page" title="Copy link">${icon('link')}</button>`;
  topBar.querySelector('#menu').onclick = openDrawer;
  topBar.querySelector('#syncstatus').onclick = toggleSyncPanel;
  drawSyncStatus();
  drawDownload();
  topBar.querySelector('#copylink').onclick = act(copyLink);
  topBar.querySelector('#share')?.addEventListener('click', (e) => toggleSharePanel(e, g.id));
  const fb = topBar.querySelector('#feedback');
  if (fb) { fb.onclick = toggleFeedbackPanel; drawFeedback(); }
  if (g) { topBar.querySelector('#functions').onclick = (e) => toggleFunctionsPanel(e, g.id); drawFunctions(g.id); }
  hydrateTiles(topBar);
  setVersionState(checked());
}

// Copy the current page's address; the button shows a check and a message says so.
async function copyLink(e) {
  const button = e.currentTarget;
  try {
    await navigator.clipboard.writeText(location.href);
  } catch {
    const box = Object.assign(document.createElement('textarea'), { value: location.href });
    document.body.append(box); box.select(); document.execCommand('copy'); box.remove();
  }
  button.innerHTML = icon('check');
  button.title = 'Copied';
  toast('Link copied', 2000);
  setTimeout(() => { button.innerHTML = icon('link'); button.title = 'Copy link'; }, 1500);
}

// ---------- drawer ----------

// Apps by name, all of them or those matching a search, and how one is listed.
function matching(q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean), starts = (g) => (q && g.name.toLowerCase().startsWith(q.toLowerCase()) ? 0 : 1);
  return byName().filter((g) => { const text = `${g.name} ${g.description} ${g.owner} ${groupOf(g)?.name}`.toLowerCase(); return words.every((w) => text.includes(w)); }).sort((a, b) => starts(a) - starts(b));
}
function appRow(g, removed, cls = '') {
  const group = groupOf(g), small = [group?.personal ? '' : group?.name, g.description].filter(Boolean).map(esc).join(' · ');
  return `<div class="nav-row"><a href="#/gui/${g.id}" class="nav-item app ${cls}">${tile(g)}<span class="name">${esc(g.name)}${small ? `<small>${small}</small>` : ''}</span></a>
    ${removed.includes(g.id) ? `<button class="icon-button" data-add="${g.id}" aria-label="Add ${esc(g.name)} to Home Screen" title="Add to Home Screen">${icon('plus')}</button>` : ''}</div>`;
}

function openDrawer() {
  if (!info) return;
  const [, route, id] = location.hash.split('/');
  const current = route === 'gui' ? id : route === 'settings' ? 'settings' : 'home';
  drawer.innerHTML = `
    <button class="scrim" aria-label="Close menu" tabindex="-1"></button>
    <aside class="drawer" role="dialog" aria-modal="true" aria-label="Menu">
      <div class="drawer-head">
        <a href="#/" class="brand"><img src="icons/icon-192.png" class="brand-mark" alt="">Potluck</a>
        <button class="icon-button" id="close" aria-label="Close menu">${icon('x')}</button>
      </div>
      <label class="drawer-search">${icon('search')}<span hidden>Search apps</span>
        <input type="search" placeholder="Search apps" autocomplete="off" spellcheck="false"></label>
      <nav></nav>
      <div class="drawer-foot">
        <a href="#/settings" class="nav-item ${current === 'settings' ? 'active' : ''}">${icon('settings')}<span>Settings</span></a>
      </div>
    </aside>`;
  const input = drawer.querySelector('input');
  const nav = drawer.querySelector('nav');
  let hl = 0;
  const draw = () => {
    const q = input.value.trim(), { removed } = layoutOf(store.home, info.guis), apps = matching(q);
    hl = Math.min(hl, Math.max(apps.length - 1, 0));
    nav.innerHTML = `
      ${q ? '' : `<a href="#/" class="nav-item ${current === 'home' ? 'active' : ''}">${icon('layout-grid')}<span class="name">Home</span></a>`}
      <div class="nav-label">All apps</div>
      ${apps.map((g, i) => `
        ${appRow(g, removed, `${g.id === current ? 'active' : ''} ${q && i === hl ? 'hl' : ''}`)}`).join('')
        || `<p class="nav-empty">${q ? 'No apps match that search.' : 'No apps yet.'}</p>`}`;
    hydrateTiles(nav);
    nav.querySelector('.hl')?.scrollIntoView({ block: 'nearest' });
  };
  input.oninput = () => { hl = 0; draw(); };
  input.onkeydown = (e) => {
    const items = nav.querySelectorAll('.nav-item.app');
    if (e.key === 'ArrowDown') { e.preventDefault(); hl = Math.min(hl + 1, items.length - 1); draw(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); hl = Math.max(hl - 1, 0); draw(); }
    if (e.key === 'Enter') {
      const pick = input.value.trim() ? items[hl] : null;
      if (pick) { e.preventDefault(); closeDrawer(); location.hash = pick.getAttribute('href'); }
    }
  };
  // Links close the drawer; following the current page's link re-renders nothing, so close explicitly.
  drawer.onclick = (e) => {
    const add = e.target.closest('[data-add]')?.dataset.add;
    if (add) { backOnHome(add); draw(); if (current === 'home') renderDashboard(); toast('Added to your home screen', 2000); }
    if (e.target.closest('a, .scrim, #close')) closeDrawer();
  };
  draw();
  drawer.hidden = false;
  document.body.style.overflow = 'hidden';
  // Phones get the search box at the bottom; focusing it would pop the keyboard over the list.
  if (matchMedia('(min-width: 768px)').matches) input.focus();
}

function closeDrawer() {
  if (drawer.hidden) return;
  drawer.hidden = true;
  drawer.innerHTML = '';
  document.body.style.overflow = '';
  topBar.querySelector('#menu')?.focus();
}

addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeDrawer(); closeSyncPanel(); }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && info) {
    e.preventDefault();
    drawer.hidden ? openDrawer() : closeDrawer();
  }
});

// ---------- signed-out pages ----------

// Two ways in: people view the dashboard by signing in; editing goes through the API.
function renderStart() {
  main.innerHTML = `
    <h2>Potluck</h2>
    <p>A dashboard of apps that a group of friends builds together. There are two ways to use it:</p>
    <div class="grid">
      <div class="card">
        <strong>View dashboard</strong>
        <span>Open and use the apps. Sign in with an approved email; no password needed.</span>
        <div class="row"><a href="#/view"><button>View dashboard</button></a></div>
      </div>
      <div class="card">
        <strong>Edit dashboard</strong>
        <span>Add or change apps and their data. Done through the Potluck API with an agent key; no sign-in needed.</span>
        <div class="row"><a href="#/edit"><button>Edit dashboard</button></a></div>
      </div>
    </div>`;
}

// The editing guide (llms.txt), shown in the page so the edit route is self-explanatory.
async function renderEditGuide() {
  main.innerHTML = `
    <div class="row"><a href="#/"><button>&larr; Back</button></a><h2 style="margin:0">Edit dashboard</h2></div>
    <p>Apps and data are added and changed through the Potluck API with an agent key, as described below.
    The same guide is at <a href="llms.txt">https://zoox101.github.io/potluck/llms.txt</a>.</p>
    <pre id="guide" class="card" style="white-space:pre-wrap;margin:0">Loading the guide...</pre>`;
  main.querySelector('#guide').textContent = await fetch('llms.txt').then((r) => r.text());
}

// Passwordless sign-in: email a link plus a code; either one signs you in.
function renderLogin(email = '', notice = '') {
  main.innerHTML = `
    <form class="login">
      <a href="#/" class="muted">&larr; Back</a>
      <h2>Sign in to view the dashboard</h2>
      ${notice ? `<p class="notice">${esc(notice)}</p>` : ''}
      <p class="muted" style="margin:0">No password needed: we'll email you a sign-in link and code. Your email has to be approved by the group admin.</p>
      <input name="email" type="email" placeholder="Email" required autocomplete="email" value="${esc(email)}">
      <button class="primary">Email me a sign-in link</button>
    </form>`;
  const form = main.querySelector('form');
  form.onsubmit = act(async () => {
    const to = form.email.value.trim();
    form.querySelector('button').disabled = true;
    try {
      const { error } = await sb.auth.signInWithOtp({ email: to, options: { emailRedirectTo: loginRedirect(to) } });
      if (error) throw error;
    } finally { form.querySelector('button').disabled = false; }
    renderCode(to);
  });
}

function renderCode(email) {
  main.innerHTML = `
    <form class="login">
      <h2>Check your email</h2>
      <p style="margin:0">We sent a sign-in link and code to <strong>${esc(email)}</strong>. Tap the link, or type the code here:</p>
      <input name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="Code" required pattern="[0-9 ]{6,10}">
      <button class="primary">Sign in</button>
      <div class="row muted"><a href="#/view" id="other">Use a different email</a> · <a href="#/view" id="again">Send a new code</a></div>
    </form>`;
  const form = main.querySelector('form');
  form.code.focus();
  form.onsubmit = act(async () => {
    const { error } = await sb.auth.verifyOtp({ email, token: form.code.value.replace(/\s/g, ''), type: 'email' });
    if (error) throw error;
    location.hash = '#/';
    render();
  });
  main.querySelector('#other').onclick = act(() => renderLogin(email));
  main.querySelector('#again').onclick = act(async () => {
    const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: loginRedirect(email) } });
    if (error) throw error;
    showError(new Error('Sent a new code. Use the newest email.'));
  });
}

// Signed in, but joining failed (e.g. the admin hasn't set a username for this email yet).
function renderJoinProblem(err) {
  main.innerHTML = `
    <div class="login">
      <h2>Almost there</h2>
      <p class="error"></p>
      <div class="row"><button id="retry">Try again</button></div>
    </div>`;
  main.querySelector('.error').textContent = err.message;
  main.querySelector('#retry').onclick = act(render);
}

// ---------- signed-in pages ----------

function renderDashboard() {
  home?.destroy();
  cleanup = () => { home?.destroy(); home = null; };
  renderTop('Potluck', null, BUILD, `Potluck version ${BUILD} (${COMMIT}) is running on this device`);
  drawShellVersion();
  main.innerHTML = `
    ${(info.offers ?? []).map((o) => `<div class="card offer" data-offer="${esc(o.id)}"><span><strong>${esc(o.from)}</strong> gave you a copy of <strong>${esc(o.app)}</strong>, with its own empty data.</span>
      <div class="row"><button class="primary" data-take>Add it</button><button data-drop>No thanks</button></div></div>`).join('')}
    ${info.guis.length ? '<section aria-label="Home screen"></section>' : '<p class="muted">No apps yet. Ask your agent to add one.</p>'}`;
  if (info.guis.length) drawHome(main.querySelector('section'));
  hydrateTiles(main);
  markDownloads();
  main.querySelectorAll('[data-offer]').forEach((box) => {
    const answer = (take) => act(async () => {
      const made = await online('answer_copy', { offer: box.dataset.offer, take });
      if (take) location.hash = `#/gui/${made.id}`; else renderDashboard();
    });
    box.querySelector('[data-take]').onclick = answer(true);
    box.querySelector('[data-drop]').onclick = answer(false);
  });
}

// Each person's own arrangement of the apps (home.js), kept with their account.
let home = null, homePage = 0;
const byName = () => [...info.guis].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
function drawHome(box) {
  const s = store, layout = layoutOf(s.home, info.guis), app = (id) => info.guis.find((g) => g.id === id);
  if (!s.home) s.saveHome(layout); // from now on, apps that arrive are new
  home = mountHome(box, {
    layout, page: homePage, icon, nameOf: (id) => app(id).name,
    drawApp: (id) => `<a href="#/gui/${id}">${tile(app(id), 'lg')}<span class="marks" data-app="${id}"></span>
      <span class="label">${layout.fresh.includes(id) ? '<i class="new" title="New"></i>' : ''}${esc(app(id).name)}</span></a>`,
    results: (q) => matching(q).map((g) => appRow(g, layoutOf(s.home, info.guis).removed)).join('') || '<p class="nav-empty">No apps match that search.</p>',
    onResults: (nav) => {
      hydrateTiles(nav);
      nav.querySelectorAll('[data-add]').forEach((b) => { b.onclick = () => { backOnHome(b.dataset.add); home.find(); toast('Added to your home screen', 2000); }; });
    },
    onSave: (next) => s.saveHome(next),
    onPage: (page) => { homePage = page; },
    onRemoved: (id) => toast(`${app(id).name} is still in search`, 2500),
    onDone: renderDashboard, // with whatever arrived meanwhile
  });
}
// Opening an app is what makes it no longer new.
function noLongerNew(id) {
  const layout = layoutOf(store.home, info.guis);
  if (store.home && layout.fresh.includes(id)) store.saveHome({ ...layout, fresh: layout.fresh.filter((x) => x !== id) });
}
function backOnHome(id) {
  const { pages, removed, fresh } = layoutOf(store.home, info.guis);
  store.saveHome({ pages: pages.at(-1).length < PAGE ? [...pages.slice(0, -1), [...pages.at(-1), id]] : [...pages, [id]], removed: removed.filter((x) => x !== id), fresh });
}

// Allow or refuse an agent that asked to be connected. It gets an agent key of its own.
function renderConnect(ask) {
  history.replaceState(null, '', '#/connect');
  renderTop('Connect an agent');
  const done = () => { localStorage.removeItem(CONNECT); history.replaceState(null, '', '#/'); };
  let name, to;
  try {
    if (window.top !== window) throw 0; // never inside another site's page, where the button could be disguised
    const client = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(ask.client_id.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))));
    to = new URL(ask.redirect_uri);
    const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(to.hostname);
    // An agent on this computer picks a free port each time.
    const same = (u) => { const r = new URL(u); if (local) r.port = to.port; return r.href === to.href; };
    if (!(to.protocol === 'https:' || (local && to.protocol === 'http:')) || !client.r.some(same) || ask.response_type !== 'code' || ask.code_challenge_method !== 'S256') throw 0;
    name = String(client.n);
  } catch {
    done();
    main.innerHTML = '<div class="login"><h2>That didn\'t work</h2><p class="muted">The agent\'s request wasn\'t valid. Start again from the agent.</p><div class="row"><button id="home">All apps</button></div></div>';
    main.querySelector('#home').onclick = act(render);
    return;
  }
  const local = to.protocol === 'http:', where = local ? 'an app on this computer' : to.hostname;
  main.innerHTML = `
    <div class="login" id="connect">
      <h2>Connect ${esc(name)}?</h2>
      <p style="margin:0">It will go to <strong>${esc(where)}</strong> and act as <strong>${esc(info.me)}</strong>.</p>
      <p style="margin:0">It can see and change every app and all the data you can. It can't share anything, add people or connect other agents, and what it changes can be undone.</p>
      <p class="muted" style="margin:0">Only allow this if you just asked for it in ${esc(where)}. You can disconnect it in Settings.</p>
      <div class="row"><button class="primary" id="allow">Allow</button><button id="deny">Don't allow</button></div>
    </div>`;
  const back = (params) => {
    for (const [k, v] of Object.entries({ ...params, state: ask.state })) if (v !== undefined) to.searchParams.set(k, v);
    done();
    location.assign(to.href);
  };
  main.querySelector('#allow').onclick = act(async (e) => {
    e.currentTarget.disabled = true;
    const code = await rpc('connect_agent', { name, client_id: ask.client_id, redirect_uri: ask.redirect_uri, challenge: ask.code_challenge });
    back({ code });
  });
  main.querySelector('#deny').onclick = () => back({ error: 'access_denied' });
}

function renderSettings() {
  renderTop('Settings');
  main.innerHTML = `
    <div class="settings">
      <h1>Settings</h1>
      <section>
        <h2>Account</h2>
        <div class="card account">
          <div><strong>${esc(info.me)}</strong><div class="muted">${esc(info.email)}</div></div>
          <button id="out">${icon('log-out')} Sign out</button>
        </div>
      </section>
      <section>
        <h2>Appearance</h2>
        <div class="row theme">${[['', 'Auto'], ['light', 'Light'], ['dark', 'Dark']].map(([t, label]) => `<button data-theme-is="${t}" aria-pressed="${t === (theme() ?? '')}">${label}</button>`).join('')}</div>
      </section>
      <section>
        <div class="row"><h2 style="margin-right:auto">Groups</h2><button id="newgroup">New group</button></div>
        <p class="muted" style="margin:0">Everything in a group is shared with everyone in it. New apps start in "Just me".</p>
        <div id="groups" class="grid"></div>
      </section>
      <section>
        <h2>Undo</h2>
        <p class="muted" style="margin:0">Recent changes by you, your agents and your groups.</p>
        <div id="changes" class="card"><span class="muted">Loading…</span></div>
      </section>
      <section>
        <div class="row"><h2 style="margin-right:auto">Activity</h2><select id="activityof" aria-label="App"><option value="">All apps</option>${[...info.guis].sort((a, b) => a.name.localeCompare(b.name)).map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}</select></div>
        <p class="muted" style="margin:0">What happened on your devices, for 90 days. Only you and your agents can see it.</p>
        <div id="activity" class="card"><span class="muted">Loading…</span></div>
      </section>
      <section>
        <div class="row"><h2 style="margin-right:auto">Bug reports</h2><button id="newbug">Report a bug</button></div>
        <p class="muted" style="margin:0">Problems with Potluck itself, reported by agents or by you.</p>
        <div id="bugs" class="card"><span class="muted">Loading…</span></div>
      </section>
      <section>
        <h2>Background functions</h2>
        <p class="muted" style="margin:0">What apps do by themselves, with nobody looking. Each runs as the person who last changed it or turned it on.</p>
        <div id="background" class="grid"></div>
      </section>
      <section>
        <h2>Connectors</h2>
        <p class="muted" style="margin:0">How apps reach other services and things at home. Your agent adds them; you enter their keys here, never in a chat.</p>
        <div id="connectors" class="grid"></div>
      </section>
      <section>
        <h2>Connect an agent</h2>
        <p class="muted" style="margin:0">Add this address as a custom connector in Claude or another chat app, then sign in when it asks. It appears below, where you can disconnect it.</p>
        <div class="card"><div class="row"><code style="word-break:break-all">${esc(CONNECTOR)}</code><button id="copyconnector">Copy</button></div></div>
      </section>
      <section>
        <div class="row"><h2 style="margin-right:auto">Agent keys</h2><button id="newkey">New key</button></div>
        <p class="muted" style="margin:0">A key lets your agent change the site as you, following <a href="llms.txt">the agent instructions</a>. Keys can't create other keys.</p>
        <div id="newkeybox"></div>
        <div id="keys" class="grid"></div>
      </section>
    </div>`;
  main.querySelector('#out').onclick = act(signOut);
  main.querySelector('.theme').onclick = (e) => {
    const t = e.target.closest('button')?.dataset.themeIs;
    if (t === undefined) return;
    if (t) localStorage.setItem(THEME, t); else localStorage.removeItem(THEME);
    applyTheme();
    for (const b of main.querySelectorAll('.theme button')) b.setAttribute('aria-pressed', b.dataset.themeIs === t);
  };
  main.querySelector('#copyconnector').onclick = act(async (e) => { const b = e.currentTarget; await navigator.clipboard.writeText(CONNECTOR); b.textContent = 'Copied'; });
  renderGroups();
  renderFunctions();
  renderConnectors();
  renderChanges();
  renderActivity();
  main.querySelector('#activityof').onchange = () => renderActivity();
  main.querySelector('#newgroup').onclick = act(async () => {
    const name = prompt('Name the group (e.g. "Taiwan Trip")')?.trim();
    if (name) { await online('create_group', { name }); renderGroups(); }
  });
  renderBugs();
  main.querySelector('#newbug').onclick = act(async () => {
    const said = prompt('What went wrong?')?.trim();
    if (said) { await online('report_bug', { title: said.split('\n')[0].slice(0, 100), details: said }); renderBugs(); }
  });
  renderKeys();
  main.querySelector('#newkey').onclick = act(async () => {
    const name = prompt('What is this key for? (e.g. "Claude Code on laptop")');
    if (!name) return;
    const key = await rpc('create_api_key', { name }).catch((err) => { throw isOffline(err) ? new Error('Creating a key needs an internet connection.') : err; });
    await renderKeys();
    main.querySelector('#newkeybox').innerHTML = `
      <div class="card">
        <strong>New key for ${esc(name)}</strong>
        <span class="muted">It won't be shown again. Copy it, then run the command for your computer to save it where agents look for it.</span>
        <div class="row"><code style="word-break:break-all">${esc(key)}</code><button id="copykey">Copy</button></div>
        ${Object.entries(SAVE_KEY).map(([os, cmd]) => `<span class="muted">${os}</span><code style="word-break:break-all">${esc(cmd)}</code>`).join('')}
        <span class="muted">Then ask your agent for what you want, e.g. "add a new page to https://zoox101.github.io/potluck/".</span>
      </div>`;
    main.querySelector('#copykey').onclick = act(async () => {
      await navigator.clipboard.writeText(key);
      main.querySelector('#copykey').textContent = 'Copied';
    });
  });
}

async function renderKeys() {
  const box = main.querySelector('#keys');
  let keys;
  try { keys = await rpc('list_api_keys'); } catch (err) {
    if (!isOffline(err)) throw err;
    box.innerHTML = '<p class="muted">Agent keys can be listed and changed when you\'re online.</p>';
    return;
  }
  box.innerHTML = keys.map((k) => `
    <div class="card">
      <strong>${esc(k.name)}</strong>
      <span class="muted">Created ${new Date(k.created_at).toLocaleDateString()}</span>
      <div class="row"><button data-revoke="${k.id}">Revoke</button></div>
    </div>`).join('') || '<p class="muted">No agent keys yet.</p>';
  box.querySelectorAll('[data-revoke]').forEach((b) => (b.onclick = act(async () => {
    if (!confirm('Revoke this key? Agents using it will stop working.')) return;
    await rpc('revoke_api_key', { id: b.dataset.revoke });
    renderKeys();
  })));
}

// Apps open from the copy kept on this device; one not kept yet is downloaded first.
// `path` is what follows the id in the address: the place inside the app a link points to.
// An app is shown once it has drawn its content (it says so, see sdk.js), so there is no blank or half-drawn page
// first; one that takes longer than this is shown as it is.
const REVEAL = 250;
async function renderGui(id, turn, path) {
  const opened = performance.now();
  let tapped = !!navigator.userActivation?.isActive; // not a reload, or coming back
  let listed = info.guis.find((g) => g.id === id);
  renderTop(listed?.name ?? 'Loading…', listed);
  store.warm(id);
  if (listed) noLongerNew(id);
  let gui = await store.gui(id);
  const kept = !!gui;
  if (!gui) {
    try {
      gui = await store.fetchGui(id);
      // New since the last sync, such as a link an agent just gave: the device has to hear which tables it uses.
      if (!guiInfo(store, id)) { await withTimeout(store.sync()).catch(() => {}); if (turn === renders && store.info) info = { ...store.info, email: info.email }; }
    } catch (err) {
      if (turn !== renders) return;
      if (!isOffline(err)) throw err;
      main.innerHTML = `<div class="login"><h2>Not on this device yet</h2>
        <p class="muted">This app hasn't been downloaded to this device. Open it once with an internet connection and it will work offline after that.</p>
        <div class="row"><button id="retry">Try again</button></div></div>`;
      main.querySelector('#retry').onclick = act(render);
      return;
    }
  }
  if (turn !== renders) return;
  listed = guiInfo(store, id) ?? listed;
  const meta = listed ?? gui;
  renderTop(meta.name, meta, String(gui.version));
  document.title = `${meta.name} · Potluck`;
  main.className = 'full';
  main.innerHTML = '';
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-popups allow-top-navigation-by-user-activation');
  frame.allow = 'clipboard-write *'; // the page has no origin of its own to name
  frame.title = meta.name;
  frame.className = 'opening';
  main.append(frame);
  const reveal = () => frame.classList.remove('opening');
  setTimeout(reveal, REVEAL);
  let ms = null;
  const unbridge = bridge(frame, id, {
    version: gui.version,
    drawn() { if (ms === null) ms = Math.round(performance.now() - opened); reveal(); },
    leave(url) {
      if (!tapped || !/^(?!javascript|data|blob|file)[a-z][a-z0-9+.-]*:/i.test(url)) return;
      tapped = false;
      location.href = url;
    },
    seen(report) { reportApp(id, gui.version, { ...report, ms: kept && !document.hidden ? ms : null }); },
  });
  const unvisit = recordVisit(id, gui.version, tapped);
  const unwatch = watchAppVersion(id, gui.version);
  const unfeedback = watchFeedback(id, gui.version);
  cleanup = () => { unvisit(); unbridge(); unwatch(); unfeedback(); document.title = 'Potluck'; };
  const doc = withTheme(await withLibrary(gui.doc));
  if (turn !== renders) return;
  frame.srcdoc = withSdk(doc, path);
  drawAsks(id);
}

// The version in the top bar, colored by what we know: green when checked and newest, gray when offline or not
// checked yet (it may be behind), amber while a newer one downloads, and a blue pill once it's on this device,
// which updates when tapped.
const VERSION_STATES = {
  current: 'Up to date', unknown: "Not checked for updates yet (offline or still syncing)", pending: '', update: '',
};
function setVersionState(kind, detail = '', onUpdate = null) {
  const slot = topBar.querySelector('#verstate');
  if (!slot || !slot.dataset.label) return;
  const label = slot.dataset.label, about = slot.dataset.about;
  const note = detail || VERSION_STATES[kind] || '';
  slot.dataset.kind = kind;
  slot.innerHTML = kind === 'update'
    ? `<button class="top-version ver-update" id="appupdate" title="${esc(note)}" aria-label="${esc(`${label}. ${note}`)}">${label}${icon('arrow-up')}</button>`
    : `<small class="top-version ver-${kind}" title="${esc(`${about}. ${note}`)}">${label}<span class="sr-only">. ${esc(note)}</span></small>`;
  if (kind === 'update') slot.querySelector('button').onclick = onUpdate;
}
// Has this page seen a sync go through, with nothing failing since? Only then is "newest" known.
let checkedOnline = false;
const checked = () => checkedOnline ? 'current' : 'unknown';

// The open app keeps running the version it started with. A sync that keeps a newer one on this device turns
// the check into Update; tapping reloads the app there (at the same place: the path stays in the address).
function watchAppVersion(id, running) {
  let turn = 0;
  const check = async () => {
    const mine = ++turn;
    const kept = (await store.gui(id).catch(() => null))?.version ?? running;
    const listed = store.info?.guis?.find((g) => g.id === id)?.version ?? running;
    if (mine !== turn || location.hash.split('/')[2] !== id) return;
    if (kept > running) setVersionState('update', `Version ${kept} is ready: tap to update`, act(render));
    else if (listed > running) setVersionState('pending', `Version ${listed} is downloading`);
    else setVersionState(checked());
  };
  check();
  return store.onStatus(() => { check(); });
}

// The site itself: a new deploy installs in the background; Update reloads into it.
function drawShellVersion() {
  if (!topBar.querySelector('#verstate') || location.hash.replace(/^#\/?/, '') !== '') return;
  if (newShell) setVersionState('update', 'A new version of Potluck is ready: tap to update', () => location.reload());
  else if (shellReg?.installing) setVersionState('pending', 'A new version of Potluck is downloading');
  else setVersionState(checked());
}

// Potluck's component library (ui/) comes with the shell, so apps that load it get the newest, at once and offline.
const LIBRARY_FILES = { '1.js': 'ui/1.js?v=dev', '1.css': 'ui/1.css?v=dev' };
const library = Object.fromEntries(Object.entries(LIBRARY_FILES).map(([name, url]) => [name, fetch(url).then((r) => (r.ok ? r.text() : null)).catch(() => null)]));
// Light or dark, as chosen in Settings on this device; null follows the device. An app only sees the device's own
// setting, so for a choice its prefers-color-scheme tests (in CSS and matchMedia alike) become always or never true.
const THEME = 'potluck:theme';
const theme = () => { try { return localStorage.getItem(THEME); } catch { return null; } };
const barColors = [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => [m, m.content]);
function applyTheme() {
  const t = theme();
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  for (const [m, own] of barColors) m.content = t ? barColors[t === 'dark' ? 1 : 0][1] : own;
}
applyTheme();
function withTheme(doc) {
  const t = theme();
  if (!t) return doc;
  return doc.replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi, (_, x) => (x.toLowerCase() === t ? '(min-width: 0px)' : '(max-width: 0px)'))
    .replace(/(color-scheme\s*:\s*|name=["']color-scheme["']\s+content=["'])(?:light dark|dark light)/gi, (_, start) => start + t);
}

async function withLibrary(doc) {
  const texts = Object.fromEntries(await Promise.all(Object.entries(library).map(async ([name, text]) => [name, await text])));
  const file = (url) => texts[url?.match(LIBRARY)?.[1]];
  return doc
    .replace(/<script\b[^>]*?\ssrc\s*=\s*["'](https:[^"']+)["'][^>]*>\s*<\/script>/gi, (tag, url) => (file(url) ? `<script>${file(url).replace(/<(?=\/script|script|!--)/gi, '\\x3c')}</script>` : tag))
    .replace(/<link\b[^>]*?\shref\s*=\s*["'](https:[^"']+)["'][^>]*>/gi, (tag, url) => (file(url) ? `<style>${file(url)}</style>` : tag));
}

// Put the SDK first in <head> so GUI scripts can use `db` right away.
function withSdk(code, path) {
  try { path = decodeURIComponent(path); } catch {}
  const shell = location.href.split('#')[0];
  const sdk = `${SDK}<script>db.path = ${JSON.stringify(path).replace(/</g, '\\u003c')}; window.__potluckShell = ${JSON.stringify(shell).replace(/</g, '\\u003c')};</script>`;
  return /<head[^>]*>/i.test(code) ? code.replace(/<head[^>]*>/i, (m) => m + sdk) : sdk + code;
}

// Links between apps. The tap in the app changes the address itself (see sdk.js), so the new history entry is the
// person's own and Safari's back swipe returns to the app that linked; this marks that entry as reached by a
// link, for db.back. If the address hasn't changed shortly after (the browser didn't let the app change it),
// the shell opens the app itself.
let linkTo = null, linkTimer = 0;
const asHash = (hash) => new URL(hash, location.href).hash;
function followLink(hash) {
  const to = asHash(hash);
  clearTimeout(linkTimer);
  linkTo = null;
  if (location.hash === to) { history.replaceState({ ...history.state, linked: true }, '', location.href); return; }
  linkTo = to;
  linkTimer = setTimeout(() => {
    if (linkTo !== to) return;
    linkTo = null;
    if (location.hash === to) return;
    history.pushState({ linked: true }, '', to);
    act(render)();
  }, 600);
}
addEventListener('hashchange', () => {
  if (!linkTo || location.hash !== linkTo) return;
  clearTimeout(linkTimer);
  linkTo = null;
  history.replaceState({ ...history.state, linked: true }, '', location.href);
});

// ---------- telemetry ----------
// What happens on this device, for its owner and their agents to look back at (recent_events, and Activity in
// Settings): see 20270103000000_telemetry.sql. Kept here until sent, so it covers time offline too.
const KEEP_EVENTS = 500;
const eventsKey = (uid) => `potluck:events:${uid}`;
const session = Math.random().toString(36).slice(2, 10);
const deviceId = () => {
  try { return localStorage.getItem('potluck:device') ?? (localStorage.setItem('potluck:device', session), session); } catch { return session; }
};
const device = (() => {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Win/.test(ua) ? 'Windows' : 'Computer';
  return `${kind} ${navigator.standalone || matchMedia('(display-mode: standalone)').matches ? 'app' : 'browser'}`;
})();
let events = [], eventsOf = null, sendingEvents = false;
function forgetEvents(uid) { events = []; eventsOf = null; localStorage.removeItem(eventsKey(uid)); localStorage.removeItem('potluck:device'); }
function keepEvents() {
  if (!eventsOf) return;
  try { events.length ? localStorage.setItem(eventsKey(eventsOf), JSON.stringify(events)) : localStorage.removeItem(eventsKey(eventsOf)); } catch {}
}
function record(event, what = null, { gui, version, detail, ms } = {}) {
  if (!store) return;
  if (eventsOf !== store.uid) {
    keepEvents();
    eventsOf = store.uid;
    try { events = JSON.parse(localStorage.getItem(eventsKey(eventsOf))) ?? []; } catch { events = []; }
  }
  events.push({ id: crypto.randomUUID(), at: new Date().toISOString(), device, device_id: deviceId(), session, gui, version, event, what, detail, ms });
  if (events.length > KEEP_EVENTS) events = events.slice(-KEEP_EVENTS);
}
async function sendEvents() {
  if (sendingEvents || !events.length || !navigator.onLine || store?.uid !== eventsOf) return;
  sendingEvents = true;
  const batch = events.slice(0, 200), sent = new Set(batch.map((e) => e.id));
  try {
    await rpc('record_events', { events: batch });
    events = events.filter((e) => !sent.has(e.id));
    keepEvents();
  } catch (err) {
    if (!isOffline(err)) { events = events.filter((e) => !sent.has(e.id)); keepEvents(); console.warn('[potluck] telemetry', err); } // refused: it would be again
  } finally { sendingEvents = false; }
}
setInterval(sendEvents, 10000);
// On the window, so that it runs after the open app has noted that it was left.
addEventListener('visibilitychange', () => { if (document.hidden) { keepEvents(); sendEvents(); } });
addEventListener('pagehide', keepEvents);
watchTaps((event, what, detail) => record(event, what, { detail }));

// Notes that an app was opened, and how long it was on screen each time.
function recordVisit(id, version, tapped) {
  let since = document.hidden ? null : Date.now();
  record('open', null, { gui: id, version, detail: { tapped } });
  const left = () => { if (since && Date.now() - since > 1000) record('left', null, { gui: id, version, ms: Date.now() - since }); since = null; };
  const onVisibility = () => { if (document.hidden) left(); else since = Date.now(); };
  document.addEventListener('visibilitychange', onVisibility);
  return () => { document.removeEventListener('visibilitychange', onVisibility); left(); };
}

// How an app opened on this device, once per version, for the agents that work on it (check_app).
function reportApp(id, version, { width, too_wide, widest, error, ms }) {
  const key = `potluck:reported:${store.uid}`;
  let sent = {};
  try { sent = JSON.parse(localStorage.getItem(key)) ?? {}; } catch {}
  const mark = `${version}${error ? ' error' : ''}`;
  if (sent[id] === mark || !navigator.onLine) return;
  rpc('report_app', { id, version, report: { width, too_wide, widest, error, ms } })
    .then(() => localStorage.setItem(key, JSON.stringify({ ...sent, [id]: mark })), () => {});
}

// Relay a GUI's db calls to the device copy, and its subscriptions to the device copy's change events.
function bridge(frame, id, on = {}) {
  const s = store;
  const unsubs = [];
  let opening = true, tap = null; // the last control pressed in the app
  const send = (msg) => frame.contentWindow?.postMessage(msg, '*');
  const onMessage = async (e) => {
    if (e.source !== frame.contentWindow) return;
    const m = e.data || {};
    if (m.type === 'call') {
      try {
        if (m.method === 'rows') Object.values(m.args.wanted).forEach(([table]) => mustUse(s, id, table));
        if (opening && m.method === 'rows') { opening = false; s.used(id, Object.values(m.args.wanted).map(([table]) => table)); }
        const data = m.method === 'offline' ? await offerDownload(id, m.args) : m.method === 'save' ? await saveFile(id, on.version, m.args) : await (m.method === 'connect' ? recordCall(m.args || {}, () => handle(s, m.method, m.args || {}, id)) : handle(s, m.method, m.args || {}, id));
        send({ type: 'reply', id: m.id, data });
      } catch (err) {
        send({ type: 'reply', id: m.id, error: err.message });
      }
    }
    if (m.type === 'event' && ['tap', 'change', 'error'].includes(m.event)) {
      const what = String(m.what ?? '').slice(0, 120);
      if (m.event === 'tap') tap = { what, by: m.detail?.by, at: Date.now() };
      record(m.event, what, { gui: id, version: on.version, detail: m.detail });
    }
    if (m.type === 'open' && /^#\/gui\/[\w-]+(\/|$)/.test(m.hash)) followLink(m.hash);
    if (m.type === 'path') {
      history.replaceState(history.state, '', `${location.hash.split('/').slice(0, 3).join('/')}${m.path ? `/${encodeURIComponent(m.path)}` : ''}`);
      rememberPlace(s.uid);
    }
    if (m.type === 'leave') on.leave?.(String(m.url));
    if (m.type === 'drawn') on.drawn?.();
    if (m.type === 'seen') on.seen?.(m.report ?? {});
    if (m.type === 'back') history.state?.linked ? history.back() : (location.hash = '#/');
    if (m.type === 'geo-watch') watchLocation(m.sub, !!m.precise);
    if (m.type === 'geo-stop') stopLocation(m.sub);
    if (m.type === 'subscribe' && mayUse(s, id, String(m.table))) {
      unsubs.push(s.subscribe(String(m.table), (payload) => send({ type: 'change', sub: m.sub, payload })));
      nudgeOnChange(s, String(m.table));
    }
  };
  // A connector call, with the tap it followed: nothing there means the app started it by itself. One that keeps asking
  // by itself, as a remote does for the TV's volume, is noted once a minute, so it doesn't push out the rest.
  const noted = new Map();
  const recordCall = async ({ connector, action, saved }, go) => {
    if (saved) return go();
    const began = Date.now();
    const after = tap && began - tap.at < 5000 ? { tap: tap.what, by: tap.by } : {};
    const note = (error) => {
      const what = `${connector} ${action}`;
      if (!after.tap && !error) { if (began - (noted.get(what) ?? 0) < 60_000) return; noted.set(what, began); }
      record('connector', what, { gui: id, version: on.version, ms: Date.now() - began, detail: { ...after, ...(error ? { error: String(error.message).slice(0, 200) } : {}) } });
    };
    try { const out = await go(); note(); return out; } catch (err) { note(err); throw err; }
  };
  // Location for the app: read here (a sandboxed frame can't ask for it), only while the page is on screen.
  const watches = new Map(); // sub -> {precise, id}
  const startWatch = (sub, w) => {
    if (!navigator.geolocation) { send({ type: 'geo', sub, error: 'Location is not available on this device' }); return; }
    w.id = navigator.geolocation.watchPosition(
      ({ coords: c, timestamp }) => send({ type: 'geo', sub, position: { lat: c.latitude, lng: c.longitude, accuracy: c.accuracy, heading: c.heading, speed: c.speed, at: timestamp } }),
      (err) => send({ type: 'geo', sub, error: err.code === 1 ? 'Location permission was denied' : err.message || 'Location unavailable' }),
      { enableHighAccuracy: w.precise, maximumAge: w.precise ? 5000 : 30000 }); // no timeout: standing still isn't an error
  };
  const pauseWatch = (w) => { if (w.id != null) navigator.geolocation.clearWatch(w.id); w.id = null; };
  const watchLocation = (sub, precise) => { const w = { precise, id: null }; watches.set(sub, w); if (!document.hidden) startWatch(sub, w); };
  const stopLocation = (sub) => { const w = watches.get(sub); if (w) pauseWatch(w); watches.delete(sub); };
  const onVisibility = () => watches.forEach((w, sub) => (document.hidden ? pauseWatch(w) : w.id == null && startWatch(sub, w)));
  document.addEventListener('visibilitychange', onVisibility);
  unsubs.push(() => { document.removeEventListener('visibilitychange', onVisibility); watches.forEach(pauseWatch); watches.clear(); });
  addEventListener('message', onMessage);
  unsubs.push(s.onStatus((status) => send({ type: 'sync', status })));
  frame.addEventListener('load', () => send({ type: 'sync', status: s.status }));
  return () => { removeEventListener('message', onMessage); unsubs.forEach((u) => u()); };
}

// Gives the person a file an app made (db.save): the share sheet on a phone or tablet, a download on a computer. Only
// with a tap: when the app's own tap is too long ago, or there was none, a button here asks for one.
async function saveFile(id, version, { name, file }) {
  if (!(file instanceof Blob)) throw new Error('db.save needs a name and the data');
  const f = new File([file], String(name).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').replace(/^\.+/, '').slice(-100) || 'file', { type: file.type || 'application/octet-stream' });
  const share = /^(iPhone|iPad|Android)/.test(device) && navigator.canShare?.({ files: [f] });
  const give = async () => {
    if (share) return navigator.share({ files: [f] }).then(() => true, (err) => { if (err.name === 'AbortError') return false; throw err; });
    // As plain bytes: a page an app made must never open as one of Potluck's own.
    const url = URL.createObjectURL(new Blob([f], { type: 'application/octet-stream' }));
    Object.assign(document.createElement('a'), { href: url, download: f.name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return true;
  };
  const done = (saved) => { if (saved) record('save', f.name, { gui: id, version }); return saved; };
  if (navigator.userActivation?.isActive) {
    try { return done(await give()); } catch (err) { if (err.name !== 'NotAllowedError') throw err; } // too long since the tap
  }
  document.querySelector('.save-file')?.close();
  const box = Object.assign(document.createElement('dialog'), { className: 'card save-file' });
  box.innerHTML = `<strong>Save ${esc(f.name)}?</strong><span class="muted">From ${esc(guiInfo(store, id)?.name ?? 'this app')}</span>
    <div class="row"><button class="primary" data-save>${share ? 'Save or share' : 'Save'}</button><button data-no>Cancel</button></div>`;
  document.body.append(box);
  return new Promise((resolve, reject) => {
    let saving = false;
    const shut = () => { if (!saving) { resolve(false); box.remove(); } };
    box.onclose = shut;
    addEventListener('hashchange', () => box.close(), { once: true });
    box.querySelector('[data-no]').onclick = () => box.close();
    box.querySelector('[data-save]').onclick = () => { saving = true; give().then((ok) => resolve(done(ok)), reject).finally(() => box.remove()); };
    box.showModal();
  });
}

// An app reaches only the tables approved for it (`reads`), its own group's files, and its own metadata. Its
// frame has no other way in, so checking here is enough; SQL is checked on the server.
const guiInfo = (s, id) => s.info?.guis?.find((g) => g.id === id);
const mayUse = (s, id, table) => !!guiInfo(s, id)?.reads.includes(table);
function mustUse(s, id, table) {
  if (mayUse(s, id, table)) return;
  throw new Error(guiInfo(s, id)?.asks?.tables.includes(table) ? `This app is waiting for permission to use ${table}`
    : `This app can't use ${table}: list it in the app's \`reads\``);
}

// Rows are read and written on the device; SQL and schema changes need the server. `id`: the app asking (none:
// the shell itself).
async function handle(s, method, args, id = null) {
  if (FILE_METHODS[method]) return FILE_METHODS[method](args, id);
  if (!ALLOWED.has(method)) throw new Error(`Unknown method ${method}`);
  if (id && 'table_name' in args) mustUse(s, id, String(args.table_name));
  if (id && method === 'create_table') args = { name: args.name, columns: args.columns, gui: id };
  switch (method) {
    case 'rows': return s.rowsOf(args.wanted);
    case 'query': return s.query(args.sql, id);
    case 'users': return s.users();
    case 'insert_row': return s.insert(args.table_name, args.data);
    case 'insert_rows': return s.insertRows(args.table_name, args.rows);
    case 'update_row': return s.update(args.table_name, args.id, args.data);
    case 'delete_row': return s.remove(args.table_name, args.id);
    case 'describe': {
      const d = s.describe(), g = guiInfo(s, id);
      return id && d ? { ...d, tables: d.tables.filter((t) => mayUse(s, id, t.table)), guis: d.guis.filter((x) => x === g) } : d;
    }
    case 'sync_now': return s.sync();
    case 'connect': return connect(s, args, id);
    case 'usage_totals': try {
      const totals = await rpc(method);
      s.keepResult(method, totals);
      return totals;
    } catch (err) {
      const last = isOffline(err) ? await s.keptResult(method) : null;
      if (last) return last;
      throw err;
    }
    default:
      try {
        const out = await rpc(method, args);
        await s.sync(); // so the new table or column is on the device before the app uses it
        return out;
      } catch (err) {
        throw isOffline(err) ? new Error(`${method} needs an internet connection. Try again when you're online.`) : err;
      }
  }
}

// The connect function carries out connectors, and the server decides who may use which. Asking the person before an
// action that wants it is the shell's part, since an app could draw a question of its own.
async function callConnect(body) {
  const session = (await withTimeout(sb.auth.getSession()).catch(() => null))?.data?.session;
  if (!session) throw offlineError('Not signed in right now');
  const res = await fetchWithTimeout(`${SUPABASE_URL}/functions/v1/connect`, {
    method: 'POST', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, 35000);
  const data = await res.json().catch(() => { throw offlineError('Unexpected reply from the server'); });
  if (res.ok) return data;
  throw res.status >= 500 ? offlineError(data.message ?? res.statusText) : new Error(data.message ?? res.statusText);
}
async function connect(s, { connector, action, args = {}, saved = false }, gui) {
  const kept = `connect\n${connector}\n${action}\n${JSON.stringify(args)}`;
  if (saved) return s.keptResult(kept);
  const ask = { connector, action, args, gui };
  try {
    let r = await callConnect(ask);
    if (r.confirm) {
      const given = Object.entries(args).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`.slice(0, 300)).join('\n');
      if (!confirm(`${guiInfo(s, gui)?.name ?? 'This app'} wants to:\n\n${r.confirm}${given ? `\n\n${given}` : ''}\n\nGo ahead?`)) throw new Error('Not done: you said no');
      r = await callConnect({ ...ask, confirmed: true });
    }
    if (r.refused) { s.syncSoon(0); throw new Error(r.refused); } // it may have just asked for permission
    if (r.unavailable) throw offlineError(r.unavailable);
    if (!r.changes) s.keepResult(kept, r.data);
    return r.data;
  } catch (err) {
    if (!isOffline(err)) throw err;
    const last = await s.keptResult(kept);
    if (last !== null) return last;
    throw err;
  }
}

// Live updates from the server only tell the device to sync; changes reach apps from the device copy.
const nudges = new Map(); // table -> realtime channel
function nudgeOnChange(s, table) {
  if (nudges.has(table)) return;
  const [schema, name] = table.split('.');
  nudges.set(table, sb.channel(`sync-${table}`)
    .on('postgres_changes', { event: '*', schema, table: name }, () => { if (store === s) s.syncSoon(200); })
    .subscribe());
}

// ---------- the device copy and its sync ----------

function openStore(user) {
  store = new Store({ uid: user.id, rpc });
  const s = store;
  caches.delete(`potluck-files-${s.uid}`); // from before downloads were a choice; this line can go in 2027
  s.onStatus(drawSyncStatus);
  s.onStatus((st) => {
    if (st.state === 'synced') checkedOnline = true;
    else if (st.state === 'offline' || st.state === 'error') checkedOnline = false;
    if (st.state === 'synced' && shellReg && Date.now() - shellChecked > 300_000) { shellChecked = Date.now(); shellReg.update().catch(() => {}); }
    drawShellVersion();
  });
  s.onProblem((message) => toast(message));
  s.onInfo((fresh) => {
    if (s !== store || !fresh?.me) return;
    info = { ...fresh, email: user.email };
    const [, route, id] = location.hash.split('/');
    if ((!route || route === 'view') && drawer.hidden && !home?.busy) renderDashboard();
    if (route === 'settings') { renderGroups(); renderFunctions(); }
    if (route === 'gui') { appChanged(); drawFunctions(id); }
    tidyFiles(s).catch((err) => console.warn('[potluck] files not tidied', err));
  });
  s.syncSoon(0);
}

// Sync whenever there might be a connection: every 30 seconds while the page is visible, on coming back
// to the page, and when the browser reports a connection.
setInterval(() => { if (document.visibilityState === 'visible') store?.sync().catch(() => {}); }, 30000);
addEventListener('online', () => store?.syncSoon(0));
addEventListener('focus', () => store?.syncSoon(0));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') store?.syncSoon(0); });

// Sync icons (Lucide clouds), built in so they show with no connection.
const CLOUDS = {
  idle: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  ok: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>', // up to date is the usual state: a plain cloud
  pending: '<path d="M12 13v8"/><path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/><path d="m8 17 4-4 4 4"/>',
  off: '<path d="m2 2 20 20"/><path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193"/><path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07"/>',
  error: '<path d="M12 12v4"/><path d="M12 20h.01"/><path d="M17 18h.5a1 1 0 0 0 0-9h-1.79A7 7 0 1 0 7 17.708"/>',
};
const SYNC_LABELS = {
  idle: 'Not synced yet', syncing: 'Syncing…', synced: 'Up to date', offline: 'Offline', error: 'Sync problem',
};
function syncSummary(st) {
  if (st.state === 'syncing') return 'Syncing…';
  if (st.pending) return `${st.pending} change${st.pending === 1 ? '' : 's'} waiting to sync`;
  return SYNC_LABELS[st.state] ?? st.state;
}
// The cloud stays still through the routine: a change that uploads within a few seconds and the background
// sync every half minute don't touch it. It changes for what needs attention (offline, a failed sync, changes
// still waiting after SLOW_SYNC_MS) and pulses only during a sync someone asked for (Sync now) or the very
// first one. The panel and the button's label always tell the exact state.
const SLOW_SYNC_MS = 10_000;
let pendingSince = 0, pendingTimer = null, manualSync = false, shownTone = 'idle';
function drawSyncStatus() {
  const button = topBar.querySelector('#syncstatus');
  if (!button || !store) return;
  const st = store.status;
  if (!st.pending) { pendingSince = 0; clearTimeout(pendingTimer); }
  else if (!pendingSince) { pendingSince = Date.now(); clearTimeout(pendingTimer); pendingTimer = setTimeout(drawSyncStatus, SLOW_SYNC_MS + 50); }
  const stuck = !!st.pending && Date.now() - pendingSince >= SLOW_SYNC_MS;
  const settled = st.state === 'error' ? 'error' : st.state === 'offline' ? 'off' : stuck ? 'pending' : st.lastSync || st.state === 'synced' ? 'ok' : 'idle';
  const prev = shownTone;
  let tone = settled;
  if (st.state === 'syncing') {
    if (manualSync || !st.lastSync) tone = 'syncing';
    else tone = prev === 'off' || prev === 'error' ? prev : stuck ? 'pending' : 'ok'; // background: keep what was shown
  }
  if (tone !== 'syncing') button.querySelector('svg').innerHTML = CLOUDS[tone];
  button.dataset.tone = shownTone = tone;
  button.querySelector('.count').textContent = st.pending && tone !== 'ok' && tone !== 'idle' ? String(st.pending) : '';
  drawDownload(); // also sets the button's label and redraws the panel if it's open
}

const ago = (t) => {
  if (!t) return 'never';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleString();
};
function drawSyncPanel() {
  const panel = document.getElementById('syncpanel');
  if (!panel || !store) return;
  const st = store.status;
  const what = {
    syncing: 'Sending your changes and fetching everyone else\'s.',
    synced: 'Everything on this device matches the server.',
    offline: 'No working connection. Everything still works here; changes sync when the connection is back.',
    error: st.message || 'Syncing failed.',
    idle: 'Syncs as soon as there is a connection.',
  }[st.state] ?? '';
  panel.innerHTML = `
    <strong>${esc(syncSummary(st))}</strong>
    <span class="muted">${esc(what)}</span>
    <span class="muted">Last synced ${esc(ago(st.lastSync))}${st.pending ? ` · ${st.pending} change${st.pending === 1 ? '' : 's'} waiting` : ''}</span>
    ${st.problems.length ? `<div class="problems">${st.problems.map((p) => `<p class="error">${esc(p.message)} <span class="muted">${esc(ago(p.at))}</span></p>`).join('')}</div>` : ''}
    <div class="row"><button id="syncnow" ${st.state === 'syncing' ? 'disabled' : ''}>Sync now</button></div>
    ${downloadSection()}`;
  wireDownloadSection(panel);
  panel.querySelector('#syncnow').onclick = async () => {
    const n = String(Number(panel.dataset.asked ?? 0) + 1);
    panel.dataset.asked = n;
    manualSync = true;
    try { await store?.sync(); } finally { manualSync = false; drawSyncStatus(); }
    panel.dataset.done = n; // the sync this click asked for has finished (tests wait on it)
  };
}
function toggleSyncPanel(e) {
  e.stopPropagation();
  let panel = document.getElementById('syncpanel');
  if (!panel) {
    panel = Object.assign(document.createElement('div'), { id: 'syncpanel', className: 'sync-panel card', hidden: true });
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Sync status');
    document.body.append(panel);
  }
  panel.hidden = !panel.hidden;
  if (!panel.hidden) drawSyncPanel();
}
function closeSyncPanel() { const p = document.getElementById('syncpanel'); if (p) p.hidden = true; }
addEventListener('click', (e) => { if (!e.target.closest('#syncpanel, #syncstatus')) closeSyncPanel(); });
addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeSyncPanel(); closeFeedbackPanel(); } });

function toast(message, ms = 8000) {
  const box = Object.assign(document.createElement('div'), { className: 'toast', role: 'status', textContent: message });
  document.body.append(box);
  setTimeout(() => box.remove(), ms);
  box.onclick = () => box.remove();
}

// ---------- files ----------

// Private file storage for apps, in the `files` bucket. Paths start with the owner's username; apps upload
// into the viewer's own folder (given a path relative to it) and read anyone's files. Files an app has
// shown are kept on the device (in the Cache API), so they show offline too; a file is handed to the app
// as a Blob. Uploading, listing fresh and removing need a connection.
const FILE_LINK_SECONDS = 24 * 3600;
const files = () => sb.storage.from('files');
const fileCache = () => caches.open(`potluck-files2-${store.uid}`);
const fileKey = (path) => new URL(`potluck-cache/${store.uid}/file/${path.split('/').map(encodeURIComponent).join('/')}`, location.href).href;
const cleanPath = (p) => {
  const path = String(p ?? '').replace(/^\/+/, '');
  if (!path || path.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error(`Invalid file path "${p}"`);
  return path;
};
// Storage calls report a lost connection as an error, not a thrown one.
const storageError = (error, what) => (/fetch|network|abort|timeout/i.test(`${error.name} ${error.message}`)
  ? new Error(`${what} needs an internet connection. Try again when you're online.`) : new Error(error.message));
async function parallel(items, n, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => { while (queue.length) await fn(queue.shift()); }));
}
// Each kept file is marked with its group. An app gets only files of its own group, or that it was allowed, also offline.
const GROUP = 'X-Potluck-Group';
const keepFile = async (path, blob, group) => (await fileCache()).put(fileKey(path),
  new Response(blob, { headers: { 'Content-Type': blob.type || 'application/octet-stream', [GROUP]: group ?? '' } }));
async function keptFile(cache, path, id) {
  const hit = await cache.match(fileKey(path));
  if (!hit) return null;
  const app = guiInfo(store, id);
  return !app?.group || hit.headers.get(GROUP) === app.group || app.borrows?.includes(path) ? hit : null;
}
// Signed links for the files this app may read: [{path, signedUrl, group}], signedUrl null for any it may not.
async function signFiles(paths, id) {
  let allowed;
  try { allowed = await rpc('open_files', { paths, gui: id }); } catch (err) { return { error: err }; }
  const mine = paths.filter((p) => p in allowed);
  const { data, error } = mine.length ? await files().createSignedUrls(mine, FILE_LINK_SECONDS) : { data: [] };
  if (error) return { error };
  const urls = new Map(data.map((d) => [d.path, d.signedUrl]));
  return { data: paths.map((path) => ({ path, signedUrl: urls.get(path) ?? null, group: allowed[path] })) };
}
// After groups change: forget files no longer shared with this member, and mark those kept before groups existed.
async function tidyFiles(s) {
  const groups = new Set((s.info?.groups ?? []).map((g) => g.id));
  if (!groups.size) return;
  const cache = await caches.open(`potluck-files2-${s.uid}`), unmarked = [];
  for (const req of await cache.keys()) {
    const group = (await cache.match(req))?.headers.get(GROUP);
    if (group === null) unmarked.push(req); else if (group && !groups.has(group)) await cache.delete(req);
  }
  if (!unmarked.length) return;
  const pathOf = (req) => new URL(req.url).pathname.split(`/${s.uid}/file/`)[1].split('/').map(decodeURIComponent).join('/');
  const allowed = await rpc('allowed_files', { paths: unmarked.map(pathOf) });
  for (const req of unmarked) {
    const path = pathOf(req);
    if (!(path in allowed)) { await cache.delete(req); continue; }
    const blob = await (await cache.match(req)).blob();
    await cache.put(req, new Response(blob, { headers: { 'Content-Type': blob.type || 'application/octet-stream', [GROUP]: allowed[path] ?? '' } }));
  }
}

// Keep what is stored at `path` before it's deleted (moved aside) or replaced (copied aside), so that can be undone.
async function setAside(path, how, removed) {
  const [me, ...rest] = path.split('/');
  const trash = `${me}/.trash/${crypto.randomUUID()}/${rest.join('/')}`;
  const { error } = await files()[how](path, trash);
  if (error) {
    if (/not.?found/i.test(`${error.name} ${error.message}`)) return; // nothing there yet
    throw storageError(error, removed ? 'Removing files' : 'Uploading');
  }
  await rpc('file_set_aside', { path, trash, removed });
}
async function restoreFile(change) {
  const { path, trash } = await rpc('file_to_restore', { change });
  await setAside(path, 'move', false); // whatever has taken its place
  const { error } = await files().copy(trash, path);
  if (error) throw storageError(error, 'Restoring files');
  await rpc('file_restored', { change });
  await (await fileCache()).delete(fileKey(path));
}

const FILE_METHODS = {
  async file_upload({ path, file, contentType }, id) {
    const full = `${info.me}/${cleanPath(path)}`;
    const type = contentType || file?.type || 'application/octet-stream';
    await rpc('register_file', { path: full, gui: id }).catch((err) => { throw isOffline(err) ? new Error("Uploading needs an internet connection. Try again when you're online.") : err; });
    await setAside(full, 'copy', false);
    const { error } = await files().upload(full, file, { upsert: true, contentType: type });
    if (error) throw storageError(error, 'Uploading');
    await keepFile(full, new Blob([file], { type }), guiInfo(store, id)?.group).catch(() => {});
    return full;
  },
  // {path: Blob}, or the signed link if a copy couldn't be kept, or {error} if it can't be had.
  async file_urls({ paths }, id) {
    const list = [...new Set((paths || []).map(cleanPath))].slice(0, 500);
    const out = {};
    const cache = await fileCache();
    const missing = [];
    for (const p of list) {
      const hit = await keptFile(cache, p, id);
      if (hit) out[p] = await hit.blob(); else missing.push(p);
    }
    if (!missing.length) return out;
    const { data, error } = await signFiles(missing, id);
    if (error) {
      const offline = isOffline(error) || /fetch|network|abort|timeout/i.test(`${error.name} ${error.message}`);
      for (const p of missing) out[p] = { error: offline ? `${p} isn't on this device yet, and there's no connection` : error.message };
      return out;
    }
    await parallel(data, 6, async (d) => {
      if (!d.signedUrl) { out[d.path] = { error: `File not found: ${d.path}` }; return; }
      try {
        const res = await fetchWithTimeout(d.signedUrl, {}, 60000);
        if (!res.ok) throw new Error(res.statusText);
        const blob = await res.blob();
        await keepFile(d.path, blob, d.group);
        out[d.path] = blob;
      } catch {
        out[d.path] = d.signedUrl;
      }
    });
    return out;
  },
  async file_list({ folder }, id) {
    const dir = folder ? cleanPath(folder) : info.me;
    const key = `potluck:files:${store.uid}:${id}:${dir}`;
    try {
      const { data, error } = await files().list(dir, { limit: 1000, sortBy: { column: 'name', order: 'asc' } });
      if (error) throw storageError(error, 'Listing files');
      const all = data.filter((f) => f.id).map((f) => ({ path: `${dir}/${f.name}`, size: f.metadata?.size ?? null, type: f.metadata?.mimetype ?? null, updated_at: f.updated_at }));
      const allowed = await rpc('allowed_files', { paths: all.map((f) => f.path), gui: id });
      const list = all.filter((f) => f.path in allowed);
      try { localStorage.setItem(key, JSON.stringify(list)); } catch {}
      return list;
    } catch (err) {
      const kept = localStorage.getItem(key);
      if (kept) return JSON.parse(kept);
      throw err;
    }
  },
  async file_remove({ path }, id) {
    const full = cleanPath(path);
    if (!full.startsWith(`${info.me}/`)) throw new Error('You can only remove your own files');
    if (!(full in await rpc('allowed_files', { paths: [full], gui: id }))) throw new Error(`File not found: ${full}`);
    await setAside(full, 'move', true);
    await (await fileCache()).delete(fileKey(full));
    return full;
  },
};

// ---------- feedback ----------

// Anyone who sees an app can leave a note on it: something to fix or add. Notes are part of the app's own
// description, so they work offline and go where it goes; agents read them there, fix the app and tick them off (see llms.txt).
let feedback = { id: null, version: null, rows: [], ready: false };
function watchFeedback(id, version) {
  const s = store;
  feedback = { id, version, rows: [], ready: false };
  let was;
  const load = () => {
    const rows = s && guiInfo(s, id)?.feedback, now = JSON.stringify(rows);
    if (feedback.id !== id || !rows || now === was) return;
    was = now;
    Object.assign(feedback, { rows, ready: true });
    drawFeedback();
  };
  load();
  const unsub = s?.onInfo(load);
  return () => { unsub?.(); if (feedback.id === id) feedback = { id: null, version: null, rows: [], ready: false }; closeFeedbackPanel(); };
}
function drawFeedback() {
  const button = topBar.querySelector('#feedback');
  if (!button) return;
  const open = feedback.rows.filter((r) => !r.done).length;
  button.hidden = !feedback.ready;
  button.querySelector('.count').textContent = open ? String(open) : '';
  const label = open ? `Feedback on this app: ${open} open` : 'Feedback on this app';
  button.title = label;
  button.setAttribute('aria-label', label);
  if (!document.getElementById('feedbackpanel')?.hidden) drawFeedbackPanel();
}
function toggleFeedbackPanel(e) {
  e.stopPropagation();
  let panel = document.getElementById('feedbackpanel');
  if (!panel) {
    panel = Object.assign(document.createElement('div'), { id: 'feedbackpanel', className: 'sync-panel feedback-panel card', hidden: true });
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Feedback on this app');
    document.body.append(panel);
  }
  closeSyncPanel();
  panel.hidden = !panel.hidden;
  if (!panel.hidden) { drawFeedbackPanel(true); panel.querySelector('#fbnote')?.focus(); }
}
function closeFeedbackPanel() { for (const p of document.querySelectorAll('#feedbackpanel, #sharepanel, #functionspanel')) p.hidden = true; }
addEventListener('click', (e) => { if (!e.target.closest('#feedbackpanel, #feedback, #sharepanel, #share, #functionspanel, #functions')) closeFeedbackPanel(); });
function drawFeedbackPanel(fresh = false) {
  const panel = document.getElementById('feedbackpanel');
  if (!panel) return;
  const draft = fresh ? '' : panel.querySelector('#fbnote')?.value ?? '';
  const showDone = panel.querySelector('details')?.open ?? false;
  const name = info?.guis.find((g) => g.id === feedback.id)?.name ?? 'this app';
  const open = feedback.rows.filter((r) => !r.done), done = feedback.rows.filter((r) => r.done);
  const item = (r) => `<li${r.done ? ' class="done"' : ''}><label><input type="checkbox" data-fbdone="${esc(r.id)}"${r.done ? ' checked' : ''}>
      <span class="fb-note">${esc(r.note)}</span></label>
      <small class="muted">${esc(r.by ?? 'someone')} · ${esc(ago(Date.parse(r.at)))}${r.version ? ` · v${esc(r.version)}` : ''}${r.path ? ` · ${esc(decodeSafe(r.path))}` : ''}</small></li>`;
  panel.innerHTML = `
    <strong>Feedback on ${esc(name)}</strong>
    <span class="muted">Something to fix or add? Notes stay with the app until someone ticks them off.</span>
    <textarea id="fbnote" rows="3" placeholder="What should change?" aria-label="Your feedback"></textarea>
    <div class="row"><button class="primary" id="fbsend" disabled>Add</button></div>
    ${open.length ? `<ul class="fb-list">${open.map(item).join('')}</ul>` : '<span class="muted">No open notes.</span>'}
    ${done.length ? `<details${showDone ? ' open' : ''}><summary class="muted">${done.length} done</summary><ul class="fb-list">${done.map(item).join('')}</ul></details>` : ''}`;
  const note = panel.querySelector('#fbnote'), send = panel.querySelector('#fbsend');
  note.value = draft;
  send.disabled = !draft.trim();
  note.oninput = () => { send.disabled = !note.value.trim(); };
  note.onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send.click(); };
  send.onclick = act(async () => {
    const text = note.value.trim();
    if (!text || !feedback.id) return;
    const path = location.hash.split('/').slice(3).join('/');
    send.disabled = true;
    note.value = '';
    await store.addFeedback(feedback.id, { note: text, path: path || null, version: Number(feedback.version) || null });
    toast('Thanks! Your note was added', 2000);
  });
  panel.querySelectorAll('[data-fbdone]').forEach((box) => (box.onchange = act(async () => {
    await store.tickFeedback(Number(box.dataset.fbdone), box.checked);
  })));
}
// ---------- functions ----------

// What an app does by itself (see llms.txt). The server runs them; here they can be seen, tried and turned off. In an
// app that has some, the top bar has a button, with a dot when one failed.
const functionsOf = (id) => info?.guis.find((g) => g.id === id)?.functions ?? [];
const troubled = (f) => Boolean(f.stopped || (f.on && f.last_run && ['failed', 'lost'].includes(f.last_run.status)));
const moment = (at) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const functionTitle = (f) => { const t = f.name.replaceAll('-', ' '); return t[0].toUpperCase() + t.slice(1); };
function functionItem(id, f) {
  const when = [f.watches.length && `when ${f.watches.map(tableTitle).join(' or ')} changes`, f.every && `every ${f.every}`, f.daily && `daily at ${f.daily.split(' ')[0]}`].filter(Boolean).join(', ') || 'when it asks to';
  const run = f.last_run, last = !run ? 'Not run yet' : run.status === 'running' ? 'Running now' : `Last ran ${ago(Date.parse(run.at))}${run.status === 'done' ? '' : `: ${run.error}`}`;
  return `<li data-fn="${esc(id)} ${esc(f.name)}"><strong>${esc(functionTitle(f))}${f.on ? '' : ' <span class="muted">(off)</span>'}</strong>
    <small class="muted">Runs ${esc(when)}, as ${f.runs_as === info.me ? 'you' : esc(f.runs_as ?? 'nobody')}${f.on && f.next_run ? ` · next ${esc(moment(f.next_run))}` : ''}</small>
    <small class="${troubled(f) ? 'fn-error' : 'muted'}">${esc(f.stopped ?? last)}</small>
    <div class="row">${f.on ? '<button data-run>Run now</button>' : ''}<button data-turn="${f.on ? 'off' : 'on'}">Turn ${f.on ? 'off' : 'on'}</button><button data-runs>Recent runs</button></div>
    <div data-list></div></li>`;
}
function wireFunctions(box, redraw) {
  box.querySelectorAll('[data-fn]').forEach((el) => {
    const [id, name] = el.dataset.fn.split(' ');
    el.querySelector('[data-turn]').onclick = act(async (e) => { await online('set_function', { id, name, turned_on: e.currentTarget.dataset.turn === 'on' }); redraw(); });
    const run = el.querySelector('[data-run]');
    if (run) run.onclick = act(async () => { await online('run_function', { id, name }); redraw(); toast('It runs within a minute', 3000); });
    el.querySelector('[data-runs]').onclick = act(async () => {
      const runs = await rpc('recent_runs', { id, name, max_runs: 10 }).catch((err) => { throw isOffline(err) ? new Error('This needs an internet connection.') : err; });
      const why = { data: 'its data changed', time: 'it was time', retry: 'trying again' };
      el.querySelector('[data-list]').innerHTML = `<ul class="changes">${runs.map((r) => `<li><span>${r.status === 'done' ? 'Went fine' : r.status === 'running' ? 'Running now' : `Failed: ${esc(r.error)}`}${r.log ? `<br>${r.log.map(esc).join('<br>')}` : ''}<small class="muted">${esc(moment(r.at))} · ${esc(why[r.reason])}</small></span></li>`).join('') || '<li class="muted">None yet.</li>'}</ul>`;
    });
  });
}
function drawFunctions(id) {
  const button = topBar.querySelector('#functions'), list = functionsOf(id);
  if (!button) return;
  const failed = list.filter(troubled).length, label = failed ? 'What this app does by itself: something failed' : 'What this app does by itself';
  button.hidden = !list.length;
  button.classList.toggle('failed', failed > 0);
  button.title = label;
  button.setAttribute('aria-label', label);
}
function toggleFunctionsPanel(e, id) {
  e.stopPropagation();
  let panel = document.getElementById('functionspanel');
  const open = !panel || panel.hidden;
  closeSyncPanel();
  closeFeedbackPanel();
  if (!open) return;
  if (!panel) {
    panel = Object.assign(document.createElement('div'), { id: 'functionspanel', className: 'sync-panel feedback-panel card' });
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'What this app does by itself');
    document.body.append(panel);
  }
  const draw = () => {
    panel.innerHTML = `<strong>What this app does by itself</strong><ul class="fn-list">${functionsOf(id).map((f) => functionItem(id, f)).join('')}</ul>`;
    wireFunctions(panel, () => { draw(); drawFunctions(id); });
  };
  panel.hidden = false;
  draw();
}
function renderFunctions() {
  const box = main.querySelector('#background');
  if (!box) return;
  const apps = info.guis.filter((g) => g.functions?.length).sort((a, b) => b.functions.some(troubled) - a.functions.some(troubled) || a.name.localeCompare(b.name));
  box.innerHTML = apps.map((g) => `<div class="card"><strong>${tile(g, 'sm')} ${esc(g.name)}</strong><ul class="fn-list">${g.functions.map((f) => functionItem(g.id, f)).join('')}</ul></div>`).join('') || '<span class="muted">None yet. Your agent adds them to apps.</span>';
  hydrateTiles(box);
  wireFunctions(box, renderFunctions);
}

const decodeSafe = (x) => { try { return decodeURIComponent(x); } catch { return x; } };

// ---------- groups, sharing and what an app may use ----------

// Every app, table and file is in one group; the people in it see it. The server enforces all of this, and
// refuses agent keys for whatever shares something.
const groupOf = (g) => info?.groups?.find((x) => x.id === g?.group);
const tableTitle = (t) => { const [owner, name] = t.split('.'); return `${name.replaceAll('_', ' ')}${owner === info.me ? '' : ` (${owner}'s)`}`; };
const people = (names) => { const o = names.filter((n) => n !== info.me); return o.length > 1 ? `${o.slice(0, -1).join(', ')} and ${o.at(-1)}` : o[0] ?? ''; };

// Something that needs the server, then this device brought up to date with it.
async function online(fn, args) {
  const out = await rpc(fn, args).catch((err) => { throw isOffline(err) ? new Error('This needs an internet connection.') : err; });
  await store.sync();
  info = { ...store.info, email: info.email };
  return out;
}

function renderGroups() {
  const box = main.querySelector('#groups');
  if (!box) return;
  const everyone = store.users().map((u) => u.username);
  box.innerHTML = (info.groups ?? []).map((g) => {
    const mine = g.owner === info.me, apps = info.guis.filter((x) => x.group === g.id).length;
    const others = everyone.filter((n) => !g.members.includes(n)).sort();
    return `<div class="card" data-group="${esc(g.id)}">
      <strong class="group-name">${mine ? `<input type="color" value="${esc(g.color)}" aria-label="Color of ${esc(g.name)}" title="Color around its apps">` : `<i style="background:${esc(g.color)}"></i>`}${esc(g.name)}</strong>
      <span class="muted">${apps} app${apps === 1 ? '' : 's'}${g.personal ? ' · only you' : ` · made by ${mine ? 'you' : esc(g.owner)}`}</span>
      ${g.personal ? '' : `<ul class="members">${g.members.map((n) => `<li>${esc(n)}${n === info.me ? ' (you)' : ''}${mine && n !== info.me ? `<button data-remove="${esc(n)}" aria-label="Remove ${esc(n)}">Remove</button>` : ''}</li>`).join('')}</ul>
      <div class="row">${mine ? `${others.length ? `<select aria-label="Add someone"><option value="">Add someone…</option>${others.map((n) => `<option>${esc(n)}</option>`).join('')}</select>` : ''}
        <button data-rename>Rename</button><button data-delete>Delete</button>` : '<button data-leave>Leave</button>'}</div>`}
    </div>`;
  }).join('');
  box.querySelectorAll('[data-group]').forEach((card) => {
    const g = info.groups.find((x) => x.id === card.dataset.group), group_id = g.id;
    const on = (sel, event, fn) => card.querySelectorAll(sel).forEach((el) => { el[event] = act(async () => { await fn(el); renderGroups(); }); });
    const theirs = (n) => { const l = info.guis.filter((x) => x.group === g.id && x.owner === n).map((x) => x.name); return l.length ? `\n\nThese go with ${n === info.me ? 'you' : n}: ${l.join(', ')}.` : ''; };
    on('select', 'onchange', async (el) => {
      const username = el.value;
      if (!username) return;
      const inside = info.guis.filter((x) => x.group === g.id).map((x) => x.name), tables = info.tables.filter((t) => t.group === g.id).length;
      if (confirm(`Add ${username} to ${g.name}?\n\nThey'll see everything in it, now and later: ${inside.length ? inside.join(', ') : 'no apps yet'}${tables ? `, and all the data in ${tables} table${tables === 1 ? '' : 's'}` : ''}.`)) await online('add_to_group', { group_id, username });
    });
    on('[type=color]', 'onchange', (el) => online('color_group', { group_id, color: el.value }));
    on('[data-remove]', 'onclick', async (el) => { if (confirm(`Remove ${el.dataset.remove} from ${g.name}?${theirs(el.dataset.remove)}`)) await online('remove_from_group', { group_id, username: el.dataset.remove }); });
    on('[data-leave]', 'onclick', async () => { if (confirm(`Leave ${g.name}? You'll lose what others share there.${theirs(info.me)}`)) await online('remove_from_group', { group_id, username: info.me }); });
    on('[data-rename]', 'onclick', async () => { const name = prompt('New name', g.name)?.trim(); if (name && name !== g.name) await online('rename_group', { group_id, name }); });
    on('[data-delete]', 'onclick', async () => { if (confirm(`Delete ${g.name}?\n\nNothing in it is lost: everything goes back to whoever made it, private to them.`)) await online('delete_group', { group_id }); });
  });
}

// A key goes from this page to the connect function, which seals it; nothing can show it again.
function renderConnectors() {
  const box = main.querySelector('#connectors');
  if (!box) return;
  const list = info.connectors ?? [], homes = info.homes ?? [];
  box.innerHTML = list.map((c) => {
    const mine = c.owner === info.me, group = groupOf(c), actions = Object.entries(c.actions);
    return `<div class="card" data-connector="${esc(c.connector)}">
      <strong>${esc(tableTitle(c.connector))}</strong>
      <span>${esc(c.description)}</span>
      <span class="muted">${c.home ? `At ${esc(c.home.name)} · ${c.home.connected ? 'connected' : 'not connected right now'}` : esc(c.address.replace('https://', ''))} · ${group?.personal ? 'only you' : `shared with ${esc(group?.name)}`}</span>
      <details><summary>What it can do</summary><ul>${actions.map(([, a]) => `<li>${esc(a.description)}${a.confirm ? ' <span class="muted">(asks you each time)</span>' : ''}</li>`).join('')}</ul></details>
      ${c.key_goes && c.needs_key ? (mine ? `<form class="keyform"><label><span>Its key, which will only ever be sent to <strong>${esc(c.address.replace('https://', ''))}</strong></span><input type="password" name="key" autocomplete="off" required></label><button class="primary">Save key</button></form>` : `<span class="muted">Waiting for ${esc(c.owner)} to enter its key.</span>`) : ''}
      ${mine ? `<div class="row"><select aria-label="Move to a group"><option value="">Move to…</option>${info.groups.filter((g) => g.id !== c.group).map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}</select>
        ${c.key_goes && !c.needs_key ? '<button data-nokey>Remove key</button>' : ''}<button data-delete>Delete</button></div>` : ''}
    </div>`;
  }).join('') + homes.map((h) => `<div class="card" data-home="${esc(h.id)}"><strong>${esc(h.name)}</strong><span class="muted">A computer of yours that carries out connectors at home.</span><div class="row"><button data-disconnect>Disconnect</button></div></div>`).join('')
    || '<span class="muted">None yet.</span>';
  const redo = (fn) => act(async (e) => { if (await fn(e) !== false) { renderConnectors(); renderChanges(); } });
  box.querySelectorAll('[data-connector]').forEach((card) => {
    const c = list.find((x) => x.connector === card.dataset.connector), title = tableTitle(c.connector);
    const on = (sel, event, fn) => { const el = card.querySelector(sel); if (el) el[event] = redo(fn); };
    on('.keyform', 'onsubmit', async (e) => {
      const field = e.target.elements.key, key = field.value;
      field.value = '';
      await callConnect({ set_key: c.connector, address: c.address, key }).catch((err) => { throw isOffline(err) ? new Error('Saving a key needs an internet connection.') : err; });
      await store.sync();
      info = { ...store.info, email: info.email };
      toast('Key saved', 2500);
    });
    on('select', 'onchange', async (e) => {
      const to = info.groups.find((g) => g.id === e.target.value);
      e.target.value = '';
      if (!to) return false;
      const who = people(to.members);
      if (!confirm(`Move ${title} to ${to.name}?\n\n${who ? `${who} and the apps there can use it${c.key_goes ? ' with your key, which they never see' : ''}: ${Object.values(c.actions).map((a) => a.description).join('; ')}.` : 'Only you will be able to use it.'}`)) return false;
      await online('move_connector', { name: c.connector, group_id: to.id });
    });
    on('[data-nokey]', 'onclick', async () => { if (!confirm(`Remove the key for ${title}?\n\nIt stops working until you enter one again. This can't be undone.`)) return false; await online('remove_connector_key', { connector: c.connector }); });
    on('[data-delete]', 'onclick', async () => { if (!confirm(`Delete ${title}?\n\nApps that use it stop working. You can undo this.`)) return false; await online('delete_connector', { name: c.connector }); });
  });
  box.querySelectorAll('[data-home]').forEach((card) => {
    const h = homes.find((x) => x.id === card.dataset.home);
    card.querySelector('[data-disconnect]').onclick = redo(async () => { if (!confirm(`Disconnect ${h.name}?\n\nIts connectors go too, and apps that use them stop working. This can't be undone.`)) return false; await online('delete_home', { id: h.id }); });
  });
}

// What can be undone, newest first. An undo is a change too, so it then shows up here itself.
async function renderChanges(show = 10) {
  const box = main.querySelector('#changes');
  if (!box) return;
  let list;
  try { list = await rpc('recent_changes', { max_changes: show + 1 }); } catch (err) {
    box.innerHTML = `<span class="muted">${isOffline(err) ? 'Undo needs an internet connection.' : esc(err.message)}</span>`;
    return;
  }
  const when = (at) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  box.innerHTML = list.length ? `<ul class="changes">${list.slice(0, show).map((c, i) => `<li><span>${esc(c.what)}<small class="muted">${esc(when(c.at))} · ${c.by === info.me ? (c.agent ? 'your agent' : 'you') : `${esc(c.by ?? 'admin')}${c.agent ? "'s agent" : ''}`}</small></span><button data-undo="${i}" aria-label="Undo: ${esc(c.what)}">Undo</button></li>`).join('')}</ul>
    ${list.length > show ? '<div class="row"><button data-more>Show more</button></div>' : ''}` : '<span class="muted">Nothing to undo.</span>';
  box.querySelector('[data-more]')?.addEventListener('click', () => renderChanges(show + 30));
  box.querySelectorAll('[data-undo]').forEach((b) => {
    b.onclick = act(async () => {
      const c = list[b.dataset.undo];
      if (!confirm(`Undo this?\n\n${c.what}`)) return;
      b.disabled = true;
      try {
        let out = null;
        if (c.undo.fn === 'files') await restoreFile(c.undo.args.change); else out = await rpc(c.undo.fn, c.undo.args);
        await store.sync();
        info = { ...store.info, email: info.email };
        toast(out?.note ?? (out?.skipped ? `${out.restored} row(s) put back; ${out.skipped} couldn't be` : 'Undone'), 4000);
      } finally { renderGroups(); renderChanges(show); }
    });
  });
}

// What happened on this person's devices, newest first.
const EVENTS = {
  open: (e) => `Opened${e.detail?.tapped ? '' : ' without a tap'}`,
  left: (e) => `On screen for ${e.ms < 60000 ? `${Math.round(e.ms / 1000)} s` : `${Math.round(e.ms / 60000)} min`}`,
  tap: (e) => `${e.detail?.by === 'code' ? 'The app itself pressed' : e.detail?.by === 'keyboard' ? 'Pressed (keyboard)' : 'Tapped'} “${e.what}”`,
  change: (e) => `Set “${e.what}” to ${e.detail?.to === true ? 'on' : e.detail?.to === false ? 'off' : e.detail?.to}`,
  connector: (e) => `Called ${e.what}${e.detail?.tap ? ` after “${e.detail.tap}”` : ', not after a tap'}${e.detail?.error ? `: ${e.detail.error}` : ''}`,
  save: (e) => `Saved ${e.what}`,
  error: (e) => `Error: ${e.what}`,
};
async function renderActivity(show = 10) {
  const box = main.querySelector('#activity'), gui = main.querySelector('#activityof')?.value;
  if (!box) return;
  let list;
  await sendEvents();
  try { list = await rpc('recent_events', { max_events: show + 1, ...(gui ? { gui_id: gui } : {}) }); } catch (err) {
    box.innerHTML = `<span class="muted">${isOffline(err) ? 'Activity needs an internet connection.' : esc(err.message)}</span>`;
    return;
  }
  if (gui !== main.querySelector('#activityof')?.value) return;
  const when = (at) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
  box.innerHTML = list.length ? `<ul class="changes">${list.slice(0, show).map((e) => `<li><span>${esc(EVENTS[e.event]?.(e) ?? e.event)}<small class="muted">${esc([e.app ?? (e.gui ? 'A deleted app' : 'Potluck'), when(e.at), e.device].filter(Boolean).join(' · '))}</small></span></li>`).join('')}</ul>
    ${list.length > show ? '<div class="row"><button data-more>Show more</button></div>' : ''}` : '<span class="muted">Nothing yet.</span>';
  box.querySelector('[data-more]')?.addEventListener('click', () => renderActivity(show + 50));
}

async function renderBugs(status = 'open') {
  const box = main.querySelector('#bugs');
  if (!box) return;
  let list;
  try { list = await rpc('bug_reports', { status }); } catch (err) {
    box.innerHTML = `<span class="muted">${isOffline(err) ? 'Bug reports need an internet connection.' : esc(err.message)}</span>`;
    return;
  }
  const when = (at) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  box.innerHTML = `${list.length ? `<ul class="changes bugs">${list.map((b) => `<li><details><summary>${esc(b.title)}<small class="muted">${esc([b.agent ? `${b.agent} for ${b.by}` : b.by, b.app, when(b.last_at), b.times > 1 && `${b.times} times`, b.status !== 'open' && b.status].filter(Boolean).join(' · '))}</small></summary>
      <p>${esc(b.details)}</p>${b.note ? `<p><strong>Outcome:</strong> ${esc(b.note)}</p>` : ''}
      ${b.errors ? `<small class="muted">Failed calls just before</small><ul>${b.errors.map((e) => `<li><code>${esc(e.what)}</code> ${esc(e.error)}</li>`).join('')}</ul>` : ''}</details>
      <button data-bug="${b.id}" data-to="${b.status === 'open' ? 'fixed' : 'open'}">${b.status === 'open' ? 'Mark fixed' : 'Reopen'}</button></li>`).join('')}</ul>` : `<span class="muted">${status === 'open' ? 'None open.' : 'None yet.'}</span>`}
    <div class="row"><button data-bugs="${status === 'open' ? 'all' : 'open'}">${status === 'open' ? 'Show closed' : 'Only open'}</button></div>`;
  box.querySelector('[data-bugs]').onclick = (e) => renderBugs(e.currentTarget.dataset.bugs);
  for (const b of box.querySelectorAll('[data-bug]')) b.onclick = act(async () => { await online('update_bug', { id: +b.dataset.bug, status: b.dataset.to }); renderBugs(status); });
}

function toggleSharePanel(e, id) {
  e.stopPropagation();
  let panel = document.getElementById('sharepanel');
  if (!panel) {
    panel = Object.assign(document.createElement('div'), { id: 'sharepanel', className: 'sync-panel share-panel card', hidden: true });
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Sharing');
    document.body.append(panel);
  }
  const show = panel.hidden;
  closeSyncPanel();
  closeFeedbackPanel();
  panel.hidden = !show;
  if (show) drawSharePanel(panel, id);
}
function drawSharePanel(panel, id) {
  const g = info.guis.find((x) => x.id === id), group = groupOf(g);
  if (!group) { panel.hidden = true; return; }
  const mine = g.owner === info.me;
  const others = store.users().map((u) => u.username).filter((n) => n !== info.me).sort();
  panel.innerHTML = `
    <strong>${group.personal ? 'Only you can see this app' : `Shared with ${esc(group.name)}`}</strong>
    ${group.personal ? '' : `<span class="muted">${esc(people(group.members) || 'Nobody else is in this group yet')}</span>`}
    ${mine ? `<label>Move to <select id="moveto"><option value="">Choose a group…</option>${info.groups.filter((x) => x.id !== group.id).map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('')}</select></label>
      <label class="check" id="sharedrow" hidden><input type="checkbox" id="takeshared" checked> <span></span></label>
      ${info.groups.length < 2 ? '<span class="muted">Make a group in <a href="#/settings">Settings</a> to share it.</span>' : ''}` : `<span class="muted">Only ${esc(g.owner)} can move it.</span>`}
    ${others.length ? `<label>Give a copy to <select id="copyto"><option value="">Choose someone…</option>${others.map((n) => `<option>${esc(n)}</option>`).join('')}</select></label>
      <span class="muted">A copy has its own empty data.</span>` : ''}
    <span class="muted">Uses ${esc([...g.reads, ...(g.connectors ?? [])].map(tableTitle).join(', ') || 'no data')}.</span>`;
  // What it shares with apps that would stay behind, and whether to take that along.
  const preview = mine ? rpc('move_preview', { id }) : null;
  const count = (n) => `${n.toLocaleString()} file${n === 1 ? '' : 's'}`;
  const things = (tables, n, links = []) => [...tables.map(tableTitle), ...links.map((c) => `the connector ${tableTitle(c)}`), ...(n ? [count(n)] : [])].join(', ');
  preview?.then((p) => {
    if (!p.shared.length) return;
    panel.querySelector('#sharedrow span').textContent = `Take along what other apps use too: ${p.shared.map((x) => `${things(x.tables, x.files, x.connectors)} (${x.app})`).join('; ')}`;
    panel.querySelector('#sharedrow').hidden = false;
  }).catch(() => {}); // offline: moving says so
  const pick = (sel, fn) => { const el = panel.querySelector(sel); if (el) el.onchange = act(async () => { const v = el.value; el.value = ''; if (v) await fn(v); }); };
  pick('#moveto', async (to) => {
    const target = info.groups.find((x) => x.id === to);
    const p = await preview.catch(() => rpc('move_preview', { id })), take = panel.querySelector('#takeshared').checked;
    const moves = p.tables.filter((t) => take || !p.shared.some((x) => x.tables.includes(t))), stays = g.reads.filter((t) => !p.tables.includes(t) && info.tables.find((x) => x.table === t)?.group !== to);
    const lost = group.members.filter((n) => !target.members.includes(n));
    const who = people(target.members);
    const lines = [who ? `${who} will see this app${moves.length ? ` and everything in: ${moves.map(tableTitle).join(', ')}` : ''}${p.files ? ', with its files' : ''}.` : 'Only you will see it.'];
    const links = (p.connectors ?? []).filter((c) => take || !p.shared.some((x) => x.connectors.includes(c)));
    if (who && links.length) lines.push(`They can also use ${links.map((c) => `your connector ${tableTitle(c)}`).join(' and ')}${links.some((c) => info.connectors?.find((x) => x.connector === c)?.key_goes) ? ', which works with your key (they never see it)' : ''}.`);
    if (lost.length) lines.push(`${people(lost) || 'Others'} will lose it.`);
    if (stays.length) lines.push(`Not moved: ${stays.map(tableTitle).join(', ')}. Only people who already see that data will see it in the app.`);
    if (p.shared.length) {
      const apps = p.shared.map((x) => `${x.app} (${things(x.tables, x.files, x.connectors)})`).join(', '), stay = p.shared.length === 1 ? 'stays' : 'stay';
      lines.push(take ? `Other apps use some of this too, and ${stay} in ${group.name}: ${apps}. It will stop working there for anyone who isn't in ${target.name}.`
        : `Left in ${group.name}, because other apps there use it: ${apps}. Only people in ${group.name} will see it in this app.`);
    }
    if (!confirm(`Move ${g.name} to ${target.name}?\n\n${lines.join('\n\n')}`)) return;
    await online('move_app', { id, group_id: to, shared: take });
    panel.hidden = true;
    toast(`Moved to ${target.name}`, 2500);
    render();
  });
  pick('#copyto', async (username) => {
    if (!confirm(`Give ${username} a copy of ${g.name}?\n\nThey get the app with empty data, not yours.`)) return;
    await online('offer_copy', { id, username });
    toast(`${username} will see it on their apps page`, 3500);
  });
}

// What the open app asks for, above it, until someone answers.
function drawAsks(id) {
  document.getElementById('asks')?.remove();
  const g = info?.guis.find((x) => x.id === id), tables = g?.asks?.tables ?? [], folders = g?.asks?.files ?? [], connectors = g?.asks?.connectors ?? [];
  if (!tables.length && !folders.length && !connectors.length) return;
  const from = (t) => { const x = groupOf({ group: info.tables.find((y) => y.table === t)?.group }); return x ? ` in ${x.name}` : ''; };
  const box = Object.assign(document.createElement('div'), { id: 'asks', className: 'card' });
  box.innerHTML = `<strong>${esc(g.name)} asks to use</strong>
    <ul>${tables.map((t) => `<li>Your data: ${esc(tableTitle(t))}${esc(from(t))}</li>`).join('')}${folders.map((f) => `<li>Your files: ${f.files.toLocaleString()} in ${esc(f.folder)}${esc(groupOf(f) ? ` in ${groupOf(f).name}` : '')}</li>`).join('')}${connectors.map((c) => `<li>A connector: ${esc(tableTitle(c))}, ${esc(info.connectors?.find((x) => x.connector === c)?.description ?? '')}</li>`).join('')}</ul>
    <span class="muted">People who can edit this app could use it to see that data${connectors.length ? ' and use that connector' : ''}.</span>
    <div class="row"><button class="primary" id="allow">Allow</button><button id="refuse">Don't allow</button></div>`;
  main.prepend(box);
  const answer = (allow) => act(async () => { await online('approve_app', { id, tables, folders: folders.map((f) => f.folder), connectors, allow }); render(); });
  box.querySelector('#allow').onclick = answer(true);
  box.querySelector('#refuse').onclick = answer(false);
}
// A sync brought news while an app is open: it asks for something new, or it's no longer shared.
function appChanged() {
  const id = location.hash.split('/')[2];
  if (!info.guis.some((g) => g.id === id)) {
    if (main.querySelector('iframe')) { toast('This app is no longer shared with you'); location.hash = '#/'; }
    return;
  }
  drawAsks(id);
}

// ---------- downloads ----------

// An app lists the files it needs to work fully offline (db.offline). The top bar offers them as one
// download. The choice is kept per device, as the list of files downloaded; when the app later lists
// other files, the new ones are fetched and the old ones deleted.
const downloads = new Map(); // app id -> {id, paths, bytes, done, run, waiting}
const choiceKey = (id) => `potluck:download:${store.uid}:${id}`;
const chosen = (id) => JSON.parse(localStorage.getItem(choiceKey(id)));
const isSaved = (d) => d.done === d.paths.length;

async function offerDownload(id, { paths, bytes }) {
  const d = downloads.get(id) ?? { id, done: 0, waiting: [] };
  d.paths = [...new Set(paths.map(cleanPath))];
  d.bytes = Number(bytes) || 0;
  downloads.set(id, d);
  if (chosen(id)) startDownload(d); else drawDownload();
  return new Promise((ok) => d.waiting.push(ok));
}

async function startDownload(d) {
  const run = d.run = {}; // a newer run, or none, stops this one
  const before = chosen(d.id) ?? [];
  localStorage.setItem(choiceKey(d.id), JSON.stringify(d.paths));
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear it
  try {
    await deleteFiles(before.filter((p) => !d.paths.includes(p)));
    const cache = await fileCache();
    const have = new Set((await cache.keys()).map((r) => r.url));
    const missing = d.paths.filter((p) => !have.has(fileKey(p)));
    d.done = d.paths.length - missing.length;
    drawDownload();
    for (let i = 0; i < missing.length && d.run === run; i += 200) {
      const { data, error } = await signFiles(missing.slice(i, i + 200), d.id);
      if (error) throw error;
      await parallel(data, 4, async ({ path, signedUrl, group }) => {
        if (d.run !== run) return;
        if (!signedUrl) throw new Error(`File not found: ${path}`);
        const blob = await fetchFile(signedUrl);
        if (d.run !== run) return;
        await keepFile(path, blob, group);
        if (d.run !== run) return;
        d.done++;
        drawDownload();
      });
    }
    if (d.run === run && isSaved(d)) d.waiting.splice(0).forEach((ok) => ok(true));
  } catch (err) {
    console.warn('[potluck] download stopped', err);
    if (d.run === run && err.name === 'QuotaExceededError') toast('Not enough space on this device');
  }
  if (d.run === run) { d.run = null; drawDownload(); markDownloads(); }
}

// On the apps page, a check on every app whose download is all on this device.
async function markDownloads() {
  const marks = [...main.querySelectorAll('.marks')].filter((el) => chosen(el.dataset.app));
  if (!marks.length) return;
  const have = new Set((await (await fileCache()).keys()).map((r) => r.url));
  for (const el of marks) {
    if (el.querySelector('.downloaded') || !chosen(el.dataset.app)?.every((p) => have.has(fileKey(p)))) continue;
    el.insertAdjacentHTML('afterbegin', `<span class="badge downloaded" title="Downloaded">${icon('circle-check')}<span class="sr-only">Downloaded</span></span>`);
  }
}

async function fetchFile(url, tries = 3) {
  try {
    const res = await fetchWithTimeout(url, {}, 60000);
    if (!res.ok) throw new Error(res.statusText);
    return await res.blob();
  } catch (err) {
    if (tries <= 1) throw err;
    return fetchFile(url, tries - 1);
  }
}

// Delete files from this device, except those another downloaded app needs.
async function deleteFiles(paths) {
  if (!paths.length) return;
  const prefix = choiceKey('');
  const needed = new Set(Object.keys(localStorage).filter((k) => k.startsWith(prefix)).flatMap((k) => JSON.parse(localStorage.getItem(k))));
  const cache = await fileCache();
  await Promise.all(paths.filter((p) => !needed.has(p)).map((p) => cache.delete(fileKey(p))));
}

async function removeDownload(d) {
  d.run = null;
  const paths = chosen(d.id) ?? [];
  localStorage.removeItem(choiceKey(d.id));
  d.done = 0;
  drawDownload();
  await deleteFiles(paths);
}

// An app's download lives with sync: the cloud in the top bar gets a small mark (an arrow while it's offered, a
// ring while it downloads, a check once it's on this device), and its panel has the button. Removing it is a
// separate, quieter link there, so a tap on the check never offers to delete it.
function currentDownload() {
  const [, route, id] = location.hash.split('/');
  const d = route === 'gui' && store && downloads.get(id);
  if (!d || !d.paths.length) return null;
  const size = `${Math.max(1, Math.round(d.bytes / 1e6))} MB`;
  const percent = Math.floor(100 * d.done / d.paths.length);
  const state = !chosen(id) ? 'off' : d.run && !isSaved(d) ? 'busy' : isSaved(d) ? 'saved' : 'stopped';
  return { d, id, size, percent, state };
}
const DOWNLOAD_LABELS = {
  off: (x) => `Not downloaded for offline use (${x.size})`,
  busy: (x) => `Downloading for offline use, ${x.percent}%`,
  saved: (x) => `Downloaded for offline use (${x.size})`,
  stopped: (x) => `Download paused at ${x.percent}%`,
};
function drawDownload() {
  const button = topBar.querySelector('#syncstatus');
  if (!button) return;
  const x = currentDownload();
  const mark = button.querySelector('.dl');
  if (!x) { delete button.dataset.download; if (mark) mark.innerHTML = ''; }
  else {
    button.dataset.download = x.state;
    if (mark) mark.innerHTML = x.state === 'busy' ? `<span class="ring" style="--p:${x.percent}%"></span>` : icon(x.state === 'saved' ? 'arrow-down-to-line' : 'arrow-down');
  }
  if (store) {
    const sync = syncSummary(store.status);
    const label = x ? `${sync}. ${DOWNLOAD_LABELS[x.state](x)}` : sync;
    button.title = label;
    button.setAttribute('aria-label', `Sync status: ${label}`);
  }
  if (!document.getElementById('syncpanel')?.hidden) drawSyncPanel();
}
function downloadSection() {
  const x = currentDownload();
  if (!x) return '';
  const what = {
    off: `This app has ${x.size} of files (maps, photos and the like). Download them to use it fully offline.`,
    busy: 'Keeps going while the app is open.',
    saved: 'Everything this app needs is on this device, so it works fully offline.',
    stopped: 'Stopped before it finished. It picks up where it left off.',
  }[x.state];
  const button = {
    off: `${icon('download')}Download (${x.size})`, busy: 'Stop', stopped: `${icon('download')}Resume`, saved: '',
  }[x.state];
  return `<div class="offline-use" data-state="${x.state}">
    <strong>${esc(DOWNLOAD_LABELS[x.state](x))}</strong>
    ${x.state === 'busy' ? `<span class="bar"><span style="width:${x.percent}%"></span></span>` : ''}
    <span class="muted">${esc(what)}</span>
    <div class="row">${button ? `<button id="download" data-state="${x.state}"${x.state === 'off' ? ' class="primary"' : ''}>${button}</button>` : ''}
      ${x.state === 'saved' || x.state === 'stopped' ? `<button class="link-button" id="removedownload">Remove from this device</button>` : ''}</div>
  </div>`;
}
function wireDownloadSection(panel) {
  const x = currentDownload();
  if (!x) return;
  const go = panel.querySelector('#download');
  if (go) go.onclick = act(() => (x.state === 'busy' ? stopDownload(x.d) : startDownload(x.d)));
  const remove = panel.querySelector('#removedownload');
  if (remove) remove.onclick = act(() => {
    if (confirm(`Remove this app's downloaded files (${x.size}) from this device? It will need a connection for them again.`)) return removeDownload(x.d);
  });
}
// Stopping keeps what's downloaded; it resumes when asked (or the next time the app opens).
function stopDownload(d) {
  d.run = null;
  drawDownload();
}
addEventListener('online', () => { for (const d of downloads.values()) if (store && chosen(d.id) && !d.run && !isSaved(d)) startDownload(d); });

// Saves the copied key to <home>/.config/potluck/agent.key, where llms.txt tells agents to look.
const SAVE_KEY = {
  macOS: 'mkdir -p ~/.config/potluck && pbpaste > ~/.config/potluck/agent.key && chmod 600 ~/.config/potluck/agent.key',
  'Windows (PowerShell)': 'New-Item -ItemType Directory -Force "$HOME\\.config\\potluck" | Out-Null; Get-Clipboard | Set-Content -NoNewline "$HOME\\.config\\potluck\\agent.key"',
  Linux: 'mkdir -p ~/.config/potluck && xclip -o -selection clipboard > ~/.config/potluck/agent.key && chmod 600 ~/.config/potluck/agent.key',
};

// Coming back to where you were. A phone closes an installed app it hasn't shown for a while, and opening
// it again starts at the manifest's start_url (the dashboard). So the place each signed-in person is at
// (page and path) is kept, and an installed app started with no place of its own goes back there. A plain
// browser tab keeps its own address, so a typed or bookmarked address still opens what it names.
const placeKey = (uid) => `potluck:place:${uid}`; // removed with the device copy on sign-out
function rememberPlace(uid) {
  try { localStorage.setItem(placeKey(uid), location.hash || '#/'); } catch {}
}
(function returnToPlace() {
  const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (!installed || arrival.login || arrival.expired || location.hash.replace(/^#\/?/, '')) return;
  const uid = storedSession()?.user?.id;
  let place = null;
  try { place = uid && localStorage.getItem(placeKey(uid)); } catch {}
  if (place && /^#\/(gui\/[\w-]+|settings)(\/|$)/.test(place)) history.replaceState(null, '', location.pathname + location.search + place);
})();

addEventListener('hashchange', act(render));
// Signed out elsewhere (another tab, or the session was revoked): show the sign-in page. The device copy
// stays until someone signs out here, so a lost session never costs unsynced changes.
sb.auth.onAuthStateChange((event) => { if (event === 'SIGNED_OUT') { store = null; setTimeout(act(render)); } });
act(render)();
