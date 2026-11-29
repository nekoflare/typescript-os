// System calls: Linux's riscv64 numbers, arguments and structures, for what
// programs here use (ports/ABI.md).
import type { Cpu } from "../riscv/cpu";
import { PAGE } from "../riscv/pool";
import { Access, MMAP_TOP, PROT_READ, PROT_WRITE } from "../riscv/space";
import type { Mapping } from "../riscv/space";
import * as E from "./errno";
import { fail } from "./errno";
import { findProgram, prepare, replace } from "./elf";
import { makePipe } from "./pipe";
import type { Kernel, Process, SystemCall, Thread, Timer } from "./process";
import { SIG, UNBLOCKABLE, siginfoBytes, sigreturn } from "./signals";
import type { SigInfo } from "./signals";
import { socketCalls } from "./sockets";
import { ttyOf, isMaster } from "./tty";
import {
  CharDevice, Directory, Inode, O_ACCMODE, O_APPEND, O_CLOEXEC, O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_PATH, O_TMPFILE, O_TRUNC, OpenFile, POLLERR, POLLHUP,
  POLLIN, POLLNVAL, POLLOUT, POLLPRI, R_OK, RegularFile, S_IFCHR, S_IFIFO, S_IFMT, S_IFREG, S_ISGID, SocketNode, Symlink, TmpDirectory, W_OK, X_OK, bytesOf,
  forCreation, now, pathOf, rename, resolve, stringOf, unlink, walk,
} from "./vfs";
import { Pipe } from "./pipe";

const AT_FDCWD = -100;
const AT_SYMLINK_NOFOLLOW = 0x100;
const AT_REMOVEDIR = 0x200;
const AT_SYMLINK_FOLLOW = 0x400;
const AT_EMPTY_PATH = 0x1000;

const CLONE_VM = 0x100;
const CLONE_SIGHAND = 0x800;
const CLONE_VFORK = 0x4000;
const CLONE_THREAD = 0x10000;
const CLONE_SETTLS = 0x80000;
const CLONE_PARENT_SETTID = 0x100000;
const CLONE_CHILD_CLEARTID = 0x200000;
const CLONE_CHILD_SETTID = 0x1000000;

/** The most one read or write copies at once. */
const MAX_IO = 1 << 20;

// ------------------------------------------------------------ arguments

/** An int argument. */
const int = (c: Cpu, i: number): number => c.x[2 * (10 + i)];
/** A pointer, size or other unsigned one. */
const ulong = (c: Cpu, i: number): number => c.reg(10 + i);
/** A signed 64-bit one. */
const long = (c: Cpu, i: number): number => c.x[2 * (10 + i) + 1] * 4294967296 + (c.x[2 * (10 + i)] >>> 0);

export function fileOf(t: Thread, fd: number): OpenFile {
  const e = t.proc.fds.get(fd);
  return e === null ? fail(E.EBADF) : e.file;
}
function readable(t: Thread, fd: number): OpenFile {
  const f = fileOf(t, fd);
  if (!f.readable) fail(E.EBADF);
  return f;
}
function writable(t: Thread, fd: number): OpenFile {
  const f = fileOf(t, fd);
  if (!f.writable) fail(E.EBADF);
  return f;
}
export function newFd(t: Thread, f: OpenFile, cloexec: boolean, from = 0): number {
  const fd = t.proc.fds.add(f, cloexec, from);
  if (fd < 0) {
    if (f.refs === 0) f.ref().unref();
    fail(E.EMFILE);
  }
  return fd;
}
/** Where a dirfd says a relative path starts. */
export function at(t: Thread, dirfd: number, path: string): Directory {
  if (path.charCodeAt(0) === 47 || dirfd === AT_FDCWD) return t.proc.cwd;
  const i = fileOf(t, dirfd).inode;
  return i instanceof Directory ? i : fail(E.ENOTDIR);
}
/** The inode of (dirfd, path), with AT_EMPTY_PATH and AT_SYMLINK_NOFOLLOW. */
function target(t: Thread, dirfd: number, pathAt: number, flags: number): Inode {
  const path = pathAt === 0 && flags & AT_EMPTY_PATH ? "" : t.readString(pathAt);
  if (path === "" && flags & AT_EMPTY_PATH) return dirfd === AT_FDCWD ? t.proc.cwd : fileOf(t, dirfd).inode;
  return resolve(t.walker, at(t, dirfd, path), path, !(flags & AT_SYMLINK_NOFOLLOW));
}
const owns = (p: Process, i: Inode): boolean => p.euid === 0 || p.euid === i.uid;
function mayWrite(i: Inode): void {
  if (i.fs.readOnly) fail(E.EROFS);
}

// ------------------------------------------------------------ structures

class Struct {
  readonly bytes: Uint8Array;
  private readonly d: DataView;
  constructor(n: number) {
    this.bytes = new Uint8Array(n);
    this.d = new DataView(this.bytes.buffer);
  }
  u32(o: number, v: number): this {
    this.d.setUint32(o, v, true);
    return this;
  }
  u64(o: number, v: number): this {
    const hi = Math.floor(v / 4294967296);
    this.d.setUint32(o, v - hi * 4294967296, true);
    this.d.setUint32(o + 4, hi, true);
    return this;
  }
  /** A timespec of milliseconds. */
  time(o: number, ms: number): this {
    const s = Math.floor(ms / 1000);
    return this.u64(o, s).u64(o + 8, Math.round((ms - s * 1000) * 1e6));
  }
  /** A timeval of milliseconds. */
  timeval(o: number, ms: number): this {
    const s = Math.floor(ms / 1000);
    return this.u64(o, s).u64(o + 8, Math.floor((ms - s * 1000) * 1000));
  }
}

function statBytes(i: Inode): Uint8Array {
  const dir = i instanceof Directory;
  return new Struct(128)
    .u64(0, i.fs.dev)
    .u64(8, i.ino)
    .u32(16, i.mode)
    .u32(20, i.nlink)
    .u32(24, i.uid)
    .u32(28, i.gid)
    .u64(32, i.rdev)
    .u64(48, dir ? Math.max(i.size, 64) : i.size)
    .u32(56, PAGE)
    .u64(64, i.blocks)
    .time(72, i.atime)
    .time(88, i.mtime)
    .time(104, i.ctime).bytes;
}
function readTime(t: Thread, addr: number): number {
  const s = t.readI64(addr);
  const ns = t.readI64(addr + 8);
  if (s < 0 || ns < 0 || ns >= 1e9) fail(E.EINVAL);
  return s * 1000 + ns / 1e6;
}

// ------------------------------------------------------------ files

function open(t: Thread, dirfd: number, path: string, flags: number, mode: number): number {
  const p = t.proc;
  const w = t.walker;
  const create = (flags & O_CREAT) !== 0;
  if ((flags & O_TMPFILE) === O_TMPFILE) {
    const d = resolve(w, at(t, dirfd, path), path);
    if (!(d instanceof Directory)) fail(E.ENOTDIR);
    if (!(d instanceof TmpDirectory)) fail(E.EOPNOTSUPP);
    d.check(p, W_OK | X_OK);
    const f = new RegularFile(d.fs, mode & ~p.umask & 0o7777, p.euid, p.egid);
    f.nlink = 0;
    return newFd(t, f.open(t, flags & ~(O_CREAT | O_EXCL | O_CLOEXEC)), (flags & O_CLOEXEC) !== 0);
  }
  const follow = !(flags & O_NOFOLLOW) && !(create && flags & O_EXCL);
  const found = walk(w, at(t, dirfd, path), path, follow);
  let inode = found.inode;
  let made = false;
  if (inode === undefined) {
    if (!create) fail(E.ENOENT);
    if (found.name.endsWith("/")) fail(E.EISDIR);
    const dir = found.dir;
    if (dir.fs.readOnly) fail(E.EROFS);
    if (dir.nlink === 0) fail(E.ENOENT);
    dir.check(p, W_OK | X_OK);
    if (!(dir instanceof TmpDirectory)) fail(E.EACCES);
    inode = new RegularFile(dir.fs, mode & ~p.umask & 0o7777, p.euid, dir.mode & S_ISGID ? dir.gid : p.egid);
    dir.insert(found.name, inode);
    made = true;
  } else {
    if (create && flags & O_EXCL) fail(E.EEXIST);
    if (inode instanceof Symlink && !(flags & O_PATH)) fail(E.ELOOP);
    if (flags & O_DIRECTORY && !(inode instanceof Directory)) fail(E.ENOTDIR);
  }
  if (flags & O_PATH) {
    const f = new PathOpen(inode, O_PATH);
    name(f, found, p);
    return newFd(t, f, (flags & O_CLOEXEC) !== 0);
  }
  const access = flags & O_ACCMODE;
  if (inode instanceof Directory && (access !== 0 || create)) fail(E.EISDIR);
  if (!made) {
    const want = access === 0 ? R_OK : access === 1 ? W_OK : R_OK | W_OK;
    inode.check(p, want | (flags & O_TRUNC ? W_OK : 0));
    if (want & W_OK && inode.fs.readOnly && inode.type !== S_IFCHR) fail(E.EROFS);
  }
  const f = inode.open(t, flags & ~(O_CREAT | O_EXCL | O_TRUNC | O_CLOEXEC | 0o400));
  if (flags & O_TRUNC && !made && inode instanceof RegularFile) inode.truncate(0);
  name(f, found, p);
  return newFd(t, f, (flags & O_CLOEXEC) !== 0);
}
/** Remembers the path a file was opened by, for /proc/self/fd. */
function name(f: OpenFile, found: { dir: Directory; name: string; inode?: Inode }, p: Process): void {
  const tty = ttyOf(f);
  const named = f as { path?: string };
  if (tty !== null && !isMaster(f)) named.path = `/dev/pts/${tty.index}`;
  else if (found.inode instanceof Directory) named.path = pathOf(found.inode, p.root);
  else {
    const dir = pathOf(found.dir, p.root);
    named.path = `${dir === "/" ? "" : dir}/${found.name}`;
  }
}
/** O_PATH's. */
class PathOpen extends OpenFile {
  read(): number {
    return fail(E.EBADF);
  }
  write(): number {
    return fail(E.EBADF);
  }
}

