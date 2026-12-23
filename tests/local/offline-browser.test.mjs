// The shell in a real browser (Chromium via Playwright) against the local mock API: npm run test:local
// Covers starting up and using apps online, fully offline and on a network that hangs, syncing changes
// both ways, writes the server refuses, retried writes, and signing out. Needs a local Postgres
// (see server.mjs) and port 443 free for the CDN stand-in (cdn.mjs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildDatabase, startServers, makeSession } from './server.mjs';
import { startCdn, chromiumOptions } from './cdn.mjs';

// Playwright as installed for this project, or globally (found through NODE_PATH).
const { chromium } = createRequire(import.meta.url)('playwright');

const APP = `<!doctype html><html><head>
<script src="https://cdnjs.cloudflare.com/ajax/libs/fakelib/1.0/fake.js"></script>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/fakelib/1.0/fake.css">
</head><body>
<p id="lib"></p><ul id="notes"></ul><p id="sync"></p>
<script>
  document.getElementById('lib').textContent = 'lib:' + (window.fakeLib || 'missing') + ':' + getComputedStyle(document.body).getPropertyValue('--fake').trim();
  async function load() {
    const rows = await db.query('select n.id, n.text, u.username from alex.notes n join app.users u on u.id = n.owned_by order by n.id');
    document.getElementById('notes').innerHTML = rows.map((r) => '<li>' + r.text + ' (' + r.username + ')</li>').join('');
  }
  db.subscribe('alex.notes', load);
  db.sync.on((s) => { document.getElementById('sync').textContent = s.state + ':' + s.pending; });
  load();
</script></body></html>`;

let db, servers, cdn, browser, context, page, alex, sam, guiId;
const errors = [];

before(async () => {
  db = await buildDatabase('potluck_e2e');
  alex = await db.addMember('alex');
  sam = await db.addMember('sam');
  const asAlex = (fn, args) => db.call(fn, args, { user: alex });
  await asAlex('create_table', { name: 'notes', columns: [{ name: 'text', type: 'text' }] });
  await asAlex('create_table', { name: 'tasks', columns: [{ name: 'title', type: 'text', required: true }, { name: 'note', type: 'text' }] });
  await asAlex('insert_row', { table_name: 'alex.notes', data: { text: 'first' } });
  guiId = (await asAlex('create_gui', { name: 'Notes', code: APP, reads: ['alex.notes'], icon: 'notebook' })).id;
  cdn = await startCdn();
  cdn.serve('https://cdnjs.cloudflare.com/ajax/libs/fakelib/1.0/fake.js', 'window.fakeLib = "loaded";');
  cdn.serve('https://cdnjs.cloudflare.com/ajax/libs/fakelib/1.0/fake.css', '/* latin */ @font-face { font-family: F; src: url(img.png); } body { --fake: styled; background: url(img.png); }', 'text/css');
  cdn.serve('https://cdnjs.cloudflare.com/ajax/libs/fakelib/1.0/img.png', 'not really a png', 'image/png');
  servers = await startServers(db, { apiPort: 54321, webPort: 8080, version: 'test1' });
  browser = await chromium.launch(chromiumOptions);
  context = await browser.newContext();
  page = await context.newPage();
  page.on('pageerror', (err) => errors.push(err.message));
});

after(async () => {
  await browser?.close();
  await servers?.close();
  await cdn?.close();
  await db?.end();
});

const appFrame = () => page.frames().find((f) => f !== page.mainFrame());
const notes = async () => (await appFrame().locator('#notes li').allTextContents());
// The indicator's tone once no sync is running (background syncs can start at any moment).
const syncState = async () => {
  await page.waitForFunction(() => document.querySelector('#syncstatus')?.dataset.tone !== 'syncing', null, { timeout: 30000 });
  return page.locator('#syncstatus').getAttribute('data-tone');
};
const serverNotes = async () => (await db.pool.query('select text from alex.notes order by id')).rows.map((r) => r.text);
async function openApp() {
  await page.click(`a[href="#/gui/${guiId}"]`);
  await page.waitForFunction(() => document.querySelector('iframe'));
  await assert.doesNotReject(() => appFrame().waitForSelector('#notes li', { timeout: 15000 }));
}
// Sync through the panel's button, and wait until the sync it asked for has finished.
async function syncNow() {
  if (!(await page.locator('#syncpanel').isVisible())) await page.click('#syncstatus');
  await page.click('#syncnow');
  const asked = await page.locator('#syncpanel').getAttribute('data-asked');
  await page.waitForFunction((n) => document.querySelector('#syncpanel').dataset.done === n, asked, { timeout: 30000 });
  await page.keyboard.press('Escape');
}

