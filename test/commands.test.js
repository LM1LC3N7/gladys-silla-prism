// What is published to the wallbox (src/commands.js, and the checks of
// src/app.js): the pause is never held back, the rest is off by default,
// bounded, published once and never later. A success needs a word of the wallbox.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TIMINGS } from '../src/constants.js';
import {
  ALLOWED,
  CONFIG,
  F,
  MINUTE,
  PAUSED,
  SECOND,
  SNAPSHOT,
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
const HOUR = 60 * MINUTE;
const NORMAL = 'prism/1/command/set_mode 2';
const SOLAR = 'prism/1/command/set_mode 1';
const TEN_AMPS = 'prism/1/command/set_current_user 10';
const SUCCESS = { 'commandresult/set_mode/success': '' };
const ERROR = { 'commandresult/set_mode/error': 'Bad syntax' };
const pause = (t, options) => command(t, 'pause-charging', 1, options);
/** What the device says of the pause. */
const request = (t, port) => statesOf(t.gladys, F('pause-request', 'prism', port)).at(-1);
const both = () => [createdDevice(), createdDevice({ port: 2 })];
/** The wallbox publishes a value every second, for `ms`. */
async function chatter(t, ms, values = () => ({ '1/volt': '230.5' })) {
  for (let i = 0; i < ms; i += SECOND) {
    await t.clock.advance(SECOND);
    await says(t, values());
  }
}
/** The broker goes away. */
async function lose(t) {
  t.mqtt.last.close();
  await settle();
}

// --- The pause: confirmed by the wallbox only ------------------------------------

test('pause: published at once without the option nor the wallbox seen, confirmed by the mode', async () => {
  const t = await setup();
  const run = pause(t);
  assert.deepEqual(published(t), [PAUSED], 'synchronous');
  assert.deepEqual(t.mqtt.last.published[0].options, {
    qos: 0,
    retain: false,
    properties: { messageExpiryInterval: 600 },
  });
  await says(t, { '1/mode': '3' });
  assert.ok(run.done && !run.error);
  await t.clock.advance(5 * MINUTE);
  assert.deepEqual(published(t), [PAUSED], 'once');
  assert.deepEqual(statesOf(t.gladys, F('mode')), ['pause']);
  assert.equal(request(t), 'done');
});

test('pause of the second cable: its own topic, confirmed by its own mode only', async () => {
  const t = await setup({ devices: both(), live: true });
  const run = pause(t, { port: 2 });
  assert.deepEqual(published(t), ['prism/2/command/set_mode 3']);
  await says(t, { '1/mode': '3' });
  assert.equal(run.done, false, 'the mode of the other cable');
  await says(t, { '2/mode': '3' });
  assert.ok(run.done && !run.error);
});

test('pause chosen in the list of modes: the same, without the option', async () => {
  const t = await setup({ live: true });
  const run = command(t, 'set-mode', 'pause');
  assert.deepEqual(published(t), [PAUSED]);
  await says(t, { '1/mode': '3' });
  assert.ok(run.done && !run.error);
});

test('pause not confirmed by a wallbox that speaks: an error, 3 more tries, then given up', async () => {
  const t = await setup({ live: true });
  const run = pause(t);
  await t.clock.advance(SECOND);
  await says(t, { '1/volt': '231.0' });
  await t.clock.advance(2300);
  assert.match(run.error, /not confirmed by the wallbox yet/);
  assert.match(statusText(t.gladys), /Pause: sent, not confirmed by the wallbox yet/);
  assert.equal(request(t), 'sent');
  await t.clock.advance(1500);
  assert.equal(published(t).length, 1);
  await chatter(t, SECOND);
  assert.equal(published(t).length, 2, 'after 5 s');
  await chatter(t, 9 * SECOND);
  assert.equal(published(t).length, 2);
  await chatter(t, SECOND);
  assert.equal(published(t).length, 3, 'after 15 s');
  await chatter(t, 14 * SECOND);
  assert.equal(published(t).length, 3);
  await chatter(t, SECOND);
  assert.equal(published(t).length, 4, 'after 30 s');
  await chatter(t, 14 * SECOND);
  assert.equal(request(t), 'sent');
  await chatter(t, MINUTE);
  assert.match(statusText(t.gladys), /given up, sent but never confirmed by the wallbox/);
  assert.equal(request(t), 'unconfirmed');
  await chatter(t, 10 * MINUTE);
  assert.equal(published(t).length, 4);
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

test('pause while already paused: the answer of the wallbox confirms it, its silence does not', async () => {
  const t = await setup({ live: true });
  await says(t, { '1/mode': '3' });
  const run = pause(t);
  await settle();
  assert.equal(run.done, false);
  await says(t, SUCCESS, { retain: true });
  assert.equal(run.done, false, 'an old answer kept by the broker');
  await says(t, SUCCESS);
  assert.ok(run.done && !run.error);
  const silent = pause(t);
  await t.clock.advance(3300);
  assert.match(silent.error, /not confirmed/);
  await t.clock.advance(3 * SECOND);
  assert.equal(published(t).length, 3, 'and it is published again');
});

test('pause: "success" while another mode is shown is not enough; no mode known, it is', async () => {
  const t = await setup({ live: true });
  const run = pause(t);
  await says(t, SUCCESS);
  assert.equal(run.done, false);
  const u = await setup({ snapshot: {}, live: true });
  const unknown = pause(u);
  await says(u, SUCCESS);
  assert.ok(unknown.done && !unknown.error);
});

test('pause of a silent wallbox already in pause: its answer is a sign of life, and confirms it', async () => {
  const t = await setup({ snapshot: { ...SNAPSHOT, '1/mode': '3' } });
  const run = pause(t);
  await says(t, SUCCESS);
  assert.ok(run.done && !run.error);
  assert.match(statusText(t.gladys), /Connected: 1/);
  // "normal" is then its mode of now: not enough.
  const u = await setup();
  const other = pause(u);
  await says(u, SUCCESS);
  assert.equal(other.done, false);
});

test('pause: an error of the wallbox is an error, tried again, and said at the end', async () => {
  const t = await setup({ live: true });
  const run = pause(t);
  await says(t, ERROR);
  await t.clock.advance(3300);
  assert.match(run.error, /answered with an error: tried again/);
  await chatter(t, 27 * SECOND);
  assert.equal(published(t).length, 4);
  await says(t, ERROR);
  await chatter(t, MINUTE);
  assert.equal(published(t).length, 4);
  assert.match(statusText(t.gladys), /Pause: given up, the wallbox answered with an error/);
  assert.equal(request(t), 'refused');
  assert.ok(!t.logger.lines.join().includes('Bad syntax'));
});

// --- The pause: a wallbox that is away -------------------------------------------

test('pause, the wallbox away: the same mode at its return is not a choice, the pause leaves', async () => {
  const t = await setup({ live: true });
  const run = pause(t);
  await t.clock.advance(7500);
  assert.ok(run.error);
  assert.equal(published(t).length, 2);
  await says(t, { '1/volt': '230.0', '1/state': '3', '1/mode': '2' });
  await t.clock.advance(900);
  assert.equal(published(t).length, 2, 'the rest of its values first');
  await t.clock.advance(200);
  assert.equal(published(t).length, 3, 'not at 15 s');
  await says(t, { '1/mode': '3' });
  await t.clock.advance(2 * SECOND);
  assert.equal(request(t), 'done');
  assert.doesNotMatch(statusText(t.gladys), /Pause/);
});

test('pause, the wallbox away for minutes: two tries kept for its return, 1 s and 6 s after', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(5 * MINUTE);
  assert.equal(published(t).length, 2, 'at the press and 5 s later');
  await says(t, { '1/volt': '230.0' });
  await t.clock.advance(900);
  assert.equal(published(t).length, 2, 'the rest of its values first');
  await t.clock.advance(200);
  assert.equal(published(t).length, 3);
  await says(t, { '1/volt': '231.0' });
  await t.clock.advance(4800);
  assert.equal(published(t).length, 3);
  await t.clock.advance(200);
  assert.equal(published(t).length, 4, 'the quick pace of a wallbox that is there');
  await chatter(t, 5 * MINUTE);
  assert.equal(published(t).length, 4);
});

test('pause, the wallbox back just after a try: the next one 5 s after that try', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(6500);
  assert.equal(published(t).length, 2);
  await says(t, { '1/volt': '230.0', '1/mode': '2' });
  await t.clock.advance(3400);
  assert.equal(published(t).length, 2, 'it may have got the last one');
  await t.clock.advance(200);
  assert.equal(published(t).length, 3, 'not at 15 s');
});

test('pause of a wallbox heard once a minute, that confirms nothing: 4 tries, whatever it does', async () => {
  const t = await setup({ live: true });
  pause(t);
  for (let i = 1; i <= 12; i += 1) {
    await t.clock.advance(50 * SECOND);
    await says(t, { '1/session_time': String(60 * i) });
    await t.clock.advance(10 * SECOND);
    assert.ok(published(t).length <= 4, `${published(t).length} tries after ${i} min`);
  }
  assert.equal(published(t).length, 4);
  assert.equal(request(t), 'unconfirmed');
});

test('pause: 4 tries at most whatever the broker does', async () => {
  const t = await setup({ live: true });
  pause(t);
  for (let i = 0; i < 20; i += 1) {
    // It cuts the connection of a client that publishes (access rules of some brokers).
    await lose(t);
    await t.clock.advance(1100);
    await openBroker(t, { live: true });
    await t.clock.advance(1100);
  }
  assert.equal(published(t).length, 4);
  assert.equal(request(t), 'unconfirmed');
});

test('a charge started again after the pause was seen is never paused again', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(SECOND);
  await says(t, { '1/state': '4' });
  await t.clock.advance(SECOND);
  await says(t, { '1/state': '3' });
  await chatter(t, 9 * MINUTE);
  assert.equal(published(t).length, 1);
  assert.equal(request(t), 'cancelled');
  assert.match(statusText(t.gladys), /the charge was started again/);
  // "Paused" from before the pause, as shown by a wallbox back from elsewhere, is no proof.
  const u = await setup({ snapshot: { ...SNAPSHOT, '1/state': '4', '1/mode': '3' }, live: true });
  pause(u);
  await u.clock.advance(3 * SECOND);
  await says(u, { '1/state': '3' });
  await u.clock.advance(1100);
  assert.equal(published(u).length, 2);
});

