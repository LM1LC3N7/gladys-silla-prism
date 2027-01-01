// Reading: freshness, Discovery, status, failures of the broker, of Gladys
// and of /data. The commands are in test/commands.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refusedMark } from '../src/identity.js';
import { credentialsKey, normalizeConfig } from '../src/config.js';
import { testClock } from './helpers/clock.js';
import {
  CONFIG,
  DEVICE,
  F,
  MINUTE,
  PASSWORD,
  SALT,
  SECOND,
  SNAPSHOT,
  START,
  allTopics,
  createdDevice,
  openBroker,
  published,
  saltedStore,
  says,
  settle,
  setup,
  statesOf,
  statusText,
  within,
} from './helpers/app.js';

const HOUR = 60 * MINUTE;
const badge = (t, id = DEVICE()) =>
  t.gladys.fake.transports.filter((e) => e.device_external_id === id).at(-1)?.transport;
const discovered = (t) => t.gladys.fake.discoveredDevices ?? [];

test('a retained value makes the device but is not sent before the Prism speaks', async () => {
  const t = await setup();
  await t.clock.advance(5 * SECOND);
  assert.equal(t.gladys.fake.states.length, 0);
  assert.equal(discovered(t).length, 1);
  assert.equal(discovered(t)[0].external_id, DEVICE());
  assert.match(statusText(t.gladys), /No wallbox out of 1 has published anything recently/);
  assert.equal(t.gladys.fake.connectionStatus.connected, false);
  assert.equal(badge(t), 'unreachable');
  // One value published now: as it publishes every change, the others are current,
  // once it had the time to publish what changed while it was away.
  await says(t, { '1/volt': '235.0' });
  await t.clock.advance(4 * SECOND);
  assert.equal(t.gladys.fake.states.length, 1);
  await t.clock.advance(3 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('status')), ['charging']);
  assert.deepEqual(statesOf(t.gladys, F('mode')), ['normal']);
  assert.deepEqual(statesOf(t.gladys, F('power')), [3650]);
  assert.deepEqual(statesOf(t.gladys, F('voltage')), [235]);
  assert.deepEqual(statesOf(t.gladys, F('energy-index')), [719.8]);
  assert.ok(t.gladys.fake.states.every((s) => s.created_at === undefined));
  assert.match(statusText(t.gladys), /Connected: 1 wallbox\(es\) out of 1/);
  assert.equal(badge(t), 'local');
  assert.deepEqual(published(t), [], 'nothing is written by itself');
});

test('a retained copy arriving after a live value never replaces it', async () => {
  const t = await setup({ snapshot: {} });
  await says(t, { '1/state': '1' });
  await says(t, { '1/state': '3', '1/mode': '3' }, { retain: true });
  await t.clock.advance(3 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('mode')), [], 'it may publish another one');
  await t.clock.advance(4 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('status')), ['idle']);
  assert.deepEqual(statesOf(t.gladys, F('mode')), ['pause'], 'the others still count');
});

test('unreadable values are ignored, the last one stays; an empty payload is not 0', async () => {
  const t = await setup({ live: true });
  await t.clock.advance(20 * SECOND);
  await says(t, { '1/w': 'abc', '1/volt': '', '1/amp': Buffer.from([0xff, 0xfe]) });
  await says(t, { '1/wh': '9'.repeat(2000), '1/pilot': '-4' });
  await t.clock.advance(20 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('power')), [3650]);
  assert.deepEqual(statesOf(t.gladys, F('voltage')), [235]);
  assert.deepEqual(statesOf(t.gladys, F('current')), [15.5]);
  assert.ok(!t.logger.lines.some((l) => l.includes('abc')));
  await says(t, { '1/state': '8' });
  await t.clock.advance(2 * SECOND);
  assert.equal(statesOf(t.gladys, F('status')).at(-1), 'unknown');
});

test('0 W of a meter that does not exist is not a measurement; proven, it is', async () => {
  const t = await setup({ devices: [createdDevice({ metered: [] })], live: true });
  await t.clock.advance(5 * SECOND);
  const roles = () => discovered(t)[0].features.map((f) => f.external_id.split(':').at(-1));
  assert.ok(roles().includes('grid-power'), '4100 W seen');
  assert.ok(!roles().includes('solar-power') && !roles().includes('house-power'));
  await says(t, { 'energy_data/power_solar': '1200' });
  await t.clock.advance(3 * SECOND);
  assert.ok(roles().includes('solar-power'));
  // Created with the meter: a 0 counts at once, after a restart too.
  const u = await setup({
    devices: [createdDevice({ metered: ['solar-power'] })],
    snapshot: { ...SNAPSHOT, 'energy_data/power_grid': '0' },
    live: true,
  });
  await u.clock.advance(7 * SECOND);
  assert.deepEqual(statesOf(u.gladys, F('solar-power')), [0]);
  assert.ok(!discovered(u)[0].features.some((f) => f.external_id.endsWith('grid-power')));
});