test('first visit online: sets up the device copy and opens apps', async () => {
  await page.goto(servers.webUrl);
  await page.evaluate((s) => localStorage.setItem('sb-127-auth-token', JSON.stringify(s)), makeSession(alex, 30 * 24 * 3600));
  await page.reload();
  await page.waitForSelector('.app-card', { timeout: 30000 });
  assert.equal(await page.locator('.app-card strong').first().textContent(), 'Notes');
  await page.waitForFunction(() => document.querySelector('#syncstatus')?.dataset.tone === 'ok', null, { timeout: 30000 });
  await openApp();
  assert.deepEqual(await notes(), ['first (alex)']);
  assert.match(await appFrame().locator('#lib').textContent(), /^lib:loaded:styled$/, 'CDN script and stylesheet are inlined into the app');
  await page.waitForFunction(() => navigator.serviceWorker.controller);
});

test('fully offline: opens instantly from the device and keeps working', async () => {
  await context.setOffline(true);
  const started = Date.now();
  await page.goto(`${servers.webUrl}/#/`);
  await page.waitForSelector('.app-card');
  const tookMs = Date.now() - started;
  assert.ok(tookMs < 3000, `dashboard took ${tookMs} ms`);
  await openApp();
  assert.deepEqual(await notes(), ['first (alex)']);
  const row = await appFrame().evaluate(() => db.insert('alex.notes', { text: 'written offline' }));
  assert.ok(row.id > 1e12, 'device-made id');
  await appFrame().waitForFunction(() => document.querySelectorAll('#notes li').length === 2);
  assert.deepEqual(await notes(), ['first (alex)', 'written offline (alex)']);
  await page.waitForFunction(() => document.querySelector('#syncstatus .count')?.textContent === '1');
  await appFrame().waitForFunction(() => /:1$/.test(document.querySelector('#sync').textContent));
  assert.deepEqual(await serverNotes(), ['first'], 'nothing reached the server yet');
  // Someone else adds a row meanwhile.
  await db.call('insert_row', { table_name: 'alex.notes', data: { text: 'from sam' } }, { user: sam });
});

test('back online: sends the offline write and brings in the other one', async () => {
  await context.setOffline(false);
  await syncNow();
  assert.equal(await syncState(), 'ok');
  assert.deepEqual(await serverNotes(), ['first', 'written offline', 'from sam']); // ids follow creation time
  await appFrame().waitForFunction(() => document.querySelectorAll('#notes li').length === 3);
  assert.deepEqual((await notes()).sort(), ['first (alex)', 'from sam (sam)', 'written offline (alex)']);
});

test('links between apps: open at a path, and back returns to the same place, also offline', async () => {
  const make = async (name, body) => (await db.call('create_gui', { name, code: `<!doctype html><head></head><body>${body}</body>`, reads: [] }, { user: alex })).id;
  const target = await make('Target', `<p id="at"></p><button id="b" onclick="db.back()">back</button><button id="deep" onclick="history.pushState({n: 1}, '')">deep</button><script>at.textContent = 'at:' + db.path</script>`);
  const source = await make('Source', `<p id="at"></p><button id="set" onclick="db.setPath('stop/7 é')">set</button><a href="#/gui/${target}/Taipei_101%20%3C%2Fscript%3E">go</a><script>at.textContent = 'at:' + db.path</script>`);
  await syncNow();
  await context.setOffline(true);
  try {
    const at = (name, text) => page.waitForFunction(([n, t]) => document.querySelector('iframe')?.title === n, [name, text])
      .then(() => appFrame().waitForFunction((t) => document.querySelector('#at')?.textContent === t, text));
    await page.goto(`${servers.webUrl}/#/gui/${source}`);
    await at('Source', 'at:');
    await appFrame().click('#set');
    await appFrame().click('a');
    await at('Target', 'at:Taipei_101 </script>');
    await appFrame().click('#deep');
    await page.evaluate(() => history.back()); // inside the target app
    await page.waitForTimeout(300);
    assert.equal(await page.locator('iframe').getAttribute('title'), 'Target');
    await page.evaluate(() => history.back());
    await at('Source', 'at:stop/7 é');
    await appFrame().click('a');
    await at('Target', 'at:Taipei_101 </script>');
    await appFrame().click('#b');
    await at('Source', 'at:stop/7 é');
    // The browser's back button (not a page's history.back()) returns too, and the link added one entry.
    const length = await page.evaluate(() => history.length);
    await appFrame().click('a');
    await at('Target', 'at:Taipei_101 </script>');
    assert.equal(await page.evaluate(() => history.state?.linked), true, 'marked as reached by a link');
    await page.goBack();
    await at('Source', 'at:stop/7 é');
    assert.equal(await page.evaluate(() => history.length), length, 'one entry per link (it replaces the one back left ahead)');
  } finally { await context.setOffline(false); }
});

