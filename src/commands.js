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
// THE PAUSE (set_mode 3) protects: it never waits for the option, for /data, for
// a value read nor for another command. It is kept in memory for 10 minutes at
// most, and published TIMINGS.pauseTries (4) times at most, whatever the wallbox
// and the broker do. One rule gives the moment of each try:
//   - the first two leave anyway: at the press, then 5 s later (or as soon as the
//     broker is back);
//   - the last two are kept for a wallbox that is there: they wait until it was
//     heard after the try before. So a wallbox that speaks gets them after 5, 15 and
//     30 s, and one that was away 1 s after its return, then 5 s later;
//   - 15 s after the last one, given up.
// The broker: out of reach, a connection is tried every second; once there, it must
// answer a ping, and the values it kept are read (1 s at most) before the pause
// leaves. No answer to a ping: the connection is dead, it is cut for a new one, and a
// slow broker gets more time at each try.
// It ends with a mode chosen since in Gladys, a CHANGE of mode (the same mode
// published again is not a choice), the vehicle leaving, or a charge started again
// after it was seen paused. A value the broker kept counts only if it is proven to be
// newer than what was known (src/recall.js). In doubt, the pause leaves.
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

/** The delay of a step, the last one repeating. */
const grow = (delays, step) => delays[Math.min(Math.max(step, 0), delays.length - 1)];

