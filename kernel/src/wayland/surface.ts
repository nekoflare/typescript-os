// Surfaces: what clients draw, in buffers of shared memory, and the trees
// they make (subsurfaces). A surface keeps a copy of what was committed (its
// texture), so a buffer is its client's again at once.
import { PAGE } from "@/posix/pool";
import type { OpenFile } from "@/posix/vfs";
import { MemoryFile } from "@/posix/vfs";
import type { PagedInode } from "@/posix/vfs";
import { FileNode } from "@/posix/nodes";
import type {
  wl_buffer,
  wl_callback,
  wl_region,
  wl_shm,
  wl_shm_pool,
  wl_subsurface,
  wl_surface,
  wp_presentation_feedback,
  wp_viewport,
} from "./protocols";
import {
  wl_buffer as bufferType,
  wl_callback as callbackType,
  wl_shm_pool as poolType,
} from "./protocols";
import type { Resource } from "./wire";
import type { Server } from "./server";

// ------------------------------------------------------------ pixels

/** Copies n pixels, setting the bits of `or`. */
export function copyPixels(
  dst: Uint32Array,
  d: number,
  src: Uint32Array,
  s: number,
  n: number,
  or: number,
): void {
  if (or === 0) dst.set(src.subarray(s, s + n), d);
  else for (let i = 0; i < n; i++) dst[d + i] = src[s + i] | or;
}
/** Draws n premultiplied pixels over others. */
function blendPixels(
  dst: Uint32Array,
  d: number,
  src: Uint32Array,
  s: number,
  n: number,
): void {
  for (let i = 0; i < n; i++) {
    const p = src[s + i];
    const a = p >>> 24;
    if (a === 255) dst[d + i] = p;
    else if (p !== 0) dst[d + i] = over(p, dst[d + i], 255 - a);
  }
}
function over(p: number, q: number, k: number): number {
  const rb = (q & 0xff00ff) * k + 0x800080;
  const ag = ((q >>> 8) & 0xff00ff) * k + 0x800080;
  return (
    (p +
      (((rb + ((rb >>> 8) & 0xff00ff)) >>> 8) & 0xff00ff) +
      ((ag + ((ag >>> 8) & 0xff00ff)) & 0xff00ff00)) >>>
    0
  );
}

/** [x0, x1) x [y0, y1); empty where x0 >= x1. */
export type Rect = { x0: number; y0: number; x1: number; y1: number };
export const rect = (x: number, y: number, w: number, h: number): Rect => ({
  x0: x,
  y0: y,
  x1: x + w,
  y1: y + h,
});
export function union(a: Rect | null, b: Rect): Rect {
  if (b.x0 >= b.x1 || b.y0 >= b.y1) return a ?? b;
  if (a === null || a.x0 >= a.x1) return { ...b };
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}
function clip(r: Rect, w: number, h: number): Rect {
  return {
    x0: Math.max(0, Math.floor(r.x0)),
    y0: Math.max(0, Math.floor(r.y0)),
    x1: Math.min(w, Math.ceil(r.x1)),
    y1: Math.min(h, Math.ceil(r.y1)),
  };
}

// ------------------------------------------------------------ buffers

/** The longest side of a buffer, or of what's shown of one. */
export const SIDE = 8192;
/** How deep surfaces (and windows) can be in others, parts a region has, and changes that wait for a commit. */
export const DEPTH = 64;
const PARTS = 4096;
const MOVES = 65536;

const ARGB8888 = 0;
const XRGB8888 = 1;
/** wl_shm's errors. */
const INVALID_FORMAT = 0;
const INVALID_STRIDE = 1;
const INVALID_FD = 2;

/** Shared memory a client draws in. */
class ShmPool {
  users = 1;
  constructor(
    private readonly open: OpenFile,
    readonly file: PagedInode,
    public size: number,
  ) {}
  unref(): void {
    if (--this.users === 0) this.open.unref();
  }
}

/** What a client attaches to a surface. */
export abstract class Buffer {
  constructor(
    readonly resource: Resource<typeof wl_buffer>,
    readonly width: number,
    readonly height: number,
    /** Without an alpha channel. */
    readonly opaque: boolean,
  ) {}
  /** Has what's in it brought here, if it isn't, and says when it's there: whether that's needed. */
  fetch(_done: () => void): boolean {
    return false;
  }
  /** Copies r (in it) to its place in `to`, which is as big. */
  abstract read(to: Uint32Array, r: Rect): void;
  release(): void {
    this.resource.send("release");
  }
}

