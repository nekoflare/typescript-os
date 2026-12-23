// An address space of the GPU's, as xe.ts gives programs: what's bound where,
// which has to be known here as a buffer is there for as long as any of it is
// bound (its handle may be closed long before), and is unbound by its own
// name, wherever it is. The tables are the GPU's driver's.

/** What's bound counts who has it, from the moment it's to be until it isn't any more. */
export interface Bound {
  ref(): void;
  unref(): void;
}
/** [start, end) is a stretch of a buffer; or reads as 0 (null). */
type Part<B> = { start: number; end: number; what: B | null; offset: number };

export class Spans<B extends Bound> {
  /** In order, not overlapping. */
  private parts: Part<B>[] = [];
  private readonly places = new Map<B, Set<Part<B>>>();

  get size(): number {
    return this.parts.length;
  }
  /** The first that ends after `at`. */
  private from(at: number): number {
    const { parts } = this;
    let lo = 0;
    let hi = parts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (parts[mid].end <= at) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private note(p: Part<B>): void {
    if (p.what === null) return;
    const all = this.places.get(p.what);
    if (all === undefined) this.places.set(p.what, new Set([p]));
    else all.add(p);
  }
  private forget(p: Part<B>): void {
    if (p.what === null) return;
    const all = this.places.get(p.what)!;
    all.delete(p);
    if (all.size === 0) this.places.delete(p.what);
  }

  /** Nothing's at [start, end) any more. What was there is let go of by whoever calls: a reference to each that's returned. Null: there was nothing. */
  clear(start: number, end: number): B[] | null {
    const { parts } = this;
    const i = this.from(start);
    let n = i;
    const gone: B[] = [];
    const left: Part<B>[] = [];
    for (; n < parts.length && parts[n].start < end; n++) {
      const p = parts[n];
      const kept: Part<B>[] = [];
      if (p.start < start) kept.push({ ...p, end: start });
      if (p.end > end)
        kept.push({ ...p, start: end, offset: p.offset + (end - p.start) });
      if (p.what !== null) {
        if (kept.length === 0) gone.push(p.what);
        else if (kept.length === 2) p.what.ref();
      }
      this.forget(p);
      for (const k of kept) this.note(k);
      left.push(...kept);
    }
    if (n === i) return null;
    parts.splice(i, n - i, ...left);
    return gone;
  }
  /** That's at [start, end) now, which was cleared. */
  put(start: number, end: number, what: B | null, offset: number): void {
    what?.ref();
    const p = { start, end, what, offset };
    this.note(p);
    this.parts.splice(this.from(start), 0, p);
  }
  /** Where something is. */
  of(what: B): { start: number; end: number }[] {
    return [...(this.places.get(what) ?? [])];
  }
  /** What's at an address, and how far into it. */
  find(at: number): { what: B | null; offset: number } | null {
    const p = this.parts[this.from(at)];
    return p === undefined || p.start > at
      ? null
      : { what: p.what, offset: p.offset + (at - p.start) };
  }
  /** All of it goes. */
  end(): B[] {
    const all = this.parts.flatMap((p) => (p.what === null ? [] : [p.what]));
    this.parts = [];
    this.places.clear();
    return all;
  }
}
