// Stands in for the CDNs during browser tests, so they run with no internet: an HTTPS server on port 443
// (Chromium is started with --host-resolver-rules pointing the CDN hosts here, and ignores the self-signed
// certificate). It serves the shell's real libraries from node_modules:
//   cdn.jsdelivr.net/npm/@electric-sql/pglite@0.6.2/dist/*  -> node_modules/@electric-sql/pglite/dist/*
//   cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm  -> node_modules/@supabase/supabase-js, bundled
//   cdn.jsdelivr.net/npm/lucide-static@.../icons/*.svg       -> a plain square
// plus anything registered with cdn.serve(url, body, type) (e.g. a fake library for a test app).
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { build } from 'esbuild';

const root = new URL('../..', import.meta.url).pathname;
export const CDN_HOSTS = ['cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'unpkg.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
// Launch options for Chromium: CDN hosts resolve here, the test certificate is accepted, and any proxy
// configured in the environment is bypassed.
const noProxy = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/proxy/i.test(k)));
export const chromiumOptions = {
  args: [`--host-resolver-rules=${CDN_HOSTS.map((h) => `MAP ${h} 127.0.0.1`).join(',')}`, '--ignore-certificate-errors', '--no-proxy-server'],
  env: noProxy,
};

export async function startCdn() {
  const dir = mkdtempSync(join(tmpdir(), 'potluck-cdn-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=cdn.test',
    '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
  const bundle = await build({
    entryPoints: [join(root, 'node_modules/@supabase/supabase-js/dist/module/index.js')],
    bundle: true, format: 'esm', platform: 'browser', write: false, logLevel: 'silent',
  });
  const extra = new Map();
  const counts = new Map();
  const types = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.data': 'application/octet-stream', '.css': 'text/css' };
  const server = https.createServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }, (req, res) => {
    const url = `https://${req.headers.host}${req.url}`;
    counts.set(url, (counts.get(url) ?? 0) + 1);
    const send = (status, body, type = 'text/plain') => {
      res.writeHead(status, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=31536000, immutable' });
      res.end(body);
    };
    if (extra.has(url)) return send(200, extra.get(url).body, extra.get(url).type);
    const path = new URL(url).pathname;
    let m;
    if (req.headers.host === 'cdn.jsdelivr.net' && path === '/npm/@supabase/supabase-js@2.45.4/+esm') return send(200, bundle.outputFiles[0].contents, 'text/javascript');
    if (req.headers.host === 'cdn.jsdelivr.net' && (m = path.match(/^\/npm\/@electric-sql\/pglite@0\.6\.2\/dist\/(.+)$/))) {
      const file = join(root, 'node_modules/@electric-sql/pglite/dist', m[1]);
      if (!file.includes('..') && existsSync(file)) return send(200, readFileSync(file), types[extname(file)] ?? 'application/octet-stream');
    }
    if (req.headers.host === 'cdn.jsdelivr.net' && /^\/npm\/lucide-static@[^/]+\/icons\/[a-z0-9-]+\.svg$/.test(path)) {
      return send(200, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16"/></svg>', 'image/svg+xml');
    }
    send(404, 'not found');
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(443, '127.0.0.1', ok));
  return {
    serve: (url, body, type = 'text/javascript') => extra.set(url, { body, type }),
    requests: (url) => counts.get(url) ?? 0,
    urls: () => [...counts.keys()],
    close: () => new Promise((ok) => { server.closeAllConnections(); server.close(ok); }),
  };
}
