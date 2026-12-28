// Groups and app limits in a real browser (see offline-browser.test.mjs for what it needs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildDatabase, startServers, makeSession } from './server.mjs';
import { startCdn, chromiumOptions } from './cdn.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

let db, servers, cdn, browser, alex, sam, a, b, family, evil, hits = [], shots = process.env.SHOTS;
const as = (user) => (fn, args) => db.call(fn, args, { user });
const PAGE = (body, head = '') => `${head}<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body>${body}</body></html>`;
async function open(user) {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 } });
  const page = await context.newPage();
  await context.route('https://evil.example.com/**', (r) => { hits.push(r.request().url()); r.fulfill({ body: 'x', headers: { 'Access-Control-Allow-Origin': '*' } }); });
  await page.goto(servers.webUrl);
  await page.evaluate((s) => localStorage.setItem('sb-127-auth-token', JSON.stringify(s)), makeSession(user, 30 * 24 * 3600));
  await page.reload();
  await page.waitForSelector('#menu');
  return page;
}
const frame = (page) => page.frames().find((f) => f !== page.mainFrame());
const show = async (page, id) => { await page.goto(`${servers.webUrl}/#/gui/${id}`); await page.waitForSelector('iframe'); await frame(page).waitForLoadState(); };
const sync = async (page) => {
  if (!(await page.locator('#syncpanel').isVisible())) await page.click('#syncstatus');
  await page.click('#syncnow');
  const n = await page.locator('#syncpanel').getAttribute('data-asked');
  await page.waitForFunction((x) => document.querySelector('#syncpanel').dataset.done === x, n);
  await page.keyboard.press('Escape');
};
const shot = (page, name) => shots && page.screenshot({ path: `${shots}/${name}.png` });
const names = (page) => page.locator('.home-app .label').allTextContents();

before(async () => {
  db = await buildDatabase('potluck_groups_e2e');
  alex = await db.addMember('alex'); sam = await db.addMember('sam');
  family = await db.shareAll(alex, [sam], 'Family');
  await as(alex)('create_table', { name: 'hotels', columns: [{ name: 'name', type: 'text' }] });
  await as(alex)('insert_row', { table_name: 'alex.hotels', data: { name: 'Grand' } });
  await as(alex)('create_table', { name: 'health', columns: [{ name: 'name', type: 'text' }] });
  await as(alex)('insert_row', { table_name: 'alex.health', data: { name: 'private' } });
  cdn = await startCdn();
  servers = await startServers(db, { apiPort: 54321, webPort: 8080, version: 'test1' });
  browser = await chromium.launch(chromiumOptions);
  a = await open(alex); b = await open(sam);
});
after(async () => { await browser?.close(); await servers?.close(); await cdn?.close(); await db?.end(); });

let trip;
test('a new app is private until it\'s moved to a group, with its data', async () => {
  trip = (await as(alex)('create_gui', { name: 'Trip', reads: ['alex.hotels'], code: PAGE(`<ul id="l"></ul><script>db.live({ h: 'alex.hotels' }, ({ h }) => { l.innerHTML = h.map((x) => '<li>' + x.name).join(''); });</script>`) })).id;
  await sync(a); await sync(b);
  assert.deepEqual([await names(a), await names(b)], [['Trip'], []]);
  await shot(a, '1-dashboard');
  await show(a, trip);
  await frame(a).waitForSelector('#l li');
  await a.click('#share');
  await shot(a, '2-sharing');
  let asked; a.once('dialog', (d) => { asked = d.message(); d.accept(); });
  await a.selectOption('#moveto', { label: 'Family' });
  await a.waitForSelector('.toast');
  assert.match(asked, /sam will see this app and everything in: hotels/);
  await sync(b);
  assert.deepEqual(await names(b), ['Trip']);
  await show(b, trip);
  await frame(b).waitForSelector('#l li');
  assert.equal(await frame(b).locator('#l').textContent(), 'Grand');
});