class ShmBuffer extends Buffer {
  constructor(
    resource: Resource<typeof wl_buffer>,
    private readonly pool: ShmPool,
    private readonly offset: number,
    width: number,
    height: number,
    private readonly stride: number,
    format: number,
  ) {
    super(resource, width, height, format === XRGB8888);
    pool.users++;
    resource.data = this;
    resource.onEnd(() => pool.unref());
  }
  read(to: Uint32Array, r: Rect): void {
    readFile(this, to, r, this.pool.file, this.offset, this.stride);
  }
}

/** Buffer.read for one whose pixels are in a file: its first row at `offset`, and `stride` bytes between two. */
export function readFile(
  b: Buffer,
  to: Uint32Array,
  r: Rect,
  file: PagedInode,
  offset: number,
  stride: number,
): void {
  const memory = file.pool;
  const or = b.opaque ? 0xff000000 : 0;
  const row = new Uint8Array((r.x1 - r.x0) * 4);
  for (let y = r.y0; y < r.y1; y++) {
    let pos = offset + y * stride + r.x0 * 4;
    let at = y * b.width + r.x0;
    let n = r.x1 - r.x0;
    if (pos % 4 !== 0) {
      for (let i = 0; i < row.length; i++) {
        const frame = file.frameAt(Math.floor((pos + i) / PAGE));
        row[i] = frame === 0 ? 0 : memory.u8[frame * PAGE + ((pos + i) % PAGE)];
      }
      copyPixels(to, at, new Uint32Array(row.buffer), 0, n, or);
      continue;
    }
    while (n > 0) {
      const k = Math.min(n, (PAGE - (pos % PAGE)) >> 2);
      const frame = file.frameAt(Math.floor(pos / PAGE));
      if (frame !== 0)
        copyPixels(
          to,
          at,
          memory.u32,
          (frame * PAGE + (pos % PAGE)) >> 2,
          k,
          or,
        );
      else to.fill(or, at, at + k);
      pos += k * 4;
      at += k;
      n -= k;
    }
  }
}

/** One color (single_pixel_buffer_v1). */
export class ColorBuffer extends Buffer {
  constructor(
    resource: Resource<typeof wl_buffer>,
    private readonly color: number,
  ) {
    super(resource, 1, 1, color >>> 24 === 255);
    resource.data = this;
  }
  read(to: Uint32Array): void {
    to[0] = this.color;
  }
}

export function bindShm(shm: Resource<typeof wl_shm>): void {
  shm.on({
    create_pool: (id, file, size) => {
      const memory = file.inode;
      if (!(memory instanceof MemoryFile || memory instanceof FileNode)) {
        file.unref();
        return shm.error(INVALID_FD, "not shared memory");
      }
      if (size <= 0) {
        file.unref();
        return shm.error(INVALID_STRIDE, `invalid size (${size})`);
      }
      const pool = new ShmPool(file, memory, size);
      const p: Resource<typeof wl_shm_pool> = shm.make(poolType, id, pool);
      p.onEnd(() => pool.unref()).on({
        create_buffer: (bid, offset, width, height, stride, format) => {
          if (format !== ARGB8888 && format !== XRGB8888)
            p.error(INVALID_FORMAT, `invalid format 0x${format.toString(16)}`);
          if (width > SIDE || height > SIDE)
            p.error(INVALID_STRIDE, "the buffer is too big");
          if (
            offset < 0 ||
            width <= 0 ||
            height <= 0 ||
            stride < width * 4 ||
            offset + stride * height > pool.size
          )
            p.error(INVALID_STRIDE, "invalid width, height or stride");
          new ShmBuffer(
            p.make(bufferType, bid),
            pool,
            offset,
            width,
            height,
            stride,
            format,
          );
        },
        resize: (n) => void (pool.size = Math.max(pool.size, n)),
      });
    },
  });
  shm.send("format", ARGB8888);
  shm.send("format", XRGB8888);
}

// ------------------------------------------------------------ regions

