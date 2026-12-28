// Service worker: keeps the shell's files so the site opens instantly, with or without a connection.
//  * The shell (this folder's files) is cached whole when a version is installed, and served from that
//    cache. A new deploy installs alongside in the background and takes over the next time the site
//    starts, never mixing files from two versions. (VERSION and ?v=dev are replaced with the commit on
//    deploy.)
//  * Libraries from cdn.jsdelivr.net (supabase-js, icons) are kept once fetched; their URLs
//    name exact versions, so they never change.
//  * API calls and everything else go straight to the network.
// Apps run in sandboxed iframes that this worker can't see; the shell keeps their files (local.js).
const VERSION = 'dev';
const SHELL = `potluck-shell-${VERSION}`;
const CDN = 'potluck-cdn';
const FILES = ['./', 'app.js?v=dev', 'sdk.js?v=dev', 'local.js?v=dev', 'home.js?v=dev', 'config.js?v=dev', 'style.css?v=dev', 'ui/1.js?v=dev', 'ui/1.css?v=dev',
  'manifest.webmanifest', 'llms.txt', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/favicon-32.png', 'icons/apple-touch-icon.png'];
const CDN_HOSTS = new Set(['cdn.jsdelivr.net']);
const DEV = VERSION === 'dev'; // a local copy: always try the network first, so edits show up

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    await cache.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })));
    if (!self.registration.active || DEV) await self.skipWaiting(); // first install: take over now
  })());
});

// The shell asks a waiting version to take over when it starts (see app.js).
self.addEventListener('message', (e) => {
  if (e.data === 'activate') self.skipWaiting();
  if (e.data === 'claim') e.waitUntil(self.clients.claim().catch(() => {})); // a page that opened while this was taking over
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith('potluck-shell-') && name !== SHELL) await caches.delete(name);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    if (url.pathname.includes('/potluck-cache/')) return; // keys in the shell's own caches, never fetched
    e.respondWith(shell(req, url));
  } else if (CDN_HOSTS.has(url.host)) {
    e.respondWith(cdn(req));
  }
});

async function shell(req, url) {
  const cache = await caches.open(SHELL);
  // Every page of the site is the same index.html (routes live in the #hash); ignore ?login=...
  const key = req.mode === 'navigate' ? new URL('./', location.href).href : url.href;
  if (DEV) {
    try {
      const res = await fetch(req);
      if (res.ok && req.mode !== 'navigate') cache.put(key, res.clone());
      return res;
    } catch (err) {
      return (await cache.match(key, { ignoreSearch: req.mode === 'navigate' })) ?? Promise.reject(err);
    }
  }
  const hit = await cache.match(key);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && req.mode !== 'navigate') cache.put(key, res.clone());
  return res;
}

async function cdn(req) {
  const cache = await caches.open(CDN);
  const hit = await cache.match(req.url);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req.url, res.clone());
  return res;
}
