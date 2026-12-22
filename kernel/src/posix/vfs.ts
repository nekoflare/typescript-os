// What programs have open: inodes and open file descriptions. The inodes of files and
// directories are the filesystem's vnodes, which this kernel asks for (nodes.ts); those
// here are what has no name there: pipes, sockets, memory.
//
// File names and paths are strings of bytes: a character for each byte,
// whatever it means in UTF-8.
import type { Space, Stat } from "@/fs/protocol";
import type { Credentials } from "@/fs/vnode";
import { TIME_NOW, TIME_OMIT } from "@/fs/protocol";
import { PAGE } from "./pool";
import type { Pool } from "./pool";
import type { PageSource } from "./space";
import { ACCESS, MODE, OPEN, POLL } from "./abi";
import {
  EACCES,
  EFBIG,
  EINVAL,
  ENFILE,
  ENOSPC,
  ENOTDIR,
  ENOTTY,
  EPERM,
  ESPIPE,
  fail,
} from "./errno";
import type { FileLocks } from "./locks";
import type { Thread } from "./process";

export type { Credentials };
export const {
  S_IFMT,
  S_IFSOCK,
  S_IFLNK,
  S_IFREG,
  S_IFBLK,
  S_IFDIR,
  S_IFCHR,
  S_IFIFO,
  S_ISUID,
  S_ISGID,
  S_ISVTX,
} = MODE;
export const {
  O_ACCMODE,
  O_RDONLY,
  O_WRONLY,
  O_RDWR,
  O_EXEC,
  O_CREAT,
  O_EXCL,
  O_NOCTTY,
  O_TRUNC,
  O_APPEND,
  O_NONBLOCK,
  O_DIRECTORY,
  O_NOFOLLOW,
  O_CLOEXEC,
  O_CLOFORK,
} = OPEN;
export const { POLLIN, POLLPRI, POLLOUT, POLLERR, POLLHUP, POLLNVAL } = POLL;
export const { R_OK, W_OK, X_OK } = ACCESS;

/** Open files there can be, whoever has them. */
const OPEN_MAX = 32768;
/** Of those, what's kept for root is one in so many; whoever runs now isn't root. */
const ROOTS_PART = 8;
let reserved = false;
export function keepReserve(on: boolean): void {
  reserved = on;
}
const room = (max: number): number => (reserved ? max - max / ROOTS_PART : max);
/** The longest a file can be. */
const FILE_MAX = 2 ** 43;

/** Who waits for something to change: threads, made runnable (to try again) by wake(). */
export class WaitQueue {
  readonly waiters = new Set<Thread>();
  wake(): void {
    if (this.waiters.size === 0) return;
    for (const t of [...this.waiters]) t.wake();
  }
}

/** Milliseconds since 1970, set by the kernel. */
export let now: () => number = () => 0;
export function setWallClock(f: () => number): void {
  now = f;
}

// ------------------------------------------------------------ inodes

export abstract class Inode {
  /** Open file descriptions, mappings and whatever else uses it. */
  users = 0;
  /** Advisory locks on it, once there were any. */
  locks: FileLocks | null = null;

  /** Its type, of S_IFMT's. */
  abstract readonly type: number;
  abstract stat(): Stat;
  get size(): number {
    return this.stat().size;
  }
  /** A user of it went. */
  released(): void {}
}

/** The device number of what's in no filesystem. */
const ANONYMOUS = 0x10000;
let nextInode = 1;

/** One that's this kernel's own. */
export abstract class LocalInode extends Inode {
  readonly ino = nextInode++;
  nlink = 0;
  atime: number;
  mtime: number;
  ctime: number;

