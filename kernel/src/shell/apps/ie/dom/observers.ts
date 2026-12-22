// IntersectionObserver and ResizeObserver: told of what they watch as IE
// lays the page out and scrolls it.
import { dress } from "./idl";
import { Element, RAW, host, rectOf, wrap } from "./nodes";
import type { Raw } from "./tree";

type Rect = { x: number; y: number; w: number; h: number };
const NONE: Rect = { x: 0, y: 0, w: 0, h: 0 };
export const observing = {
  /** Has what's changed looked at, in a while. */
  soon: (): void => {},
  task: (f: () => void): void => f(),
};
/** Those that watch something. */
const watching = new Set<{ look(): void }>();
/** The page was laid out again, or scrolled. */
export function placed(): void {
  for (const o of [...watching]) o.look();
}
const elementOf = (e: unknown): Raw => {
  if (!(e instanceof Element)) throw new TypeError("That's not an element.");
  return e[RAW];
};

/** A margin as style sheets have it, in pixels: top, right, bottom, left. */
function margins(s: string, w: number, h: number): number[] {
  const l = s.trim().split(/\s+/);
  const at = (i: number): string => l[i] ?? l[i - 2] ?? l[0] ?? "0";
  return [0, 1, 2, 3].map((i) => {
    const v = parseFloat(at(i)) || 0;
    return at(i).endsWith("%") ? (v * (i % 2 === 0 ? h : w)) / 100 : v;
  });
}

class IntersectionObserver {
  readonly root: unknown;
  readonly rootMargin: string;
  readonly thresholds: number[];
  #f: (l: object[], o: object) => void;
  #seen = new Map<Raw, number>();
  #entries: object[] = [];

  constructor(
    f: (l: object[], o: object) => void,
    o: {
      root?: unknown;
      rootMargin?: string;
      threshold?: number | number[];
    } = {},
  ) {
    if (typeof f !== "function") throw new TypeError("It needs a function.");
    this.#f = f;
    this.root = o.root ?? null;
    this.rootMargin = String(o.rootMargin ?? "0px 0px 0px 0px");
    this.thresholds = [o.threshold ?? 0]
      .flat()
      .map(Number)
      .sort((a, b) => a - b);
  }
  observe(e: unknown): void {
    const n = elementOf(e);
    if (!this.#seen.has(n)) this.#seen.set(n, NaN);
    watching.add(this);
    observing.soon();
  }
  unobserve(e: unknown): void {
    this.#seen.delete(elementOf(e));
    if (this.#seen.size === 0) watching.delete(this);
  }
  disconnect(): void {
    this.#seen.clear();
    this.#entries = [];
    watching.delete(this);
  }
  takeRecords(): object[] {
    return this.#entries.splice(0);
  }
  /** (Ours: the page was laid out or scrolled.) */
  look(): void {
    const v = host.view();
    const box = this.root instanceof Element ? host.box(this.root[RAW]) : null;
    const r = box ?? { x: 0, y: host.scroll(), w: v.width, h: v.height };
    const m = margins(this.rootMargin, r.w, r.h);
    const area = {
      ...{ x: r.x - m[3], y: r.y - m[0] },
      ...{ w: r.w + m[1] + m[3], h: r.h + m[0] + m[2] },
    };
    for (const [n, was] of this.#seen) {
      const b = host.box(n);
      const at = b ?? NONE;
      const x = Math.max(at.x, area.x);
      const y = Math.max(at.y, area.y);
      const w = Math.min(at.x + at.w, area.x + area.w) - x;
      const h = Math.min(at.y + at.h, area.y + area.h) - y;
      const on = b !== null && w >= 0 && h >= 0;
      const ratio = !on ? 0 : at.w * at.h > 0 ? (w * h) / (at.w * at.h) : 1;
      // Which of the thresholds it's past (0: it isn't there at all).
      const step = on
        ? 1 + this.thresholds.filter((t) => ratio >= t).length
        : 0;
      if (step === was) continue;
      this.#seen.set(n, step);
      this.#entries.push({
        target: wrap(n),
        isIntersecting: on && (step > 1 || this.thresholds[0] === 0),
        intersectionRatio: ratio,
        boundingClientRect: rectOf(at),
        intersectionRect: rectOf(on ? { x, y, w, h } : NONE),
        rootBounds: rectOf(area),
        time: performance.now(),
      });
    }
    if (this.#entries.length > 0)
      observing.task(() => {
        const l = this.takeRecords();
        if (l.length > 0) this.#f.call(this, l, this);
      });
  }
}

class ResizeObserver {
  #f: (l: object[], o: object) => void;
  #seen = new Map<Raw, string>();
  constructor(f: (l: object[], o: object) => void) {
    if (typeof f !== "function") throw new TypeError("It needs a function.");
    this.#f = f;
  }
  observe(e: unknown): void {
    this.#seen.set(elementOf(e), "");
    watching.add(this);
    observing.soon();
  }
  unobserve(e: unknown): void {
    this.#seen.delete(elementOf(e));
    if (this.#seen.size === 0) watching.delete(this);
  }
  disconnect(): void {
    this.#seen.clear();
    watching.delete(this);
  }
  /** (Ours, too.) */
  look(): void {
    const l: object[] = [];
    for (const [n, was] of this.#seen) {
      const { w, h } = host.box(n) ?? NONE;
      if (was === `${w} ${h}`) continue;
      this.#seen.set(n, `${w} ${h}`);
      const size = [{ inlineSize: w, blockSize: h }];
      l.push({
        target: wrap(n),
        contentRect: rectOf({ x: 0, y: host.scroll(), w, h }),
        ...{ borderBoxSize: size, contentBoxSize: size },
      });
    }
    if (l.length > 0) observing.task(() => this.#f.call(this, l, this));
  }
}
dress("IntersectionObserver", IntersectionObserver);
dress("ResizeObserver", ResizeObserver);
