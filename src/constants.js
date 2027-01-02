// -----------------------------------------------------------------------------
// Keys shared with the manifest (frozen: users store them in their scenes and
// configuration), the facts of the Prism MQTT protocol, limits and timings.
//
// The protocol facts (topics, values, commands) come from `pysillaprism` 0.2.1
// (MIT) and from the Silla Prism integration of the Home Assistant core
// (Apache-2.0), see THIRD_PARTY_NOTICES.md. Never checked on a real wallbox.
// -----------------------------------------------------------------------------

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;

/** Manifest `actions` keys. */
export const ACTIONS = {
  TEST: 'test_connection',
  ACCEPT_INDEX: 'accept_held_index',
};

/** The `type` part of the external ids: ext:<selector>:prism:<id> (forever). */
export const DEVICE_TYPE = 'prism';

/** The base topic a Prism ships with. */
export const DEFAULT_BASE_TOPIC = 'prism';

/** Charging ports: 1 on every Prism, 2 is the second cable of a Prism DUO. */
export const PORTS = [1, 2];

/** `<port>/state`. */
export const STATE = { IDLE: 1, WAITING: 2, CHARGING: 3, PAUSED: 4 };

/** `<port>/mode`; AUTOLIMIT (7) is only reported: paused by the load balancing. */
export const MODE = { SOLAR: 1, NORMAL: 2, PAUSE: 3, AUTOLIMIT: 7 };

/** The text of each mode (feature `mode`) and the values of the mode command. */
export const MODE_TEXT = {
  [MODE.SOLAR]: 'solar',
  [MODE.NORMAL]: 'normal',
  [MODE.PAUSE]: 'pause',
  [MODE.AUTOLIMIT]: 'autolimit-pause',
};
export const SETTABLE_MODES = { solar: MODE.SOLAR, normal: MODE.NORMAL, pause: MODE.PAUSE };

/** The only two commands ever published, under `<base>/<port>/command/`. */
export const COMMAND = { MODE: 'set_mode', CURRENT: 'set_current_user' };

/** The charging current a Prism accepts from `set_current_user` (A, whole). */
export const CURRENT = { min: 6, max: 32, defaultMax: 16 };

export const LIMITS = {
  /** Gladys accepts 300 states per minute: a margin for the other paths. */
  statesPerMinute: 250,
  /** The largest MQTT packet accepted from the broker (Prism values are a few bytes). */
  packetBytes: 64 * 1024,
  /** A payload read as a value. */
  payloadBytes: 1024,
  /** Wallboxes (base topics) followed at once. */
  wallboxes: 5,
  /** A base topic typed in the configuration. */
  baseTopic: 100,
};

/** The index guard (src/guard.js): the most one cable may draw, and its slack. */
export const INDEX_MAX_KW = 25;
export const INDEX_SLACK_KWH = 0.05;

export const TIMINGS = {
  /** Broker connection timeout. */
  connectTimeout: 10 * SECOND,
  /** Delay between two reconnection attempts to an unreachable broker. */
  reconnectPeriod: 10 * SECOND,
  /** ...and this often after a few failed attempts in a row. */
  reconnectSlow: MINUTE,
  /** The pending states are sent at this pace. */
  flushInterval: SECOND,
  /** A measurement (power, voltage...) is sent at most this often per feature. */
  measurementInterval: 10 * SECOND,
  /** An unchanged value published again is re-sent after this long. */
  stateHeartbeat: 30 * MINUTE,
  /** A value that waited longer than this for Gladys is sent with its date. */
  lateAfter: MINUTE,
  /**
   * A wallbox speaks again: the values the broker kept for it are sent after this
   * long only, those it publishes at its return replacing them.
   */
  releaseAfter: 5 * SECOND,
  /** A new wallbox or cable is published to Discovery after this pause. */
  discoveryDebounce: 2 * SECOND,
  /** Nothing from a Prism this long after the subscription: the status says so. */
  noDataAfter: 30 * SECOND,
  /**
   * Silence before a wallbox is no longer said to be reachable. With a vehicle
   * connected it publishes the session time about once a minute; without one it
   * only publishes what changes (voltage, temperature, grid).
   */
  liveForConnected: 10 * MINUTE,
  liveForIdle: HOUR,
  /** The silent wallboxes are looked for (and /data saved again) this often. */
  tick: MINUTE,
  /** /data may take this long to answer; past it, tried again after `storeRetry`. */
  storeTimeout: 5 * SECOND,
  storeRetry: 10 * SECOND,
  /** How long the connection test listens. */
  testListen: 10 * SECOND,
  /** Two connection tests at least this far apart. */
  testCooldown: 10 * SECOND,
  /**
   * A broker closing (or leaving unanswered) the connection twice in a row
   * once it received the credentials, without refusing them: the next tries
   * (the last one repeats). A clear refusal has no next try at all.
   */
  unansweredRetry: [15 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR],
  /** The configuration could not be read from Gladys: next tries (the last one repeats). */
  configRetry: [5 * SECOND, 15 * SECOND, MINUTE, 5 * MINUTE],

  /** A command answers Gladys within this (the core waits 5 s). */
  answer: 3200,
  /** ...and then, for a pause, once Gladys has its result, this long at most. */
  answerShown: SECOND,
  /** A pause is published this many times at most, whatever happens... */
  pauseTries: 4,
  /** ...the last ones of them being kept for a wallbox that is heard. */
  pauseTriesKept: 2,
  /** An unconfirmed pause is published again (or given up) this long after each try. */
  pauseRetry: [5 * SECOND, 10 * SECOND, 15 * SECOND],
  /** A pause not confirmed is kept this long, in memory. */
  pauseKept: 10 * MINUTE,
  /** The broker must answer a ping within this, else the connection is dead. */
  pong: SECOND,
  /**
   * While a pause waits: how long a broker may take to accept a connection, or to
   * answer the first ping on it. Longer after each failure, the last one repeating.
   */
  patience: [4 * SECOND, 8 * SECOND, 10 * SECOND],
  /**
   * The values kept by the broker (after a connection), or the rest of what a
   * wallbox publishes at its return, are waited for this long before a pause.
   */
  settle: SECOND,
  /** While a pause waits for a connection: a try this often. */
  hurryPeriod: SECOND,
  /** Another mode read this soon after the pause left was on its way before it. */
  crossing: 2 * SECOND,
  /** Our own mode command without an answer may still be applied this long. */
  commandEcho: 10 * SECOND,
  /** A dead connection cut by a mode or a current: the next ones at least this far apart. */
  wakeCooldown: 5 * SECOND,
  /** The broker drops a mode or current command it could not deliver by then (MQTT 5, seconds). */
  commandExpiry: 5,
  /** The result of the last command stays in the status this long. */
  noteFor: HOUR,

  /** Second press of "Accept the held index": from 3 s to 5 minutes after the first. */
  acceptAfter: 3 * SECOND,
  acceptWithin: 5 * MINUTE,
};
