// The lights at home, with pretend bulbs in place of the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = process.env.HOME = mkdtempSync(join(tmpdir(), 'lights-'));
mkdirSync(join(home, '.config/potluck'), { recursive: true });
writeFileSync(join(home, '.config/potluck/lights.json'), JSON.stringify({ a: 'Lamp', b: 'Ceiling', c: 'Ceiling', d: 'Desk' }));
const bulbs = { '10.0.0.1': { device: 'a', on: 1 }, '10.0.0.2': { device: 'b', on: 0 }, '10.0.0.3': { device: 'c', on: 1 } };
let searches = 0;
dgram.createSocket = () => {
  const on = {}; let open = true;
  const reply = (ip, cmd, data) => setTimeout(() => { if (open) on.message(JSON.stringify({ msg: { cmd, data } }), { address: ip }); }, 5);
  return {
    on(e, fn) { on[e] = fn; return this; }, bind: (_, fn) => setTimeout(fn), close: () => { open = false; },
    send(text, port, ip) {
      if (!open) throw new Error('closed');
      const { cmd, data } = JSON.parse(text).msg, b = bulbs[ip];
      if (cmd === 'scan') { searches++; for (const [at, x] of Object.entries(bulbs)) reply(at, 'scan', { device: x.device, ip: at }); }
      if (cmd === 'turn' && b) b.on = data.value;
      if (cmd === 'devStatus' && b) reply(ip, 'devStatus', { onOff: b.on, brightness: 50, color: {}, colorTemInKelvin: 4000 });
    },
  };
};
const { actions } = (await import('../../home/devices/lights.mjs')).default;
const show = (r) => r.lights.map((l) => `${l.name} ${l.bulbs} ${l.unknown ? 'no answer' : l.on ? 'on' : 'off'}`);

test('bulbs are found once, then remembered and asked directly', async () => {
  assert.deepEqual(show(await actions.list.run({})), ['Lamp 1 on', 'Ceiling 2 on', 'Desk 1 no answer']);
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.config/potluck/lights-seen.json'), 'utf8')), { a: '10.0.0.1', b: '10.0.0.2', c: '10.0.0.3' });
  const before = searches, t = Date.now();
  await actions.list.run({});
  assert.equal(searches, before, 'no new search');
  assert.ok(Date.now() - t < 300, 'and no waiting for the one that is off');
});
test('a bulb that stops answering stays listed; commands reach the others', async () => {
  const lamp = bulbs['10.0.0.1']; delete bulbs['10.0.0.1'];
  assert.deepEqual(show(await actions.list.run({})), ['Lamp 1 no answer', 'Ceiling 2 on', 'Desk 1 no answer']);
  bulbs['10.0.0.1'] = lamp;
  assert.deepEqual(show(await actions.power.run({ light: 'Ceiling', on: false })), ['Lamp 1 no answer', 'Ceiling 2 off', 'Desk 1 no answer']);
  assert.deepEqual(show(await actions.power.run({ light: 'all', on: true })), ['Lamp 1 on', 'Ceiling 2 on', 'Desk 1 no answer']);
  await assert.rejects(actions.power.run({ light: 'Desk', on: true }), /isn't on the network/);
  await assert.rejects(actions.power.run({ light: 'Nope', on: true }), /no light called/);
});
