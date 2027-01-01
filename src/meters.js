// -----------------------------------------------------------------------------
// The energy index of each cable behind the guard of src/guard.js: a value
// that dropped or jumped is held until the user accepts it in two presses.
//
// The guards are dated on the SESSION CLOCK (the wall clock at the start of
// the process plus the monotonic time since): a wall clock set forward never
// widens what they accept. /data keeps wall dates.
// -----------------------------------------------------------------------------

import { TIMINGS } from './constants.js';
import { IndexGuard, margin } from './guard.js';

export class Meters {
  constructor({ now, monotonic }) {
    this.now = now;
    this.monotonic = monotonic;
    this.origin = now() - monotonic();
    this.guards = new Map();
    this.saved = undefined;
    this.pending = undefined;
  }

  sessionNow() {
    return this.origin + this.monotonic();
  }

  /** What /data holds; nothing is accepted before it was read. */
  load(saved) {
    this.saved = saved;
  }

  toSession(ref) {
    if (!ref || !Number.isFinite(ref.at)) {
      return ref;
    }
    const session = this.sessionNow();
    return { ...ref, at: Math.min(ref.at - (this.now() - session), session) };
  }

  toWall(ref) {
    return ref ? { ...ref, at: Math.round(ref.at + this.now() - this.sessionNow()) } : null;
  }

  /** `known`: the last value Gladys has, `{ value, at (wall) }`, if any. */
  guardOf(id, known) {
    let guard = this.guards.get(id);
    if (!guard) {
      const kept = this.saved?.[id];
      guard = new IndexGuard(
        this.toSession(known),
        kept ? { last: this.toSession(kept.last), held: this.toSession(kept.held) } : undefined,
        this.sessionNow(),
      );
      this.guards.set(id, guard);
    }
    return guard;
  }

  /** May this index (kWh) be published? False too while /data was not read. */
  accept(id, kwh, known) {
    return this.saved !== undefined && this.guardOf(id, known).accept(kwh, this.sessionNow());
  }

  /** For /data: every cable known, those not read since the start included. */
  state() {
    const state = { ...this.saved };
    for (const [id, guard] of this.guards) {
      const { last, held } = guard.state();
      if (last) {
        state[id] = { last: this.toWall(last), held: this.toWall(held) };
      }
    }
    return state;
  }

  /** [{ id, direction, from, to }] */
  held() {
    return [...this.guards]
      .filter(([, guard]) => guard.held)
      .map(([id, { held }]) => ({ id, direction: held.direction, from: held.from, to: held.to }));
  }

  /**
   * "Accept the held index": the first press lists the values held, the
   * second (3 s to 5 minutes later) accepts exactly those, each bounded to
   * what the car may have drawn since.
   * @returns {{ confirm: object[] } | { accepted: number, skipped: number }}
   */
  press() {
    const mono = this.monotonic();
    const pending = this.pending;
    this.pending = undefined;
    const elapsed = pending ? mono - pending.at : NaN;
    if (elapsed >= TIMINGS.acceptAfter && elapsed <= TIMINGS.acceptWithin) {
      let accepted = 0;
      const now = this.sessionNow();
      for (const item of pending.list) {
        const guard = this.guards.get(item.id);
        const held = guard?.held;
        if (
          held &&
          held.from === item.from &&
          held.direction === item.direction &&
          held.to >= item.to &&
          held.to - item.to <= margin(pending.listedAt, now)
        ) {
          guard.acceptHeld();
          accepted += 1;
        }
      }
      return { accepted, skipped: pending.list.length - accepted };
    }
    const list = this.held();
    if (list.length > 0) {
      this.pending = { list, at: mono, listedAt: this.sessionNow() };
    }
    return { confirm: list };
  }
}
