// DRM's sync objects: what programs wait for, and have jobs wait for. One has
// a fence (fence.ts), or a timeline of them, by points that grow. It can be a
// file, which others may be given, and so can what's in it (a sync file:
// syncfile.ts). Any driver's.
import { fileOf, newFd } from "../calls";
import { EINVAL, ENOENT, ENOMEM, EOPNOTSUPP, ETIME, fail } from "../errno";
import { FD, OPEN } from "../abi";
import type { Thread } from "../process";
import { OpenFile, WaitQueue } from "../vfs";
import { Numbered, sized } from "./driver";
import type { Args } from "./driver";
import { DONE, all } from "./fence";
import type { Fence } from "./fence";
import { Nameless, SyncFile } from "./syncfile";

// ------------------------------------------------------------ sync objects

/** Sync objects there can be, and points of one that aren't over. */
const OBJECTS_MAX = 262144;
const POINTS_MAX = 16384;
/** Handles a call takes at once. */
const HANDLES_MAX = 65536;
let objects = 0;

export class SyncObject {
  private refs = 0;
  /** Null: nothing was submitted for it yet. */
  private fence: Fence | null = null;
  /** A timeline: its points that aren't over yet, or are but have one before them that isn't. */
  private points: { at: number; fence: Fence }[] | null = null;
  /** All up to there are over; the last there is. */
  private base = 0;
  private last = 0;
  /** It has another fence, or another point. */
  readonly changed = new WaitQueue();

  constructor(t: Thread) {
    if (objects >= t.kernel.room(OBJECTS_MAX)) fail(ENOMEM);
    objects++;
  }
  ref(): this {
    this.refs++;
    return this;
  }
  unref(): void {
    if (--this.refs === 0) objects--;
  }

  /** It has that one instead of whatever it had. */
  replace(f: Fence | null): void {
    this.fence = f;
    this.points = null;
    this.changed.wake();
  }
  /** Its timeline goes on to that point (which is where the last one is, if that's later). */
  add(at: number, f: Fence): void {
    if (this.points === null) {
      // (What it had before is the timeline's beginning.)
      this.points =
        this.fence !== null && this.fence.pending
          ? [{ at: 0, fence: this.fence }]
          : [];
      this.fence = null;
      this.base = this.last = 0;
    }
    this.last = Math.max(this.last, at);
    const { points } = this;
    this.prune();
    const before = points[points.length - 1];
    if (before === undefined && !f.pending) this.base = this.last;
    // (Whoever waits for either waits for the same then.)
    else if (
      before !== undefined &&
      before.at !== 0 &&
      (!f.pending || before.fence === f)
    )
      before.at = this.last;
    else {
      if (points.length >= POINTS_MAX) fail(ENOMEM);
      points.push({ at: this.last, fence: f });
    }
    this.changed.wake();
  }
  private prune(): void {
    const { points } = this;
    if (points === null) return;
    let n = 0;
    while (n < points.length && !points[n].fence.pending)
      this.base = points[n++].at;
    if (n > 0) points.splice(0, n);
  }
  /** What's over when all up to that point is (0: all there is); null: it has nothing there yet. */
  at(point: number): Fence | null {
    if (point === 0 && this.points === null) return this.fence;
    if (this.points === null || point > this.last) return null;
    this.prune();
    const { points } = this;
    if (point === 0) return all(points.map((p) => p.fence));
    if (point <= this.base) return DONE;
    const upTo = points.findIndex((p) => p.at >= point);
    return all(points.slice(0, upTo + 1).map((p) => p.fence));
  }
  /** How far its timeline is; or `submitted`, has been given things to do. */
  value(submitted: boolean): number {
    if (this.points === null) return 0;
    this.prune();
    return submitted ? this.last : this.base;
  }
}

/** One as a file, which others may be given. */
class SyncObjectFile extends OpenFile {
  constructor(readonly object: SyncObject) {
    super(new Nameless(0), OPEN.O_RDWR);
    object.ref();
  }
  read(): number {
    return fail(EINVAL);
  }
  write(): number {
    return fail(EINVAL);
  }
  override poll(): number {
    return 0;
  }
  protected override closed(): void {
    this.object.unref();
  }
}

// ------------------------------------------------------------ the calls

const CREATE = 0xbf;
const DESTROY = 0xc0;
const HANDLE_TO_FD = 0xc1;
const FD_TO_HANDLE = 0xc2;
const WAIT = 0xc3;
const RESET = 0xc4;
const SIGNAL = 0xc5;
const TIMELINE_WAIT = 0xca;
const QUERY = 0xcb;
const TRANSFER = 0xcc;
const TIMELINE_SIGNAL = 0xcd;
/** Their structures' bytes (<drm/drm.h>). */
const SIZES = new Map([
  [CREATE, 8],
  [DESTROY, 8],
  [HANDLE_TO_FD, 24],
  [FD_TO_HANDLE, 24],
  [WAIT, 40],
  [RESET, 16],
  [SIGNAL, 16],
  [TIMELINE_WAIT, 48],
  [QUERY, 24],
  [TRANSFER, 32],
  [TIMELINE_SIGNAL, 24],
]);

