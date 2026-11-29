// Files: inodes, tmpfs, mounts and paths.
//
// File names and paths are strings of bytes: a character for each byte,
// whatever it means in UTF-8. Directories know their parent and name, so
// `..` and getcwd need no record of how a directory was reached.
import { EACCES, EEXIST, EINVAL, EISDIR, ELOOP, ENAMETOOLONG, ENOENT, ENOSPC, ENOTDIR, ENOTEMPTY, EPERM, EROFS, ESPIPE, fail } from "./errno";
import { PAGE } from "../riscv/pool";
import type { Pool } from "../riscv/pool";
import type { PageSource } from "../riscv/space";
import type { FileLocks } from "./locks";
import type { Thread } from "./process";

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

export const O_ACCMODE = 3;
export const O_WRONLY = 1;
export const O_RDWR = 2;
export const O_CREAT = 0o100;
export const O_EXCL = 0o200;
export const O_NOCTTY = 0o400;
export const O_TRUNC = 0o1000;
export const O_APPEND = 0o2000;
export const O_NONBLOCK = 0o4000;
export const O_DIRECTORY = 0o200000;
export const O_NOFOLLOW = 0o400000;
export const O_CLOEXEC = 0o2000000;
export const O_PATH = 0o10000000;
export const O_TMPFILE = 0o20200000;

export const POLLIN = 1;
export const POLLPRI = 2;
export const POLLOUT = 4;
export const POLLERR = 8;
export const POLLHUP = 16;
export const POLLNVAL = 32;

const NAME_MAX = 255;
const PATH_MAX = 4096;
const MAX_LINKS = 40;

/** Who waits for something to change: threads, made runnable (to try again) by wake(). */
export class WaitQueue {
  readonly waiters = new Set<Thread>();
  wake(): void {
    if (this.waiters.size === 0) return;
    for (const t of [...this.waiters]) t.wake();
  }
}

/** Whose access is checked. */
export type Credentials = { euid: number; egid: number; groups: number[] };

export const R_OK = 4;
export const W_OK = 2;
export const X_OK = 1;

/** Milliseconds since 1970, set by the kernel. */
export let now: () => number = () => 0;
export function setWallClock(f: () => number): void {
  now = f;
}

let nextDevice = 1;
export class FileSystem {
  readonly dev = nextDevice++;
  private nextInode = 1;
  root!: Directory;
  constructor(
    readonly type: string,
    readonly pool: Pool | null,
    readonly readOnly = false,
  ) {}
  ino(): number {
    return this.nextInode++;
  }
}

export abstract class Inode {
  readonly ino: number;
  nlink = 1;
  atime: number;
  mtime: number;
  ctime: number;
  /** Open file descriptions and mappings of it: its contents go when it has neither these nor names. */
  users = 0;
  rdev = 0;
  /** Advisory locks on it, once there were any. */
  locks: FileLocks | null = null;

  constructor(
    readonly fs: FileSystem,
    /** Type and permissions. */
    public mode: number,
    public uid: number,
    public gid: number,
  ) {
    this.ino = fs.ino();
    this.atime = this.mtime = this.ctime = now();
  }

  get type(): number {
    return this.mode & S_IFMT;
  }
  get size(): number {
    return 0;
  }
  get blocks(): number {
    return 0;
  }

  /** Throws EACCES unless `who` may do `want` (R_OK, W_OK, X_OK together). */
  check(who: Credentials, want: number): void {
    if (!this.allows(who, want)) fail(EACCES);
  }
  allows(who: Credentials, want: number): boolean {
    if (who.euid === 0) return (want & X_OK) === 0 || this.type === S_IFDIR || (this.mode & 0o111) !== 0;
    const shift = who.euid === this.uid ? 6 : who.egid === this.gid || who.groups.includes(this.gid) ? 3 : 0;
    return ((this.mode >> shift) & want) === want;
  }

