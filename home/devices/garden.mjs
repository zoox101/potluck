// An indoor garden tower run by its own small computer, reached over SSH. From Full Auto's Garden. The tower owns its
// schedule and pump safety and carries on without this; there is deliberately no way to run the pump from here.
// Settings are in ~/.config/potluck/garden.json: {"host": "user@tower.local", "key": "/path/to/ssh/key", "zone": "America/Los_Angeles",
// "fullAuto": "https://its.address", "photos": "/folder/of/archived/photos"}. The last two are for what Full Auto still keeps:
// the plant map, harvests (it spots them in the photos), water changes and the photo archive, so both apps show the same.
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const { host, key, zone, fullAuto, photos } = JSON.parse(readFileSync(join(homedir(), '.config/potluck/garden.json'), 'utf8'));
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Connecting takes up to 13 seconds, so every command shares one connection and a read each minute keeps it open.
async function ssh(command, encoding = 'utf8') {
  try {
    return (await promisify(execFile)('ssh', ['-n', '-i', key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ControlMaster=auto',
      '-o', `ControlPath=${join(tmpdir(), 'potluck-garden-%C')}`, '-o', 'ControlPersist=150', host, command], { timeout: 18_000, maxBuffer: 16e6, encoding })).stdout;
  } catch (err) { throw new Error(`The garden isn't answering${err.killed ? '' : `: ${String(err.stderr || err.message).trim().split('\n')[0].slice(0, 120)}`}`); }
}
async function status() {
  const s = JSON.parse(await ssh('cat /tmp/gardyn_status.json'));
  return {
    at: s.updated_at ?? null, readings: s.readings ?? {}, schedule: s.schedule ?? null,
    cameras: Object.fromEntries(Object.entries(s.cameras ?? {}).map(([name, c]) => [name, { at: c.at, captured: c.captured === true }])),
  };
}
async function until(done, ms, every) {
  for (const end = Date.now() + ms; ;) { const s = await status(); if (done(s) || Date.now() > end) return s; await wait(every); }
}

// The tower's MQTT broker listens only to itself, so publish there, with its own login.
const PUBLISH = 'set -a; . "$HOME/goe/.env"; set +a; exec mosquitto_pub -h "$MQTT_BROKER" -p "$MQTT_PORT" -u "$MQTT_USERNAME" -P "$MQTT_PASSWORD" -t "$MQTT_BASETOPIC/light/brightness/set" -m';
async function light({ percent }) {
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) throw new Error('percent must be a whole number from 0 to 100');
  await ssh(`${PUBLISH} ${percent}`);
  return until((s) => s.readings.light?.value === percent, 4000, 250);
}

// The same rules as the tower's own check, which ignores a schedule that breaks them.
export function checkSchedule(s) {
  const minutes = (t) => { const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(t); if (!m) throw new Error('Times must look like 06:30'); return m[1] * 60 + +m[2]; };
  const inOrder = (list) => list.map((x) => minutes(x?.time)).every((m, i, all) => !i || m > all[i - 1]);
  const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
  if (!Array.isArray(s?.light) || !Array.isArray(s?.water) || s.light.length < 1 || s.light.length > 8 || s.water.length > 6) throw new Error('A schedule has 1 to 8 light steps and up to 6 waterings');
  if (!inOrder(s.light) || !inOrder(s.water)) throw new Error('Times must be in order, with none repeated');
  if (!s.light.every((x) => whole(x.brightness, 0, 100))) throw new Error('Brightness must be from 0 to 100');
  if (!s.water.every((x) => whole(x.minutes, 1, 15))) throw new Error('Watering must be from 1 to 15 minutes');
  if (!s.water.every((x) => minutes(x.time) + x.minutes <= 1440)) throw new Error('Watering must not run past midnight');
  return { light: s.light.map(({ time, brightness }) => ({ time, brightness })), water: s.water.map(({ time, minutes: m }) => ({ time, minutes: m })) };
}
const FILE = '"$HOME/goe/schedule.json"', SAVING = 9000;
async function saveSchedule({ schedule }) {
  const want = checkSchedule(schedule), text = JSON.stringify(want);
  await ssh(`echo ${Buffer.from(text).toString('base64')} | base64 -d > ${FILE}.tmp && mv ${FILE}.tmp ${FILE}`);
  return until((s) => s.schedule && JSON.stringify({ light: s.schedule.light, water: s.schedule.water }) === text, SAVING, 1000);
}
async function resetSchedule() { await ssh(`rm -f ${FILE}`); return until((s) => s.schedule && !s.schedule.custom, SAVING, 1000); }

