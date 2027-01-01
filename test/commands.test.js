// What is published to the wallbox (src/commands.js, and the checks of
// src/app.js): the pause is never held back, the rest is off by default,
// bounded, published once and never later.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED,
  CONFIG,
  F,
  MINUTE,
  PAUSED,
  SECOND,
  START,
  command,
  createdDevice,
  openBroker,
  published,
  saltedStore,
  says,
  settle,
  setup,
  statesOf,
  statusText,
} from './helpers/app.js';

const ID = 'bb4c8eb92b6e';
const NORMAL = 'prism/1/command/set_mode 2';
const SOLAR = 'prism/1/command/set_mode 1';
const pause = (t, options) => command(t, 'pause-charging', 1, options);

// --- The pause -----------------------------------------------------------------

test('pause: published at once without the option nor the wallbox seen, confirmed by the mode', async () => {
  const t = await setup();
  const run = pause(t);
  assert.deepEqual(published(t), [PAUSED], 'synchronous');
  assert.deepEqual(t.mqtt.last.published[0].options, { qos: 0, retain: false });
  await says(t, { '1/mode': '3' });
  assert.ok(run.done && !run.error);
  await t.clock.advance(5 * MINUTE);
  assert.deepEqual(published(t), [PAUSED], 'once');
  assert.deepEqual(statesOf(t.gladys, F('mode')), ['pause']);
});

test('pause of the second cable: its own topic', async () => {
  const t = await setup({ devices: [createdDevice({ port: 2 })] });
  pause(t, { port: 2 });
  assert.deepEqual(published(t), ['prism/2/command/set_mode 3']);
});

test('pause chosen in the list of modes: the same, without the option', async () => {
  const t = await setup({ live: true });
  const run = command(t, 'set-mode', 'pause');
  assert.deepEqual(published(t), [PAUSED]);
  await says(t, { '1/mode': '3' });
  assert.ok(run.done && !run.error);
});

test('pause not confirmed: answered in time, published 3 more times, then given up', async () => {
  const t = await setup({ live: true });
  const run = pause(t);
  await t.clock.advance(3300);
  assert.ok(run.done && !run.error);
  assert.match(statusText(t.gladys), /Pause: sent, without confirmation/);
  await t.clock.advance(1000);
  assert.equal(published(t).length, 1);
  await t.clock.advance(1000);
  assert.equal(published(t).length, 2, 'after 5 s');
  await t.clock.advance(10 * SECOND);
  assert.equal(published(t).length, 3, 'after 15 s');
  await t.clock.advance(15 * SECOND);
  assert.equal(published(t).length, 4, 'after 30 s');
  await t.clock.advance(10 * MINUTE);
  assert.equal(published(t).length, 4);
  assert.match(statusText(t.gladys), /never confirmed by the wallbox/);
  assert.equal(t.mqtt.clients.length, 1, 'the broker answers: the connection is kept');
});

test('pause: a retained "pause" proves nothing, a live one does', async () => {
  const t = await setup();
  const run = pause(t);
  await says(t, { '1/mode': '3' }, { retain: true });
  await t.clock.advance(1000);
  assert.equal(run.done, false);
  await t.clock.advance(5 * SECOND);
  assert.equal(published(t).length, 2);
});

test('pause while already paused: no change is published, confirmed all the same', async () => {
  const t = await setup({ live: true });
  await says(t, { '1/mode': '3' });
  const run = pause(t);
  await settle();
  assert.equal(run.done, false);
  await says(t, { 'commandresult/set_mode/success': '' });
  assert.ok(run.done && !run.error);
  const silent = pause(t);
  await t.clock.advance(3300);
  assert.ok(silent.done && !silent.error);
  assert.doesNotMatch(statusText(t.gladys), /without confirmation/);
  await t.clock.advance(5 * MINUTE);
  assert.equal(published(t).length, 2);
});

test('pause: an error of the wallbox is tried again, and said at the end', async () => {
  const t = await setup({ live: true });
  pause(t);
  await says(t, { 'commandresult/set_mode/error': 'Bad syntax' });
  await t.clock.advance(MINUTE);
  assert.equal(published(t).length, 4);
  assert.match(statusText(t.gladys), /Pause: the wallbox answered with an error/);
  assert.ok(!t.logger.lines.join().includes('Bad syntax'));
});

test('pause never fights a mode chosen since, nor pauses the next vehicle', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(3 * SECOND);
  await says(t, { '1/mode': '1' });
  await t.clock.advance(MINUTE);
  assert.equal(published(t).length, 1);
  assert.match(statusText(t.gladys), /replaced by a later choice/);
  const u = await setup({ live: true });
  pause(u);
  await says(u, { '1/state': '1' });
  await u.clock.advance(MINUTE);
  assert.equal(published(u).length, 1);
});