const CREATE_SIGNALED = 1;
/** Of a sync file's fence, not of the object; and at a point of its timeline. */
const AS_SYNC_FILE = 1;
const AT_POINT = 2;
const WAIT_ALL = 1;
const WAIT_FOR_SUBMIT = 2;
const WAIT_AVAILABLE = 4;
/** (Only a hint.) */
const WAIT_DEADLINE = 8;
const LAST_SUBMITTED = 1;
/** How long a transfer waits for there to be something (ms), as Linux's does. */
const SUBMIT_MS = 5000;

/** What a call that waits has found so far: a fence stays the one that's waited for, whatever its object has by then. */
type Waiting = {
  objects: SyncObject[];
  points: number[];
  fences: (Fence | null)[];
};

/** What a file of a device has of them, by its own numbers. */
export class SyncObjects {
  private readonly mine = new Numbered<SyncObject>();

  /** ENOENT if there's none of that number. */
  find(handle: number): SyncObject {
    return this.mine.get(handle) ?? fail(ENOENT);
  }
  closed(): void {
    for (const o of this.mine.values()) o.unref();
    this.mine.clear();
  }

  /** One of SYNCOBJ_*; null: it's none of those. */
  control(t: Thread, request: number, data: Uint8Array): number | null {
    const n = request & 0xff;
    const size = SIZES.get(n);
    if (size === undefined || ((request >>> 8) & 0xff) !== 0x64) return null;
    return sized(data, size, (a) => this.call(t, n, a));
  }
  private call(t: Thread, n: number, a: Args): number {
    switch (n) {
      case CREATE: {
        const flags = a.u32(4);
        if (flags & ~CREATE_SIGNALED) return fail(EINVAL);
        const o = new SyncObject(t);
        if (flags & CREATE_SIGNALED) o.replace(DONE);
        a.put32(0, this.mine.add(o.ref()));
        return 0;
      }
      case DESTROY: {
        if (a.u32(4) !== 0) return fail(EINVAL);
        const o = this.mine.delete(a.u32(0));
        if (o === undefined) return fail(EINVAL);
        o.unref();
        return 0;
      }
      case HANDLE_TO_FD:
        return this.toFile(t, a);
      case FD_TO_HANDLE:
        return this.fromFile(t, a);
      case WAIT:
        return this.wait(t, a, {
          points: null,
          timeout: a.i64(8),
          count: a.u32(16),
          flags: a.u32(20),
          known: WAIT_ALL | WAIT_FOR_SUBMIT | WAIT_DEADLINE,
          first: 24,
        });
      case TIMELINE_WAIT:
        return this.wait(t, a, {
          points: a.u64(8),
          timeout: a.i64(16),
          count: a.u32(24),
          flags: a.u32(28),
          known: WAIT_ALL | WAIT_FOR_SUBMIT | WAIT_AVAILABLE | WAIT_DEADLINE,
          first: 32,
        });
      case RESET:
      case SIGNAL: {
        if (a.u32(12) !== 0 || a.u32(8) === 0) return fail(EINVAL);
        const all = this.several(t, a.u64(0), a.u32(8));
        for (const o of all) o.replace(n === SIGNAL ? DONE : null);
        return 0;
      }
      case TIMELINE_SIGNAL: {
        if (a.u32(20) !== 0 || a.u32(16) === 0) return fail(EINVAL);
        const all = this.several(t, a.u64(0), a.u32(16));
        const points = pointsAt(t, a.u64(8), all.length);
        all.forEach((o, i) => o.add(points[i], DONE));
        return 0;
      }
      case QUERY: {
        const flags = a.u32(20);
        if (flags & ~LAST_SUBMITTED || a.u32(16) === 0) return fail(EINVAL);
        const all = this.several(t, a.u64(0), a.u32(16));
        const out = new Uint32Array(all.length * 2);
        all.forEach((o, i) => {
          const v = o.value(flags !== 0);
          out[i * 2] = v % 2 ** 32;
          out[i * 2 + 1] = Math.floor(v / 2 ** 32);
        });
        t.writeBytes(a.u64(8), new Uint8Array(out.buffer));
        return 0;
      }
      case TRANSFER:
        return this.transfer(t, a);
    }
    return fail(EOPNOTSUPP);
  }

