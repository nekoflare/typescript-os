// Who has which bytes of the registers, and from when to when: what places.ts
// asks for every place it tries, some hundred thousand times for a big shader.
// So it's numbers in one array, gone over by functions of numbers, which our
// compiler makes good loops of (a constant of the module's instead of the 5
// would be enough for it not to).
import { GRFS } from "../machine";

/** Of each piece that's somewhere: whose it is, since when and until when, and which bytes of the register: from the first to before the last. */
const PIECE = 5;

/** From `at` on, where the first is that's there at some time from `since` to `until`, and has some of the bytes; or `end`. */
function meeting(
  list: Int32Array,
  at: number,
  end: number,
  since: number,
  until: number,
  low: number,
  high: number,
): number {
  for (let k = at; k < end; k += 5)
    if (
      list[k + 2] >= since &&
      list[k + 1] <= until &&
      list[k + 4] > low &&
      list[k + 3] < high
    )
      return k;
  return end;
}
/** The first register from `nr` to `last` where nobody has the bytes for more than an instant of that time; or `last` + 1. */
function open(
  list: Int32Array,
  lengths: Int32Array,
  room: number,
  nr: number,
  last: number,
  since: number,
  until: number,
  low: number,
  high: number,
): number {
  for (let r = nr; r <= last; r++) {
    let k = r * room;
    const end = k + lengths[r];
    while (
      k < end &&
      !(
        list[k + 2] > since &&
        list[k + 1] < until &&
        list[k + 4] > low &&
        list[k + 3] < high
      )
    )
      k += 5;
    if (k >= end) return r;
  }
  return last + 1;
}
/** The same of one register, for each four bytes: a bit for those that somebody has. */
function closed(
  list: Int32Array,
  at: number,
  end: number,
  since: number,
  until: number,
): number {
  let bits = 0;
  for (let k = at; k < end; k += 5)
    if (list[k + 2] > since && list[k + 1] < until)
      for (let b = list[k + 3] >> 2; b * 4 < list[k + 4]; b++) bits |= 1 << b;
  return bits;
}
/** Whether something that isn't a whole register is there at some time from `since` to `until`. */
function parted(
  list: Int32Array,
  at: number,
  end: number,
  since: number,
  until: number,
): boolean {
  for (let k = at; k < end; k += 5)
    if (
      list[k + 1] <= until &&
      list[k + 2] >= since &&
      list[k + 4] - list[k + 3] < 64
    )
      return true;
  return false;
}

export class Taken {
  /** So many numbers there's room for in each register's list. */
  private room = PIECE * 32;
  private list = new Int32Array(GRFS * this.room);
  private readonly lengths = new Int32Array(GRFS);

  add(
    nr: number,
    who: number,
    since: number,
    until: number,
    low: number,
    high: number,
  ): void {
    if (this.lengths[nr] === this.room) {
      const more = new Int32Array(this.list.length * 2);
      for (let r = 0; r < GRFS; r++) {
        const at = r * this.room;
        more.set(this.list.subarray(at, at + this.room), at * 2);
      }
      this.room *= 2;
      this.list = more;
    }
    const n = nr * this.room + this.lengths[nr];
    this.list[n] = who;
    this.list[n + 1] = since;
    this.list[n + 2] = until;
    this.list[n + 3] = low;
    this.list[n + 4] = high;
    this.lengths[nr] += PIECE;
  }
  /** All of `who`'s that's in this register. The others stay in order. */
  remove(nr: number, who: number): void {
    const { list } = this;
    const at = nr * this.room;
    let n = at;
    for (let k = at; k < at + this.lengths[nr]; k += PIECE) {
      if (list[k] === who) continue;
      if (n < k) list.copyWithin(n, k, k + PIECE);
      n += PIECE;
    }
    this.lengths[nr] = n - at;
  }

  /**
   * Which one of those in the register, from number `from` on, is there at
   * the same time, and has some of the same bytes; or -1. That may be for an
   * instant only: `ends`, `begins` say when it is, `who` whose it is.
   */
  meets(
    nr: number,
    from: number,
    since: number,
    until: number,
    low: number,
    high: number,
  ): number {
    const at = nr * this.room;
    const end = at + this.lengths[nr];
    const start = at + from * PIECE;
    const k = meeting(this.list, start, end, since, until, low, high);
    return k >= end ? -1 : (k - at) / PIECE;
  }
  who(nr: number, n: number): number {
    return this.list[nr * this.room + n * PIECE];
  }
  begins(nr: number, n: number): number {
    return this.list[nr * this.room + n * PIECE + 1];
  }
  ends(nr: number, n: number): number {
    return this.list[nr * this.room + n * PIECE + 2];
  }

  /** The first register from `nr` to `last` where the bytes may be free: nobody has them for more than an instant; or `last` + 1. */
  open(
    nr: number,
    last: number,
    since: number,
    until: number,
    low: number,
    high: number,
  ): number {
    const { list, lengths, room } = this;
    return open(list, lengths, room, nr, last, since, until, low, high);
  }
  /** Of one register, a bit for each four bytes that certainly aren't. */
  closed(nr: number, since: number, until: number): number {
    const at = nr * this.room;
    return closed(this.list, at, at + this.lengths[nr], since, until);
  }
  parted(nr: number, since: number, until: number): boolean {
    const at = nr * this.room;
    return parted(this.list, at, at + this.lengths[nr], since, until);
  }

  /** Most registers that are taken at once, of `times` there are. */
  most(times: number): number {
    const change = new Int32Array(times + 3);
    const { list } = this;
    for (let r = 0; r < GRFS; r++) {
      const all: number[] = [];
      for (let k = 0; k < this.lengths[r]; k += PIECE)
        all.push(r * this.room + k);
      all.sort((a, b) => list[a + 1] - list[b + 1]);
      let end = -2;
      for (const k of all) {
        const until = list[k + 2];
        if (until <= end) continue;
        change[Math.max(list[k + 1], end + 1) + 1]++;
        change[until + 2]--;
        end = until;
      }
    }
    let now = 0;
    let most = 0;
    for (let i = 0; i < change.length; i++) {
      now += change[i];
      if (now > most) most = now;
    }
    return most;
  }
}
