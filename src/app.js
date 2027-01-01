// -----------------------------------------------------------------------------
// The integration: one connection to the MQTT broker of the user, where the
// Silla Prism wallboxes publish; each charging cable turned into a Gladys
// device (src/prism.js), its values sent within the Gladys rate limit
// (src/publisher.js), the energy index behind its guard (src/meters.js), the
// commands (src/commands.js), the transport badge and the buttons of the
// configuration. index.js only wires the SDK handlers (src/handlers.js).
//
// Freshness. A Prism publishes a topic only when its value CHANGES, and the
// broker keeps the last one ("retained"), maybe from months ago: MQTT does not
// say its age. So:
//   - a retained value is held, not sent: it only makes the device;
//   - a value published now proves that the wallbox is there; as it publishes
//     every change, the values held are then its current ones: sent;
//   - silent for too long (10 min with a vehicle, 1 h without), or the broker
//     lost: unreachable, nothing more is sent before it publishes again. The
//     values of before a broken connection are forgotten (the broker gives
//     them again);
//   - a retained value never replaces one published since the connection;
//   - limit: a bridge between brokers relays a retained value as a live one:
//     said in the docs.
//
// Failures:
//   - credentials refused by the broker: the client stops for good, marked in
//     /data; other credentials or "Test the connection" try again;
//   - broker unreachable: mqtt.js tries again every 10 s, then every minute;
//   - a CONNECT with credentials closed or left unanswered twice in a row: not
//     a clear refusal, tried again after 15 min, 1 h, 6 h then every 24 h;
//   - messages bounded before they are read (src/mqtt.js);
//   - the configuration unreadable: tried again, without end;
//   - /data unreadable: read again every 10 s, never written over; only the
//     energy index waits for it;
//   - a reconnection to Gladys keeps the MQTT client and the stop, and only
//     re-sends the status, the Discovery and the badges.
// Clocks: `now` (wall) dates the states and what /data keeps; `monotonic`
// paces everything else.
// -----------------------------------------------------------------------------

import { DEVICE_TRANSPORTS, createLogger } from '@gladysassistant/integration-sdk';
import { Commands, OUTCOME } from './commands.js';
import { connectionKey, credentialsKey, normalizeConfig } from './config.js';
import {
  COMMAND,
  CURRENT,
  DEVICE_TYPE,
  LIMITS,
  MODE,
  SETTABLE_MODES,
  STATE,
  TIMINGS,
} from './constants.js';
import { ACCEPT, CMD, T, TEST, age } from './i18n.js';
import { parsePortId, portId, refusedMark, sameMark, wallboxId } from './identity.js';
import { Meters } from './meters.js';
import { connectBroker, errorReason, isProtocolRefusal, isRefusal } from './mqtt.js';
import {
  MEASUREMENTS,
  METERED,
  ROLE,
  buildDevice,
  commandTopic,
  parseFeatureId,
  parseNumber,
  statesOf,
  topicsOf,
} from './prism.js';
import { StatePublisher } from './publisher.js';
import { fileStore, normalizeMemory, serializeMemory, unansweredWait } from './store.js';

const decoder = new TextDecoder('utf-8', { fatal: true });

/** The text of a payload, or undefined (too large, not UTF-8). */
function payloadText(payload) {
  if (!payload || payload.length > LIMITS.payloadBytes) {
    return undefined;
  }
  try {
    return decoder.decode(payload);
  } catch {
    return undefined;
  }
}

/** Failed connection attempts in a row before the slow pace. */
const RECONNECT_SLOW_AFTER = 3;

export class PrismApp {
  constructor({
    gladys,
    logger = createLogger({ name: 'silla-prism' }),
    connect = connectBroker,
    now = Date.now,
    monotonic = () => performance.now(),
    timers = globalThis,
    store = fileStore(),
  }) {
    this.gladys = gladys;
    this.logger = logger;
    this.connect = connect;
    this.now = now;
    this.monotonic = monotonic;
    this.timers = timers;
    this.store = store;
    this.config = normalizeConfig();
    this.rawConfig = {};
    this.connKey = undefined;
    this.credKey = undefined;
    /** What /data holds (src/store.js), undefined until it was read. */
    this.memory = undefined;
    this.dirty = false;
    /** The refused credentials, in memory only: exact, where /data has a two-byte mark. */
    this.refusedKey = undefined;
    this.markChecked = false;
    /** Monotonic time before which no connection is tried (unanswered ones). */
    this.pauseDue = 0;
    this.client = null;
    this.generation = 0;
    this.started = false;
    this.stopped = false;
    this.protocolVersion = 5;
    this.lastError = undefined;
    this.unanswered = 0;
    this.failedAttempts = 0;
    this.wasConnected = false;
    this.heardAt = -Infinity;
    this.wokenAt = -Infinity;
    this.configTries = 0;
    this.setWallboxes([]);
    this.gladysFeatures = new Map();
    this.lastStatus = undefined;
    this.lastStatusArgs = undefined;
    this.publishedDevices = undefined;
    /** deviceId -> transport key last published */
    this.transports = new Map();
    /** platform id -> { text, at (monotonic) }: the last command, for the status */
    this.notes = new Map();
    this.timersById = {};
    this.warned = new Set();
    this.lastTest = undefined;
    this.publisher = new StatePublisher({ gladys, logger, monotonic, timers });
    this.meters = new Meters({ now, monotonic });
    this.commands = new Commands({
      monotonic,
      now,
      timers,
      link: {
        send: (...args) => this.send(...args),
        shown: (id, field) => this.shown(id, field),
        heardSince: (mono) => this.heardAt > mono,
        wake: (options) => this.wake(options),
        keep: () => this.saveMemory().catch(() => {}),
        ended: (id, kind, outcome) => this.commandEnded(id, kind, outcome),
      },
    });
  }

