// The TV a home offers, against a pretend LG TV and a pretend Full Auto.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';

const home = mkdtempSync(join(tmpdir(), 'tv-'));
mkdirSync(join(home, '.config/potluck'), { recursive: true });
process.env.HOME = home;
const did = [], shown = [];
let volume = 5, mute = false, front = 'netflix', power = 'Active', display = 'computer', refuse = false;
const png = Buffer.from('89504e470d0a1a0a00', 'hex');
const server = createServer((req, res) => {
  if (req.url.startsWith('/resources/')) return res.end(req.url.includes('bad') ? 'not a picture' : png);
  let body = ''; // Full Auto
  req.on('data', (d) => { body += d; }).on('end', () => { if (body) { shown.push(JSON.parse(body).operation); display = JSON.parse(body).operation.replace('show-', ''); } res.end(JSON.stringify({ mode: display, dimmed: false, kioskRunning: true })); });
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const port = server.address().port;
new WebSocketServer({ server }).on('connection', (ws, req) => {
  if (req.url === '/keys') return ws.on('message', (m) => did.push(String(m).match(/name:(\w+)/)[1]));
  ws.on('message', (raw) => {
    const m = JSON.parse(raw), say = (payload, type = 'response') => ws.send(JSON.stringify({ id: m.id, type, payload }));
    if (m.type === 'hello') return say({}, 'hello');
    if (m.type === 'register') { if (m.payload['client-key'] === 'k') return say({ 'client-key': 'k' }, 'registered'); say({ pairingType: 'PROMPT' }); return setTimeout(() => say({ 'client-key': 'k' }, 'registered'), 50); }
    const uri = m.uri.replace('ssap://', '');
    if (uri.endsWith('getSystemInfo')) return ws.send(JSON.stringify({ id: m.id, type: 'error', error: 'no' }));
    if (refuse) { ws.close(); return; }
    if (uri.endsWith('getPointerInputSocket')) return say({ socketPath: `ws://127.0.0.1:${port}/keys` });
    if (uri.endsWith('getPowerState')) return say({ state: power });
    if (uri.endsWith('audio/getStatus')) return say({ volumeStatus: { volume, muteStatus: mute, soundOutput: 'external_arc' } });
    if (uri.endsWith('getForegroundAppInfo')) return say({ appId: front });
    if (uri.endsWith('listLaunchPoints')) return say({ launchPoints: [{ id: 'netflix', title: 'Netflix', icon: `http://127.0.0.1:${port}/resources/n.png` }, { id: 'art', title: 'Art', icon: `http://127.0.0.1:${port}/resources/bad.png` }, { id: 'out', title: 'Out', icon: 'http://example.com/resources/x.png' }] });
    if (uri.endsWith('getExternalInputList')) return say({ devices: [{ id: 'HDMI_3', label: 'Computer', appId: 'hdmi3', connected: true }] });
    did.push(m.payload && Object.keys(m.payload).length ? [uri, m.payload] : uri);
    if (uri === 'audio/setMute') mute = m.payload.mute;
    say({ returnValue: true });
  });
});
after(() => { server.closeAllConnections(); server.close(); setTimeout(() => process.exit(), 50); });
const file = join(home, '.config/potluck/tv.json'), settings = () => JSON.parse(readFileSync(file, 'utf8'));
process.env.POTLUCK_TV_PORTS = JSON.stringify([port, port]);
writeFileSync(file, JSON.stringify({ fullAuto: `http://127.0.0.1:${port}` }));
const { default: tv } = await import('../../home/devices/tv.mjs');
const run = (action, args = {}) => tv.actions[action].run(args);

test('it pairs, then knows its apps, inputs and pictures', async () => {
  assert.deepEqual(await run('status'), { paired: false });
  await assert.rejects(async () => run('pair', { host: 'x/../y' }), /address/);
  assert.deepEqual(await run('pair', { host: '127.0.0.1' }), { done: true });
  assert.equal(settings().clientKey, 'k');
  const s = await run('setup');
  assert.deepEqual([s.paired, s.apps.map((a) => a.title), s.inputs[0].label], [true, ['Art', 'Netflix', 'Out'], 'Computer']);
  assert.ok(!JSON.stringify(s).includes('clientKey'));
  assert.deepEqual(await run('icons'), { netflix: `data:image/png;base64,${png.toString('base64')}` });
  assert.deepEqual((await run('favorite', { app: 'netflix', favorite: true })).apps[0], { id: 'netflix', title: 'Netflix', favorite: true });
  assert.equal((await run('input', { input: 'HDMI_3' })).inputApp, 'hdmi3');
  await assert.rejects(async () => run('input', { input: 'HDMI_9' }), /no input/);
});

test('keys arrive in the order they were pressed', async () => {
  did.length = 0;
  await Promise.all([run('press', { keys: ['down', 'down', 'right'] }), run('press', { keys: ['enter'] }), run('press', { keys: ['volume-up', 'mute'] }), run('press', { keys: ['back'] })]);
  await new Promise((ok) => setTimeout(ok, 50));
  assert.deepEqual(did, ['DOWN', 'DOWN', 'RIGHT', 'ENTER', 'audio/volumeUp', ['audio/setMute', { mute: true }], 'BACK']);
  for (const keys of [[], 'up', ['format'], Array(31).fill('up')]) await assert.rejects(async () => run('press', { keys }), /list of up to 30/);
});

test('a key can turn the picture on first', async () => {
  did.length = 0; power = 'Screen Off';
  await run('press', { keys: ['next-track'], wake: true });
  await new Promise((ok) => setTimeout(ok, 50));
  power = 'Active';
  assert.deepEqual(did, ['com.webos.service.tvpower/power/turnOnScreen', 'CHANNELUP']);
});

test('it says how it is, and opens things', async () => {
  assert.deepEqual(await run('status'), { paired: true, power: 'on', volume: 20, muted: true, app: 'netflix', display: { mode: 'computer', dimmed: false } });
  did.length = 0;
  await run('launch', { app: 'netflix' });
  await run('show', { what: 'dashboard' });
  await run('type', { text: 'cats' });
  assert.deepEqual(did, [['system.launcher/launch', { id: 'netflix' }], ['tv/switchInput', { inputId: 'HDMI_3' }], ['com.webos.service.ime/insertText', { text: 'cats', replace: 0 }]]);
  assert.deepEqual(shown, ['show-dashboard']);
  await assert.rejects(async () => run('show', { what: 'rm' }), /must be/);
  await assert.rejects(async () => run('display', { do: 'rm' }), /must be/);
});

test('a lost connection is opened again', async () => {
  refuse = true;
  await assert.rejects(run('press', { keys: ['volume-up'] }), /closed/);
  refuse = false; did.length = 0;
  await run('press', { keys: ['volume-up'] });
  assert.deepEqual(did, ['audio/volumeUp']);
});
