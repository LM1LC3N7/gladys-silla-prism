// Configuration, /data, meters, publisher: pure or with an injected fake.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  connectionKey,
  normalizeConfig,
  parseBaseTopics,
  parseBrokerUrl,
  parseMaxCurrent,
} from '../src/config.js';
import { refusedMark, sameMark } from '../src/identity.js';
import { Meters } from '../src/meters.js';
import { StatePublisher } from '../src/publisher.js';
import { fileStore, normalizeMemory, serializeMemory, unansweredWait } from '../src/store.js';
import { testClock } from './helpers/clock.js';

const HOUR = 3_600_000;
const MINUTE = 60_000;
const ID = 'bb4c8eb92b6e';

test('broker address: completed, or refused with its reason', () => {
  assert.equal(parseBrokerUrl('192.168.1.10').url, 'mqtt://192.168.1.10');
  assert.equal(parseBrokerUrl('mqtts://broker.lan').port, 8883);
  assert.equal(parseBrokerUrl('').error, 'empty');
  assert.equal(parseBrokerUrl('mqtt://u:p@host').error, 'credentials');
  for (const bad of ['ws://h', 'mqtt://h/x', '0.0.0.0', '224.0.0.1', '255.255.255.255', 'a\nb']) {
    assert.equal(parseBrokerUrl(bad).error, 'invalid', bad);
  }
});

test('base topics: exactly as MQTT tells them apart, without a final slash; never a wildcard', () => {
  assert.deepEqual(parseBaseTopics(undefined).bases, ['prism']);
  assert.deepEqual(parseBaseTopics('  ').bases, ['prism']);
  assert.deepEqual(parseBaseTopics('prism/, /garage/prism , prism').bases, [
    'prism',
    '/garage/prism',
  ]);
  assert.deepEqual(parseBaseTopics('prism,Prism,/prism,prism').bases, ['prism', 'Prism', '/prism']);
  for (const bad of ['prism/#', '+/prism', '$SYS', 'a\u0000b', '/', ',', 'x'.repeat(101)]) {
    assert.equal(parseBaseTopics(bad).error, 'topics', JSON.stringify(bad));
  }
  assert.equal(parseBaseTopics('a,b,c,d,e,f').error, 'too_many');
});

test('the options: commands off unless exactly true, the current limit always 6 to 32', () => {
  for (const value of [undefined, false, 'yes', 1, null]) {
    assert.equal(normalizeConfig({ allow_commands: value }).allowCommands, false);
  }
  assert.equal(normalizeConfig({ allow_commands: true }).allowCommands, true);
  for (const [raw, expected] of [
    [undefined, 16],
    ['', 16],
    ['abc', 16],
    [NaN, 16],
    [20.9, 20],
    ['25', 25],
    [0, 6],
    [400, 32],
  ]) {
    assert.equal(parseMaxCurrent(raw), expected, String(raw));
  }
  assert.equal(
    normalizeConfig({ broker_url: 'h', password: 'x' }).problem,
    'password_without_user',
  );
  assert.equal(normalizeConfig({ broker_url: 'h', username: 'a\rb' }).problem, 'control');
  const password = 'a\nb';
  assert.equal(normalizeConfig({ broker_url: 'h', username: 'a', password }).problem, 'control');
  const a = normalizeConfig({ broker_url: 'h' });
  assert.equal(
    connectionKey(a),
    connectionKey(normalizeConfig({ broker_url: 'h', max_current: 9 })),
  );
  assert.notEqual(
    connectionKey(a),
    connectionKey(normalizeConfig({ broker_url: 'h', base_topics: 'x' })),
  );
});

test('the mark of refused credentials: two bytes, bound to the salt and the credentials', () => {
  const mark = refusedMark('00', 'a');
  assert.equal(mark.length, 2);
  assert.ok(sameMark(mark, refusedMark('00', 'a')));
  assert.ok(!sameMark(mark, refusedMark('01', 'a')) && !sameMark(null, mark));
});