test('a second cable is a second device, only once its state was seen', async () => {
  const t = await setup({ live: true });
  await says(t, { '2/volt': '0' });
  await t.clock.advance(5 * SECOND);
  assert.equal(discovered(t).length, 1);
  await says(t, { '2/state': '2' });
  await t.clock.advance(5 * SECOND);
  assert.deepEqual(
    discovered(t).map((d) => d.external_id),
    [DEVICE(), DEVICE('prism', 2)],
  );
});

test('several wallboxes: one topic each, one silent never hides the other', async () => {
  const config = { ...CONFIG, base_topics: 'prism, garage/prism' };
  const devices = [createdDevice(), createdDevice({ base: 'garage/prism' })];
  const t = await setup({ config, devices, live: true });
  await says(t, SNAPSHOT, { base: 'garage/prism', retain: true });
  await t.clock.advance(5 * SECOND);
  assert.equal(statesOf(t.gladys, F('power', 'garage/prism')).length, 0);
  assert.equal(badge(t), 'local');
  assert.equal(badge(t, DEVICE('garage/prism')), 'unreachable');
  assert.match(statusText(t.gladys), /1 wallbox\(es\) out of 2/);
});

test('silence: 10 min with a vehicle, 1 h without, then unreachable and back', async () => {
  const t = await setup({ live: true });
  await t.clock.advance(9 * MINUTE);
  assert.equal(badge(t), 'local');
  await t.clock.advance(2 * MINUTE);
  assert.equal(badge(t), 'unreachable');
  assert.equal(t.gladys.fake.connectionStatus.connected, false);
  await says(t, { '1/state': '1' });
  assert.equal(badge(t), 'local');
  await t.clock.advance(55 * MINUTE);
  assert.equal(badge(t), 'local', 'nothing changes without a vehicle');
  await t.clock.advance(7 * MINUTE);
  assert.equal(badge(t), 'unreachable');
});

test('the broker lost: unreachable, and nothing of before counts after it', async () => {
  const t = await setup({ live: true });
  await t.clock.advance(7 * SECOND);
  t.mqtt.last.close();
  await settle();
  assert.equal(badge(t), 'unreachable');
  assert.match(statusText(t.gladys), /lost/);
  const count = t.gladys.fake.states.length;
  await openBroker(t, { snapshot: { '1/state': '1' } });
  await t.clock.advance(20 * SECOND);
  assert.equal(t.gladys.fake.states.length, count, 'not proven yet');
  await says(t, { '1/volt': '230.0' });
  await t.clock.advance(7 * SECOND);
  assert.equal(statesOf(t.gladys, F('status')).at(-1), 'idle');
  assert.deepEqual(statesOf(t.gladys, F('power')), [3650], 'the old power is not sent again');
});

test('the broker lost: a copy kept by the broker counts again after a live value of before', async () => {
  const t = await setup({ live: true });
  await says(t, { '1/state': '3' });
  await t.clock.advance(5 * SECOND);
  t.mqtt.last.close();
  await settle();
  await openBroker(t, { snapshot: { '1/state': '1' } });
  await says(t, { '1/volt': '230.0' });
  await t.clock.advance(7 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('status')), ['charging', 'idle']);
});

test('a device created later gets the current values, dated; none of a silent wallbox', async () => {
  const t = await setup({ devices: [], live: true });
  await t.clock.advance(5 * SECOND);
  assert.equal(t.gladys.fake.states.length, 0);
  await t.gladys.fake.deviceCreated(discovered(t)[0]);
  await t.clock.advance(2 * SECOND);
  const [status] = t.gladys.fake.states.filter((s) => s.device_feature_external_id === F('status'));
  assert.equal(status.text, 'charging');
  assert.ok(Date.parse(status.created_at) <= START + 5 * SECOND);
  const u = await setup({ devices: [] });
  await u.clock.advance(5 * SECOND);
  await u.gladys.fake.deviceCreated(discovered(u)[0]);
  await u.clock.advance(5 * SECOND);
  assert.equal(u.gladys.fake.states.length, 0);
  // It did speak, but has gone silent since: what it said then is out of date.
  const v = await setup({ devices: [], live: true });
  await says(v, { '1/volt': '235.0', '1/mode': '2' });
  await v.clock.advance(2 * HOUR);
  await v.gladys.fake.deviceCreated(discovered(v)[0]);
  await v.clock.advance(5 * SECOND);
  assert.equal(v.gladys.fake.states.length, 0);
});