test('feedback: notes on an app, written offline, ticked off by anyone', async () => {
  const will = await db.addMember('will');
  await db.call('create_table', { name: 'feedback', columns: [{ name: 'gui_id', type: 'text', required: true }, { name: 'note', type: 'text', required: true },
    { name: 'path', type: 'text' }, { name: 'version', type: 'integer' }, { name: 'done', type: 'boolean' }] }, { user: will });
  await db.call('set_table_options', { table_name: 'will.feedback', history: true, shared: true }, { user: will });
  await db.call('insert_row', { table_name: 'will.feedback', data: { gui_id: guiId, note: 'from will', done: false } }, { user: will });
  await syncNow();
  await page.goto(`${servers.webUrl}/#/gui/${guiId}`);
  await page.waitForSelector('#feedback:not([hidden])');
  assert.equal(await page.locator('#feedback .count').textContent(), '1');
  await page.click('#feedback');
  assert.equal(await page.locator('#feedbackpanel .fb-note').allTextContents().then((t) => t.join()), 'from will');
  await context.setOffline(true);
  try {
    await page.fill('#fbnote', 'the button is too small');
    await page.click('#fbsend');
    await page.waitForFunction(() => document.querySelector('#feedback .count')?.textContent === '2');
    await page.locator('#feedbackpanel [data-fbdone]').last().check(); // will's note: the table is shared
    await page.waitForFunction(() => document.querySelector('#feedback .count')?.textContent === '1');
  } finally { await context.setOffline(false); }
  await page.keyboard.press('Escape');
  await syncNow();
  const rows = (await db.pool.query('select f.note, f.done, f.version, u.username from will.feedback f join app.users u on u.id = f.owned_by order by f.id')).rows;
  assert.deepEqual(rows.map((r) => [r.note, r.done, r.username]), [['from will', true, 'will'], ['the button is too small', false, 'alex']]);
  assert.equal(rows[1].version, 1);
  // Copying the link says so.
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.click('#copylink');
  await page.waitForSelector('.toast:has-text("Link copied")');
});

