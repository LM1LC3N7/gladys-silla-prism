// -----------------------------------------------------------------------------
// What the broker kept about one cable: is it newer than what was known?
//
// A broker gives back the last value of each topic at every connection, without
// its age. Killed or cut from the mains, it comes back with OLDER ones: Mosquitto
// writes them every 30 minutes only. A mode or a state it kept proves something
// happened since only if the lifetime energy counter it kept says that it lost
// nothing:
//   - counter above the last one known: the wallbox went on publishing since;
//   - the same counter: only if that value was not already seen with it (it
//     could be the one of before);
//   - lower, missing, or nothing known before: no proof.
// -----------------------------------------------------------------------------

const MARKS = ['mode', 'state'];
const COUNTER = 'totalEnergy';

export class Recall {
  constructor() {
    /** The last mode, state and counter known before this connection... */
    this.last = {};
    /** ...and the modes and states ("mode:2") seen with that counter. */
    this.lastSeen = new Set();
    this.reset();
  }

  /** A new connection: nothing read on it yet. */
  reset() {
    this.kept = {};
    this.live = {};
    this.seen = new Set();
    /** The counter changed on this connection: what was seen before it says nothing. */
    this.moved = false;
  }

  static reads(field) {
    return field === COUNTER || MARKS.includes(field);
  }

  /** A value read; `live`: published now, not kept by the broker. */
  read(field, value, live) {
    if (!live) {
      this.kept[field] = value;
      return;
    }
    const before = this.known(field);
    const more = field === COUNTER && value !== before;
    this.live[field] = value;
    if (more) {
      this.moved = true;
      this.seen = new Set(MARKS.map((mark) => `${mark}:${this.known(mark)}`));
    } else if (field !== COUNTER) {
      this.seen.add(`${field}:${before}`).add(`${field}:${value}`);
    }
  }

  /** The value the broker kept, if it is proven newer than the last known, and still the last. */
  news(field) {
    if (this.live[field] !== undefined) {
      return undefined;
    }
    const value = this.kept[field];
    const before = this.last[COUNTER];
    const now = this.kept[COUNTER];
    const proven =
      now > before ||
      (now === before && now !== undefined && !this.lastSeen.has(`${field}:${value}`));
    return proven ? value : undefined;
  }

  /** The most likely value now. */
  known(field) {
    return this.live[field] ?? this.news(field) ?? this.last[field] ?? this.kept[field];
  }

  /** Every value it may have now: without a proof, the one kept and the last one known. */
  maybe(field) {
    const sure = this.live[field] ?? this.news(field);
    const values = sure === undefined ? [this.last[field], this.kept[field]] : [sure];
    return values.filter((value) => value !== undefined);
  }

  /** What tells the age of the others was read on this connection. */
  get complete() {
    return [...MARKS, COUNTER].every(
      (field) => (this.live[field] ?? this.kept[field]) !== undefined,
    );
  }

  /** The connection is over. */
  lost() {
    const next = Object.fromEntries([...MARKS, COUNTER].map((f) => [f, this.known(f)]));
    const same = !this.moved && next[COUNTER] === this.last[COUNTER];
    this.lastSeen = new Set([
      ...(same ? this.lastSeen : []),
      ...this.seen,
      ...MARKS.map((mark) => `${mark}:${next[mark]}`),
    ]);
    this.last = next;
    this.reset();
  }
}
