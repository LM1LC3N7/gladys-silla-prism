// The app against the SDK's fake Gladys, a fake broker and a virtual clock.

import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { PrismApp } from '../../src/app.js';
import { registerHandlers } from '../../src/handlers.js';
import { portId, wallboxId } from '../../src/identity.js';
import { buildDevice, topicsOf } from '../../src/prism.js';
import { memoryStore } from '../../src/store.js';
import { testClock, settle } from './clock.js';
import { fakeConnector } from './fakeMqtt.js';

export { settle };

export const SELECTOR = 'test-integration';
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const PASSWORD = 'S3cr3t-Pa55word!';
export const CONFIG = { broker_url: '192.168.1.20', username: 'gladys', password: PASSWORD };
export const ALLOWED = { ...CONFIG, allow_commands: true };
export const SALT = '00112233445566778899aabbccddeeff';
export const START = Date.parse('2026-03-01T12:00:00Z');
export const DEVICE = (base = 'prism', port = 1) =>
  `ext:${SELECTOR}:prism:${portId(wallboxId(base), port)}`;
export const F = (role, base, port) => `${DEVICE(base, port)}:${role}`;
/** A store that already has the salt of the tests (and `more`). */
export const saltedStore = (more = {}, options) => memoryStore({ salt: SALT, ...more }, options);

/** What a Prism leaves on the broker: a vehicle charging in normal mode. */
export const SNAPSHOT = {
  '1/state': '3',
  '1/mode': '2',
  '1/volt': '236.0',
  '1/w': '3650',
  '1/amp': '15500',
  '1/pilot': '16.0',
  '1/user_amp': '16',
  '1/wh': '3900',
  '1/wh_total': '719800',
  '1/error': '0',
  'energy_data/power_grid': '4100',
  'energy_data/power_solar': '0',
  'energy_data/power_house': '0',
  '0/info/temperature/core': '35',
};

/** Delivers values as a broker would: only what the client subscribed to. */
export function deliver(client, values, { base = 'prism', retain = false } = {}) {
  for (const [name, payload] of Object.entries(values)) {
    const topic = `${base}/${name}`;
    if (client.subscriptions.includes(topic)) {
      client.deliver(topic, payload, { retain });
    }
  }
}

export function memoryLogger() {
  const lines = [];
  const log =
    (level) =>
    (...args) =>
      lines.push(
        `${level} ${args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ')}`,
      );
  return {
    lines,
    debug: log('debug'),
    info: log('info'),
    warn: log('warn'),
    error: log('error'),
    child() {
      return this;
    },
  };
}

/** A created device, as Gladys keeps it; `values`: role -> { value, at }. */
export function createdDevice({
  base = 'prism',
  port = 1,
  commands = true,
  metered = ['grid-power'],
  values = {},
} = {}) {
  const gladys = createFakeGladys({ selector: SELECTOR });
  const device = buildDevice(gladys, {
    id: wallboxId(base),
    base,
    port,
    commands,
    metered: new Set(metered),
    maxCurrent: 16,
    language: 'en',
  });
  for (const feature of device.features) {
    const entry = values[feature.external_id.split(':').at(-1)];
    if (entry) {
      feature.last_value = entry.value;
      feature.last_value_changed = entry.at;
    }
  }
  return device;
}

export async function setup({
  config = CONFIG,
  devices = [createdDevice()],
  store = saltedStore(),
  clock = testClock({ start: START }),
  open = true,
  snapshot = SNAPSHOT,
  live = false,
  getConfig,
  wait = true,
} = {}) {
  const logger = memoryLogger();
  const gladys = createFakeGladys({ selector: SELECTOR, config, devices, logger });
  if (getConfig) {
    const original = gladys.getConfig.bind(gladys);
    gladys.getConfig = () => getConfig(original);
  }
  const mqtt = fakeConnector();
  const app = new PrismApp({
    gladys,
    logger,
    connect: mqtt.connect,
    now: clock.now,
    monotonic: clock.monotonic,
    timers: clock.timers,
    store,
  });
  registerHandlers(gladys, app, logger);
  // `wait: false`: /data does not answer, only the virtual clock frees the start.
  const connected = gladys.connect();
  if (wait) {
    await connected;
  }
  await settle();
  const t = { gladys, app, mqtt, clock, store, logger };
  if (open && mqtt.last) {
    await openBroker(t, { snapshot, live });
  }
  return t;
}

/** The broker accepts the connection and gives what it kept; `live`: then the Prism speaks. */
export async function openBroker(t, { snapshot = SNAPSHOT, live = false } = {}) {
  t.mqtt.last.open();
  deliver(t.mqtt.last, snapshot, { retain: true });
  if (live) {
    deliver(t.mqtt.last, { '1/volt': '235.0' });
  }
  await settle();
}

/** The Prism publishes now. */
export async function says(t, values, options) {
  deliver(t.mqtt.last, values, options);
  await settle();
}

/** A command of Gladys; `run.done`: settled, `run.error`: its refusal. */
export function command(t, role, value, { base, port } = {}) {
  const run = { done: false, error: undefined };
  const device = { external_id: DEVICE(base, port) };
  run.promise = t.app.setValue({ external_id: F(role, base, port), device }, value).then(
    () => {
      run.done = true;
    },
    (err) => {
      run.done = true;
      run.error = err.message;
    },
  );
  return run;
}

/** What was published on the broker, every connection: "topic payload". */
export const published = (t) =>
  t.mqtt.clients.flatMap((c) => c.published.map((p) => `${p.topic} ${p.payload}`));

export const PAUSED = 'prism/1/command/set_mode 3';

export const allTopics = (base = 'prism') => [...topicsOf(base).keys()];

/** A promise bounded in real time: a test fails, it never hangs. */
export function within(promise, ms = 5000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** The states Gladys received for a feature: numbers or texts. */
export const statesOf = (gladys, id) =>
  gladys.fake.states
    .filter((s) => s.device_feature_external_id === id)
    .map((s) => s.text ?? s.state);

/** The last status message (English). */
export const statusText = (gladys) => gladys.fake.connectionStatus?.message?.en ?? '';
