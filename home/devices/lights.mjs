// Govee bulbs over the home network (turn on "LAN Control" for each in the Govee app). A multicast search finds them;
// commands go to each over UDP, and `devStatus` reads them back. From Full Auto's Lights.
import dgram from 'node:dgram';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SCAN = ['239.255.255.250', 4001], REPLY_PORT = 4002, COMMAND_PORT = 4003, SCAN_MS = 1500, SEARCH_EVERY = 10 * 60_000;
// Where each bulb is, by Govee device ID: {"AA:BB:...": "Bedroom lamp"} in ~/.config/potluck/lights.json, in the order
// to list them. Bulbs sharing a name are controlled together; ones without a name are numbered.
const NAMES = (() => { try { return JSON.parse(readFileSync(join(homedir(), '.config/potluck/lights.json'), 'utf8')); } catch { return {}; } })();
const ORDER = [...new Set(Object.values(NAMES))];
function groups(bulbs) {
  let n = 0;
  const by = new Map();
  for (const b of [...bulbs].sort((x, y) => x.device.localeCompare(y.device))) {
    const name = NAMES[b.device] ?? `Bulb ${++n}`;
    by.set(name, [...(by.get(name) ?? []), b]);
  }
  return by;
}

// Every reply arrives on one port, so exchanges take turns: overlapping sockets would steal each other's replies.
let lane = Promise.resolve();
function exchange(ms, start, onReply, enough = () => false) {
  const run = () => new Promise((ok, no) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let timer;
    const finish = () => { clearTimeout(timer); try { socket.close(); } catch { /* already */ } ok(); };
    socket.on('error', (err) => { clearTimeout(timer); try { socket.close(); } catch { /* already */ } no(err); });
    socket.on('message', (text, from) => {
      try { const { cmd, data } = JSON.parse(text).msg ?? {}; if (data) onReply(cmd, data, from.address, socket); } catch { return; } // not a Govee reply
      if (enough()) finish();
    });
    socket.bind(REPLY_PORT, () => { timer = setTimeout(finish, ms); start(socket); });
  });
  const result = lane.then(run, run);
  lane = result.catch(() => {});
  return result;
}
const send = (socket, ip, cmd, data = {}) => socket.send(JSON.stringify({ msg: { cmd, data } }), COMMAND_PORT, ip);
const stateOf = (d) => ({ on: d.onOff === 1, brightness: Number(d.brightness) || 0, color: { r: d.color?.r || 0, g: d.color?.g || 0, b: d.color?.b || 0 }, kelvin: Number(d.colorTemInKelvin) || 0 });

// Every bulb ever found is remembered, with its address, so a request asks them directly. A search now and then finds
// new ones and ones whose address changed. `gone`: didn't answer the last search, so nothing waits for it.
const SEEN = join(homedir(), '.config/potluck/lights-seen.json');
const known = new Map(Object.keys(NAMES).map((device) => [device, { device, gone: true }]));
try { for (const [device, ip] of Object.entries(JSON.parse(readFileSync(SEEN, 'utf8')))) known.set(device, { device, ip }); } catch { /* none yet */ }
const addresses = () => JSON.stringify(Object.fromEntries([...known.values()].filter((b) => b.ip).map((b) => [b.device, b.ip])), null, 2);

let searched = null;
async function search() {
  const found = new Map(), before = addresses(), request = JSON.stringify({ msg: { cmd: 'scan', data: { account_topic: 'reserve' } } });
  await exchange(SCAN_MS, (socket) => {
    const ask = () => { try { socket.send(request, SCAN[1], SCAN[0]); } catch { /* finished */ } };
    for (const ms of [0, 250, 500, 800]) setTimeout(ask, ms); // bulbs miss some
  }, (cmd, data) => { if (cmd === 'scan' && data.device && data.ip) found.set(data.device, data.ip); });
  for (const [device, ip] of found) {
    for (const b of known.values()) if (b.ip === ip && b.device !== device) { delete b.ip; b.state = null; }
    known.set(device, { ...known.get(device), device, ip });
  }
  for (const b of known.values()) b.gone = !found.has(b.device);
  if (addresses() !== before) try { writeFileSync(SEEN, addresses()); } catch (err) { console.error(`lights: could not remember the bulbs: ${err.message}`); }
}
const look = () => (searched = search().catch((err) => console.error(`lights: ${err.message}`)));
setInterval(look, SEARCH_EVERY).unref();
look();

