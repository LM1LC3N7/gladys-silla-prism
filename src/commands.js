// -----------------------------------------------------------------------------
// What is published to the wallbox: the pause (always), the mode and the
// current (option of the configuration, checked by src/app.js).
//
// MQTT only tells that the BROKER took a message (and QoS 0, used here, not
// even that): a command is confirmed by what the Prism publishes afterwards,
// its new value or `commandresult/<command>/success` with that value already
// in place. QoS 1 is not used: the client would publish the command again by
// itself after a reconnection, maybe minutes later.
//
// THE PAUSE (set_mode 3) protects: it never waits for the option, for /data,
// for a value read, for the wallbox to be seen, nor for another command (it
// ends the wait of the one in progress, already published before it).
//   - published, not confirmed: published again after 5, 15 and 30 s, then
//     given up, said in the status;
//   - never for a charge started since: another mode chosen after it, or the
//     vehicle unplugged, ends it; once the connection broke, it is published
//     again only within a minute of its first try;
//   - broker unreachable: kept (in /data too) for 10 minutes and published at
//     the connection, which is asked for at once.
//
// THE OTHERS are published once, never again by themselves, never kept. When
// the broker said nothing at all since, the connection is reset (src/mqtt.js):
// a dead network never delivers them later.
// -----------------------------------------------------------------------------

import { COMMAND, MODE, STATE, TIMINGS } from './constants.js';

/** How a command ended, or stands when Gladys must be answered. */
export const OUTCOME = {
  /** The wallbox shows it. */
  DONE: 'done',
  /** Published, nothing seen yet. */
  SENT: 'sent',
  /** Not published yet, kept (pause only). */
  KEPT: 'kept',
  /** The wallbox answered with an error. */
  REFUSED: 'refused',
  /** Nothing was published. */
  NOT_SENT: 'not_sent',
  /** Pause: given up after its last try. */
  UNCONFIRMED: 'unconfirmed',
  /** Pause: never left in time. */
  EXPIRED: 'expired',
  /** Another mode was chosen since, or the vehicle left. */
  OVERTAKEN: 'overtaken',
};

const KIND = {
  mode: { command: COMMAND.MODE, field: 'mode' },
  current: { command: COMMAND.CURRENT, field: 'userCurrent' },
};

export class Commands {
  /**
   * `link`: what src/app.js gives:
   *   send(id, command, value, { expires }) -> published? (synchronous)
   *   shown(id, field) -> the value the wallbox shows now, undefined when it is silent
   *   heardSince(mono) -> the broker sent something since
   *   wake({ reset }) -> a new connection, now
   *   keep() -> the pauses not published yet changed: /data
   *   ended(id, kind, outcome) -> for the status
   */
  constructor({ link, monotonic, now, timers }) {
    this.link = link;
    this.monotonic = monotonic;
    this.now = now;
    this.timers = timers;
    /** id -> the pause in progress */
    this.pauses = new Map();
    /** id -> the mode or current command waiting for its effect */
    this.waiting = new Map();
    /** id -> { value, at }: our last mode command, until the wallbox showed it */
    this.echo = new Map();
  }

  // --- Pause -------------------------------------------------------------------

  async pause(id, { requestedAt = this.monotonic(), wallAt = this.now() } = {}) {
    this.waiting.get(id)?.finish(OUTCOME.OVERTAKEN);
    this.clear(id);
    const { promise, resolve } = Promise.withResolvers();
    const pause = {
      id,
      requestedAt,
      wallAt,
      firstSentAt: undefined,
      sentAt: undefined,
      sends: 0,
      inFlight: false,
      refused: false,
      /** Our own mode command published just before: its value may still show first. */
      before: undefined,
      timer: undefined,
      resolve,
    };
    const echo = this.echo.get(id);
    if (echo && requestedAt - echo.at < TIMINGS.commandEcho) {
      pause.before = echo.value;
    }
    this.echo.delete(id);
    this.pauses.set(id, pause);
    if (!this.publishPause(pause)) {
      this.arm(pause, TIMINGS.pauseKept - (this.monotonic() - requestedAt), () =>
        this.end(pause, OUTCOME.EXPIRED),
      );
      this.link.keep();
      this.link.wake({ reset: false });
    }
    return this.answered(promise, () => {
      if (pause.sentAt === undefined) {
        return OUTCOME.KEPT;
      }
      // A Prism only publishes what changes: already paused, it stays silent.
      if (this.pauses.get(id) === pause && this.alreadyPaused(pause)) {
        this.end(pause, OUTCOME.DONE);
        return OUTCOME.DONE;
      }
      return pause.refused ? OUTCOME.REFUSED : OUTCOME.SENT;
    });
  }

