// One thermostat, through Home Assistant on this network. From Full Auto's Thermostat. Its own schedule stays in charge:
// a temperature set here is a hold. Settings are in ~/.config/potluck/thermostat.json:
//   {"url": "http://127.0.0.1:8123", "entity": "climate.hallway", "tokenFile": "/path/to/a/private/token"}
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const { url, entity, tokenFile } = JSON.parse(readFileSync(join(homedir(), '.config/potluck/thermostat.json'), 'utf8'));
const MODES = ['off', 'heat', 'cool', 'heat_cool', 'auto'], NOT_OFFERED = ['away_indefinitely', 'indefinite'];

async function ask(path, body) {
  const res = await fetch(url + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000), body: body && JSON.stringify(body),
    headers: { Authorization: `Bearer ${readFileSync(tokenFile, 'utf8').trim()}`, 'Content-Type': 'application/json' },
  });
  if (res.status === 401 || res.status === 403) throw new Error('Home Assistant refused the saved token');
  if (!res.ok) throw new Error(`Home Assistant answered ${res.status}`);
  return res.json();
}
const num = (v) => (Number.isFinite(v) ? v : null);
async function status() {
  const { state, attributes: a } = await ask(`/api/states/${entity}`);
  return {
    name: a.friendly_name ?? 'Thermostat', connected: !['unavailable', 'unknown'].includes(state), mode: state, action: a.hvac_action ?? null,
    temperature: num(a.current_temperature), humidity: num(a.current_humidity), target: num(a.temperature), low: num(a.target_temp_low), high: num(a.target_temp_high),
    min: num(a.min_temp) ?? 45, max: num(a.max_temp) ?? 92, step: num(a.target_temp_step) ?? 1,
    modes: (a.hvac_modes ?? []).filter((m) => MODES.includes(m)), comfort: a.preset_mode ?? null, comforts: (a.preset_modes ?? []).filter((p) => !NOT_OFFERED.includes(p)),
  };
}
async function call(service, data, domain = 'climate') { await ask(`/api/services/${domain}/${service}`, { entity_id: entity, ...data }); return status(); }

export default {
  description: 'The thermostat at home',
  actions: {
    status: { description: 'The temperature now, what it is set to, and what it can be set to', run: status },
    temperature: {
      description: 'Hold a temperature until the next scheduled change: target to heat or cool, or low and high in heat_cool mode', changes: true,
      inputs: { target: { type: 'number' }, low: { type: 'number' }, high: { type: 'number' } },
      run: async (a) => {
        const s = await status();
        const ok = (v, what) => {
          if (v == null || v < s.min || v > s.max) throw new Error(`${what} must be from ${s.min} to ${s.max}`);
          if (Math.abs(v / s.step - Math.round(v / s.step)) > 0.001) throw new Error(`${what} must be in steps of ${s.step}`);
          return v;
        };
        if (!s.connected) throw new Error('The thermostat isn\'t answering');
        if (s.mode === 'off') throw new Error('The thermostat is off. Choose heat, cool or auto first');
        if (s.mode !== 'heat_cool' && s.mode !== 'auto') return call('set_temperature', { temperature: ok(a.target, 'target') });
        if (ok(a.low, 'low') >= ok(a.high, 'high')) throw new Error('low must be below high');
        return call('set_temperature', { target_temp_low: a.low, target_temp_high: a.high });
      },
    },
    mode: {
      description: 'Heat, cool, both or off', changes: true, inputs: { mode: { type: 'text', required: true, description: 'One of modes from status' } },
      run: async ({ mode }) => { if (!(await status()).modes.includes(mode)) throw new Error('This thermostat has no such mode'); return call('set_hvac_mode', { hvac_mode: mode }); },
    },
    comfort: {
      description: 'Hold a comfort setting, such as home or sleep', changes: true, inputs: { comfort: { type: 'text', required: true, description: 'One of comforts from status' } },
      run: async ({ comfort }) => { if (!(await status()).comforts.includes(comfort)) throw new Error('This thermostat has no such comfort setting'); return call('set_preset_mode', { preset_mode: comfort }); },
    },
    resume: { description: 'End any hold and go back to the thermostat\'s own schedule', changes: true, run: () => call('resume_program', { resume_all: true }, 'ecobee') },
  },
};
