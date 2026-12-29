// Apps giving the person a file (db.save), in a real browser (see offline-browser.test.mjs for what it needs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildDatabase, startServers, makeSession } from './server.mjs';
import { startCdn, chromiumOptions } from './cdn.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

let db, servers, cdn, browser, alex, app;
const CODE = `<!doctype html><button id="csv">csv</button><button id="html">html</button><button id="late">late</button><button id="old">old</button><a id="link" download="note.txt" href="data:text/plain,hi">link</a><p id="out"></p>
<script>
const say = (p) => p.then((x) => out.textContent = String(x), (e) => out.textContent = 'E ' + e.message);
csv.onclick = () => say(db.save('my/doses.csv', [{ day: 'Mon', note: 'a, "b"' }, { day: 'Tue', mg: 5 }]));
html.onclick = () => say(db.save('page.html', new Blob(['<script>alert(1)<\\/script>'], { type: 'text/html' })));
late.onclick = () => setTimeout(() => say(db.save('late.json', { a: 1 })), 6000);
old.onclick = () => { const a = document.createElement('a'), u = URL.createObjectURL(new Blob(['old way'])); a.href = u; a.download = 'old.txt'; a.click(); URL.revokeObjectURL(u); };
if (db.path === 'auto') say(db.save('auto.txt', 'x'));
</script>`;
async function open(options, path = '', untapped = false) {
  const context = await browser.newContext({ viewport: { width: 390, height: 800 }, acceptDownloads: true, ...options });
  const page = await context.newPage();
  await page.addInitScript(() => { window.shared = []; navigator.canShare = () => true; navigator.share = async ({ files: [f] }) => { if (window.refuse) throw new DOMException('no', window.refuse); window.shared.push([f.name, f.type, await f.text()]); }; });
  // The test tool's own steps count as taps, so "no tap" has to be pretended.
  if (untapped) await page.addInitScript(() => Object.defineProperty(navigator, 'userActivation', { value: { isActive: false } }));
  await page.goto(servers.webUrl);
  await page.evaluate((s) => localStorage.setItem('sb-127-auth-token', JSON.stringify(s)), makeSession(alex, 30 * 24 * 3600));
  await page.reload(); await page.waitForSelector('.home-app');
  await page.goto(`${servers.webUrl}/#/gui/${app}${path}`);
  const f = page.frameLocator('iframe'); await f.locator('#csv').waitFor();
  return { page, f, out: async (want) => { await f.locator('#out', { hasText: want }).waitFor({ timeout: 5000 }); } };
}
const read = async (d) => readFileSync(await d.path(), 'utf8');

before(async () => {
  db = await buildDatabase('potluck_save_e2e');
  alex = await db.addMember('alex');
  app = (await db.call('create_gui', { name: 'Export', code: CODE }, { user: alex })).id;
  cdn = await startCdn();
  servers = await startServers(db, { apiPort: 54321, webPort: 8080, version: 'test1' });
  browser = await chromium.launch(chromiumOptions);
});
after(async () => { await browser?.close(); await servers?.close(); await cdn?.close(); await db?.end(); });

test('on a computer: a download, also through an ordinary download link', async () => {
  const { page, f, out } = await open({});
  const get = async (id) => (await Promise.all([page.waitForEvent('download'), f.locator(id).click()]))[0];
  let d = await get('#csv');
  assert.equal(d.suggestedFilename(), 'my-doses.csv');
  assert.equal(await read(d), '\ufeffday,note,mg\r\nMon,"a, ""b""",\r\nTue,,5\r\n');
  await out('true');
  d = await get('#html'); assert.equal(d.suggestedFilename(), 'page.html');
  d = await get('#link'); assert.deepEqual([d.suggestedFilename(), await read(d)], ['note.txt', 'hi']);
  d = await get('#old'); assert.deepEqual([d.suggestedFilename(), await read(d)], ['old.txt', 'old way']);
  for (let i = 0; i < 60 && !(await db.call('recent_events', { event: 'save' }, { user: alex })).length; i++) await page.waitForTimeout(250);
  assert.ok((await db.call('recent_events', { event: 'save' }, { user: alex })).some((e) => e.what === 'my-doses.csv' && e.gui === app));
  await page.context().close();
});

test('without a fresh tap, Potluck asks first', async () => {
  const { page, out } = await open({}, '/auto', true);
  let got = 0; page.on('download', () => got++);
  const box = page.locator('.save-file');
  await box.getByText('Save auto.txt?').waitFor();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/save.png` });
  assert.equal(got, 0);
  await box.getByText('Cancel').click(); await out('false');
  assert.equal(got, 0);
  await page.context().close();
});

test('a tap that was too long ago doesn\'t count', async () => {
  const { page, f, out } = await open({});
  const box = page.locator('.save-file');
  await f.locator('#late').click();
  await new Promise((ok) => setTimeout(ok, 6500)); // without looking at the page meanwhile, which would count as a tap
  await box.getByText('Save late.json?').waitFor({ timeout: 9000 });
  const [d] = await Promise.all([page.waitForEvent('download'), box.locator('[data-save]').click()]);
  assert.deepEqual(JSON.parse(await read(d)), { a: 1 });
  await out('true'); assert.equal(await box.count(), 0);
  await page.context().close();
});

test('on a phone: the share sheet', async () => {
  const { page, f, out } = await open({ hasTouch: true, isMobile: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_4 like Mac OS X) AppleWebKit/605.1.15' });
  await f.locator('#csv').tap(); await out('true');
  const [[name, type, text]] = await page.evaluate(() => window.shared);
  assert.deepEqual([name, type], ['my-doses.csv', 'text/csv']); assert.match(text, /Tue,,5/);
  await page.evaluate(() => { window.refuse = 'AbortError'; });
  await f.locator('#csv').tap(); await out('false');
  await page.evaluate(() => { window.refuse = 'NotAllowedError'; }); // Safari: the tap was too long ago
  await f.locator('#csv').tap(); await page.locator('.save-file').waitFor();
  await page.evaluate(() => { window.refuse = null; });
  await page.locator('[data-save]').tap(); await out('true');
  await page.context().close();
});
