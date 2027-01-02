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
//     every change, the values held are then its current ones: sent 5 s later,
//     unless it published others meanwhile;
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
//   - broker unreachable: mqtt.js tries again every 10 s, then every minute; while
//     a pause waits, `hurry` tries every second (never refused credentials);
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
  PORTS,
  SETTABLE_MODES,
  STATE,
  TIMINGS,
} from './constants.js';
import { ACCEPT, CMD, T, TEST, age, withText } from './i18n.js';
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
import { Recall } from './recall.js';
import { fileStore, normalizeMemory, serializeMemory, unansweredWait } from './store.js';

/** What the "pause request" of a device says (texts kept by the scenes: frozen). */
const REQUEST = {
  [OUTCOME.KEPT]: 'waiting',
  [OUTCOME.SENT]: 'sent',
  [OUTCOME.RETRIED]: 'sent',
  [OUTCOME.DONE]: 'done',
  [OUTCOME.UNCONFIRMED]: 'unconfirmed',
  [OUTCOME.EXPIRED]: 'expired',
  [OUTCOME.REFUSED]: 'refused',
  [OUTCOME.OVERTAKEN]: 'cancelled',
  [OUTCOME.DROPPED]: 'cancelled',
};
/** A request in progress when the integration stopped: it was in memory only. */
const INTERRUPTED = { waiting: 'expired', sent: 'unconfirmed' };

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
    /**
     * The attempt to connect in progress, or the last one (monotonic); `knocking`:
     * the machine of the broker gave no sign yet.
     */
    this.attempt = { at: -Infinity, over: true, knocking: false };
    /** Quick tries given up while the broker was answering, since the last connection. */
    this.slowTries = 0;
    this.hurriedAt = -Infinity;
    this.quickTries = false;
    this.cutAt = -Infinity;
    /** The pings of this connection, answered in order; `risky`: see `send`. */
    this.pings = { sent: 0, answered: 0, risky: undefined };
    this.probes = new Set();
    this.unreadable = false;
    this.configTries = 0;
    this.setWallboxes([]);
    this.gladysFeatures = new Map();
    this.lastStatus = undefined;
    this.lastStatusArgs = undefined;
    /** [connected, message] shown now, without the notes of the commands. */
    this.shownStatus = undefined;
    this.publishedDevices = undefined;
    /** deviceId -> transport key last published */
    this.transports = new Map();
    /** "<platform id>:<kind>" -> { text, at (monotonic), lasting }: the commands, for the status */
    this.notes = new Map();
    /** platform id -> { text (REQUEST), sending }: the last pause, for its device */
    this.requests = new Map();
    this.timersById = {};
    this.warned = new Set();
    this.lastTest = undefined;
    this.publisher = new StatePublisher({
      gladys,
      logger,
      monotonic,
      timers,
      isCurrent: (featureId) => this.isCurrent(featureId),
    });
    this.meters = new Meters({ now, monotonic });
    this.commands = new Commands({
      monotonic,
      timers,
      link: {
        send: (...args) => this.send(...args),
        probe: (ms) => this.probeBroker(ms),
        cut: () => this.cut(),
        hurry: () => this.hurry(),
        shown: (id, field) => this.shown(id, field),
        maybe: (id, field) => this.recallOf(id)?.maybe(field) ?? [],
        news: (id, field) => this.recallOf(id)?.news(field),
        settled: (id) => this.recallOf(id)?.complete,
        progress: (id, outcome, answered) => this.pauseNoted(id, outcome, { noted: answered }),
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
        /** The values kept by the broker count as its current ones. */
        released: false,
        /** port -> what tells if a mode or a state kept by the broker is newer */
        recalls: new Map(PORTS.map((port) => [port, new Recall()])),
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

  /** `promise`, or false after `ms`: a slow disk, or a slow Gladys, never holds the rest. */
  async bounded(promise, ms = TIMINGS.storeTimeout) {
    let timer;
    const answer = await Promise.race([
      promise,
      new Promise((resolve) => {
        timer = this.timers.setTimeout(() => resolve(false), ms);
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
    const { fresh, meters, ...memory } = normalizeMemory(raw, this.now());
    this.memory = memory;
    const left = memory.pause.until - this.now();
    this.pauseDue = left > 0 ? this.monotonic() + left : 0;
    this.meters.load(meters);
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
    this.endInterrupted();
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
    this.commands.keepOnly((id) => Boolean(this.config.problem) || this.boxOf(id));
    this.publishRequests();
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
    if (wait > 0 && this.hasCredentials() && !this.commands.wanted()) {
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
    // Those Gladys did not take; and the notes that are over.
    this.publishAllTransports().catch(() => {});
    const { size } = this.notes;
    if (this.currentNotes().length < size) {
      this.updateStatus().catch(() => {});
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
   * A pause waits for a connection: one now, then a try every second until it is
   * there, in place of the usual pace. An attempt without any answer is given up
   * after 4 s: the next one gets through as soon as the network is back. A broker that
   * is there but slow gets longer each time (TIMINGS.patience), else the pause would
   * itself prevent the connection. Never with credentials the broker refused.
   */
  hurry() {
    this.timers.clearTimeout(this.timersById.hurry);
    this.timersById.hurry = undefined;
    if (
      this.stopped ||
      !this.started ||
      this.config.problem ||
      this.client?.connected ||
      !this.commands.wanted()
    ) {
      return;
    }
    const credentials = credentialsKey(this.config);
    if (credentials === this.refusedKey) {
      return;
    }
    const now = this.monotonic();
    const { at, over, knocking } = this.attempt;
    const step = knocking ? 0 : Math.min(this.slowTries, TIMINGS.patience.length - 1);
    const due = over
      ? now - this.hurriedAt >= TIMINGS.hurryPeriod
      : now - at >= TIMINGS.patience[step];
    if (!this.client || due) {
      if (this.client && !over && !knocking) {
        this.slowTries += 1;
      }
      this.hurriedAt = now;
      for (const name of ['pause', 'reconnect']) {
        this.timers.clearTimeout(this.timersById[name]);
        this.timersById[name] = undefined;
      }
      this.credKey = credentials;
      this.endClient();
      this.connectNow().catch((err) => this.logger.error(`Connection: ${err.message}`));
      return;
    }
    this.later('hurry', TIMINGS.hurryPeriod, () => this.hurry());
  }

  /**
   * The connection is dead, or holds a command said unconfirmed: reset at once,
   * always; only the next one may wait (TIMINGS.wakeCooldown).
   */
  cut() {
    this.endClient({ reset: true });
    if (this.stopped || this.client) {
      // A pause already asked for a new one.
      return;
    }
    this.setStatus(false, T.lost);
    const wait = Math.max(0, this.cutAt + TIMINGS.wakeCooldown - this.monotonic());
    this.cutAt = this.monotonic() + wait;
    this.later('reconnect', wait, () => this.connectNow());
  }

  /**
   * Does the broker still answer? The PINGRESP to a PINGREQ sent now: 'ok', it
   * has all that was written before; 'dead', none within `ms`; 'gone', the
   * connection ended meanwhile. Nothing else counts: a broker may still send
   * what it no longer receives.
   */
  probeBroker(ms) {
    if (!this.client?.connected) {
      return Promise.resolve('gone');
    }
    this.client.sendPing();
    return new Promise((resolve) => {
      const probe = {
        ping: this.pings.sent,
        end: (answer) => {
          this.timers.clearTimeout(probe.timer);
          this.probes.delete(probe);
          resolve(answer);
        },
      };
      probe.timer = this.timers.setTimeout(() => probe.end('dead'), ms);
      this.probes.add(probe);
    });
  }

  onPingAnswer(client) {
    this.pings.answered += 1;
    if (this.pings.answered >= this.pings.risky) {
      this.pings.risky = undefined;
      client.stream.abortive = false;
    }
    for (const probe of [...this.probes]) {
      if (probe.ping <= this.pings.answered) {
        probe.end('ok');
      }
    }
  }

  /** The connection is over, or another one starts. */
  forgetPings() {
    this.pings = { sent: 0, answered: 0, risky: undefined };
    for (const probe of [...this.probes]) {
      probe.end('gone');
    }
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
        this.attempt = { at: this.monotonic(), over: false, knocking: false };
      },
      onKnock: (knocking) => {
        this.attempt.knocking = knocking;
      },
      onOpen: () => {
        opened = true;
        pending = UNANSWERED;
      },
    };
    let client;
    this.attempt = { at: this.monotonic(), over: false, knocking: false };
    this.forgetPings();
    if (this.commands.wanted()) {
      this.later('hurry', TIMINGS.hurryPeriod, () => this.hurry());
    }
    try {
      client = this.connect(this.config, { protocolVersion: this.protocolVersion, ...hooks });
    } catch (err) {
      this.lastError = errorReason(err);
      this.attempt.over = true;
      await this.setStatus(false, T.unreachable(this.lastError, this.nextTry()));
      return;
    }
    this.client = client;
    const quick = this.commands.wanted();
    if (!quick || !this.quickTries) {
      // Not waited for: a slow Gladys never holds a connection. Said at the first
      // only of the quick tries of a pause.
      this.setStatus(false, T.connecting);
    }
    this.quickTries = quick;
    const current = () => generation === this.generation && this.client === client;
    // The reconnection pace: 10 s, then 60 s after RECONNECT_SLOW_AFTER failed
    // attempts in a row (a wrong address, a broker down for the night).
    let fastPeriod = client.options?.reconnectPeriod;
    this.retryPeriod = fastPeriod ?? TIMINGS.reconnectPeriod;
    client.on('packetsend', (packet) => {
      if (packet?.cmd === 'pingreq' && current()) {
        this.pings.sent += 1;
      }
    });
    client.on('packetreceive', (packet) => {
      if (packet?.cmd === 'pingresp' && current()) {
        this.onPingAnswer(client);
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
        this.slowTries = 0;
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
      this.setStatus(false, T.unreachable(reason, this.nextTry()));
    });
    client.on('close', () => {
      if (!current()) {
        return;
      }
      this.attempt.over = true;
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
          this.lastError ? T.unreachable(this.lastError, this.nextTry()) : T.lost,
        );
      }
    });
  }

  /** When the next connection is tried, for the status. */
  nextTry() {
    return age(this.commands.wanted() ? TIMINGS.hurryPeriod : this.retryPeriod);
  }

  /** The broker is gone: nothing read before is known to be current any more. */
  connectionLost() {
    this.wasConnected = false;
    this.timers.clearTimeout(this.timersById.noData);
    this.timersById.noData = undefined;
    this.forgetPings();
    this.goOffline([...this.boxes.values()]);
    for (const box of this.boxes.values()) {
      for (const recall of box.recalls.values()) {
        recall.lost();
      }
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
    this.warnOnce(`broker:${reason}`, `MQTT broker: ${reason}`);
    if (!this.commands.wanted()) {
      // Not counted while a pause waits (10 minutes at most): tried every
      // second, never spaced.
      this.unanswered += 1;
    }
    if (!this.hasCredentials() || this.unanswered < 2) {
      await this.setStatus(false, T.unreachable(reason, this.nextTry()));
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
    // A pause that loses its connection here waits for the one of the new start.
    this.started = false;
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
    this.endClient();
    this.commands.stop();
    if (unsaved) {
      await this.saveMemory();
    }
  }

  /**
   * `remember: false`: a passing status, not the one sent again after a
   * reconnection. The notes of the commands are added to every status: a pause
   * that waits or was given up is said without a broker too.
   */
  async setStatus(connected, base, { force = false, remember = true } = {}) {
    this.shownStatus = [connected, base];
    const message = this.currentNotes().reduce(withText, base);
    const key = JSON.stringify([connected, message ?? null]);
    if (!force && key === this.lastStatus) {
      return;
    }
    this.lastStatus = key;
    if (remember) {
      this.lastStatusArgs = [connected, base];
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
    this.unreadable = false;
    this.client.subscribe([...this.topics.keys()], { qos: 0 }, (err) => {
      if (err) {
        this.logger.warn(`Subscription failed (${err.code ?? 'refused by the broker'})`);
      }
      if (err?.code >= 128 && generation === this.generation) {
        // The access rules of the broker, not the wallbox.
        this.unreadable = true;
        this.updateStatus().catch(() => {});
      }
    });
    // After the subscription: what the broker kept is read first.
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
    if (this.started && this.config.problem) {
      return this.setStatus(false, T.problem(this.config.problem));
    }
    if (!this.client?.connected) {
      // The same status, with the notes of now.
      const remember =
        this.shownStatus === undefined || this.shownStatus[1] === this.lastStatusArgs?.[1];
      return this.shownStatus && this.setStatus(...this.shownStatus, { remember });
    }
    const seen = [...this.boxes.values()].filter((box) => box.values.size > 0);
    const notes = {
      protocol3: this.protocolVersion !== 5,
      dataUnread: !this.memory,
      held: this.meters.held(),
    };
    if (seen.length === 0 && this.unreadable) {
      return this.setStatus(false, T.unreadable(notes));
    }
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
    for (const [key, note] of this.notes) {
      if (now - note.at >= TIMINGS.noteFor) {
        this.notes.delete(key);
      }
    }
    return [...this.notes.values()].map((note) => note.text);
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
      // A retained result is the answer to an old command; without a command of
      // ours in progress, it is not for us (or a retained one being erased).
      const ids = PORTS.map((number) => portId(info.box.id, number));
      if (live && this.commands.expects(ids, info.command)) {
        this.heard(info.box);
        this.commands.sign(ids, { answer: true });
        this.commands.result(ids, info.command, info.ok);
      }
      return;
    }
    const { box, port, spec } = info;
    const [field] = spec;
    const raw = payloadText(payload);
    if (raw === '') {
      // A retained message being erased, by anyone: no sign of the wallbox.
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
    if (Recall.reads(field)) {
      box.recalls.get(port).read(field, value, live);
    }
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
    if (live) {
      this.heard(box);
      this.commands.sign(PORTS.map((number) => portId(box.id, number)));
    }
    this.publishField(box, port, field);
    if (live) {
      this.commands.value(portId(box.id, port), field, value);
    }
  }

  /**
   * The wallbox is there. At its return, what the broker kept for it is held a
   * little longer: it is about to publish what changed meanwhile.
   */
  heard(box) {
    const back = box.liveAt === undefined;
    box.liveAt = this.monotonic();
    if (!back) {
      return;
    }
    this.later(`release:${box.id}`, TIMINGS.releaseAfter, () => {
      if (box.liveAt !== undefined) {
        box.released = true;
        this.publishBox(box);
      }
    });
    this.updateStatus().catch(() => {});
    this.publishAllTransports().catch(() => {});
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
      box.released = false;
    }
    if (gone.length > 0) {
      this.updateStatus().catch(() => {});
      this.publishAllTransports().catch(() => {});
    }
  }

  /** The values the broker kept (those published live already left). */
  publishBox(box) {
    for (const [key, entry] of box.values) {
      if (!entry.live) {
        const [port, field] = key.split(':');
        this.publishField(box, Number(port), field);
      }
    }
  }

  /** The texts of a wallbox that is gone are out of date; the pause request is ours. */
  isCurrent(featureId) {
    const feature = parseFeatureId(this.gladys, featureId);
    return (
      feature?.role === ROLE.PAUSE_REQUEST ||
      (feature && this.boxOf(feature.platformId)?.box.liveAt !== undefined)
    );
  }

  /** One value of a wallbox known to be there, to the features the user created. */
  publishField(box, port, field, { dated = false, only } = {}) {
    const entry = box.values.get(`${port}:${field}`);
    if (!entry || box.liveAt === undefined || !(entry.live || box.released)) {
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

  /** What is known of the mode and the state of that cable, and of their age. */
  recallOf(platformId) {
    const target = this.boxOf(platformId);
    return target?.box.recalls.get(target.port);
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
    // Until the broker answers the next ping, a mode or a current is thrown away
    // with the connection, whatever closes it. A pause is delivered if it can be.
    const risky = value !== MODE.PAUSE || command !== COMMAND.MODE;
    client.stream.abortive = risky;
    this.pings.risky = risky ? this.pings.sent + 1 : undefined;
    return true;
  }

  /** A command of Gladys. An error is thrown unless the wallbox confirmed it. */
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
    const refuse = (reason) => {
      const text = CMD.about(kind, reason);
      this.note(platformId, kind, text);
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
    if (!this.boxOf(platformId)) {
      refuse(CMD.notConfigured);
    }
    if (kind === 'mode') {
      // Chosen after the pause, even if it cannot leave: the pause is given up.
      this.commands.cancel(platformId);
    }
    if (this.commands.busy(platformId, kind)) {
      refuse(CMD.busy);
    }
    if (!this.client?.connected || this.boxOf(platformId).box.liveAt === undefined) {
      refuse(CMD.unreachable);
    }
    const outcome = await this.commands.set(platformId, kind, wanted);
    if (outcome !== OUTCOME.DONE) {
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
      const text = CMD.about('pause', cannot);
      this.note(platformId, 'pause', text);
      // Not the result of an earlier one.
      await this.shownToGladys(this.request(platformId, REQUEST[OUTCOME.EXPIRED]));
      throw new Error(text.en);
    }
    // Published on the broker first, then said on the device.
    const running = this.commands.pause(platformId);
    this.request(platformId, REQUEST[OUTCOME.KEPT]);
    const outcome = await running;
    // A scene may read the device as soon as Gladys is answered.
    await this.shownToGladys(this.request(platformId, REQUEST[outcome]));
    if (outcome !== OUTCOME.DONE) {
      throw new Error(CMD.outcome('pause', outcome).en);
    }
  }

  /** Waits for `sending`, a slow Gladys for a second at most. */
  async shownToGladys(sending) {
    if (!this.stopped) {
      await this.bounded(sending, TIMINGS.answerShown);
    }
  }

  commandEnded(platformId, kind, outcome) {
    this.logger.info(`Command "${kind}": ${outcome}`);
    if (kind === 'pause') {
      this.pauseNoted(platformId, outcome);
    } else {
      this.note(platformId, kind, CMD.outcome(kind, outcome));
    }
    if (outcome === OUTCOME.DONE && kind !== 'current') {
      // The pause is a mode: the last one confirmed replaces what was said of the other.
      this.note(platformId, kind === 'pause' ? 'mode' : 'pause', undefined);
    }
  }

  /** Where the pause of a cable stands: on its device and, once Gladys was answered, in the status. */
  pauseNoted(platformId, outcome, { noted = true } = {}) {
    if (noted) {
      this.note(platformId, 'pause', CMD.outcome('pause', outcome));
    }
    this.request(platformId, REQUEST[outcome]);
  }

  /** The "pause request" of a device, sent now; the same one again is not sent. */
  request(platformId, text) {
    const shown = this.requests.get(platformId);
    if (shown?.text === text) {
      return shown.sending;
    }
    const featureId = this.featureId(platformId, ROLE.PAUSE_REQUEST);
    const sending = this.gladysFeatures.has(featureId)
      ? this.publisher.now(featureId, { text })
      : Promise.resolve();
    this.requests.set(platformId, { text, sending });
    return sending;
  }

  /** The state of the pauses, on the devices created: said without a broker too. */
  publishRequests(only) {
    for (const [platformId, { text }] of this.requests) {
      const featureId = this.featureId(platformId, ROLE.PAUSE_REQUEST);
      if ((only === undefined || only === platformId) && this.gladysFeatures.has(featureId)) {
        this.publisher.push(featureId, { text });
      }
    }
  }

  /** The pauses in progress when the integration stopped are over: said on their device. */
  endInterrupted() {
    for (const [featureId, feature] of this.gladysFeatures) {
      const parsed = parseFeatureId(this.gladys, featureId);
      const over = INTERRUPTED[feature.last_value_string];
      if (over && parsed?.role === ROLE.PAUSE_REQUEST && !this.requests.has(parsed.platformId)) {
        this.requests.set(parsed.platformId, { text: over });
      }
    }
    this.publishRequests();
  }

  /** What the status says of the last command of that kind (undefined: nothing). */
  note(platformId, kind, text) {
    const key = `${platformId}:${kind}`;
    this.notes.delete(key);
    if (text) {
      const box = [...this.boxes.keys()].indexOf(parsePortId(platformId).id) + 1;
      const { port } = parsePortId(platformId);
      this.notes.set(key, {
        text: CMD.on(text, this.boxes.size > 1 ? box : 0, port),
        at: this.monotonic(),
      });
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
      this.publishRequests(device.external_id.split(':').at(-1));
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
      await this.gladys.publishTransports(entries.slice(i, i + 100)).catch((err) => {
        // Not taken: sent again by the next `tick`.
        for (const { external_id: id } of entries.slice(i, i + 100)) {
          this.transports.delete(id);
        }
        this.logger.warn(`Transport badges failed: ${err.message}`);
      });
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