  /** What opening it gives: an open file, which may wait (a FIFO). */
  abstract open(t: Thread | null, flags: number): OpenFile;

  /** A name or a user of it went. */
  released(): void {
    if (this.nlink <= 0 && this.users === 0) this.destroy();
  }
  protected destroy(): void {}
  truncate(_length: number): void {
    fail(EINVAL);
  }
}

/** An open file description: what file descriptors refer to. */
export abstract class OpenFile {
  refs = 0;
  pos = 0;
  /** Who's told of reading and writing becoming possible (FASYNC isn't there: poll's queue). */
  constructor(
    readonly inode: Inode,
    /** O_ flags: access mode, O_APPEND, O_NONBLOCK. */
    public flags: number,
  ) {
    inode.users++;
  }
  get readable(): boolean {
    return (this.flags & O_ACCMODE) !== O_WRONLY && (this.flags & O_PATH) === 0;
  }
  get writable(): boolean {
    return (this.flags & O_ACCMODE) !== 0 && (this.flags & O_PATH) === 0;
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
  ioctl(_t: Thread, _request: number, _arg: number): number {
    return fail(25); // ENOTTY
  }
  /** Directory entries from the position on, each given to `emit` until it returns false. */
  readdir(_emit: (ino: number, next: number, type: number, name: string) => boolean): void {
    fail(ENOTDIR);
  }
  sync(): void {}
  /** The last reference went. */
  protected closed(): void {}
  ref(): this {
    this.refs++;
    return this;
  }
  unref(): void {
    if (--this.refs > 0) return;
    this.inode.locks?.release(this);
    this.closed();
    this.inode.users--;
    this.inode.released();
  }
}

// ------------------------------------------------------------ regular files

/** A file in memory: page frames, or the bytes it came with (the initramfs's) until they're touched. */
export class RegularFile extends Inode implements PageSource {
  private length = 0;
  /** Frames by page (0: none yet). */
  private frames: number[] = [];
  private backing: Uint8Array | null = null;
  /** Writable shared mappings and executing programs, which rule each other out. */
  executing = 0;
  code: Map<string, object> | undefined = undefined;

  constructor(fs: FileSystem, mode: number, uid: number, gid: number, backing: Uint8Array | null = null) {
    super(fs, S_IFREG | (mode & 0o7777), uid, gid);
    this.backing = backing;
    if (backing !== null) this.length = backing.length;
  }
  override get size(): number {
    return this.length;
  }
  override get blocks(): number {
    let n = 0;
    for (const f of this.frames) if (f) n++;
    if (n === 0 && this.backing !== null) n = Math.ceil(this.backing.length / PAGE);
    return n * (PAGE / 512);
  }
  open(_t: Thread | null, flags: number): OpenFile {
    return new RegularOpen(this, flags);
  }

  /** Page i's frame, loaded; 0 if there's no room. */
  private load(i: number): number {
    const f = this.frames[i];
    if (f) return f;
    const pool = this.fs.pool!;
    if (pool.available === 0) return 0;
    const frame = pool.allocZeroed();
    const b = this.backing;
    if (b !== null && i * PAGE < b.length) pool.u8.set(b.subarray(i * PAGE, Math.min(b.length, (i + 1) * PAGE)), frame * PAGE);
    while (this.frames.length <= i) this.frames.push(0);
    this.frames[i] = frame;
    return frame;
  }
  pageFrame(index: number): number {
    if (index * PAGE >= this.length) return 0;
    const frame = this.load(index);
    if (frame !== 0) this.fs.pool!.ref(frame);
    return frame;
  }
  mapped(delta: number): void {
    this.users += delta;
    if (delta < 0) this.released();
  }
  markDirty(): void {
    this.mtime = this.ctime = now();
    this.code = undefined;
  }

