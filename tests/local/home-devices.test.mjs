// The devices a home offers, against stand-ins: a pretend Home Assistant, and an `ssh` that runs commands in a folder here.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'home-')), put = (path, text) => writeFileSync(join(home, path), text);
mkdirSync(join(home, '.config/potluck'), { recursive: true }); mkdirSync(join(home, 'goe')); mkdirSync(join(home, 'bin'));
process.env.HOME = home;
const ecobee = { state: 'heat', attributes: { friendly_name: 'Hall', min_temp: 44.6, max_temp: 95, target_temp_step: 0.5, current_temperature: 70, temperature: 68, hvac_modes: ['heat', 'heat_cool', 'off'], preset_modes: ['home', 'away_indefinitely'] } };
const asked = [], told = [];
const ha = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; }).on('end', () => {
    if (req.url.startsWith('/api/ontology/')) { // Full Auto
      const { name, input } = JSON.parse(body);
      if (req.url.endsWith('/action')) told.push([name, input]);
      if (input.id === 'gone') { res.statusCode = 400; return res.end('{"error":"No such harvest"}'); }
      return res.end(JSON.stringify({ result: name.endsWith('getPlants') ? { pods: [{ rail: 1, level: 1, plant: 'Dill' }] } : name.endsWith('getHarvests') ? { events: [{ id: 'a', podId: 'R1-L1', plant: 'Dill', estimatedOn: '2026-08-01', confidence: 1, source: 'manual', status: 'confirmed', beforeFrame: 'x' }] } : { lastWaterChange: '2026-12-26' } }));
    }
    if (req.headers.authorization !== 'Bearer secret') { res.statusCode = 401; return res.end('{}'); }
    if (req.method === 'POST') asked.push([req.url, JSON.parse(body)]);
    res.end(JSON.stringify(ecobee));
  });
});
await new Promise((ok) => ha.listen(0, '127.0.0.1', ok));
after(() => ha.close());
put('token', 'secret\n');
put('.config/potluck/thermostat.json', JSON.stringify({ url: `http://127.0.0.1:${ha.address().port}`, entity: 'climate.hall', tokenFile: join(home, 'token') }));
put('.config/potluck/garden.json', JSON.stringify({ host: 'me@tower', key: '/k', zone: 'America/Los_Angeles', fullAuto: `http://127.0.0.1:${ha.address().port}`, photos: join(home, 'photos') }));
mkdirSync(join(home, 'photos')); for (const n of ['2026-07-30-upper', '2026-08-01-first-upper', '2026-08-01-last-lower', 'recent-upper-01']) put(`photos/${n}.jpg`, n);
put('bin/ssh', `#!/bin/bash\ncd "${home}"; exec bash -c "\${@: -1}"\n`); chmodSync(join(home, 'bin/ssh'), 0o755);
process.env.PATH = `${join(home, 'bin')}:${process.env.PATH}`;
put('goe/gardyn.log', '2026-08-01 12:00:00,028 - __main__ - INFO - Publishing Water Level: 9.69cm\n2026-08-01 12:00:01,000 - __main__ - INFO - Publishing Humidity: 50\n');
const { default: thermostat } = await import('../../home/devices/thermostat.mjs');
const { default: garden, checkSchedule } = await import('../../home/devices/garden.mjs');

test('the thermostat holds only what it can, and never away for good', async () => {
  const { temperature, mode, comfort, resume, status } = thermostat.actions;
  assert.deepEqual((await status.run()).comforts, ['home']);
  await temperature.run({ target: 70.5 });
  await assert.rejects(temperature.run({ target: 120 }), /from 44.6 to 95/);
  await assert.rejects(temperature.run({ target: 70.2 }), /steps of 0.5/);
  await assert.rejects(temperature.run({ low: 60, high: 70 }), /target/);
  await assert.rejects(comfort.run({ comfort: 'away_indefinitely' }), /no such/);
  await assert.rejects(mode.run({ mode: 'dry' }), /no such/);
  ecobee.state = 'heat_cool';
  await assert.rejects(temperature.run({ low: 75, high: 70 }), /below/);
  await temperature.run({ low: 68, high: 75 });
  ecobee.state = 'off';
  await assert.rejects(temperature.run({ target: 70 }), /is off/);
  await resume.run();
  assert.deepEqual(asked, [
    ['/api/services/climate/set_temperature', { entity_id: 'climate.hall', temperature: 70.5 }],
    ['/api/services/climate/set_temperature', { entity_id: 'climate.hall', target_temp_low: 68, target_temp_high: 75 }],
    ['/api/services/ecobee/resume_program', { entity_id: 'climate.hall', resume_all: true }],
  ]);
});