  constructor(
    /** Type and permissions. */
    public mode: number,
    public uid: number,
    public gid: number,
    readonly rdev = 0,
  ) {
    super();
    this.atime = this.mtime = this.ctime = now();
  }
  get type(): number {
    return this.mode & S_IFMT;
  }
  override get size(): number {
    return 0;
  }
  get blocks(): number {
    return 0;
  }
  stat(): Stat {
    const {
      ino,
      mode,
      nlink,
      uid,
      gid,
      rdev,
      size,
      atime,
      mtime,
      ctime,
      blocks,
    } = this;
    return {
      id: 0,
      ino,
      dev: ANONYMOUS,
      mode,
      nlink,
      uid,
      gid,
      rdev,
      size,
      atime,
      mtime,
      ctime,
      blocks,
    };
  }
  /** What opening it again gives (by /dev/fd). */
  abstract open(t: Thread, flags: number): OpenFile;

  allows(who: Credentials, want: number): boolean {
    if (who.uid === 0) return (want & X_OK) === 0 || (this.mode & 0o111) !== 0;
    const shift =
      who.uid === this.uid
        ? 6
        : who.gid === this.gid || who.groups.includes(this.gid)
          ? 3
          : 0;
    return ((this.mode >> shift) & want) === want;
  }
  check(who: Credentials, want: number): void {
    if (want !== 0 && !this.allows(who, want)) fail(EACCES);
  }
  chmod(who: Credentials, mode: number): void {
    if (who.uid !== 0 && who.uid !== this.uid) fail(EPERM);
    this.mode = (this.mode & S_IFMT) | (mode & 0o7777);
    this.ctime = now();
  }
  chown(who: Credentials, uid: number, gid: number): void {
    if (who.uid !== 0) {
      if (uid !== -1 && uid !== this.uid) fail(EPERM);
      if (
        gid !== -1 &&
        gid !== this.gid &&
        !(who.uid === this.uid && (gid === who.gid || who.groups.includes(gid)))
      )
        fail(EPERM);
    }
    if (uid !== -1) this.uid = uid;
    if (gid !== -1) this.gid = gid;
    this.ctime = now();
  }
  utimes(who: Credentials, atime: number, mtime: number): void {
    const explicit = (v: number): boolean => v !== TIME_NOW && v !== TIME_OMIT;
    const changes = explicit(atime) || explicit(mtime) || atime !== mtime;
    if (
      who.uid !== 0 &&
      who.uid !== this.uid &&
      (changes || !this.allows(who, W_OK))
    )
      fail(changes ? EPERM : EACCES);
    if (atime !== TIME_OMIT) this.atime = atime === TIME_NOW ? now() : atime;
    if (mtime !== TIME_OMIT) this.mtime = mtime === TIME_NOW ? now() : mtime;
    this.ctime = now();
  }
  truncate(_length: number): void {
    fail(EINVAL);
  }
  space(): Space {
    return {
      dev: ANONYMOUS,
      type: "none",
      readOnly: false,
      noSuid: false,
      total: 0,
      free: 0,
      available: 0,
      files: 0,
      filesFree: 0,
    };
  }
}

/** What has pages that can be mapped: a file of the filesystem's, or memory that's shared. */
export interface PagedInode extends Inode, PageSource {
  readonly pool: Pool;
  /** Page i's frame to look at; 0: there's none (it's all zeros, or past the end). */
  frameAt(i: number): number;
}

// ------------------------------------------------------------ open files

/** Open files whose last reference went, to be closed one after the other. */
const ending: OpenFile[] = [];
let closing = false;
let openFiles = 0;