  /** The wallboxes of the configuration, nothing known about them yet. */
  setWallboxes(bases) {
    /** id -> { id, base, liveAt (monotonic) | undefined, values: Map, ports: Set } */
    this.boxes = new Map();
    /** MQTT topic -> what it holds (src/prism.js) and its wallbox */
    this.topics = new Map();
    for (const base of bases) {
      const box = {
        id: wallboxId(base),
        base,
        liveAt: undefined,
        /** "<port>:<field>" -> { value, live, at (wall) } */
        values: new Map(),
        ports: new Set(),
      };
      this.boxes.set(box.id, box);
      for (const [topic, info] of topicsOf(base)) {
        this.topics.set(topic, { ...info, box });
      }
    }
  }

  // --- Memory (/data) ----------------------------------------------------------

  /** `promise`, or false after TIMINGS.storeTimeout: a slow disk never holds the rest. */
  async bounded(promise) {
    let timer;
    const answer = await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = this.timers.setTimeout(() => resolve(false), TIMINGS.storeTimeout);
      }),
    ]);
    this.timers.clearTimeout(timer);
    return answer;
  }

  /**
   * The state of /data, read once. False when the read fails or is slow: it
   * is tried again every 10 s on its own timer, nothing being written over
   * an unreadable file. One read at a time: a slow one is waited for again.
   */
  async loadMemory() {
    if (this.memory) {
      return true;
    }
    this.reading ??= this.store.load().then(
      (raw) => {
        this.reading = undefined;
        if (!this.stopped) {
          this.adoptMemory(raw);
        }
        return true;
      },
      (err) => {
        this.reading = undefined;
        const code = err?.code ?? err?.message;
        this.warnOnce(`data:${code}`, `Reading /data failed: ${code}`);
        return false;
      },
    );
    if ((await this.bounded(this.reading)) || this.memory) {
      return true;
    }
    if (!this.stopped && this.memoryRetry === undefined) {
      this.memoryRetry = this.timers.setTimeout(() => {
        this.memoryRetry = undefined;
        this.loadMemory()
          .then((ok) => ok && this.memoryLate())
          .catch((err) => this.logger.error(`/data: ${err.message}`));
      }, TIMINGS.storeRetry);
    }
    return false;
  }

  adoptMemory(raw) {
    const { fresh, stops, meters, ...memory } = normalizeMemory(raw, this.now());
    this.memory = memory;
    const left = memory.pause.until - this.now();
    this.pauseDue = left > 0 ? this.monotonic() + left : 0;
    this.meters.load(meters);
    this.commands.resume(stops);
    if (fresh || this.dirty) {
      this.saveMemory().catch(() => {});
    }
  }

  /** /data was read after the start: what was waiting for it. */
  async memoryLate() {
    if (this.stopped) {
      return;
    }
    if (this.client?.connected) {
      await this.forgetFailures();
      for (const box of this.boxes.values()) {
        for (const port of box.ports) {
          this.publishField(box, port, 'totalEnergy');
        }
      }
      await this.updateStatus();
    } else if (this.started) {
      await this.start(this.rawConfig);
    }
  }

  /** Saved now if /data was read and answers, else tried again every minute (`tick`). */
  async saveMemory() {
    this.dirty = true;
    if (!this.memory) {
      return;
    }
    this.saving ??= this.writeMemory().finally(() => {
      this.saving = undefined;
    });
    await this.bounded(this.saving);
  }

  async writeMemory() {
    while (this.dirty) {
      this.dirty = false;
      try {
        await this.store.save(
          serializeMemory({
            ...this.memory,
            stops: this.commands.kept(),
            meters: this.meters.state(),
          }),
        );
      } catch (err) {
        this.dirty = true;
        const code = err?.code ?? err?.message;
        this.warnOnce(`save:${code}`, `Saving the state in /data failed: ${code}`);
        return;
      }
    }
  }

  /** The stop and the pause are over: credentials accepted, or new ones. */
  async forgetFailures() {
    this.refusedKey = undefined;
    this.pauseDue = 0;
    if (this.memory && (this.memory.refused || this.memory.pause.failures > 0)) {
      this.memory.refused = null;
      this.memory.pause = { failures: 0, until: 0 };
      await this.saveMemory();
    }
  }

  // --- Timers ------------------------------------------------------------------

  later(name, delay, fn) {
    this.timers.clearTimeout(this.timersById[name]);
    const generation = this.generation;
    this.timersById[name] = this.timers.setTimeout(() => {
      this.timersById[name] = undefined;
      if (generation === this.generation && !this.stopped) {
        Promise.resolve()
          .then(fn)
          .catch((err) => this.logger.error(`${name} failed: ${err.message}`));
      }
    }, delay);
  }

  /** Every timer, but the retry of the configuration read unless `all` (the final stop). */
  clearTimers({ all = true } = {}) {
    const kept = all ? undefined : this.timersById.getConfig;
    for (const [name, id] of Object.entries(this.timersById)) {
      if (name !== 'getConfig' || all) {
        this.timers.clearTimeout(id);
      }
    }
    this.timersById = kept === undefined ? {} : { getConfig: kept };
  }

  // --- Lifecycle -----------------------------------------------------------------

  /**
   * Gladys (re)connected: the configuration read (tried again, spaced,
   * without end, while Gladys does not answer), then the status, the
   * Discovery and the badges again, the MQTT client kept when nothing changed.
   */
  async gladysConnected() {
    if (this.stopped) {
      return;
    }
    this.timers.clearTimeout(this.timersById.getConfig);
    let raw;
    try {
      raw = await this.gladys.getConfig();
    } catch (err) {
      if (this.stopped) {
        return;
      }
      const retry = TIMINGS.configRetry;
      const wait = retry[Math.min(this.configTries, retry.length - 1)];
      this.configTries += 1;
      this.logger.warn(`Reading the configuration failed: ${err.message}`);
      await this.setStatus(false, T.configUnread(age(wait)), { force: true, remember: false });
      // Its own timer, outside the generations: only the final stop cancels
      // it (clearTimers keeps it), a start() meanwhile never does.
      this.timersById.getConfig = this.timers.setTimeout(() => {
        this.timersById.getConfig = undefined;
        this.gladysConnected().catch((e) => this.logger.error(`getConfig: ${e.message}`));
      }, wait);
      return;
    }
    if (this.stopped) {
      return;
    }
    this.configTries = 0;
    await this.refreshDevices();
    const next = normalizeConfig(raw);
    if (this.started && connectionKey(next) === this.connKey) {
      this.applySoft(next, raw);
      this.publishedDevices = undefined;
      this.transports.clear();
      // The last status again (it was lost with Gladys), then what is known now.
      if (this.lastStatusArgs) {
        await this.setStatus(...this.lastStatusArgs, { force: true });
      }
      await this.updateStatus();
      await this.rebuild({ force: true });
      return;
    }
    await this.start(raw);
  }

  /** Saved by the user: options apply at once; a new broker, topic or credentials reconnect. */
  async configUpdated(raw) {
    const next = normalizeConfig(raw);
    if (this.started && connectionKey(next) === this.connKey) {
      this.applySoft(next, raw);
      await this.rebuild();
      await this.updateStatus();
      return;
    }
    await this.start(raw);
  }

  /** The options that need no reconnection: the commands, the current limit, the language. */
  applySoft(next, raw) {
    this.rawConfig = raw ?? {};
    this.config = next;
  }

  async start(raw = {}) {
    if (this.stopped) {
      return;
    }
    this.restart();
    const generation = this.generation;
    this.started = true;
    this.rawConfig = raw ?? {};
    this.config = normalizeConfig(raw);
    this.connKey = connectionKey(this.config);
    this.protocolVersion = 5;
    this.lastError = undefined;
    this.unanswered = 0;
    this.failedAttempts = 0;
    this.setWallboxes(this.config.bases);
    this.publishedDevices = undefined;
    this.transports.clear();
    this.publisher.clear();
    this.refreshCreated();
    this.publisher.start();
    this.ticking = this.timers.setInterval(() => this.tick(), TIMINGS.tick);
    if (this.config.problem) {
      await this.setStatus(false, T.problem(this.config.problem));
      return;
    }
    await this.loadMemory();
    if (generation !== this.generation || this.client) {
      // Started again meanwhile, or a pause asked for the connection at once.
      return;
    }
    const credentials = credentialsKey(this.config);
    if (this.memory && !this.markChecked) {
      // The first credentials since the start of the container: refused before it?
      this.markChecked = true;
      if (sameMark(this.memory.refused, refusedMark(this.memory.salt, credentials))) {
        this.refusedKey = credentials;
      }
    }
    if (this.credKey !== undefined && credentials !== this.credKey) {
      await this.forgetFailures();
      if (generation !== this.generation || this.client) {
        return;
      }
    }
    this.credKey = credentials;
    if (credentials === this.refusedKey) {
      await this.setStatus(false, T.stopped);
      return;
    }
    const wait = this.pauseDue - this.monotonic();
    if (wait > 0 && this.hasCredentials()) {
      this.later('pause', wait, () => this.connectNow());
      await this.setStatus(false, T.unanswered(age(wait)));
      return;
    }
    await this.connectNow();
  }

  /** Every minute: the wallboxes gone silent, and what /data must still get. */
  tick() {
    const now = this.monotonic();
    this.goOffline(
      [...this.boxes.values()].filter(
        (box) => box.liveAt !== undefined && now - box.liveAt >= this.silenceOf(box),
      ),
    );
    if (this.dirty) {
      this.saveMemory().catch(() => {});
    }
  }

  /** With a vehicle connected, a Prism publishes the session time about once a minute. */
  silenceOf(box) {
    const connected = [...box.ports].some((port) => {
      const state = box.values.get(`${port}:state`)?.value;
      return state !== undefined && state !== STATE.IDLE;
    });
    return connected ? TIMINGS.liveForConnected : TIMINGS.liveForIdle;
  }

  /**
   * A command needs the broker: a new connection now, at most every 5 s.
   * `reset`: the present one is dead, what it still holds is thrown away.
   * Never with credentials the broker refused.
   */
  wake({ reset }) {
    const now = this.monotonic();
    if (
      this.stopped ||
      !this.started ||
      this.config.problem ||
      (this.credKey ?? credentialsKey(this.config)) === this.refusedKey ||
      now - this.wokenAt < TIMINGS.wakeCooldown ||
      (this.client?.connected && !reset)
    ) {
      return;
    }
    this.wokenAt = now;
    this.timers.clearTimeout(this.timersById.pause);
    this.timersById.pause = undefined;
    this.credKey ??= credentialsKey(this.config);
    this.endClient({ reset });
    this.connectNow().catch((err) => this.logger.error(`Connection: ${err.message}`));
  }

  async connectNow() {
    const generation = this.generation;
    // A CONNECT left without CONNACK, armed once the transport opened (only
    // then may the credentials have left), cleared by a CONNACK.
    const UNANSWERED = 'the broker closed the connection without answering';
    let pending;
    let opened = false;
    const hooks = {
      onAttempt: () => {
        pending = undefined;
        opened = false;
      },
      onOpen: () => {
        opened = true;
        pending = UNANSWERED;
      },
    };
    let client;
    try {
      client = this.connect(this.config, { protocolVersion: this.protocolVersion, ...hooks });
    } catch (err) {
      this.lastError = errorReason(err);
      await this.setStatus(false, T.unreachable(this.lastError));
      return;
    }
    this.client = client;
    // Not waited for: a slow Gladys never holds a connection asked by a pause.
    this.setStatus(false, T.connecting);
    const current = () => generation === this.generation && this.client === client;
    // The reconnection pace: 10 s, then 60 s after RECONNECT_SLOW_AFTER failed
    // attempts in a row (a wrong address, a broker down for the night).
    let fastPeriod = client.options?.reconnectPeriod;
    this.retryPeriod = fastPeriod ?? TIMINGS.reconnectPeriod;
    client.on('packetreceive', (packet) => {
      if (current()) {
        this.heardAt = this.monotonic();
      }
      if (packet?.cmd === 'connack') {
        pending = undefined;
      }
    });
    client.on('connect', () => {
      if (current()) {
        this.unanswered = 0;
        this.lastError = undefined;
        this.failedAttempts = 0;
        if (client.options && fastPeriod !== undefined) {
          client.options.reconnectPeriod = fastPeriod;
        }
        this.onConnect().catch((err) => this.logger.error(`After connection: ${err.message}`));
      }
    });
    client.on('message', (topic, payload, packet) => {
      if (current()) {
        try {
          this.onMessage(topic, payload, packet);
        } catch (err) {
          // One odd message never stops the others.
          this.warnOnce(`message:${err.message}`, `A message was ignored: ${err.message}`);
        }
      }
    });
    client.on('error', (err) => {
      if (!current()) {
        return;
      }
      let reason = errorReason(err);
      if (err?.message === 'connack timeout' && !opened) {
        reason = 'no answer from the broker at the network level';
      }
      this.lastError = reason;
      if (isRefusal(err)) {
        this.onRefused(reason).catch((e) => this.logger.error(`After a refusal: ${e.message}`));
        return;
      }
      if (isProtocolRefusal(err) && this.protocolVersion === 5) {
        this.onProtocolRefused().catch((e) => this.logger.error(`MQTT 3.1.1: ${e.message}`));
        return;
      }
      if (err?.message === 'connack timeout' && pending) {
        pending = 'no answer from the broker to the connection';
      }
      this.warnOnce(`broker:${reason}`, `MQTT broker: ${reason}`);
      this.setStatus(false, T.unreachable(reason, age(this.retryPeriod)));
    });
    client.on('close', () => {
      if (!current()) {
        return;
      }
      if (!this.wasConnected) {
        this.failedAttempts += 1;
        if (this.failedAttempts >= RECONNECT_SLOW_AFTER && client.options) {
          fastPeriod ??= client.options.reconnectPeriod;
          client.options.reconnectPeriod = TIMINGS.reconnectSlow;
          this.retryPeriod = TIMINGS.reconnectSlow;
        }
      }
      if (pending) {
        const reason = pending;
        pending = undefined;
        this.onUnanswered(reason).catch((e) => this.logger.error(`Unanswered: ${e.message}`));
        return;
      }
      if (this.wasConnected) {
        this.connectionLost();
        this.setStatus(
          false,
          this.lastError ? T.unreachable(this.lastError, age(this.retryPeriod)) : T.lost,
        );
      }
    });
  }

  /** The broker is gone: nothing read before is known to be current any more. */
  connectionLost() {
    this.wasConnected = false;
    this.timers.clearTimeout(this.timersById.noData);
    this.timersById.noData = undefined;
    this.goOffline([...this.boxes.values()]);
    for (const box of this.boxes.values()) {
      box.values.clear();
    }
    this.commands.disconnected();
  }

  /**
   * A CONNECT closed or left unanswered. With credentials, twice in a row:
   * maybe a refusal by a broker that does not say so (or a proxy in front of
   * a stopped one), so the next tries are spaced, and that is persisted.
   */
  async onUnanswered(reason) {
    this.lastError = reason;
    this.unanswered += 1;
    this.warnOnce(`broker:${reason}`, `MQTT broker: ${reason}`);
    if (!this.hasCredentials() || this.unanswered < 2) {
      await this.setStatus(false, T.unreachable(reason, age(this.retryPeriod)));
      return;
    }
    this.unanswered = 0;
    this.endClient();
    const failures = (this.memory?.pause.failures ?? 0) + 1;
    const wait = unansweredWait(failures);
    if (this.memory) {
      this.memory.pause = { failures, until: this.now() + wait };
    }
    this.pauseDue = this.monotonic() + wait;
    this.later('pause', wait, () => this.connectNow());
    await Promise.all([this.setStatus(false, T.unanswered(age(wait))), this.saveMemory()]);
  }

  hasCredentials() {
    return Boolean(this.config.username || this.config.password);
  }

  /** The broker does not speak MQTT 5: 3.1.1, with the size guard of src/mqtt.js only. */
  async onProtocolRefused() {
    this.logger.warn('The MQTT broker does not support MQTT 5: using MQTT 3.1.1');
    this.endClient();
    this.protocolVersion = 4;
    await this.connectNow();
  }

  /** The broker refused the credentials: stopped, they are not sent again by themselves. */
  async onRefused(reason) {
    this.logger.warn(`MQTT broker refused the connection: ${reason}`);
    this.endClient();
    this.timers.clearTimeout(this.timersById.pause);
    this.refusedKey = this.credKey;
    this.pauseDue = 0;
    if (this.memory) {
      this.memory.refused = refusedMark(this.memory.salt, this.credKey);
      this.memory.pause = { failures: 0, until: 0 };
    }
    await Promise.all([this.setStatus(false, T.refused(reason)), this.saveMemory()]);
  }

  endClient({ reset = false } = {}) {
    const { client } = this;
    if (client) {
      this.client = null;
      client.removeAllListeners?.();
      client.on?.('error', () => {});
      if (reset) {
        client.stream?.reset?.();
      }
      client.end(true);
      if (this.wasConnected) {
        this.connectionLost();
      }
    }
  }

  /** Before a new start: timers, client and states waiting. */
  restart() {
    this.generation += 1;
    this.clearTimers({ all: false });
    this.timers.clearInterval(this.ticking);
    this.publisher.stop();
    this.endClient();
  }

  /** The container stops (handleShutdown): /data gets its last save, for 5 s at most. */
  async stop() {
    const unsaved = this.started && !this.stopped;
    this.generation += 1;
    this.stopped = true;
    this.clearTimers({ all: true });
    this.timers.clearTimeout(this.memoryRetry);
    this.timers.clearInterval(this.ticking);
    this.publisher.stop();
    // The client first: its end arms the timers of the pauses in progress.
    this.endClient();
    this.commands.stop();
    if (unsaved) {
      await this.saveMemory();
    }
  }

  /** `remember: false`: a passing status, not the one sent again after a reconnection. */
  async setStatus(connected, message, { force = false, remember = true } = {}) {
    const key = JSON.stringify([connected, message ?? null]);
    if (!force && key === this.lastStatus) {
      return;
    }
    this.lastStatus = key;
    if (remember) {
      this.lastStatusArgs = [connected, message];
    }
    await this.gladys
      .setConnectionStatus(connected, message)
      .catch((err) => this.logger.warn(`setConnectionStatus failed: ${err.message}`));
  }

  warnOnce(key, message) {
    if (this.warned.size < 200 && !this.warned.has(key)) {
      this.warned.add(key);
      this.logger.warn(message);
    }
  }

  async onConnect() {
    const generation = this.generation;
    this.logger.info(
      `Connected to the MQTT broker ${this.config.brokerUrl} (MQTT ${this.protocolVersion === 5 ? '5' : '3.1.1'})`,
    );
    this.wasConnected = true;
    // A clean session: subscribe again; the broker sends the retained values.
    this.client.subscribe([...this.topics.keys()], { qos: 0 }, (err) => {
      if (err) {
        this.logger.warn(`Subscription failed (${err.code ?? 'refused by the broker'})`);
      }
    });
    // At once after the subscription, so that their effect is seen.
    this.commands.connected();
    this.later('noData', TIMINGS.noDataAfter, () => this.updateStatus());
    await this.updateStatus();
    await this.forgetFailures();
    if (generation === this.generation) {
      await this.publishAllTransports();
    }
  }

  /** The status from what is known now. */
  async updateStatus() {
    if (this.config.problem) {
      return this.setStatus(false, T.problem(this.config.problem));
    }
    if (!this.client?.connected) {
      return undefined;
    }
    const seen = [...this.boxes.values()].filter((box) => box.values.size > 0);
    const notes = {
      protocol3: this.protocolVersion !== 5,
      dataUnread: !this.memory,
      held: this.meters.held(),
      commands: this.currentNotes(),
    };
    if (seen.length === 0) {
      return this.setStatus(
        false,
        this.timersById.noData === undefined ? T.noData(notes) : T.waiting(notes),
      );
    }
    const online = seen.filter((box) => box.liveAt !== undefined).length;
    // Retained values alone do not prove that a wallbox still publishes.
    return online === 0
      ? this.setStatus(false, T.silent(this.boxes.size, notes))
      : this.setStatus(true, T.connected(online, this.boxes.size, notes));
  }

  currentNotes() {
    const now = this.monotonic();
    return [...this.notes.values()]
      .filter((note) => now - note.at < TIMINGS.noteFor)
      .map((note) => note.text);
  }

  // --- Messages --------------------------------------------------------------------

  featureId(platformId, role) {
    return this.gladys.externalIds(DEVICE_TYPE, platformId).feature(role);
  }

  onMessage(topic, payload, packet) {
    const info = this.topics.get(topic);
    if (!info) {
      return;
    }
    const live = packet?.retain !== true;
    if (info.command) {
      // A retained result is the answer to an old command.
      if (live) {
        this.commands.result(
          [portId(info.box.id, 1), portId(info.box.id, 2)],
          info.command,
          info.ok,
        );
      }
      return;
    }
    const { box, port, spec } = info;
    const [field] = spec;
    const raw = payloadText(payload);
    if (raw === '') {
      // A retained message being cleared.
      return;
    }
    const value = raw === undefined ? undefined : parseNumber(raw, spec);
    if (value === undefined) {
      this.warnOnce(
        `payload:${field}`,
        `A value of "${field}" was ignored (not a number, or out of range)`,
      );
      return;
    }
    const key = `${port}:${field}`;
    if (!live && box.values.get(key)?.live) {
      // Read live since the connection: the copy kept by the broker is not newer.
      return;
    }
    this.timers.clearTimeout(this.timersById.noData);
    this.timersById.noData = undefined;
    box.values.set(key, { value, live, at: this.now() });
    if (!box.ports.has(port) && (port === 1 || field === 'state')) {
      box.ports.add(port);
      // The first cable carries the values of the wallbox: always there.
      box.ports.add(1);
      this.scheduleRebuild();
    }
    if (this.proveMeter(box, field, value)) {
      this.scheduleRebuild();
    }
    if (!live) {
      if (box.liveAt !== undefined) {
        this.publishField(box, port, field);
      }
      return;
    }
    if (box.liveAt === undefined) {
      box.liveAt = this.monotonic();
      this.publishBox(box);
      this.updateStatus().catch(() => {});
      this.publishAllTransports().catch(() => {});
    } else {
      box.liveAt = this.monotonic();
      this.publishField(box, port, field);
    }
    this.commands.value(portId(box.id, port), field, value);
  }

  /** A METERED value other than 0: the wallbox has that meter. */
  proveMeter(box, field, value) {
    const role = Object.keys(METERED).find((r) => METERED[r] === field);
    if (!role || value === 0 || box.metered?.has(role)) {
      return false;
    }
    box.metered = new Set([...(box.metered ?? []), role]);
    return true;
  }

  /** Those wallboxes are no longer known to be there. */
  goOffline(boxes) {
    const gone = boxes.filter((box) => box.liveAt !== undefined);
    for (const box of gone) {
      box.liveAt = undefined;
    }
    if (gone.length > 0) {
      this.updateStatus().catch(() => {});
      this.publishAllTransports().catch(() => {});
    }
  }

  publishBox(box) {
    for (const key of box.values.keys()) {
      const [port, field] = key.split(':');
      this.publishField(box, Number(port), field);
    }
  }

  /** One value of a wallbox known to be there, to the features the user created. */
  publishField(box, port, field, { dated = false, only } = {}) {
    const entry = box.values.get(`${port}:${field}`);
    if (!entry || box.liveAt === undefined) {
      return;
    }
    const id = portId(box.id, port);
    if (field === 'totalEnergy' && !this.guardIndex(id, entry.value)) {
      return;
    }
    for (const [role, value] of statesOf(field, entry.value)) {
      const featureId = this.featureId(id, role);
      if (!this.gladysFeatures.has(featureId) || (only && !only.has(featureId))) {
        continue;
      }
      this.publisher.push(
        featureId,
        dated
          ? { ...value, created_at: new Date(Math.min(entry.at, this.now())).toISOString() }
          : value,
        { throttle: MEASUREMENTS.has(role), at: entry.at },
      );
    }
  }

  isMetered(box, role) {
    return box.metered?.has(role) || this.gladysFeatures.has(this.featureId(box.id, role));
  }

  /** The energy index (Wh read) through its guard; what it holds is said in the status. */
  guardIndex(id, wh) {
    const feature = this.gladysFeatures.get(this.featureId(id, ROLE.INDEX));
    if (!feature) {
      return false;
    }
    const at = Date.parse(feature.last_value_changed ?? '');
    const known =
      Number.isFinite(feature.last_value) && Number.isFinite(at)
        ? { value: feature.last_value, at }
        : undefined;
    const before = JSON.stringify(this.meters.held());
    const ok = this.meters.accept(id, Math.round(wh) / 1000, known);
    if (ok) {
      // Saved by the next `tick`: a car that charges moves it every few seconds.
      this.dirty = true;
    }
    if (JSON.stringify(this.meters.held()) !== before) {
      this.saveMemory().catch(() => {});
      this.updateStatus().catch(() => {});
    }
    return ok;
  }

  // --- Commands ----------------------------------------------------------------------

  boxOf(platformId) {
    const parsed = parsePortId(platformId);
    const box = parsed && this.boxes.get(parsed.id);
    return box ? { box, port: parsed.port } : undefined;
  }

  /** What the wallbox shows now: undefined when it is silent or never said it. */
  shown(platformId, field) {
    const target = this.boxOf(platformId);
    return target?.box.liveAt === undefined
      ? undefined
      : target.box.values.get(`${target.port}:${field}`)?.value;
  }

  /**
   * The ONLY place where something is published on the broker. Bounded here
   * whatever the caller: the pause always, a mode or a current only with the
   * option, the current within the limits of the Prism and of the user.
   * @returns {boolean} false: nothing left.
   */
  send(platformId, command, value, { expires } = {}) {
    const target = this.boxOf(platformId);
    const { client, config } = this;
    if (!target || !client?.connected) {
      return false;
    }
    const allowed =
      command === COMMAND.MODE
        ? value === MODE.PAUSE ||
          (config.allowCommands && (value === MODE.SOLAR || value === MODE.NORMAL))
        : command === COMMAND.CURRENT &&
          config.allowCommands &&
          Number.isInteger(value) &&
          value >= CURRENT.min &&
          value <= Math.min(CURRENT.max, config.maxCurrent);
    if (!allowed) {
      return false;
    }
    client.publish(
      commandTopic(target.box.base, target.port, command),
      String(value),
      {
        qos: 0,
        retain: false,
        ...(expires && this.protocolVersion === 5
          ? { properties: { messageExpiryInterval: expires } }
          : {}),
      },
      (err) => {
        if (err) {
          this.logger.warn(`Publishing a command failed: ${err.code ?? 'connection closed'}`);
        }
      },
    );
    // Its answer proves that the broker received what was written before it.
    client.sendPing?.();
    return true;
  }

  /** A command of Gladys. An error is thrown when nothing was applied. */
  async setValue(feature, value) {
    const parsed = parseFeatureId(this.gladys, feature?.external_id);
    if (!parsed) {
      throw new Error(CMD.unknown.en);
    }
    const { platformId, role } = parsed;
    if (role === ROLE.PAUSE || (role === ROLE.SET_MODE && value === 'pause')) {
      return this.pause(platformId);
    }
    let kind;
    let wanted;
    if (role === ROLE.SET_MODE) {
      kind = 'mode';
      wanted = Object.hasOwn(SETTABLE_MODES, String(value)) ? SETTABLE_MODES[value] : undefined;
    } else if (role === ROLE.SET_CURRENT) {
      kind = 'current';
      // Rounded down: never more than what was asked.
      wanted = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : undefined;
    } else {
      throw new Error(CMD.unknown.en);
    }
    const refuse = (text) => {
      this.note(platformId, text);
      throw new Error(text.en);
    };
    if (!this.config.allowCommands) {
      refuse(CMD.notAllowed);
    }
    if (wanted === undefined) {
      refuse(CMD.invalid);
    }
    if (kind === 'current' && (wanted < CURRENT.min || wanted > this.config.maxCurrent)) {
      refuse(CMD.outOfRange(CURRENT.min, this.config.maxCurrent));
    }
    const busy = this.commands.busy(platformId);
    if (busy) {
      refuse(busy === 'pause' ? CMD.pausing : CMD.busy);
    }
    if (!this.boxOf(platformId)) {
      refuse(CMD.notConfigured);
    }
    if (!this.client?.connected || this.boxOf(platformId).box.liveAt === undefined) {
      refuse(CMD.unreachable);
    }
    const outcome = await this.commands.set(platformId, kind, wanted);
    if (outcome === OUTCOME.NOT_SENT) {
      refuse(CMD.unreachable);
    }
    if (outcome === OUTCOME.REFUSED || outcome === OUTCOME.OVERTAKEN) {
      throw new Error(CMD.outcome(kind, outcome).en);
    }
    return undefined;
  }

  /** "Pause charging": refused only when no broker can ever be told. */
  async pause(platformId) {
    const cannot = this.config.problem
      ? this.started && T.problem(this.config.problem)
      : this.started && !this.boxOf(platformId) && CMD.notConfigured;
    if (cannot) {
      this.note(platformId, cannot);
      throw new Error(cannot.en);
    }
    const outcome = await this.commands.pause(platformId);
    if (outcome === OUTCOME.KEPT || outcome === OUTCOME.SENT || outcome === OUTCOME.REFUSED) {
      this.note(platformId, CMD.outcome('pause', outcome));
    }
    if (outcome === OUTCOME.KEPT || outcome === OUTCOME.EXPIRED) {
      throw new Error(CMD.outcome('pause', outcome).en);
    }
  }

  commandEnded(platformId, kind, outcome) {
    this.logger.info(`Command "${kind}": ${outcome}`);
    this.note(platformId, CMD.outcome(kind, outcome));
  }

  note(platformId, text) {
    if (text) {
      this.notes.set(platformId, { text, at: this.monotonic() });
    } else {
      this.notes.delete(platformId);
    }
    this.updateStatus().catch(() => {});
  }

  // --- Devices -----------------------------------------------------------------------

  /** The devices of Gladys, read again (their features and last values). */
  async refreshDevices() {
    await this.gladys.getDevices?.().catch(() => undefined);
    this.refreshCreated();
  }

  refreshCreated() {
    this.gladysFeatures = new Map();
    for (const device of this.gladys.devices ?? []) {
      for (const feature of device.features ?? []) {
        if (typeof feature.external_id === 'string') {
          this.gladysFeatures.set(feature.external_id, feature);
        }
      }
    }
  }

  scheduleRebuild() {
    this.later('rebuild', TIMINGS.discoveryDebounce, () => this.rebuild());
  }

  /** The cables as Gladys devices (Discovery), then the status and the badges. */
  async rebuild({ force = false } = {}) {
    const devices = [...this.boxes.values()].flatMap((box) =>
      [...box.ports].sort().map((port) =>
        buildDevice(this.gladys, {
          id: box.id,
          base: box.base,
          port,
          metered: new Set(Object.keys(METERED).filter((role) => this.isMetered(box, role))),
          commands: this.config.allowCommands,
          maxCurrent: this.config.maxCurrent,
          language: this.config.language,
        }),
      ),
    );
    const list = this.keepCreatedFeatures(devices);
    const json = JSON.stringify(list);
    if (force || json !== this.publishedDevices) {
      this.publishedDevices = json;
      await this.gladys
        .publishDiscoveredDevices(list)
        .catch((err) => this.logger.warn(`Publishing the devices failed: ${err.message}`));
    }
    await this.updateStatus();
    await this.publishAllTransports();
  }

  /**
   * A device the user created never loses a feature (the core would show
   * "Update" and drop its history): the features of the created device that
   * the new build lacks are kept as they are.
   */
  keepCreatedFeatures(devices) {
    const created = new Map((this.gladys.devices ?? []).map((d) => [d.external_id, d]));
    return devices.map((device) => {
      const old = created.get(device.external_id);
      if (!old) {
        return device;
      }
      const ids = new Set(device.features.map((f) => f.external_id));
      const kept = (old.features ?? [])
        .filter((f) => typeof f.external_id === 'string' && !ids.has(f.external_id))
        .map((f) => {
          const copy = {};
          for (const key of [
            'name',
            'external_id',
            'category',
            'type',
            'unit',
            'min',
            'max',
            'read_only',
            'has_feedback',
            'keep_history',
            'supported_options',
          ]) {
            if (f[key] !== undefined && f[key] !== null) {
              copy[key] = f[key];
            }
          }
          return copy;
        });
      return kept.length === 0 ? device : { ...device, features: [...device.features, ...kept] };
    });
  }

  /**
   * The user created (or updated) a device: the values of a wallbox known to
   * be there are sent, dated: received before, they start no scene.
   */
  async deviceCreated(device) {
    this.refreshCreated();
    if (!this.isOurs(device)) {
      return;
    }
    this.transports.delete(device.external_id);
    const target = this.boxOf(device.external_id.split(':').at(-1));
    if (target) {
      const only = new Set((device.features ?? []).map((f) => f?.external_id));
      for (const key of target.box.values.keys()) {
        const [port, field] = key.split(':');
        if (Number(port) === target.port) {
          this.publishField(target.box, target.port, field, { dated: true, only });
        }
      }
    }
    await this.publishAllTransports().catch(() => {});
  }

  async deviceDeleted(device) {
    this.refreshCreated();
    if (typeof device?.external_id === 'string') {
      this.transports.delete(device.external_id);
      this.publisher.forget(device.external_id);
    }
  }

  isOurs(device) {
    return (
      typeof device?.external_id === 'string' &&
      device.external_id.startsWith(this.gladys.externalId(`${DEVICE_TYPE}:`))
    );
  }

  /** Gladys asks for the devices: the list now. */
  async scan() {
    await this.rebuild({ force: true });
  }

  // --- Transport badge -------------------------------------------------------------------

  async publishAllTransports() {
    const online = new Set(
      [...this.boxes.values()]
        .filter((box) => box.liveAt !== undefined && this.client?.connected)
        .flatMap((box) => [...box.ports].map((port) => portId(box.id, port)))
        .map((id) => this.gladys.externalIds(DEVICE_TYPE, id).device),
    );
    const entries = [];
    for (const device of this.gladys.devices ?? []) {
      const id = device.external_id;
      if (!this.isOurs(device)) {
        continue;
      }
      const transport = online.has(id) ? DEVICE_TRANSPORTS.LOCAL : DEVICE_TRANSPORTS.UNREACHABLE;
      if (this.transports.get(id) !== transport) {
        this.transports.set(id, transport);
        entries.push({ external_id: id, transport });
      }
    }
    for (let i = 0; i < entries.length; i += 100) {
      await this.gladys
        .publishTransports(entries.slice(i, i + 100))
        .catch((err) => this.logger.warn(`Transport badges failed: ${err.message}`));
    }
  }

  // --- The buttons of the configuration --------------------------------------------------

  /** "Accept the held index", two presses. */
  acceptIndex() {
    const result = this.meters.press();
    if (result.confirm) {
      return result.confirm.length === 0 ? ACCEPT.nothing : ACCEPT.confirm(result.confirm);
    }
    // The index already read, now accepted (the next change would come later).
    for (const box of this.boxes.values()) {
      for (const port of box.ports) {
        this.publishField(box, port, 'totalEnergy');
      }
    }
    return ACCEPT.done(result.accepted, result.skipped);
  }

  async testConnection() {
    // The cooldown first: a burst of clicks never reaches the broker either.
    const mono = this.monotonic();
    if (this.lastTest !== undefined && mono - this.lastTest < TIMINGS.testCooldown) {
      return TEST.tooSoon;
    }
    this.lastTest = mono;
    // The saved configuration as it is now (never an older copy).
    const raw = await this.gladys.getConfig().catch(() => this.rawConfig ?? {});
    const config = normalizeConfig(raw);
    if (config.problem) {
      return T.problem(config.problem);
    }
    const answer = await this.probe(config);
    if (
      answer.reached &&
      (this.refusedKey !== undefined ||
        this.memory?.pause.failures > 0 ||
        this.pauseDue > this.monotonic())
    ) {
      // The credentials work again: the integration reconnects.
      await this.forgetFailures();
      await this.start(raw);
    } else if (
      answer.refused &&
      !this.client?.connected &&
      credentialsKey(config) === this.credKey
    ) {
      // A clear refusal: the main connection does not send them once more.
      await this.onRefused(answer.refused);
    }
    return answer.text;
  }

  /** A second, short connection: { text, reached, refused }. */
  probe(config) {
    const { promise, resolve } = Promise.withResolvers();
    let probe;
    let timer;
    let done = false;
    let protocolVersion = this.protocolVersion;
    /** base topic -> it published something now (not only kept by the broker) */
    const seen = new Map();
    const topics = new Map(config.bases.flatMap((base) => [...topicsOf(base)]));
    const drop = () => {
      probe?.removeAllListeners?.();
      probe?.on?.('error', () => {});
      probe?.end(true);
    };
    const finish = (result) => {
      if (!done) {
        done = true;
        this.timers.clearTimeout(timer);
        drop();
        resolve(result);
      }
    };
    const listened = () => {
      const live = [...seen.values()].filter(Boolean).length;
      const total = config.bases.length;
      finish({
        text: seen.size > 0 ? TEST.ok(seen.size, total, live) : TEST.none(total),
        reached: true,
      });
    };
    const open = () => {
      try {
        probe = this.connect(config, { protocolVersion });
      } catch (err) {
        finish({ text: TEST.failed(errorReason(err)) });
        return;
      }
      probe.on('error', (err) => {
        if (isProtocolRefusal(err) && protocolVersion === 5) {
          protocolVersion = 4;
          drop();
          open();
          return;
        }
        const reason = errorReason(err);
        finish(
          isRefusal(err)
            ? { text: TEST.refused(reason), refused: reason }
            : { text: TEST.failed(reason) },
        );
      });
      // Closed without a word: answered now, the credentials are not sent a second time.
      probe.on('close', () => finish({ text: TEST.failed('the broker closed the connection') }));
      probe.on('message', (topic, payload, packet) => {
        const info = topics.get(topic);
        if (info?.spec && payload?.length > 0) {
          seen.set(info.base, (seen.get(info.base) ?? false) || packet?.retain !== true);
        }
      });
      probe.on('connect', () => {
        this.timers.clearTimeout(timer);
        timer = this.timers.setTimeout(listened, TIMINGS.testListen);
        probe.subscribe([...topics.keys()], { qos: 0 });
      });
    };
    timer = this.timers.setTimeout(
      () => finish({ text: TEST.failed('timeout') }),
      TIMINGS.connectTimeout + 1000,
    );
    open();
    return promise;
  }
}