test('the garden refuses a schedule the tower would ignore', () => {
  const light = [{ time: '07:00', brightness: 100 }], water = [{ time: '10:00', minutes: 5 }];
  assert.deepEqual(checkSchedule({ light: [{ ...light[0], extra: 1 }], water }), { light, water });
  for (const bad of [{ light: [], water }, { light: [...light, ...light], water }, { light, water: [{ time: '10:00', minutes: 16 }] }, { light, water: [{ time: '23:58', minutes: 5 }] }, { light: [{ time: '7:00; rm', brightness: 1 }], water }, null])
    assert.throws(() => checkSchedule(bad));
});

test('the garden reads its past once, then only what is new', async () => {
  const at = Date.parse('2026-08-01T12:00:00-07:00');
  assert.deepEqual(await garden.actions.history.run(), { water: [[at, 9.69]], restarts: [] });
  put('goe/gardyn.log', `${readFileSync(join(home, 'goe/gardyn.log'))}2026-12-01 12:00:00,000 - __main__ - INFO - Connecting to localhost on port 1883\n2026-12-01 12:30:00,000 - __main__ - INFO - Publishing Water Level: 8.1cm\n`);
  const now = await garden.actions.history.run();
  assert.deepEqual(now, { water: [[at, 9.69], [Date.parse('2026-12-01T12:30:00-08:00'), 8.1]], restarts: [Date.parse('2026-12-01T12:00:00-08:00')] });
  await assert.rejects(garden.actions.light.run({ percent: 101 }), /0 to 100/);
  await assert.rejects(garden.actions.camera.run({ camera: '../etc' }), /upper or lower/);
  assert.ok(!existsSync(join(home, 'goe/schedule.json')));
});

test('what Full Auto keeps: plants, harvests, water changes and photos', async () => {
  const a = garden.actions, all = { pods: [{ rail: 1, level: 1, plant: 'Dill' }], harvests: [{ id: 'a', podId: 'R1-L1', plant: 'Dill', estimatedOn: '2026-08-01', confidence: 1, source: 'manual', status: 'confirmed' }] };
  assert.deepEqual(await a.plants.run(), all);
  assert.deepEqual(await a.set_plant.run({ rail: 1, level: 1, plant: 'Dill' }), all);
  await a.add_harvest.run({ pod: 'R1-L1', day: '2026-08-01' });
  await assert.rejects(a.remove_harvest.run({ id: 'gone' }), /No such harvest/);
  assert.deepEqual([await a.last_water_change.run(), await a.water_changed.run()], [{ day: '2026-12-26' }, { day: '2026-12-26' }]);
  assert.deepEqual(told.map(([n, i]) => [n.split('/')[1], i]), [['updatePlant', { rail: 1, level: 1, plant: 'Dill', lastHarvested: null, note: '' }], ['addHarvest', { podId: 'R1-L1', estimatedOn: '2026-08-01' }], ['removeHarvest', { id: 'gone' }], ['recordWaterChange', {}]]);
  assert.deepEqual(a.archive.run(), { upper: ['2026-07-30-midday', '2026-08-01-first'], lower: ['2026-08-01-last'] });
  assert.deepEqual(a.photos.run({ camera: 'upper', names: ['2026-07-30-midday', '2026-08-02-first'] }), { jpegs: { '2026-07-30-midday': Buffer.from('2026-07-30-upper').toString('base64') } });
  assert.throws(() => a.photos.run({ camera: 'upper', names: ['../../token'] }), /names/);
  assert.throws(() => a.photos.run({ camera: '..', names: [] }), /upper or lower/);
});
