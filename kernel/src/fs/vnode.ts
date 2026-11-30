// What filesystems are made of, and what a driver for one has to say.
//
// A driver (driver.ts has the list of them; tmpfs.ts is one) makes a FileSystem, whose
// root is a Directory of its own kind, whose entries are Directories, RegularFiles,
// Symlinks and Specials of its own kinds. All it does is in the abstract methods
// below. Everything else is the same for all of them: paths, permissions, mounts and
// watching (vfs.ts), keeping files' pages in memory and mapping them (RegularFile,
// here), what clients hold (server.ts).
//
// A driver's methods are ordinary functions that give their result at once. One that
// needs something that isn't in memory yet throws a Wait for it; once that's there,
// the whole call is made again, from the start. So a method must have read all it
// needs before it changes anything: then nobody sees half of a change, and a driver
// for a disk is written as if the disk were memory (block.ts has the cache for that).
// What's only noted (saveAttributes, RegularFile.touched) doesn't wait: it's written by
// sync().
//
// Names are strings of bytes: a character for each byte, whatever it means in UTF-8.
import { fail } from "./errors";
import { PAGE } from "./frames";
import type { Frames } from "./frames";

/** A node's type and permissions, as every Unix has them. */
export const S_IFMT = 0o170000;
export const S_IFSOCK = 0o140000;
export const S_IFLNK = 0o120000;
export const S_IFREG = 0o100000;
export const S_IFBLK = 0o060000;
export const S_IFDIR = 0o040000;
export const S_IFCHR = 0o020000;
export const S_IFIFO = 0o010000;
export const S_ISUID = 0o4000;
export const S_ISGID = 0o2000;
export const S_ISVTX = 0o1000;
/** What's wanted of a node. */
export const R_OK = 4;
export const W_OK = 2;
export const X_OK = 1;

/** The longest a file can be. */
const FILE_MAX = 2 ** 43;

/** Thrown by a driver for what isn't there yet: the call is made again after that. */
export class Wait {
  constructor(readonly ready: Promise<unknown>) {}
}

/** Who asks. */
export type Credentials = { uid: number; gid: number; groups: readonly number[] };
export const ROOT: Credentials = { uid: 0, gid: 0, groups: [] };

/** Milliseconds since 1970, which whoever starts the filesystem knows. */
let clock: () => number = () => 0;
export function setClock(f: () => number): void {
  clock = f;
}
export const now = (): number => clock();

let nextDevice = 1;
let nextVnode = 1;

/** A filesystem that's there: a driver's. */
export abstract class FileSystem {
  /** Its number, which stat() says. */
  readonly dev = nextDevice++;
  /** Where it's mounted, once it is. */
  mount: Mount | null = null;
  /** Vnodes of it that clients hold. */
  held = 0;
  /** Files with pages that aren't where they're kept yet. */
  readonly changedFiles = new Set<RegularFile>();

  constructor(
    /** Its driver's name. */
    readonly type: string,
    readonly frames: Frames,
    /** It can't be written at all. */
    private readonly fixed = false,
  ) {}
  get readOnly(): boolean {
    return this.fixed || (this.mount?.readOnly ?? false);
  }

  // ---- For a driver to say

  abstract readonly root: Directory;
  /** How much room there is, in pages (available: to others than root), and how many files there may be. */
  space(): { total: number; free: number; available: number; files: number; filesFree: number } {
    const { total, available, reserve } = this.frames;
    return { total, free: available, available: Math.max(0, available - reserve), files: 0, filesFree: 0 };
  }
  /** Writes what's only in memory (attributes, directories) to where it's kept: files' pages were. */
  protected flush?(): void;
  /** It's about to be unmounted, synced: what's left to write (it may throw a Wait, and is called again). */
  finish(): void {}
  /** It isn't mounted any more. */
  unmounted(): void {}
  /** Something's changed that sync() would write. */
  get unsynced(): boolean {
    return this.changedFiles.size > 0;
  }

  // ----

  sync(): void {
    for (const f of [...this.changedFiles]) f.flush();
    this.flush?.();
  }
}

/** A filesystem, mounted. */
export class Mount {
  constructor(
    readonly fs: FileSystem,
    /** The directory it covers (null: it's the root). */
    readonly covered: Directory | null,
    /** What it's made of: a device, or whatever says what it's for. */
    readonly source: string,
    readonly readOnly = false,
    /** Set-ID bits of programs on it mean nothing. */
    readonly noSuid = false,
  ) {}
}