export class Commands {
  /**
   * `link`: what src/app.js gives:
   *   send(id, command, value, { expires }) -> published? (synchronous)
   *   probe(ms) -> 'ok': the broker has all that was written before; 'dead':
   *     no answer in time; 'gone': the connection ended meanwhile
   *   cut() -> the connection is dead: reset, then a new one
   *   hurry() -> a connection, tried every second while `wanted()`
   *   shown(id, field) -> the value of a wallbox known to be there, or undefined
   *   maybe(id, field) -> every value it may have now ([]: nothing known)
   *   news(id, field) -> the value kept by the broker, if proven newer than the last known
   *   settled(id) -> all that the broker kept to tell it was read
   *   progress(id, outcome, answered) -> a pause still in progress; `answered`: Gladys was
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
    /** Pings a broker left without an answer since a pause is in progress. */
    this.slow = 0;
  }

  // --- Pause -------------------------------------------------------------------

  async pause(id) {
    this.waiting.get(`${id}:mode`)?.finish(OUTCOME.OVERTAKEN);
    const old = this.pauses.get(id);
    const at = this.monotonic();
    const states = this.link.maybe(id, 'state');
    const pause = {
      id,
      at,
      ...Promise.withResolvers(),
      /** The modes chosen before it. "Pause" shown while it is asked for is out of date. */
      modes: this.link.maybe(id, 'mode').filter(isChoice),
      /** A vehicle was surely connected. */
      vehicle: states.length > 0 && !states.includes(STATE.IDLE),
      /** The wallbox was seen paused after a try. */
      paused: false,
      /** Waiting for a connection. */
      offline: false,
      /** Tries left, of the whole request; `step`: those since the press or a return. */
      left: TIMINGS.pauseTries,
      step: 0,
      sentAt: undefined,
      /** The wallbox was last heard, on this connection. */
      heardAt: undefined,
      /** The next try is due, and waits for the wallbox to be heard. */
      due: false,
      /** The broker had it at least once. */
      reached: false,
      refused: false,
      answered: false,
      timer: undefined,
      deadline: undefined,
    };
    if (at - this.echo.get(id)?.at >= TIMINGS.commandEcho) {
      this.echo.delete(id);
    }
    if (old) {
      // Pressed again: the first press gets the answer of this one.
      this.forget(old);
      old.resolve(pause.promise);
    }
    this.pauses.set(id, pause);
    pause.deadline = this.timers.setTimeout(() => this.giveUp(pause), TIMINGS.pauseKept);
    // At once: a live connection answers within a second, else Gladys is told.
    this.publishPause(pause, this.slow === 0 ? TIMINGS.pong : this.patience());
    return this.answered(pause.promise, () => {
      // Pressed again meanwhile: the last request is the one that stands.
      const current = this.pauses.get(id) ?? pause;
      current.answered = true;
      this.report(current);
      return this.standing(current);
    });
  }

  standing(pause) {
    if (!pause.reached) {
      return OUTCOME.KEPT;
    }
    return pause.refused ? OUTCOME.RETRIED : OUTCOME.SENT;
  }

  report(pause) {
    this.link.progress(pause.id, this.standing(pause), pause.answered);
  }

  giveUp(pause) {
    const sent = pause.refused ? OUTCOME.REFUSED : OUTCOME.UNCONFIRMED;
    this.end(pause, pause.reached ? sent : OUTCOME.EXPIRED);
  }

  /** How long the broker may take to answer a ping: longer each time it did not. */
  patience() {
    return grow(TIMINGS.patience, this.slow - 1);
  }

  /** No answer to a ping: the connection is dead, or the broker slow. */
  dead() {
    this.slow += 1;
    this.link.cut();
  }

  /** The next try of a pause is due. */
  nextTry(pause) {
    if (pause.left === 0) {
      this.giveUp(pause);
      return;
    }
    const heard = pause.heardAt > (pause.sentAt ?? -Infinity);
    pause.due = pause.left <= TIMINGS.pauseTriesKept && !heard;
    if (!pause.due) {
      this.publishPause(pause, this.patience());
    }
  }

  /** Published now, or as soon as there is a connection. */
  publishPause(pause, patience) {
    const now = this.monotonic();
    // A broker that queues it for an absent wallbox drops it with the request.
    const expires = Math.max(1, Math.ceil((pause.at + TIMINGS.pauseKept - now) / 1000));
    if (!this.link.send(pause.id, COMMAND.MODE, MODE.PAUSE, { expires })) {
      pause.offline = true;
      this.link.hurry();
      return;
    }
    pause.sentAt = now;
    pause.left -= 1;
    this.arm(pause, grow(TIMINGS.pauseRetry, pause.step));
    pause.step += 1;
    this.link.probe(patience).then((answer) => {
      if (this.pauses.get(pause.id) !== pause) {
        return;
      }
      if (answer === 'dead') {
        this.dead();
      } else if (answer === 'ok' && !pause.reached) {
        pause.reached = true;
        this.report(pause);
      }
    });
  }

  /** A pause waits for a connection. */
  wanted() {
    return [...this.pauses.values()].some((pause) => pause.offline);
  }

  /**
   * Connected and subscribed. The pauses waiting go on once the broker answered (one
   * that does not would use up their tries) and the values it kept were read, those
   * being waited for TIMINGS.settle at most.
   */
  connected() {
    if (!this.wanted()) {
      return;
    }
    const since = this.monotonic();
    const release = (all) => {
      for (const pause of [...this.pauses.values()]) {
        if (pause.offline && (all || this.link.settled(pause.id))) {
          pause.offline = false;
          this.review(pause);
        }
      }
    };
    this.link.probe(this.patience()).then((answer) => {
      if (answer === 'dead') {
        this.dead();
      } else if (answer === 'ok') {
        release(false);
        const left = Math.max(0, since + TIMINGS.settle - this.monotonic());
        this.settling = this.timers.setTimeout(() => release(true), left);
      }
    });
  }

  /** What the broker kept, where it proves something, then the next try. */
  review(pause) {
    for (const field of ['state', 'mode']) {
      const value = this.link.news(pause.id, field);
      if (value !== undefined) {
        this.duringPause(pause, field, value, false);
      }
    }
    if (this.pauses.get(pause.id) === pause) {
      this.nextTry(pause);
    }
  }

  disconnected() {
    this.timers.clearTimeout(this.settling);
    for (const wait of [...this.waiting.values()]) {
      wait.finish(wait.sentAt === undefined ? OUTCOME.NOT_SENT : OUTCOME.SENT);
    }
    for (const pause of [...this.pauses.values()]) {
      this.timers.clearTimeout(pause.timer);
      if (pause.left === 0) {
        this.giveUp(pause);
      } else {
        Object.assign(pause, { offline: true, heardAt: undefined, due: false, step: 0 });
      }
    }
    if (this.wanted()) {
      this.link.hurry();
    }
  }

  arm(pause, delay) {
    this.timers.clearTimeout(pause.timer);
    pause.timer = this.timers.setTimeout(() => this.nextTry(pause), delay);
  }

  forget(pause) {
    this.timers.clearTimeout(pause.timer);
    this.timers.clearTimeout(pause.deadline);
    this.pauses.delete(pause.id);
  }

  end(pause, outcome) {
    this.forget(pause);
    if (this.pauses.size === 0) {
      this.slow = 0;
    }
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
   * command, so it did get one. Silent since the pause was sent, or when the
   * next try was due: it may just be back. The rest of what it publishes at its
   * return is waited for, then that try leaves.
   */
  sign(ids, { answer = false } = {}) {
    const now = this.monotonic();
    for (const pause of ids.map((id) => this.pauses.get(id)).filter(Boolean)) {
      const first = pause.heardAt === undefined;
      pause.heardAt = now;
      if (pause.offline || pause.left === 0) {
        continue;
      }
      if (!first && !pause.due) {
        continue;
      }
      const since = now - pause.sentAt;
      const missed = pause.due || (!answer && since >= TIMINGS.crossing);
      pause.due = false;
      // Just after a try, it may have it: the usual delay from that one.
      pause.step = missed ? 0 : 1;
      this.arm(
        pause,
        missed ? TIMINGS.settle : Math.max(TIMINGS.settle, TIMINGS.pauseRetry[0] - since),
      );
    }
  }

  /** A value published now by the wallbox. */
  value(id, field, value) {
    const kind = Object.keys(KIND).find((name) => KIND[name].field === field);
    const wait = this.waiting.get(`${id}:${kind}`);
    if (wait?.value === value && wait.sentAt !== undefined) {
      wait.finish(OUTCOME.DONE);
    }
    // Our own earlier command, applied: no choice made since.
    const ours = field === 'mode' && this.echo.get(id)?.value === value;
    if (ours) {
      this.echo.delete(id);
    }
    const pause = this.pauses.get(id);
    if (pause && ours) {
      pause.modes = [value];
    } else if (pause) {
      this.duringPause(pause, field, value, true);
    }
  }

  /** `live`: published now, else kept by the broker and proven to be newer. */
  duringPause(pause, field, value, live) {
    const sent = pause.sentAt !== undefined;
    if (field === 'state') {
      const left = value === STATE.IDLE && pause.vehicle;
      // Paused, then charging again: someone wanted it.
      const restarted = value === STATE.CHARGING && pause.paused;
      pause.vehicle = value !== STATE.IDLE;
      pause.paused ||= value === STATE.PAUSED && sent;
      if (left || restarted) {
        this.end(pause, OUTCOME.OVERTAKEN);
      }
      return;
    }
    if (field !== 'mode') {
      return;
    }
    if (value === MODE.PAUSE) {
      if (live) {
        this.end(pause, OUTCOME.DONE);
      } else if (sent) {
        // It was taken: another mode is now a choice made after it.
        pause.modes = [value];
      }
      return;
    }
    if (!isChoice(value)) {
      return;
    }
    const changed = pause.modes.length > 0 && !pause.modes.includes(value);
    if (changed && this.monotonic() - (pause.sentAt ?? pause.at) >= TIMINGS.crossing) {
      // Chosen since, on the wallbox or in its app: never fought.
      this.end(pause, OUTCOME.OVERTAKEN);
      return;
    }
    // The same one again, the first one read, or one on its way before the pause.
    pause.modes = [value];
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
      } else if (
        // Just after another mode of ours, the first answer may be for that one.
        !(pause.left === TIMINGS.pauseTries - 1 && this.echo.has(pause.id)) &&
        (mode === MODE.PAUSE || (mode === undefined && alone))
      ) {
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
