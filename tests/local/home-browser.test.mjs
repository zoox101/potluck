// The home screen on a touch screen and with a mouse (see offline-browser.test.mjs for what it needs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildDatabase, startServers, makeSession } from './server.mjs';
import { startCdn, chromiumOptions } from './cdn.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

let db, servers, cdn, browser, alex, page, finger, mark = {}, shots = process.env.SHOTS;
const as = (user) => (fn, args) => db.call(fn, args, { user });
const ICONS = ['map', 'plane', 'house', 'book-open', 'lightbulb', 'receipt'], COLORS = ['#2f6fd6', '#d65a31', '#2e9d6a', '#8a4fd6', '#d9a441', '#d63f7a'];
async function open(options) {
  const context = await browser.newContext(options), p = await context.newPage();
  p.on('pageerror', (e) => { throw e; });
  await p.goto(servers.webUrl);
  await p.evaluate((s) => localStorage.setItem('sb-127-auth-token', JSON.stringify(s)), makeSession(alex, 30 * 24 * 3600));
  await p.reload();
  await p.waitForSelector('.home-app');
  return p;
}
const shot = (name, p = page) => shots && p.screenshot({ path: `${shots}/${name}.png` });
const kept = async () => (await as(alex)('describe', {})).home_screen;
const until = async (fn, why) => { for (let i = 0; i < 50; i++) { if (await fn()) return; await page.waitForTimeout(100); } assert.fail(why); };
const name = (i) => `App ${String(i).padStart(2, '0')}`;
const cell = (p, text) => p.locator('.home-app', { hasText: text });
const middle = async (p, text) => { const b = await cell(p, text).boundingBox(); return { x: b.x + b.width / 2, y: b.y + 35 }; };
const at = () => page.evaluate(() => { const v = document.querySelector('.home-pages'); return v.scrollLeft / v.clientWidth; });
const names = async () => (await kept()).pages.map((p) => p.map((id) => mark[id]));
const touch = (type, p) => finger.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [p] : [] });
const glide = async (from, to, steps = 8) => { for (let i = 1; i <= steps; i++) { await touch('touchMove', { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }); await page.waitForTimeout(16); } };

before(async () => {
  db = await buildDatabase('potluck_home_e2e');
  alex = await db.addMember('alex');
  for (let i = 1; i <= 23; i++) mark[(await as(alex)('create_gui', { name: name(i), description: `The app number ${i}`, icon: ICONS[i % 6], color: COLORS[i % 6], code: '<!doctype html><h2>hi</h2>' })).id] = name(i);
  cdn = await startCdn();
  servers = await startServers(db, { apiPort: 54321, webPort: 8080, version: 'test1' });
  browser = await chromium.launch(chromiumOptions);
  page = await open({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  finger = await page.context().newCDPSession(page);
});
after(async () => { await browser?.close(); await servers?.close(); await cdn?.close(); await db?.end(); });

test('pages of 20, turned with a swipe; a tap opens an app', async () => {
  await until(kept, 'the first arrangement is kept');
  assert.deepEqual((await names()).map((p) => p.length), [20, 3]);
  await page.waitForTimeout(400); await shot('home-1');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight), 'the page itself doesn\'t scroll');
  const last = await cell(page, name(20)).boundingBox(), foot = await page.locator('.home-foot').boundingBox();
  assert.ok(last.y + last.height <= foot.y + 1, 'a full page fits');
  await touch('touchStart', { x: 330, y: 300 }); await glide({ x: 330, y: 300 }, { x: 60, y: 300 }); await touch('touchEnd');
  await until(async () => (await at()) === 1, 'the swipe turned the page');
  assert.equal(await page.locator('.home-dot[aria-current]').getAttribute('aria-label'), 'Page 2 of 2');
  await cell(page, name(22)).tap();
  await page.waitForSelector('iframe');
  await page.goBack(); await page.waitForSelector('.home-app');
  assert.equal(await at(), 1, 'back on the page it was opened from');
});

