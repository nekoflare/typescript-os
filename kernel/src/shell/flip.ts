// The pixels of a window whose app is in another agent, so that what the
// desktop composites is always a whole frame, and neither side waits for the
// other. There are three: the app draws into pixels of its own, and what's
// changed of a frame that's done is copied into the one of two buffers in
// shared memory that the desktop doesn't have. A message says so ("frame"),
// from which on the desktop composites that one, and says it does ("shown"):
// the other is free then. A frame done before that is part of the next.
import type { Surface } from "@/fb";

type Area = { x0: number; y0: number; x1: number; y1: number };
/** A frame: which buffer it's in, of which window's buffers, and what changed. */
export type Flip = Area & { of: number; buffer: number };

function join(a: Area | null, b: Area): Area {
  if (a === null) return { ...b };
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

let lastNumber = 0;

/** The two buffers of a window that big, one after the other, and their number: a window's next ones (it's resized) have another. */
export function newBuffers(width: number, height: number): Uint32Array {
  const n = width * height;
  const shared = new Uint32Array(new SharedArrayBuffer((2 * n + 1) * 4));
  shared[2 * n] = ++lastNumber;
  return shared;
}

/** The app's side: the surface it draws on. */
export class BackBuffer implements Surface {
  readonly pixels: Uint32Array;
  readonly number: number;
  /** The buffer the desktop doesn't have; null: it hasn't said yet that it has the last. */
  private free: number | null = 1;
  /** What each has yet to be given, and what the desktop has yet to hear of. */
  private readonly stale: (Area | null)[] = [null, null];
  private changed: Area | null = null;

  /** `shared`: newBuffers()'s, which the other side gets. */
  constructor(
    readonly shared: Uint32Array,
    readonly width: number,
    readonly height: number,
  ) {
    this.pixels = new Uint32Array(width * height);
    this.number = shared[2 * width * height];
  }

  /** What's been drawn is what the desktop sees at first: for before it has the buffers. */
  begin(): void {
    this.shared.set(this.pixels, 0);
    this.stale[1] = { x0: 0, y0: 0, x1: this.width, y1: this.height };
  }

  /** A frame's done, which changed that: what the desktop is told; null: nothing yet. */
  publish(x0: number, y0: number, x1: number, y1: number): Flip | null {
    const area = { x0, y0, x1, y1 };
    this.changed = join(this.changed, area);
    for (const k of [0, 1]) this.stale[k] = join(this.stale[k], area);
    return this.next();
  }
  /** The desktop has that buffer now: a frame it's told of then, if there was one since. */
  shown(of: number, buffer: number): Flip | null {
    if (of !== this.number || this.free !== null) return null;
    this.free = 1 - buffer;
    return this.next();
  }

  private next(): Flip | null {
    const { free: buffer, changed } = this;
    if (buffer === null || changed === null) return null;
    const area = this.stale[buffer]!;
    const w = this.width;
    const at = buffer * w * this.height;
    if (area.x0 <= 0 && area.x1 >= w)
      this.shared.set(
        this.pixels.subarray(area.y0 * w, area.y1 * w),
        at + area.y0 * w,
      );
    else
      for (let y = area.y0; y < area.y1; y++)
        this.shared.set(
          this.pixels.subarray(y * w + area.x0, y * w + area.x1),
          at + y * w + area.x0,
        );
    this.stale[buffer] = null;
    this.changed = null;
    this.free = null;
    return { of: this.number, buffer, ...changed };
  }
}

/** The desktop's side: what it composites. */
export class FrontBuffer implements Surface {
  pixels: Uint32Array;
  readonly number: number;

  constructor(
    private readonly shared: Uint32Array,
    readonly width: number,
    readonly height: number,
  ) {
    this.number = shared[2 * width * height];
    this.pixels = this.part(0);
  }
  private part(buffer: number): Uint32Array {
    const n = this.width * this.height;
    return this.shared.subarray(buffer * n, (buffer + 1) * n);
  }
  /** Composites that frame from now on: whether it's one of its buffers'. */
  flip(f: Flip): boolean {
    if (f.of !== this.number || (f.buffer !== 0 && f.buffer !== 1))
      return false;
    this.pixels = this.part(f.buffer);
    return true;
  }
}

/** What's composited of a window whose buffers are `shared`: as it was, if they're the same. */
export function frontOf(
  was: Surface | undefined,
  shared: Uint32Array,
  width: number,
  height: number,
): Surface {
  const s = new FrontBuffer(shared, width, height);
  return was instanceof FrontBuffer && was.number === s.number ? was : s;
}