export class Region {
  constructor(private readonly parts: { add: boolean; r: Rect }[] = []) {}
  static bind(r: Resource<typeof wl_region>): void {
    const region = new Region();
    r.data = region;
    const part = (add: boolean, r_: Rect): void => {
      if (region.parts.length >= PARTS)
        r.client.refuse("too many parts of a region");
      region.parts.push({ add, r: r_ });
    };
    r.on({
      add: (x, y, w, h) => part(true, rect(x, y, w, h)),
      subtract: (x, y, w, h) => part(false, rect(x, y, w, h)),
    });
  }
  copy(): Region {
    return new Region(this.parts.slice());
  }
  contains(x: number, y: number): boolean {
    for (let i = this.parts.length - 1; i >= 0; i--) {
      const { add, r } = this.parts[i];
      if (x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1) return add;
    }
    return false;
  }
}

// ------------------------------------------------------------ surfaces

/** What a surface is for: a toplevel's, a popup's, a cursor, ... */
export interface Role {
  readonly name: string;
  /** Its surface has a new state (and may have no contents any more). */
  committed(): void;
  /** Its surface is gone. */
  ended(): void;
}

type Viewport = { x: number; y: number; w: number; h: number } | null;
/** What a commit changes (what isn't there stays). */
type State = {
  buffer?: Buffer | null;
  dx: number;
  dy: number;
  damage: Rect | null;
  bufferDamage: Rect | null;
  scale?: number;
  transform?: number;
  source?: Viewport;
  destination?: { w: number; h: number } | null;
  input?: Region | null;
  frames: Resource<typeof wl_callback>[];
  feedback: Resource<typeof wp_presentation_feedback>[];
  /** Subsurfaces' new places. */
  moves: (() => void)[];
};
const nothing = (): State => ({
  dx: 0,
  dy: 0,
  damage: null,
  bufferDamage: null,
  frames: [],
  feedback: [],
  moves: [],
});

/** wl_surface's errors. */
const INVALID_SCALE = 0;
const INVALID_TRANSFORM = 1;
const INVALID_OFFSET = 3;

export class Surface {
  /** What it shows, texture width by texture height; null: nothing. */
  texture: Uint32Array | null = null;
  tw = 0;
  th = 0;
  private opaque = false;
  /** Its size in its own coordinates. */
  width = 0;
  height = 0;
  private scale = 1;
  private transform = 0;
  private source: Viewport = null;
  private destination: { w: number; h: number } | null = null;
  private input: Region | null = null;
  /** Subsurfaces, from the lowest; itself is among them. */
  private stack: Surface[] = [this];
  private pending = nothing();
  /** Committed while synchronized with its parent, which wasn't yet. */
  cached: State | null = null;
  role: Role | null = null;
  /** A role is for good, even when what had it is gone. */
  roleName: string | null = null;
  sub: Subsurface | null = null;
  alive = true;
  /** How its last commit moved it (attach's x and y, or offset's). */
  offset = { x: 0, y: 0 };
  readonly onEnd: (() => void)[] = [];

  constructor(
    readonly server: Server,
    readonly resource: Resource<typeof wl_surface>,
  ) {
    resource.data = this;
    resource
      .on({
        attach: (b, x, y) => {
          if (resource.version >= 5 && (x !== 0 || y !== 0))
            resource.error(INVALID_OFFSET, "attach with an offset");
          this.pending.buffer = b === null ? null : b.as(Buffer);
          this.pending.dx += x;
          this.pending.dy += y;
        },
        offset: (x, y) => {
          this.pending.dx += x;
          this.pending.dy += y;
        },
        damage: (x, y, w, h) =>
          void (this.pending.damage = union(
            this.pending.damage,
            rect(x, y, w, h),
          )),
        damage_buffer: (x, y, w, h) =>
          void (this.pending.bufferDamage = union(
            this.pending.bufferDamage,
            rect(x, y, w, h),
          )),
        frame: (id) =>
          void this.pending.frames.push(
            resource.client.make(callbackType, 1, id),
          ),
        set_input_region: (r) =>
          void (this.pending.input = r === null ? null : r.as(Region).copy()),
        set_buffer_scale: (n) => {
          if (n < 1) resource.error(INVALID_SCALE, `invalid scale ${n}`);
          this.pending.scale = n;
        },
        set_buffer_transform: (n) => {
          if (n < 0 || n > 7)
            resource.error(INVALID_TRANSFORM, `invalid transform ${n}`);
          this.pending.transform = n;
        },
        commit: () => this.commit(),
      })
      .onEnd(() => {
        this.alive = false;
        this.drop();
        for (const { state } of this.coming.splice(0))
          for (const f of state.feedback) f.send("discarded");
        for (const f of this.onEnd.splice(0)) f();
        this.role?.ended();
        this.sub?.end();
        for (const s of this.stack) if (s !== this) s.sub?.orphan();
        for (const s of [this.pending, this.cached])
          for (const f of s?.feedback ?? []) f.send("discarded");
      });
  }

