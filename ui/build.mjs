// Packs ui/ into web/ui/1.js and 1.css, which are committed: the site is published as it is, with no build.
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('..', import.meta.url).pathname, read = (path) => readFileSync(root + path, 'utf8');
export async function pack() {
  const all = JSON.parse(read('node_modules/lucide-static/icon-nodes.json')), names = read('ui/icons.txt').trim().split('\n');
  const missing = names.filter((n) => !all[n]);
  if (missing.length) throw new Error(`No Lucide icon called ${missing.join(', ')}`);
  const icons = { name: 'icons', setup(b) {
    b.onResolve({ filter: /^virtual:icons$/ }, () => ({ path: 'icons', namespace: 'icons' }));
    b.onLoad({ filter: /.*/, namespace: 'icons' }, () => ({ loader: 'json', contents: JSON.stringify(Object.fromEntries(names.map((n) => [n, all[n]]))) }));
  } };
  const js = await build({ entryPoints: [`${root}ui/index.js`], bundle: true, minify: true, write: false, format: 'iife', globalName: 'ui', target: 'es2022', legalComments: 'none', plugins: [icons] });
  const css = await build({ entryPoints: [`${root}ui/ui.css`], minify: true, write: false, target: 'es2022' });
  return { js: js.outputFiles[0].text, css: css.outputFiles[0].text };
}
if (process.argv[1] === new URL(import.meta.url).pathname) {
  const { js, css } = await pack();
  writeFileSync(`${root}web/ui/1.js`, js); writeFileSync(`${root}web/ui/1.css`, css);
  console.log(`web/ui/1.js ${js.length} bytes, 1.css ${css.length} bytes`);
}