test('pause: a mode on its way before it, or the load balancing, does not end it', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(500);
  await says(t, { '1/mode': '1' });
  await t.clock.advance(5 * SECOND);
  assert.equal(published(t).length, 2, 'published again');
  const u = await setup({ live: true });
  pause(u);
  await u.clock.advance(3 * SECOND);
  await says(u, { '1/mode': '7' });
  await u.clock.advance(3 * SECOND);
  assert.equal(published(u).length, 2);
});

test('pause right after "normal": ends its wait, and its late effect is paused again', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  await says(t, { '1/mode': '3' });
  const normal = command(t, 'set-mode', 'normal');
  const run = pause(t);
  assert.deepEqual(published(t), [NORMAL, PAUSED]);
  await settle();
  assert.match(normal.error, /replaced by a later choice/);
  // "pause" is still shown, but "normal" was not seen yet: not confirmed.
  await says(t, { 'commandresult/set_mode/success': '' });
  assert.equal(run.done, false);
  await t.clock.advance(2500);
  await says(t, { '1/mode': '2' });
  await t.clock.advance(3 * SECOND);
  assert.deepEqual(published(t), [NORMAL, PAUSED, PAUSED]);
  await says(t, { '1/mode': '3' });
  await t.clock.advance(MINUTE);
  assert.equal(published(t).length, 3);
});

test('pause with the broker unreachable: kept in /data, a connection at once, then sent', async () => {
  const t = await setup({ live: true });
  t.mqtt.last.close();
  await settle();
  const run = pause(t);
  assert.equal(t.mqtt.clients.length, 2, 'not after the usual 10 s');
  await settle();
  assert.deepEqual(Object.keys(t.store.data.stops), [ID]);
  await t.clock.advance(3300);
  assert.match(run.error, /not sent yet/);
  await t.clock.advance(5 * MINUTE);
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED]);
  await says(t, { '1/mode': '3' });
  assert.deepEqual(t.store.data.stops, {});
});

test('pause never sent: given up after 10 minutes, said, not sent later', async () => {
  const t = await setup({ open: false });
  pause(t);
  await t.clock.advance(10 * MINUTE + SECOND);
  assert.deepEqual(t.store.data.stops, {});
  await openBroker(t, { live: true });
  await t.clock.advance(MINUTE);
  assert.deepEqual(published(t), []);
  assert.match(statusText(t.gladys), /stayed out of reach for 10 minutes/);
});

test('pause kept by a restart: sent at the connection; too old, never', async () => {
  const at = START - 2 * MINUTE;
  const t = await setup({ store: saltedStore({ stops: { [ID]: at } }), open: false });
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED]);
  const u = await setup({ store: saltedStore({ stops: { [ID]: START - 11 * MINUTE } }) });
  assert.deepEqual(published(u), []);
  const v = await setup({ store: saltedStore({ stops: { [ID]: START + MINUTE } }) });
  assert.deepEqual(published(v), [], 'a date in the future is not a date');
});

test('pause: a kept one leaves before its 10 minutes counted from the press', async () => {
  const stops = { [ID]: START - 8 * MINUTE };
  const t = await setup({ store: saltedStore({ stops }), open: false });
  await t.clock.advance(2 * MINUTE + SECOND);
  await openBroker(t);
  assert.deepEqual(published(t), []);
});

test('pause before the configuration could be read: kept, sent once it is', async () => {
  let failing = true;
  let calls = 0;
  const t = await setup({
    open: false,
    getConfig: async (original) => {
      calls += 1;
      if (calls > 1 && failing) throw new Error('timeout');
      return original();
    },
  });
  const run = pause(t);
  await t.clock.advance(3300);
  assert.match(run.error, /not sent yet/);
  failing = false;
  await t.clock.advance(5 * SECOND);
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED]);
});

test('pause while /data does not answer: sent', async () => {
  const store = saltedStore();
  store.load = () => new Promise(() => {});
  store.save = () => new Promise(() => {});
  const t = await setup({ store, wait: false, open: false });
  await t.clock.advance(100);
  pause(t);
  assert.equal(t.mqtt.clients.length, 1, 'connected at once, without waiting for /data');
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED]);
  await t.clock.advance(10 * SECOND);
  assert.equal(t.mqtt.clients.length, 1);
});

test('pause kept while /data cannot be read: nothing is written over it', async () => {
  const store = saltedStore();
  store.load = async () => {
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  };
  const t = await setup({ store, open: false });
  pause(t);
  await t.clock.advance(3 * MINUTE);
  assert.equal(store.saves, 0);
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED]);
});

