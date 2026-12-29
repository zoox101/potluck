// An LG webOS TV over the home network, from Full Auto's TV Remote. ~/.config/potluck/tv.json (private: it holds the TV's key):
// {"host": "tv's address", "mac": "for turning it on", "clientKey": "from pairing", "favorites": [app ids], "input": "HDMI_1",
// "inputApp": "its app id", "fullAuto": "https://its.address"}. Pairing fills in the key. The last is for what Full Auto
// shows on the TV through the computer's input: its dashboard, itself and Lantern.
import dgram from 'node:dgram';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const FILE = join(homedir(), '.config/potluck/tv.json'), ICONS = join(homedir(), '.config/potluck/tv-icons.json');
const PORTS = JSON.parse(process.env.POTLUCK_TV_PORTS ?? '[3000, 3001]'); // tests change these
const read = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
let config = read(FILE);
const save = (change) => { config = { ...config, ...change }; writeFileSync(FILE, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 }); };
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---------- the TV's connection ----------

class Lost extends Error {}
function open(url, ms) {
  return new Promise((ok, no) => {
    // The TV signs its own certificate, which only this connection accepts.
    const Agent = url.startsWith('wss:') ? globalThis[Symbol.for('undici.globalDispatcher.1')]?.constructor : null;
    const ws = new WebSocket(url, Agent ? { dispatcher: new Agent({ connect: { rejectUnauthorized: false } }) } : undefined);
    const timer = setTimeout(() => { ws.close(); no(new Lost('The TV did not answer. Is it on?')); }, ms);
    ws.onopen = () => { clearTimeout(timer); ok(ws); };
    ws.onerror = () => { clearTimeout(timer); no(new Lost('Could not connect to the TV. Is it on?')); };
  });
}
// Send a message and wait for `take` to make something of an answer to it.
let sent = 0;
function exchange(ws, message, ms, take) {
  return new Promise((ok, no) => {
    const id = `potluck_${++sent}`;
    const end = (fn, x) => { clearTimeout(timer); ws.removeEventListener('message', hear); ws.removeEventListener('close', closed); fn(x); };
    const closed = () => end(no, new Lost('The TV closed the connection'));
    const hear = ({ data }) => {
      let m; try { m = JSON.parse(data); } catch { return; }
      if (m.id !== id) return;
      if (m.type === 'error' || m.payload?.returnValue === false) return end(no, new Error(m.error || m.payload?.errorText || 'The TV refused'));
      const got = take(m);
      if (got !== undefined) end(ok, got);
    };
    const timer = setTimeout(() => end(no, new Lost('The TV did not answer')), ms);
    ws.addEventListener('message', hear); ws.addEventListener('close', closed);
    try { ws.send(JSON.stringify({ id, ...message })); } catch { closed(); }
  });
}
const ask = (s, uri, payload = {}, ms = 5000) => exchange(s.ws, { type: 'request', uri: `ssap://${uri}`, payload }, ms, (m) => m.payload ?? {});