  read(out: Uint8Array, pos: number): number {
    const n = Math.max(0, Math.min(out.length, this.length - pos));
    const pool = this.fs.pool!;
    for (let i = 0; i < n; ) {
      const page = Math.floor((pos + i) / PAGE);
      const off = (pos + i) % PAGE;
      const k = Math.min(PAGE - off, n - i);
      const frame = this.frames[page];
      if (frame) out.set(pool.u8.subarray(frame * PAGE + off, frame * PAGE + off + k), i);
      else {
        const b = this.backing;
        const from = page * PAGE + off;
        const have = b === null ? 0 : Math.max(0, Math.min(k, b.length - from));
        if (have > 0) out.set(b!.subarray(from, from + have), i);
        if (have < k) out.fill(0, i + have, i + k);
      }
      i += k;
    }
    return n;
  }
  write(data: Uint8Array, pos: number): number {
    const pool = this.fs.pool!;
    this.code = undefined;
    let i = 0;
    while (i < data.length) {
      const page = Math.floor((pos + i) / PAGE);
      const off = (pos + i) % PAGE;
      const k = Math.min(PAGE - off, data.length - i);
      const frame = this.load(page);
      if (frame === 0) break;
      pool.u8.set(data.subarray(i, i + k), frame * PAGE + off);
      i += k;
    }
    if (i === 0 && data.length > 0) fail(ENOSPC);
    this.length = Math.max(this.length, pos + i);
    this.mtime = this.ctime = now();
    return i;
  }
  override truncate(length: number): void {
    const pool = this.fs.pool!;
    this.code = undefined;
    if (length < this.length) {
      const keep = Math.ceil(length / PAGE);
      // What's past the end of the last page must read as zeros if the file grows again.
      if (length % PAGE !== 0) {
        const last = Math.floor(length / PAGE);
        const frame = this.load(last);
        if (frame !== 0) pool.u8.fill(0, frame * PAGE + (length % PAGE), (frame + 1) * PAGE);
      }
      for (let i = keep; i < this.frames.length; i++) if (this.frames[i]) pool.unref(this.frames[i]);
      this.frames.length = Math.min(this.frames.length, keep);
      if (this.backing !== null && this.backing.length > length) this.backing = this.backing.subarray(0, length);
    }
    this.length = length;
    this.mtime = this.ctime = now();
  }
  protected override destroy(): void {
    const pool = this.fs.pool!;
    for (const f of this.frames) if (f) pool.unref(f);
    this.frames = [];
    this.backing = null;
    this.length = 0;
  }
}

class RegularOpen extends OpenFile {
  private get file(): RegularFile {
    return this.inode as RegularFile;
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
    const n = this.file.read(out, pos);
    this.file.atime = now();
    return n;
  }
  override writeAt(data: Uint8Array, pos: number): number {
    const n = this.file.write(data, pos);
    // Writing a set-id file takes that away.
    if (this.file.mode & (S_ISUID | S_ISGID)) this.file.mode &= ~(S_ISUID | (this.file.mode & 0o10 ? S_ISGID : 0));
    return n;
  }
}

// ------------------------------------------------------------ directories

export abstract class Directory extends Inode {
  /** Where it is: its parent (itself for a root) and name there. */
  parent: Directory;
  name = "";
  /** The root of what's mounted on it, and for such a root, the directory it covers. */
  mounted: Directory | null = null;
  covers: Directory | null = null;

