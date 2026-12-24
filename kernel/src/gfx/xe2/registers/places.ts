// Where each virtual register goes, once it's known from when to when each of
// its pieces is taken (stretches.ts).
import { CompilerError } from "../ir";
import type { Inst, Operand, Virtual } from "../machine";
import { GRF, GRFS, HIGH, SIZE } from "../machine";
import { pieceOf, writtenAt } from "./stretches";
import type { Stretches } from "./stretches";
import { Taken } from "./taken";
import type { Stay, Step } from "./steps";

/** `by` would be good to have at `byte` of `of`: then a mov is for nothing. */
type Near = { readonly of: Virtual; readonly byte: number };

/** Bytes from one value to the next, or NaN if they aren't all as far apart. */
function step(o: Operand, exec: number, isDst: boolean): number {
  const size = SIZE[o.type];
  if (exec === 1) return size;
  if (isDst || exec <= o.width) return o.hstride * size;
  if (o.width === 1) return o.vstride * size;
  return o.vstride === o.width * o.hstride ? o.hstride * size : NaN;
}

/** A plain mov from one virtual register to another. */
export function copies(i: Inst): boolean {
  if (i.op !== "mov" || i.dst === null || i.saturate || i.condition !== "")
    return false;
  const [s] = i.src;
  if (s.negate || s.abs || s.address >= 0 || i.dst.address >= 0) return false;
  const whole = (o: Operand) => (o.type === "d" ? "ud" : o.type);
  return (
    whole(s) === whole(i.dst) &&
    step(s, i.exec, false) === step(i.dst, i.exec, true)
  );
}

/** What's near each: by movs, and by hints. The same for all tries of the same steps. */
export function nearOf(
  steps: readonly Step[],
  virtuals: readonly Virtual[],
): ReadonlyMap<Virtual, readonly Near[]> {
  const out = new Map<Virtual, Near[]>();
  const near = (v: Virtual, of: Virtual, byte: number) => {
    if (v.fixed || v === of) return;
    const all = out.get(v);
    if (all === undefined) out.set(v, [{ of, byte }]);
    else all.push({ of, byte });
  };
  for (const v of virtuals)
    if (v.hint !== null) {
      near(v, v.hint.of, v.hint.byte);
      near(v.hint.of, v, -v.hint.byte);
    }
  for (const x of steps) {
    if (x.kind !== "inst" || !copies(x.inst)) continue;
    const [to, from] = [x.inst.dst!, x.inst.src[0]];
    if (to.virtual === null || from.virtual === null) continue;
    if (to.virtual.shape !== from.virtual.shape) continue;
    near(to.virtual, from.virtual, from.byte - to.byte);
    near(from.virtual, to.virtual, to.byte - from.byte);
  }
  return out;
}
const NOBODY: readonly Near[] = [];

export class Places {
  private readonly taken = new Taken();
  /** Where one that has no place yet would be, going by what's near it. */
  private readonly wish = new Map<Virtual, number>();
  /** Up to which fill() has come. */
  private next = 0;

  /** `keep`: r0 is nobody's but those's that are there from the start. */
  constructor(
    private readonly steps: readonly Step[],
    private readonly virtuals: readonly Virtual[],
    private readonly s: Stretches,
    private readonly registers: number,
    private readonly keep: boolean,
    private readonly near = nearOf(steps, virtuals),
  ) {
    for (const v of virtuals) if (v.fixed) this.put(v, v.at);
  }

  private named(v: Virtual): boolean {
    for (let p = this.s.base[v.id]; p < this.s.base[v.id + 1]; p++)
      if (this.s.when[p].length > 0) return true;
    return false;
  }

  private put(v: Virtual, at: number): void {
    v.at = at;
    const size = pieceOf(v);
    const { base, when } = this.s;
    const first = base[v.id];
    for (let p = first; p < base[v.id + 1]; p++) {
      const start = at + (p - first) * size;
      const nr = Math.floor(start / GRF);
      const low = start - nr * GRF;
      const high = at + Math.min(v.bytes, (p - first + 1) * size) - nr * GRF;
      const w = when[p];
      for (let k = 0; k < w.length; k += 2)
        this.taken.add(nr, v.id, w[k], w[k + 1], low, high);
    }
  }
  private take(v: Virtual): void {
    const size = pieceOf(v);
    const { base, when } = this.s;
    const first = base[v.id];
    for (let p = first; p < base[v.id + 1]; p++)
      if (when[p].length > 0)
        this.taken.remove(Math.floor((v.at + (p - first) * size) / GRF), v.id);
    if (!v.fixed) v.at = -1;
  }

