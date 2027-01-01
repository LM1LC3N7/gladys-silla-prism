// -----------------------------------------------------------------------------
// What is published to the wallbox: the pause (always), the mode and the
// current (option of the configuration, checked by src/app.js).
//
// MQTT only tells that the BROKER took a message (QoS 0, used here: by the
// answer to a ping written just after it). A command is confirmed by what the
// Prism says AFTER it: the value published live, or its answer
// (`commandresult/<command>/success`) when the value is already in place.
// Nothing else is a success: what was shown before may be out of date. QoS 1
// is not used: the client would publish again by itself after a reconnection,
// maybe minutes later.
//
// THE PAUSE (set_mode 3) protects: it never waits for the option, for /data,
// for a value read, for the wallbox to be seen, nor for another command. It is
// kept in memory for 10 minutes at most, until the wallbox confirms it:
//   - broker out of reach: a connection is tried every second; once there, the
//     values the broker kept are waited for (1 s at most), then it leaves;
//   - no answer to the ping within 1 s: the connection is dead. It is cut, and
//     the pause leaves on a new one;
//   - wallbox heard, pause not confirmed: again after 5, 15 and 30 s, then
//     given up;
//   - wallbox silent (its Wi-Fi): again every 30 s, and as soon as it is heard;
//   - ended by a mode chosen since in Gladys, by a CHANGE of mode seen since
//     (the same mode published again is not a choice), or by the vehicle
//     leaving. In doubt, it leaves.
//
// THE OTHERS are published once, never again by themselves, never kept. The
// broker must answer a ping first, otherwise nothing is published; if it does
// not answer the one written after them, the connection is reset (src/mqtt.js):
// a command said unconfirmed does not leave this machine later. The mode and
// the current are independent: two of the same scene both leave, in order.
// -----------------------------------------------------------------------------

import { COMMAND, MODE, STATE, TIMINGS } from './constants.js';

/** How a command ended, or stands when Gladys must be answered. */
export const OUTCOME = {
  /** The wallbox said so after the command. */
  DONE: 'done',
  /** The broker has it, the wallbox did not confirm it (yet, for a pause). */
  SENT: 'sent',
  /** Pause: the broker does not have it yet, kept. */
  KEPT: 'kept',
  /** Pause: the wallbox answered with an error, tried again. */
  RETRIED: 'retried',
  /** The wallbox answered with an error. */
  REFUSED: 'refused',
  /** Nothing was published. */
  NOT_SENT: 'not_sent',
  /** Pause: given up, the broker had it. */
  UNCONFIRMED: 'unconfirmed',
  /** Pause: given up, the broker never had it. */
  EXPIRED: 'expired',
  /** Another mode was chosen since, or the vehicle left. */
  OVERTAKEN: 'overtaken',
  /** Pause: its wallbox is no longer in the configuration. */
  DROPPED: 'dropped',
};

const KIND = {
  mode: { command: COMMAND.MODE, field: 'mode' },
  current: { command: COMMAND.CURRENT, field: 'userCurrent' },
};

/** The modes a person chooses (7 is the load balancing, 3 the pause itself). */
const isChoice = (mode) => mode === MODE.SOLAR || mode === MODE.NORMAL;

export class Commands {
  /**
   * `link`: what src/app.js gives:
   *   send(id, command, value, { expires }) -> published? (synchronous)
   *   probe(ms) -> 'ok': the broker has all that was written before; 'dead':
   *     no answer in time; 'gone': the connection ended meanwhile
   *   cut() -> the connection is dead: reset, then a new one
   *   hurry() -> a connection, tried every second while `wanted()`
   *   shown(id, field) -> the value of a wallbox known to be there, or undefined
   *   known(id, field) -> its last value, whatever its age
   *   settled(id) -> the mode and the state were read since the connection
   *   progress(id, outcome) -> a pause still in progress, once Gladys was answered
   *   ended(id, kind, outcome) -> a command is over
   */
  constructor({ link, monotonic, timers }) {
    this.link = link;
    this.monotonic = monotonic;
    this.timers = timers;
    /** id -> the pause in progress */
    this.pauses = new Map();
    /** "<id>:<kind>" -> the mode or current command waiting for its effect */
    this.waiting = new Map();
    /** id -> { value, at }: our last mode command, until the wallbox showed it */
    this.echo = new Map();
  }

  // --- Pause -------------------------------------------------------------------