/** Who wants to know of changes to a node (or, a directory, to what's in it). */
export type Watcher = () => void;

export abstract class Vnode {
  /** Among all that were ever there: that's how clients speak of it. */
  readonly id = nextVnode++;
  nlink = 1;
  atime: number;
  mtime: number;
  ctime: number;
  rdev = 0;
  /** Clients that keep it: it goes when there are none of these, and no names. */
  holds = 0;
  watchers: Set<Watcher> | null = null;
  /** The directories it was found in: who watches those hears of it. */
  readonly parents = new Set<Directory>();

  constructor(
    readonly fs: FileSystem,
    /** Type and permissions. */
    public mode: number,
    public uid: number,
    public gid: number,
  ) {
    this.atime = this.mtime = this.ctime = now();
  }

  // ---- For a driver to say, if there's something to

  /** Its number in its filesystem. */
  get ino(): number {
    return this.id;
  }
  get size(): number {
    return 0;
  }
  /** In 512-byte blocks. */
  get blocks(): number {
    return 0;
  }
  /** What's above (mode, owner, times) was changed: to be noted, not yet written. */
  saveAttributes(): void {}
  /** It has no names, and nobody keeps it. */
  protected destroy(): void {}

  // ----

  get type(): number {
    return this.mode & S_IFMT;
  }
  allows(who: Credentials, want: number): boolean {
    if (who.uid === 0) return (want & X_OK) === 0 || this.type === S_IFDIR || (this.mode & 0o111) !== 0;
    const shift = who.uid === this.uid ? 6 : who.gid === this.gid || who.groups.includes(this.gid) ? 3 : 0;
    return ((this.mode >> shift) & want) === want;
  }
  check(who: Credentials, want: number): void {
    if (!this.allows(who, want)) fail("EACCES");
  }
  owned(who: Credentials): boolean {
    return who.uid === 0 || who.uid === this.uid;
  }
  /** A client keeps it, whether or not it has names. */
  hold(): void {
    if (this.holds++ === 0) this.fs.held++;
  }
  release(count: number): void {
    if ((this.holds -= count) === 0) this.fs.held--;
    this.released();
  }
  /** A name or a hold went. */
  released(): void {
    if (this.nlink <= 0 && this.holds === 0) this.destroy();
  }
  /** Something about it changed. */
  notify(): void {
    if (this.watchers !== null) for (const w of this.watchers) w();
    for (const d of this.parents) if (d.watchers !== null) for (const w of d.watchers) w();
  }
}

// ------------------------------------------------------------ directories

/** What's to be made. */
export type New = {
  /** S_IFREG, S_IFDIR, S_IFLNK, S_IFIFO, S_IFSOCK, S_IFCHR or S_IFBLK. */
  type: number;
  mode: number;
  uid: number;
  gid: number;
  /** A link's. */
  target?: string;
  /** A device's. */
  rdev?: number;
  /** What a file has in it already (bytes that stay as they are: the driver may keep them). */
  contents?: Uint8Array;
};

export type Entry = { name: string; node: Vnode };

export abstract class Directory extends Vnode {
  /** Where it is, which a walk finds out: its parent (itself for a root) and name there. */
  parent: Directory = this;
  name = "";
  /** What's mounted on it. */
  mountedHere: Mount | null = null;
  /** What's in it is for the client to say, who is told this and the rest of the path (null: it's ordinary). */
  readonly portal: string | null = null;

  // ---- For a driver to say. Names and permissions were checked.

  abstract find(name: string): Vnode | undefined;
  abstract list(): Entry[];
  abstract isEmpty(): boolean;
  /** Makes an entry, which isn't there. */
  abstract create(name: string, what: New, who: Credentials): Vnode;
  /** Another name for a node of this filesystem. */
  abstract link(name: string, node: Vnode, who: Credentials): void;
  /** Takes an entry away (a directory's is empty), and one of its node's links. */
  abstract unlink(name: string, node: Vnode): void;
  /** Moves an entry, in place of the one there (which goes as by unlink) if there is one. */
  abstract move(name: string, node: Vnode, to: Directory, toName: string, old: Vnode | undefined): void;
}

// ------------------------------------------------------------ links and the rest

export abstract class Symlink extends Vnode {
  abstract readonly target: string;
  override get size(): number {
    return this.target.length;
  }
}

/** A pipe's, a socket's or a device's name: what's behind it is whoever's that opens it. */
export class Special extends Vnode {}