  /** Whether `v` can't be at `at` because of what's in a register already; `who` gets all those it can't be there with, else the first will do. */
  private clashes(
    v: Virtual,
    at: number,
    who: Set<Virtual> | null = null,
  ): boolean {
    const size = pieceOf(v);
    const { taken } = this;
    const { base, when } = this.s;
    const first = base[v.id];
    const end = base[v.id + 1];
    for (let p = first; p < end; p++) {
      const start = at + (p - first) * size;
      const nr = Math.floor(start / GRF);
      const low = start - nr * GRF;
      const high = at + Math.min(v.bytes, (p - first + 1) * size) - nr * GRF;
      const w = when[p];
      for (let k = 0; k < w.length; k += 2) {
        const since = w[k];
        const until = w[k + 1];
        for (let n = 0; ; n++) {
          n = taken.meets(nr, n, since, until, low, high);
          if (n < 0) break;
          // What dies in the instruction that makes the other one.
          const o = this.virtuals[taken.who(nr, n)];
          if (taken.ends(nr, n) === since) {
            if (this.follows(v, at, o, o.at, since)) continue;
          } else if (taken.begins(nr, n) === until)
            if (this.follows(o, o.at, v, at, until)) continue;
          if (who === null) return true;
          who.add(o);
        }
      }
    }
    return who !== null && who.size > 0;
  }
  /** Whether the instruction that writes `to` at that time may do so where it reads `from`: each lane's value has to be where the same lane's was. */
  private follows(
    to: Virtual,
    toAt: number,
    from: Virtual,
    fromAt: number,
    time: number,
  ): boolean {
    const x = this.steps[(time - 1) / 2];
    if (time !== writtenAt((time - 1) / 2) || x.kind !== "inst") return false;
    const i = x.inst;
    if (i.send !== null || i.dst?.virtual !== to || to.shape !== from.shape)
      return false;
    const apart = step(i.dst, i.exec, true);
    const begin = toAt + i.dst.byte;
    const bytes = (i.exec - 1) * apart + SIZE[i.dst.type];
    for (const s of i.src) {
      if (s.file !== "virtual" || s.virtual !== from) continue;
      if (s.address >= 0) return false;
      const other = fromAt + s.byte;
      if (other === begin && SIZE[s.type] === SIZE[i.dst.type]) {
        if (step(s, i.exec, false) !== apart) return false;
        continue;
      }
      // (Another part of it: whole registers further on, for one.)
      const rows = Math.ceil(i.exec / s.width);
      const values =
        (rows - 1) * s.vstride + (Math.min(s.width, i.exec) - 1) * s.hstride;
      const length = (values + 1) * SIZE[s.type];
      if (other + length > begin && begin + bytes > other) return false;
    }
    return true;
  }

  /** Whether it may be there at all, whoever else is. */
  private allowed(v: Virtual, at: number): boolean {
    const low = v.high ? HIGH * GRF : this.keep ? GRF : 0;
    const high = v.high ? GRFS * GRF : this.registers * GRF;
    if (at < low || at + v.bytes > high || at % this.align(v) !== 0)
      return false;
    return v.bytes > GRF || (at % GRF) + v.bytes <= GRF;
  }
  private align(v: Virtual): number {
    return v.shape === "lanes" || v.bytes > GRF ? GRF : v.align;
  }
  private fits(v: Virtual, at: number): boolean {
    return this.allowed(v, at) && !this.clashes(v, at);
  }

  /** The first of the places it may have which `good` is true of, or -1. Unless it's to be `all`, some of those where it can't be are left out. */
  private find(
    v: Virtual,
    all: boolean,
    good: (at: number) => boolean,
  ): number {
    const { taken } = this;
    const { base, when } = this.s;
    const align = this.align(v);
    const least = v.high ? HIGH : this.keep ? 1 : 0;
    // The longest stretch of its pieces, by which most places are told to be nothing.
    let [piece, since, until] = [0, 0, -1];
    for (let p = base[v.id]; p < base[v.id + 1]; p++) {
      const w = when[p];
      for (let k = 0; k < w.length; k += 2)
        if (w[k + 1] - w[k] > until - since) {
          piece = (p - base[v.id]) * pieceOf(v);
          since = w[k];
          until = w[k + 1];
        }
    }

    if (align === GRF) {
      const registers = v.high ? GRFS : this.registers;
      const last = Math.floor((registers * GRF - v.bytes) / GRF);
      const further = Math.floor(piece / GRF);
      const low = piece - further * GRF;
      const high = Math.min(low + pieceOf(v), low + v.bytes - piece);
      for (let nr = least; nr <= last; nr++) {
        if (!all) {
          const begin = nr + further;
          const end = last + further;
          nr = taken.open(begin, end, since, until, low, high) - further;
          if (nr > last) break;
        }
        if (good(nr * GRF)) return nr * GRF;
      }
      return -1;
    }
    // What's packed is from the end on, in registers that others of its kind
    // have some of already if there are any, so as not to begin new ones.
    const [begin, end] = this.span(v);
    const others: number[] = [];
    const inside = (nr: number): number => {
      const closed = all ? 0 : taken.closed(nr, since, until);
      for (let at = 0; at + v.bytes <= GRF; at += align)
        if (((closed >> ((at + piece) >> 2)) & 1) === 0)
          if (good(nr * GRF + at)) return nr * GRF + at;
      return -1;
    };
    for (let nr = this.registers - 1; nr >= least; nr--) {
      if (!taken.parted(nr, begin, end)) {
        others.push(nr);
        continue;
      }
      const at = inside(nr);
      if (at >= 0) return at;
    }
    for (const nr of others) {
      const at = inside(nr);
      if (at >= 0) return at;
    }
    return -1;
  }
  private span(v: Virtual): [number, number] {
    let [from, to] = [Infinity, -1];
    for (let p = this.s.base[v.id]; p < this.s.base[v.id + 1]; p++) {
      const when = this.s.when[p];
      if (when.length === 0) continue;
      from = Math.min(from, when[0]);
      to = Math.max(to, when[when.length - 1]);
    }
    return [from, to];
  }