  private several(t: Thread, at: number, count: number): SyncObject[] {
    if (count > HANDLES_MAX) return fail(ENOMEM);
    const b = t.readBytes(at, count * 4);
    const handles = new Uint32Array(b.buffer, b.byteOffset, count);
    return Array.from(handles, (h) => this.find(h));
  }

  private toFile(t: Thread, a: Args): number {
    const flags = a.u32(4);
    const point = a.u64(16);
    if (flags & ~(AS_SYNC_FILE | AT_POINT) || a.u32(12) !== 0)
      return fail(EINVAL);
    let f: OpenFile;
    if (flags & AS_SYNC_FILE) {
      const o = this.find(a.u32(0));
      f = new SyncFile(o.at(flags & AT_POINT ? point : 0) ?? fail(EINVAL));
    } else {
      if (flags !== 0 || point !== 0) return fail(EINVAL);
      f = new SyncObjectFile(this.mine.get(a.u32(0)) ?? fail(EINVAL));
    }
    a.put32(8, newFd(t, f, FD.FD_CLOEXEC));
    return 0;
  }
  private fromFile(t: Thread, a: Args): number {
    const flags = a.u32(4);
    const point = a.u64(16);
    if (flags & ~(AS_SYNC_FILE | AT_POINT) || a.u32(12) !== 0)
      return fail(EINVAL);
    const f = fileOf(t, a.i32(8));
    if (flags & AS_SYNC_FILE) {
      if (!(f instanceof SyncFile)) return fail(EINVAL);
      const o = this.find(a.u32(0));
      if (flags & AT_POINT && point !== 0) o.add(point, f.fence);
      else o.replace(f.fence);
      return 0;
    }
    if (flags !== 0 || point !== 0 || !(f instanceof SyncObjectFile))
      return fail(EINVAL);
    a.put32(0, this.mine.add(f.object.ref()));
    return 0;
  }

  private wait(
    t: Thread,
    a: Args,
    o: {
      points: number | null;
      timeout: number;
      count: number;
      flags: number;
      known: number;
      first: number;
    },
  ): number {
    if (o.flags & ~o.known) return fail(EINVAL);
    if (o.count === 0) return 0;
    let w = t.call.syncobjs as Waiting | undefined;
    const later = (o.flags & (WAIT_FOR_SUBMIT | WAIT_AVAILABLE)) !== 0;
    if (w === undefined) {
      const objects = this.several(t, a.u64(0), o.count);
      const points =
        o.points === null || o.points === 0
          ? objects.map(() => 0)
          : pointsAt(t, o.points, o.count);
      w = { objects, points, fences: objects.map(() => null) };
    }
    const { objects, points, fences } = w;
    let first = -1;
    let ready = 0;
    objects.forEach((x, i) => {
      const f = (fences[i] ??= x.at(points[i]));
      if (f === null && !later) return fail(EINVAL);
      if (f === null || (f.pending && !(o.flags & WAIT_AVAILABLE))) return;
      if (first < 0) first = i;
      ready++;
    });
    if (ready === o.count || (ready > 0 && !(o.flags & WAIT_ALL))) {
      a.put32(o.first, first);
      return 0;
    }
    // (Nanoseconds of the monotonic clock's, which is the kernel's.)
    const deadline = o.timeout / 1e6;
    if (t.timedOut || deadline <= t.kernel.now()) return fail(ETIME);
    t.call.syncobjs = w;
    return t.block(
      objects.flatMap((x, i) => {
        const f = fences[i];
        if (f === null) return [x.changed];
        return o.flags & WAIT_AVAILABLE ? [] : f.queues();
      }),
      deadline > FOREVER ? Infinity : deadline,
    );
  }

  private transfer(t: Thread, a: Args): number {
    const flags = a.u32(24);
    if (a.u32(28) !== 0 || flags & ~WAIT_FOR_SUBMIT) return fail(EINVAL);
    const from = this.find(a.u32(0));
    const to = this.find(a.u32(4));
    const f = from.at(a.u64(8));
    if (f === null) {
      if (flags === 0) return fail(EINVAL);
      const deadline = (t.call.deadline ??= t.kernel.now() + SUBMIT_MS);
      if (t.timedOut) return fail(ETIME);
      return t.block([from.changed], deadline);
    }
    const point = a.u64(16);
    if (point === 0) to.replace(f);
    else to.add(point, f);
    return 0;
  }
}
/** Later than that is never (ms: some 30 years). */
const FOREVER = 1e12;

function pointsAt(t: Thread, at: number, count: number): number[] {
  const b = t.readBytes(at, count * 8);
  const d = new DataView(b.buffer, b.byteOffset, b.length);
  return Array.from({ length: count }, (_, i) => {
    const hi = d.getUint32(i * 8 + 4, true);
    return hi < 0x200000
      ? hi * 2 ** 32 + d.getUint32(i * 8, true)
      : fail(EINVAL);
  });
}