// LG's own test manifest and signature, which TVs that refuse unsigned ones accept.
const signature = 'eyJhbGdvcml0aG0iOiJSU0EtU0hBMjU2Iiwia2V5SWQiOiJ0ZXN0LXNpZ25pbmctY2VydCIsInNpZ25hdHVyZVZlcnNpb24iOjF9.hrVRgjCwXVvE2OOSpDZ58hR+59aFNwYDyjQgKk3auukd7pcegmE2CzPCa0bJ0ZsRAcKkCTJrWo5iDzNhMBWRyaMOv5zWSrthlf7G128qvIlpMT0YNY+n/FaOHE73uLrS/g7swl3/qH/BGFG2Hu4RlL48eb3lLKqTt2xKHdCs6Cd4RMfJPYnzgvI4BNrFUKsjkcu+WD4OO2A27Pq1n50cMchmcaXadJhGrOqH5YmHdOCj5NSHzJYrsW0HPlpuAx/ECMeIZYDh6RMqaFM2DXzdKX9NmmyqzJ3o/0lkk/N97gfVRLW5hA29yeAwaCViZNCP8iC9aO0q9fQojoa7NQnAtw==';
const manifest = {
  manifestVersion: 1, appVersion: '1.1', signatures: [{ signature, signatureVersion: 1 }],
  permissions: ['LAUNCH', 'LAUNCH_WEBAPP', 'APP_TO_APP', 'CLOSE', 'TEST_OPEN', 'TEST_PROTECTED', 'CONTROL_AUDIO', 'CONTROL_DISPLAY', 'CONTROL_INPUT_JOYSTICK', 'CONTROL_INPUT_MEDIA_RECORDING', 'CONTROL_INPUT_MEDIA_PLAYBACK', 'CONTROL_INPUT_TV', 'CONTROL_POWER', 'CONTROL_TV_SCREEN', 'READ_APP_STATUS', 'READ_CURRENT_CHANNEL', 'READ_INPUT_DEVICE_LIST', 'READ_NETWORK_STATE', 'READ_RUNNING_APPS', 'READ_TV_CHANNEL_LIST', 'WRITE_NOTIFICATION_TOAST', 'READ_POWER_STATE', 'READ_COUNTRY_INFO', 'CONTROL_INPUT_TEXT', 'CONTROL_MOUSE_AND_KEYBOARD', 'READ_INSTALLED_APPS', 'READ_SETTINGS'],
  signed: {
    appId: 'com.lge.test', created: '20140509', localizedAppNames: { '': 'LG Remote App', 'ko-KR': '리모컨 앱', 'zxx-XX': 'ЛГ Rэмotэ AПП' }, localizedVendorNames: { '': 'LG Electronics' },
    permissions: ['TEST_SECURE', 'CONTROL_INPUT_TEXT', 'CONTROL_MOUSE_AND_KEYBOARD', 'READ_INSTALLED_APPS', 'READ_LGE_SDX', 'READ_NOTIFICATIONS', 'SEARCH', 'WRITE_SETTINGS', 'WRITE_NOTIFICATION_ALERT', 'CONTROL_POWER', 'READ_CURRENT_CHANNEL', 'READ_RUNNING_APPS', 'READ_UPDATE_INFO', 'UPDATE_FROM_REMOTE_APP', 'READ_LGE_TV_INPUT_EVENTS', 'READ_TV_CURRENT_TIME'],
    serial: '2f930e2d2cfe083771f68e4fe7bb07', vendorId: 'com.lge',
  },
};
async function connectTo(host, clientKey, connectMs, registerMs) {
  // Which of the two it takes depends on its age. Both are tried at once, so that finding it off is quick.
  const tries = [open(`ws://${host}:${PORTS[0]}`, connectMs), open(`wss://${host}:${PORTS[1]}`, connectMs)];
  const ws = await Promise.any(tries).catch(() => tries[0]);
  for (const t of tries) t.then((other) => { if (other !== ws) other.close(); }, () => {});
  try {
    // New TVs want both of these first; old ones ignore or refuse them.
    await exchange(ws, { type: 'hello', payload: {} }, 1500, () => true).catch(() => {});
    await ask({ ws }, 'system/getSystemInfo', {}, 1500).catch(() => {});
    const key = await exchange(ws, { type: 'register', payload: { forcePairing: false, pairingType: 'PROMPT', ...(clientKey && { 'client-key': clientKey }), manifest } }, registerMs, (m) => m.payload?.['client-key']);
    return { ws, key };
  } catch (err) { ws.close(); throw err; }
}

// One connection is kept while it's in use. After a pause it's opened anew, since a stale one looks open but delivers late.
const IDLE = 10_000;
let session = null, joining = null;
function drop(s = session) { if (!s) return; s.pointer?.close(); s.ws.close(); if (session === s) session = null; }
async function tv(connectMs = 3000) {
  if (!config.clientKey) throw new Error('Pair the TV first');
  if (session?.ws.readyState === WebSocket.OPEN && Date.now() - session.used < IDLE) { session.used = Date.now(); return session; }
  return joining ??= (async () => {
    drop();
    const { ws } = await connectTo(config.host, config.clientKey, connectMs, 7000), s = { ws, used: Date.now() };
    ws.addEventListener('close', () => { if (session === s) session = null; });
    return session = s;
  })().finally(() => { joining = null; });
}
async function use(fn) {
  const s = await tv();
  try { return await fn(s); } catch (err) { if (err instanceof Lost || s.ws.readyState !== WebSocket.OPEN) drop(s); throw err; }
}

