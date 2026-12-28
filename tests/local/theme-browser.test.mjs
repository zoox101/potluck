// Light, dark or the device's own, in a real browser (see offline-browser.test.mjs for what it needs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildDatabase, startServers, makeSession } from './server.mjs';
import { startCdn, chromiumOptions } from './cdn.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

let db, servers, cdn, browser, page, own, lib;
const CODE = `<!doctype html><style>:root { color-scheme: light dark; } body { background: rgb(255, 255, 255); }
@media screen and (prefers-color-scheme: dark) { body { background: rgb(1, 2, 3); } }</style><body><input id="i"><p id="js"></p>
<script>js.textContent = matchMedia('(prefers-color-scheme: dark)').matches + ' ' + matchMedia('(prefers-color-scheme:light)').matches;</script>`;
const LIB = `<!doctype html><link rel="stylesheet" href="https://zoox101.github.io/potluck/ui/1.css"><body><p id="js">hi</p>`;
const color = (l, prop = 'backgroundColor') => l.evaluate((el, prop) => getComputedStyle(el)[prop], prop);

before(async () => {
  db = await buildDatabase('potluck_theme_e2e');
  const alex = await db.addMember('alex');
  own = (await db.call('create_gui', { name: 'Own', code: CODE }, { user: alex })).id;
  lib = (await db.call('create_gui', { name: 'Lib', code: LIB }, { user: alex })).id;
  cdn = await startCdn();
  servers = await startServers(db, { apiPort: 54321, webPort: 8080, version: 'test1' });
  browser = await chromium.launch(chromiumOptions);
  page = await (await browser.newContext({ viewport: { width: 390, height: 800 }, colorScheme: 'light' })).newPage();
  await page.goto(servers.webUrl);
  await page.evaluate((s) => localStorage.setItem('sb-127-auth-token', JSON.stringify(s)), makeSession(alex, 30 * 24 * 3600));
  await page.reload();
  await page.waitForSelector('.home-app');
});
after(async () => { await browser?.close(); await servers?.close(); await cdn?.close(); await db?.end(); });

const choose = async (name) => { await page.goto(`${servers.webUrl}#/settings`); await page.getByRole('button', { name, exact: true }).click(); };
const look = async (id) => {
  await page.goto(`${servers.webUrl}#/gui/${id}`);
  const f = page.frameLocator('iframe');
  await f.locator('#js').waitFor();
  return { site: await color(page.locator('body')), app: await color(f.locator('body')), js: await f.locator('#js').textContent(), scheme: await color(f.locator('html'), 'colorScheme') };
};
const LIGHT = 'rgb(247, 247, 245)', DARK = 'rgb(22, 22, 21)';

test('auto follows the device; a choice wins, in the site and in apps, and is kept', async () => {
  assert.deepEqual(await look(own), { site: LIGHT, app: 'rgb(255, 255, 255)', js: 'false true', scheme: 'light dark' });
  const libLight = (await look(lib)).app;
  await choose('Dark');
  assert.equal(await color(page.locator('body')), DARK, 'at once');
  assert.equal(await page.locator('meta[name=theme-color]').first().getAttribute('content'), '#1f1f1d');
  assert.deepEqual(await look(own), { site: DARK, app: 'rgb(1, 2, 3)', js: 'true false', scheme: 'dark' });
  assert.notEqual((await look(lib)).app, libLight, 'the library follows too');
  await page.reload(); await page.frameLocator('iframe').locator('#js').waitFor();
  assert.equal(await color(page.locator('body')), DARK, 'kept');
  await page.emulateMedia({ colorScheme: 'dark' });
  await choose('Light');
  assert.deepEqual(await look(own), { site: LIGHT, app: 'rgb(255, 255, 255)', js: 'false true', scheme: 'light' });
  assert.equal((await look(lib)).app, libLight);
  await choose('Auto');
  assert.deepEqual(await look(own), { site: DARK, app: 'rgb(1, 2, 3)', js: 'true false', scheme: 'light dark' });
  if (process.env.SHOTS) { await page.goto(`${servers.webUrl}#/settings`); await page.waitForTimeout(500); await page.screenshot({ path: `${process.env.SHOTS}/theme-settings.png` }); await page.goto(`${servers.webUrl}#/`); await page.waitForTimeout(500); await page.screenshot({ path: `${process.env.SHOTS}/theme-home.png` }); }
});