function read(t: Thread, f: OpenFile, addr: number, n: number): number {
  n = Math.min(n, MAX_IO);
  const b = new Uint8Array(n);
  const got = f.read(t, b);
  if (got > 0) t.writeBytes(addr, got === n ? b : b.subarray(0, got));
  return got;
}
function write(t: Thread, f: OpenFile, addr: number, n: number): number {
  return f.write(t, t.readBytes(addr, Math.min(n, MAX_IO)));
}
type Iovec = { base: number; len: number }[];
export function iovecs(t: Thread, addr: number, n: number): Iovec {
  if (n < 0 || n > 1024) fail(E.EINVAL);
  const out: Iovec = [];
  for (let i = 0; i < n; i++) out.push({ base: t.readU64(addr + 16 * i), len: t.readU64(addr + 16 * i + 8) });
  return out;
}
export function gatherBytes(t: Thread, v: Iovec): Uint8Array {
  let total = 0;
  for (const e of v) total += e.len;
  const out = new Uint8Array(Math.min(total, MAX_IO));
  let pos = 0;
  for (const e of v) {
    const n = Math.min(e.len, out.length - pos);
    if (n > 0) out.set(t.readBytes(e.base, n), pos);
    pos += n;
  }
  return out;
}
export function scatterBytes(t: Thread, v: Iovec, b: Uint8Array): void {
  let pos = 0;
  for (const e of v) {
    const n = Math.min(e.len, b.length - pos);
    if (n > 0) t.writeBytes(e.base, b.subarray(pos, pos + n));
    pos += n;
  }
}
export const iovecLength = (v: Iovec): number => Math.min(MAX_IO, v.reduce((n, e) => n + e.len, 0));

function seek(f: OpenFile, off: number, whence: number): number {
  if (!f.seekable) fail(E.ESPIPE);
  const size = f.inode.size;
  let pos: number;
  switch (whence) {
    case 0:
      pos = off;
      break;
    case 1:
      pos = f.pos + off;
      break;
    case 2:
      pos = size + off;
      break;
    case 3: // SEEK_DATA
      if (off >= size) fail(E.ENXIO);
      pos = off;
      break;
    case 4: // SEEK_HOLE
      if (off >= size) fail(E.ENXIO);
      pos = size;
      break;
    default:
      return fail(E.EINVAL);
  }
  if (pos < 0) fail(E.EINVAL);
  f.pos = pos;
  return pos;
}

function setTimes(t: Thread, i: Inode, addr: number): void {
  const UTIME_NOW = 0x3fffffff;
  const UTIME_OMIT = 0x3ffffffe;
  let atime: number | null = now();
  let mtime: number | null = now();
  let explicit = false;
  if (addr !== 0) {
    const one = (a: number): number | null => {
      const ns = t.readI64(a + 8);
      if (ns === UTIME_OMIT) return null;
      if (ns === UTIME_NOW) return now();
      explicit = true;
      if (ns < 0 || ns >= 1e9) fail(E.EINVAL);
      return t.readI64(a) * 1000 + ns / 1e6;
    };
    atime = one(addr);
    mtime = one(addr + 16);
  }
  if (!owns(t.proc, i) && (explicit || !i.allows(t.proc, W_OK))) fail(explicit ? E.EPERM : E.EACCES);
  mayWrite(i);
  if (atime !== null) i.atime = atime;
  if (mtime !== null) i.mtime = mtime;
  i.ctime = now();
}

function chmod(t: Thread, i: Inode, mode: number): number {
  if (!owns(t.proc, i)) fail(E.EPERM);
  mayWrite(i);
  if (i instanceof Symlink) fail(E.EOPNOTSUPP);
  i.mode = (i.mode & S_IFMT) | (mode & 0o7777);
  i.ctime = now();
  return 0;
}
function chown(t: Thread, i: Inode, uid: number, gid: number): number {
  const p = t.proc;
  if (p.euid !== 0) {
    if (uid !== -1 && uid !== i.uid) fail(E.EPERM);
    if (gid !== -1 && gid !== i.gid && !(p.euid === i.uid && (gid === p.egid || p.groups.includes(gid)))) fail(E.EPERM);
  }
  mayWrite(i);
  if (uid !== -1) i.uid = uid;
  if (gid !== -1) i.gid = gid;
  if (i.type === S_IFREG && i.mode & 0o111) i.mode &= ~0o6000;
  i.ctime = now();
  return 0;
}

function access(t: Thread, dirfd: number, pathAt: number, mode: number, flags: number): number {
  const i = target(t, dirfd, pathAt, flags & (AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW));
  if (mode & ~7) fail(E.EINVAL);
  const p = t.proc;
  const who = flags & 0x200 ? p : { euid: p.ruid, egid: p.rgid, groups: p.groups };
  if (mode !== 0) i.check(who, mode);
  if (mode & W_OK && i.fs.readOnly && i.type !== S_IFCHR) fail(E.EROFS);
  return 0;
}

// Advisory locks.
type Lock = { owner: object; type: number; start: number; end: number; pid: number };
const locks = new WeakMap<Inode, { list: Lock[]; wait: import("./vfs").WaitQueue }>();

function fcntl(t: Thread, fd: number, cmd: number, arg: number): number {
  const p = t.proc;
  const e = p.fds.get(fd);
  if (e === null) fail(E.EBADF);
  switch (cmd) {
    case 0: // F_DUPFD
    case 1030: // F_DUPFD_CLOEXEC
      if (arg < 0 || arg >= p.fds.limit) fail(E.EINVAL);
      return newFd(t, e.file, cmd === 1030, arg);
    case 1:
      return e.cloexec ? 1 : 0;
    case 2:
      e.cloexec = (arg & 1) !== 0;
      return 0;
    case 3:
      return e.file.flags;
    case 4: {
      const change = O_APPEND | O_NONBLOCK;
      e.file.flags = (e.file.flags & ~change) | (arg & change);
      return 0;
    }
    case 5: // F_GETLK
    case 6: // F_SETLK
    case 7: // F_SETLKW
      return lock(t, e.file, cmd, arg);
    case 8: // F_SETOWN
      return 0;
    case 9:
      return 0;
    case 1031: // F_SETPIPE_SZ
    case 1032:
      return 65536;
  }
  return fail(E.EINVAL);
}
function lock(t: Thread, f: OpenFile, cmd: number, arg: number): number {
  const b = t.readBytes(arg, 32);
  const d = new DataView(b.buffer);
  const type = d.getInt16(0, true);
  const whence = d.getInt16(2, true);
  let start = t.readI64(arg + 8);
  const len = t.readI64(arg + 16);
  start += whence === 1 ? f.pos : whence === 2 ? f.inode.size : 0;
  let end = len === 0 ? Infinity : start + len;
  if (len < 0) [start, end] = [start + len, start];
  if (start < 0 || type > 2) fail(E.EINVAL);
  return setLock(t, f, t.proc, type, start, end, cmd, arg);
}
function setLock(t: Thread, f: OpenFile, owner: object, type: number, start: number, end: number, cmd: number, arg: number): number {
  let l = locks.get(f.inode);
  if (l === undefined) {
    l = { list: [], wait: t.kernel.newQueue() };
    locks.set(f.inode, l);
  }
  const overlaps = (x: Lock): boolean => x.start < end && start < x.end;
  const conflict = l.list.find((x) => x.owner !== owner && overlaps(x) && (type === 1 || x.type === 1) && !dead(x));
  if (cmd === 5) {
    const out = t.readBytes(arg, 32);
    const d = new DataView(out.buffer);
    if (conflict === undefined || type === 2) d.setInt16(0, 2, true);
    else {
      d.setInt16(0, conflict.type, true);
      d.setInt16(2, 0, true);
      t.writeU64(arg + 8, conflict.start);
      t.writeU64(arg + 16, conflict.end === Infinity ? 0 : conflict.end - conflict.start);
      d.setInt32(24, conflict.pid, true);
      t.writeBytes(arg, out.subarray(0, 4));
      t.writeBytes(arg + 24, out.subarray(24, 28));
      return 0;
    }
    t.writeBytes(arg, out);
    return 0;
  }
  if (type !== 2 && conflict !== undefined) {
    if (cmd === 6) fail(E.EAGAIN);
    t.block([l.wait]);
  }
  // The owner's locks there are replaced.
  const kept: Lock[] = [];
  for (const x of l.list) {
    if (dead(x)) continue;
    if (x.owner !== owner || !overlaps(x)) {
      kept.push(x);
      continue;
    }
    if (x.start < start) kept.push({ ...x, end: start });
    if (x.end > end) kept.push({ ...x, start: end });
  }
  if (type !== 2) kept.push({ owner, type, start, end, pid: t.proc.pid });
  l.list = kept;
  l.wait.wake();
  return 0;
}
const dead = (l: Lock): boolean => "status" in l.owner && (l.owner as Process).status !== null;

// ------------------------------------------------------------ polling

type Polled = { fd: number; events: number; revents: number };
/** Waits until something in `list` is ready (or the time is up): how many are. */
function pollFds(t: Thread, list: Polled[], timeout: number | null): number {
  const scan = (wait: Thread | null): number => {
    let n = 0;
    for (const p of list) {
      p.revents = 0;
      if (p.fd < 0) continue;
      const e = t.proc.fds.get(p.fd);
      p.revents = e === null ? POLLNVAL : e.file.poll(wait) & (p.events | POLLERR | POLLHUP);
      if (p.revents !== 0) n++;
    }
    return n;
  };
  t.call.noRestart = true;
  const n = scan(null);
  if (n > 0) return n;
  if (t.timedOut || timeout === 0) return 0;
  if (t.call.deadline === undefined) t.call.deadline = timeout === null ? Infinity : t.kernel.now() + timeout;
  scan(t);
  return t.block([], t.call.deadline);
}
/** Installs a temporary mask for a call that waits (ppoll, pselect, sigsuspend). */
function temporaryMask(t: Thread, addr: number): void {
  if (addr === 0 || t.savedMask !== null) return;
  const m = t.readBig(addr) & ~UNBLOCKABLE;
  t.savedMask = t.mask;
  t.mask = m;
}
function restoreMask(t: Thread): void {
  if (t.savedMask === null) return;
  t.mask = t.savedMask;
  t.savedMask = null;
}

// ------------------------------------------------------------ processes

