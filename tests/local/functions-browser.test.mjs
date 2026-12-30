// What people see of functions: the button in an app's top bar, and Settings (see offline-browser.test.mjs for what it needs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildDatabase, startServers, makeSession } from './server.mjs';
import { startCdn, chromiumOptions } from './cdn.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

let db, servers, cdn, browser, page, alex, app, plain;
const shots = process.env.SHOTS;
const as = (user) => (fn, args) => db.call(fn, args, { user });
const finish = async (error) => { const c = await db.call('claim_run', {}, { service: true }); await db.call('finish_run', { run: c.run, error, log: JSON.stringify(['looked <b>once</b>']) }, { service: true }); };

before(async () => {
  db = await buildDatabase('potluck_functions_e2e');
  alex = await db.addMember('alex');
  await as(alex)('create_table', { name: 'visits', columns: [{ name: 'active', type: 'boolean' }] });
  app = (await as(alex)('create_gui', { name: 'Garden', reads: ['alex.visits'], code: `<!doctype html><body><p id="own">The page</p>
<script type="potluck/function" name="end-visits" data-watch="alex.visits">export default async () => { document.title = 'never here'; }</script>` })).id;
  plain = (await as(alex)('create_gui', { name: 'Plain', code: '<!doctype html><body><p id="own">Plain</p>' })).id;
  await finish('The garden isn\'t answering <img>');
  cdn = await startCdn();
  servers = await startServers(db, { apiPort: 54321, webPort: 8080, version: 'test1' });
  browser = await chromium.launch(chromiumOptions);
  page = await (await browser.newContext({ viewport: { width: 375, height: 800 }, hasTouch: true, isMobile: true, deviceScaleFactor: shots ? 2 : 1 })).newPage();
  await page.goto(servers.webUrl);
  await page.evaluate((s) => localStorage.setItem('sb-127-auth-token', JSON.stringify(s)), makeSession(alex, 30 * 24 * 3600));
  await page.reload();
  await page.waitForSelector('.home-app');
});
after(async () => { await browser?.close(); await servers?.close(); await cdn?.close(); await db?.end(); });
const wide = () => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

test('an app that has functions shows them, and that one failed', async () => {
  await page.goto(`${servers.webUrl}/#/gui/${plain}`);
  await page.frameLocator('iframe').locator('#own').waitFor();
  assert.equal(await page.locator('#functions').isVisible(), false);
  await page.goto(`${servers.webUrl}/#/gui/${app}`);
  await page.frameLocator('iframe').locator('#own').waitFor();
  assert.notEqual(await page.frameLocator('iframe').locator('html').evaluate(() => document.title), 'never here');
  await page.locator('#functions.failed').tap();
  const panel = page.locator('#functionspanel');
  assert.match(await panel.innerText(), /End visits[\s\S]*when visits changes, as you[\s\S]*The garden isn't answering <img>/);
  await panel.locator('[data-runs]').tap();
  await panel.getByText('looked <b>once</b>').waitFor();
  if (shots) await page.screenshot({ path: `${shots}/panel.png` });
  assert.ok(await wide() <= 0);
  await panel.locator('[data-turn=off]').tap();
  await panel.getByText('(off)').waitFor();
  assert.equal(await page.locator('#functions.failed').count(), 0, 'one that is off needs no attention');
  await panel.locator('[data-turn=on]').tap();
  await panel.locator('[data-run]').tap();
  await page.getByText('It runs within a minute').waitFor();
});

test('Settings lists every app\'s functions, and hears of new runs', async () => {
  await db.pool.query('update app.functions set last_start = null, changed_at = now()');
  await finish(null);
  await page.goto(`${servers.webUrl}/#/settings`);
  const box = page.locator('#background');
  await box.getByText('End visits').waitFor();
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await box.locator('small.muted', { hasText: 'Last ran' }).waitFor({ timeout: 8000 });
  assert.equal(await box.locator('.fn-error').count(), 0);
  assert.doesNotMatch(await box.innerText(), /Plain/);
  if (shots) { await box.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/settings.png` }); }
  assert.ok(await wide() <= 0);
});