test('downloads: a choice per app, then offline, updated when the list changes, and removable', async () => {
  const app = (paths) => `<!doctype html><head></head><body><p id="s"></p><script>
    db.offline(${JSON.stringify(paths)}, 3e6).then(() => { s.textContent = 'all saved'; });
  </script></body>`;
  for (const n of ['a', 'b', 'c', 'd']) servers.stored.set(`alex/${n}.bin`, Buffer.from(n));
  const create = async (name, paths) => (await db.call('create_gui', { name, code: app(paths), reads: [] }, { user: alex })).id;
  const one = await create('Files one', ['alex/a.bin', 'alex/b.bin']);
  const two = await create('Files two', ['alex/b.bin', 'alex/missing.bin']);
  await syncNow();
  const show = async (id) => { await page.goto(`${servers.webUrl}/#/`); await page.waitForSelector('.app-card'); await page.goto(`${servers.webUrl}/#/gui/${id}`); await page.waitForSelector('iframe'); await appFrame().waitForSelector('#s', { state: 'attached' }); };
  const state = (s) => page.waitForSelector(`#syncstatus[data-download="${s}"]`);
  // The download is in the sync panel: open it, press its button, close it.
  const press = async (id = '#download') => {
    if (!(await page.locator('#syncpanel').isVisible())) await page.click('#syncstatus');
    await page.click(id);
    await page.keyboard.press('Escape');
  };
  const kept = () => page.evaluate(async () => {
    const name = (await caches.keys()).find((k) => k.startsWith('potluck-files2-'));
    return (await (await caches.open(name)).keys()).map((r) => r.url.split('/').pop()).filter((n) => n.endsWith('.bin')).sort();
  });

  await show(one);
  await state('off');
  await page.click('#syncstatus');
  assert.match(await page.locator('#download').textContent(), /3 MB/);
  await page.keyboard.press('Escape');
  assert.deepEqual(servers.stats.files, [], 'nothing is fetched until asked');
  await press();
  await state('saved');
  await appFrame().waitForFunction(() => s.textContent === 'all saved');
  assert.deepEqual(await kept(), ['a.bin', 'b.bin']);
  await page.click('#syncstatus');
  assert.equal(await page.locator('#syncpanel #download').count(), 0, 'nothing to press once downloaded');
  await page.keyboard.press('Escape');

  await context.setOffline(true);
  await show(one);
  await state('saved');
  assert.equal(await appFrame().evaluate(async () => (await db.call('file_urls', { paths: ['alex/a.bin'] }))['alex/a.bin'].text()), 'a');
  await context.setOffline(false);

  await db.call('update_gui_code', { id: one, code: app(['alex/b.bin', 'alex/c.bin']) }, { user: alex });
  await syncNow();
  await show(one);
  await appFrame().waitForFunction(() => s.textContent === 'all saved');
  assert.deepEqual(await kept(), ['b.bin', 'c.bin'], 'the new list replaced the old one');
  assert.deepEqual([...servers.stats.files].sort(), ['alex/a.bin', 'alex/b.bin', 'alex/c.bin'], 'each file fetched once');

  const marked = () => page.locator('.app-card:has(.downloaded) strong').allTextContents();
  await page.goto(`${servers.webUrl}/#/`);
  await page.waitForSelector('.downloaded');
  assert.deepEqual(await marked(), ['Files one'], 'the apps page marks downloaded apps');

  await show(two);
  await state('off');
  await press();
  await state('stopped');
  servers.stored.set('alex/missing.bin', Buffer.from('m'));
  await press();
  await state('saved');

  page.once('dialog', (d) => d.accept());
  await show(one);
  await state('saved');
  await press('#removedownload');
  await state('off');
  await page.waitForTimeout(300);
  assert.deepEqual(await kept(), ['b.bin', 'missing.bin'], 'a file another download needs stays');
  await page.goto(`${servers.webUrl}/#/`);
  await page.waitForSelector('.app-card');
  assert.equal(await page.locator('#syncstatus[data-download]').count(), 0);
  await page.waitForSelector('.downloaded');
  assert.deepEqual(await marked(), ['Files two']);
});

test('a network that hangs: starts at once, works, and reports offline after the timeout', async () => {
  const hang = () => {}; // never answers
  await context.route(`${servers.apiUrl}/**`, hang);
  const started = Date.now();
  await page.goto(`${servers.webUrl}/#/`);
  await page.waitForSelector('.app-card');
  assert.ok(Date.now() - started < 3000, 'dashboard did not wait for the network');
  await openApp();
  await appFrame().evaluate(() => db.insert('alex.notes', { text: 'hotspot' }));
  await appFrame().waitForFunction(() => [...document.querySelectorAll('#notes li')].some((li) => li.textContent.startsWith('hotspot')));
  await page.waitForFunction(() => document.querySelector('#syncstatus')?.dataset.tone === 'pending', null, { timeout: 30000 });
  await context.unroute(`${servers.apiUrl}/**`, hang);
  await syncNow();
  assert.ok((await serverNotes()).includes('hotspot'));
});

test('a write whose reply is lost is sent again without making a duplicate', async () => {
  let dropped = 0;
  const lose = async (route) => {
    await route.fetch(); // the server saves it...
    dropped++;
    await route.abort(); // ...but the reply never arrives
  };
  await context.route(`${servers.apiUrl}/rest/v1/rpc/insert_row`, lose);
  try {
    await appFrame().evaluate(() => db.insert('alex.notes', { text: 'lost reply' }));
    await syncNow();
    assert.ok(dropped >= 1);
    assert.ok(Number(await page.locator('#syncstatus .count').textContent()) >= 1, 'still waiting to be confirmed');
  } finally {
    await context.unroute(`${servers.apiUrl}/rest/v1/rpc/insert_row`, lose);
  }
  await syncNow();
  assert.equal(await syncState(), 'ok');
  assert.equal((await serverNotes()).filter((t) => t === 'lost reply').length, 1);
});