  async pause(id) {
    this.waiting.get(`${id}:mode`)?.finish(OUTCOME.OVERTAKEN);
    const old = this.pauses.get(id);
    const at = this.monotonic();
    const mode = this.link.known(id, 'mode');
    const state = this.link.known(id, 'state');
    const pause = {
      id,
      at,
      ...Promise.withResolvers(),
      /** The mode chosen before it; "pause" shown while it is asked for is out of date. */
      known: isChoice(mode) ? mode : undefined,
      /** A vehicle was connected (undefined: not known). */
      vehicle: state === undefined ? undefined : state !== STATE.IDLE,
      /** Our own mode command published just before: it may still show, it is no choice. */
      ours: old?.ours,
      /** ...and the next answer of the wallbox may be for it. */
      before: old?.before ?? false,
      /** Waiting for a connection. */
      offline: false,
      sentAt: undefined,
      /** The wallbox was heard, on this connection, since the first try. */
      signAt: undefined,
      /** The broker had it at least once. */
      reached: false,
      /** Tries of the present series. */
      tries: 0,
      /** The wallbox came back after the last try: it did not get it. */
      missed: false,
      /** The wallbox stayed silent for a whole series. */
      away: false,
      /** Connections found dead in a row. */
      dead: 0,
      refused: false,
      answered: false,
      timer: undefined,
      deadline: undefined,
    };
    const echo = this.echo.get(id);
    if (echo && at - echo.at < TIMINGS.commandEcho) {
      pause.ours = echo.value;
      pause.before = true;
    }
    this.echo.delete(id);
    if (old) {
      // Pressed again: the first press gets the answer of this one.
      this.forget(old);
      old.resolve(pause.promise);
    }
    this.pauses.set(id, pause);
    pause.deadline = this.timers.setTimeout(
      () => this.end(pause, pause.reached ? OUTCOME.UNCONFIRMED : OUTCOME.EXPIRED),
      TIMINGS.pauseKept,
    );
    this.publishPause(pause);
    return this.answered(pause.promise, () => {
      pause.answered = true;
      const outcome = this.standing(pause);
      this.link.progress(id, outcome);
      return outcome;
    });
  }

  standing(pause) {
    if (!pause.reached) {
      return OUTCOME.KEPT;
    }
    return pause.refused ? OUTCOME.RETRIED : OUTCOME.SENT;
  }

  /** Published now, or as soon as there is a connection. */
  publishPause(pause) {
    const now = this.monotonic();
    // A broker that queues it for an absent wallbox drops it with the request.
    const expires = Math.max(1, Math.ceil((pause.at + TIMINGS.pauseKept - now) / 1000));
    if (!this.link.send(pause.id, COMMAND.MODE, MODE.PAUSE, { expires })) {
      pause.offline = true;
      this.timers.clearTimeout(pause.timer);
      this.link.hurry();
      return;
    }
    pause.offline = false;
    pause.missed = false;
    pause.sentAt = now;
    pause.tries += 1;
    const wait = TIMINGS.pauseRetry[pause.tries - 1] ?? TIMINGS.pauseLastCheck;
    this.arm(pause, pause.away ? TIMINGS.pauseAway : wait, () => this.checkPause(pause));
    // A slow broker gets a little longer each time, never an endless loop of cuts.
    const patience = Math.min(TIMINGS.pong * 2 ** pause.dead, TIMINGS.pongMax);
    this.link.probe(patience).then((answer) => {
      if (this.pauses.get(pause.id) !== pause) {
        return;
      }
      if (answer === 'dead') {
        pause.dead += 1;
        this.link.cut();
      } else if (answer === 'ok') {
        pause.dead = 0;
        if (!pause.reached) {
          pause.reached = true;
          this.report(pause);
        }
      }
    });
  }

  /** Nothing confirmed the pause since the last try. */
  checkPause(pause) {
    // Our command before it had the time to show.
    pause.before = false;
    if (pause.tries > TIMINGS.pauseRetry.length && !pause.missed) {
      if (pause.signAt > pause.sentAt) {
        this.end(pause, pause.refused ? OUTCOME.REFUSED : OUTCOME.UNCONFIRMED);
        return;
      }
      pause.away = true;
    }
    this.publishPause(pause);
  }

  /** Once Gladys was answered: how the pause stands now. */
  report(pause) {
    if (pause.answered) {
      this.link.progress(pause.id, this.standing(pause));
    }
  }

  /** A pause waits for a connection. */
  wanted() {
    return [...this.pauses.values()].some((pause) => pause.offline);
  }