test('a created device never loses a feature when the option is turned off', async () => {
  const t = await setup({ live: true });
  await t.clock.advance(5 * SECOND);
  const ids = discovered(t)[0].features.map((f) => f.external_id);
  assert.ok(ids.includes(F('set-mode')) && ids.includes(F('set-current')));
  const mode = discovered(t)[0].features.find((f) => f.external_id === F('set-mode'));
  assert.equal(mode.supported_options.length, 3);
  const u = await setup({ devices: [], live: true });
  await u.clock.advance(5 * SECOND);
  assert.ok(!discovered(u)[0].features.some((f) => f.external_id === F('set-mode')));
});

test('the energy index: a drop is held, said, accepted in two presses', async () => {
  const t = await setup({ live: true });
  await t.clock.advance(15 * SECOND);
  await says(t, { '1/wh_total': '0' });
  await says(t, { '1/wh_total': '1500' });
  await t.clock.advance(15 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('energy-index')), [719.8]);
  assert.match(statusText(t.gladys), /held back \(719\.8 kWh → 1\.5 kWh\)/);
  assert.equal(t.store.data.meters['bb4c8eb92b6e'].held.to, 1.5, 'in /data at once');
  const press = () => t.gladys.fake.action('accept_held_index');
  await press();
  await t.clock.advance(5 * SECOND);
  await press();
  await t.clock.advance(15 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('energy-index')), [719.8, 1.5]);
  assert.doesNotMatch(statusText(t.gladys), /held back/);
});

test('/data unreadable: all but the index works, nothing is written over, then it is', async () => {
  const store = saltedStore({ meters: {} });
  let failing = true;
  const load = store.load.bind(store);
  store.load = async () => {
    if (failing) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    return load();
  };
  const t = await setup({ store, live: true });
  await t.clock.advance(65 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('status')), ['charging']);
  assert.deepEqual(statesOf(t.gladys, F('energy-index')), []);
  assert.match(statusText(t.gladys), /\/data could not be read/);
  assert.equal(store.saves, 0);
  failing = false;
  await t.clock.advance(12 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('energy-index')), [719.8]);
  assert.doesNotMatch(statusText(t.gladys), /\/data/);
  await t.clock.advance(MINUTE);
  assert.ok(store.saves > 0);
});

test('/data that never answers: connected after 5 s, one read at a time, stop() returns', async () => {
  const store = saltedStore();
  let reads = 0;
  store.load = () => {
    reads += 1;
    return new Promise(() => {});
  };
  const a = await setup({ store, wait: false, open: false });
  await a.clock.advance(6 * SECOND);
  assert.equal(a.mqtt.clients.length, 1);
  await openBroker(a, { live: true });
  await a.clock.advance(MINUTE);
  assert.equal(reads, 1);
  assert.deepEqual(statesOf(a.gladys, F('status')), ['charging']);
  await within(a.app.stop());
});

test('stop(): a stuck save never holds it, no timer is left', async () => {
  const store = saltedStore();
  const t = await setup({ store, live: true });
  await t.clock.advance(5 * SECOND);
  store.save = () => new Promise(() => {});
  const stopping = t.app.stop();
  await t.clock.advance(6 * SECOND);
  await within(stopping);
  assert.equal(t.clock.pending, 0);
});

test('credentials refused: stopped for good, a mark only in /data, others are tried', async () => {
  const t = await setup({ open: false });
  t.mqtt.last.refuse(5);
  await settle();
  assert.match(statusText(t.gladys), /refused the connection/);
  await t.clock.advance(24 * HOUR);
  assert.equal(t.mqtt.clients.length, 1);
  assert.equal(t.store.data.refused.length, 2);
  // After a restart: not sent again.
  const again = await setup({ store: t.store, open: false });
  assert.equal(again.mqtt.clients.length, 0);
  assert.match(statusText(again.gladys), /Stopped/);
  await again.gladys.fake.configUpdated({ ...CONFIG, password: 'another' });
  await settle();
  assert.equal(again.mqtt.clients.length, 1);
  await openBroker(again);
  assert.equal(t.store.data.refused, null);
});