test('"paused" read before the pause leaves, or no vehicle when nothing was known: no end', async () => {
  const t = await setup({ live: true });
  await lose(t);
  pause(t);
  await openBroker(t, { snapshot: { '1/mode': '2' } });
  await says(t, { '1/state': '4' });
  await t.clock.advance(1100);
  assert.equal(published(t).length, 1);
  await says(t, { '1/state': '3' });
  await t.clock.advance(5 * SECOND);
  assert.equal(published(t).length, 2);
  const u = await setup({ snapshot: {} });
  pause(u);
  await says(u, { '1/state': '1' });
  await u.clock.advance(5100);
  assert.equal(published(u).length, 2);
});

test('pause: the connection lost after the last try, given up at once, without a quick try', async () => {
  const t = await setup({ live: true });
  pause(t);
  await chatter(t, 31 * SECOND);
  assert.equal(published(t).length, 4);
  await lose(t);
  await settle();
  assert.equal(request(t), 'unconfirmed');
  assert.equal(t.mqtt.clients.length, 1);
});

test('pause, the wallbox never back: over 10 minutes after the press', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(9 * MINUTE + 50 * SECOND);
  assert.equal(published(t).length, 2);
  assert.equal(request(t), 'sent');
  await t.clock.advance(11 * SECOND);
  assert.equal(request(t), 'unconfirmed');
  await says(t, { '1/volt': '230.0' });
  await t.clock.advance(HOUR);
  assert.equal(published(t).length, 2);
});

test('pause, the vehicle gone when the wallbox comes back: not sent for the next one', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(20 * SECOND);
  const count = published(t).length;
  await says(t, { '1/volt': '230.0', '1/state': '1' });
  await t.clock.advance(MINUTE);
  assert.equal(published(t).length, count);
  await t.clock.advance(SECOND);
  assert.equal(request(t), 'cancelled');
});