  /**
   * Connected and subscribed. The pauses waiting leave once the values kept by
   * the broker were read (they may say that the vehicle left, or that another
   * mode was chosen), at the latest after TIMINGS.settle.
   */
  connected() {
    if (!this.wanted()) {
      return;
    }
    const release = (all) => {
      for (const pause of [...this.pauses.values()]) {
        if (pause.offline && (all || this.link.settled(pause.id))) {
          this.publishPause(pause);
        }
      }
    };
    this.timers.clearTimeout(this.settling);
    this.settling = this.timers.setTimeout(() => release(true), TIMINGS.settle);
    this.link.probe(TIMINGS.settle).then((answer) => answer === 'ok' && release(false));
  }

  disconnected() {
    this.timers.clearTimeout(this.settling);
    for (const wait of [...this.waiting.values()]) {
      wait.finish(wait.sentAt === undefined ? OUTCOME.NOT_SENT : OUTCOME.SENT);
    }
    for (const pause of this.pauses.values()) {
      this.timers.clearTimeout(pause.timer);
      Object.assign(pause, {
        offline: true,
        signAt: undefined,
        tries: 0,
        missed: false,
        away: false,
      });
    }
    if (this.wanted()) {
      this.link.hurry();
    }
  }

  arm(pause, delay, fn) {
    this.timers.clearTimeout(pause.timer);
    pause.timer = this.timers.setTimeout(fn, Math.max(0, delay));
  }

  forget(pause) {
    this.timers.clearTimeout(pause.timer);
    this.timers.clearTimeout(pause.deadline);
    this.pauses.delete(pause.id);
  }

  end(pause, outcome) {
    this.forget(pause);
    pause.resolve(outcome);
    this.link.ended(pause.id, 'pause', outcome);
  }

  /** Another mode was chosen in Gladys. */
  cancel(id) {
    const pause = this.pauses.get(id);
    if (pause) {
      this.end(pause, OUTCOME.OVERTAKEN);
    }
  }

  /** The configuration changed: the pauses of the wallboxes removed from it. */
  keepOnly(isConfigured) {
    for (const pause of [...this.pauses.values()]) {
      if (!isConfigured(pause.id)) {
        this.end(pause, OUTCOME.DROPPED);
      }
    }
  }

  // --- Mode and current ----------------------------------------------------------

  /** `kind`: 'mode' | 'current'. */
  async set(id, kind, value) {
    const { command, field } = KIND[kind];
    const slot = `${id}:${kind}`;
    const { promise, resolve } = Promise.withResolvers();
    const wait = {
      command,
      field,
      value,
      sentAt: undefined,
      delivered: false,
      finish: (outcome) => {
        if (this.waiting.get(slot) === wait) {
          this.waiting.delete(slot);
        }
        resolve(outcome);
      },
    };
    this.waiting.set(slot, wait);
    const inProgress = () => this.waiting.get(slot) === wait;
    this.link.probe(TIMINGS.pong).then((answer) => {
      if (!inProgress()) {
        return;
      }
      if (answer === 'dead') {
        this.link.cut();
      }
      if (
        answer !== 'ok' ||
        !this.link.send(id, command, value, { expires: TIMINGS.commandExpiry })
      ) {
        wait.finish(OUTCOME.NOT_SENT);
        return;
      }
      wait.sentAt = this.monotonic();
      if (kind === 'mode') {
        this.echo.set(id, { value, at: wait.sentAt });
      }
      this.link.probe(TIMINGS.answer).then((after) => {
        wait.delivered = after === 'ok';
      });
    });
    const outcome = await this.answered(promise, () => {
      wait.finish(OUTCOME.SENT);
      if (!wait.delivered) {
        // Said unconfirmed: it must not leave later.
        this.link.cut();
      }
      return OUTCOME.SENT;
    });
    this.link.ended(id, kind, outcome);
    return outcome;
  }

  busy(id, kind) {
    return this.waiting.has(`${id}:${kind}`);
  }

  // --- What the wallbox says ---------------------------------------------------------

  /**
   * The wallbox of those cables published something now. `answer`: to a
   * command, so it did get one. Silent since the pause was sent, or for long: it
   * was away. The rest of what it publishes at its return is waited for, then
   * the pause leaves again.
   */
  sign(ids, { answer = false } = {}) {
    const now = this.monotonic();
    for (const pause of ids.map((id) => this.pauses.get(id))) {
      if (!pause || pause.offline) {
        continue;
      }
      const back = pause.signAt === undefined || pause.away;
      pause.signAt = now;
      if (!back) {
        continue;
      }
      pause.away = false;
      const since = now - pause.sentAt;
      pause.missed = !answer && since >= TIMINGS.crossing;
      pause.tries = pause.missed ? 0 : 1;
      this.arm(pause, pause.missed ? TIMINGS.settle : TIMINGS.pauseRetry[0] - since, () =>
        this.checkPause(pause),
      );
    }
  }