  setRole(role: Role, refuse: () => never): void {
    if (
      this.role !== null ||
      (this.roleName !== null && this.roleName !== role.name)
    )
      refuse();
    this.role = role;
    this.roleName = role.name;
  }
  get mapped(): boolean {
    return this.texture !== null;
  }
  feedback(f: Resource<typeof wp_presentation_feedback>): void {
    this.pending.feedback.push(f);
  }
  /** Something in its tree moved with the next commit. */
  move(f: () => void): void {
    if (this.pending.moves.length >= MOVES)
      this.resource.client.refuse("too many changes without a commit");
    this.pending.moves.push(f);
  }
  setViewport(
    source: Viewport | undefined,
    destination: { w: number; h: number } | null | undefined,
  ): void {
    if (source !== undefined) this.pending.source = source;
    if (destination !== undefined) this.pending.destination = destination;
  }
  /** Whether there's a buffer, or will be with the next commit. */
  get hasBuffer(): boolean {
    return this.pending.buffer !== undefined
      ? this.pending.buffer !== null
      : this.texture !== null;
  }

  // ------------------------------------------------------------ commits

  /** Commits whose buffer is on its way (fetch), and those after them. */
  private coming: { state: State; there: boolean }[] = [];

  private commit(): void {
    const p = this.pending;
    this.pending = nothing();
    const c = { state: p, there: false };
    const waits =
      p.buffer?.fetch(() => {
        c.there = true;
        this.arrived();
      }) ?? false;
    if (!waits && this.coming.length === 0) return this.committed(p);
    // (There at once, as when the GPU is gone.)
    if (c.there && this.coming.length === 0) return this.committed(p);
    c.there ||= !waits;
    this.coming.push(c);
  }
  private arrived(): void {
    while (this.alive && this.coming.length > 0 && this.coming[0].there)
      this.committed(this.coming.shift()!.state);
  }
  private committed(p: State): void {
    if (this.sub !== null && this.sub.synchronized) {
      this.cached = this.cached === null ? p : merge(this.cached, p);
      return;
    }
    // What was cached before it was desynchronized comes first.
    const c = this.cached;
    this.cached = null;
    this.apply(c === null ? p : merge(c, p));
  }
  /** Its parent's state was applied: what waited for that is, too. */
  private parentApplied(): void {
    const c = this.cached;
    if (c === null || this.sub === null || !this.sub.synchronized) return;
    this.cached = null;
    this.apply(c);
  }
  /** It shows nothing any more. */
  private drop(): void {
    if (this.texture !== null)
      this.resource.client.charge(-4 * this.tw * this.th);
    this.texture = null;
    this.tw = this.th = 0;
  }
  private apply(s: State): void {
    const was = { w: this.width, h: this.height, mapped: this.mapped };
    if (s.scale !== undefined) this.scale = s.scale;
    if (s.transform !== undefined) this.transform = s.transform;
    if (s.source !== undefined) this.source = s.source;
    if (s.destination !== undefined) this.destination = s.destination;
    if (s.input !== undefined) this.input = s.input;
    this.offset = { x: s.dx, y: s.dy };
    let all =
      s.scale !== undefined ||
      s.transform !== undefined ||
      s.source !== undefined ||
      s.destination !== undefined;
    if (s.buffer === null) this.drop();
    else if (s.buffer !== undefined) {
      const b = s.buffer;
      let texture = this.texture;
      if (texture === null || this.tw !== b.width || this.th !== b.height) {
        // (Before there is one: it may be refused.)
        this.drop();
        this.resource.client.charge(b.width * b.height * 4);
        this.texture = texture = new Uint32Array(b.width * b.height);
        this.tw = b.width;
        this.th = b.height;
        all = true;
      }
      this.opaque = b.opaque;
      const r = all
        ? rect(0, 0, b.width, b.height)
        : clip(
            union(
              s.bufferDamage,
              s.damage === null ? rect(0, 0, 0, 0) : this.toBuffer(s.damage),
            ),
            b.width,
            b.height,
          );
      if (r.x0 < r.x1 && r.y0 < r.y1) b.read(texture, r);
      b.release();
    }
    this.resize();
    for (const f of s.moves) f();
    if (
      was.w !== this.width ||
      was.h !== this.height ||
      was.mapped !== this.mapped
    )
      all = true;
    if (all)
      this.damaged(
        rect(0, 0, Math.max(was.w, this.width), Math.max(was.h, this.height)),
      );
    else {
      if (s.damage !== null) this.damaged(s.damage);
      if (s.bufferDamage !== null)
        this.damaged(this.fromBuffer(s.bufferDamage));
    }
    for (const x of this.stack.slice()) if (x !== this) x.parentApplied();
    if (s.frames.length > 0 || s.feedback.length > 0)
      this.server.frames.push({
        surface: this,
        frames: s.frames,
        feedback: s.feedback,
      });
    this.server.schedule();
    this.role?.committed();
  }
  private resize(): void {
    if (this.texture === null) {
      this.width = this.height = 0;
      return;
    }
    const turned = this.transform % 2 === 1;
    this.width =
      this.destination?.w ??
      this.source?.w ??
      Math.floor((turned ? this.th : this.tw) / this.scale);
    this.height =
      this.destination?.h ??
      this.source?.h ??
      Math.floor((turned ? this.tw : this.th) / this.scale);
  }