function execve(t: Thread, dirfd: number, pathAt: number, argvAt: number, envAt: number, flags: number): number | void {
  const p = t.proc;
  const strings = (a: number): string[] => {
    const out: string[] = [];
    if (a === 0) return out;
    let total = 0;
    for (let i = 0; ; i++) {
      const s = t.readU64(a + 8 * i);
      if (s === 0) return out;
      const v = t.readString(s, 131072);
      total += v.length;
      if (total > 1 << 20 || i > 65536) fail(E.E2BIG);
      out.push(v);
    }
  };
  let path = t.readString(pathAt);
  const w = t.walker;
  let file: RegularFile;
  if (path === "" && flags & AT_EMPTY_PATH) {
    const f = fileOf(t, dirfd);
    if (!(f.inode instanceof RegularFile)) fail(E.EACCES);
    f.inode.check(p, X_OK);
    file = f.inode;
    path = (f as { path?: string }).path ?? `/dev/fd/${dirfd}`;
  } else file = findProgram(w, at(t, dirfd, path), path);
  const args = strings(argvAt);
  const env = strings(envAt);
  const program = prepare(t.kernel, w, file, path, args.length > 0 ? args : [""], env, p);
  if (program.file === file) {
    if (file.mode & 0o4000) p.euid = p.suid = file.uid;
    if (file.mode & 0o2000) p.egid = p.sgid = file.gid;
  }
  replace(t, program, env);
  t.cpu.setReg(10, 0);
  t.kernel.enqueue(t);
}

function clone(t: Thread, cpu: Cpu): number {
  const k = t.kernel;
  const p = t.proc;
  const flags = ulong(cpu, 0);
  const stack = ulong(cpu, 1);
  const ptid = ulong(cpu, 2);
  const tls = ulong(cpu, 3);
  const ctid = ulong(cpu, 4);
  if (flags & CLONE_THREAD) {
    const need = CLONE_VM | CLONE_SIGHAND;
    if ((flags & need) !== need) fail(E.EINVAL);
    const tid = k.newPid();
    const n = k.createThread(p, tid);
    n.cpu.copyRegisters(cpu);
    n.cpu.pc = cpu.pc + 4;
    n.cpu.setReg(10, 0);
    if (stack !== 0) n.cpu.setReg(2, stack);
    if (flags & CLONE_SETTLS) n.cpu.setReg(4, tls);
    if (flags & CLONE_PARENT_SETTID) t.writeU32(ptid, tid);
    if (flags & CLONE_CHILD_SETTID) t.writeU32(ctid, tid);
    if (flags & CLONE_CHILD_CLEARTID) n.clearTid = ctid;
    n.mask = t.mask;
    k.enqueue(n);
    return tid;
  }
  // A process: vfork's child gets a copy too, and its parent waits.
  if (flags & CLONE_VFORK && t.call.child !== undefined) {
    const child = t.call.child as Process;
    if (!child.vforkDone) t.block([child.released]);
    return child.pid;
  }
  const limit = p.limits[6].cur;
  if (k.processes.size >= Math.min(limit, 4096)) fail(E.EAGAIN);
  const child = k.createProcess(p, p.space.fork());
  const n = k.createThread(child, child.pid);
  n.cpu.copyRegisters(cpu);
  n.cpu.pc = cpu.pc + 4;
  n.cpu.setReg(10, 0);
  if (stack !== 0) n.cpu.setReg(2, stack);
  if (flags & CLONE_SETTLS) n.cpu.setReg(4, tls);
  n.mask = t.mask;
  n.altStack = { ...t.altStack };
  n.name = t.name;
  if (flags & CLONE_PARENT_SETTID) t.writeU32(ptid, child.pid);
  if (flags & CLONE_CHILD_SETTID) n.writeU32(ctid, child.pid);
  if (flags & CLONE_CHILD_CLEARTID) n.clearTid = ctid;
  k.enqueue(n);
  if (flags & CLONE_VFORK) {
    child.vforkDone = false;
    t.call.child = child;
    t.call.noRestart = false;
    t.block([child.released]);
  }
  return child.pid;
}

const WNOHANG = 1;
const WUNTRACED = 2;
const WCONTINUED = 8;

/** The next change of a child `match` wants: taken, unless `keep`. */
function waitFor(t: Thread, match: (c: Process) => boolean, options: number, keep: boolean): { child: Process; status: number; code: number } | null {
  const p = t.proc;
  let any = false;
  for (const c of [...p.children]) {
    if (!match(c)) continue;
    any = true;
    if (c.status !== null) {
      if (!(options & 4) && options & 0x100) continue; // waitid without WEXITED
      const status = c.status;
      const killed = (status & 0x7f) !== 0;
      const code = killed ? (status & 0x80 ? 3 : 2) : 1;
      if (!keep) t.kernel.reap(c);
      return { child: c, status, code };
    }
    if (options & WUNTRACED && c.stopSignal !== 0) {
      const status = (c.stopSignal << 8) | 0x7f;
      if (!keep) c.stopSignal = 0;
      return { child: c, status, code: 5 };
    }
    if (options & WCONTINUED && c.continued) {
      if (!keep) c.continued = false;
      return { child: c, status: 0xffff, code: 6 };
    }
  }
  if (!any) fail(E.ECHILD);
  return null;
}

function rusage(user: number, system: number, rss: number): Uint8Array {
  return new Struct(144).timeval(0, user).timeval(16, system).u64(32, Math.round(rss / 1024)).bytes;
}

// ------------------------------------------------------------ memory

function mmap(t: Thread, cpu: Cpu): number {
  const space = t.proc.space;
  const addr = ulong(cpu, 0);
  const length = Math.ceil(ulong(cpu, 1) / PAGE) * PAGE;
  const prot = int(cpu, 2) & 7;
  const flags = int(cpu, 3);
  const fd = int(cpu, 4);
  const offset = long(cpu, 5);
  const shared = (flags & 15) === 1 || (flags & 15) === 3;
  if (length === 0 || (!shared && (flags & 15) !== 2) || offset < 0 || offset % PAGE !== 0) fail(E.EINVAL);
  if (length > MMAP_TOP) fail(E.ENOMEM);
  let source: RegularFile | null = null;
  let name = "";
  if (!(flags & 0x20)) {
    const f = fileOf(t, fd);
    if (f.inode instanceof RegularFile) source = f.inode;
    else if (f.inode instanceof CharDevice && f.inode.rdev === 0x105) source = null; // /dev/zero
    else fail(E.ENODEV);
    if (!f.readable || (shared && prot & PROT_WRITE && !f.writable)) fail(E.EACCES);
    name = (f as { path?: string }).path ?? "";
  }
  let start: number;
  if (flags & 0x10 || flags & 0x100000) {
    // MAP_FIXED, MAP_FIXED_NOREPLACE
    if (addr % PAGE !== 0 || addr < PAGE) fail(E.EINVAL);
    if (addr + length > 0xf0000000) fail(E.ENOMEM);
    start = addr;
    if (flags & 0x100000) {
      if (space.findFree(length, addr) !== addr) fail(E.EEXIST);
    } else space.unmap(start, start + length);
  } else {
    start = space.findFree(length, Math.ceil(addr / PAGE) * PAGE);
    if (start === 0) fail(E.ENOMEM);
  }
  if (shared && source === null) {
    // Shared anonymous memory is a file nobody can name.
    source = new RegularFile(t.kernel.anonymous, 0o600, 0, 0);
    source.nlink = 0;
    source.truncate(length);
  }
  const m: Mapping = { start, end: start + length, prot, shared, source, offset: shared && flags & 0x20 ? 0 : offset, stack: false, name, code: null };
  space.add(m);
  return start;
}

function mremap(t: Thread, cpu: Cpu): number {
  const space = t.proc.space;
  const old = ulong(cpu, 0);
  const oldLen = Math.ceil(ulong(cpu, 1) / PAGE) * PAGE;
  const len = Math.ceil(ulong(cpu, 2) / PAGE) * PAGE;
  const flags = int(cpu, 3);
  if (old % PAGE !== 0 || len === 0) fail(E.EINVAL);
  if (len <= oldLen) {
    space.unmap(old + len, old + oldLen);
    return old;
  }
  const m = space.find(old);
  if (m === null || old + oldLen > m.end) fail(E.EFAULT);
  const grow = { prot: m.prot, shared: m.shared, source: m.source, offset: m.source === null ? 0 : m.offset + (old - m.start) + oldLen, stack: false, name: m.name, code: null };
  if (old + oldLen === m.end && space.findFree(len - oldLen, old + oldLen) === old + oldLen) {
    space.add({ start: old + oldLen, end: old + len, ...grow });
    return old;
  }
  if (!(flags & 1)) fail(E.ENOMEM);
  const to = space.findFree(len, 0);
  if (to === 0) fail(E.ENOMEM);
  space.add({ start: to, end: to + len, ...grow, offset: m.source === null ? 0 : m.offset + (old - m.start) });
  space.move(old, to, oldLen);
  space.unmap(old, old + oldLen);
  return to;
}

function brk(t: Thread, want: number): number {
  const s = t.proc.space;
  if (want < s.brkStart || want > s.brkStart + 0x40000000) return s.brk;
  const from = Math.ceil(s.brk / PAGE) * PAGE;
  const to = Math.ceil(want / PAGE) * PAGE;
  if (to > from) {
    if (s.findFree(to - from, from) !== from) return s.brk;
    s.add({ start: from, end: to, prot: PROT_READ | PROT_WRITE, shared: false, source: null, offset: 0, stack: false, name: "[heap]", code: null });
  } else if (to < from) s.unmap(to, from);
  s.brk = want;
  return want;
}

// ------------------------------------------------------------ futexes

type Sleeper = { t: Thread; bits: number };
const futexes = new Map<string, Sleeper[]>();
const spaceIds = new WeakMap<object, number>();
let nextSpaceId = 1;