test('other credentials with the same two-byte mark are tried in the same process', async () => {
  const t = await setup({ open: false });
  t.mqtt.last.refuse(135);
  await settle();
  const other = { ...CONFIG, password: 'other' };
  t.app.memory.refused = refusedMark(SALT, credentialsKey(normalizeConfig(other)));
  await t.gladys.fake.configUpdated(other);
  await settle();
  assert.equal(t.mqtt.clients.length, 2);
});

test('a CONNECT left unanswered twice: 15 min, kept in /data', async () => {
  const t = await setup({ open: false });
  const unanswered = () => {
    t.mqtt.last.options.onAttempt();
    t.mqtt.last.options.onOpen();
    t.mqtt.last.close();
  };
  unanswered();
  unanswered();
  await settle();
  assert.match(statusText(t.gladys), /twice without answering: next try in 15 min/);
  assert.equal(t.store.data.pause.failures, 1);
  await t.clock.advance(14 * MINUTE);
  assert.equal(t.mqtt.clients.length, 1);
  await t.clock.advance(2 * MINUTE);
  assert.equal(t.mqtt.clients.length, 2);
});

test('another password during that pause is tried at once', async () => {
  const t = await setup({ open: false });
  for (let i = 0; i < 2; i += 1) {
    t.mqtt.last.options.onOpen();
    t.mqtt.last.close();
  }
  await settle();
  await t.gladys.fake.configUpdated({ ...CONFIG, password: 'another' });
  await settle();
  assert.equal(t.mqtt.clients.length, 2);
  assert.equal(t.store.data.pause.failures, 0);
});

test('a broker without MQTT 5: 3.1.1, said in the status', async () => {
  const t = await setup({ open: false });
  t.mqtt.last.refuse(132);
  await settle();
  assert.equal(t.mqtt.last.options.protocolVersion, 4);
  await openBroker(t, { live: true });
  assert.match(statusText(t.gladys), /MQTT 3\.1\.1/);
});

test('the configuration unreadable, at the start and later: tried again without end', async () => {
  // The first read is the one of the fake SDK, before the handlers.
  let failures = 3;
  let calls = 0;
  const t = await setup({
    open: false,
    getConfig: async (original) => {
      calls += 1;
      if (calls > 1 && failures > 0) {
        failures -= 1;
        throw new Error('timeout');
      }
      return original();
    },
  });
  assert.match(statusText(t.gladys), /could not be read from Gladys/);
  await t.clock.advance(2 * MINUTE);
  assert.equal(t.mqtt.clients.length, 1);
  await openBroker(t, { live: true });
  failures = 1;
  await t.app.gladysConnected();
  assert.match(statusText(t.gladys), /could not be read from Gladys/);
  await t.clock.advance(10 * SECOND);
  assert.match(statusText(t.gladys), /Connected: 1/);
  assert.equal(t.mqtt.clients.length, 1, 'the connection to the broker was kept');
});

test('Gladys comes back: status, Discovery and badges again, no value as new', async () => {
  const t = await setup({ live: true });
  await t.clock.advance(20 * SECOND);
  const states = t.gladys.fake.states.length;
  const badges = t.gladys.fake.transports.length;
  await t.app.gladysConnected();
  await t.clock.advance(20 * SECOND);
  assert.equal(t.gladys.fake.states.length, states);
  assert.ok(t.gladys.fake.transports.length > badges, 'the badge again');
  assert.equal(badge(t), 'local');
  assert.equal(t.mqtt.clients.length, 1);
});

test('the configuration: a wrong one is said, an option keeps the connection', async () => {
  const t = await setup({ config: {}, open: false });
  assert.match(statusText(t.gladys), /Type the address/);
  assert.equal(t.mqtt.clients.length, 0);
  const u = await setup();
  await u.gladys.fake.configUpdated({ ...CONFIG, allow_commands: true, language: 'en' });
  await settle();
  assert.equal(u.mqtt.clients.length, 1);
  await u.gladys.fake.configUpdated({ ...CONFIG, base_topics: 'other' });
  await settle();
  assert.equal(u.mqtt.clients.length, 2);
  assert.equal(u.mqtt.clients[0].ended, true);
});

