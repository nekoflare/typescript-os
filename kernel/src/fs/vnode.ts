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
// for a disk is written as if the disk were memory (block.ts has what that takes: a
// cache of blocks, and files whose pages go from there and back by themselves).
// What's only noted (saveAttributes, destroy) doesn't wait: it's written by flush(),
// which takes its time.
//
// Names are strings of bytes: a character for each byte, whatever it means in UTF-8.
import { device } from "./devices";
import { FsError, fail } from "./errors";
import { PAGE } from "./frames";
import type { Frames, Keeper } from "./frames";
import type { NotedDevice } from "./block";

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
/** What such a function gives, made again as often as it has to wait. */
export async function settle<T>(f: () => T): Promise<T> {
  for (;;) {
    try {
      return f();
    } catch (e) {
      if (!(e instanceof Wait)) throw e;
      try {
        await e.ready;
      } catch {
        // (Whoever asks again hears of it.)
      }
    }
  }
}

/** Who asks. */
export type Credentials = {
  uid: number;
  gid: number;
  groups: readonly number[];
};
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
  /** Its number, which stat() says: the device's it's on, or one that no device has. */
  dev = device(0, nextDevice++);
  /** Where it's mounted, once it is. */
  mount: Mount | null = null;
  /** The disk it's on, if it's on one. */
  readonly device?: NotedDevice;
  /** Vnodes of it that clients hold, and files that they have mapped. */
  held = 0;
  readonly mapped = new Set<RegularFile>();
  /** Files with pages that aren't where they're kept yet, or are on their way there. */
  readonly changedFiles = new Set<Keeper>();
  /** Files with pages that may be written where they're mapped, which nobody hears of. */
  readonly mappedFiles = new Set<Keeper>();
  private syncing: Promise<void> = Promise.resolve();
  /** Something that was written is lost: why, for whoever syncs next. */
  failure: unknown = null;
  /** Nothing of it is written any more: it was unmounted, or its disk is gone. */
  over = false;

  constructor(
    /** Its driver's name. */
    readonly type: string,
    readonly frames: Frames,
    /** It can't be written at all. */
    private readonly fixed = false,
  ) {}
  /** It can't be written, by its driver either. */
  get unwritable(): boolean {
    return this.fixed || (this.mount?.readOnly ?? false);
  }
  get readOnly(): boolean {
    return this.unwritable || this.over || (this.mount?.ended ?? false);
  }

  // ---- For a driver to say

  abstract readonly root: Directory;
  /** It wasn't unmounted as it should be, the last time. */
  readonly unclean: boolean = false;
  /** The longest a name can be, in bytes. */
  readonly nameMax: number = 255;
  /** What it calls itself. */
  get label(): string {
    return "";
  }
  /** How much room there is, in pages (available: to others than root), and how many files there may be. */
  space(): {
    total: number;
    free: number;
    available: number;
    files: number;
    filesFree: number;
  } {
    const { total, available, reserve } = this.frames;
    return {
      total,
      free: available,
      available: Math.max(0, available - reserve),
      files: 0,
      filesFree: 0,
    };
  }
  /** Writes what's only in memory (attributes, directories) to where it's kept: files' pages were. */
  protected flush?(): Promise<void>;
  /** It's about to be unmounted, synced: what's left to write. */
  finish?(): Promise<void>;
  /** It isn't mounted any more. */
  unmounted(): void {}
  /** Something's changed that sync() would write, or have the disk keep (where it refused to, only who asks for a sync has it asked again). */
  get unsynced(): boolean {
    return this.changedFiles.size > 0 || (this.device?.due ?? false);
  }
  /** Before anything of it is written: that it's in use is, if it says so. */
  begin(): Promise<void> {
    return Promise.resolve();
  }

  // ----

  /** There's something for sync() to do. */
  get pending(): boolean {
    return !this.over && !this.unwritable && this.unsynced;
  }
  /** It's unmounted, or its disk is gone: nothing of it is written from now on. What wasn't is lost. */
  abandon(): void {
    if (this.over) return;
    if (this.pending || this.device?.unflushed)
      this.failure ??= new FsError("EIO", "it wasn't written");
    this.over = true;
    for (const f of new Set([...this.changedFiles, ...this.mappedFiles]))
      f.giveUp();
  }
  /**
   * Writes all that's only in memory to where it's kept: settles once it's there. What
   * can't be written is tried again by the next. (`unasked`: nobody hears what comes of
   * it, so what was lost is told to the next who asks.)
   */
  sync(unasked = false): Promise<void> {
    // (One at a time: what changes meanwhile is for the next.)
    const before = this.syncing;
    const now = (async () => {
      await before.catch(() => {});
      let e: unknown = null;
      if (!this.over) {
        await Promise.all(
          [...new Set([...this.changedFiles, ...this.mappedFiles])].map((f) =>
            f.writeBack().catch((x: unknown) => void (e ??= x)),
          ),
        );
        try {
          await this.flush?.();
          await this.device?.flush();
        } catch (x) {
          e ??= x;
        }
      }
      if (!unasked) {
        e = this.failure ?? e;
        this.failure = null;
      }
      if (e !== null) throw e;
    })();
    now.catch(() => {});
    this.syncing = now;
    return now;
  }
}