  // ------------------------------------------------------------ coordinates

  /** Its pixels are its buffer's (SDL's surfaces have a viewport that changes nothing). */
  private get plain(): boolean {
    const { source: s, destination: d, tw, th } = this;
    return (
      this.scale === 1 &&
      this.transform === 0 &&
      (s === null || (s.x === 0 && s.y === 0 && s.w === tw && s.h === th)) &&
      (d === null || (d.w === tw && d.h === th))
    );
  }
  /** Where in its buffer a part of it is, roughly (all of it where that's not simple). */
  private toBuffer(r: Rect): Rect {
    if (this.plain) return r;
    if (
      this.transform === 0 &&
      this.source === null &&
      this.destination === null
    )
      return {
        x0: r.x0 * this.scale,
        y0: r.y0 * this.scale,
        x1: r.x1 * this.scale,
        y1: r.y1 * this.scale,
      };
    return rect(0, 0, this.tw, this.th);
  }
  private fromBuffer(r: Rect): Rect {
    if (this.plain) return r;
    if (
      this.transform === 0 &&
      this.source === null &&
      this.destination === null
    )
      return {
        x0: Math.floor(r.x0 / this.scale),
        y0: Math.floor(r.y0 / this.scale),
        x1: Math.ceil(r.x1 / this.scale),
        y1: Math.ceil(r.y1 / this.scale),
      };
    return rect(0, 0, this.width, this.height);
  }
  /**
   * Which of the buffer's pixels is at each of its columns from x0 to x1, and
   * at each of its rows from y0 to y1: the numbers of a column and a row add
   * up to where it is, however the buffer is turned, cut out and scaled.
   */
  private places(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): { across: Int32Array; down: Int32Array } {
    const { source: s, transform, tw, th } = this;
    // In the buffer's size as it's turned and scaled...
    const turned = transform % 2 === 1;
    const bw = (turned ? th : tw) / this.scale;
    const bh = (turned ? tw : th) / this.scale;
    const at = (n: number, size: number, from: number, part: number): number =>
      from + ((n + 0.5) / size) * part;
    // ...and as it is. (A transform is what was done to the contents: turned
    // counter-clockwise, after being flipped.) What's across in it is down in
    // the buffer if it's turned a quarter.
    const pixel = (part: number, count: number): number =>
      Math.max(0, Math.min(count - 1, Math.floor(part * count)));
    const flipped = transform >= 4;
    const quarter = transform & 3;
    const back = quarter === 1 || quarter === 2;
    const up = quarter === 2 || quarter === 3;
    const across = new Int32Array(x1 - x0);
    for (let x = x0; x < x1; x++) {
      const u = at(x, this.width, s?.x ?? 0, s?.w ?? bw) / bw;
      const part = back !== flipped ? 1 - u : u;
      across[x - x0] = turned ? pixel(part, th) * tw : pixel(part, tw);
    }
    const down = new Int32Array(y1 - y0);
    for (let y = y0; y < y1; y++) {
      const v = at(y, this.height, s?.y ?? 0, s?.h ?? bh) / bh;
      const part = up ? 1 - v : v;
      down[y - y0] = turned ? pixel(part, tw) : pixel(part, th) * tw;
    }
    return { across, down };
  }