test('nothing from the Prism: said after 30 s', async () => {
  const t = await setup({ snapshot: {} });
  assert.match(statusText(t.gladys), /waiting for the Silla Prism/);
  await t.clock.advance(31 * SECOND);
  assert.match(statusText(t.gladys), /nothing from a Silla Prism/);
  assert.deepEqual(t.mqtt.last.subscriptions, allTopics());
});

test('the connection test: what was found, and a refusal not sent twice', async () => {
  const t = await setup({ live: true });
  const run = t.app.testConnection();
  await settle();
  assert.match((await within(t.app.testConnection())).en, /Wait a few seconds/);
  const probe = t.mqtt.last;
  probe.open();
  await says(t, { '1/state': '3' }, { retain: true });
  await t.clock.advance(11 * SECOND);
  assert.match((await within(run)).en, /1 wallbox\(es\) found out of 1, 0 published/);
  assert.equal(probe.ended, true);
  const second = t.app.testConnection();
  await settle();
  t.mqtt.last.refuse(5);
  assert.match((await within(second)).en, /refused/);
  assert.deepEqual(published(t), []);
});

test('the password, the user and the base topic never reach the logs, /data nor the status', async () => {
  const config = { ...CONFIG, username: 'jane-doe', base_topics: 'secret-garage/prism' };
  const t = await setup({ config, devices: [], open: false });
  t.mqtt.last.emit('error', new Error(`connect mqtt://jane-doe:${PASSWORD}@host failed`));
  await openBroker(t);
  await says(t, { '1/w': 'x', '1/state': '3' }, { base: 'secret-garage/prism' });
  await t.clock.advance(MINUTE);
  t.mqtt.last.refuse(5);
  await settle();
  const everything = [
    ...t.logger.lines,
    JSON.stringify(t.store.data),
    JSON.stringify(t.gladys.fake.connectionStatus),
  ].join('\n');
  for (const secret of [PASSWORD, 'jane-doe', 'secret-garage']) {
    assert.ok(!everything.includes(secret), secret);
  }
});

test('a wall clock set back or forward changes neither the silence nor the index', async () => {
  const clock = testClock({ start: START });
  let shift = 0;
  const t = await setup({ clock: { ...clock, now: () => clock.now() + shift }, live: true });
  await clock.advance(5 * SECOND);
  shift = 365 * 24 * HOUR;
  await says(t, { '1/wh_total': '900000' });
  await clock.advance(MINUTE);
  assert.equal(badge(t), 'local');
  assert.deepEqual(statesOf(t.gladys, F('energy-index')), [719.8], 'a jump, whatever the date');
});

test('a wallbox back after days: what it publishes replaces what the broker kept, nothing in between', async () => {
  const t = await setup();
  await says(t, { '0/info/temperature/core': '20' });
  await t.clock.advance(3 * SECOND);
  await says(t, { '1/state': '1', '1/w': '0' });
  await t.clock.advance(10 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('status')), ['idle'], 'never "charging"');
  assert.deepEqual(statesOf(t.gladys, F('power')), [0]);
  assert.deepEqual(statesOf(t.gladys, F('mode')), ['normal'], 'what it did not publish');
  // Gone before these 5 s: nothing is released.
  const u = await setup({ live: true });
  await u.clock.advance(2 * SECOND);
  u.mqtt.last.close();
  await openBroker(u);
  await u.clock.advance(MINUTE);
  assert.deepEqual(statesOf(u.gladys, F('status')), []);
});

test('a retained message being erased is no sign of life; each value published is', async () => {
  const t = await setup();
  await says(t, { '1/state': '', '1/volt': '' });
  // The answer to a command of someone else, or its erasure.
  await says(t, { 'commandresult/set_mode/success': '' });
  await t.clock.advance(MINUTE);
  assert.equal(badge(t), 'unreachable');
  assert.equal(t.gladys.fake.states.length, 0);
  // Silent for 10 min since the last value, not since the first.
  const u = await setup({ live: true });
  await u.clock.advance(8 * MINUTE);
  await says(u, { '1/volt': '231.0' });
  await u.clock.advance(8 * MINUTE);
  assert.equal(badge(u), 'local');
});

