// What the site records about a visit, in a real browser (see offline-browser.test.mjs for what it needs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildDatabase, startServers, makeSession } from './server.mjs';
import { startCdn, chromiumOptions } from './cdn.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

let db, servers, cdn, browser, context, alex, page, app, shots = process.env.SHOTS;
const as = (user) => (fn, args) => db.call(fn, args, { user });
const CODE = `<!doctype html><body><button id="go" aria-label="Find new posts">x</button><button id="own">Own</button><div data-a="card" style="padding:30px">A card</div>
<label>Secret <input id="secret"></label><textarea id="note">old words</textarea><label><input type="checkbox" id="c"> Alerts</label>
<select id="s" aria-label="Sort"><option>Best</option><option>New</option></select><p id="out"></p>
<script>
go.onclick = () => db.connect('alex.none', 'refresh').catch(() => {});
setTimeout(() => { own.click(); db.connect('alex.none', 'auto').catch(() => {}); }, 300);
db.call('recent_events').then(() => out.textContent = 'read it', (e) => out.textContent = e.message);
</script>`;
const events = (args = {}) => as(alex)('recent_events', { max_events: 500, ...args });
const until = async (fn, why) => { for (let i = 0; i < 80; i++) { const x = await fn(); if (x) return x; await page.waitForTimeout(250); } assert.fail(why); };

before(async () => {
  db = await buildDatabase('potluck_telemetry_e2e');
  alex = await db.addMember('alex');
  app = (await as(alex)('create_gui', { name: 'Feed', code: CODE })).id;
  cdn = await startCdn();
  servers = await startServers(db, { apiPort: 54321, webPort: 8080, version: 'test1' });
  browser = await chromium.launch(chromiumOptions);
  context = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  page = await context.newPage();
  await page.goto(servers.webUrl);
  await page.evaluate((s) => localStorage.setItem('sb-127-auth-token', JSON.stringify(s)), makeSession(alex, 30 * 24 * 3600));
  await page.reload();
  await page.waitForSelector('.home-app');
});
after(async () => { await browser?.close(); await servers?.close(); await cdn?.close(); await db?.end(); });

test('taps, the app\'s own presses, and what each connector call followed', async () => {
  await page.locator('.home-app').tap();
  const f = page.frameLocator('iframe');
  await f.locator('#own').waitFor();
  await page.waitForTimeout(700);
  assert.match(await f.locator('#out').textContent(), /Unknown method/, 'an app can\'t read the log');
  await f.locator('#go').tap();
  await f.locator('[data-a=card]').tap();
  await f.locator('#secret').tap(); await page.keyboard.type('hunter2');
  await f.locator('#note').tap(); await page.keyboard.type('dear diary');
  await f.locator('#c').tap();
  await f.locator('#s').selectOption('New');
  const list = await until(async () => { const l = await events({ gui_id: app }); return l.some((e) => e.what === 'Sort') && l; }, 'sent within a few seconds');
  const find = (event, what) => list.find((e) => e.event === event && e.what === what);
  assert.equal(list.find((e) => e.event === 'open').detail.tapped, true);
  assert.equal(find('tap', 'Find new posts').detail.by, 'touch');
  assert.equal(find('tap', 'Own').detail.by, 'code');
  assert.ok(find('tap', 'A card'));
  assert.equal(find('tap', 'Secret').detail.by, 'touch');
  assert.ok(find('tap', 'note'));
  assert.equal(find('change', 'Alerts').detail.to, true);
  assert.equal(find('change', 'Sort').detail.to, 'New');
  assert.equal(list.filter((e) => e.what === 'Alerts' && e.event === 'tap').length, 1);
  assert.deepEqual([find('connector', 'alex.none refresh').detail.tap, find('connector', 'alex.none refresh').detail.by], ['Find new posts', 'touch']);
  assert.ok(find('connector', 'alex.none refresh').detail.error);
  assert.equal(find('connector', 'alex.none auto').detail.by, 'code');
  assert.equal(find('tap', 'Own').app, 'Feed');
  const { rows: [{ all }] } = await db.pool.query('select jsonb_agg(e)::text as all from app.events e');
  assert.ok(!/hunter2|dear diary|old words/.test(all), 'nothing typed is recorded');
});

test('what happens offline is sent later, once, also after a restart', async () => {
  await context.setOffline(true);
  await page.frameLocator('iframe').locator('[data-a=card]').tap();
  await page.locator('.top-title').tap(); // leaves the app
  await page.waitForSelector('.home-app');
  await page.evaluate(() => dispatchEvent(new Event('pagehide')));
  assert.equal((await events()).filter((e) => e.what === 'A card').length, 1);
  await context.setOffline(false);
  await page.reload();
  await page.waitForSelector('.home-app');
  await page.locator('.home-app').tap();
  await until(async () => (await events()).filter((e) => e.what === 'A card').length === 2, 'the offline tap arrives');
  assert.ok((await events({ event: 'left' }))[0].ms > 1000);
});

test('Activity in Settings', async () => {
  await page.goto(`${servers.webUrl}#/settings`);
  await page.locator('#activity li').first().waitFor();
  await page.locator('#activityof').selectOption({ label: 'Feed' });
  await page.locator('#activity [data-more]').tap();
  await until(async () => /Tapped “Find new posts”/.test(await page.locator('#activity').innerText()), 'listed');
  const text = await page.locator('#activity').innerText();
  assert.match(text, /The app itself pressed “Own”/);
  assert.match(text, /Called alex\.none refresh after “Find new posts”/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (shots) { await page.locator('#activity').scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/activity.png` }); }
});