  /** Finds a place for it: where a mov would be for nothing, or else the first there is. */
  private place(v: Virtual): boolean {
    const near = this.near.get(v) ?? NOBODY;
    for (const { of, byte } of near) {
      const by = of.at >= 0 ? of.at : this.wish.get(of);
      if (by === undefined || !this.fits(v, by + byte)) continue;
      this.settle(v, by + byte, near);
      return true;
    }
    // Those near it that have no place yet should find one that goes with this.
    const next = near.find((n) => this.waits(n));
    let first = -1;
    let at = this.find(v, false, (c) => {
      if (this.clashes(v, c)) return false;
      if (next === undefined) return true;
      if (first < 0) first = c;
      return this.fits(next.of, c + next.byte);
    });
    if (at < 0) at = first;
    if (at < 0) return false;
    this.settle(v, at, near);
    return true;
  }
  /** Has neither a place nor a wish. */
  private waits({ of }: Near): boolean {
    return of.at < 0 && !of.fixed && !this.wish.has(of);
  }
  private settle(v: Virtual, at: number, near: readonly Near[]): void {
    const later = near.filter((n) => this.waits(n));
    this.put(v, at);
    for (const { of, byte } of later)
      if (this.fits(of, at + byte)) this.wish.set(of, at + byte);
  }

  /**
   * Gives all of them a place, in that order, and says who got none. If one
   * finds none, those have to go that are named least for the room they take:
   * itself, or whoever is where it could be. `stay`: they can't. Null: it
   * stops at the first that finds none, and goes on from there if it's called
   * again.
   */
  fill(order: readonly Virtual[], stay: Stay | null) {
    const out = new Set<Virtual>();
    for (; this.next < order.length; this.next++) {
      const v = order[this.next];
      if (!this.named(v) || this.place(v)) continue;
      if (stay === null) return null;
      const cost = (o: Virtual) =>
        stay.has(o) || o.high
          ? Infinity
          : this.s.uses[o.id] / this.s.size[o.id];
      let least = cost(v);
      let best = null as { at: number; who: Set<Virtual> } | null;
      this.find(v, true, (at) => {
        const who = new Set<Virtual>();
        this.clashes(v, at, who);
        let sum = 0;
        for (const o of who) sum += cost(o);
        if (sum < least) [least, best] = [sum, { at, who }];
        return false;
      });
      if (best === null) {
        if (least === Infinity) {
          const x = this.steps[Math.max(0, this.span(v)[0]) >> 1];
          throw new CompilerError(
            x.kind === "inst" ? x.inst.line : x.line,
            "registers",
            `there's no room for ${v.name} (${v.bytes} bytes) in ${this.registers}`,
          );
        }
        out.add(v);
        continue;
      }
      for (const o of best.who) {
        this.take(o);
        out.add(o);
      }
      this.put(v, best.at);
    }
    // Some may have a place after all, now that others are gone.
    const worth = (v: Virtual) => this.s.uses[v.id] / this.s.size[v.id];
    for (const v of [...out].sort((a, b) => worth(b) - worth(a)))
      if (v.fixed) {
        if (!this.clashes(v, v.at)) {
          this.put(v, v.at);
          out.delete(v);
        }
      } else if (this.place(v)) out.delete(v);
    return out;
  }

  /** Most registers that are taken at once. */
  most(): number {
    return this.taken.most(this.steps.length * 2);
  }
}