test('pause while "pause" is shown but the wallbox charges: no success, sent at its return', async () => {
  const t = await setup({ live: true });
  await says(t, { '1/mode': '3' });
  const run = pause(t);
  await t.clock.advance(7500);
  assert.ok(run.error);
  const count = published(t).length;
  await says(t, { '1/volt': '230.0', '1/mode': '2' });
  await t.clock.advance(1100);
  assert.equal(published(t).length, count + 1);
});

// --- The pause: what ends it -----------------------------------------------------

test('pause never fights a mode chosen since, nor pauses the next vehicle', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(3 * SECOND);
  await says(t, { '1/mode': '1' });
  await t.clock.advance(MINUTE);
  assert.equal(published(t).length, 1);
  assert.match(statusText(t.gladys), /another mode was chosen since/);
  const u = await setup({ live: true });
  const run = pause(u);
  await says(u, { '1/state': '1' });
  assert.match(run.error, /the vehicle was unplugged/, 'not confirmed: not a success');
  await u.clock.advance(MINUTE);
  assert.equal(published(u).length, 1);
});

test('pause asked without a vehicle: "no vehicle" published again does not end it', async () => {
  const t = await setup({ snapshot: { ...SNAPSHOT, '1/state': '1' }, live: true });
  pause(t);
  await says(t, { '1/state': '1' });
  await t.clock.advance(6 * SECOND);
  assert.equal(published(t).length, 2);
  await says(t, { '1/state': '2' });
  await says(t, { '1/state': '1' });
  await t.clock.advance(MINUTE);
  assert.equal(published(t).length, 2, 'one came, and left');
});

test('pause pressed before anything was read: what the broker kept does not end it', async () => {
  const t = await setup({ snapshot: {} });
  pause(t);
  await says(t, { '1/state': '1', '1/mode': '1' }, { retain: true });
  await t.clock.advance(6 * SECOND);
  assert.equal(published(t).length, 2);
});

test('pause: a mode on its way before it, or the load balancing, does not end it', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(500);
  await says(t, { '1/mode': '1' });
  await t.clock.advance(5 * SECOND);
  assert.equal(published(t).length, 2, 'published again');
  // 2 s from the last try, not from the first.
  await t.clock.advance(SECOND);
  await says(t, { '1/mode': '2' });
  await t.clock.advance(10 * SECOND);
  assert.equal(published(t).length, 3);
  const u = await setup({ live: true });
  pause(u);
  await u.clock.advance(SECOND);
  await says(u, { '1/volt': '231.0' });
  await u.clock.advance(2 * SECOND);
  await says(u, { '1/mode': '7' });
  await u.clock.advance(3 * SECOND);
  assert.equal(published(u).length, 2);
});

test('pause right after "normal": ends its wait, and its late effect is paused again', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  await says(t, { '1/mode': '3' });
  const normal = command(t, 'set-mode', 'normal');
  await settle();
  const run = pause(t);
  assert.deepEqual(published(t), [NORMAL, PAUSED]);
  await settle();
  assert.match(normal.error, /replaced by a later pause/);
  // "pause" is still shown, but "normal" was not seen yet: not confirmed.
  await says(t, SUCCESS);
  assert.equal(run.done, false);
  await t.clock.advance(2500);
  await says(t, { '1/mode': '2' });
  await t.clock.advance(3 * SECOND);
  assert.deepEqual(published(t), [NORMAL, PAUSED, PAUSED]);
  await says(t, { '1/mode': '3' });
  await t.clock.advance(MINUTE);
  assert.equal(published(t).length, 3);
});

test('pause right after "normal", in solar before: "normal" seen 2.5 s later is no later choice', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  await says(t, { '1/mode': '1' });
  command(t, 'set-mode', 'normal');
  await settle();
  pause(t);
  await t.clock.advance(2500);
  await says(t, { '1/mode': '2' });
  await t.clock.advance(3 * SECOND);
  assert.deepEqual(published(t), [NORMAL, PAUSED, PAUSED]);
});

test('pause while "normal" waits for the broker: "normal" never leaves', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const normal = command(t, 'set-mode', 'normal');
  pause(t);
  await t.clock.advance(4 * SECOND);
  assert.deepEqual(published(t), [PAUSED]);
  assert.match(normal.error, /replaced by a later pause/);
});

test('a mode chosen in Gladys after the pause ends it, sent or not', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const run = pause(t);
  const normal = command(t, 'set-mode', 'normal');
  await settle();
  assert.match(run.error, /another mode was chosen since/);
  assert.deepEqual(published(t), [PAUSED, NORMAL]);
  await says(t, { '1/mode': '3' });
  assert.equal(normal.done, false);
  await says(t, { '1/mode': '2' });
  assert.ok(normal.done && !normal.error);
  await t.clock.advance(5 * SECOND);
  assert.doesNotMatch(statusText(t.gladys), /Pause/);
  await t.clock.advance(MINUTE);
  assert.equal(published(t).length, 2);
  // Without a broker: the mode is refused, the pause is over all the same.
  await lose(t);
  pause(t);
  const refused = command(t, 'set-mode', 'solar');
  await settle();
  assert.match(refused.error, /Mode: nothing sent/);
  await openBroker(t, { live: true });
  await t.clock.advance(MINUTE);
  assert.equal(published(t).length, 2);
});

test('a mode that is not allowed, and a current, do not end the pause', async () => {
  const t = await setup({ live: true });
  pause(t);
  command(t, 'set-mode', 'normal');
  await t.clock.advance(6 * SECOND);
  assert.deepEqual(published(t), [PAUSED, PAUSED]);
  const u = await setup({ config: ALLOWED, live: true });
  pause(u);
  command(u, 'set-current', 10);
  command(u, 'set-mode', 'nope');
  await u.clock.advance(6 * SECOND);
  assert.deepEqual(published(u), [PAUSED, TEN_AMPS, PAUSED]);
});

test('pause pressed twice: the first press gets the answer of the second', async () => {
  const t = await setup({ live: true });
  const first = pause(t);
  await t.clock.advance(SECOND);
  const second = pause(t);
  await says(t, { '1/mode': '3' });
  assert.ok(first.done && !first.error && second.done && !second.error);
  await t.clock.advance(HOUR);
  assert.equal(published(t).length, 2);
});

// --- The pause: a broker that is away --------------------------------------------