// The tower's log is its only record of past water levels. Read it once, then only what was added.
const stamp = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
function epoch(wall) {
  const at = Date.parse(`${wall.replace(' ', 'T')}Z`), p = Object.fromEntries(stamp.formatToParts(at).map((x) => [x.type, +x.value]));
  return at - (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - at);
}
let past = { size: 0, water: [], restarts: [] }, reading = null;
export function addLog(into, text) {
  for (const line of text.split('\n')) {
    const m = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d),\d+ .* - INFO - (?:Publishing Water Level: (-?[\d.]+)|Connecting to localhost)/.exec(line);
    if (m) (m[2] ? into.water : into.restarts).push(m[2] ? [epoch(m[1]), +m[2]] : epoch(m[1]));
  }
  return into;
}
async function readLog() {
  const size = +(await ssh('wc -c < goe/gardyn.log'));
  if (size < past.size) past = { size: 0, water: [], restarts: [] }; // it was started afresh
  if (size > past.size) {
    const text = await ssh(`tail -c +${past.size + 1} goe/gardyn.log | head -c ${size - past.size} | grep -E "Publishing Water Level|Connecting to localhost" || true`);
    addLog(past, text).size = size;
  }
  return { water: past.water, restarts: past.restarts };
}
const history = () => (reading ??= readLog().finally(() => { reading = null; }));