  alreadyPaused(pause) {
    return pause.before === undefined && this.link.shown(pause.id, 'mode') === MODE.PAUSE;
  }

  /** False when it could not leave. */
  publishPause(pause) {
    if (!this.link.send(pause.id, COMMAND.MODE, MODE.PAUSE, {})) {
      return false;
    }
    const kept = pause.sentAt === undefined;
    pause.sentAt = this.monotonic();
    pause.firstSentAt ??= pause.sentAt;
    pause.inFlight = true;
    const wait = TIMINGS.pauseRetry[pause.sends] ?? TIMINGS.pauseLastCheck;
    pause.sends += 1;
    this.arm(pause, wait, () => this.checkPause(pause));
    if (kept) {
      this.link.keep();
    }
    return true;
  }

  /** Nothing showed the pause since the last try. */
  checkPause(pause) {
    // Our command before it had the time to show: what is shown now counts.
    pause.before = undefined;
    if (this.alreadyPaused(pause)) {
      this.end(pause, OUTCOME.DONE);
      return;
    }
    if (pause.sends > TIMINGS.pauseRetry.length) {
      this.end(pause, pause.refused ? OUTCOME.REFUSED : OUTCOME.UNCONFIRMED);
      return;
    }
    if (!this.link.heardSince(pause.sentAt)) {
      // Maybe a dead connection: published again on a new one (`connected`).
      this.awaitConnection(pause);
      this.link.wake({ reset: true });
      return;
    }
    if (!this.publishPause(pause)) {
      this.awaitConnection(pause);
    }
  }

  /** The connection broke after a try: again on the next one, within pauseRewrite. */
  awaitConnection(pause) {
    pause.inFlight = false;
    this.arm(pause, TIMINGS.pauseRewrite - (this.monotonic() - pause.firstSentAt), () =>
      this.end(pause, OUTCOME.UNCONFIRMED),
    );
  }

  /** Connected and subscribed: the pauses not published, or whose connection broke. */
  connected() {
    for (const pause of [...this.pauses.values()]) {
      if (!pause.inFlight) {
        this.publishPause(pause);
      }
    }
  }

  disconnected() {
    for (const pause of this.pauses.values()) {
      if (pause.inFlight) {
        this.awaitConnection(pause);
      }
    }
    for (const wait of [...this.waiting.values()]) {
      wait.finish(OUTCOME.SENT);
    }
  }

  /** Those of /data: id -> wall time of the press. Never in place of a newer one. */
  resume(stops) {
    for (const [id, wallAt] of Object.entries(stops)) {
      const age = this.now() - wallAt;
      if (!this.pauses.has(id) && age >= 0 && age < TIMINGS.pauseKept) {
        this.pause(id, { requestedAt: this.monotonic() - age, wallAt }).catch(() => {});
      }
    }
  }

  /** The pauses never published, for /data. */
  kept() {
    return Object.fromEntries(
      [...this.pauses.values()].filter((p) => p.sentAt === undefined).map((p) => [p.id, p.wallAt]),
    );
  }

  arm(pause, delay, fn) {
    this.timers.clearTimeout(pause.timer);
    pause.timer = this.timers.setTimeout(
      () => {
        if (this.pauses.get(pause.id) === pause) {
          fn();
        }
      },
      Math.max(0, delay),
    );
  }

  /** The pause in progress of this cable, if any, is forgotten (a newer press replaces it). */
  clear(id) {
    const pause = this.pauses.get(id);
    if (pause) {
      this.timers.clearTimeout(pause.timer);
      this.pauses.delete(id);
      pause.resolve(OUTCOME.SENT);
    }
  }

  end(pause, outcome) {
    const kept = pause.sentAt === undefined;
    this.timers.clearTimeout(pause.timer);
    this.pauses.delete(pause.id);
    pause.resolve(outcome);
    if (kept) {
      this.link.keep();
    }
    this.link.ended(pause.id, 'pause', outcome);
  }