  // ------------------------------------------------------------ the tree

  /** A part of it has to be drawn again. */
  damaged(r: Rect): void {
    let x = 0;
    let y = 0;
    let s: Surface = this;
    while (s.sub !== null) {
      x += s.sub.x;
      y += s.sub.y;
      if (s.sub.parent === null) return;
      s = s.sub.parent;
    }
    this.server.damaged(s, {
      x0: r.x0 + x,
      y0: r.y0 + y,
      x1: r.x1 + x,
      y1: r.y1 + y,
    });
  }
  /** The surface its tree hangs from. */
  get root(): Surface {
    return this.sub === null || this.sub.parent === null
      ? this
      : this.sub.parent.root;
  }
  /** How many surfaces it's below. */
  get depth(): number {
    let n = 0;
    for (
      let s: Surface = this;
      s.sub !== null && s.sub.parent !== null;
      s = s.sub.parent
    )
      n++;
    return n;
  }
  /** How many are below it, one under the other (never more than DEPTH, so this ends). */
  get levels(): number {
    let n = 0;
    for (const s of this.stack) if (s !== this) n = Math.max(n, 1 + s.levels);
    return n;
  }
  /** Its tree, from the lowest, and where each is in it. */
  *tree(
    x = 0,
    y = 0,
  ): IterableIterator<{ surface: Surface; x: number; y: number }> {
    if (!this.mapped) return;
    for (const s of this.stack) {
      if (s === this) yield { surface: this, x, y };
      else yield* s.tree(x + s.sub!.x, y + s.sub!.y);
    }
  }
  /** What's there, and where in it. */
  under(
    x: number,
    y: number,
  ): { surface: Surface; x: number; y: number } | null {
    let found: { surface: Surface; x: number; y: number } | null = null;
    for (const t of this.tree())
      if (t.surface.accepts(x - t.x, y - t.y))
        found = { surface: t.surface, x: x - t.x, y: y - t.y };
    return found;
  }
  private accepts(x: number, y: number): boolean {
    return (
      x >= 0 &&
      y >= 0 &&
      x < this.width &&
      y < this.height &&
      (this.input === null || this.input.contains(x, y))
    );
  }
  /** Where it is in its tree. */
  position(): { x: number; y: number } {
    let x = 0;
    let y = 0;
    for (
      let s: Surface = this;
      s.sub !== null && s.sub.parent !== null;
      s = s.sub.parent
    ) {
      x += s.sub.x;
      y += s.sub.y;
    }
    return { x, y };
  }
  add(child: Surface): void {
    this.stack.push(child);
  }
  remove(child: Surface): void {
    this.stack = this.stack.filter((s) => s !== child);
  }
  restack(child: Surface, sibling: Surface, above: boolean): void {
    const at = this.stack.filter((s) => s !== child);
    const i = at.indexOf(sibling);
    if (i < 0) return;
    at.splice(above ? i + 1 : i, 0, child);
    this.stack = at;
    child.damaged(rect(0, 0, child.width, child.height));
  }
  isSibling(s: Surface): boolean {
    return this.stack.includes(s);
  }

  /** Draws it (not the rest of its tree) into w-wide pixels, its top left at (x, y), within r. `bare`: there's nothing below it. */
  draw(
    to: Uint32Array,
    w: number,
    x: number,
    y: number,
    r: Rect,
    bare: boolean,
  ): void {
    const texture = this.texture;
    if (texture === null) return;
    const x0 = Math.max(r.x0, x);
    const x1 = Math.min(r.x1, x + this.width);
    const y0 = Math.max(r.y0, y);
    const y1 = Math.min(r.y1, y + this.height);
    if (x0 >= x1) return;
    if (this.plain) {
      for (let j = y0; j < y1; j++) {
        const from = (j - y) * this.tw + (x0 - x);
        if (bare || this.opaque)
          copyPixels(to, j * w + x0, texture, from, x1 - x0, 0);
        else blendPixels(to, j * w + x0, texture, from, x1 - x0);
      }
      return;
    }
    if (y0 >= y1) return;
    const n = x1 - x0;
    const { across, down } = this.places(x0 - x, y0 - y, x1 - x, y1 - y);
    // Rows that are the buffer's (it's upside down, or cut out) are copied whole.
    let straight = true;
    for (let i = 1; i < n && straight; i++)
      straight = across[i] === across[0] + i;
    const row = straight ? texture : new Uint32Array(n);
    for (let j = y0; j < y1; j++) {
      const line = down[j - y0];
      if (!straight)
        for (let i = 0; i < n; i++) row[i] = texture[line + across[i]];
      const from = straight ? line + across[0] : 0;
      if (bare || this.opaque) copyPixels(to, j * w + x0, row, from, n, 0);
      else blendPixels(to, j * w + x0, row, from, n);
    }
  }
}