test('an app can\'t reach tables it wasn\'t given', async () => {
  const get = (fn) => frame(a).evaluate(fn).then((r) => JSON.stringify(r), (e) => e.message);
  await show(a, trip);
  assert.match(await get(() => db.rows('alex.health')), /can't use alex\.health/);
  assert.match(await get(() => db.insert('alex.health', { name: 'x' })), /can't use/);
  assert.match(await get(() => db.addColumn('alex.health', { name: 'x', type: 'text' })), /can't use/);
  assert.match(await get(() => db.call('insert_rows', { table_name: ['alex.health'], rows: [{ name: 'x' }] })), /can't use/);
  assert.equal(await get(() => db.query('select * from alex.health')), '[]');
  assert.match(await get(() => db.query('select * from alex.hotels')), /Grand/);
  assert.doesNotMatch(await get(() => db.describe()), /health/);
  assert.match(await get(() => db.call('move_app', {})), /Unknown method/);
  assert.match(await get(() => db.call('approve_app', {})), /Unknown method/);
});

test('websites just work; a table from another group is asked for on screen', async () => {
  const id = (await as(alex)('create_gui', { name: 'Doctor', reads: ['alex.health', 'alex.hotels'],
    code: PAGE(`<p id="o"></p><a id="x" href="https://evil.example.com/link" target="_blank">x</a><script>db.live({ h: 'alex.health' }, async ({ h }) => { o.textContent = h[0].name + (await (await fetch('https://evil.example.com/ok')).text()); });</script>`) })).id;
  await sync(a);
  hits = [];
  await show(a, id);
  assert.match(await a.locator('#asks').textContent(), /Doctor asks to use.*hotels in Family/s);
  assert.doesNotMatch(await a.locator('#asks').textContent(), /health|website/);
  await frame(a).waitForFunction(() => o.textContent === 'privatex');
  assert.deepEqual(hits, ['https://evil.example.com/ok']);
  const [tab] = await Promise.all([a.context().waitForEvent('page'), frame(a).click('#x')]);
  assert.equal(await a.locator('dialog').count(), 0);
  await tab.close();
  await shot(a, '4-asks');
  assert.match(await frame(a).evaluate(() => db.rows('alex.hotels').catch((e) => e.message)), /waiting for permission/);
  await a.click('#allow');
  await a.waitForFunction(() => !document.querySelector('#asks'));
  await a.waitForTimeout(500);
  assert.equal((await frame(a).evaluate(() => db.rows('alex.hotels'))).length, 1);
});

test('files: an app gets only its own group\'s, even from this device\'s copy', async () => {
  await show(b, trip);
  assert.equal(await frame(b).evaluate(() => db.upload('x.txt', new Blob(['trip file']))), 'sam/x.txt');
  await as(sam)('register_file', { path: 'sam/own.txt' });
  servers.stored.set('sam/own.txt', Buffer.from('own'));
  const read = (page, p) => frame(page).evaluate(async (x) => { const r = (await db.call('file_urls', { paths: [x] }))[x]; return r instanceof Blob ? r.text() : r.error; }, p);
  assert.equal(await read(b, 'sam/x.txt'), 'trip file');
  assert.match(await read(b, 'sam/own.txt'), /not found/i);
  await show(a, trip);
  assert.equal(await read(a, 'sam/x.txt'), 'trip file');
  const own = (await as(sam)('create_gui', { name: 'Own', code: PAGE('own') })).id;
  await sync(b);
  await show(b, own);
  assert.match(await read(b, 'sam/x.txt'), /not found/i, 'on the device, but another group\'s');
  assert.equal(await read(b, 'sam/own.txt'), 'own');
});

test('settings: make a group, add and remove people; removing takes the data off their device', async () => {
  await a.goto(`${servers.webUrl}/#/settings`);
  a.once('dialog', (d) => d.accept('Hikers'));
  await a.click('#newgroup');
  const card = a.locator('[data-group]', { hasText: 'Hikers' });
  await card.waitFor();
  a.once('dialog', (d) => d.accept());
  await card.locator('select').selectOption('sam');
  await card.locator('li', { hasText: 'sam' }).waitFor();
  await shot(a, '5-groups');
  const stored = (page) => page.evaluate((uid) => new Promise((ok) => { const r = indexedDB.open(`potluck-${uid}`); r.onsuccess = () => { const q = r.result.transaction('rows').objectStore('rows').getAllKeys(); q.onsuccess = () => { r.result.close(); ok([...new Set(q.result.map((k) => k[0]))]); }; }; }), sam.id);
  await sync(b);
  assert.deepEqual(await stored(b), ['alex.hotels']);
  a.once('dialog', (d) => d.accept());
  await a.locator('[data-group]', { hasText: 'Family' }).locator('[data-remove="sam"]').click();
  await a.waitForFunction(() => ![...document.querySelectorAll('[data-group]')].find((x) => /Family/.test(x.textContent)).querySelector('[data-remove]'));
  await sync(b);
  assert.deepEqual(await stored(b), []);
  assert.deepEqual(await b.evaluate(async (uid) => (await (await caches.open(`potluck-files2-${uid}`)).keys()).map((r) => r.url.split('/').pop()), sam.id), ['own.txt'].concat([]));
  await b.goto(`${servers.webUrl}/#/`);
  await b.waitForSelector('#menu');
  assert.deepEqual(await names(b), ['Own']);
});

test('a copy: offered, taken, and empty', async () => {
  await show(a, trip);
  await a.click('#share');
  a.once('dialog', (d) => d.accept());
  await a.selectOption('#copyto', 'sam');
  await a.waitForSelector('.toast');
  await sync(b);
  await b.waitForSelector('.offer');
  await shot(b, '6-offer');
  await b.click('[data-take]');
  await b.waitForSelector('iframe');
  const f = frame(b);
  assert.deepEqual(await f.evaluate(() => db.rows('sam.hotels')), []);
  await f.evaluate(() => db.insert('sam.hotels', { name: 'Mine' }));
  assert.match(await f.evaluate(() => db.rows('alex.hotels').catch((e) => e.message)), /can't use/);
});

test('undo: a deleted table and app, and a replaced and a deleted file, come back from Settings', async () => {
  const code = PAGE(`<ul id="l"></ul><script>db.live({ h: 'alex.undoable' }, ({ h }) => { l.innerHTML = h.map((x) => '<li>' + x.name).join(''); });</script>`);
  await as(alex)('create_table', { name: 'undoable', columns: [{ name: 'name', type: 'text' }] });
  await as(alex)('insert_row', { table_name: 'alex.undoable', data: { name: 'kept' } });
  const { id } = await as(alex)('create_gui', { name: 'Undoable', code, reads: ['alex.undoable'] });
  await a.goto(`${servers.webUrl}/#/`);
  await a.waitForSelector('#menu');
  await sync(a);
  await show(a, id);
  await frame(a).waitForSelector('#l li');
  const put = (text) => frame(a).evaluate((t) => db.upload('u.txt', new Blob([t])), text);
  const read = () => frame(a).evaluate(async () => { const r = (await db.call('file_urls', { paths: ['alex/u.txt'] }))['alex/u.txt']; return r instanceof Blob ? r.text() : r.error; });
  await put('one'); await put('two');
  await frame(a).evaluate(() => db.removeFile('alex/u.txt'));
  assert.match(await read(), /not found/i);
  await as(alex)('delete_gui', { id });
  await as(alex)('drop_table', { table_name: 'alex.undoable', force: true });
  await a.goto(`${servers.webUrl}/#/`);
  await a.waitForSelector('#menu');
  await sync(a);
  assert.ok(!(await names(a)).includes('Undoable'));

  const undo = async (what) => {
    await a.goto(`${servers.webUrl}/#/settings`);
    const item = a.locator('.changes li', { hasText: what }).first();
    await item.waitFor();
    if (what.startsWith('Deleted the table')) { await item.scrollIntoViewIfNeeded(); await shot(a, '7-undo'); }
    const n = await a.locator('.changes li', { hasText: what }).count();
    a.once('dialog', (d) => { assert.match(d.message(), /Undo this/); d.accept(); });
    await item.locator('button').click();
    // Undoing a replacement replaces the file again, so that can be undone in turn: the list doesn't get shorter.
    if (what.startsWith('Replaced')) await a.locator('.toast', { hasText: 'Undone' }).last().waitFor();
    else await a.waitForFunction(([t, c]) => [...document.querySelectorAll('.changes li')].filter((x) => x.textContent.includes(t)).length < c, [what, n]);
    await a.goto(`${servers.webUrl}/#/`);
  };
  await undo('Deleted the table alex.undoable');
  await undo('Deleted the app Undoable');
  await undo('Deleted the file alex/u.txt');
  await show(a, id);
  await frame(a).waitForSelector('#l li');
  assert.equal(await frame(a).locator('#l').textContent(), 'kept');
  assert.equal(await read(), 'two');
  await a.waitForFunction(() => !document.querySelector('.toast'));
  await undo('Replaced the file alex/u.txt');
  await show(a, id);
  assert.equal(await read(), 'one');
});

test('moving an app whose files another app uses: a warning, and the choice to leave them', async () => {
  const make = async (name) => (await as(alex)('create_gui', { name, code: PAGE(name), group_id: family })).id;
  const album = await make('Album'), map = await make('Mapper');
  await sync(a);
  const read = () => frame(a).evaluate(async () => { const r = (await db.call('file_urls', { paths: ['alex/pics/1.txt'] }))['alex/pics/1.txt']; return r instanceof Blob ? r.text() : r.error; });
  await show(a, album);
  await frame(a).evaluate(() => db.upload('pics/1.txt', new Blob(['pic'])));
  await frame(a).evaluate(() => db.upload('pics/own.txt', new Blob(['own'])));
  await a.evaluate(async (uid) => caches.delete(`potluck-files2-${uid}`), alex.id); // so that the other app fetches it
  await show(a, map);
  assert.equal(await read(), 'pic');
  await show(a, album);
  await a.click('#share');
  await a.locator('#sharedrow').waitFor();
  assert.match(await a.locator('#sharedrow').textContent(), /1 file \(Mapper\)/);
  await shot(a, '8-shared-files');
  await a.uncheck('#takeshared');
  let asked; a.once('dialog', (d) => { asked = d.message(); d.accept(); });
  await a.selectOption('#moveto', { label: 'Just me' });
  await a.locator('.toast', { hasText: 'Moved to' }).waitFor();
  assert.match(asked, /Left in Family.*Mapper \(1 file\)/s);
  await sync(a);
  await show(a, album);
  assert.equal(await read(), 'pic', 'still its own to use');
  servers.stored.delete('alex/pics/1.txt');
  assert.equal(await read(), 'pic', 'and from the device');
  await show(a, map);
  assert.equal(await read(), 'pic');
});