test('pause during the 15 min pause of the connection: tried at once', async () => {
  const t = await setup({ open: false });
  for (let i = 0; i < 2; i += 1) {
    t.mqtt.last.options.onOpen();
    t.mqtt.last.close();
  }
  await settle();
  assert.match(statusText(t.gladys), /twice without answering/);
  pause(t);
  assert.equal(t.mqtt.clients.length, 2);
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED]);
});

test('pause never sends again credentials the broker refused, nor storms it', async () => {
  const t = await setup({ open: false });
  t.mqtt.last.refuse(5);
  await settle();
  const run = pause(t);
  await t.clock.advance(3300);
  assert.match(run.error, /not sent yet/);
  assert.equal(t.mqtt.clients.length, 1);
  const u = await setup({ open: false });
  await u.clock.advance(6 * SECOND);
  for (let i = 0; i < 10; i += 1) pause(u);
  assert.equal(u.mqtt.clients.length, 2, 'one new connection every 5 s at most');
});

test('pause on a dead connection: reset, and published on the new one', async () => {
  const t = await setup({ live: true });
  const [first] = t.mqtt.clients;
  first.dead = true;
  pause(t);
  await t.clock.advance(5100);
  assert.equal(first.resets, 1, 'nothing of it is delivered later');
  assert.equal(t.mqtt.clients.length, 2);
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED, PAUSED]);
});

test('pause already sent, the connection back after a minute: not sent again', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(SECOND);
  t.mqtt.last.close();
  await t.clock.advance(MINUTE);
  await openBroker(t, { live: true });
  await t.clock.advance(MINUTE);
  assert.equal(published(t).length, 1);
  assert.match(statusText(t.gladys), /never confirmed/);
});

test('pause of a wallbox no longer configured, or without a broker: refused clearly', async () => {
  const t = await setup({ config: { ...CONFIG, base_topics: 'other' }, snapshot: {} });
  const run = pause(t);
  await settle();
  assert.match(run.error, /no longer in the configuration/);
  const u = await setup({ config: {}, open: false });
  const none = pause(u);
  await settle();
  assert.match(none.error, /Type the address/);
});

test('stop() during a pause: no timer is left, a pause never sent stays in /data', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(SECOND);
  await t.app.stop();
  assert.equal(t.clock.pending, 0);
  const u = await setup({ open: false });
  pause(u);
  await u.app.stop();
  assert.equal(u.clock.pending, 0);
  assert.deepEqual(Object.keys(u.store.data.stops), [ID]);
});

test('five cables paused at once: each one', async () => {
  const bases = ['a', 'b', 'c', 'd', 'e'];
  const t = await setup({ config: { ...CONFIG, base_topics: bases.join() }, snapshot: {} });
  const runs = bases.map((base) => pause(t, { base }));
  assert.deepEqual(
    published(t),
    bases.map((base) => `${base}/1/command/set_mode 3`),
  );
  await t.clock.advance(3300);
  assert.ok(runs.every((run) => run.done && !run.error));
});

// --- The mode and the current ------------------------------------------------------

test('mode and current: nothing leaves without the option', async () => {
  const t = await setup({ live: true });
  for (const [role, value] of [
    ['set-mode', 'normal'],
    ['set-mode', 'solar'],
    ['set-current', 10],
  ]) {
    const run = command(t, role, value);
    await settle();
    assert.match(run.error, /turn on "Allow the mode/);
  }
  assert.deepEqual(published(t), []);
  // The last check, whoever calls.
  for (const [name, value] of [
    ['set_mode', 2],
    ['set_current_user', 10],
  ]) {
    assert.equal(t.app.send(ID, name, value), false);
  }
  assert.deepEqual(published(t), []);
});

test('the last check bounds everything: current, modes, commands', async () => {
  const t = await setup({ config: { ...ALLOWED, max_current: 20 }, live: true });
  for (const [name, value] of [
    ['set_current_user', 5],
    ['set_current_user', 21],
    ['set_current_user', 10.5],
    ['set_current_user', NaN],
    ['set_mode', 7],
    ['set_mode', 0],
    ['set_current_limit', 32],
  ]) {
    assert.equal(t.app.send(ID, name, value), false, `${name} ${value}`);
  }
  assert.deepEqual(published(t), []);
  t.app.config.maxCurrent = 400;
  assert.equal(t.app.send(ID, 'set_current_user', 33), false, 'never over 32 A');
});

test('mode: published once, with an expiry, confirmed by what the wallbox shows', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const run = command(t, 'set-mode', 'solar');
  assert.deepEqual(published(t), [SOLAR]);
  assert.deepEqual(t.mqtt.last.published[0].options, {
    qos: 0,
    retain: false,
    properties: { messageExpiryInterval: 5 },
  });
  await settle();
  assert.equal(run.done, false);
  await says(t, { '1/mode': '1' });
  assert.ok(run.done && !run.error);
  await t.clock.advance(2 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('set-mode')).at(-1), 'solar');
});