function futexKey(t: Thread, addr: number): string {
  if (addr % 4 !== 0) fail(E.EINVAL);
  const space = t.proc.space;
  const frame = space.touch(addr, Access.Read);
  if (frame < 0) fail(E.EFAULT);
  const m = space.find(addr);
  if (m !== null && m.shared) return `s${frame * PAGE + (addr % PAGE)}`;
  let id = spaceIds.get(space);
  if (id === undefined) {
    id = nextSpaceId++;
    spaceIds.set(space, id);
  }
  return `${id}:${addr}`;
}
function futexWake(t: Thread, addr: number, n: number, bits = -1): number {
  const key = futexKey(t, addr);
  const list = futexes.get(key);
  if (list === undefined) return 0;
  let woken = 0;
  for (let i = 0; i < list.length && woken < n; ) {
    const s = list[i];
    if ((s.bits & bits) === 0) {
      i++;
      continue;
    }
    list.splice(i, 1);
    s.t.futexKey = null;
    s.t.call.woken = true;
    s.t.wake();
    woken++;
  }
  if (list.length === 0) futexes.delete(key);
  return woken;
}
function leaveFutex(t: Thread): void {
  if (t.futexKey === null) return;
  const list = futexes.get(t.futexKey);
  if (list !== undefined) {
    const i = list.findIndex((s) => s.t === t);
    if (i >= 0) list.splice(i, 1);
    if (list.length === 0) futexes.delete(t.futexKey);
  }
  t.futexKey = null;
}
function futexWait(t: Thread, addr: number, expected: number, deadline: number, bits: number): number {
  if (t.call.woken) return 0;
  if (t.timedOut) {
    leaveFutex(t);
    return fail(E.ETIMEDOUT);
  }
  if (t.futexKey === null) {
    const key = futexKey(t, addr);
    if ((t.readU32(addr) | 0) !== expected) fail(E.EAGAIN);
    t.call.deadline = deadline;
    t.futexKey = key;
    const list = futexes.get(key);
    if (list === undefined) futexes.set(key, [{ t, bits }]);
    else list.push({ t, bits });
  }
  return t.block([], t.call.deadline);
}

// ------------------------------------------------------------ clocks

function clockNow(t: Thread, clock: number): number {
  const k = t.kernel;
  switch (clock) {
    case 0:
    case 5:
    case 8:
    case 11:
      return now();
    case 1:
    case 4:
    case 6:
    case 7:
    case 9:
      return k.now();
    case 2:
      return t.proc.time;
    case 3:
      return t.proc.time;
  }
  return fail(E.EINVAL);
}
function sleepUntil(t: Thread, deadline: number, remaining: number): number {
  t.call.noRestart = true;
  if (t.call.deadline === undefined) t.call.deadline = deadline;
  if (t.timedOut || t.kernel.now() >= t.call.deadline) return 0;
  if (remaining !== 0) t.call.remaining = remaining;
  return t.block([], t.call.deadline);
}

type PosixTimer = { clock: number; notify: number; signo: number; value: number; timer: Timer | null; at: number; interval: number; overrun: number; tid: number };

// ------------------------------------------------------------ the table

type Entry = [number, string, (t: Thread, c: Cpu) => number | void];