async function ask(kind, name, input = {}) {
  if (!fullAuto) throw new Error('Plants and harvests need "fullAuto" in the garden\'s settings');
  const res = await fetch(`${fullAuto}/api/ontology/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: `will.garden/${name}`, input }), signal: AbortSignal.timeout(15_000) })
    .catch(() => { throw new Error("Full Auto isn't answering, and it keeps the garden's plants and harvests"); });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error([body.error, ...(body.details ?? [])].filter(Boolean).join(': ') || `Full Auto answered ${res.status}`);
  return body.result;
}
async function plants() {
  const [map, log] = await Promise.all([ask('query', 'getPlants'), ask('query', 'getHarvests')]);
  return { pods: map.pods, harvests: log.events.map(({ id, podId, plant, estimatedOn, confidence, source, status }) => ({ id, podId, plant, estimatedOn, confidence, source, status })) };
}
const thenPlants = (name) => async (input) => { await ask('action', name, input); return plants(); };
const lastChange = async () => ({ day: (await ask('query', 'getSensorHistory', { sensor: 'pcb_temperature' })).lastWaterChange });

// Archived photos are <day>-<first|midday|last>-<upper|lower>.jpg; the oldest have no time of day and were taken at midday.
const PHOTO = /^(\d{4}-\d\d-\d\d)(?:-(first|midday|last))?-(upper|lower)\.jpg$/, NAME = /^\d{4}-\d\d-\d\d-(first|midday|last)$/;
function files(camera) {
  if (!['upper', 'lower'].includes(camera)) throw new Error('camera must be upper or lower');
  const by = new Map();
  for (const file of photos ? readdirSync(photos) : []) { const m = PHOTO.exec(file); if (m?.[3] === camera && (m[2] || !by.has(`${m[1]}-midday`))) by.set(`${m[1]}-${m[2] ?? 'midday'}`, file); }
  return by;
}
function pictures({ camera, names }) {
  const by = files(camera), out = {};
  if (!Array.isArray(names) || !names.every((n) => typeof n === 'string' && NAME.test(n))) throw new Error('names must be a list like ["2026-08-01-midday"]');
  let left = 2_500_000; // an answer has a limit: ask again for the rest
  for (const name of names) {
    if (!by.has(name)) continue;
    const image = readFileSync(join(photos, by.get(name))).toString('base64');
    if ((left -= image.length) < 0 && Object.keys(out).length) break;
    out[name] = image;
  }
  return { jpegs: out };
}

const keepWarm = () => status().catch(() => {});
keepWarm().then(history).catch(() => {});
setInterval(keepWarm, 60_000).unref();

const schedule = { type: 'json', required: true, description: '{light: [{time: "07:00", brightness: 0-100}], water: [{time: "10:00", minutes: 1-15}]}, in the order of the day, on the tower\'s clock' };
export default {
  description: 'The indoor garden at home',
  actions: {
    status: { description: 'The latest readings, the schedule and when each camera last took a picture', run: status },
    camera: {
      description: 'The latest picture from one camera, as a data: address', inputs: { camera: { type: 'text', required: true, description: 'upper or lower' } },
      run: async ({ camera }) => {
        if (!['upper', 'lower'].includes(camera)) throw new Error('camera must be upper or lower');
        const image = await ssh(`cat /tmp/${camera}_camera.jpg`, 'buffer');
        if (image.length > 2_500_000) throw new Error('The picture is too big');
        return { image: `data:image/jpeg;base64,${image.toString('base64')}` };
      },
    },
    history: { description: 'Every water reading, [time in ms, cm from the sensor down to the water], and when the tower restarted', run: history },
    plants: { description: 'What grows in each pod (rail 1-3, level 1-10 from the top), and every harvest, newest first', run: plants },
    last_water_change: { description: 'The day of the last full water change', run: lastChange },
    archive: { description: 'The names of the archived photos from each camera, like 2026-08-01-midday', run: () => Object.fromEntries(['upper', 'lower'].map((c) => [c, [...files(c).keys()].sort()])) },
    photos: { description: 'Archived photos as base64 JPEGs by name: as many of those asked for as fit, in the order given', inputs: { camera: { type: 'text', required: true, description: 'upper or lower' }, names: { type: 'json', required: true, description: 'Names from archive' } }, run: pictures },
    set_plant: { description: 'Change what a pod holds; an empty plant empties it', changes: true, inputs: { rail: { type: 'number', required: true }, level: { type: 'number', required: true }, plant: { type: 'text', required: true }, lastHarvested: { type: 'text', description: 'A day, or leave out' }, note: { type: 'text' } }, run: ({ rail, level, plant, lastHarvested, note }) => thenPlants('updatePlant')({ rail, level, plant, lastHarvested: lastHarvested || null, note: note ?? '' }) },
    add_harvest: { description: 'Record a harvest', changes: true, inputs: { pod: { type: 'text', required: true, description: 'Like R2-L8' }, day: { type: 'text', required: true } }, run: ({ pod, day }) => thenPlants('addHarvest')({ podId: pod, estimatedOn: day }) },
    confirm_harvest: { description: 'Mark a harvest spotted by the cameras as right', changes: true, inputs: { id: { type: 'text', required: true } }, run: ({ id }) => thenPlants('confirmHarvest')({ id }) },
    remove_harvest: { description: 'Remove a harvest, so the cameras do not report it again', changes: true, inputs: { id: { type: 'text', required: true } }, run: ({ id }) => thenPlants('removeHarvest')({ id }) },
    water_changed: { description: 'Record a full water change and tank cleaning today', changes: true, run: async () => ({ day: (await ask('action', 'recordWaterChange')).lastWaterChange }) },
    light: { description: 'Set the grow light until the next step of its schedule', changes: true, inputs: { percent: { type: 'number', required: true } }, run: light },
    schedule: { description: 'Replace the light and watering schedule the tower runs', changes: true, inputs: { schedule }, run: saveSchedule },
    reset_schedule: { description: 'Go back to the tower\'s default schedule', changes: true, run: resetSchedule },
  },
};