test('two cables: each has its own values', async () => {
  const t = await setup({ devices: [createdDevice(), createdDevice({ port: 2 })], live: true });
  await says(t, { '2/state': '1', '2/mode': '1', '2/w': '0', '2/user_amp': '10' });
  await t.clock.advance(7 * SECOND);
  for (const [role, one, two] of [
    ['status', 'charging', 'idle'],
    ['mode', 'normal', 'solar'],
    ['power', 3650, 0],
    ['max-current', 16, 10],
  ]) {
    assert.deepEqual(statesOf(t.gladys, F(role)), [one], role);
    assert.deepEqual(statesOf(t.gladys, F(role, 'prism', 2)), [two], role);
  }
});

test('Gladys down, then the wallbox gone: no old text as new, the numbers with their date', async () => {
  const t = await setup({ live: true });
  await t.clock.advance(7 * SECOND);
  const publish = t.gladys.publishChangedStates.bind(t.gladys);
  t.gladys.publishChangedStates = async () => {
    throw new Error('down');
  };
  await says(t, { '1/state': '2', '1/w': '0', '1/mode': '1' });
  await t.clock.advance(5 * SECOND);
  t.mqtt.last.close();
  const count = t.gladys.fake.states.length;
  await t.clock.advance(3 * HOUR);
  t.gladys.publishChangedStates = publish;
  await t.clock.advance(MINUTE);
  const late = t.gladys.fake.states.slice(count);
  assert.ok(late.length > 0 && late.every((s) => s.created_at !== undefined));
  assert.ok(late.every((s) => s.text === undefined));
  // Still there: its last text is the one of now.
  const u = await setup({ live: true });
  const again = u.gladys.publishChangedStates.bind(u.gladys);
  u.gladys.publishChangedStates = async () => {
    throw new Error('down');
  };
  await u.clock.advance(3 * MINUTE);
  u.gladys.publishChangedStates = again;
  await u.clock.advance(MINUTE);
  assert.deepEqual(statesOf(u.gladys, F('status')), ['charging']);
});

test('a badge Gladys did not take is sent again', async () => {
  const t = await setup({ live: true });
  const publish = t.gladys.publishTransports.bind(t.gladys);
  t.gladys.publishTransports = async () => {
    throw new Error('down');
  };
  t.mqtt.last.close();
  await settle();
  assert.equal(badge(t), 'local');
  t.gladys.publishTransports = publish;
  await t.clock.advance(MINUTE);
  assert.equal(badge(t), 'unreachable');
});

test('a broker that refuses the subscription: said, not "check the Silla app"', async () => {
  const t = await setup({ open: false });
  const client = t.mqtt.last;
  client.subscribe = (topics, options, callback) => {
    callback(Object.assign(new Error('Subscribe error: Not authorized'), { code: 135 }));
  };
  await openBroker(t, { snapshot: {} });
  assert.match(statusText(t.gladys), /refuses to let this user read the base topic/);
});

test('refused credentials: the two bytes of the mark count', async () => {
  const credentials = credentialsKey(normalizeConfig(CONFIG));
  const mark = refusedMark(SALT, credentials);
  for (const refused of [
    [mark[0], mark[1] ^ 1],
    [mark[0] ^ 1, mark[1]],
  ]) {
    const t = await setup({ store: saltedStore({ refused }), open: false });
    assert.equal(t.mqtt.clients.length, 1);
  }
  const u = await setup({ store: saltedStore({ refused: mark }), open: false });
  assert.equal(u.mqtt.clients.length, 0);
});

test('credentials refused while /data is unreadable: nothing is written over it', async () => {
  const store = saltedStore();
  store.load = async () => {
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  };
  const t = await setup({ store, open: false });
  t.mqtt.last.refuse(5);
  await t.clock.advance(3 * MINUTE);
  assert.equal(store.saves, 0);
  assert.equal(t.mqtt.clients.length, 1, 'and not sent again');
});

test('what the broker kept is held again after each absence of the wallbox', async () => {
  // Gone after its values were released, or before.
  for (const [there, sent] of [
    [7 * SECOND, ['normal']],
    [2 * SECOND, []],
  ]) {
    const t = await setup({ live: true });
    await t.clock.advance(there);
    t.mqtt.last.close();
    await t.clock.advance(5 * SECOND);
    await openBroker(t, { snapshot: {}, live: true });
    await says(t, { '1/mode': '1' }, { retain: true });
    await t.clock.advance(3 * SECOND);
    assert.deepEqual(statesOf(t.gladys, F('mode')), sent);
    await t.clock.advance(4 * SECOND);
    assert.deepEqual(statesOf(t.gladys, F('mode')), [...sent, 'solar']);
  }
});