// ------------------------------------------------------------ files

/** Pages whose frames are kept together. */
const CHUNK = 64;
/** Files whose pages are kept elsewhere too, so that memory can do without those that weren't changed. */
const cached = new Set<RegularFile>();

/**
 * A file: its pages are kept in frames, from which they're read, written and
 * mapped. The driver says what's in those that aren't there yet, and where they're
 * kept besides (if they are).
 */
export abstract class RegularFile extends Vnode {
  /** Frames by page (0: none yet), CHUNK of them at a time. */
  private readonly chunks = new Map<number, Int32Array>();
  private frameCount = 0;
  /** Pages that aren't as they're kept. */
  private readonly changedPages = new Set<number>();
  /** In the middle of a call: none of its pages may go. */
  private busy = false;
  /** Counts changes of what's in it. */
  version = 0;
  /** Clients that have its frames mapped: those it doesn't need any more wait until there are none. */
  mapped = 0;
  private limbo: number[] = [];

  // ---- For a driver to say

  abstract override get size(): number;
  /** Page `index`, which begins before the end, into `page` (all zeros so far). */
  protected abstract fill(index: number, page: Uint8Array): void;
  /** Makes it that long. (Its pages past that are the caller's to forget.) */
  protected abstract resize(length: number): void;
  /** The page as it's in memory anyway, frames or not (null: it isn't). It may be shorter; the rest is zeros. */
  protected view(_index: number): Uint8Array | null {
    return null;
  }
  /** Writes page `index` to where it's kept; not there where the frames are all there is. */
  protected store?(index: number, page: Uint8Array): void;

  // ----

  override get blocks(): number {
    return this.frameCount * (PAGE / 512);
  }
  private frame(i: number): number {
    const c = this.chunks.get(Math.floor(i / CHUNK));
    return c === undefined ? 0 : c[i % CHUNK];
  }
  /** Page i's frame, with what's in it; 0 if there's no room for it. */
  private load(i: number, root: boolean): number {
    const f = this.frame(i);
    if (f !== 0) return f;
    const { frames } = this.fs;
    let frame = frames.take(root);
    if (frame === 0 && reclaim(64)) frame = frames.take(root);
    if (frame === 0) return 0;
    frames.clear(frame);
    try {
      if (i * PAGE < this.size) this.fill(i, frames.bytes(frame));
    } catch (e) {
      frames.give(frame);
      throw e;
    }
    const at = Math.floor(i / CHUNK);
    let c = this.chunks.get(at);
    if (c === undefined) this.chunks.set(at, (c = new Int32Array(CHUNK)));
    c[i % CHUNK] = frame;
    if (this.frameCount++ === 0 && this.store !== undefined) cached.add(this);
    return frame;
  }
  /** The frames of `count` pages from `first` on, to be mapped (0: past the end, or no room). */
  pages(first: number, count: number, root: boolean): Int32Array {
    const n = Math.max(0, Math.min(count, Math.ceil(this.size / PAGE) - first));
    const out = new Int32Array(n);
    for (let i = 0; i < n; i++) if ((out[i] = this.load(first + i, root)) === 0) break;
    return out;
  }
  /** Nobody has its frames mapped (any more). */
  unmapped(): void {
    for (const f of this.limbo) this.fs.frames.give(f);
    this.limbo = [];
  }