test('/data checked when read: only the known shapes', () => {
  const now = 10 * HOUR;
  const salt = 'ab'.repeat(16);
  const memory = normalizeMemory(
    {
      salt,
      refused: [1, 2],
      pause: { failures: 2, until: now + 100 * 24 * HOUR },
      stops: { [ID]: now - 1000 },
      meters: { [ID]: { last: { value: 5, at: 1 }, held: null }, bad: {}, aaaaaaaaaaaa: 3 },
    },
    now,
  );
  assert.equal(memory.fresh, false);
  assert.deepEqual(memory.refused, [1, 2]);
  assert.equal(memory.pause.until, now + 24 * HOUR, 'never longer than the longest pause');
  assert.deepEqual(memory.meters, { [ID]: { last: { value: 5, at: 1 }, held: null } });
  assert.deepEqual(Object.keys(serializeMemory(memory)).sort(), [
    'meters',
    'pause',
    'refused',
    'salt',
  ]);
  for (const odd of [null, [], 'x', { salt: 'zz', stops: [], meters: 4 }]) {
    const fresh = normalizeMemory(odd, now);
    assert.equal(fresh.fresh, true);
    assert.deepEqual([fresh.meters, fresh.refused], [{}, null]);
  }
  assert.equal(unansweredWait(99), 24 * HOUR);
});

test('the file: 0600, unreadable is not empty, broken or too big is', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'prism-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const store = fileStore(path);
  assert.equal(await store.load(), null);
  await Promise.all([store.save({ a: 1 }), store.save({ a: 2 })]);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { a: 2 });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await writeFile(path, '{"a":');
  assert.equal(await store.load(), null);
  await writeFile(path, `"${'x'.repeat(1_100_000)}"`);
  assert.equal(await store.load(), null);
  await mkdir(join(dir, 'folder'));
  await assert.rejects(fileStore(join(dir, 'folder')).load(), { code: 'EISDIR' });
  for (const code of ['EACCES', 'EIO']) {
    const broken = async () => {
      throw Object.assign(new Error(code), { code });
    };
    await assert.rejects(fileStore(path, { stat: broken }).load(), { code });
    await assert.rejects(
      fileStore(path, { stat: async () => ({ size: 9 }), readFile: broken }).load(),
      { code },
    );
  }
});

function metersAt(clock, saved) {
  const meters = new Meters({ now: clock.now, monotonic: clock.monotonic });
  if (saved) meters.load(saved);
  return meters;
}

test('meters: nothing before /data was read, then never 0, drops and jumps held', () => {
  const clock = testClock();
  const meters = metersAt(clock);
  assert.equal(meters.accept(ID, 10), false, '/data not read');
  meters.load({});
  assert.equal(meters.accept(ID, 0), false);
  assert.equal(meters.accept(ID, 10), true);
  assert.equal(meters.accept(ID, 9), false);
  assert.deepEqual(meters.held(), [{ id: ID, direction: 'down', from: 10, to: 9 }]);
  assert.equal(meters.accept(ID, 500), false);
  assert.equal(meters.accept(ID, 10.01), true);
  assert.deepEqual(meters.held(), []);
});

test('meters: what is held stays held after a restart, the other cables are kept', async () => {
  const clock = testClock();
  const other = { last: { value: 7, at: clock.now() }, held: null };
  const meters = metersAt(clock, { [`${ID}-2`]: other });
  meters.accept(ID, 10);
  meters.accept(ID, 900);
  const state = JSON.parse(JSON.stringify(meters.state()));
  assert.deepEqual(state[`${ID}-2`], other);
  await clock.advance(HOUR);
  const again = metersAt(clock, state);
  assert.equal(again.accept(ID, 900), false);
  assert.equal(again.held()[0].from, 10);
});

test('meters: a value of Gladys is the reference when /data has none', () => {
  const clock = testClock();
  const meters = metersAt(clock, {});
  assert.equal(meters.accept(ID, 5, { value: 100, at: clock.now() }), false);
});