/** An open file description: what file descriptors refer to. */
export abstract class OpenFile {
  refs = 0;
  private finished = false;
  pos = 0;
  /** The path it was opened by, where there was one (ttyname's, a script's). */
  path = "";
  constructor(
    readonly inode: Inode,
    /** O_ flags: access mode, O_APPEND, O_NONBLOCK. */
    public flags: number,
  ) {
    if (openFiles >= room(OPEN_MAX)) fail(ENFILE);
    openFiles++;
    inode.users++;
  }
  get readable(): boolean {
    const a = this.flags & O_ACCMODE;
    return a === O_RDONLY || a === O_RDWR;
  }
  get writable(): boolean {
    const a = this.flags & O_ACCMODE;
    return a === O_WRONLY || a === O_RDWR;
  }
  get seekable(): boolean {
    return false;
  }
  /** Reads into `out`: how many bytes (0 at the end). May call t.block(). */
  abstract read(t: Thread, out: Uint8Array): number;
  abstract write(t: Thread, data: Uint8Array): number;
  readAt(_out: Uint8Array, _pos: number): number {
    return fail(ESPIPE);
  }
  writeAt(_data: Uint8Array, _pos: number): number {
    return fail(ESPIPE);
  }
  /** What's possible now, of the POLL* bits; waits on queues through `t` if it isn't null. */
  poll(_t: Thread | null): number {
    return POLLIN | POLLOUT;
  }
  /** How much there is to read. */
  available(): number {
    return fail(ENOTTY);
  }
  /** What mmap has of it, where that's not the file itself (a device's buffers); null: nothing's there. */
  mapping(
    _offset: number,
    _length: number,
  ): { source: PagedInode; offset: number } | null {
    return null;
  }
  /** What ioctl asks of it: `data` is what the request's argument has in it, and what goes there. */
  control(_t: Thread, _request: number, _data: Uint8Array): number {
    return fail(ENOTTY);
  }
  /** Directory entries from the position on, each given to `emit` until it returns false. */
  readdir(
    _t: Thread,
    _emit: (ino: number, next: number, type: number, name: string) => boolean,
  ): void {
    fail(ENOTDIR);
  }
  /** The last reference went. */
  protected closed(): void {}
  ref(): this {
    this.refs++;
    return this;
  }
  /** (What's closed may have held others, as a socket does the files on their way to it: those come after it.) */
  unref(): void {
    if (--this.refs > 0 || this.finished) return;
    this.finished = true;
    ending.push(this);
    if (closing) return;
    closing = true;
    try {
      for (let f = ending.shift(); f !== undefined; f = ending.shift())
        f.finish();
    } finally {
      closing = false;
    }
  }
  private finish(): void {
    openFiles--;
    this.inode.locks?.release(this);
    this.closed();
    this.inode.users--;
    this.inode.released();
  }
}

/** One that's only to be executed, or searched: nothing's read through it. */
export class SearchOpen extends OpenFile {
  constructor(inode: Inode) {
    super(inode, O_EXEC);
  }
  read(): number {
    return fail(EACCES);
  }
  write(): number {
    return fail(EACCES);
  }
}

// ------------------------------------------------------------ memory that's shared

/** Pages whose frames are kept together. */
const CHUNK = 64;

/** A file in no directory: shared anonymous memory, a shared memory object. Its contents are page frames of the pool. */
export class MemoryFile extends LocalInode implements PagedInode {
  private length = 0;
  /** Frames by page (0: none yet), CHUNK of them at a time: it may have holes. */
  private readonly chunks = new Map<number, Int32Array>();
  /** It has a name (shm_open's). */
  named = false;

  constructor(
    readonly pool: Pool,
    mode: number,
    uid: number,
    gid: number,
  ) {
    super(S_IFREG | (mode & 0o7777), uid, gid);
  }
  override get size(): number {
    return this.length;
  }
  override get blocks(): number {
    let n = 0;
    for (const c of this.chunks.values())
      for (let i = 0; i < CHUNK; i++) if (c[i] !== 0) n++;
    return n * (PAGE / 512);
  }
  open(_t: Thread | null, flags: number): OpenFile {
    return new MemoryOpen(this, flags);
  }
  override released(): void {
    if (this.named || this.users > 0) return;
    this.drop(0);
    this.length = 0;
  }