test('a write the server refuses is undone and reported', async () => {
  const row = await appFrame().evaluate(() => db.insert('alex.tasks', { note: 'no title' })); // title is required
  assert.equal(row.note, 'no title');
  await syncNow();
  await page.waitForSelector('.toast');
  assert.match(await page.locator('.toast').first().textContent(), /alex\.tasks couldn't be saved and was undone/);
  assert.deepEqual(await appFrame().evaluate(() => db.query('select * from alex.tasks')), []);
  assert.equal(await syncState(), 'ok');
});

test('routine syncing leaves the top bar still', async () => {
  // Watch every change to the cloud: a quick upload and background syncs must not touch it.
  await page.evaluate(() => {
    const b = document.querySelector('#syncstatus');
    window.cloudSeen = [];
    const note = () => cloudSeen.push(`${b.dataset.tone}:${b.querySelector('.count').textContent}`);
    new MutationObserver(note).observe(b, { attributes: true, attributeFilter: ['data-tone'], subtree: true, childList: true, characterData: true });
  });
  const row = await appFrame().evaluate(() => db.insert('alex.tasks', { title: 'quiet' }));
  await appFrame().evaluate(() => db.sync.now());
  assert.deepEqual((await db.pool.query('select title from alex.tasks')).rows, [{ title: 'quiet' }]);
  await appFrame().evaluate((id) => db.remove('alex.tasks', id), row.id);
  await appFrame().evaluate(() => db.sync.now());
  assert.deepEqual((await db.pool.query('select title from alex.tasks')).rows, []);
  assert.deepEqual([...new Set(await page.evaluate(() => cloudSeen))].filter((s) => s !== 'ok:'), []);
  assert.equal(await page.locator('#syncstatus').getAttribute('data-tone'), 'ok');
});

test('other people\'s rows cannot be changed, even offline', async () => {
  const [{ id }] = await appFrame().evaluate(() => db.query("select id from alex.notes where text = 'from sam'"));
  await assert.rejects(appFrame().evaluate((rid) => db.update('alex.notes', rid, { text: 'mine now' }), id), /not yours/);
});

test('in a table shared for editing, other people\'s rows can be changed, offline too', async () => {
  await db.call('set_table_options', { table_name: 'alex.notes', shared: true, history: true }, { user: alex });
  await syncNow(); // the device learns the table's settings
  const [{ id }] = await appFrame().evaluate(() => db.query("select id from alex.notes where text = 'from sam'"));
  const row = await appFrame().evaluate((rid) => db.update('alex.notes', rid, { text: 'edited by alex' }), id);
  assert.equal(row.text, 'edited by alex');
  await syncNow();
  assert.equal(await syncState(), 'ok');
  assert.ok((await serverNotes()).includes('edited by alex'));
  const [v] = await db.call('row_history', { table_name: 'alex.notes', id }, { user: alex });
  assert.equal(v.row.text, 'from sam');
  await db.call('set_table_options', { table_name: 'alex.notes', shared: false }, { user: alex });
  await syncNow();
});

test('a table changed on the server is rebuilt on the device', async () => {
  await db.call('add_column', { table_name: 'alex.notes', column_spec: { name: 'stars', type: 'integer' } }, { user: alex });
  await db.pool.query(`update alex.notes set stars = 5 where text = 'first'`);
  await syncNow();
  assert.deepEqual(await appFrame().evaluate(() => db.query("select stars from alex.notes where text = 'first'")), [{ stars: 5 }]);
});

test('a new deploy takes over on the next visit, not mid-visit', async () => {
  servers.setVersion('test2');
  await page.goto(`${servers.webUrl}/#/`);
  await page.reload(); // browsers check for a new version when the site is loaded
  await page.waitForSelector('.app-card');
  await page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.waiting, null, { timeout: 15000 });
  assert.match(await page.evaluate(() => [...document.scripts].map((s) => s.src).join(' ')), /v=test1/, 'still the installed version');
  // Later starts (here: new tabs) switch to it before anything is in use. Chromium sometimes drops a
  // downloaded version when its last tab closes and downloads it again, so allow a few starts.
  for (let start = 0; start < 5; start++) {
    await page.close();
    page = await context.newPage();
    await page.goto(`${servers.webUrl}/#/`);
    const switched = await page.waitForFunction(() => [...document.scripts].some((s) => s.src.includes('v=test2')), null, { timeout: 4000 }).then(() => true, () => false);
    if (switched) break;
  }
  await page.waitForSelector('.app-card');
  assert.match(await page.evaluate(() => [...document.scripts].map((s) => s.src).join(' ')), /v=test2/);
});

