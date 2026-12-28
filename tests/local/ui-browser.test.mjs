// The component library: packed from ui/, handed to apps by the shell, and clear about mistakes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildDatabase, startServers, makeSession } from './server.mjs';
import { startCdn, chromiumOptions } from './cdn.mjs';
import { pack } from '../../ui/build.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

const file = (name) => readFileSync(new URL(`../../web/ui/${name}`, import.meta.url), 'utf8');
const LOAD = '<link rel="stylesheet" href="https://zoox101.github.io/potluck/ui/1.css"><script src="https://zoox101.github.io/potluck/ui/1.js"></script>';
let db, servers, cdn, browser, alex, page, elsewhere = 0;
before(async () => {
  db = await buildDatabase('potluck_ui'); alex = await db.addMember('alex');
  cdn = await startCdn(); servers = await startServers(db, { apiPort: 54361, webPort: 8086, version: 'test1' });
  browser = await chromium.launch(chromiumOptions);
  const context = await browser.newContext({ viewport: { width: 375, height: 760 } });
  await context.route('https://zoox101.github.io/**', (r) => { elsewhere++; r.abort(); });
  page = await context.newPage();
  await page.goto(servers.webUrl);
  await page.evaluate((s) => localStorage.setItem('sb-127-auth-token', JSON.stringify(s)), makeSession(alex, 30 * 24 * 3600));
  await page.reload();
});
after(async () => { await browser?.close(); await servers?.close(); await cdn?.close(); await db?.end(); });

test('web/ui is what ui/ packs to', async () => {
  const { js, css } = await pack();
  assert.ok(js === file('1.js') && css === file('1.css'), 'run npm run ui');
});

test('an app gets the library from the shell, online or not', async () => {
  const { id } = await db.call('create_gui', { name: 'Counter', code: `<!doctype html><html><head>${LOAD}</head><body><div id="app"></div><script>
    const { html, mount, useState, Button, Icon } = ui;
    mount(() => { const [n, setN] = useState(0); return html\`<\${Button} onClick=\${() => setN(n + 1)}><\${Icon} name="plus" /> Count \${n}<//>\`; });
    </script></body></html>` }, { user: alex });
  const app = page.frameLocator('iframe');
  await page.goto(`${servers.webUrl}/#/gui/${id}`);
  await app.locator('button', { hasText: 'Count 0' }).click();
  await app.locator('button', { hasText: 'Count 1' }).waitFor();
  const look = await app.locator('button').evaluate((b) => ({ height: b.offsetHeight, icon: b.querySelector('svg path') !== null, primary: getComputedStyle(b).getPropertyValue('--primary') !== '' }));
  assert.deepEqual(look, { height: 44, icon: true, primary: true });
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await page.waitForTimeout(500);
  await page.context().setOffline(true);
  await page.reload();
  await app.locator('button', { hasText: 'Count 0' }).waitFor();
  await page.context().setOffline(false);
  assert.equal(elsewhere, 0, 'never fetched from its public address');
});

test('markup mistakes are errors that say what is wrong', async () => {
  const p = await browser.newPage();
  await p.setContent('<div id="app"></div>'); await p.addScriptTag({ content: file('1.js') });
  const say = (code) => p.evaluate((c) => { try { new Function('html', 'Button', c)(ui.html, ui.Button); return 'fine'; } catch (e) { return e.message; } }, code);
  assert.match(await say('html`<div><b>x</div>`'), /<b> is closed by <\/div>/);
  assert.match(await say('html`<p>one<br>two</p>`'), /<br> is closed by/);
  assert.match(await say('html`<${Button}>x`'), /a component is never closed/);
  assert.match(await say('html`x<//>`'), /closes nothing/);
  assert.match(await say('html`<${undefined}>x<//>`'), /component is undefined/);
  for (const good of ['html`<${Button} a=${1} b="x > y" ...${{}}>x<br /><//>`', 'html`<!-- <b> --><p>it\'s</p>`', 'html`<${Button} />`', 'html`<${Button}><${Button}>x<//></${Button}>`', 'html`<a href="/x/y">x</a>`', 'html`<img src=${1}/>`']) assert.equal(await say(good), 'fine', good);
  await p.close();
});