/** A filesystem, mounted. */
export class Mount {
  /** Everything of it is written: it's about to be unmounted. */
  finished = false;
  /** That didn't work: why. */
  problem: unknown = null;
  /** The power's about to go: it can't be written any more. */
  ended = false;
  constructor(
    readonly fs: FileSystem,
    /** The directory it covers (null: it's the root). */
    readonly covered: Directory | null,
    /** What it's made of: a device, or whatever says what it's for. */
    readonly source: string,
    readonly readOnly = false,
    /** Set-ID bits of programs on it mean nothing. */
    readonly noSuid = false,
    /** Nor do devices on it: they can't be opened. */
    readonly noDev = false,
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
  /** Its driver needs it, whether or not anybody else does. */
  get pinned(): boolean {
    return false;
  }
  /** It's a program that's about to be run (or what loads it). */
  willRun(): void {}
  /** What's above (mode, owner, times) was changed: to be noted, not yet written. */
  saveAttributes(): void {}
  /** It was read. */
  wasRead(): void {
    this.atime = now();
  }
  /** It has no names, and nobody keeps it. */
  protected destroy(): void {}

  // ----

  get type(): number {
    return this.mode & S_IFMT;
  }
  allows(who: Credentials, want: number): boolean {
    if (who.uid === 0)
      return (
        (want & X_OK) === 0 ||
        this.type === S_IFDIR ||
        (this.mode & 0o111) !== 0
      );
    const shift =
      who.uid === this.uid
        ? 6
        : who.gid === this.gid || who.groups.includes(this.gid)
          ? 3
          : 0;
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
  /** Whoever keeps it won't for long, as the system ends: it goes now, if it has no names. */
  letGo(): void {
    if (this.nlink <= 0) this.destroy();
  }
  /** Something about it changed. */
  notify(): void {
    if (this.watchers !== null) for (const w of this.watchers) w();
    for (const d of this.parents)
      if (d.watchers !== null) for (const w of d.watchers) w();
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
  /** What readdir() says of them: their numbers and types. */
  listing(): { name: string; ino: number; type: number }[] {
    return this.list().map(({ name, node }) => ({
      name,
      ino: node.ino,
      type: node.type,
    }));
  }
  /** Entries' vnodes that are in memory: those that something is mounted on are. */
  known(): Entry[] {
    return this.list();
  }
  abstract isEmpty(): boolean;
  /** Makes an entry, which isn't there. */
  abstract create(name: string, what: New, who: Credentials): Vnode;
  /** Another name for a node of this filesystem. */
  abstract link(name: string, node: Vnode, who: Credentials): void;
  /** Whether renaming a node of its to a name it's found by already changes anything: where case doesn't matter, how it's written. */
  respells(_node: Vnode, _name: string): boolean {
    return false;
  }
  /** Takes an entry away (a directory's is empty), and one of its node's links. */
  abstract unlink(name: string, node: Vnode): void;
  /** Moves an entry, in place of the one there (which goes as by unlink) if there is one. */
  abstract move(
    name: string,
    node: Vnode,
    to: Directory,
    toName: string,
    old: Vnode | undefined,
  ): void;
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
/** What a file is made longer by is written in pieces of so many bytes, and so many of them at once. */
const ZEROS = 1 << 18;
const ZEROS_MAX = 64;

/**
 * A file: its pages are kept in frames, from which they're read, written and
 * mapped. For a driver that has nothing but those frames (tmpfs.ts), or what it can
 * tell at once, this is all; one that keeps files on a disk extends block.ts's BlockFile.
 */
export abstract class RegularFile extends Vnode {
  /** Frames by page (0: none yet), CHUNK of them at a time, and how many those are; the CHUNK that was begun first comes first. */
  private readonly chunks = new Map<number, Int32Array>();
  protected frameCount = 0;
  /** The pages a call is in the middle of (null: there's none): they may not go. */
  protected busy: { from: number; to: number } | null = null;
  /** Counts changes of what's in it. */
  version = 0;
  private maps = 0;
  private limbo: number[] = [];

  // ---- For a driver to say

  abstract override get size(): number;
  /** Puts what's in page `index`, which begins before the end, into `page` (all zeros so far). */
  protected fill(_index: number, _page: Uint8Array): void {}
  /** Makes it that long. (Its pages past that are the caller's to forget.) */
  protected abstract resize(length: number): void;
  /** The page as it's in memory anyway, frames or not (null: it isn't). It may be shorter; the rest is zeros. */
  protected view(_index: number): Uint8Array | null {
    return null;
  }

  // ---- For BlockFile to say

  /** What has a place or none is so many bytes together (which divide a page, or are pages). */
  protected get unit(): number {
    return PAGE;
  }

  /** What's in it is brought from where it's kept. */
  protected get kept(): boolean {
    return false;
  }
  /** Brings pages `first` to `first + count` (which begin before the end), as far as there's memory: how many of the first are there then. Throws a Wait where one of the first `need` is on its way. */
  protected bring(_first: number, count: number, _need: number): number {
    return count;
  }
  /** Pages are about to be written, it being `size` long then: there's a place for them where they're kept. */
  protected reserve(
    _first: number,
    _count: number,
    _size: number,
    _root: boolean,
  ): void {}
  /** A page was written (or may be, from now on, where it's mapped). */
  protected dirty(_index: number, _mapped: boolean): void {}
  /** It's about to be cut short. */
  protected beforeCut(): void {}
  /** Or to be `size` long, which is more: what's mapped of its last page may be written past its end so far without a word. */
  protected beforeGrowth(_size: number, _root: boolean): void {}
  /** A page is here now, or isn't any more. */
  protected came(): void {}
  protected went(_index: number): void {}
  protected mappedChanged(): void {}

  // ----

  override get blocks(): number {
    return this.frameCount * (PAGE / 512);
  }
  protected frame(i: number): number {
    const c = this.chunks.get(Math.floor(i / CHUNK));
    return c === undefined ? 0 : c[i % CHUNK];
  }
  /** Page i is in that frame. */
  protected place(i: number, frame: number): void {
    const at = Math.floor(i / CHUNK);
    let c = this.chunks.get(at);
    if (c === undefined) this.chunks.set(at, (c = new Int32Array(CHUNK + 1)));
    c[i % CHUNK] = frame;
    c[CHUNK]++;
    this.frameCount++;
    this.came();
  }
  /** Page i's frame, with what's in it (which is here: bring()); 0 if there's no room for it. */
  private load(i: number, root: boolean): number {
    const f = this.frame(i);
    if (f !== 0 || (this.kept && i * PAGE < this.size)) return f;
    const { frames } = this.fs;
    const frame = frames.take(root);
    if (frame === 0) return 0;
    frames.clear(frame);
    if (i * PAGE < this.size) this.fill(i, frames.bytes(frame));
    this.place(i, frame);
    return frame;
  }
  /** There's no frame for it: there may be once some have been cleaned. */
  private full(): never {
    const cleaned = this.fs.frames.clean();
    if (cleaned !== null) throw new Wait(cleaned);
    return fail("ENOSPC");
  }
  /** The frames of `count` pages from `first` on, as many as there are, to be mapped (0: past the end, or no room). */
  pages(first: number, count: number, root: boolean): Int32Array {
    const n = Math.max(0, Math.min(count, Math.ceil(this.size / PAGE) - first));
    const out = new Int32Array(n);
    if (n === 0) return out;
    const here = this.bring(first, n, 1);
    for (let i = 0; i < here; i++)
      if ((out[i] = this.load(first + i, root)) === 0) break;
    if (out[0] === 0) {
      const cleaned = this.fs.frames.clean();
      if (cleaned !== null) throw new Wait(cleaned);
    }
    return out;
  }
  /** Clients that have its frames mapped: those it doesn't need any more wait until there are none. */
  get mapped(): number {
    return this.maps;
  }
  addMapping(): void {
    if (this.maps++ > 0) return;
    this.fs.mapped.add(this);
    this.mappedChanged();
  }
  removeMapping(): void {
    if (--this.maps > 0) return;
    this.fs.mapped.delete(this);
    for (const f of this.limbo) this.fs.frames.give(f);
    this.limbo = [];
    this.mappedChanged();
  }

  /** What's in it is something else now: not what had its set-ID bits. */
  changed(): void {
    this.version++;
    this.mtime = this.ctime = now();
    if (this.mode & (S_ISUID | S_ISGID))
      this.mode &= ~(S_ISUID | (this.mode & 0o10 ? S_ISGID : 0));
    this.saveAttributes();
    this.notify();
  }
  /** What it's about to be given would be lost. */
  private mayChange(): void {
    if (this.fs.over) fail("EIO");
  }
  /** It grows: what was written past its end where it's mapped was nowhere, and reads as zeros. */
  private clearEnd(): void {
    const end = this.size;
    const frame = end % PAGE === 0 ? 0 : this.frame(Math.floor(end / PAGE));
    if (frame !== 0) this.fs.frames.bytes(frame, end % PAGE).fill(0);
  }
  /** Page `index` is about to be written where it's mapped. */
  touched(index: number): void {
    this.mayChange();
    // (It was cut meanwhile: what's written there is nowhere.)
    if (this.frame(index) === 0) return;
    this.reserve(index, 1, this.size, false);
    this.dirty(index, true);
    this.changed();
  }
  read(out: Uint8Array, pos: number): number {
    const n = Math.max(0, Math.min(out.length, this.size - pos));
    if (n === 0) return 0;
    const first = Math.floor(pos / PAGE);
    const count = Math.floor((pos + n - 1) / PAGE) + 1 - first;
    const here = this.bring(first, count, count);
    for (let i = 0; i < n;) {
      const page = Math.floor((pos + i) / PAGE);
      const off = (pos + i) % PAGE;
      const k = Math.min(PAGE - off, n - i);
      let frame = this.frame(page);
      const seen = frame === 0 ? this.view(page) : null;
      if (
        frame === 0 &&
        seen === null &&
        (page - first >= here || (frame = this.load(page, true)) === 0)
      )
        return i > 0 ? i : this.full();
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
  /** Writes as much as there's room for: how much that was. */
  write(data: Uint8Array, pos: number, root: boolean): number {
    const end = pos + data.length;
    if (end > FILE_MAX) fail("EFBIG");
    if (data.length === 0) return 0;
    this.mayChange();
    const { frames } = this.fs;
    const first = Math.floor(pos / PAGE);
    const count = Math.floor((end - 1) / PAGE) + 1 - first;
    const was = this.size;
    // All its pages, before any changes: those it covers whole are nobody's yet, the others have to be here.
    const covered = (p: number): boolean =>
      pos <= p * PAGE && (end >= (p + 1) * PAGE || end >= was);
    const fresh: number[] = [];
    this.busy = { from: first, to: first + count };
    try {
      for (const p of count === 1 ? [first] : [first, first + count - 1])
        if (p * PAGE < was && !covered(p) && this.bring(p, 1, 1) === 0)
          this.full();
      let have = 0;
      for (; have < count; have++) {
        const p = first + have;
        if (this.frame(p) !== 0) continue;
        if (p * PAGE < was && !covered(p)) {
          if (this.load(p, root) === 0) break;
          continue;
        }
        const f = frames.take(root);
        if (f === 0) break;
        frames.clear(f);
        fresh.push(f);
      }
      if (have === 0) this.full();
      let n = Math.min(data.length, (first + have) * PAGE - pos);
      if (pos + n > was) this.beforeGrowth(pos + n, root);
      for (;;) {
        try {
          this.reserve(
            first,
            Math.floor((pos + n - 1) / PAGE) + 1 - first,
            Math.max(was, pos + n),
            root,
          );
          break;
        } catch (e) {
          // (Less of it may have a place: half of its pages, or of one what's in fewer blocks.)
          const more = Math.floor((pos + n - 1) / PAGE) - first;
          const to =
            more > 0
              ? (first + Math.ceil(more / 2)) * PAGE
              : (Math.ceil((pos + n) / this.unit) - 1) * this.unit;
          if (to <= pos || !(e instanceof FsError) || e.code !== "ENOSPC")
            throw e;
          n = to - pos;
          // (What's after it in its page stays, then.)
          if (
            to < was &&
            to % PAGE !== 0 &&
            this.frame(first) === 0 &&
            this.bring(first, 1, 1) === 0
          )
            this.full();
        }
      }
      if (pos + n > was) {
        this.clearEnd();
        this.resize(pos + n);
      }
      for (let i = 0; i < n;) {
        const p = Math.floor((pos + i) / PAGE);
        const off = (pos + i) % PAGE;
        const k = Math.min(PAGE - off, n - i);
        if (this.frame(p) === 0) this.place(p, fresh.shift()!);
        frames.bytes(this.frame(p), off).set(data.subarray(i, i + k));
        this.dirty(p, false);
        i += k;
      }
      this.changed();
      return n;
    } finally {
      this.busy = null;
      for (const f of fresh) frames.give(f);
    }
  }
  truncate(length: number): void {
    if (length > FILE_MAX) fail("EFBIG");
    this.mayChange();
    const was = this.size;
    if (length < was) this.beforeCut();
    // What's past the end of the last page must read as zeros if the file grows again.
    const part =
      length < was && length % PAGE !== 0 ? Math.floor(length / PAGE) : -1;
    this.busy = { from: part, to: part + 1 };
    try {
      const frame =
        part < 0
          ? 0
          : this.bring(part, 1, 1) === 0
            ? this.full()
            : this.load(part, true);
      if (part >= 0 && frame === 0) this.full();
      if (length > was) {
        this.beforeGrowth(length, false);
        this.clearEnd();
      }
      this.resize(length);
      if (frame !== 0) {
        this.fs.frames.bytes(frame, length % PAGE).fill(0);
        this.dirty(part, false);
      }
    } finally {
      this.busy = null;
    }
    if (length < was) this.drop(Math.ceil(length / PAGE));
    this.changed();
  }
  /** Makes it that long, which is more than it is, with a place for all of it. */
  extend(length: number): void {
    if (length > FILE_MAX) fail("EFBIG");
    if ((length - this.size) / PAGE > this.fs.space().available) fail("ENOSPC");
    const zeros = new Uint8Array(ZEROS);
    for (let n = 0; this.size < length; n++) {
      // (Others have their turns.)
      if (n === ZEROS_MAX) throw new Wait(Promise.resolve());
      const more = Math.min(ZEROS, length - this.size);
      this.write(zeros.subarray(0, more), this.size, true);
    }
  }
  /** Forgets the frames from page `from` on. */
  protected drop(from: number): void {
    for (const [at, c] of [...this.chunks]) {
      for (let i = Math.max(0, from - at * CHUNK); i < CHUNK; i++)
        if (c[i] !== 0) this.forget(at * CHUNK + i);
    }
  }
  protected forget(i: number): void {
    const at = Math.floor(i / CHUNK);
    const c = this.chunks.get(at)!;
    if (this.maps > 0) this.limbo.push(c[i % CHUNK]);
    else this.fs.frames.give(c[i % CHUNK]);
    c[i % CHUNK] = 0;
    if (--c[CHUNK] === 0) this.chunks.delete(at);
    this.frameCount--;
    this.went(i);
  }
  /** The pages that are here, in no order. */
  protected *present(): IterableIterator<number> {
    for (const [at, c] of this.chunks)
      for (let i = 0; i < CHUNK; i++) if (c[i] !== 0) yield at * CHUNK + i;
  }
  /** Nobody would notice if it were forgotten and made again. */
  get idle(): boolean {
    return this.maps === 0 && this.busy === null;
  }
  protected override destroy(): void {
    this.drop(0);
    this.version++;
  }
}