  private frame(i: number): number {
    const c = this.chunks.get(Math.floor(i / CHUNK));
    return c === undefined ? 0 : c[i % CHUNK];
  }
  /** Page i's frame, made if it isn't there; 0 if there's no room. */
  private load(i: number): number {
    const f = this.frame(i);
    if (f !== 0) return f;
    if (this.pool.room === 0) return 0;
    const frame = this.pool.allocZeroed();
    const at = Math.floor(i / CHUNK);
    let c = this.chunks.get(at);
    if (c === undefined) this.chunks.set(at, (c = new Int32Array(CHUNK)));
    c[i % CHUNK] = frame;
    return frame;
  }
  frameAt(i: number): number {
    return i * PAGE >= this.length ? 0 : this.frame(i);
  }
  pageFrame(index: number): number {
    if (index * PAGE >= this.length) return 0;
    const frame = this.load(index);
    if (frame === 0) return -1;
    this.pool.ref(frame);
    return frame;
  }
  mapped(delta: number): void {
    this.users += delta;
    if (delta < 0) this.released();
  }
  markDirty(): number {
    this.changed();
    return 1;
  }
  private changed(): void {
    this.mtime = this.ctime = now();
  }

  read(out: Uint8Array, pos: number): number {
    const n = Math.max(0, Math.min(out.length, this.length - pos));
    for (let i = 0; i < n;) {
      const off = (pos + i) % PAGE;
      const k = Math.min(PAGE - off, n - i);
      const frame = this.frame(Math.floor((pos + i) / PAGE));
      if (frame !== 0)
        out.set(
          this.pool.u8.subarray(frame * PAGE + off, frame * PAGE + off + k),
          i,
        );
      else out.fill(0, i, i + k);
      i += k;
    }
    return n;
  }
  write(data: Uint8Array, pos: number): number {
    if (pos + data.length > FILE_MAX) fail(EFBIG);
    let i = 0;
    while (i < data.length) {
      const off = (pos + i) % PAGE;
      const k = Math.min(PAGE - off, data.length - i);
      const frame = this.load(Math.floor((pos + i) / PAGE));
      if (frame === 0) break;
      this.pool.u8.set(data.subarray(i, i + k), frame * PAGE + off);
      i += k;
    }
    if (i === 0 && data.length > 0) fail(ENOSPC);
    this.length = Math.max(this.length, pos + i);
    this.changed();
    return i;
  }
  override truncate(length: number): void {
    if (length > FILE_MAX) fail(EFBIG);
    if (length < this.length) {
      // What's past the end of the last page must read as zeros if it grows again.
      const last = this.frame(Math.floor(length / PAGE));
      if (length % PAGE !== 0 && last !== 0)
        this.pool.u8.fill(0, last * PAGE + (length % PAGE), (last + 1) * PAGE);
      this.drop(Math.ceil(length / PAGE));
    }
    this.length = length;
    this.changed();
  }
  /** Forgets the frames from page `from` on. */
  private drop(from: number): void {
    for (const [at, c] of [...this.chunks]) {
      const first = Math.max(0, from - at * CHUNK);
      for (let i = first; i < CHUNK; i++) {
        if (c[i] !== 0) this.pool.unref(c[i]);
        c[i] = 0;
      }
      if (first === 0) this.chunks.delete(at);
    }
  }
}

class MemoryOpen extends OpenFile {
  private get file(): MemoryFile {
    return this.inode as MemoryFile;
  }
  override get seekable(): boolean {
    return true;
  }
  read(_t: Thread, out: Uint8Array): number {
    const n = this.readAt(out, this.pos);
    this.pos += n;
    return n;
  }
  write(_t: Thread, data: Uint8Array): number {
    if (this.flags & O_APPEND) this.pos = this.file.size;
    const n = this.writeAt(data, this.pos);
    this.pos += n;
    return n;
  }
  override readAt(out: Uint8Array, pos: number): number {
    this.file.atime = now();
    return this.file.read(out, pos);
  }
  override writeAt(data: Uint8Array, pos: number): number {
    return this.file.write(data, pos);
  }
}

// ------------------------------------------------------------ bytes

export function bytesOf(s: string): Uint8Array {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}
export function stringOf(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 4096)
    s += String.fromCharCode.apply(
      null,
      b.subarray(i, i + 4096) as unknown as number[],
    );
  return s;
}