test('pause without a broker: said in the status and on the device, a connection at once, then sent', async () => {
  const t = await setup({ live: true });
  await t.clock.advance(10 * SECOND);
  await lose(t);
  const run = pause(t);
  assert.equal(t.mqtt.clients.length, 2, 'not after the usual 10 s');
  await t.clock.advance(3300);
  assert.match(run.error, /not sent yet/);
  assert.match(statusText(t.gladys), /MQTT broker.*Pause: not sent yet/);
  await t.clock.advance(SECOND);
  assert.equal(request(t), 'waiting');
  t.mqtt.last.emit('error', new Error('ECONNREFUSED'));
  await settle();
  assert.match(statusText(t.gladys), /unreachable.*next try in 1 s.*Pause: not sent yet/);
  await t.clock.advance(5 * MINUTE);
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED]);
  const { messageExpiryInterval } = t.mqtt.last.published[0].options.properties;
  assert.ok(messageExpiryInterval > 280 && messageExpiryInterval < 300, 'what is left of it');
  await says(t, { '1/mode': '3' });
  await t.clock.advance(SECOND);
  assert.equal(request(t), 'done');
});

test('pause without a broker: a try every second, however long it was away', async () => {
  const t = await setup({ live: true });
  await lose(t);
  await t.clock.advance(10 * MINUTE);
  pause(t);
  const first = t.mqtt.clients.length;
  for (let i = 0; i < 20; i += 1) {
    t.mqtt.last.close();
    await t.clock.advance(1010);
  }
  assert.ok(t.mqtt.clients.length >= first + 18, `${t.mqtt.clients.length - first} tries`);
  assert.ok(t.mqtt.clients.slice(0, -1).every((client) => client.ended));
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED]);
  const count = t.mqtt.clients.length;
  await t.clock.advance(MINUTE);
  assert.equal(t.mqtt.clients.length, count, 'the usual pace again');
});

test('pause: an attempt without any answer is replaced after 4 s, not before', async () => {
  const t = await setup({ live: true });
  await lose(t);
  pause(t);
  // The machine of the broker never answers: no longer wait for the next ones.
  for (let i = 1; i <= 4; i += 1) {
    t.mqtt.last.options.onKnock(true);
    await t.clock.advance(3900);
    assert.equal(t.mqtt.clients.length, i + 1);
    await t.clock.advance(1000 / 10 + 5);
    assert.equal(t.mqtt.clients.length, i + 2);
  }
});

test('pause: a slow attempt does not make the next ones longer if nothing answers any more', async () => {
  const t = await setup({ live: true });
  await lose(t);
  pause(t);
  await t.clock.advance(4100);
  assert.equal(t.mqtt.clients.length, 3);
  t.mqtt.last.options.onKnock(true);
  await t.clock.advance(4100);
  assert.equal(t.mqtt.clients.length, 4, '4 s, not 8');
});

for (const [seconds, within] of [
  [5, 11],
  [8, 22],
]) {
  test(`pause, a broker that accepts a connection in ${seconds} s only: sent all the same`, async () => {
    const t = await setup({ live: true });
    await lose(t);
    pause(t);
    for (let i = 0; i < 60 && published(t).length === 0; i += 1) {
      const client = t.mqtt.last;
      if (client.since === undefined) {
        client.since = i;
        client.options.onKnock(true);
        client.options.onKnock(false);
      }
      if (i - client.since === seconds) {
        await openBroker(t);
      }
      await t.clock.advance(SECOND);
    }
    assert.deepEqual(published(t), [PAUSED]);
    assert.ok(t.clock.elapsed < within * SECOND, `after ${Math.round(t.clock.elapsed)} ms`);
    // 4 s again after a connection.
    await lose(t);
    const count = t.mqtt.clients.length;
    await t.clock.advance(4100);
    assert.equal(t.mqtt.clients.length, count + 1);
  });
}

test('pause never sent: given up after 10 minutes, said without a broker, not sent later', async () => {
  const t = await setup({ open: false });
  // Given up in the middle of an attempt, not at the end of one.
  await t.clock.advance(2500);
  pause(t);
  await t.clock.advance(10 * MINUTE - 500);
  const count = t.mqtt.clients.length;
  await t.clock.advance(2500);
  assert.match(statusText(t.gladys), /stayed out of reach for 10 minutes/);
  assert.equal(request(t), 'expired');
  await t.clock.advance(20 * SECOND);
  assert.equal(t.mqtt.clients.length, count, 'no quick try any more');
  await openBroker(t, { live: true });
  await t.clock.advance(MINUTE);
  assert.deepEqual(published(t), []);
  assert.match(statusText(t.gladys), /stayed out of reach for 10 minutes/);
});

test('pause request while Gladys takes no state for 3 minutes, without a broker: said at its return', async () => {
  const t = await setup({ open: false });
  const publish = t.gladys.publishChangedStates.bind(t.gladys);
  t.gladys.publishChangedStates = async () => {
    throw new Error('Gladys is restarting');
  };
  pause(t);
  await t.clock.advance(3 * MINUTE);
  const before = request(t);
  t.gladys.publishChangedStates = publish;
  await t.clock.advance(MINUTE);
  assert.equal(before, undefined);
  assert.equal(request(t), 'waiting');
});

// --- The pause request on the device -----------------------------------------------

test('pause request: "waiting" at the press, the result before Gladys is answered', async () => {
  const t = await setup({ live: true });
  const seen = () => statesOf(t.gladys, F('pause-request'));
  const first = pause(t);
  await settle();
  assert.deepEqual(seen(), ['waiting', 'sent'], 'without the clock moving');
  await says(t, { '1/mode': '3' });
  assert.ok(first.done);
  assert.deepEqual(seen(), ['waiting', 'sent', 'done']);
  // The next day: never the "done" of the day before.
  await t.clock.advance(HOUR);
  await says(t, { '1/mode': '2' });
  const second = pause(t);
  let read;
  second.promise.then(() => {
    read = request(t);
  });
  await t.clock.advance(3300);
  assert.match(second.error, /not confirmed/);
  assert.equal(read, 'sent');
  // Two successes in a row: a scene sees the second one.
  const third = pause(t);
  await says(t, { '1/mode': '3' });
  assert.ok(third.done && !third.error);
  assert.deepEqual(seen().slice(-3), ['sent', 'waiting', 'done']);
});