// ---------- pressing keys ----------

// Arrows and the like go through a second connection, as from a real remote. Spotify takes the channel keys as previous and next.
const BUTTONS = { home: 'HOME', back: 'BACK', up: 'UP', down: 'DOWN', left: 'LEFT', right: 'RIGHT', enter: 'ENTER', 'previous-track': 'CHANNELDOWN', 'next-track': 'CHANNELUP' };
const REQUESTS = { 'power-off': 'system/turnOff', 'volume-up': 'audio/volumeUp', 'volume-down': 'audio/volumeDown', 'channel-up': 'tv/channelUp', 'channel-down': 'tv/channelDown', play: 'media.controls/play', pause: 'media.controls/pause' };
const KEYS = [...Object.keys(BUTTONS), ...Object.keys(REQUESTS), 'mute', 'power-on'];
async function pointer(s) {
  if (s.pointer?.readyState === WebSocket.OPEN && Date.now() - s.pointed < IDLE) { s.pointed = Date.now(); return s.pointer; }
  s.pointer?.close();
  const { socketPath } = await ask(s, 'com.webos.service.networkinput/getPointerInputSocket');
  if (new URL(socketPath).hostname !== config.host) throw new Error('The TV offered another address for its keys');
  s.pointer = await open(socketPath, 3000); s.pointed = Date.now();
  return s.pointer;
}
const wake = () => new Promise((ok, no) => {
  if (!config.mac) return no(new Error("The TV's MAC address is needed to turn it on"));
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(Buffer.from(config.mac.replace(/[:-]/g, ''), 'hex'))]);
  const socket = dgram.createSocket('udp4');
  const end = (err) => { socket.close(); if (err) no(err); else ok(); };
  socket.once('error', end);
  socket.bind(() => { socket.setBroadcast(true); socket.send(packet, 9, '255.255.255.255', end); });
});
const isOff = (state) => /^(off|power off|suspend|suspended)$/i.test(String(state ?? '').trim());
let awakeUntil = 0; // music plays on with the picture off, so a key may have to turn the picture on first
async function screenOn(s) {
  if (awakeUntil > Date.now()) return;
  const { state } = await ask(s, 'com.webos.service.tvpower/power/getPowerState', {}, 2500).catch(() => ({}));
  if (!/^(active|screen on)$/i.test(String(state ?? '').trim())) { await ask(s, 'com.webos.service.tvpower/power/turnOnScreen', {}, 2500); await sleep(400); }
  awakeUntil = Date.now() + 30_000;
}
async function pressOne(s, key) {
  if (BUTTONS[key]) (await pointer(s)).send(`type:button\nname:${BUTTONS[key]}\n\n`);
  else if (key === 'mute') { const a = await ask(s, 'audio/getStatus'); await ask(s, 'audio/setMute', { mute: !(a.volumeStatus?.muteStatus ?? a.mute) }); }
  else await ask(s, REQUESTS[key]);
  if (key === 'power-off') { awakeUntil = 0; drop(s); }
}
// Keys take turns, so they reach the TV in the order they were pressed.
let turn = Promise.resolve();
function press({ keys, wake: wakeScreen }) {
  if (!Array.isArray(keys) || !keys.length || keys.length > 30 || !keys.every((k) => KEYS.includes(k))) throw new Error(`keys must be a list of up to 30 of: ${KEYS.join(', ')}`);
  const mine = turn.then(async () => {
    const began = Date.now();
    for (const [i, key] of keys.entries()) {
      if (key === 'power-on') { await wake(); continue; }
      await use(async (s) => { if (wakeScreen) await screenOn(s); if (i) await sleep(60); await pressOne(s, key); });
    }
    return { ms: Date.now() - began };
  });
  turn = mine.catch(() => {});
  return mine;
}

// ---------- how it is, and what it has ----------

