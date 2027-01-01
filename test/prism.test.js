// The protocol (src/prism.js, src/identity.js), pure.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { parsePortId, portId, wallboxId } from '../src/identity.js';
import {
  ROLE,
  buildDevice,
  commandTopic,
  parseFeatureId,
  parseNumber,
  statesOf,
  topicsOf,
} from '../src/prism.js';

test('the topics read: exact ones, never the commands, the serial number nor a wildcard', () => {
  const topics = [...topicsOf('garage/prism').keys()];
  assert.equal(topics.length, 30);
  for (const topic of topics) {
    assert.ok(topic.startsWith('garage/prism/'), topic);
    assert.doesNotMatch(topic, /[+#]|hello|\/command\/|input/);
  }
  for (const name of ['1/state', '2/mode', '0/info/temperature/core', 'energy_data/power_grid']) {
    assert.ok(topics.includes(`garage/prism/${name}`), name);
  }
  assert.ok(topics.includes('garage/prism/commandresult/set_mode/success'));
  assert.equal(commandTopic('prism', 2, 'set_mode'), 'prism/2/command/set_mode');
});

test('numbers are strict: empty is not 0, no exponent, no text, bounds, whole numbers', () => {
  const spec = ['x', -5, 300];
  assert.equal(parseNumber('236.0', spec), 236);
  assert.equal(parseNumber(' -2 ', spec), -2);
  assert.ok(Object.is(parseNumber('-0', spec), 0));
  for (const bad of ['', ' ', 'NaN', '1e2', '0x10', '1,5', '12 W', 'Infinity', '301', '-6']) {
    assert.equal(parseNumber(bad, spec), undefined, JSON.stringify(bad));
  }
  assert.equal(parseNumber('3.0', ['x', 0, 9, true]), 3);
  assert.equal(parseNumber('3.5', ['x', 0, 9, true]), undefined);
});

test('the state of the port -> status, connector, charging state, plugged', () => {
  const of = (value) => Object.fromEntries(statesOf('state', value));
  const expect = { 1: ['idle', 0, 4, 0], 2: ['waiting', 1, 1, 1], 3: ['charging', 1, 0, 1] };
  expect[4] = ['paused', 1, 3, 1];
  for (const [value, [text, connector, charging, plugged]] of Object.entries(expect)) {
    assert.deepEqual(of(Number(value)), {
      [ROLE.STATUS]: { text },
      [ROLE.CONNECTOR]: { state: connector },
      [ROLE.CHARGING_STATE]: { state: charging },
      [ROLE.PLUGGED]: { state: plugged },
    });
  }
  assert.deepEqual(of(9), { [ROLE.STATUS]: { text: 'unknown' } });
});

test('the mode: the load balancing pause is read, never offered as a choice', () => {
  const of = (value) => Object.fromEntries(statesOf('mode', value));
  assert.deepEqual(of(1), { mode: { text: 'solar' }, 'set-mode': { text: 'solar' } });
  assert.deepEqual(of(2), { mode: { text: 'normal' }, 'set-mode': { text: 'normal' } });
  assert.deepEqual(of(3), { mode: { text: 'pause' }, 'set-mode': { text: 'pause' } });
  assert.deepEqual(of(7), { mode: { text: 'autolimit-pause' } });
  assert.deepEqual(of(5), { mode: { text: 'unknown' } });
});

test('units: mA -> A, Wh -> kWh, s -> min; an unknown error code stays visible', () => {
  const of = (field, value) => Object.fromEntries(statesOf(field, value));
  assert.deepEqual(of('current', 15_500), { current: { state: 15.5 } });
  assert.deepEqual(of('sessionEnergy', 3900), { 'session-energy': { state: 3.9 } });
  assert.deepEqual(of('totalEnergy', 719_800), { 'energy-index': { state: 719.8 } });
  assert.deepEqual(of('sessionTime', 16_030), { 'session-duration': { state: 267 } });
  assert.deepEqual(of('error', 0), { error: { state: 0 }, 'error-code': { text: 'none' } });
  assert.deepEqual(of('error', 12), { error: { state: 1 }, 'error-code': { text: '12' } });
  assert.deepEqual(of('gridPower', -2), { 'grid-power': { state: -2 } });
  assert.deepEqual(of('solarPower', -4), { 'solar-power': { state: 0 } });
  assert.deepEqual(of('housePower', -4), {});
  assert.deepEqual(of('userCurrent', 5), { 'max-current': { state: 5 } });
});

test('ids: the base topic gives the id, frozen; the second cable apart', () => {
  // A change here orphans the devices of every user.
  assert.equal(wallboxId('prism'), 'bb4c8eb92b6e');
  assert.equal(portId('bb4c8eb92b6e', 1), 'bb4c8eb92b6e');
  assert.equal(portId('bb4c8eb92b6e', 2), 'bb4c8eb92b6e-2');
  assert.deepEqual(parsePortId('bb4c8eb92b6e-2'), { id: 'bb4c8eb92b6e', port: 2 });
  for (const bad of ['7c9ad0e92e8', 'bb4c8eb92b6e-3', '', undefined, '__proto__']) {
    assert.equal(parsePortId(bad), undefined);
  }
  const gladys = createFakeGladys({ selector: 's' });
  const id = wallboxId('prism');
  assert.deepEqual(parseFeatureId(gladys, `ext:s:prism:${id}:set-mode`), {
    id,
    port: 1,
    platformId: id,
    role: 'set-mode',
  });
  for (const bad of [
    `ext:s:prism:${id}:nope`,
    `ext:t:prism:${id}:mode`,
    `ext:s:prism:${id}:mode:x`,
  ])
    assert.equal(parseFeatureId(gladys, bad), undefined);
});

test('the devices: read only but the pause without the option; the wallbox values once', () => {
  const gladys = createFakeGladys({ selector: 's' });
  const build = (more) =>
    buildDevice(gladys, { id: wallboxId('prism'), base: 'prism', language: 'fr', ...more });
  const roles = (device) => device.features.map((f) => f.external_id.split(':').at(-1));
  const plain = build({ port: 1, commands: false });
  assert.deepEqual(
    plain.features.filter((f) => !f.read_only).map((f) => f.external_id.split(':').at(-1)),
    ['pause-charging'],
  );
  assert.ok(roles(plain).includes('temperature') && !roles(plain).includes('grid-power'));
  const full = build({ port: 1, commands: true, maxCurrent: 20, metered: new Set(['grid-power']) });
  assert.ok(roles(full).includes('grid-power') && !roles(full).includes('solar-power'));
  const current = full.features.find((f) => f.external_id.endsWith(':set-current'));
  assert.deepEqual([current.min, current.max], [6, 20]);
  const second = build({ port: 2, commands: true, base: 'garage/prism' });
  assert.ok(!roles(second).includes('temperature'));
  assert.equal(second.name, 'Borne Silla Prism (garage/prism), câble 2');
});