test('pause request: a container stopped 0.5 s after the press leaves "waiting" or "sent"', async () => {
  for (const [dead, expected] of [
    [true, 'waiting'],
    [false, 'sent'],
  ]) {
    const t = await setup({ live: true });
    pause(t);
    await says(t, { '1/mode': '3' });
    t.mqtt.last.dead = dead;
    pause(t);
    await t.clock.advance(500);
    await t.app.stop();
    await settle();
    assert.equal(request(t), expected);
    assert.equal(t.clock.pending, 0);
  }
});

test('pause request: a refused press does not leave the "done" of an earlier one', async () => {
  const t = await setup({ live: true });
  pause(t);
  await says(t, { '1/mode': '3' });
  assert.equal(request(t), 'done');
  await t.gladys.fake.configUpdated({ ...CONFIG, base_topics: 'other' });
  await settle();
  const run = pause(t);
  await settle();
  assert.match(run.error, /Pause: nothing sent.*no longer in the configuration/);
  assert.equal(request(t), 'expired');
});

test('pause request: the answer waits for Gladys to have the result; not once stopped', async () => {
  const t = await setup({ live: true });
  const publish = t.gladys.publishChangedStates.bind(t.gladys);
  t.gladys.publishChangedStates = async (...args) => {
    await new Promise((resolve) => t.clock.timers.setTimeout(resolve, 200));
    return publish(...args);
  };
  const run = pause(t);
  await t.clock.advance(SECOND);
  await says(t, { '1/mode': '3' });
  assert.equal(run.done, false);
  let read;
  run.promise.then(() => {
    read = request(t);
  });
  await t.clock.advance(300);
  assert.equal(read, 'done');
  t.gladys.publishChangedStates = () => new Promise(() => {});
  pause(t);
  await t.app.stop();
  await settle();
  assert.equal(t.clock.pending, 0);
});

test('pause: a slow Gladys holds neither the pause nor the answer', async () => {
  const t = await setup({ live: true });
  t.gladys.publishChangedStates = () => new Promise(() => {});
  const run = pause(t);
  assert.deepEqual(published(t), [PAUSED], 'synchronous');
  await t.clock.advance(4300);
  assert.match(run.error, /not confirmed/, 'answered before the 5 s of Gladys');
  assert.equal(published(t).length, 1);
  await t.clock.advance(SECOND);
  assert.equal(published(t).length, 2);
});

test('pause request: one that Gladys did not take never replaces a later one', async () => {
  const t = await setup({ live: true });
  const publish = t.gladys.publishChangedStates.bind(t.gladys);
  let failing = true;
  t.gladys.publishChangedStates = async (...args) => {
    if (failing) throw new Error('busy');
    return publish(...args);
  };
  pause(t);
  await settle();
  failing = false;
  await says(t, { '1/mode': '3' });
  await t.clock.advance(MINUTE);
  assert.deepEqual(statesOf(t.gladys, F('pause-request')), ['done']);
});

test('pause pressed before the end of the start: waiting, not over', async () => {
  const device = createdDevice();
  device.features.find((f) => f.external_id === F('pause-request')).last_value_string = 'waiting';
  let calls = 0;
  const t = await setup({
    devices: [device],
    // The first call is the one of the SDK.
    getConfig: async (original) => {
      calls += 1;
      if (calls === 2) throw new Error('timeout');
      return original();
    },
  });
  const run = pause(t);
  await t.clock.advance(6 * SECOND);
  assert.match(run.error, /not sent yet/);
  assert.equal(request(t), 'waiting');
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED]);
});

test('a configuration that is not valid, saved during a pause: the pause waits for the next one', async () => {
  const t = await setup({ live: true });
  pause(t);
  await settle();
  await t.gladys.fake.configUpdated({ ...CONFIG, base_topics: 'prism/#' });
  await settle();
  assert.match(statusText(t.gladys), /base topic is not valid/);
  assert.equal(request(t), 'sent', 'not given up');
  await t.gladys.fake.configUpdated(CONFIG);
  await settle();
  await openBroker(t);
  await t.clock.advance(1100);
  assert.equal(published(t).length, 2);
});

test('pause at the return of the broker: what it kept is read first', async () => {
  const back = async (snapshot) => {
    const t = await setup({ live: true });
    await lose(t);
    pause(t);
    await t.clock.advance(9 * MINUTE);
    await openBroker(t, { snapshot });
    await t.clock.advance(2 * SECOND);
    return published(t);
  };
  assert.deepEqual(await back(SNAPSHOT), [PAUSED], 'the same mode');
  assert.deepEqual(await back({ ...SNAPSHOT, '1/state': '1' }), [], 'the vehicle left');
  assert.deepEqual(await back({ ...SNAPSHOT, '1/mode': '1' }), [], 'solar chosen since');
  assert.deepEqual(await back({ ...SNAPSHOT, '1/mode': '3' }), [PAUSED], 'of an unknown age');
});

test('pause at the return of the broker: nothing kept, it leaves after 1 s', async () => {
  const t = await setup({ live: true });
  await lose(t);
  pause(t);
  await t.clock.advance(MINUTE);
  await openBroker(t, { snapshot: { '1/mode': '2' } });
  assert.deepEqual(published(t), [], 'the state may still come');
  await t.clock.advance(1100);
  assert.deepEqual(published(t), [PAUSED]);
});

test('pause asked without anything known, the vehicle absent at the connection: sent', async () => {
  const t = await setup({ open: false });
  pause(t);
  await t.clock.advance(MINUTE);
  await openBroker(t, { snapshot: { ...SNAPSHOT, '1/state': '1' } });
  await t.clock.advance(MINUTE);
  assert.deepEqual(published(t), [PAUSED, PAUSED], 'as for a press once connected');
});