// Ask bulbs how they are, until all that should answer have.
const reachable = () => [...known.values()].filter((b) => b.ip);
async function ask(bulbs, ms, times, first = () => {}) {
  const heard = new Set();
  await exchange(ms, (socket) => {
    first(socket);
    for (const at of times) setTimeout(() => { for (const b of bulbs) if (!heard.has(b)) try { send(socket, b.ip, 'devStatus'); } catch { /* finished */ } }, at);
  }, (cmd, data, from) => {
    const b = bulbs.find((x) => x.ip === from);
    if (cmd === 'devStatus' && b) { b.state = stateOf(data); b.gone = false; heard.add(b); }
  }, () => heard.size > 0 && bulbs.every((b) => b.gone || heard.has(b)));
  return heard;
}
async function list() {
  if (!reachable().length) await searched;
  const bulbs = reachable(), heard = bulbs.length ? await ask(bulbs, 900, [0, 200, 450]) : new Set();
  for (const b of known.values()) if (!heard.has(b)) b.state = null;
  return { lights: lights() };
}

// A candle flickers here, not in the bulb: a walk between 30% and 90% with the odd dip, for an hour, then a steady 60%.
const candles = new Map();
function putOut(ips) { for (const ip of ips) { clearInterval(candles.get(ip)); candles.delete(ip); } }
function flicker(ips) {
  for (const ip of ips) {
    const socket = dgram.createSocket('udp4').on('error', () => {}), until = Date.now() + 60 * 60_000;
    let level = 60;
    const timer = setInterval(() => {
      const over = Date.now() > until, mine = candles.get(ip) === timer;
      if (!mine) { clearInterval(timer); socket.close(); return; }
      if (over) candles.delete(ip);
      level = Math.random() < 0.08 ? 20 + Math.random() * 10 : Math.max(30, Math.min(90, level + (Math.random() - 0.5) * 35));
      send(socket, ip, 'brightness', { value: over ? 60 : Math.round(level) });
    }, 150);
    candles.set(ip, timer);
  }
}

// One entry per name: on if any of its bulbs is.
function lights() {
  const rank = (x) => (ORDER.indexOf(x) + 1) || 99;
  return [...groups(known.values())].sort(([a], [b]) => rank(a) - rank(b)).map(([name, group]) => {
    const s = (group.find((b) => b.state?.on) ?? group.find((b) => b.state) ?? {}).state ?? null;
    return { name, bulbs: group.length, candle: group.every((b) => candles.has(b.ip)), ...(s ?? { on: false, unknown: true }) };
  });
}
const named = (light) => (light === 'all' ? [...known.values()] : groups(known.values()).get(light) ?? []);

async function set(light, cmd, data, candle = false) {
  if (!named(light).length) await searched;
  const all = named(light), targets = all.filter((b) => b.ip);
  if (!all.length) throw new Error(`There is no light called "${light}"`);
  if (!targets.length) throw new Error(`${light} isn't on the network. Is it switched on at the wall?`);
  putOut(targets.map((b) => b.ip));
  await ask(targets, 900, [200, 450], (socket) => { for (const b of targets) send(socket, b.ip, cmd, data); });
  if (candle) flicker(targets.map((b) => b.ip));
  return { lights: lights() };
}
const whole = (v, min, max, what) => { if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${what} must be a whole number from ${min} to ${max}`); return v; };

const light = { type: 'text', required: true, description: 'A name from list, or all' };
export default {
  description: 'The lights at home',
  actions: {
    list: { description: 'Every light and how it is now', run: list },
    power: { description: 'Turn a light on or off', changes: true, inputs: { light, on: { type: 'boolean', required: true } }, run: (a) => set(a.light, 'turn', { value: a.on ? 1 : 0 }) },
    brightness: { description: 'Set how bright a light is', changes: true, inputs: { light, percent: { type: 'number', required: true } }, run: (a) => set(a.light, 'brightness', { value: whole(a.percent, 1, 100, 'percent') }) },
    color: {
      description: 'Set a light to a color, like #ff8800', changes: true, inputs: { light, color: { type: 'text', required: true } },
      run: (a) => {
        const n = /^#[0-9a-f]{6}$/i.test(a.color) ? parseInt(a.color.slice(1), 16) : null;
        if (n === null) throw new Error('color must look like #ff8800');
        return set(a.light, 'colorwc', { color: { r: n >> 16, g: (n >> 8) & 255, b: n & 255 }, colorTemInKelvin: 0 });
      },
    },
    candle: { description: 'Make a light flicker like a candle for an hour. Any other change stops it', changes: true, inputs: { light }, run: (a) => set(a.light, 'colorwc', { color: { r: 255, g: 120, b: 20 }, colorTemInKelvin: 0 }, true) },
    white: { description: 'Set a light to white, from 2000 (warm) to 9000 (cool) kelvin', changes: true, inputs: { light, kelvin: { type: 'number', required: true } }, run: (a) => set(a.light, 'colorwc', { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: whole(a.kelvin, 2000, 9000, 'kelvin') }) },
  },
};