  /** What's in it is something else now: not what had its set-ID bits. */
  changed(): void {
    this.version++;
    this.mtime = this.ctime = now();
    if (this.mode & (S_ISUID | S_ISGID)) this.mode &= ~(S_ISUID | (this.mode & 0o10 ? S_ISGID : 0));
    this.saveAttributes();
    this.notify();
  }
  /** Page `index` is about to be written where it's mapped. */
  touched(index: number): void {
    this.dirty(index);
    this.changed();
  }
  private dirty(index: number): void {
    if (this.store === undefined) return;
    this.changedPages.add(index);
    this.fs.changedFiles.add(this);
  }
  read(out: Uint8Array, pos: number): number {
    const n = Math.max(0, Math.min(out.length, this.size - pos));
    for (let i = 0; i < n; ) {
      const page = Math.floor((pos + i) / PAGE);
      const off = (pos + i) % PAGE;
      const k = Math.min(PAGE - off, n - i);
      let frame = this.frame(page);
      const seen = frame === 0 ? this.view(page) : null;
      if (frame === 0 && seen === null && (frame = this.load(page, true)) === 0) fail("ENOSPC");
      if (seen === null) out.set(this.fs.frames.bytes(frame, off, off + k), i);
      else {
        const have = Math.max(0, Math.min(k, seen.length - off));
        if (have > 0) out.set(seen.subarray(off, off + have), i);
        if (have < k) out.fill(0, i + have, i + k);
      }
      i += k;
    }
    return n;
  }
  write(data: Uint8Array, pos: number, root: boolean): number {
    const end = pos + data.length;
    if (end > FILE_MAX) fail("EFBIG");
    if (data.length === 0) return 0;
    const first = Math.floor(pos / PAGE);
    const last = Math.floor((end - 1) / PAGE);
    this.busy = true;
    try {
      // All its pages, before any changes; as many as there's room for.
      let have = 0;
      for (let p = first; p <= last; p++, have++) if (this.load(p, root) === 0) break;
      if (have === 0) fail("ENOSPC");
      const n = Math.min(data.length, (first + have) * PAGE - pos);
      if (pos + n > this.size) this.resize(pos + n);
      for (let i = 0; i < n; ) {
        const p = Math.floor((pos + i) / PAGE);
        const off = (pos + i) % PAGE;
        const k = Math.min(PAGE - off, n - i);
        this.fs.frames.bytes(this.frame(p), off).set(data.subarray(i, i + k));
        this.dirty(p);
        i += k;
      }
      this.changed();
      return n;
    } finally {
      this.busy = false;
    }
  }
  truncate(length: number): void {
    if (length > FILE_MAX) fail("EFBIG");
    const was = this.size;
    // What's past the end of the last page must read as zeros if the file grows again.
    const part = length < was && length % PAGE !== 0 ? Math.floor(length / PAGE) : -1;
    const frame = part >= 0 ? this.load(part, true) : 0;
    this.resize(length);
    if (frame !== 0) {
      this.fs.frames.bytes(frame, length % PAGE).fill(0);
      this.dirty(part);
    }
    if (length < was) this.drop(Math.ceil(length / PAGE));
    this.changed();
  }
  /** Forgets the frames from page `from` on. */
  protected drop(from: number): void {
    for (const [at, c] of [...this.chunks]) {
      const first = Math.max(0, from - at * CHUNK);
      for (let i = first; i < CHUNK; i++) if (c[i] !== 0) this.forget(at * CHUNK + i);
      if (first === 0) this.chunks.delete(at);
    }
  }
  private forget(i: number): void {
    const c = this.chunks.get(Math.floor(i / CHUNK))!;
    if (this.mapped > 0) this.limbo.push(c[i % CHUNK]);
    else this.fs.frames.give(c[i % CHUNK]);
    c[i % CHUNK] = 0;
    this.changedPages.delete(i);
    if (--this.frameCount === 0) cached.delete(this);
  }
  /** Writes the pages that changed to where they're kept. */
  flush(): void {
    if (this.store === undefined) return;
    for (const i of [...this.changedPages].sort((a, b) => a - b)) {
      const f = this.frame(i);
      if (f !== 0) this.store(i, this.fs.frames.bytes(f));
      // (Where it's mapped, writing it again isn't noticed.)
      if (this.mapped === 0) this.changedPages.delete(i);
    }
    if (this.changedPages.size === 0) this.fs.changedFiles.delete(this);
  }
  /** Nobody would notice if it were forgotten and made again. */
  get idle(): boolean {
    return this.mapped === 0 && this.changedPages.size === 0 && !this.busy;
  }
  /** Forgets up to `count` pages that are kept elsewhere as they are: how many. */
  evict(count: number): number {
    if (this.mapped > 0 || this.busy) return 0;
    let n = 0;
    for (const [at, c] of this.chunks)
      for (let i = 0; i < CHUNK && n < count; i++)
        if (c[i] !== 0 && !this.changedPages.has(at * CHUNK + i)) {
          this.forget(at * CHUNK + i);
          n++;
        }
    return n;
  }
  protected override destroy(): void {
    this.drop(0);
    this.version++;
    this.fs.changedFiles.delete(this);
  }
}

/** Makes room for pages, of those that are kept elsewhere: whether there's some. */
function reclaim(count: number): boolean {
  let n = 0;
  for (const f of [...cached]) {
    if (n >= count) break;
    // (Asked for longest ago, so it goes to the end of the line.)
    cached.delete(f);
    n += f.evict(count - n);
    if (f.blocks > 0) cached.add(f);
  }
  return n > 0;
}
