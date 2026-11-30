// A disk's blocks, kept in memory: what a driver for a filesystem on one reads and
// writes it through, as if it were all there (it throws a Wait where it isn't, as
// vnode.ts says); and its vnodes.
import type { BlockDevice } from "./driver";
import { RegularFile, Directory, Wait } from "./vnode";
import type { Vnode } from "./vnode";

type Cached = { data: Uint8Array; dirty: boolean };

/** A filesystem's vnodes by their numbers there: one for each, as long as that matters to anybody. */
export class VnodeCache {
  private readonly vnodes = new Map<number, Vnode>();
  constructor(private readonly limit = 4096) {}

  /** The vnode, made if it isn't there (which may throw a Wait). */
  get(ino: number, make: () => Vnode): Vnode {
    const v = this.vnodes.get(ino) ?? make();
    // (The one asked for last is the last to go.)
    this.vnodes.delete(ino);
    this.vnodes.set(ino, v);
    if (this.vnodes.size > this.limit) this.trim();
    return v;
  }
  /** It's no more. */
  delete(ino: number): void {
    this.vnodes.delete(ino);
  }
  private trim(): void {
    let left = this.vnodes.size - Math.floor(this.limit * 0.9);
    for (const [ino, v] of this.vnodes) {
      if (left <= 0) return;
      // (Directories are what others are in.)
      if (v.holds > 0 || v.watchers !== null || v instanceof Directory) continue;
      if (v instanceof RegularFile) {
        if (!v.idle) continue;
        v.evict(Infinity);
      }
      this.vnodes.delete(ino);
      left--;
    }
  }
}

/** Blocks a cache keeps at least: more than any one method of a driver's needs at once (or it would never have them all). */
const LIMIT_MIN = 256;

export class BlockCache {
  private readonly limit: number;
  private readonly blocks = new Map<number, Cached>();
  private readonly coming = new Map<number, Promise<void>>();
  /** A block that couldn't be read or written: why, for whoever asks next. */
  private failed: unknown = null;

  constructor(
    readonly device: BlockDevice,
    /** Blocks it keeps (but for those that were changed, which it keeps until they're written). */
    limit = 4096,
  ) {
    this.limit = Math.max(LIMIT_MIN, limit);
  }

  /** A block's bytes: to look at, or (changed() tells of it) to change. */
  get(block: number): Uint8Array {
    if (this.failed !== null) {
      const e = this.failed;
      this.failed = null;
      throw e;
    }
    const c = this.blocks.get(block);
    if (c === undefined) throw new Wait(this.fetch(block));
    // (The one looked at last is the last to go.)
    this.blocks.delete(block);
    this.blocks.set(block, c);
    return c.data;
  }
  /** Asks for blocks that will be needed, without waiting for them. */
  ahead(block: number, count: number): void {
    for (let b = block; b < block + count && b < this.device.blocks; b++) if (!this.blocks.has(b)) void this.fetch(b);
  }
  private fetch(block: number): Promise<void> {
    let p = this.coming.get(block);
    if (p === undefined) {
      p = this.device.read(block, 1).then(
        (data) => {
          this.coming.delete(block);
          this.blocks.set(block, { data, dirty: false });
          this.trim();
        },
        (e: unknown) => {
          this.coming.delete(block);
          this.failed = e;
        },
      );
      this.coming.set(block, p);
    }
    return p;
  }
  private trim(): void {
    if (this.blocks.size <= this.limit) return;
    for (const [b, c] of this.blocks) {
      if (this.blocks.size <= this.limit) return;
      if (!c.dirty) this.blocks.delete(b);
    }
  }
  /** A block's bytes were changed. */
  changed(block: number): void {
    const c = this.blocks.get(block);
    if (c !== undefined) c.dirty = true;
  }
  /** A block that will be written whole: it needn't be read. */
  blank(block: number): Uint8Array {
    const data = new Uint8Array(this.device.blockSize);
    this.blocks.set(block, { data, dirty: true });
    return data;
  }
  /** Writes what was changed: throws a Wait until that's done. */
  flush(): void {
    if (this.failed !== null) {
      const e = this.failed;
      this.failed = null;
      throw e;
    }
    const dirty = [...this.blocks].filter(([, c]) => c.dirty).sort(([a], [b]) => a - b);
    if (dirty.length === 0) return;
    const write = async (): Promise<void> => {
      try {
        for (const [b, c] of dirty) {
          c.dirty = false;
          await this.device.write(b, c.data);
        }
        await this.device.flush();
        this.trim();
      } catch (e) {
        for (const [, c] of dirty) c.dirty = true;
        this.failed = e;
      }
    };
    throw new Wait(write());
  }
}