test('hold and drag moves an app, also to another page', async () => {
  const from = await middle(page, name(23));
  const rows = await cell(page, name(22)).boundingBox();
  await touch('touchStart', from); await page.waitForTimeout(550);
  assert.deepEqual(await cell(page, name(22)).boundingBox(), rows, 'nothing else moves when arranging starts');
  assert.equal(await page.locator('.home.arranging').count(), 1);
  const first = await middle(page, name(21));
  await glide(from, first); await page.waitForTimeout(250); await shot('home-2-drag');
  assert.equal(await at(), 1, 'the page stays put under the finger');
  await touch('touchEnd');
  await until(async () => (await names())[1][0] === name(23), 'moved to the front of its page');

  const start = await middle(page, name(23));
  await touch('touchStart', start); await page.waitForTimeout(250);
  await glide(start, { x: 8, y: 300 }); await page.waitForTimeout(1300);
  await until(async () => (await at()) === 0, 'the edge turns the page');
  await glide({ x: 8, y: 300 }, { x: 60, y: 120 }); await page.waitForTimeout(200); await touch('touchEnd');
  await until(async () => (await names())[0][0] === name(23), 'now first of all');
  const now = await names();
  assert.deepEqual(now.map((p) => p.length), [20, 3]);
  assert.equal(now[1][0], name(20), 'the app that no longer fits goes to the next page');
  assert.equal(await page.locator('iframe').count(), 0, 'letting go opens nothing');
});

test('an app taken off is still under All apps, and can come back', async () => {
  await cell(page, name(1)).tap();
  assert.match(await page.locator('.home-about').innerText(), /App 01 Only you · v1\s+The app number 1/); await shot('home-3-about');
  await page.getByLabel(`Remove ${name(1)} from Home Screen`).tap();
  await until(async () => (await kept()).removed.length === 1, 'kept');
  await page.getByRole('button', { name: 'Done' }).tap();
  assert.equal(await cell(page, name(1)).count(), 0);
  await page.getByRole('button', { name: 'All apps' }).tap(); await page.waitForTimeout(200); await shot('home-4-all');
  await page.getByLabel(`Add ${name(1)} to Home Screen`).tap();
  await page.locator('#close').tap();
  assert.equal(await cell(page, name(1)).count(), 1);
  await until(async () => (await names()).at(-1).at(-1) === name(1), 'last on the last page');
});

test('a new app has a dot until it is opened', async () => {
  mark[(await as(alex)('create_gui', { name: 'Newcomer', code: '<!doctype html><h2>hi</h2>' })).id] = 'Newcomer';
  await page.evaluate(() => dispatchEvent(new Event('online')));
  await page.reload(); await cell(page, 'Newcomer').waitFor();
  assert.equal(await page.locator('.home-app .new').count(), 1);
  await cell(page, 'Newcomer').tap(); await page.waitForSelector('iframe');
  await page.goBack(); await page.waitForSelector('.home-app');
  assert.equal(await page.locator('.home-app .new').count(), 0);
});

test('arranging works offline, with a mouse and with keys, and reaches other devices', async () => {
  const desk = await open({ viewport: { width: 1200, height: 800 } });
  await shot('home-5-desk', desk);
  // A new device is ready for offline once everything is downloaded and the site's library is kept.
  await desk.waitForFunction(() => document.querySelector('#syncstatus')?.dataset.tone === 'ok');
  await until(() => desk.evaluate(async () => (await (await caches.open('potluck-cdn')).keys()).some((r) => r.url.includes('supabase-js'))), 'ready for offline');
  await desk.context().setOffline(true);
  await desk.getByRole('button', { name: 'Rearrange' }).click();
  const a = await middle(desk, name(3)), b = await middle(desk, name(6));
  await desk.mouse.move(a.x, a.y); await desk.mouse.down(); await desk.mouse.move(b.x, b.y, { steps: 8 }); await desk.waitForTimeout(100); await desk.mouse.up();
  const shown = () => desk.locator('.home-app .label').allTextContents();
  const order = await shown();
  assert.equal(order.indexOf(name(3)), order.indexOf(name(6)) + 1);
  await cell(desk, name(5)).locator('a').focus(); await desk.keyboard.press('ArrowLeft');
  assert.equal((await shown()).indexOf(name(5)), order.indexOf(name(5)) - 1);
  await desk.keyboard.press('Escape');
  assert.equal(await desk.locator('.home.arranging').count(), 0);
  const want = await shown();
  await desk.reload(); await desk.waitForSelector('.home-app');
  assert.deepEqual(await shown(), want, 'kept on the device');
  await desk.context().setOffline(false);
  await until(async () => JSON.stringify((await names()).flat()) === JSON.stringify(want), 'sent once online');
});