export function installCalls(k: Kernel): void {
  k.futexWake = (t, addr, n) => futexWake(t, addr, n);
  const pid = (t: Thread, n: number): Process => {
    const p = n === 0 ? t.proc : t.kernel.processes.get(n);
    return p === undefined ? fail(E.ESRCH) : p;
  };
  const ids = (t: Thread, kind: "u" | "g", r: number, e: number, s: number): number => {
    const p = t.proc;
    const now_ = kind === "u" ? [p.ruid, p.euid, p.suid] : [p.rgid, p.egid, p.sgid];
    const want = [r, e, s];
    if (p.euid !== 0) for (const v of want) if (v !== -1 && !now_.includes(v)) fail(E.EPERM);
    const next = want.map((v, i) => (v === -1 ? now_[i] : v));
    if (kind === "u") [p.ruid, p.euid, p.suid] = next;
    else [p.rgid, p.egid, p.sgid] = next;
    return 0;
  };
  const kill = (t: Thread, target_: number, info: SigInfo): number => {
    const p = t.proc;
    if (info.signo < 0 || info.signo > 64) fail(E.EINVAL);
    const may = (q: Process): boolean => p.euid === 0 || p.ruid === q.ruid || p.euid === q.ruid || p.euid === q.suid || p.ruid === q.suid || (info.signo === SIG.CONT && p.session === q.session);
    let list: Process[];
    if (target_ > 0) list = [pid(t, target_)];
    else if (target_ === 0) list = t.kernel.group(p.pgid);
    else if (target_ === -1) list = [...t.kernel.processes.values()].filter((q) => q.pid !== 1 && q !== p);
    else list = t.kernel.group(-target_);
    if (list.length === 0) fail(E.ESRCH);
    const allowed = list.filter(may);
    if (allowed.length === 0) fail(E.EPERM);
    if (info.signo !== 0) for (const q of allowed) q.signal({ ...info });
    return 0;
  };
  const tkill = (t: Thread, tgid: number, tid: number, info: SigInfo): number => {
    const n = t.kernel.threads.get(tid);
    if (n === undefined || (tgid > 0 && n.proc.pid !== tgid)) fail(E.ESRCH);
    if (info.signo < 0 || info.signo > 64) fail(E.EINVAL);
    if (info.signo !== 0) n.proc.signalThread(n, info);
    return 0;
  };
  const limit = (p: Process, res: number): { cur: number; max: number } => p.limits[res] ?? fail(E.EINVAL);
  const INFINITY_ = 18446744073709551615;
  const putLimit = (t: Thread, addr: number, l: { cur: number; max: number }): void => {
    const s = new Struct(16);
    const put = (o: number, v: number): void => void (v === Infinity ? s.u32(o, 0xffffffff).u32(o + 4, 0xffffffff) : s.u64(o, v));
    put(0, l.cur);
    put(8, l.max);
    t.writeBytes(addr, s.bytes);
  };
  const getLimit = (t: Thread, addr: number): { cur: number; max: number } => {
    const v = (a: number): number => {
      const x = t.readU64(a);
      return x >= INFINITY_ / 2 ? Infinity : x;
    };
    return { cur: v(addr), max: v(addr + 8) };
  };
  const setLimit = (p: Process, res: number, l: { cur: number; max: number }): void => {
    if (l.cur > l.max) fail(E.EINVAL);
    const old = limit(p, res);
    if (l.max > old.max && p.euid !== 0) fail(E.EPERM);
    p.limits[res] = l;
    if (res === 7) p.fds.limit = Math.min(l.cur, 1 << 20);
  };
  const setItimer = (p: Process, value: number, interval: number): void => {
    if (p.itimer !== null) k.cancel(p.itimer);
    p.itimer = null;
    p.itimerInterval = interval;
    p.itimerAt = 0;
    if (value <= 0) return;
    const arm = (at_: number): void => {
      p.itimerAt = at_;
      p.itimer = k.after(at_, () => {
        p.itimer = null;
        p.itimerAt = 0;
        p.signal({ signo: SIG.ALRM, code: 128 });
        if (p.itimerInterval > 0) arm(Math.max(at_ + p.itimerInterval, k.now()));
      });
    };
    arm(k.now() + value);
  };
  const statfs = (t: Thread, i: Inode, addr: number): number => {
    const pool = k.pool;
    const s = new Struct(120)
      .u64(0, i.fs.type === "proc" ? 0x9fa0 : i.fs.type === "devpts" ? 0x1cd1 : 0x01021994)
      .u64(8, PAGE)
      .u64(16, pool.frames)
      .u64(24, pool.available)
      .u64(32, pool.available)
      .u64(40, 1 << 20)
      .u64(48, 1 << 20)
      .u64(64, 255)
      .u64(72, PAGE);
    t.writeBytes(addr, s.bytes);
    return 0;
  };
  const getdents = (t: Thread, c: Cpu): number => {
    const f = fileOf(t, int(c, 0));
    if (!(f.inode instanceof Directory)) fail(E.ENOTDIR);
    const room = Math.min(ulong(c, 2), 65536);
    const out = new Uint8Array(room);
    const d = new DataView(out.buffer);
    let n = 0;
    let full = false;
    f.readdir((ino, next, type, entry) => {
      const len = Math.ceil((19 + entry.length + 1) / 8) * 8;
      if (n + len > room) {
        full = true;
        return false;
      }
      d.setUint32(n, ino % 4294967296, true);
      d.setUint32(n + 4, Math.floor(ino / 4294967296), true);
      d.setUint32(n + 8, next, true);
      d.setUint16(n + 16, len, true);
      out[n + 18] = type;
      out.set(bytesOf(entry), n + 19);
      n += len;
      return true;
    });
    if (n === 0 && full) fail(E.EINVAL);
    t.writeBytes(ulong(c, 1), out.subarray(0, n));
    return n;
  };
  const select = (t: Thread, c: Cpu): number => {
    const n = int(c, 0);
    if (n < 0 || n > 65536) fail(E.EINVAL);
    const bytes = Math.ceil(n / 64) * 8;
    const addrs = [ulong(c, 1), ulong(c, 2), ulong(c, 3)];
    const sets = addrs.map((a) => (a === 0 ? null : t.readBytes(a, bytes)));
    const timeoutAt = ulong(c, 4);
    const timeout = timeoutAt === 0 ? null : readTime(t, timeoutAt);
    const sig = ulong(c, 5);
    if (sig !== 0) temporaryMask(t, t.readU64(sig));
    const bit = (s: Uint8Array | null, fd: number): boolean => s !== null && ((s[fd >> 3] >> (fd & 7)) & 1) !== 0;
    const list: Polled[] = [];
    for (let fd = 0; fd < n; fd++) {
      const events = (bit(sets[0], fd) ? POLLIN : 0) | (bit(sets[1], fd) ? POLLOUT : 0) | (bit(sets[2], fd) ? POLLPRI : 0);
      if (events !== 0) list.push({ fd, events, revents: 0 });
    }
    pollFds(t, list, timeout);
    restoreMask(t);
    if (list.some((p) => p.revents & POLLNVAL)) fail(E.EBADF);
    let count = 0;
    const out = sets.map((s) => (s === null ? null : new Uint8Array(bytes)));
    for (const p of list) {
      const ready = [p.revents & (POLLIN | POLLHUP | POLLERR), p.revents & (POLLOUT | POLLERR), p.revents & POLLPRI];
      ready.forEach((r, i) => {
        if (r !== 0 && bit(sets[i], p.fd)) {
          out[i]![p.fd >> 3] |= 1 << (p.fd & 7);
          count++;
        }
      });
    }
    out.forEach((s, i) => {
      if (s !== null) t.writeBytes(addrs[i], s);
    });
    return count;
  };
  const ppoll = (t: Thread, c: Cpu): number => {
    const addr = ulong(c, 0);
    const n = ulong(c, 1);
    if (n > 65536) fail(E.EINVAL);
    const b = t.readBytes(addr, 8 * n);
    const d = new DataView(b.buffer);
    const list: Polled[] = [];
    for (let i = 0; i < n; i++) list.push({ fd: d.getInt32(8 * i, true), events: d.getInt16(8 * i + 4, true), revents: 0 });
    const timeoutAt = ulong(c, 2);
    const timeout = timeoutAt === 0 ? null : readTime(t, timeoutAt);
    temporaryMask(t, ulong(c, 3));
    const r = pollFds(t, list, timeout);
    restoreMask(t);
    list.forEach((p, i) => d.setInt16(8 * i + 6, p.revents, true));
    t.writeBytes(addr, b);
    return r;
  };

  const calls: Entry[] = [
    [17, "getcwd", (t, c) => {
      const s = pathOf(t.proc.cwd, t.proc.root);
      if (s.length + 1 > ulong(c, 1)) fail(E.ERANGE);
      t.writeBytes(ulong(c, 0), bytesOf(`${s}\0`));
      return s.length + 1;
    }],
    [23, "dup", (t, c) => newFd(t, fileOf(t, int(c, 0)), false)],
    [24, "dup3", (t, c) => {
      const f = fileOf(t, int(c, 0));
      const to = int(c, 1);
      if (int(c, 0) === to) fail(E.EINVAL);
      if (to < 0 || to >= t.proc.fds.limit) fail(E.EBADF);
      t.proc.fds.put(to, f, (int(c, 2) & O_CLOEXEC) !== 0);
      return to;
    }],
    [25, "fcntl", (t, c) => fcntl(t, int(c, 0), int(c, 1), ulong(c, 2))],
    [29, "ioctl", (t, c) => {
      const f = fileOf(t, int(c, 0));
      const req = int(c, 1) >>> 0;
      const arg = ulong(c, 2);
      if (req === 0x5421) {
        f.flags = t.readU32(arg) ? f.flags | O_NONBLOCK : f.flags & ~O_NONBLOCK;
        return 0;
      }
      if (req === 0x5451 || req === 0x5450) {
        t.proc.fds.get(int(c, 0))!.cloexec = req === 0x5451;
        return 0;
      }
      return f.ioctl(t, req, arg);
    }],
    [32, "flock", (t, c) => {
      const f = fileOf(t, int(c, 0));
      const op = int(c, 1);
      const type = op & 8 ? 2 : op & 2 ? 1 : 0;
      return setLock(t, f, f, type, 0, Infinity, op & 4 ? 6 : 7, 0);
    }],
    [33, "mknodat", (t, c) => {
      const path = t.readString(ulong(c, 1));
      const mode = int(c, 2);
      const { dir, name: n } = forCreation(t.walker, at(t, int(c, 0), path), path);
      if (!(dir instanceof TmpDirectory)) fail(E.EACCES);
      const p = t.proc;
      const perm = mode & 0o7777 & ~p.umask;
      switch (mode & S_IFMT) {
        case 0:
        case S_IFREG:
          dir.insert(n, new RegularFile(dir.fs, perm, p.euid, p.egid));
          return 0;
        case S_IFIFO:
          dir.insert(n, new Pipe(dir.fs, perm, p.euid, p.egid));
          return 0;
        case 0o140000:
          dir.insert(n, new SocketNode(dir.fs, perm, p.euid, p.egid));
          return 0;
      }
      return fail(E.EPERM);
    }],
    [34, "mkdirat", (t, c) => {
      const path = t.readString(ulong(c, 1));
      const { dir, name: n } = forCreation(t.walker, at(t, int(c, 0), path), path, true);
      if (!(dir instanceof TmpDirectory)) fail(E.EACCES);
      const p = t.proc;
      dir.insert(n, new TmpDirectory(dir.fs, (int(c, 2) & 0o1777 & ~p.umask) | (dir.mode & S_ISGID), p.euid, dir.mode & S_ISGID ? dir.gid : p.egid, dir));
      return 0;
    }],
    [35, "unlinkat", (t, c) => {
      const path = t.readString(ulong(c, 1));
      unlink(t.walker, at(t, int(c, 0), path), path, (int(c, 2) & AT_REMOVEDIR) !== 0);
      return 0;
    }],
    [36, "symlinkat", (t, c) => {
      const to = t.readString(ulong(c, 0));
      if (to === "") fail(E.ENOENT);
      const path = t.readString(ulong(c, 2));
      const { dir, name: n } = forCreation(t.walker, at(t, int(c, 1), path), path);
      if (!(dir instanceof TmpDirectory)) fail(E.EACCES);
      dir.insert(n, new Symlink(dir.fs, t.proc.euid, t.proc.egid, to));
      return 0;
    }],
    [37, "linkat", (t, c) => {
      const from = t.readString(ulong(c, 1));
      const flags = int(c, 4);
      let i: Inode;
      if (from === "" && flags & AT_EMPTY_PATH) i = fileOf(t, int(c, 0)).inode;
      else i = resolve(t.walker, at(t, int(c, 0), from), from, (flags & AT_SYMLINK_FOLLOW) !== 0);
      const path = t.readString(ulong(c, 3));
      const { dir, name: n } = forCreation(t.walker, at(t, int(c, 2), path), path);
      if (i instanceof Directory) fail(E.EPERM);
      if (i.fs !== dir.fs) fail(E.EXDEV);
      i.nlink++;
      i.ctime = now();
      dir.insert(n, i);
      return 0;
    }],
    [43, "statfs", (t, c) => {
      const path = t.readString(ulong(c, 0));
      return statfs(t, resolve(t.walker, t.proc.cwd, path), ulong(c, 1));
    }],
    [44, "fstatfs", (t, c) => statfs(t, fileOf(t, int(c, 0)).inode, ulong(c, 1))],
    [45, "truncate", (t, c) => {
      const path = t.readString(ulong(c, 0));
      const i = resolve(t.walker, t.proc.cwd, path);
      if (i instanceof Directory) fail(E.EISDIR);
      i.check(t.proc, W_OK);
      if (long(c, 1) < 0) fail(E.EINVAL);
      i.truncate(long(c, 1));
      return 0;
    }],
    [46, "ftruncate", (t, c) => {
      const f = writable(t, int(c, 0));
      if (long(c, 1) < 0) fail(E.EINVAL);
      f.inode.truncate(long(c, 1));
      return 0;
    }],
    [47, "fallocate", (t, c) => {
      const f = writable(t, int(c, 0));
      const end = long(c, 2) + long(c, 3);
      if (!(f.inode instanceof RegularFile)) fail(E.ESPIPE);
      if (int(c, 1) !== 0) fail(E.EOPNOTSUPP);
      if (end > f.inode.size) f.inode.truncate(end);
      return 0;
    }],
    [48, "faccessat", (t, c) => access(t, int(c, 0), ulong(c, 1), int(c, 2), 0)],
    [439, "faccessat2", (t, c) => access(t, int(c, 0), ulong(c, 1), int(c, 2), int(c, 3))],
    [49, "chdir", (t, c) => {
      const path = t.readString(ulong(c, 0));
      const d = resolve(t.walker, t.proc.cwd, path);
      if (!(d instanceof Directory)) fail(E.ENOTDIR);
      d.check(t.proc, X_OK);
      t.proc.cwd = d;
      return 0;
    }],
    [50, "fchdir", (t, c) => {
      const d = fileOf(t, int(c, 0)).inode;
      if (!(d instanceof Directory)) fail(E.ENOTDIR);
      d.check(t.proc, X_OK);
      t.proc.cwd = d;
      return 0;
    }],
    [51, "chroot", (t, c) => {
      if (t.proc.euid !== 0) fail(E.EPERM);
      const d = resolve(t.walker, t.proc.cwd, t.readString(ulong(c, 0)));
      if (!(d instanceof Directory)) fail(E.ENOTDIR);
      t.proc.root = d;
      return 0;
    }],
    [52, "fchmod", (t, c) => chmod(t, fileOf(t, int(c, 0)).inode, int(c, 1))],
    [53, "fchmodat", (t, c) => chmod(t, target(t, int(c, 0), ulong(c, 1), 0), int(c, 2))],
    [452, "fchmodat2", (t, c) => chmod(t, target(t, int(c, 0), ulong(c, 1), int(c, 3)), int(c, 2))],
    [54, "fchownat", (t, c) => chown(t, target(t, int(c, 0), ulong(c, 1), int(c, 4)), int(c, 2), int(c, 3))],
    [55, "fchown", (t, c) => chown(t, fileOf(t, int(c, 0)).inode, int(c, 1), int(c, 2))],
    [56, "openat", (t, c) => open(t, int(c, 0), t.readString(ulong(c, 1)), int(c, 2), int(c, 3))],
    [57, "close", (t, c) => (t.proc.fds.close(int(c, 0)) ? 0 : fail(E.EBADF))],
    [436, "close_range", (t, c) => {
      const last = Math.min(ulong(c, 1), t.proc.fds.fds.length - 1);
      for (let fd = ulong(c, 0); fd <= last; fd++) {
        const e = t.proc.fds.get(fd);
        if (e !== null && int(c, 2) & 4) e.cloexec = true;
        else t.proc.fds.close(fd);
      }
      return 0;
    }],
    [59, "pipe2", (t, c) => {
      const flags = int(c, 1);
      const [r, w] = makePipe(k.anonymous, flags, t.proc.euid, t.proc.egid);
      const cloexec = (flags & O_CLOEXEC) !== 0;
      const a = newFd(t, r, cloexec);
      const b = newFd(t, w, cloexec);
      const s = new Struct(8).u32(0, a).u32(4, b);
      t.writeBytes(ulong(c, 0), s.bytes);
      return 0;
    }],
    [61, "getdents64", getdents],
    [62, "lseek", (t, c) => seek(fileOf(t, int(c, 0)), long(c, 1), int(c, 2))],
    [63, "read", (t, c) => read(t, readable(t, int(c, 0)), ulong(c, 1), ulong(c, 2))],
    [64, "write", (t, c) => write(t, writable(t, int(c, 0)), ulong(c, 1), ulong(c, 2))],
    [65, "readv", (t, c) => {
      const f = readable(t, int(c, 0));
      const v = iovecs(t, ulong(c, 1), int(c, 2));
      const b = new Uint8Array(iovecLength(v));
      const n = f.read(t, b);
      scatterBytes(t, v, b.subarray(0, n));
      return n;
    }],
    [66, "writev", (t, c) => {
      const f = writable(t, int(c, 0));
      return f.write(t, gatherBytes(t, iovecs(t, ulong(c, 1), int(c, 2))));
    }],
    [67, "pread64", (t, c) => {
      const f = readable(t, int(c, 0));
      if (!f.seekable) fail(E.ESPIPE);
      if (long(c, 3) < 0) fail(E.EINVAL);
      const b = new Uint8Array(Math.min(ulong(c, 2), MAX_IO));
      const n = f.readAt(b, long(c, 3));
      t.writeBytes(ulong(c, 1), b.subarray(0, n));
      return n;
    }],
    [68, "pwrite64", (t, c) => {
      const f = writable(t, int(c, 0));
      if (!f.seekable) fail(E.ESPIPE);
      if (long(c, 3) < 0) fail(E.EINVAL);
      return f.writeAt(t.readBytes(ulong(c, 1), Math.min(ulong(c, 2), MAX_IO)), long(c, 3));
    }],
    [69, "preadv", (t, c) => {
      const f = readable(t, int(c, 0));
      const v = iovecs(t, ulong(c, 1), int(c, 2));
      const b = new Uint8Array(iovecLength(v));
      const n = f.readAt(b, long(c, 3));
      scatterBytes(t, v, b.subarray(0, n));
      return n;
    }],
    [70, "pwritev", (t, c) => writable(t, int(c, 0)).writeAt(gatherBytes(t, iovecs(t, ulong(c, 1), int(c, 2))), long(c, 3))],
    [71, "sendfile", (t, c) => {
      const out = writable(t, int(c, 0));
      const from = readable(t, int(c, 1));
      const offAt = ulong(c, 2);
      const b = new Uint8Array(Math.min(ulong(c, 3), 65536));
      const pos = offAt === 0 ? from.pos : t.readU64(offAt);
      const n = from.readAt(b, pos);
      if (n === 0) return 0;
      const done = out.write(t, b.subarray(0, n));
      if (offAt === 0) from.pos = pos + done;
      else t.writeU64(offAt, pos + done);
      return done;
    }],
    [285, "copy_file_range", (t, c) => {
      const from = readable(t, int(c, 0));
      const out = writable(t, int(c, 2));
      if (!(from.inode instanceof RegularFile) || !(out.inode instanceof RegularFile)) fail(E.EINVAL);
      const inAt = ulong(c, 1);
      const outAt = ulong(c, 3);
      const b = new Uint8Array(Math.min(ulong(c, 4), MAX_IO));
      const ip = inAt === 0 ? from.pos : t.readU64(inAt);
      const op = outAt === 0 ? out.pos : t.readU64(outAt);
      const n = from.readAt(b, ip);
      const done = n === 0 ? 0 : out.writeAt(b.subarray(0, n), op);
      if (inAt === 0) from.pos = ip + done;
      else t.writeU64(inAt, ip + done);
      if (outAt === 0) out.pos = op + done;
      else t.writeU64(outAt, op + done);
      return done;
    }],
    [72, "pselect6", select],
    [73, "ppoll", ppoll],
    [78, "readlinkat", (t, c) => {
      const path = t.readString(ulong(c, 1));
      const i = path === "" ? fileOf(t, int(c, 0)).inode : resolve(t.walker, at(t, int(c, 0), path), path, false);
      if (!(i instanceof Symlink)) fail(E.EINVAL);
      const to = i.resolve(t);
      const b = bytesOf(typeof to === "string" ? to : i.target).subarray(0, Math.min(ulong(c, 3), 4096));
      t.writeBytes(ulong(c, 2), b);
      return b.length;
    }],
    [79, "newfstatat", (t, c) => {
      t.writeBytes(ulong(c, 2), statBytes(target(t, int(c, 0), ulong(c, 1), int(c, 3))));
      return 0;
    }],
    [80, "fstat", (t, c) => {
      t.writeBytes(ulong(c, 1), statBytes(fileOf(t, int(c, 0)).inode));
      return 0;
    }],
    [81, "sync", () => 0],
    [82, "fsync", (t, c) => (fileOf(t, int(c, 0)).sync(), 0)],
    [83, "fdatasync", (t, c) => (fileOf(t, int(c, 0)).sync(), 0)],
    [267, "syncfs", (t, c) => (fileOf(t, int(c, 0)), 0)],
    [88, "utimensat", (t, c) => {
      const pathAt = ulong(c, 1);
      const i = pathAt === 0 ? fileOf(t, int(c, 0)).inode : target(t, int(c, 0), pathAt, int(c, 3));
      setTimes(t, i, ulong(c, 2));
      return 0;
    }],
    [93, "exit", (t, c) => k.endThread(t, (int(c, 0) & 255) << 8)],
    [94, "exit_group", (t, c) => k.exitProcess(t.proc, (int(c, 0) & 255) << 8)],
    [95, "waitid", (t, c) => {
      const type = int(c, 0);
      const id = int(c, 1);
      const options = int(c, 3);
      const match = (p: Process): boolean => type === 0 || (type === 1 && p.pid === id) || (type === 2 && p.pgid === (id === 0 ? t.proc.pgid : id));
      const r = waitFor(t, match, (options & 4 ? 4 : 0) | (options & 2 ? WUNTRACED : 0) | (options & WCONTINUED) | 0x100, (options & 0x1000000) !== 0);
      const info = ulong(c, 2);
      if (r === null) {
        if (options & WNOHANG) {
          if (info !== 0) t.writeBytes(info, new Uint8Array(128));
          return 0;
        }
        return t.block([t.proc.childChange]);
      }
      const status = r.code === 1 ? r.status >> 8 : r.code < 4 ? r.status & 0x7f : r.code === 5 ? r.status >> 8 : SIG.CONT;
      if (info !== 0) t.writeBytes(info, siginfoBytes({ signo: SIG.CHLD, code: r.code, pid: r.child.pid, uid: r.child.ruid, status }));
      return 0;
    }],
    [96, "set_tid_address", (t, c) => {
      t.clearTid = ulong(c, 0);
      return t.tid;
    }],
    [98, "futex", (t, c) => {
      const addr = ulong(c, 0);
      const op = int(c, 1);
      const cmd = op & 0x7f;
      const val = int(c, 2);
      switch (cmd) {
        case 0:
        case 9: {
          if (t.futexKey !== null || t.call.woken || t.timedOut) return futexWait(t, addr, val, 0, -1);
          const timeoutAt = ulong(c, 3);
          let deadline = Infinity;
          if (timeoutAt !== 0) {
            const ms = readTime(t, timeoutAt);
            deadline = cmd === 0 ? k.now() + ms : op & 256 ? k.now() + ms - now() : ms;
          }
          return futexWait(t, addr, val, deadline, cmd === 9 ? int(c, 5) : -1);
        }
        case 1:
        case 10:
          return futexWake(t, addr, val, cmd === 10 ? int(c, 5) : -1);
        case 3:
        case 4: {
          // FUTEX_REQUEUE, FUTEX_CMP_REQUEUE: wake some, move the rest.
          if (cmd === 4 && (t.readU32(addr) | 0) !== int(c, 5)) fail(E.EAGAIN);
          const n = futexWake(t, addr, val);
          const from = futexKey(t, addr);
          const to = futexKey(t, ulong(c, 4));
          const list = futexes.get(from) ?? [];
          const move = list.splice(0, ulong(c, 3));
          if (list.length === 0) futexes.delete(from);
          for (const s of move) s.t.futexKey = to;
          if (move.length > 0) futexes.set(to, [...(futexes.get(to) ?? []), ...move]);
          return n + move.length;
        }
      }
      return fail(E.ENOSYS);
    }],
    [99, "set_robust_list", () => 0],
    [101, "nanosleep", (t, c) => sleepUntil(t, t.call.deadline ?? k.now() + readTime(t, ulong(c, 0)), ulong(c, 1))],
    [102, "getitimer", (t, c) => {
      const p = t.proc;
      const left = p.itimerAt === 0 ? 0 : Math.max(0.001, p.itimerAt - k.now());
      t.writeBytes(ulong(c, 1), new Struct(32).timeval(0, int(c, 0) === 0 ? p.itimerInterval : 0).timeval(16, int(c, 0) === 0 ? left : 0).bytes);
      return 0;
    }],
    [103, "setitimer", (t, c) => {
      const p = t.proc;
      if (int(c, 0) !== 0) return 0; // the CPU timers don't run
      const a = ulong(c, 1);
      const tv = (x: number): number => t.readI64(x) * 1000 + t.readI64(x + 8) / 1000;
      const interval = a === 0 ? 0 : tv(a);
      const value = a === 0 ? 0 : tv(a + 16);
      if (ulong(c, 2) !== 0) {
        const left = p.itimerAt === 0 ? 0 : Math.max(0.001, p.itimerAt - k.now());
        t.writeBytes(ulong(c, 2), new Struct(32).timeval(0, p.itimerInterval).timeval(16, left).bytes);
      }
      setItimer(p, value, interval);
      return 0;
    }],
    [107, "timer_create", (t, c) => {
      const p = t.proc;
      const ev = ulong(c, 1);
      let notify = 0;
      let signo: number = SIG.ALRM;
      let value = 0;
      let tid = 0;
      if (ev !== 0) {
        value = t.readU64(ev);
        signo = t.readU32(ev + 8);
        notify = t.readU32(ev + 12) | 0;
        tid = t.readU32(ev + 16);
      }
      let id = 0;
      while (p.posixTimers.has(id)) id++;
      p.posixTimers.set(id, { clock: int(c, 0), notify, signo, value: ev === 0 ? id : value, timer: null, at: 0, interval: 0, overrun: 0, tid } satisfies PosixTimer);
      t.writeU32(ulong(c, 2), id);
      return 0;
    }],
    [108, "timer_gettime", (t, c) => {
      const x = t.proc.posixTimers.get(int(c, 0)) as PosixTimer | undefined;
      if (x === undefined) fail(E.EINVAL);
      t.writeBytes(ulong(c, 1), new Struct(32).time(0, x.interval).time(16, x.timer === null ? 0 : Math.max(0, x.at - k.now())).bytes);
      return 0;
    }],
    [109, "timer_getoverrun", (t, c) => (t.proc.posixTimers.get(int(c, 0)) as PosixTimer | undefined)?.overrun ?? fail(E.EINVAL)],
    [110, "timer_settime", (t, c) => {
      const p = t.proc;
      const x = p.posixTimers.get(int(c, 0)) as PosixTimer | undefined;
      if (x === undefined) fail(E.EINVAL);
      const interval = readTime(t, ulong(c, 2));
      const value = readTime(t, ulong(c, 2) + 16);
      if (ulong(c, 3) !== 0) t.writeBytes(ulong(c, 3), new Struct(32).time(0, x.interval).time(16, x.timer === null ? 0 : Math.max(0, x.at - k.now())).bytes);
      if (x.timer !== null) k.cancel(x.timer);
      x.timer = null;
      x.interval = interval;
      if (value === 0) return 0;
      const fire = (): void => {
        x.timer = null;
        const info: SigInfo = { signo: x.signo, code: -2, value: x.value };
        const thread = x.notify === 4 ? k.threads.get(x.tid) : undefined;
        if (thread !== undefined) p.signalThread(thread, info);
        else if (x.notify !== 1) p.signal(info);
        if (x.interval > 0 && p.status === null) arm(Math.max(x.at + x.interval, k.now()));
      };
      const arm = (when: number): void => {
        x.at = when;
        x.timer = k.after(when, fire);
      };
      arm(int(c, 1) & 1 ? (x.clock === 0 ? value - now() + k.now() : value) : k.now() + value);
      return 0;
    }],
    [111, "timer_delete", (t, c) => {
      const x = t.proc.posixTimers.get(int(c, 0)) as PosixTimer | undefined;
      if (x === undefined) fail(E.EINVAL);
      if (x.timer !== null) k.cancel(x.timer);
      t.proc.posixTimers.delete(int(c, 0));
      return 0;
    }],
    [112, "clock_settime", () => fail(E.EPERM)],
    [113, "clock_gettime", (t, c) => {
      t.writeBytes(ulong(c, 1), new Struct(16).time(0, clockNow(t, int(c, 0))).bytes);
      return 0;
    }],
    [114, "clock_getres", (t, c) => {
      clockNow(t, int(c, 0));
      if (ulong(c, 1) !== 0) t.writeBytes(ulong(c, 1), new Struct(16).u64(8, 1000).bytes);
      return 0;
    }],
    [115, "clock_nanosleep", (t, c) => {
      if (t.call.deadline !== undefined) return sleepUntil(t, t.call.deadline, 0);
      const clock = int(c, 0);
      const ms = readTime(t, ulong(c, 2));
      const absolute = (int(c, 1) & 1) !== 0;
      return sleepUntil(t, absolute ? k.now() + ms - clockNow(t, clock) : k.now() + ms, absolute ? 0 : ulong(c, 3));
    }],
    [118, "sched_setparam", () => 0],
    [119, "sched_setscheduler", () => 0],
    [120, "sched_getscheduler", () => 0],
    [121, "sched_getparam", (t, c) => (t.writeU32(ulong(c, 1), 0), 0)],
    [122, "sched_setaffinity", () => 0],
    [123, "sched_getaffinity", (t, c) => {
      const n = Math.min(ulong(c, 1), 128);
      const b = new Uint8Array(n);
      b[0] = 1;
      t.writeBytes(ulong(c, 2), b);
      return n;
    }],
    [124, "sched_yield", () => 0],
    [125, "sched_get_priority_max", (_t, c) => (int(c, 0) === 1 || int(c, 0) === 2 ? 99 : 0)],
    [126, "sched_get_priority_min", (_t, c) => (int(c, 0) === 1 || int(c, 0) === 2 ? 1 : 0)],
    [129, "kill", (t, c) => kill(t, int(c, 0), { signo: int(c, 1), code: 0, pid: t.proc.pid, uid: t.proc.ruid })],
    [130, "tkill", (t, c) => tkill(t, 0, int(c, 0), { signo: int(c, 1), code: -6, pid: t.proc.pid, uid: t.proc.ruid })],
    [131, "tgkill", (t, c) => tkill(t, int(c, 0), int(c, 1), { signo: int(c, 2), code: -6, pid: t.proc.pid, uid: t.proc.ruid })],
    [132, "sigaltstack", (t, c) => {
      const s = t.altStack;
      const sp = t.cpu.reg(2);
      const on = !(s.flags & 2) && sp > s.sp && sp <= s.sp + s.size;
      const old = new Struct(24).u64(0, s.sp).u32(8, s.flags & 2 ? 2 : on ? 1 : 0).u64(16, s.size).bytes;
      const a = ulong(c, 0);
      if (a !== 0) {
        if (on) fail(E.EPERM);
        const flags = t.readU32(a + 8);
        if (flags & ~2) fail(E.EINVAL);
        const size = t.readU64(a + 16);
        if (!(flags & 2) && size < 2048) fail(E.ENOMEM);
        t.altStack = flags & 2 ? { sp: 0, size: 0, flags: 2 } : { sp: t.readU64(a), size, flags: 0 };
      }
      if (ulong(c, 1) !== 0) t.writeBytes(ulong(c, 1), old);
      return 0;
    }],
    [133, "rt_sigsuspend", (t, c) => {
      temporaryMask(t, ulong(c, 0));
      t.call.noRestart = true;
      return t.block([]);
    }],
    [134, "rt_sigaction", (t, c) => {
      const sig = int(c, 0);
      if (sig < 1 || sig > 64) fail(E.EINVAL);
      const a = t.proc.actions[sig];
      const old = new Uint8Array(24);
      const s = new Struct(24).u64(0, a.handler).u64(8, a.flags >>> 0);
      old.set(s.bytes);
      for (let i = 0; i < 8; i++) old[16 + i] = Number((a.mask >> BigInt(8 * i)) & 255n);
      const at_ = ulong(c, 1);
      if (at_ !== 0) {
        if (sig === SIG.KILL || sig === SIG.STOP) fail(E.EINVAL);
        a.handler = t.readU64(at_);
        a.flags = t.readU32(at_ + 8) | 0;
        a.mask = t.readBig(at_ + 16) & ~UNBLOCKABLE;
        // What's pending and now ignored goes.
        if (t.proc.ignores(sig)) {
          t.proc.pending = t.proc.pending.filter((i) => i.signo !== sig);
          for (const n of t.proc.threads) n.pending = n.pending.filter((i) => i.signo !== sig);
        }
      }
      if (ulong(c, 2) !== 0) t.writeBytes(ulong(c, 2), old);
      return 0;
    }],
    [135, "rt_sigprocmask", (t, c) => {
      const old = t.mask;
      const a = ulong(c, 1);
      if (a !== 0) {
        const m = t.readBig(a) & ~UNBLOCKABLE;
        switch (int(c, 0)) {
          case 0:
            t.mask |= m;
            break;
          case 1:
            t.mask &= ~m;
            break;
          case 2:
            t.mask = m;
            break;
          default:
            fail(E.EINVAL);
        }
      }
      if (ulong(c, 2) !== 0) t.writeBig(ulong(c, 2), old);
      return 0;
    }],
    [136, "rt_sigpending", (t, c) => {
      let m = 0n;
      for (const i of [...t.pending, ...t.proc.pending]) if (t.isBlocked(i.signo)) m |= 1n << BigInt(i.signo - 1);
      t.writeBig(ulong(c, 0), m);
      return 0;
    }],
    [137, "rt_sigtimedwait", (t, c) => {
      const want = t.readBig(ulong(c, 0));
      const take = (list: SigInfo[]): SigInfo | undefined => {
        const i = list.findIndex((s) => ((want >> BigInt(s.signo - 1)) & 1n) !== 0n);
        return i < 0 ? undefined : list.splice(i, 1)[0];
      };
      const info = take(t.pending) ?? take(t.proc.pending);
      if (info !== undefined) {
        if (ulong(c, 1) !== 0) t.writeBytes(ulong(c, 1), siginfoBytes(info));
        return info.signo;
      }
      if (t.timedOut) fail(E.EAGAIN);
      if (t.call.waitMask !== undefined && t.hasSignal()) fail(E.EINTR);
      const timeoutAt = ulong(c, 2);
      if (t.call.deadline === undefined) t.call.deadline = timeoutAt === 0 ? Infinity : k.now() + readTime(t, timeoutAt);
      if (t.call.deadline <= k.now()) fail(E.EAGAIN);
      t.call.waitMask = want;
      return t.block([], t.call.deadline);
    }],
    [138, "rt_sigqueueinfo", (t, c) => kill(t, int(c, 0), { signo: int(c, 1), code: t.readU32(ulong(c, 2) + 8) | 0, pid: t.proc.pid, uid: t.proc.ruid, value: t.readU64(ulong(c, 2) + 24) })],
    [139, "rt_sigreturn", (t) => {
      if (!sigreturn(t)) k.exitProcess(t.proc, SIG.SEGV | 0x80);
    }],
    [140, "setpriority", (t, c) => {
      if (int(c, 0) === 0) pid(t, int(c, 1)).nice = Math.max(-20, Math.min(19, int(c, 2)));
      return 0;
    }],
    [141, "getpriority", (t, c) => 20 - (int(c, 0) === 0 ? pid(t, int(c, 1)).nice : 0)],
    [142, "reboot", (t, c) => {
      if (t.proc.euid !== 0) fail(E.EPERM);
      const cmd = int(c, 2) >>> 0;
      if (cmd === 0x1234567 || cmd === 0x4321fedc || cmd === 0xcdef0123) k.onShutdown?.(cmd === 0x1234567);
      return 0;
    }],
    [143, "setregid", (t, c) => ids(t, "g", int(c, 0), int(c, 1), -1)],
    [144, "setgid", (t, c) => (t.proc.euid === 0 ? ids(t, "g", int(c, 0), int(c, 0), int(c, 0)) : ids(t, "g", -1, int(c, 0), -1))],
    [145, "setreuid", (t, c) => ids(t, "u", int(c, 0), int(c, 1), int(c, 0) !== -1 || (int(c, 1) !== -1 && int(c, 1) !== t.proc.ruid) ? (int(c, 1) !== -1 ? int(c, 1) : t.proc.euid) : -1)],
    [146, "setuid", (t, c) => (t.proc.euid === 0 ? ids(t, "u", int(c, 0), int(c, 0), int(c, 0)) : ids(t, "u", -1, int(c, 0), -1))],
    [147, "setresuid", (t, c) => ids(t, "u", int(c, 0), int(c, 1), int(c, 2))],
    [148, "getresuid", (t, c) => {
      const p = t.proc;
      [p.ruid, p.euid, p.suid].forEach((v, i) => ulong(c, i) !== 0 && t.writeU32(ulong(c, i), v));
      return 0;
    }],
    [149, "setresgid", (t, c) => ids(t, "g", int(c, 0), int(c, 1), int(c, 2))],
    [150, "getresgid", (t, c) => {
      const p = t.proc;
      [p.rgid, p.egid, p.sgid].forEach((v, i) => ulong(c, i) !== 0 && t.writeU32(ulong(c, i), v));
      return 0;
    }],
    [153, "times", (t, c) => {
      const p = t.proc;
      const ticks = (ms: number): number => Math.floor(ms / 10);
      if (ulong(c, 0) !== 0) t.writeBytes(ulong(c, 0), new Struct(32).u64(0, ticks(p.utime)).u64(8, ticks(p.stime)).u64(16, ticks(p.childUtime)).u64(24, ticks(p.childStime)).bytes);
      return ticks(k.now());
    }],
    [154, "setpgid", (t, c) => {
      const p = pid(t, int(c, 0));
      const g = int(c, 1) === 0 ? p.pid : int(c, 1);
      if (g < 0) fail(E.EINVAL);
      if (p !== t.proc && p.parent !== t.proc) fail(E.ESRCH);
      if (p !== t.proc && p.hasExeced) fail(E.EACCES);
      if (p.session !== t.proc.session || p.session.id === p.pid) fail(E.EPERM);
      if (g !== p.pid && !k.group(g).some((q) => q.session === p.session)) fail(E.EPERM);
      p.pgid = g;
      return 0;
    }],
    [155, "getpgid", (t, c) => pid(t, int(c, 0)).pgid],
    [156, "getsid", (t, c) => pid(t, int(c, 0)).session.id],
    [157, "setsid", (t) => {
      const p = t.proc;
      if (k.group(p.pid).length > 0) fail(E.EPERM);
      p.session = k.newSession(p.pid);
      p.pgid = p.pid;
      return p.pid;
    }],
    [158, "getgroups", (t, c) => {
      const g = t.proc.groups;
      if (int(c, 0) === 0) return g.length;
      if (int(c, 0) < g.length) fail(E.EINVAL);
      g.forEach((v, i) => t.writeU32(ulong(c, 1) + 4 * i, v));
      return g.length;
    }],
    [159, "setgroups", (t, c) => {
      if (t.proc.euid !== 0) fail(E.EPERM);
      const n = int(c, 0);
      if (n < 0 || n > 64) fail(E.EINVAL);
      const g: number[] = [];
      for (let i = 0; i < n; i++) g.push(t.readU32(ulong(c, 1) + 4 * i));
      t.proc.groups = g;
      return 0;
    }],
    [160, "uname", (t, c) => {
      const b = new Uint8Array(390);
      ["TypeScriptOS", k.hostname, "0.1", "#1", "riscv64", "(none)"].forEach((s, i) => b.set(bytesOf(s.slice(0, 64)), 65 * i));
      t.writeBytes(ulong(c, 0), b);
      return 0;
    }],
    [161, "sethostname", (t, c) => {
      if (t.proc.euid !== 0) fail(E.EPERM);
      if (ulong(c, 1) > 64) fail(E.EINVAL);
      k.hostname = stringOf(t.readBytes(ulong(c, 0), ulong(c, 1)));
      return 0;
    }],
    [163, "getrlimit", (t, c) => (putLimit(t, ulong(c, 1), limit(t.proc, int(c, 0))), 0)],
    [164, "setrlimit", (t, c) => (setLimit(t.proc, int(c, 0), getLimit(t, ulong(c, 1))), 0)],
    [261, "prlimit64", (t, c) => {
      const p = pid(t, int(c, 0));
      const old = { ...limit(p, int(c, 1)) };
      if (ulong(c, 2) !== 0) setLimit(p, int(c, 1), getLimit(t, ulong(c, 2)));
      if (ulong(c, 3) !== 0) putLimit(t, ulong(c, 3), old);
      return 0;
    }],
    [165, "getrusage", (t, c) => {
      const p = t.proc;
      const children = int(c, 0) === -1;
      t.writeBytes(ulong(c, 1), rusage(children ? p.childUtime : p.utime, children ? p.childStime : p.stime, children ? 0 : p.space.resident * PAGE));
      return 0;
    }],
    [166, "umask", (t, c) => {
      const old = t.proc.umask;
      t.proc.umask = int(c, 0) & 0o777;
      return old;
    }],
    [167, "prctl", (t, c) => {
      switch (int(c, 0)) {
        case 15:
          t.name = t.readString(ulong(c, 1), 1024).slice(0, 15);
          if (t.tid === t.proc.pid) t.proc.name = t.name;
          return 0;
        case 16:
          t.writeBytes(ulong(c, 1), bytesOf(t.name.padEnd(16, "\0")));
          return 0;
        case 3:
          return 1;
        case 4:
        case 1:
        case 38:
          return 0;
      }
      return fail(E.EINVAL);
    }],
    [169, "gettimeofday", (t, c) => (ulong(c, 0) !== 0 && t.writeBytes(ulong(c, 0), new Struct(16).timeval(0, now()).bytes), 0)],
    [172, "getpid", (t) => t.proc.pid],
    [173, "getppid", (t) => t.proc.parent?.pid ?? 0],
    [174, "getuid", (t) => t.proc.ruid],
    [175, "geteuid", (t) => t.proc.euid],
    [176, "getgid", (t) => t.proc.rgid],
    [177, "getegid", (t) => t.proc.egid],
    [178, "gettid", (t) => t.tid],
    [179, "sysinfo", (t, c) => {
      const pool = k.pool;
      t.writeBytes(
        ulong(c, 0),
        new Struct(112).u64(0, Math.floor(k.now() / 1000)).u64(32, pool.frames * PAGE).u64(40, pool.available * PAGE).u32(80, k.processes.size).u32(104, 1).bytes,
      );
      return 0;
    }],
    [214, "brk", (t, c) => brk(t, ulong(c, 0))],
    [215, "munmap", (t, c) => {
      const a = ulong(c, 0);
      const len = Math.ceil(ulong(c, 1) / PAGE) * PAGE;
      if (a % PAGE !== 0 || len === 0) fail(E.EINVAL);
      t.proc.space.unmap(a, a + len);
      return 0;
    }],
    [216, "mremap", mremap],
    [220, "clone", clone],
    [221, "execve", (t, c) => execve(t, AT_FDCWD, ulong(c, 0), ulong(c, 1), ulong(c, 2), 0)],
    [281, "execveat", (t, c) => execve(t, int(c, 0), ulong(c, 1), ulong(c, 2), ulong(c, 3), int(c, 4))],
    [222, "mmap", mmap],
    [223, "fadvise64", () => 0],
    [226, "mprotect", (t, c) => {
      const a = ulong(c, 0);
      const len = Math.ceil(ulong(c, 1) / PAGE) * PAGE;
      if (a % PAGE !== 0) fail(E.EINVAL);
      return len === 0 || t.proc.space.protect(a, a + len, int(c, 2) & 7) ? 0 : fail(E.ENOMEM);
    }],
    [227, "msync", () => 0],
    [228, "mlock", () => 0],
    [229, "munlock", () => 0],
    [230, "mlockall", () => 0],
    [231, "munlockall", () => 0],
    [232, "mincore", () => fail(E.ENOSYS)],
    [233, "madvise", (t, c) => {
      const a = ulong(c, 0);
      const len = Math.ceil(ulong(c, 1) / PAGE) * PAGE;
      if (a % PAGE !== 0) fail(E.EINVAL);
      if (int(c, 2) === 4) t.proc.space.discard(a, a + len);
      return 0;
    }],
    [259, "riscv_flush_icache", (t) => {
      t.proc.space.flushCode();
      return 0;
    }],
    [260, "wait4", (t, c) => {
      const want = int(c, 0);
      const options = int(c, 2);
      const p = t.proc;
      const match = (q: Process): boolean => want === -1 || (want > 0 && q.pid === want) || (want === 0 && q.pgid === p.pgid) || (want < -1 && q.pgid === -want);
      const r = waitFor(t, match, (options & WUNTRACED) | (options & WCONTINUED), false);
      if (r === null) return options & WNOHANG ? 0 : t.block([p.childChange]);
      if (ulong(c, 1) !== 0) t.writeU32(ulong(c, 1), r.status);
      if (ulong(c, 3) !== 0) t.writeBytes(ulong(c, 3), rusage(r.child.utime, r.child.stime, 0));
      return r.child.pid;
    }],
    [276, "renameat2", (t, c) => {
      const from = t.readString(ulong(c, 1));
      const to = t.readString(ulong(c, 3));
      if (int(c, 4) & ~1) fail(E.EINVAL);
      rename(t.walker, at(t, int(c, 0), from), from, at(t, int(c, 2), to), to, (int(c, 4) & 1) !== 0);
      return 0;
    }],
    [278, "getrandom", (t, c) => {
      const b = new Uint8Array(Math.min(ulong(c, 1), 65536));
      k.host.random(b);
      t.writeBytes(ulong(c, 0), b);
      return b.length;
    }],
    [279, "memfd_create", (t, c) => {
      const f = new RegularFile(k.anonymous, 0o777, t.proc.euid, t.proc.egid);
      f.nlink = 0;
      const o = f.open(t, 2);
      (o as { path?: string }).path = `/memfd:${t.readString(ulong(c, 0), 250)} (deleted)`;
      return newFd(t, o, (int(c, 1) & 1) !== 0);
    }],
  ];
  for (const [n, nm, f] of [...calls, ...socketCalls(k)]) {
    k.calls[n] = f as SystemCall;
    k.names[n] = nm;
  }
}