  /** A value read; `live`: published now, not kept by the broker. */
  value(id, field, value, live) {
    if (live) {
      const kind = Object.keys(KIND).find((name) => KIND[name].field === field);
      const wait = this.waiting.get(`${id}:${kind}`);
      if (wait?.value === value && wait.sentAt !== undefined) {
        wait.finish(OUTCOME.DONE);
      }
      if (field === 'mode' && this.echo.get(id)?.value === value) {
        this.echo.delete(id);
      }
    }
    const pause = this.pauses.get(id);
    if (pause && field === 'state') {
      this.stateDuringPause(pause, value);
    } else if (pause && field === 'mode') {
      this.modeDuringPause(pause, value, live);
    }
  }

  stateDuringPause(pause, state) {
    if (state !== STATE.IDLE) {
      pause.vehicle = true;
    } else if (pause.vehicle || (pause.vehicle === undefined && pause.sentAt === undefined)) {
      // It left: a pause now would only block the next charge.
      this.end(pause, OUTCOME.OVERTAKEN);
    } else {
      // There was none: the pause was asked for the next one.
      pause.vehicle = false;
    }
  }

  modeDuringPause(pause, mode, live) {
    if (mode === MODE.PAUSE) {
      if (live) {
        this.end(pause, OUTCOME.DONE);
      }
      return;
    }
    if (!isChoice(mode)) {
      return;
    }
    if (mode === pause.ours) {
      // Our own earlier command, applied before the pause.
      pause.ours = undefined;
      pause.before = false;
      pause.known = mode;
      return;
    }
    const changed = pause.known !== undefined && mode !== pause.known;
    if (changed && this.monotonic() - (pause.sentAt ?? pause.at) >= TIMINGS.crossing) {
      // Chosen since, on the wallbox or in its app: never fought.
      this.end(pause, OUTCOME.OVERTAKEN);
      return;
    }
    // The same one again, the first one read, or one on its way before the pause.
    pause.known = mode;
  }

  /** The commands of those cables an answer to `command` may be for. */
  expecting(ids, command) {
    const sent = (entry) => entry && entry.sentAt !== undefined;
    return {
      waits: Object.keys(KIND)
        .flatMap((kind) => ids.map((id) => ({ id, wait: this.waiting.get(`${id}:${kind}`) })))
        .filter(({ wait }) => sent(wait) && wait.command === command),
      pauses:
        command === COMMAND.MODE
          ? ids.map((id) => this.pauses.get(id)).filter((pause) => sent(pause) && !pause.offline)
          : [],
    };
  }

  expects(ids, command) {
    const { waits, pauses } = this.expecting(ids, command);
    return waits.length + pauses.length > 0;
  }

  /**
   * `commandresult/<command>/...`: it names neither the cable nor who asked.
   * With a command in progress on both cables, an error is given to neither.
   */
  result(ids, command, ok) {
    const { waits, pauses } = this.expecting(ids, command);
    const alone = waits.length + pauses.length === 1;
    for (const { id, wait } of waits) {
      if (ok && this.link.shown(id, wait.field) === wait.value) {
        wait.finish(OUTCOME.DONE);
      } else if (!ok && alone) {
        wait.finish(OUTCOME.REFUSED);
      }
    }
    for (const pause of pauses) {
      const mode = this.link.shown(pause.id, 'mode');
      if (!ok) {
        // Tried again all the same; said at the end.
        pause.refused ||= alone;
      } else if (!pause.before && (mode === MODE.PAUSE || (mode === undefined && alone))) {
        this.end(pause, OUTCOME.DONE);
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

  /** The container stops: no timer is left, and no pause (they are in memory only). */
  stop() {
    this.timers.clearTimeout(this.settling);
    for (const pause of [...this.pauses.values()]) {
      this.forget(pause);
      pause.resolve(this.standing(pause));
    }
    for (const wait of [...this.waiting.values()]) {
      wait.finish(wait.sentAt === undefined ? OUTCOME.NOT_SENT : OUTCOME.SENT);
    }
  }
}