test('pause at the return of a broker that lost its memory: its old values end nothing', async () => {
  const now = { '1/state': '3', '1/mode': '2', '1/wh_total': '719900' };
  const back = async (kept, { total = '719800', first = {}, live = now } = {}) => {
    const t = await setup({ snapshot: { ...SNAPSHOT, ...kept, ...first }, live: true });
    await says(t, live);
    await lose(t);
    pause(t);
    await t.clock.advance(3 * SECOND);
    const snapshot = { ...SNAPSHOT, ...kept, '1/wh_total': total };
    if (total === null) delete snapshot['1/wh_total'];
    await openBroker(t, { snapshot });
    await t.clock.advance(1100);
    return { t, sent: published(t).length };
  };
  const state = { '1/state': '1' };
  const mode = { '1/mode': '1' };
  assert.equal((await back(state)).sent, 1, 'an old state');
  assert.equal((await back(mode)).sent, 1, 'an old mode');
  assert.equal((await back(state, { total: null })).sent, 1, 'without the counter');
  // The same counter: this state was seen with it, it may be the one of before.
  const still = { '1/state': '3', '1/mode': '2' };
  assert.equal((await back(state, { live: still })).sent, 1);
  assert.equal((await back(mode, { live: still })).sent, 1);
  // Nothing lost: a real departure, a real choice.
  const other = { first: { '1/state': '2', '1/mode': '2' } };
  for (const total of ['719900', '720500']) {
    assert.equal((await back(state, { ...other, total })).sent, 0, `state, ${total}`);
    assert.equal((await back(mode, { ...other, total })).sent, 0, `mode, ${total}`);
  }
  // Published live, it always counts.
  const { t } = await back(mode);
  await t.clock.advance(2 * SECOND);
  await says(t, { '1/mode': '1' });
  assert.equal(request(t), 'cancelled');
});

test('pause after such a return: a value published again is not taken for a change', async () => {
  const t = await setup({ snapshot: { ...SNAPSHOT, '1/mode': '1' }, live: true });
  await says(t, { '1/mode': '2', '1/wh_total': '719900' });
  await lose(t);
  await openBroker(t, { snapshot: { ...SNAPSHOT, '1/mode': '1' } });
  pause(t);
  await t.clock.advance(7500);
  await says(t, { '1/mode': '2' });
  await t.clock.advance(1100);
  assert.equal(published(t).length, 3);
  assert.equal(request(t), 'sent');
});

test('"pause" kept by the broker after a cut: taken, so "normal" is then a later choice', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(SECOND);
  await lose(t);
  await t.clock.advance(SECOND);
  await openBroker(t, { snapshot: { ...SNAPSHOT, '1/mode': '3' } });
  assert.equal(published(t).length, 2);
  assert.equal(request(t), 'sent', 'no confirmation by itself');
  await t.clock.advance(3 * SECOND);
  await says(t, { '1/mode': '2' });
  await chatter(t, MINUTE);
  assert.equal(published(t).length, 2);
  assert.equal(request(t), 'cancelled');
});

test('pause in memory only: not in /data, and a restart says on the device that it is over', async () => {
  const t = await setup({ open: false });
  pause(t);
  await t.clock.advance(4 * SECOND);
  await t.app.stop();
  assert.equal(t.clock.pending, 0);
  assert.ok(!('stops' in t.store.data));
  for (const [before, after] of [
    ['waiting', 'expired'],
    ['sent', 'unconfirmed'],
    ['done', undefined],
  ]) {
    const device = createdDevice();
    device.features.find((f) => f.external_id === F('pause-request')).last_value_string = before;
    const u = await setup({ devices: [device], store: saltedStore({ stops: { [ID]: 1 } }) });
    await u.clock.advance(MINUTE);
    assert.equal(request(u), after);
    assert.deepEqual(published(u), []);
  }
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
  assert.match(statusText(t.gladys), /could not be read.*Pause: not sent yet/);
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

test('pause during the 15 min pause of the connection: tried at once, and not spaced again', async () => {
  const t = await setup({ open: false });
  const unanswered = () => {
    t.mqtt.last.options.onOpen();
    t.mqtt.last.close();
  };
  unanswered();
  unanswered();
  await settle();
  assert.match(statusText(t.gladys), /twice without answering/);
  pause(t);
  assert.equal(t.mqtt.clients.length, 2);
  for (let i = 0; i < 5; i += 1) {
    unanswered();
    await t.clock.advance(1010);
  }
  assert.equal(t.mqtt.clients.length, 7);
  assert.equal(t.store.data.pause.failures, 1);
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED]);
});

test('pause never sends again credentials the broker refused, nor storms it', async () => {
  const t = await setup({ open: false });
  t.mqtt.last.refuse(5);
  await settle();
  const run = pause(t);
  await t.clock.advance(MINUTE);
  assert.match(run.error, /not sent yet/);
  assert.equal(t.mqtt.clients.length, 1);
  assert.match(statusText(t.gladys), /refused.*Pause: not sent yet/);
  // Refused while a pause waits: the quick tries stop too.
  const u = await setup({ open: false });
  await u.clock.advance(6 * SECOND);
  for (let i = 0; i < 10; i += 1) {
    pause(u);
    u.mqtt.last.close();
  }
  assert.equal(u.mqtt.clients.length, 2, 'one new connection a second at most');
  u.mqtt.last.refuse(5);
  await u.clock.advance(MINUTE);
  assert.equal(u.mqtt.clients.length, 2);
});

test('pause on a dead connection: cut after 1 s, published on a new one within the answer', async () => {
  const t = await setup({ live: true });
  const [first] = t.mqtt.clients;
  first.dead = true;
  const run = pause(t);
  // The broker may still send: this is no answer.
  await says(t, { '1/volt': '233.0' });
  await t.clock.advance(1100);
  assert.equal(first.resets, 1, 'nothing of it is delivered later');
  assert.equal(t.mqtt.clients.length, 2);
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED, PAUSED]);
  await says(t, { '1/mode': '3' });
  assert.ok(run.done && !run.error);
});

test('pause on a dead connection: not sent for Gladys; a slow broker gets more time', async () => {
  const t = await setup({ live: true });
  t.mqtt.last.dead = true;
  const run = pause(t);
  await t.clock.advance(1100);
  // Connected, but no answer to the ping: nothing is published, no try is used up.
  for (const [i, patience] of [4, 8, 10, 10].entries()) {
    t.mqtt.last.dead = true;
    await openBroker(t);
    await t.clock.advance(patience * SECOND - 200);
    assert.equal(t.mqtt.clients.length, i + 2);
    await t.clock.advance(300);
    assert.equal(t.mqtt.clients.length, i + 3, `after ${patience} s`);
  }
  assert.match(run.error, /not sent yet/);
  assert.equal(published(t).length, 1);
  await openBroker(t);
  assert.equal(published(t).length, 2);
});