async function fullAuto(body) {
  if (!config.fullAuto) throw new Error('This needs "fullAuto" in the TV\'s settings');
  const res = await fetch(`${config.fullAuto}/api/tv-display`, { ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), signal: AbortSignal.timeout(body ? 70_000 : 4000) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error ?? `Full Auto answered ${res.status}`);
  return out;
}
async function status() {
  if (!config.clientKey) return { paired: false };
  const display = config.fullAuto ? fullAuto().then((d) => ({ mode: d.mode, dimmed: d.dimmed }), () => null) : null;
  const s = await tv(1200).catch(() => null); // off is why it usually doesn't answer
  if (!s) return { paired: true, power: 'off', display: await display };
  const [power, audio, front] = await Promise.all(['com.webos.service.tvpower/power/getPowerState', 'audio/getStatus', 'com.webos.applicationManager/getForegroundAppInfo'].map((uri) => ask(s, uri, {}, 2500).catch(() => ({}))));
  const v = audio.volumeStatus ?? audio, volume = Number(v.volume) * (v.soundOutput === 'external_arc' ? 4 : 1); // a soundbar shows 4 times the TV's number
  return {
    paired: true, power: isOff(power.state) ? 'off' : 'on', ...(Number.isFinite(volume) && { volume }), muted: (v.muteStatus ?? v.mute) === true,
    app: front.appId || null, display: await display,
  };
}
const setup = () => ({
  paired: Boolean(config.clientKey), host: config.host ?? '', mac: config.mac ?? '', input: config.input ?? '', inputApp: config.inputApp ?? '', inputs: config.inputs ?? [],
  apps: (config.apps ?? []).map(({ id, title }) => ({ id, title, favorite: (config.favorites ?? []).includes(id) })).sort((a, b) => b.favorite - a.favorite || a.title.localeCompare(b.title)),
});
// Asked of the TV when it's on; otherwise what it had last time.
async function refresh() {
  if (!config.clientKey) return setup();
  const s = await tv(1200).catch(() => null);
  if (s) {
    const [apps, inputs] = await Promise.all([ask(s, 'com.webos.applicationManager/listLaunchPoints').catch(() => ({})), ask(s, 'tv/getExternalInputList').catch(() => ({}))]);
    const found = {
      ...(apps.launchPoints && { apps: apps.launchPoints.filter((a) => a.id && a.title).map(({ id, title, icon }) => ({ id, title, icon })) }),
      ...(inputs.devices && { inputs: inputs.devices.filter((i) => i.id).map(({ id, label, appId, connected }) => ({ id, label: label || id, appId, connected })) }),
    };
    if (Object.keys(found).some((k) => JSON.stringify(found[k]) !== JSON.stringify(config[k]))) save(found);
  }
  return setup();
}
// The apps' pictures, by app id, as data: links. Kept here, since the TV only gives them when it's on.
async function icons() {
  const kept = read(ICONS), out = {};
  await Promise.all((config.apps ?? []).map(async ({ id, icon }) => {
    try {
      const url = new URL(icon);
      if (url.hostname !== config.host || !url.pathname.startsWith('/resources/')) return;
      if (kept[id]?.icon === icon) { out[id] = kept[id]; return; }
      const res = await fetch(`http://${config.host}:${PORTS[0]}${url.pathname}`, { signal: AbortSignal.timeout(4000) });
      const bytes = Buffer.from(await res.arrayBuffer());
      const type = { '89504e47': 'png', '47494638': 'gif', '52494646': 'webp' }[bytes.toString('hex', 0, 4)] ?? (bytes.toString('hex', 0, 3) === 'ffd8ff' ? 'jpeg' : null);
      if (res.ok && type && bytes.length < 100_000) out[id] = { icon, src: `data:image/${type};base64,${bytes.toString('base64')}` };
    } catch { /* it keeps the plain picture */ }
  }));
  if (JSON.stringify(out) !== JSON.stringify(kept)) writeFileSync(ICONS, JSON.stringify(out));
  return Object.fromEntries(Object.entries(out).map(([id, x]) => [id, x.src]));
}

// ---------- opening things ----------