test('accept the held index: two presses, 3 s to 5 min apart, that value only', async () => {
  const clock = testClock();
  const meters = metersAt(clock, {});
  assert.deepEqual(meters.press(), { confirm: [] });
  meters.accept(ID, 1000);
  meters.accept(ID, 2);
  assert.equal(meters.press().confirm.length, 1);
  await clock.advance(1000);
  assert.equal(meters.press().confirm.length, 1, 'too soon: listed again');
  await clock.advance(6 * MINUTE);
  assert.equal(meters.press().confirm.length, 1, 'too late: listed again');
  await clock.advance(4000);
  assert.deepEqual(meters.press(), { accepted: 1, skipped: 0 });
  assert.equal(meters.accept(ID, 2), true);
  // A value that moved on between the two presses is not accepted.
  meters.accept(ID, 500);
  meters.press();
  meters.accept(ID, 800);
  await clock.advance(4000);
  assert.deepEqual(meters.press(), { accepted: 0, skipped: 1 });
  assert.equal(meters.accept(ID, 800), false);
});

function publisherWith(clock, publish) {
  const sent = [];
  const gladys = {
    publishChangedStates: async (batch) => {
      await publish?.();
      sent.push(...batch);
      return { count: batch.length };
    },
  };
  const publisher = new StatePublisher({
    gladys,
    logger: { warn() {} },
    monotonic: clock.monotonic,
    timers: clock.timers,
    budget: 5,
  });
  return { publisher, sent };
}

test('publisher: the last value, a measurement every 10 s, the budget of a minute', async () => {
  const clock = testClock();
  const { publisher, sent } = publisherWith(clock);
  publisher.push('p', { state: 1 }, { throttle: true });
  publisher.push('p', { state: 2 }, { throttle: true });
  await publisher.flush();
  publisher.push('p', { state: 3 }, { throttle: true });
  await publisher.flush();
  assert.deepEqual(
    sent.map((s) => s.state),
    [2],
  );
  await clock.advance(10_001);
  await publisher.flush();
  assert.deepEqual(
    sent.map((s) => s.state),
    [2, 3],
  );
  for (let i = 0; i < 9; i += 1) publisher.push(`s${i}`, { state: i });
  await publisher.flush();
  assert.equal(sent.length, 5, 'five a minute here');
  await clock.advance(MINUTE);
  await publisher.flush();
  assert.equal(sent.length, 10);
});

test('publisher: a value that waited over a minute for Gladys leaves with its date', async () => {
  const clock = testClock();
  let down = true;
  const { publisher, sent } = publisherWith(clock, async () => {
    if (down) throw new Error('down');
  });
  const at = clock.now();
  publisher.push('x', { state: 1 }, { at });
  await assert.rejects(publisher.flush());
  await publisher.flush();
  assert.equal(sent.length, 0, 'the next try waits');
  await clock.advance(2 * MINUTE);
  down = false;
  publisher.push('y', { state: 2 }, { at: clock.now() });
  await publisher.flush();
  assert.equal(
    sent.find((s) => s.device_feature_external_id === 'x').created_at,
    new Date(at).toISOString(),
  );
  assert.equal(sent.find((s) => s.device_feature_external_id === 'y').created_at, undefined);
});

test('publisher: after a refusal of Gladys, a newer value is never replaced by the old one', async () => {
  const clock = testClock();
  let refuse;
  const { publisher, sent } = publisherWith(
    clock,
    () =>
      refuse === undefined &&
      new Promise((_, reject) => {
        refuse = () => reject(new Error('down'));
      }),
  );
  publisher.push('x', { state: 1 });
  const first = publisher.flush();
  publisher.push('x', { state: 2 });
  refuse();
  await assert.rejects(first);
  await clock.advance(6000);
  await publisher.flush();
  assert.deepEqual(
    sent.map((s) => s.state),
    [2],
  );
});