test('a brand-new device works offline after its very first visit', async () => {
  // Signed in on the very first page load (no reload), so the service worker takes over mid-visit.
  const fresh = await browser.newContext();
  await fresh.addInitScript((session) => {
    if (!localStorage.getItem('test-seeded')) { localStorage.setItem('sb-127-auth-token', JSON.stringify(session)); localStorage.setItem('test-seeded', '1'); }
  }, makeSession(sam, 30 * 24 * 3600));
  const p = await fresh.newPage();
  await p.goto(`${servers.webUrl}/#/`);
  await p.waitForFunction(() => document.querySelector('#syncstatus')?.dataset.tone === 'ok', null, { timeout: 30000 });
  await p.waitForFunction(() => navigator.serviceWorker.controller);
  // The libraries loaded before the worker took over are fetched again through it, to keep them.
  const libraries = cdn.urls().filter((u) => u.startsWith('https://cdn.jsdelivr.net/npm/@'));
  await p.waitForFunction(async (wanted) => {
    const kept = new Set((await (await caches.open('potluck-cdn')).keys()).map((r) => r.url));
    return wanted.every((u) => kept.has(u));
  }, libraries, { timeout: 15000, polling: 200 });
  await fresh.setOffline(true);
  await p.reload();
  await p.click(`a[href="#/gui/${guiId}"]`);
  const frame = await (await p.waitForSelector('iframe')).contentFrame();
  await frame.waitForSelector('#notes li', { timeout: 15000 });
  assert.ok((await frame.locator('#notes li').allTextContents()).includes('first (alex)'));
  await fresh.close();
});

test('the installed app reopens where it was left', async () => {
  // A phone that closed the installed app starts it again at start_url, with no place in the address.
  const reopen = async ({ installed }) => {
    const p = await context.newPage();
    if (installed) await p.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
    await p.goto(`${servers.webUrl}/`);
    await p.waitForSelector('.app-card, iframe');
    return p;
  };
  await page.goto(`${servers.webUrl}/#/gui/${guiId}/day-2`);
  await page.waitForFunction(() => document.querySelector('iframe'));
  await assert.doesNotReject(() => appFrame().waitForSelector('#notes li', { timeout: 15000 }));
  let p = await reopen({ installed: true });
  assert.equal(await p.evaluate(() => location.hash), `#/gui/${guiId}/day-2`);
  assert.equal(await p.locator('iframe').count(), 1);
  // A place an app moves to inside itself counts too.
  const frame = p.frames().find((f) => f !== p.mainFrame());
  await frame.waitForSelector('#notes li');
  await frame.evaluate(() => db.setPath('day-5'));
  await p.close();
  p = await reopen({ installed: true });
  assert.equal(await p.evaluate(() => location.hash), `#/gui/${guiId}/day-5`);
  await p.close();
  // A plain browser tab opens what its address names.
  p = await reopen({ installed: false });
  assert.equal(await p.locator('.app-card').count() > 0, true);
  // Going back to the dashboard is a place as well.
  await p.goto(`${servers.webUrl}/#/`);
  await p.waitForSelector('.app-card');
  await p.close();
  p = await reopen({ installed: true });
  assert.equal(await p.locator('.app-card').count() > 0, true);
  assert.equal(await p.locator('iframe').count(), 0);
  await p.close();
});

// Reopen the app in a new page whose device database never starts (its worker script hangs).
async function reopenWithoutDatabase(run, gui = guiId) {
  await page.close();
  page = await context.newPage();
  page.on('pageerror', (err) => errors.push(err.message));
  await page.addInitScript(() => {
    if (window !== top) return;
    const Real = window.Worker;
    window.Worker = class extends Real { constructor() { super(URL.createObjectURL(new Blob([''], { type: 'text/javascript' }))); } };
  });
  await page.goto(`${servers.webUrl}/#/gui/${gui}`);
  await page.waitForFunction(() => document.querySelector('iframe'));
  try { await run(); } finally {
    await page.close();
    page = await context.newPage();
    page.on('pageerror', (err) => errors.push(err.message));
  }
}

test('apps show their last results before the device database has started', async () => {
  await context.setOffline(false);
  await page.goto('about:blank'); // a fresh start, not just a new place in the open page
  await page.goto(`${servers.webUrl}/#/gui/${guiId}`);
  await page.waitForFunction(() => document.querySelector('iframe'));
  await appFrame().waitForSelector('#notes li');
  await syncNow();
  const shown = await notes();
  await page.waitForTimeout(500);
  await reopenWithoutDatabase(async () => {
    await appFrame().waitForSelector('#notes li', { timeout: 5000 });
    assert.deepEqual(await notes(), shown);
    // Something not asked before has no kept result: it waits for the database.
    const waits = (sql) => appFrame().evaluate((q) => Promise.race([db.query(q).then(() => 'answered'), new Promise((ok) => setTimeout(() => ok('waits'), 700))]), sql);
    assert.equal(await waits('select count(*) from alex.notes'), 'waits');
    // A write that was asked for, even if it isn't done, stops the old rows from being shown as current.
    await appFrame().evaluate(() => { db.insert('alex.notes', { text: 'never written' }).catch(() => {}); });
    assert.equal(await waits('select n.id, n.text, u.username from alex.notes n join app.users u on u.id = n.owned_by order by n.id'), 'waits');
  });
});