const known = (v, what) => { if (typeof v !== 'string' || !v || v.length > 200) throw new Error(`Choose ${what}`); return v; };
// Turning the TV on takes longer than a call may, so after a while this goes on without the caller.
const patient = (work) => { work.catch((err) => console.error(`tv: ${err.message}`)); return Promise.race([work.then(() => ({ done: true })), sleep(15_000).then(() => ({ done: false }))]); };
async function booting(boot, run) {
  for (const until = Date.now() + 40_000; ;) {
    if (boot) await wake();
    try { return await run(); } catch (err) { if (!boot || Date.now() > until) throw err; await sleep(1500); }
  }
}
const launch = ({ app, boot }) => { known(app, 'an app'); return patient(booting(boot, () => use((s) => ask(s, 'system.launcher/launch', { id: app })))); };
function show({ what, boot }) {
  if (!['dashboard', 'full-auto', 'computer', 'lantern'].includes(what)) throw new Error('what must be dashboard, full-auto, computer or lantern');
  const inputId = known(config.input, "the computer's HDMI input in TV settings");
  return patient((async () => { await fullAuto({ operation: `show-${what}` }); await booting(boot, () => use((s) => ask(s, 'tv/switchInput', { inputId }))); })());
}
function choose({ input }) {
  const found = (config.inputs ?? []).find((i) => i.id === input);
  if (input && !found) throw new Error(`There is no input ${input}`);
  save({ input: input || undefined, inputApp: found?.appId });
  return setup();
}
function favorite({ app, favorite: on }) {
  const now = new Set(config.favorites ?? []);
  if (on) now.add(known(app, 'an app')); else now.delete(app);
  save({ favorites: [...now].sort() });
  return setup();
}
let pairing = null;
function pair({ host, mac = '' }) {
  if (!/^[a-zA-Z0-9.-]{1,253}$/.test(host)) throw new Error("Enter the TV's address, like 192.168.1.50");
  if (mac && !/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(mac)) throw new Error('Enter a MAC address like AA:BB:CC:DD:EE:FF');
  pairing ??= (async () => {
    drop();
    const { ws, key } = await connectTo(host, config.host === host ? config.clientKey : null, 3000, 45_000);
    ws.close();
    save({ ...(config.host !== host && { apps: undefined, inputs: undefined, input: undefined, inputApp: undefined, lounge: undefined }), host, mac: mac || undefined, clientKey: key });
  })().finally(() => { pairing = null; });
  return patient(pairing);
}

// ---------- YouTube's speed ----------