test('pause whose connection breaks: a new one at once, sent again even minutes later', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.clock.advance(SECOND);
  await lose(t);
  assert.equal(t.mqtt.clients.length, 2);
  await t.clock.advance(3 * MINUTE);
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED, PAUSED]);
  await says(t, { '1/volt': '230.0' });
  await t.clock.advance(5100);
  assert.equal(published(t).length, 3, 'a whole series again');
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

test('pause in progress and the configuration changes: kept, or given up with its wallbox', async () => {
  const t = await setup({ open: false });
  pause(t);
  await t.gladys.fake.configUpdated({ ...CONFIG, password: 'another' });
  await settle();
  await openBroker(t);
  assert.deepEqual(published(t), [PAUSED]);
  await t.gladys.fake.configUpdated({ ...CONFIG, base_topics: 'other' });
  await settle();
  await t.clock.advance(2 * SECOND);
  assert.match(statusText(t.gladys), /given up, the base topic of this wallbox is no longer/);
  assert.equal(request(t), 'cancelled');
  assert.equal(t.mqtt.last.config.bases[0], 'other');
});

test('stop() during a pause: no timer is left, the connection is not reset', async () => {
  const t = await setup({ live: true });
  pause(t);
  await t.app.stop();
  assert.equal(t.clock.pending, 0);
  assert.equal(t.mqtt.last.stream.abortive, false, 'the pause written is delivered');
  assert.equal(t.mqtt.clients.length, 1);
});

test('five cables paused at once: each one, and a dead connection is cut once', async () => {
  const bases = ['a', 'b', 'c', 'd', 'e'];
  const t = await setup({ config: { ...CONFIG, base_topics: bases.join() }, snapshot: {} });
  t.mqtt.last.dead = true;
  const runs = bases.map((base) => pause(t, { base }));
  assert.deepEqual(
    published(t),
    bases.map((base) => `${base}/1/command/set_mode 3`),
  );
  await t.clock.advance(1100);
  assert.equal(t.mqtt.clients.length, 2);
  await openBroker(t, { snapshot: {} });
  await t.clock.advance(1100);
  assert.equal(published(t).length, 10);
  for (const base of bases) await says(t, { '1/mode': '3' }, { base });
  assert.ok(runs.every((run) => run.done && !run.error));
});

test('the status names the wallbox and the cable when there are several', async () => {
  const config = { ...CONFIG, base_topics: 'prism, garage' };
  const t = await setup({ config, live: true });
  pause(t, { base: 'garage', port: 2 });
  await t.clock.advance(3300);
  assert.match(statusText(t.gladys), /\(wallbox 2, cable 2\) Pause: sent/);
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
  await settle();
  assert.deepEqual(published(t), [SOLAR]);
  assert.deepEqual(t.mqtt.last.published[0].options, {
    qos: 0,
    retain: false,
    properties: { messageExpiryInterval: 5 },
  });
  assert.equal(run.done, false);
  await says(t, { '1/mode': '1' });
  assert.ok(run.done && !run.error);
  await t.clock.advance(2 * SECOND);
  assert.deepEqual(statesOf(t.gladys, F('set-mode')).at(-1), 'solar');
});

test('current: rounded down, refused out of range, whole numbers only', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const run = command(t, 'set-current', 12.9);
  await settle();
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

test('mode not confirmed: an error, never published again, not even after a reconnection', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const run = command(t, 'set-mode', 'solar');
  await t.clock.advance(3300);
  assert.match(run.error, /Mode: sent, without confirmation/);
  assert.match(statusText(t.gladys), /Mode: sent, without confirmation/);
  assert.equal(t.mqtt.clients.length, 1, 'the broker has it: nothing to throw away');
  await lose(t);
  await openBroker(t, { live: true });
  await t.clock.advance(10 * MINUTE);
  assert.deepEqual(published(t), [SOLAR]);
});

test('mode already shown: the answer of the wallbox confirms it, its silence does not', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const silent = command(t, 'set-mode', 'normal');
  await t.clock.advance(3300);
  assert.match(silent.error, /without confirmation/);
  const run = command(t, 'set-mode', 'normal');
  await settle();
  await says(t, SUCCESS);
  assert.ok(run.done && !run.error);
  assert.doesNotMatch(statusText(t.gladys), /without confirmation/);
});

test('mode refused by the wallbox: an error; an old answer kept by the broker is not one', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const run = command(t, 'set-mode', 'solar');
  await settle();
  await says(t, ERROR, { retain: true });
  await says(t, { 'commandresult/set_current_user/error': 'x' });
  assert.equal(run.done, false);
  await says(t, ERROR);
  assert.match(run.error, /answered with an error/);
});

test('mode: a success of the wallbox is not enough, the mode shown is', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const run = command(t, 'set-mode', 'solar');
  // Before it left: not for it.
  await says(t, { '1/mode': '1' });
  assert.equal(run.done, false);
  await says(t, { '1/mode': '2' });
  await says(t, SUCCESS);
  assert.equal(run.done, false);
  await says(t, { '1/mode': '1' });
  assert.ok(run.done && !run.error);
});

test('mode: refused while the wallbox is not known to be there, or another mode is in progress', async () => {
  const t = await setup({ config: ALLOWED });
  const early = command(t, 'set-mode', 'normal');
  await settle();
  assert.match(early.error, /not known to be reachable/);
  await says(t, { '1/volt': '230.0' });
  command(t, 'set-mode', 'solar');
  const second = command(t, 'set-mode', 'normal');
  await settle();
  assert.match(second.error, /of the same kind is still in progress/);
  assert.deepEqual(published(t), [SOLAR]);
});

test('current and mode of the same scene: both leave, in order, one note each', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const current = command(t, 'set-current', 10);
  const mode = command(t, 'set-mode', 'solar');
  await settle();
  assert.deepEqual(published(t), [TEN_AMPS, SOLAR]);
  await says(t, { '1/mode': '1' });
  assert.ok(mode.done && !mode.error);
  assert.equal(current.done, false, 'not confirmed by the other');
  await t.clock.advance(3300);
  assert.match(current.error, /Maximum current: sent, without confirmation/);
  const again = command(t, 'set-mode', 'normal');
  await settle();
  await says(t, { '1/mode': '2' });
  assert.ok(again.done && !again.error);
  assert.match(statusText(t.gladys), /Maximum current: sent/, 'the success of the mode keeps it');
});