test('kept results are never older than the device copy', async () => {
  const open = async () => {
    await page.goto('about:blank');
    await page.goto(`${servers.webUrl}/#/gui/${guiId}`);
    await page.waitForFunction(() => document.querySelector('iframe'));
    await appFrame().waitForSelector('#notes li');
  };
  await open();
  // A change nobody queries again afterwards (the app's reload is switched off): no result is kept for it.
  await appFrame().evaluate(() => { load = () => {}; });
  await appFrame().evaluate(async () => { db.query = () => new Promise(() => {}); await db.insert('alex.notes', { text: 'after the last query' }); });
  await reopenWithoutDatabase(async () => {
    await page.waitForTimeout(1000);
    assert.deepEqual(await notes(), [], 'the outdated result is not shown');
  });
  await open();
  assert.ok((await notes()).includes('after the last query (alex)'));

  // Results that depend on the time are not kept, whatever tables they read.
  await appFrame().evaluate(() => db.query('select now() as t, count(*) from alex.notes'));
  await page.waitForTimeout(300);
  const texts = await page.evaluate(async () => {
    const name = (await caches.keys()).find((k) => k.startsWith('potluck-results-'));
    const cache = await caches.open(name);
    return Promise.all((await cache.keys()).map(async (k) => (await (await cache.match(k)).json()).text));
  });
  assert.ok(texts.length > 0);
  assert.ok(!texts.some((t) => t.includes('now()')));

  // Should a wrong result ever be kept, the app is told to reload once the database is up.
  await page.evaluate(async () => {
    const name = (await caches.keys()).find((k) => k.startsWith('potluck-results-'));
    const cache = await caches.open(name);
    for (const k of await cache.keys()) {
      const kept = await (await cache.match(k)).json();
      if (kept.text.includes('n.text')) await cache.put(k, new Response(JSON.stringify({ ...kept, rows: [{ id: 1, text: 'wrong', username: 'alex' }] })));
    }
  });
  await open();
  await appFrame().waitForFunction(() => document.querySelectorAll('#notes li').length > 1);
  assert.ok((await notes()).includes('after the last query (alex)'));
});

test('an app that keeps its screen opens on it, then takes over where it was scrolled to', async () => {
  const code = `<!doctype html><html><head><style>p{height:200px;margin:0}</style></head><body onclick="document.title='tapped'"><div id="out"></div><script>
    window.ran = true;
    db.query('select text from alex.notes order by id').then(async (rows) => {
      if (window.name !== 'x') await new Promise((ok) => setTimeout(ok, 1500));
      document.getElementById('out').innerHTML = Array.from({ length: 30 }, (_, i) => '<p>line ' + i + ' of ' + rows[0].text + '</p>').join('');
      db.keepScreen();
    });
  <\/script></body></html>`;
  const { id } = await db.call('create_gui', { name: 'Long', code: code.replace('<\\/script>', '</script>'), reads: ['alex.notes'], icon: 'list' }, { user: alex });
  await page.goto('about:blank');
  await page.goto(`${servers.webUrl}/#/`);
  await syncNow();
  const live = () => page.frameLocator('iframe:not(.screen)'), saved = () => page.frameLocator('iframe.screen');
  await page.goto(`${servers.webUrl}/#/gui/${id}`);
  await live().locator('p').first().waitFor();
  assert.equal(await page.locator('iframe.screen').count(), 0, 'nothing kept before the first visit');
  const kept = () => page.evaluate(async () => { const n = (await caches.keys()).find((k) => k.startsWith('potluck-screens-')); return n ? (await (await caches.open(n)).keys()).length : 0; });
  for (let i = 0; i < 50 && !(await kept()); i++) await page.waitForTimeout(100);
  assert.equal(await kept(), 1);
  await page.goto('about:blank');
  await page.goto(`${servers.webUrl}/#/gui/${id}`);
  await saved().locator('p').first().waitFor({ timeout: 1400 });
  assert.equal(await live().locator('p').count(), 0, 'the app itself has not drawn yet');
  const frame = await (await page.locator('iframe.screen').elementHandle()).contentFrame();
  assert.equal(await frame.evaluate(() => window.ran), undefined, "the app's scripts don't run in the picture");
  await page.mouse.move(300, 300);
  await page.mouse.wheel(0, 900);
  await frame.waitForFunction(() => scrollY === 900);
  await page.waitForFunction(() => !document.querySelector('iframe.screen'));
  const app = await (await page.locator('iframe').elementHandle()).contentFrame();
  assert.equal(await app.evaluate(() => scrollY), 900);
  assert.equal(await app.locator('p').count(), 30);
  // Leaving at once takes the picture along; another place in the app doesn't use it.
  await page.goto(`${servers.webUrl}/#/`);
  await page.waitForSelector('.app-card');
  assert.equal(await page.locator('iframe').count(), 0);
  await page.goto(`${servers.webUrl}/#/gui/${id}/elsewhere`);
  await live().locator('p').first().waitFor();
  assert.equal(await page.locator('iframe.screen').count(), 0);
});