// The channel YouTube's phone app uses to control a TV, through YouTube. Its token controls the TV's YouTube from anywhere.
const LOUNGE = 'https://www.youtube.com/api/lounge';
const form = (url, fields) => fetch(url, { method: 'POST', body: new URLSearchParams(fields), signal: AbortSignal.timeout(8000) });
async function findScreen() { // asks the network where the TV's YouTube is, trusting only the TV's own answers
  const mine = (at) => { const u = new URL(at); if (u.hostname !== config.host) throw new Error('That answer was not from the TV'); return u; };
  const at = await new Promise((ok, no) => {
    const socket = dgram.createSocket('udp4'), timer = setTimeout(() => { socket.close(); no(new Error('The TV did not say where its YouTube is')); }, 3000);
    socket.on('error', no).on('message', (data, from) => { const found = /LOCATION:\s*(\S+)/i.exec(data)?.[1]; if (from.address === config.host && found) { clearTimeout(timer); socket.close(); ok(found); } });
    socket.bind(() => socket.send('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: urn:dial-multiscreen-org:service:dial:1\r\n\r\n', 1900, '239.255.255.250'));
  });
  const apps = (await fetch(mine(at), { signal: AbortSignal.timeout(5000) })).headers.get('application-url');
  const xml = await (await fetch(mine(`${apps?.replace(/\/$/, '')}/YouTube`), { headers: { Origin: 'https://www.youtube.com' }, signal: AbortSignal.timeout(5000) })).text();
  const id = /<screenId>([^<]+)</.exec(xml)?.[1].trim();
  if (!id) throw new Error('Open YouTube on the TV, then try again');
  return id;
}
let lounge = null;
async function enterLounge() {
  const screenId = config.lounge?.screenId ?? await findScreen();
  let token = config.lounge?.loungeToken;
  for (let fresh = !token; ; fresh = true) {
    if (fresh) token = (await (await form(`${LOUNGE}/pairing/get_lounge_token_batch`, { screen_ids: screenId })).json()).screens?.[0]?.loungeToken;
    if (!token) throw new Error('YouTube would not connect to the TV');
    const res = await form(`${LOUNGE}/bc/bind?RID=1&VER=8&CVER=1&auth_failure_option=send_error`, { app: 'web', 'mdx-version': '3', name: 'Potluck', id: screenId, device: 'REMOTE_CONTROL', capabilities: 'que,dsdtr,atp,vsp', magnaKey: 'cloudPairedDevice', ui: 'false', theme: 'cl', loungeIdToken: token });
    if (res.status === 401 && !fresh) continue;
    const text = await res.text(), sid = /\["c","([^"]+)"/.exec(text)?.[1], gsession = /\["S","([^"]+)"\]/.exec(text)?.[1];
    if (!res.ok || !sid || !gsession) throw new Error('YouTube would not connect to the TV');
    save({ lounge: { screenId, loungeToken: token } });
    return { sid, gsession, token, offset: 1, aid: Math.max(0, ...[...text.matchAll(/\[(\d+),\[/g)].map((m) => Number(m[1]))) };
  }
}
async function speed({ speed: x }) {
  if (!(x >= 0.25 && x <= 2)) throw new Error('speed must be from 0.25 to 2');
  for (const last of [false, true]) {
    try {
      lounge ??= await enterLounge();
      const body = { count: '1', ofs: String(lounge.offset++), req0__sc: 'setPlaybackSpeed', req0_playbackSpeed: String(x) };
      const query = new URLSearchParams({ name: 'Potluck', loungeIdToken: lounge.token, SID: lounge.sid, AID: String(lounge.aid), gsessionid: lounge.gsession, device: 'REMOTE_CONTROL', app: 'youtube-desktop', VER: '8', v: '2', RID: String(lounge.offset) });
      const res = await form(`${LOUNGE}/bc/bind?${query}`, body);
      if (!res.ok) throw new Error('YouTube refused the speed');
      return { speed: x };
    } catch (err) {
      lounge = null; // the session may have ended: once more from the start
      if (last) { save({ lounge: undefined }); throw err; }
    }
  }
}

const text = { type: 'text', required: true }, boot = { type: 'boolean', description: 'Turn the TV on first' };
export default {
  description: 'The TV at home',
  actions: {
    status: { description: 'Whether the TV is on, its volume and what it shows', run: status },
    setup: { description: 'The TV\'s apps, favorites and inputs', run: refresh },
    icons: { description: "The apps' pictures, by app id", run: icons },
    press: { description: `Press keys on the remote, in order: ${KEYS.join(', ')}`, changes: true, inputs: { keys: { type: 'json', required: true }, wake: { type: 'boolean', description: 'Turn the picture on first if only sound is playing' } }, run: press },
    launch: { description: 'Open an app on the TV', changes: true, inputs: { app: { ...text, description: 'An id from setup' }, boot }, run: launch },
    show: { description: "Show the computer's input, with: dashboard, full-auto, computer or lantern", changes: true, inputs: { what: text, boot }, run: show },
    display: {
      description: "Change the computer's dashboard: refresh, dim, restore or restart", changes: true, inputs: { do: text },
      run: async (a) => { if (!['refresh', 'dim', 'restore', 'restart'].includes(a.do)) throw new Error('do must be refresh, dim, restore or restart'); const d = await fullAuto({ operation: `${a.do}-dashboard` }); return { mode: d.mode, dimmed: d.dimmed }; },
    },
    type: { description: "Type into the TV's open text field", changes: true, inputs: { text }, run: async (a) => { if (!a.text.trim() || a.text.length > 500) throw new Error('Enter up to 500 characters'); await use((s) => ask(s, 'com.webos.service.ime/insertText', { text: a.text, replace: 0 })); return {}; } },
    speed: { description: "Set YouTube's speed, from 0.25 to 2", changes: true, inputs: { speed: { type: 'number', required: true } }, run: speed },
    favorite: { description: 'Add an app to the favorites or take it out', changes: true, inputs: { app: text, favorite: { type: 'boolean', required: true } }, run: favorite },
    input: { description: "Choose which input the computer is on, or '' for none", changes: true, inputs: { input: text }, run: choose },
    pair: { description: 'Pair with a TV, which asks on its screen', changes: true, inputs: { host: text, mac: { type: 'text', description: 'For turning it on' } }, run: pair },
  },
};