test('two cables: a mode, a current and an error of one are never given to the other', async () => {
  const t = await setup({ config: ALLOWED, devices: both(), live: true });
  await says(t, { '2/state': '3', '2/mode': '2', '2/user_amp': '16' });
  const one = command(t, 'set-mode', 'solar');
  const amps = command(t, 'set-current', 10);
  await settle();
  await says(t, { '2/mode': '1', '2/user_amp': '10' });
  await says(t, SUCCESS);
  assert.ok(!one.done && !amps.done);
  const two = command(t, 'set-mode', 'solar', { port: 2 });
  await settle();
  assert.equal(published(t).at(-1), 'prism/2/command/set_mode 1');
  await says(t, ERROR);
  assert.ok(!one.done && !two.done, 'an error that may be for either');
  await says(t, { '1/mode': '1' });
  assert.ok(one.done && !one.error);
  await says(t, ERROR);
  assert.match(two.error, /answered with an error/, 'now it can only be this one');
});

test('two cables paused: an error is given to neither, each is confirmed by its mode', async () => {
  const t = await setup({ devices: both(), live: true });
  const one = pause(t);
  const two = pause(t, { port: 2 });
  await says(t, ERROR);
  await says(t, { '1/mode': '3' });
  assert.ok(one.done && !one.error);
  assert.equal(two.done, false);
  await t.clock.advance(3300);
  assert.match(two.error, /not confirmed by the wallbox yet/);
});

test('mode: a broker that does not answer gets nothing, and the connection is cut', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const [first] = t.mqtt.clients;
  first.dead = true;
  const run = command(t, 'set-mode', 'solar');
  // It still sends (the outgoing side alone is broken): no proof.
  await says(t, { '1/volt': '233.0' });
  await t.clock.advance(1100);
  assert.match(run.error, /nothing sent, the broker does not answer/);
  assert.deepEqual(published(t), []);
  assert.equal(first.resets, 1);
  await t.clock.advance(10);
  assert.equal(t.mqtt.clients.length, 2);
  await openBroker(t, { live: true });
  await t.clock.advance(MINUTE);
  assert.deepEqual(published(t), []);
});

test('mode the broker never acknowledged: unconfirmed, the connection is reset each time', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  for (let i = 0; i < 2; i += 1) {
    const client = t.mqtt.last;
    client.deadAfterPublish = true;
    const run = command(t, 'set-mode', 'solar');
    await settle();
    assert.equal(client.stream.abortive, true, 'whatever closes it meanwhile');
    assert.equal(run.done, false);
    await t.clock.advance(3300);
    assert.match(run.error, /without confirmation/);
    assert.equal(client.resets, 1, 'always cut at once');
    if (i === 0) await openBroker(t, { live: true });
  }
  // Only the next connection is spaced.
  assert.equal(t.mqtt.clients.length, 2);
  await t.clock.advance(TIMINGS.wakeCooldown);
  assert.equal(t.mqtt.clients.length, 3);
  assert.equal(published(t).length, 2);
});

test('mode acknowledged by the broker: the connection may close normally again', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  command(t, 'set-mode', 'solar');
  await settle(20);
  assert.equal(t.mqtt.last.stream.abortive, false);
});

test('mode, the connection lost meanwhile: nothing sent, or unconfirmed; answered at once', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const before = command(t, 'set-mode', 'solar');
  await lose(t);
  assert.match(before.error, /nothing sent/);
  const u = await setup({ config: ALLOWED, live: true });
  const after = command(u, 'set-mode', 'solar');
  await settle();
  await lose(u);
  assert.match(after.error, /without confirmation/);
  for (const x of [t, u]) {
    await openBroker(x, { live: true });
    await x.clock.advance(MINUTE);
  }
  assert.deepEqual([...published(t), ...published(u)], [SOLAR]);
});

test('the note of a command goes away after an hour, without a broker too', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  command(t, 'set-mode', 'solar');
  await t.clock.advance(3300);
  await lose(t);
  await t.clock.advance(58 * MINUTE);
  assert.match(statusText(t.gladys), /Mode: sent/);
  await t.clock.advance(3 * MINUTE);
  assert.doesNotMatch(statusText(t.gladys), /Mode/);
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

test('two cables: an answer is read with the mode of the cable asked for', async () => {
  const t = await setup({ devices: both(), live: true });
  await says(t, { '1/mode': '3', '2/mode': '2' });
  const run = pause(t, { port: 2 });
  await says(t, SUCCESS);
  assert.equal(run.done, false, 'the first one is in pause, not this one');
  await says(t, { '1/mode': '2', '2/mode': '3' });
  const again = pause(t, { port: 2 });
  await says(t, SUCCESS);
  assert.ok(again.done && !again.error);
});

test('two cables of an unknown mode: one answer does not confirm both pauses', async () => {
  const t = await setup({ devices: both(), snapshot: {}, live: true });
  const one = pause(t);
  const two = pause(t, { port: 2 });
  await says(t, SUCCESS);
  assert.ok(!one.done && !two.done);
});

test('"normal", then the pause pressed twice: the late effect of "normal" is no later choice', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  await says(t, { '1/mode': '1' });
  command(t, 'set-mode', 'normal');
  await settle();
  pause(t);
  await t.clock.advance(500);
  pause(t);
  await t.clock.advance(2500);
  await says(t, { '1/mode': '2' });
  await t.clock.advance(3 * SECOND);
  assert.deepEqual(published(t), [NORMAL, PAUSED, PAUSED, PAUSED]);
});

test('mode: the answer to an earlier ping is not the one to ours', async () => {
  const t = await setup({ config: ALLOWED, live: true });
  const client = t.mqtt.last;
  client.dead = true;
  // The keepalive of mqtt.js.
  client.sendPing();
  const run = command(t, 'set-mode', 'solar');
  client.emit('packetreceive', { cmd: 'pingresp' });
  await settle();
  assert.deepEqual(published(t), []);
  await t.clock.advance(1100);
  assert.match(run.error, /nothing sent, the broker does not answer/);
});