  // --- Mode and current ----------------------------------------------------------

  /** `kind`: 'mode' | 'current'. Everything up to the publication is synchronous. */
  async set(id, kind, value) {
    const { command, field } = KIND[kind];
    const { promise, resolve } = Promise.withResolvers();
    const sentAt = this.monotonic();
    if (!this.link.send(id, command, value, { expires: TIMINGS.commandExpiry })) {
      return OUTCOME.NOT_SENT;
    }
    const wait = {
      field,
      command,
      value,
      finish: (outcome) => {
        if (this.waiting.get(id) === wait) {
          this.waiting.delete(id);
        }
        resolve(outcome);
      },
    };
    this.waiting.set(id, wait);
    if (kind === 'mode') {
      this.echo.set(id, { value, at: sentAt });
    }
    const outcome = await this.answered(promise, () => {
      const shown = this.link.shown(id, field) === value;
      wait.finish(shown ? OUTCOME.DONE : OUTCOME.SENT);
      if (!this.link.heardSince(sentAt)) {
        this.link.wake({ reset: true });
      }
      return shown ? OUTCOME.DONE : OUTCOME.SENT;
    });
    this.link.ended(id, kind, outcome);
    return outcome;
  }

  busy(id) {
    return this.pauses.has(id) ? 'pause' : this.waiting.has(id) ? 'command' : undefined;
  }

  // --- What the wallbox says ---------------------------------------------------------

  /** A value published now (never a retained one). */
  value(id, field, value) {
    const wait = this.waiting.get(id);
    if (wait?.field === field && wait.value === value) {
      wait.finish(OUTCOME.DONE);
    }
    if (field === 'mode' && this.echo.get(id)?.value === value) {
      this.echo.delete(id);
    }
    const pause = this.pauses.get(id);
    if (!pause || pause.sentAt === undefined) {
      return;
    }
    if (field === 'state' && value === STATE.IDLE) {
      this.end(pause, OUTCOME.OVERTAKEN);
      return;
    }
    if (field !== 'mode') {
      return;
    }
    if (value === MODE.PAUSE) {
      this.end(pause, OUTCOME.DONE);
    } else if (value === pause.before) {
      // Our own earlier command, applied before the pause.
      pause.before = undefined;
    } else if (
      (value === MODE.SOLAR || value === MODE.NORMAL) &&
      this.monotonic() - pause.sentAt >= TIMINGS.crossing
    ) {
      // Chosen since, on the wallbox or in its app: never fought.
      this.end(pause, OUTCOME.OVERTAKEN);
    }
  }

  /** `commandresult/<command>/...`: it names neither the cable nor who asked. */
  result(ids, command, ok) {
    for (const id of ids) {
      const wait = this.waiting.get(id);
      if (wait?.command === command) {
        if (!ok) {
          wait.finish(OUTCOME.REFUSED);
        } else if (this.link.shown(id, wait.field) === wait.value) {
          wait.finish(OUTCOME.DONE);
        }
      }
      const pause = this.pauses.get(id);
      if (command === COMMAND.MODE && pause && pause.sentAt !== undefined) {
        if (!ok) {
          // Tried again all the same; said at the end.
          pause.refused = true;
        } else if (this.alreadyPaused(pause)) {
          this.end(pause, OUTCOME.DONE);
        }
      }
    }
  }

  // --- Shared -------------------------------------------------------------------------

  /** `promise`, or what `late()` says after TIMINGS.answer. */
  async answered(promise, late) {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = this.timers.setTimeout(() => resolve(undefined), TIMINGS.answer);
    });
    const outcome = await Promise.race([promise, timeout]);
    this.timers.clearTimeout(timer);
    return outcome ?? late();
  }

  /** The container stops: no timer is left (the pauses not published are in /data). */
  stop() {
    for (const pause of this.pauses.values()) {
      this.timers.clearTimeout(pause.timer);
      pause.resolve(pause.sentAt === undefined ? OUTCOME.KEPT : OUTCOME.SENT);
    }
    for (const wait of [...this.waiting.values()]) {
      wait.finish(OUTCOME.SENT);
    }
  }
}