test('a kept screen gives way without the device database, and passes on a tap', async () => {
  const code = `<!doctype html><html><body><button onclick="window.tapped = (window.tapped || 0) + 1">Press me</button><ul id="notes"></ul><script>
    const sql = 'select n.id, n.text, u.username from alex.notes n join app.users u on u.id = n.owned_by order by n.id desc';
    const load = () => db.query(sql, { early: true }).then(async (rows) => {
      await new Promise((ok) => setTimeout(ok, 1200));
      document.getElementById('notes').innerHTML = rows.map((r) => '<li>' + r.text + '</li>').join('');
      db.keepScreen();
    });
    db.subscribe('alex.notes', load);
    load();
  <\/script></body></html>`;
  const { id } = await db.call('create_gui', { name: 'Early', code, reads: ['alex.notes'], icon: 'list' }, { user: alex });
  await page.goto('about:blank');
  await page.goto(`${servers.webUrl}/#/`);
  await syncNow();
  const app = async () => (await page.locator('iframe:not(.screen)').elementHandle()).contentFrame();
  const usersMark = () => page.evaluate((uid) => localStorage.getItem(`potluck:mark:${uid}:app.users`), alex.id);
  await page.goto(`${servers.webUrl}/#/gui/${id}`);
  await page.frameLocator('iframe').locator('li').first().waitFor();
  await page.waitForTimeout(1000);
  // Someone else's change arrives while the app is closed: its kept result is outdated.
  await page.goto(`${servers.webUrl}/#/`);
  const mark = await usersMark();
  await db.call('insert_row', { table_name: 'alex.notes', data: { text: 'while closed' } }, { user: alex });
  await syncNow();
  assert.equal(await usersMark(), mark, 'the member list did not change');
  await reopenWithoutDatabase(async () => {
    await page.frameLocator('iframe.screen').locator('button').click();
    await page.waitForFunction(() => !document.querySelector('iframe.screen'), null, { timeout: 5000 });
    const frame = await app();
    await frame.waitForFunction(() => window.tapped === 1);
    assert.ok(await frame.locator('li').count() > 0);
    // Without early, or after writing, only the database will do.
    const waits = (opts) => frame.evaluate((o) => Promise.race([db.query(sql, o).then(() => 'answered'), new Promise((ok) => setTimeout(() => ok('waits'), 700))]), opts);
    assert.equal(await waits({ early: true }), 'answered');
    assert.equal(await waits(), 'waits');
    await frame.evaluate(() => { db.insert('alex.notes', { text: 'never written either' }).catch(() => {}); });
    assert.equal(await waits({ early: true }), 'waits');
  }, id);
  // With the database, the outdated rows are replaced by themselves.
  await page.goto(`${servers.webUrl}/#/gui/${id}`);
  await (await app()).waitForFunction(() => document.querySelector('li')?.textContent === 'while closed', null, { timeout: 15000 });
});

test('signing out deletes the device copy', async () => {
  await page.goto(`${servers.webUrl}/#/settings`);
  await page.click('#out');
  await page.waitForSelector('text=View dashboard');
  const left = await page.evaluate(async () => ({
    dbs: (await indexedDB.databases()).map((d) => d.name).filter((n) => n.includes('potluck')),
    caches: (await caches.keys()).filter((k) => /^potluck-(guis|files|results|screens)/.test(k)),
    keys: Object.keys(localStorage).filter((k) => k.startsWith('potluck:') || k.startsWith('sb-')),
  }));
  assert.deepEqual(left, { dbs: [], caches: [], keys: [] });
  assert.deepEqual(errors, []);
});
