// Which stretches of something that has addresses are nobody's: of video
// memory (vram.ts), and of the GGTT's addresses (ggtt.ts).

export class Ranges {
  /** By address; no two touch each other. */
  private readonly holes: { at: number; end: number }[];

  constructor(at: number, end: number) {
    this.holes = [{ at, end }];
  }

  get free(): number {
    let n = 0;
    for (const h of this.holes) n += h.end - h.at;
    return n;
  }

  /** Calls `f` with each hole, by address. */
  each(f: (at: number, end: number) => void): void {
    for (const h of this.holes) f(h.at, h.end);
  }

  /** Out of the smallest hole that has it (small things so fill what's broken up already), or -1. */
  take(size: number, align: number): number {
    let best = -1;
    let at = -1;
    for (let i = 0; i < this.holes.length; i++) {
      const h = this.holes[i]!;
      const from = Math.ceil(h.at / align) * align;
      if (from + size > h.end) continue;
      const b = best < 0 ? null : this.holes[best]!;
      if (b !== null && h.end - h.at >= b.end - b.at) continue;
      best = i;
      at = from;
    }
    if (best >= 0) this.cut(at, at + size);
    return at;
  }

  /** Whether all of it is free. */
  has(at: number, end: number): boolean {
    return at >= end || this.holes.some((h) => h.at <= at && end <= h.end);
  }

  /** What's free of it isn't any more. */
  cut(at: number, end: number): void {
    if (at >= end) return;
    for (let i = this.holes.length - 1; i >= 0; i--) {
      const h = this.holes[i]!;
      if (h.end <= at || h.at >= end) continue;
      const rest: { at: number; end: number }[] = [];
      if (h.at < at) rest.push({ at: h.at, end: at });
      if (end < h.end) rest.push({ at: end, end: h.end });
      this.holes.splice(i, 1, ...rest);
    }
  }

  /** It's free again. Throws if any of it is already: somebody gave back what isn't theirs. */
  give(at: number, end: number): void {
    let i = this.holes.findIndex((h) => h.end >= at);
    if (i < 0) i = this.holes.length;
    const before = this.holes[i];
    const touches = before !== undefined && before.end === at;
    const next = this.holes[touches ? i + 1 : i];
    if (next !== undefined && next.at < end)
      throw new Error(`arc: 0x${at.toString(16)} is free already`);
    const joins = next !== undefined && next.at === end;
    if (touches && joins) {
      before.end = next.end;
      this.holes.splice(i + 1, 1);
    } else if (touches) before.end = end;
    else if (joins) next.at = at;
    else this.holes.splice(i, 0, { at, end });
  }
}
