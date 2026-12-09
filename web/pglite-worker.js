// Runs the device database (PGlite: Postgres in WebAssembly) for every open tab of the site.
// Tabs elect one leader; the others relay their queries to it (PGliteWorker), so only one copy
// of Postgres ever touches the stored files.
import { PGlite } from 'https://cdn.jsdelivr.net/npm/@electric-sql/pglite@0.6.2/dist/index.js';
import { worker } from 'https://cdn.jsdelivr.net/npm/@electric-sql/pglite@0.6.2/dist/worker/index.js';

const ENTRIES = ['https://cdn.jsdelivr.net/npm/@electric-sql/pglite@0.6.2/dist/index.js', 'https://cdn.jsdelivr.net/npm/@electric-sql/pglite@0.6.2/dist/worker/index.js'];

worker({
  async init(options) {
    const pg = await PGlite.create(options.dataDir);
    // Tabs send each step of a query (parse, bind, execute, sync) as its own call, and PGliteWorker drops
    // their "don't save yet" flag, so the files would be saved to IndexedDB after every step: about 100 ms
    // a query. Save only when a query or transaction is finished: the tab calls syncToFs after each query
    // outside a transaction, and a transaction's COMMIT is saved here. Either way it's saved before it returns.
    for (const m of ['execProtocol', 'execProtocolStream', 'execProtocolRaw', 'execProtocolRawStream']) {
      const run = pg[m].bind(pg);
      pg[m] = async (message, opts = {}) => {
        try { return await run(message, { ...opts, syncToFs: false }); } finally { if (isCommit(message)) await pg.syncToFs(); }
      };
    }
    // Tell the page which CDN files this worker loaded (see app.js: on a first visit it fetches them
    // again once the service worker has taken over, to keep them for offline use). Module imports aren't
    // listed as resources, so name the entry modules too; the page follows their imports.
    const urls = performance.getEntriesByType('resource').map((e) => e.name).filter((u) => u.startsWith('https://cdn.jsdelivr.net/npm/'));
    new BroadcastChannel('potluck-cdn-files').postMessage([...urls, ...ENTRIES]);
    return pg;
  },
});

// A simple-protocol query ('Q', length, text) that ends a transaction: COMMIT or END.
const decoder = new TextDecoder();
function isCommit(message) {
  if (!(message instanceof Uint8Array) || message[0] !== 0x51 || message.length > 64) return false;
  return /^\s*(commit|end)\b/i.test(decoder.decode(message.subarray(5)));
}
