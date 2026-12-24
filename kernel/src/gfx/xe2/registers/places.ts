// Where each virtual register goes, once it's known from when to when each of
// its pieces is taken (stretches.ts).
import { CompilerError } from "../ir";
import type { Inst, Operand, Virtual } from "../machine";
import { GRF, GRFS, HIGH, SIZE } from "../machine";
import { pieceOf, writtenAt } from "./stretches";
import type { Stretches } from "./stretches";
import type { Stay, Step } from "./steps";

/** Some bytes of a register, taken for a while. */
type Taken = {
  readonly by: Virtual;
  readonly from: number;
  readonly to: number;
  /** Bytes of the register. */
  readonly low: number;
  readonly high: number;
};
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

export class Places {
  /** By register. */
  private readonly taken: Taken[][] = Array.from({ length: GRFS }, () => []);
  private readonly near = new Map<Virtual, Near[]>();
  /** Where one that has no place yet would be, going by what's near it. */
  private readonly wish = new Map<Virtual, number>();

  /** `keep`: r0 is nobody's but those's that are there from the start. */
  constructor(
    private readonly steps: readonly Step[],
    private readonly virtuals: readonly Virtual[],
    private readonly s: Stretches,
    private readonly registers: number,
    private readonly keep: boolean,
  ) {
    for (const v of virtuals) if (v.fixed) this.put(v, v.at);
    const near = (v: Virtual, of: Virtual, byte: number) => {
      if (v.fixed || v === of) return;
      const all = this.near.get(v);
      if (all === undefined) this.near.set(v, [{ of, byte }]);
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
  }

  private named(v: Virtual): boolean {
    for (let p = this.s.base[v.id]; p < this.s.base[v.id + 1]; p++)
      if (this.s.when[p].length > 0) return true;
    return false;
  }

  /** Calls `each` for all it takes of registers if it's at `at`, a stretch at a time, until that says false. */
  private parts(
    v: Virtual,
    at: number,
    each: (nr: number, t: Taken) => boolean,
  ): boolean {
    const size = pieceOf(v);
    const { base, when } = this.s;
    for (let p = base[v.id]; p < base[v.id + 1]; p++) {
      const n = p - base[v.id];
      const start = at + n * size;
      const end = at + Math.min(v.bytes, (n + 1) * size);
      const nr = Math.floor(start / GRF);
      const [low, high] = [start - nr * GRF, end - nr * GRF];
      for (let k = 0; k < when[p].length; k += 2) {
        const [from, to] = [when[p][k], when[p][k + 1]];
        if (!each(nr, { by: v, from, to, low, high })) return false;
      }
    }
    return true;
  }
  private put(v: Virtual, at: number): void {
    v.at = at;
    this.parts(v, at, (nr, t) => (this.taken[nr].push(t), true));
  }
  private take(v: Virtual): void {
    this.parts(v, v.at, (nr) => {
      this.taken[nr] = this.taken[nr].filter((t) => t.by !== v);
      return true;
    });
    if (!v.fixed) v.at = -1;
  }

  /** Whether two can't both be where they are: `a` in the register already, `b` maybe at `at`. */
  private clash(a: Taken, b: Taken, at: number): boolean {
    if (a.to < b.from || b.to < a.from) return false;
    if (a.high <= b.low || b.high <= a.low) return false;
    // What dies in the instruction that makes the other one.
    if (a.to === b.from) return !this.follows(b.by, at, a.by, a.by.at, a.to);
    if (b.to === a.from) return !this.follows(a.by, a.by.at, b.by, at, b.to);
    return true;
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
    return i.src.every((s) => {
      if (s.file !== "virtual" || s.virtual !== from) return true;
      if (s.address >= 0) return false;
      const other = fromAt + s.byte;
      if (other === begin && SIZE[s.type] === SIZE[i.dst!.type])
        return step(s, i.exec, false) === apart;
      // (Another part of it: whole registers further on, for one.)
      const rows = Math.ceil(i.exec / s.width);
      const values =
        (rows - 1) * s.vstride + (Math.min(s.width, i.exec) - 1) * s.hstride;
      const length = (values + 1) * SIZE[s.type];
      return other + length <= begin || begin + bytes <= other;
    });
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
    return this.allowed(v, at) && this.free(v, at);
  }
  private free(v: Virtual, at: number): boolean {
    return this.parts(v, at, (nr, t) =>
      this.taken[nr].every((o) => !this.clash(o, t, at)),
    );
  }

  private *candidates(v: Virtual): Generator<number> {
    const align = this.align(v);
    const last = (v.high ? GRFS : this.registers) * GRF - v.bytes;
    if (align === GRF)
      for (let at = v.high ? HIGH * GRF : 0; at <= last; at += GRF) yield at;
    else {
      // What's packed is from the end on, in registers that others of its kind
      // have some of already if there are any, so as not to begin new ones.
      const [from, to] = this.span(v);
      for (const begun of [true, false])
        for (let nr = this.registers - 1; nr >= 0; nr--) {
          const some = this.taken[nr].some(
            (t) => t.from <= to && t.to >= from && t.high - t.low < GRF,
          );
          if (some !== begun) continue;
          for (let at = 0; at + v.bytes <= GRF; at += align)
            yield nr * GRF + at;
        }
    }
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
    const near = this.near.get(v) ?? [];
    const good: number[] = [];
    for (const { of, byte } of near) {
      const at = of.at >= 0 ? of.at : this.wish.get(of);
      if (at !== undefined) good.push(at + byte);
    }
    let at = good.find((g) => this.fits(v, g));
    // Those near it that have no place yet should find one that goes with this.
    const later = near.filter(
      ({ of }) => of.at < 0 && !of.fixed && !this.wish.has(of),
    );
    if (at === undefined && later.length > 0)
      for (const c of this.candidates(v))
        if (this.fits(v, c) && this.fits(later[0].of, c + later[0].byte)) {
          at = c;
          break;
        }
    if (at === undefined)
      for (const c of this.candidates(v))
        if (this.fits(v, c)) {
          at = c;
          break;
        }
    if (at === undefined) return false;
    this.put(v, at);
    for (const { of, byte } of later)
      if (this.fits(of, at + byte)) this.wish.set(of, at + byte);
    return true;
  }

  /**
   * Gives all of them a place, in that order, and says who got none. If one
   * finds none, those have to go that are named least for the room they take:
   * itself, or whoever is where it could be. `stay`: they can't.
   */
  fill(order: readonly Virtual[], stay: Stay | null) {
    const out = new Set<Virtual>();
    for (const v of order) {
      if (!this.named(v) || this.place(v)) continue;
      if (stay === null) return null;
      const cost = (o: Virtual) =>
        stay.has(o) || o.high
          ? Infinity
          : this.s.uses[o.id] / this.s.size[o.id];
      let least = cost(v);
      let best: { at: number; who: Set<Virtual> } | null = null;
      for (const at of this.candidates(v)) {
        if (!this.allowed(v, at)) continue;
        const who = new Set<Virtual>();
        this.parts(v, at, (nr, t) => {
          for (const o of this.taken[nr])
            if (this.clash(o, t, at)) who.add(o.by);
          return true;
        });
        let sum = 0;
        for (const o of who) sum += cost(o);
        if (sum < least) [least, best] = [sum, { at, who }];
      }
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
        if (this.free(v, v.at)) {
          this.put(v, v.at);
          out.delete(v);
        }
      } else if (this.place(v)) out.delete(v);
    return out;
  }

  /** Most registers that are taken at once. */
  most(): number {
    const change = new Int32Array(this.steps.length * 2 + 3);
    for (const all of this.taken) {
      let end = -2;
      for (const t of [...all].sort((a, b) => a.from - b.from)) {
        if (t.to <= end) continue;
        change[Math.max(t.from, end + 1) + 1]++;
        change[t.to + 2]--;
        end = t.to;
      }
    }
    let [now, most] = [0, 0];
    for (const c of change) most = Math.max(most, (now += c));
    return most;
  }
}
