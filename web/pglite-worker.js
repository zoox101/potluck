// Runs the device database (PGlite: Postgres in WebAssembly) for every open tab of the site.
// Tabs elect one leader; the others relay their queries to it (PGliteWorker), so only one copy
// of Postgres ever touches the stored files.
import { PGlite } from 'https://cdn.jsdelivr.net/npm/@electric-sql/pglite@0.6.2/dist/index.js';
import { worker } from 'https://cdn.jsdelivr.net/npm/@electric-sql/pglite@0.6.2/dist/worker/index.js';

worker({
  async init(options) {
    const pg = await PGlite.create(options.dataDir);
    // Tell the page which CDN files this worker loaded (see app.js: on a first visit it fetches them
    // again once the service worker has taken over, to keep them for offline use).
    const urls = performance.getEntriesByType('resource').map((e) => e.name).filter((u) => u.startsWith('https://cdn.jsdelivr.net/npm/'));
    new BroadcastChannel('potluck-cdn-files').postMessage([...urls, import.meta.url]);
    return pg;
  },
});