test('current: rounded down, refused out of range, whole numbers only', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const run = command(t, 'set-current', 12.9);
  assert.deepEqual(published(t), ['prism/1/command/set_current_user 12']);
  await says(t, { '1/user_amp': '12' });
  assert.ok(run.done && !run.error);
  for (const value of [5, 17, 0, -1, 1e9]) {
    const bad = command(t, 'set-current', value);
    await settle();
    assert.match(bad.error, /from 6 to 16 A/, String(value));
  }
  for (const [role, value] of [
    ['set-current', NaN],
    ['set-current', '12'],
    ['set-mode', 'autolimit-pause'],
    ['set-mode', 'constructor'],
    ['set-mode', 2],
  ]) {
    const bad = command(t, role, value);
    await settle();
    assert.match(bad.error, /not a mode nor a current/, String(value));
  }
  const sensor = command(t, 'power', 1);
  await settle();
  assert.match(sensor.error, /takes no command/);
  assert.equal(published(t).length, 1);
});

test('mode not confirmed: said so, never published again, not even after a reconnection', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const run = command(t, 'set-mode', 'solar');
  await t.clock.advance(3300);
  assert.ok(run.done && !run.error);
  assert.match(statusText(t.gladys), /Mode: sent, without confirmation/);
  t.mqtt.last.close();
  await openBroker(t, { live: true });
  await t.clock.advance(10 * MINUTE);
  assert.deepEqual(published(t), [SOLAR]);
});

test('mode already in place: the silence of the wallbox is not a failure', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const run = command(t, 'set-mode', 'normal');
  await t.clock.advance(3300);
  assert.ok(run.done && !run.error);
  assert.doesNotMatch(statusText(t.gladys), /without confirmation/);
});

test('mode refused by the wallbox: an error; an old answer kept by the broker is not one', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const run = command(t, 'set-mode', 'solar');
  await says(t, { 'commandresult/set_mode/error': 'x' }, { retain: true });
  await says(t, { 'commandresult/set_current_user/error': 'x' });
  assert.equal(run.done, false);
  await says(t, { 'commandresult/set_mode/error': 'x' });
  assert.match(run.error, /answered with an error/);
});

test('mode: a success of the wallbox is not enough, the mode shown is', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const run = command(t, 'set-mode', 'solar');
  await says(t, { 'commandresult/set_mode/success': '' });
  assert.equal(run.done, false);
  await says(t, { '1/mode': '1' });
  assert.ok(run.done && !run.error);
});

test('mode: refused while the wallbox is not known to be there, or another command runs', async () => {
  const t = await setup({ config: ALLOWED });
  const early = command(t, 'set-mode', 'normal');
  await settle();
  assert.match(early.error, /not known to be reachable/);
  await says(t, { '1/volt': '230.0' });
  command(t, 'set-mode', 'solar');
  const second = command(t, 'set-current', 10);
  await settle();
  assert.match(second.error, /another command/);
  pause(t);
  const third = command(t, 'set-mode', 'normal');
  await settle();
  assert.match(third.error, /a pause is still in progress/);
  assert.deepEqual(published(t), [SOLAR, PAUSED]);
});

test('mode on a dead connection: reset, so that it never leaves minutes later', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const [first] = t.mqtt.clients;
  first.dead = true;
  const run = command(t, 'set-mode', 'solar');
  await t.clock.advance(3300);
  assert.ok(run.done);
  assert.equal(first.resets, 1);
  await openBroker(t, { live: true });
  await t.clock.advance(MINUTE);
  assert.deepEqual(published(t), [SOLAR]);
});

test('the option turned off: the features stay, the commands are refused at once', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  await t.gladys.fake.configUpdated(CONFIG);
  await settle();
  const run = command(t, 'set-mode', 'solar');
  await settle();
  assert.match(run.error, /turn on "Allow/);
  assert.deepEqual(published(t), []);
});

test('through the SDK: the pause is acknowledged, a refusal is an error', async () => {
  const t = await setup({ live: true });
  const device = t.gladys.devices[0];
  const feature = (role) => device.features.find((f) => f.external_id === F(role));
  const ack = t.gladys.fake.setValue(device, feature('pause-charging'), 1);
  await settle();
  await says(t, { '1/mode': '3' });
  assert.equal((await ack).success, true);
  const refused = await t.gladys.fake.setValue(device, feature('set-mode'), 'solar');
  assert.equal(refused.success, false);
});