/** Two commits as one. */
function merge(a: State, b: State): State {
  if (b.buffer !== undefined && a.buffer != null && a.buffer !== b.buffer)
    a.buffer.release();
  return {
    ...a,
    ...b,
    dx: a.dx + b.dx,
    dy: a.dy + b.dy,
    damage: b.damage === null ? a.damage : union(a.damage, b.damage),
    bufferDamage:
      b.bufferDamage === null
        ? a.bufferDamage
        : union(a.bufferDamage, b.bufferDamage),
    frames: [...a.frames, ...b.frames],
    feedback: [...a.feedback, ...b.feedback],
    moves: [...a.moves, ...b.moves],
  };
}

// ------------------------------------------------------------ subsurfaces

/** wl_subsurface's error. */
const BAD_SURFACE = 0;

export class Subsurface implements Role {
  readonly name = "wl_subsurface";
  x = 0;
  y = 0;
  private sync = true;

  constructor(
    readonly resource: Resource<typeof wl_subsurface>,
    readonly surface: Surface,
    public parent: Surface | null,
  ) {
    surface.sub = this;
    parent?.add(surface);
    const near = (above: boolean) => (r: Resource) => {
      const s = r.as(Surface);
      const p = this.parent;
      if (p === null) return;
      if (s === surface || !p.isSibling(s))
        resource.error(BAD_SURFACE, "not a sibling or the parent");
      p.move(() => p.restack(surface, s, above));
    };
    resource
      .on({
        set_position: (x, y) =>
          this.parent?.move(() => {
            surface.damaged(rect(0, 0, surface.width, surface.height));
            this.x = x;
            this.y = y;
            surface.damaged(rect(0, 0, surface.width, surface.height));
          }),
        place_above: near(true),
        place_below: near(false),
        set_sync: () => void (this.sync = true),
        set_desync: () => {
          this.sync = false;
        },
      })
      .onEnd(() => this.end());
  }
  /** Commits wait for the parent's. */
  get synchronized(): boolean {
    return this.sync || (this.parent?.sub?.synchronized ?? false);
  }
  end(): void {
    const s = this.surface;
    if (s.sub !== this) return;
    s.damaged(rect(0, 0, s.width, s.height));
    this.parent?.remove(s);
    this.parent = null;
    s.sub = null;
    s.role = null;
  }
  /** Its parent is gone: it's not shown any more. */
  orphan(): void {
    this.parent = null;
  }
  committed(): void {}
  ended(): void {}
}

// ------------------------------------------------------------ viewports

/** wp_viewport's errors. */
const BAD_VALUE = 0;
const NO_SURFACE = 3;

export function bindViewport(
  v: Resource<typeof wp_viewport>,
  surface: Surface,
): void {
  const check = (): void => {
    if (!surface.alive) v.error(NO_SURFACE, "the surface is gone");
  };
  v.on({
    set_source: (x, y, w, h) => {
      check();
      if (x === -1 && y === -1 && w === -1 && h === -1)
        return surface.setViewport(null, undefined);
      if (x < 0 || y < 0 || w <= 0 || h <= 0 || w > SIDE || h > SIDE)
        v.error(BAD_VALUE, "invalid source");
      surface.setViewport({ x, y, w, h }, undefined);
    },
    set_destination: (w, h) => {
      check();
      if (w === -1 && h === -1) return surface.setViewport(undefined, null);
      if (w <= 0 || h <= 0 || w > SIDE || h > SIDE)
        v.error(BAD_VALUE, "invalid destination");
      surface.setViewport(undefined, { w, h });
    },
  }).onEnd(() => {
    if (surface.alive) surface.setViewport(null, null);
  });
}