  constructor(fs: FileSystem, mode: number, uid: number, gid: number, parent: Directory | null) {
    super(fs, S_IFDIR | (mode & 0o7777), uid, gid);
    this.parent = parent ?? this;
    this.nlink = 2;
  }
  /** The entry of that name, or undefined. */
  abstract lookup(name: string): Inode | undefined;
  abstract entries(): [string, Inode][];
  open(_t: Thread | null, flags: number): OpenFile {
    return new DirectoryOpen(this, flags);
  }
  insert(_name: string, _inode: Inode): void {
    fail(EROFS);
  }
  remove(_name: string): void {
    fail(EROFS);
  }
  isEmpty(): boolean {
    return this.entries().length === 0;
  }
}

/** A directory of a tmpfs. */
export class TmpDirectory extends Directory {
  private readonly names = new Map<string, Inode>();
  lookup(name: string): Inode | undefined {
    return this.names.get(name);
  }
  entries(): [string, Inode][] {
    return [...this.names];
  }
  override get size(): number {
    return this.names.size * 32;
  }
  override isEmpty(): boolean {
    return this.names.size === 0;
  }
  override insert(name: string, inode: Inode): void {
    this.names.set(name, inode);
    if (inode instanceof Directory) {
      inode.parent = this;
      inode.name = name;
      this.nlink++;
    }
    this.mtime = this.ctime = now();
  }
  override remove(name: string): void {
    const inode = this.names.get(name);
    if (inode === undefined) return;
    this.names.delete(name);
    if (inode instanceof Directory) this.nlink--;
    this.mtime = this.ctime = now();
  }
}

class DirectoryOpen extends OpenFile {
  // The entries as they were when reading began (rewinding looks again).
  private list: [string, Inode][] | null = null;
  override get seekable(): boolean {
    return true;
  }
  read(): number {
    return fail(EISDIR);
  }
  write(): number {
    return fail(EISDIR);
  }
  override readdir(emit: (ino: number, next: number, type: number, name: string) => boolean): void {
    const d = this.inode as Directory;
    if (this.list === null || this.pos === 0) this.list = d.entries();
    const n = this.list.length;
    while (this.pos < n + 2) {
      const i = this.pos;
      let ok: boolean;
      if (i === 0) ok = emit(d.ino, 1, 4, ".");
      else if (i === 1) ok = emit(parentOf(d).ino, 2, 4, "..");
      else {
        const [name, inode] = this.list[i - 2];
        ok = emit(inode.ino, i + 1, inode.type >> 12, name);
      }
      if (!ok) return;
      this.pos++;
    }
  }
}

export class Symlink extends Inode {
  constructor(
    fs: FileSystem,
    uid: number,
    gid: number,
    readonly target: string,
  ) {
    super(fs, S_IFLNK | 0o777, uid, gid);
  }
  /** Where it leads, for links that decide when followed (/proc's). */
  resolve(_t: Thread | null): string | Inode {
    return this.target;
  }
  override get size(): number {
    return this.target.length;
  }
  open(): OpenFile {
    return fail(ELOOP);
  }
}

/** A link that leads to an inode itself (/proc/self/fd/3). */
export class MagicLink extends Symlink {
  constructor(
    fs: FileSystem,
    target: string,
    private readonly to: (t: Thread | null) => string | Inode,
  ) {
    super(fs, 0, 0, target);
  }
  override resolve(t: Thread | null): string | Inode {
    return this.to(t);
  }
}

/** A socket's name in a directory: what it's bound to is sockets.ts's. */
export class SocketNode extends Inode {
  /** The listening or bound socket. */
  bound: unknown = null;
  constructor(fs: FileSystem, mode: number, uid: number, gid: number) {
    super(fs, S_IFSOCK | (mode & 0o7777), uid, gid);
  }
  open(): OpenFile {
    return fail(6); // ENXIO
  }
}

/** A character device: opened by its driver. */
export class CharDevice extends Inode {
  constructor(
    fs: FileSystem,
    mode: number,
    major: number,
    minor: number,
    private readonly opener: (node: CharDevice, t: Thread | null, flags: number) => OpenFile,
    uid = 0,
    gid = 0,
  ) {
    super(fs, S_IFCHR | mode, uid, gid);
    this.rdev = device(major, minor);
  }
  open(t: Thread | null, flags: number): OpenFile {
    return this.opener(this, t, flags);
  }
}
/** dev_t of a major and minor number (small ones). */
export const device = (major: number, minor: number): number => (major << 8) | (minor & 0xff) | ((minor & ~0xff) << 12);

// ------------------------------------------------------------ paths

/** The directory `..` of d leads to, out of a mount if d is its root. */
export function parentOf(d: Directory): Directory {
  while (d.covers !== null && d.parent === d) d = d.covers;
  return d.parent;
}
/** What's really there: the top of what's mounted on a directory. */
export function throughMounts(i: Inode): Inode {
  while (i instanceof Directory && i.mounted !== null) i = i.mounted;
  return i;
}

/** A path's last step: the directory it's in, its name there, and what's there. */
export type Found = { dir: Directory; name: string; inode: Inode | undefined };

export type Walker = { root: Directory; cwd: Directory; creds: Credentials; thread: Thread | null };

/** Walks a path from `at`; its last component is followed if it's a link and `follow`. */
export function walk(w: Walker, at: Directory, path: string, follow: boolean): Found {
  if (path === "") fail(ENOENT);
  if (path.length >= PATH_MAX) fail(ENAMETOOLONG);
  let dir = path.charCodeAt(0) === 47 ? w.root : at;
  let parts = path.split("/").filter((p) => p !== "" && p !== ".");
  let mustBeDir = path.endsWith("/") || path.endsWith("/.") || path === ".";
  let links = 0;
  for (;;) {
    if (parts.length === 0) return { dir: parentOf(dir), name: ".", inode: dir };
    const name = parts[0];
    parts = parts.slice(1);
    const last = parts.length === 0;
    dir.check(w.creds, X_OK);
    if (name.length > NAME_MAX) fail(ENAMETOOLONG);
    let inode: Inode | undefined;
    if (name === "..") inode = dir === w.root ? dir : parentOf(dir);
    else inode = dir.lookup(name);
    if (inode === undefined) {
      if (!last) fail(ENOENT);
      return { dir, name: mustBeDir ? name + "/" : name, inode: undefined };
    }
    inode = throughMounts(inode);
    if (inode instanceof Symlink && (!last || follow || mustBeDir)) {
      if (++links > MAX_LINKS) fail(ELOOP);
      const to = inode.resolve(w.thread);
      if (typeof to === "string") {
        if (to === "") fail(ENOENT);
        if (to.charCodeAt(0) === 47) dir = w.root;
        if (last && to.endsWith("/")) mustBeDir = true;
        parts = [...to.split("/").filter((p) => p !== "" && p !== "."), ...parts];
        continue;
      }
      inode = to;
    }
    if (last) {
      if (mustBeDir && !(inode instanceof Directory)) fail(ENOTDIR);
      if (inode instanceof Directory && name === "..") return { dir: parentOf(inode), name: "..", inode };
      return { dir, name, inode };
    }
    if (!(inode instanceof Directory)) fail(ENOTDIR);
    dir = inode;
  }
}

/** The inode a path names. */
export function resolve(w: Walker, at: Directory, path: string, follow = true): Inode {
  const f = walk(w, at, path, follow);
  return f.inode ?? fail(ENOENT);
}

/** Where a new entry goes: throws if there's one already, or nothing may be added. */
export function forCreation(w: Walker, at: Directory, path: string, directory = false): { dir: Directory; name: string } {
  const f = walk(w, at, path, false);
  if (f.inode !== undefined) fail(EEXIST);
  let name = f.name;
  if (name.endsWith("/")) {
    if (!directory) fail(ENOENT);
    name = name.slice(0, -1);
  }
  if (f.dir.fs.readOnly) fail(EROFS);
  if (f.dir.nlink === 0) fail(ENOENT);
  f.dir.check(w.creds, W_OK | X_OK);
  return { dir: f.dir, name };
}

/** Whether `who` may remove or rename `inode` in `dir`. */
export function checkRemoval(who: Credentials, dir: Directory, inode: Inode): void {
  if (dir.fs.readOnly) fail(EROFS);
  dir.check(who, W_OK | X_OK);
  if (dir.mode & S_ISVTX && who.euid !== 0 && who.euid !== inode.uid && who.euid !== dir.uid) fail(EPERM);
}

export function unlink(w: Walker, at: Directory, path: string, directory: boolean): void {
  const f = walk(w, at, path, false);
  if (f.inode === undefined) fail(ENOENT);
  if (f.name === "." || f.name === "..") fail(f.name === "." ? EINVAL : ENOTEMPTY);
  const inode = f.dir.lookup(f.name)!;
  checkRemoval(w.creds, f.dir, inode);
  if (directory) {
    if (!(inode instanceof Directory)) fail(ENOTDIR);
    if (inode.mounted !== null) fail(16); // EBUSY
    if (!inode.isEmpty()) fail(ENOTEMPTY);
    f.dir.remove(f.name);
    inode.nlink = 0;
  } else {
    if (inode instanceof Directory) fail(EISDIR);
    if (path.endsWith("/")) fail(ENOTDIR);
    f.dir.remove(f.name);
    inode.nlink--;
    inode.ctime = now();
  }
  inode.released();
}

export function rename(w: Walker, fromAt: Directory, from: string, toAt: Directory, to: string, noReplace: boolean): void {
  const a = walk(w, fromAt, from, false);
  const b = walk(w, toAt, to, false);
  if (a.inode === undefined) fail(ENOENT);
  if (a.name === "." || a.name === ".." || b.name === "." || b.name === "..") fail(16);
  const inode = a.dir.lookup(a.name)!;
  const toName = b.name.endsWith("/") ? b.name.slice(0, -1) : b.name;
  if (b.name !== toName && !(inode instanceof Directory)) fail(ENOTDIR);
  if (a.dir.fs !== b.dir.fs) fail(18); // EXDEV
  checkRemoval(w.creds, a.dir, inode);
  if (b.dir.fs.readOnly) fail(EROFS);
  b.dir.check(w.creds, W_OK | X_OK);
  const old = b.dir.lookup(toName);
  if (old !== undefined) {
    if (noReplace) fail(EEXIST);
    if (old === inode) return;
    checkRemoval(w.creds, b.dir, old);
    if (inode instanceof Directory) {
      if (!(old instanceof Directory)) fail(ENOTDIR);
      if (!old.isEmpty()) fail(ENOTEMPTY);
    } else if (old instanceof Directory) fail(EISDIR);
  }
  // A directory can't go into itself.
  if (inode instanceof Directory) {
    if (inode.mounted !== null) fail(16);
    for (let d = b.dir; ; d = d.parent) {
      if (d === inode) fail(EINVAL);
      if (d.parent === d) break;
    }
  }
  if (old !== undefined) {
    b.dir.remove(toName);
    if (old instanceof Directory) old.nlink = 0;
    else old.nlink--;
    old.released();
  }
  a.dir.remove(a.name);
  b.dir.insert(toName, inode);
  inode.ctime = now();
}

/** The absolute path of a directory, as seen from `root`; with a prefix if it isn't below it. */
export function pathOf(d: Directory, root: Directory): string {
  let s = "";
  for (;;) {
    if (d === root) return s === "" ? "/" : s;
    if (d.covers !== null && d.parent === d) {
      d = d.covers;
      continue;
    }
    if (d.parent === d) return s === "" ? "/" : s;
    s = `/${d.name}${s}`;
    d = d.parent;
  }
}

/** An inode's path, if it's known: directories', and what an open file was opened by (its description says). */
export function bytesOf(s: string): Uint8Array {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}
export function stringOf(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}

/** A tmpfs: an empty directory tree whose files are page frames of `pool`. */
export function tmpfs(pool: Pool, mode = 0o755): FileSystem {
  const fs = new FileSystem("tmpfs", pool);
  fs.root = new TmpDirectory(fs, mode, 0, 0, null);
  return fs;
}

/** Mounts a file system on a directory. */
export function mount(fs: FileSystem, on: Directory): void {
  on.mounted = fs.root;
  fs.root.covers = on;
}
