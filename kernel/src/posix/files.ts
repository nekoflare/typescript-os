// System calls on files and directories.
import type { Cpu } from "../riscv/cpu";
import { PAGE } from "../riscv/pool";
import { AT, DIRENT, FCNTL, FD, MODE, POLLFD, SEEK, STAT, STATVFS, TIME_NOW, TIME_OMIT } from "./abi";
import { MAX_IO, at, fdFlags, fileOf, gatherBytes, install, int, iovecLength, iovecs, long, mayWrite, newFd, newFds, owns, readableFile, scatterBytes, target, ulong, wait, writableFile } from "./calls";
import type { Iovec } from "./calls";
import * as E from "./errno";
import { fail } from "./errno";
import { fcntlLock } from "./locks";
import { Pipe, makePipe } from "./pipe";
import type { Kernel, Process, Thread } from "./process";
import { UNBLOCKABLE } from "./signals";
import {
  Directory, Inode, O_ACCMODE, O_APPEND, O_CLOEXEC, O_CLOFORK, O_CREAT, O_DIRECTORY, O_EXCL, O_EXEC, O_NOCTTY, O_NOFOLLOW, O_NONBLOCK, O_TRUNC, O_WRONLY, OpenFile, POLLERR, POLLHUP, POLLNVAL,
  R_OK, RegularFile, S_IFCHR, S_IFIFO, S_IFMT, S_IFREG, S_ISGID, Symlink, TmpDirectory, W_OK, X_OK, bytesOf, forCreation, now, pathOf, rename, resolve, unlink, walk,
} from "./vfs";
import { isMaster, ttyOf } from "./tty";

// ------------------------------------------------------------ opening

function open(t: Thread, dirfd: number, path: string, flags: number, mode: number): number {
  const p = t.proc;
  const w = t.walker;
  const create = (flags & O_CREAT) !== 0;
  const access = flags & O_ACCMODE;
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
    dir.checkRoom();
    inode = new RegularFile(dir.fs, mode & ~p.umask & 0o7777, p.euid, dir.mode & S_ISGID ? dir.gid : p.egid);
    dir.insert(found.name, inode);
    made = true;
  } else {
    if (create && flags & O_EXCL) fail(E.EEXIST);
    if (inode instanceof Symlink) fail(E.ELOOP);
    if (flags & O_DIRECTORY && !(inode instanceof Directory)) fail(E.ENOTDIR);
  }
  let f: OpenFile;
  if (access === O_EXEC) {
    // To be executed, or searched: nothing's read through it.
    inode.check(p, X_OK);
    f = new SearchOpen(inode, O_EXEC);
  } else {
    if (inode instanceof Directory && (access !== 0 || create)) fail(E.EISDIR);
    if (!made) {
      const want = access === 0 ? R_OK : access === O_WRONLY ? W_OK : R_OK | W_OK;
      inode.check(p, want | (flags & O_TRUNC ? W_OK : 0));
      if (want & W_OK && inode.fs.readOnly && inode.type !== S_IFCHR) fail(E.EROFS);
    }
    f = inode.open(t, flags & ~(O_CREAT | O_EXCL | O_TRUNC | O_CLOEXEC | O_CLOFORK));
    f.flags &= ~(O_NOCTTY | O_DIRECTORY | O_NOFOLLOW);
    if (flags & O_TRUNC && !made && inode instanceof RegularFile) inode.truncate(0);
  }
  remember(f, found, p);
  return newFd(t, f, fdFlags(flags));
}
/** Keeps the path a file was opened by, for ttyname and fexecve's scripts. */
function remember(f: OpenFile, found: { dir: Directory; name: string; inode?: Inode }, p: Process): void {
  const tty = ttyOf(f);
  const named = f as { path?: string };
  if (tty !== null && !isMaster(f)) named.path = tty.path;
  else if (found.inode instanceof Directory) named.path = pathOf(found.inode, p.root);
  else {
    const dir = pathOf(found.dir, p.root);
    named.path = `${dir === "/" ? "" : dir}/${found.name}`;
  }
}
class SearchOpen extends OpenFile {
  read(): number {
    return fail(E.EBADF);
  }
  write(): number {
    return fail(E.EBADF);
  }
}

// ------------------------------------------------------------ reading and writing

// Pipes, terminals, devices and so on take MAX_IO bytes at most in one call; of
// files, programs expect all they ask for, which goes by pieces of that (but
// for more than MAX_FILE_IO, for which everybody else would have to wait).
const MAX_FILE_IO = 1 << 30;
const limited = (f: OpenFile, n: number): number => Math.min(n, f.inode instanceof RegularFile ? MAX_FILE_IO : MAX_IO);

/** Reads at `pos`, or (null) at the file's position. */
function read(t: Thread, f: OpenFile, addr: number, n: number, pos: number | null = null): number {
  n = limited(f, n);
  let done = 0;
  do {
    const b = new Uint8Array(Math.min(n - done, MAX_IO));
    const got = pos === null ? f.read(t, b) : f.readAt(b, pos + done);
    if (got > 0) t.writeBytes(addr + done, got === b.length ? b : b.subarray(0, got));
    done += got;
    if (got < b.length) break;
  } while (done < n);
  return done;
}
function write(t: Thread, f: OpenFile, addr: number, n: number, pos: number | null = null): number {
  n = limited(f, n);
  let done = 0;
  do {
    const b = t.readBytes(addr + done, Math.min(n - done, MAX_IO));
    const put = pos === null ? f.write(t, b) : f.writeAt(b, pos + done);
    done += put;
    if (put < b.length) break;
  } while (done < n);
  return done;
}
/** The same for several pieces of memory: of files one after the other, of what else there is all at once. */
function readv(t: Thread, f: OpenFile, v: Iovec, pos: number | null = null): number {
  if (!f.seekable) {
    const b = new Uint8Array(iovecLength(v));
    const n = f.read(t, b);
    scatterBytes(t, v, b.subarray(0, n));
    return n;
  }
  let done = 0;
  for (const e of v) {
    const n = e.len === 0 ? 0 : read(t, f, e.base, e.len, pos === null ? null : pos + done);
    done += n;
    if (n < e.len || done >= MAX_FILE_IO) break;
  }
  return done;
}
function writev(t: Thread, f: OpenFile, v: Iovec, pos: number | null = null): number {
  if (!f.seekable) return f.write(t, gatherBytes(t, v));
  let done = 0;
  for (const e of v) {
    const n = e.len === 0 ? 0 : write(t, f, e.base, e.len, pos === null ? null : pos + done);
    done += n;
    if (n < e.len || done >= MAX_FILE_IO) break;
  }
  return done;
}

function seek(f: OpenFile, off: number, whence: number): number {
  if (!f.seekable) fail(E.ESPIPE);
  const size = f.inode.size;
  let pos: number;
  switch (whence) {
    case SEEK.SEEK_SET:
      pos = off;
      break;
    case SEEK.SEEK_CUR:
      pos = f.pos + off;
      break;
    case SEEK.SEEK_END:
      pos = size + off;
      break;
    // (Files have no holes to tell of.)
    case SEEK.SEEK_DATA:
      if (off >= size) fail(E.ENXIO);
      pos = off;
      break;
    case SEEK.SEEK_HOLE:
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

// ------------------------------------------------------------ what inodes say of themselves

function statBytes(i: Inode): Uint8Array {
  return STAT.encode({
    st_dev: i.fs.dev, st_ino: i.ino, st_mode: i.mode, st_nlink: i.nlink, st_uid: i.uid, st_gid: i.gid, st_rdev: i.rdev, st_size: i instanceof Directory ? Math.max(i.size, 64) : i.size,
    st_atim: i.atime, st_mtim: i.mtime, st_ctim: i.ctime, st_blksize: PAGE, st_blocks: i.blocks,
  });
}
function statvfs(k: Kernel, i: Inode): Uint8Array {
  const { frames, available, reserve } = k.pool;
  return STATVFS.encode({ f_bsize: PAGE, f_frsize: PAGE, f_blocks: frames, f_bfree: available, f_bavail: Math.max(0, available - reserve), f_files: 1 << 20, f_ffree: 1 << 20, f_favail: 1 << 20, f_fsid: i.fs.dev, f_namemax: 255, f_basetype: i.fs.type });
}

function setTimes(t: Thread, i: Inode, atime: number, mtime: number): void {
  const explicit = (v: number): boolean => v !== TIME_NOW && v !== TIME_OMIT;
  const changes = explicit(atime) || explicit(mtime) || atime !== mtime;
  if (!owns(t.proc, i) && (changes || !i.allows(t.proc, W_OK))) fail(changes ? E.EPERM : E.EACCES);
  mayWrite(i);
  if (atime < TIME_OMIT || mtime < TIME_OMIT) fail(E.EINVAL);
  if (atime !== TIME_OMIT) i.atime = atime === TIME_NOW ? now() : atime / 1e6;
  if (mtime !== TIME_OMIT) i.mtime = mtime === TIME_NOW ? now() : mtime / 1e6;
  i.ctime = now();
}
function chmod(t: Thread, i: Inode, mode: number): number {
  if (!owns(t.proc, i)) fail(E.EPERM);
  mayWrite(i);
  if (i instanceof Symlink) fail(E.EOPNOTSUPP);
  // (Only who's in a group makes programs that act for it.)
  const p = t.proc;
  if (p.euid !== 0 && i.type === S_IFREG && i.gid !== p.egid && !p.groups.includes(i.gid)) mode &= ~S_ISGID;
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
  if (i.type === S_IFREG && i.mode & 0o111) i.mode &= ~(MODE.S_ISUID | MODE.S_ISGID);
  i.ctime = now();
  return 0;
}
function access(t: Thread, i: Inode, mode: number, flags: number): number {
  if (mode & ~7) fail(E.EINVAL);
  const p = t.proc;
  const who = flags & AT.AT_EACCESS ? p : { euid: p.ruid, egid: p.rgid, groups: p.groups };
  if (mode !== 0) i.check(who, mode);
  if (mode & W_OK && i.fs.readOnly && i.type !== S_IFCHR) fail(E.EROFS);
  return 0;
}

function getdents(t: Thread, c: Cpu): number {
  const f = fileOf(t, int(c, 0));
  if (!(f.inode instanceof Directory)) fail(E.ENOTDIR);
  const room = Math.min(ulong(c, 2), 65536);
  const out = new Uint8Array(room);
  const d = new DataView(out.buffer);
  let n = 0;
  let full = false;
  f.readdir((ino, next, type, entry) => {
    const len = Math.ceil((DIRENT.d_name + entry.length + 1) / 8) * 8;
    if (n + len > room) {
      full = true;
      return false;
    }
    d.setUint32(n + DIRENT.d_ino, ino % 4294967296, true);
    d.setUint32(n + DIRENT.d_ino + 4, Math.floor(ino / 4294967296), true);
    d.setUint32(n + DIRENT.d_off, next, true);
    d.setUint16(n + DIRENT.d_reclen, len, true);
    out[n + DIRENT.d_type] = type;
    out.set(bytesOf(entry), n + DIRENT.d_name);
    n += len;
    return true;
  });
  if (n === 0 && full) fail(E.EINVAL);
  t.writeBytes(ulong(c, 1), out.subarray(0, n));
  return n;
}

// ------------------------------------------------------------ descriptors

function fcntl(t: Thread, fd: number, cmd: number, arg: number): number {
  const p = t.proc;
  const e = p.fds.get(fd);
  if (e === null) fail(E.EBADF);
  switch (cmd) {
    case FCNTL.F_DUPFD:
    case FCNTL.F_DUPFD_CLOEXEC:
    case FCNTL.F_DUPFD_CLOFORK:
      if (arg < 0 || arg >= p.fds.limit) fail(E.EINVAL);
      return newFd(t, e.file, cmd === FCNTL.F_DUPFD_CLOEXEC ? FD.FD_CLOEXEC : cmd === FCNTL.F_DUPFD_CLOFORK ? FD.FD_CLOFORK : 0, arg);
    case FCNTL.F_GETFD:
      return e.flags;
    case FCNTL.F_SETFD:
      e.flags = arg & (FD.FD_CLOEXEC | FD.FD_CLOFORK);
      return 0;
    case FCNTL.F_GETFL:
      return e.file.flags;
    case FCNTL.F_SETFL: {
      const change = O_APPEND | O_NONBLOCK;
      e.file.flags = (e.file.flags & ~change) | (arg & change);
      return 0;
    }
    case FCNTL.F_GETLK:
    case FCNTL.F_SETLK:
    case FCNTL.F_SETLKW:
    case FCNTL.F_OFD_GETLK:
    case FCNTL.F_OFD_SETLK:
    case FCNTL.F_OFD_SETLKW:
      return fcntlLock(t, e.file, cmd, arg);
    case FCNTL.F_GETOWN:
    case FCNTL.F_SETOWN:
      return 0;
  }
  return fail(E.EINVAL);
}

type Polled = { fd: number; events: number; revents: number };
/** Waits until something in `list` is ready (or the time is up): how many are. */
function pollFds(t: Thread, list: Polled[], timeout: number): number {
  const scan = (waiter: Thread | null): number => {
    let n = 0;
    for (const p of list) {
      p.revents = 0;
      if (p.fd < 0) continue;
      const e = t.proc.fds.get(p.fd);
      p.revents = e === null ? POLLNVAL : e.file.poll(waiter) & (p.events | POLLERR | POLLHUP);
      if (p.revents !== 0) n++;
    }
    return n;
  };
  t.call.noRestart = true;
  const n = scan(null);
  if (n > 0) return n;
  if (t.timedOut || timeout === 0) return 0;
  if (t.call.deadline === undefined) t.call.deadline = t.kernel.now() + timeout;
  scan(t);
  return t.block([], t.call.deadline);
}
function poll(t: Thread, c: Cpu): number {
  const addr = ulong(c, 0);
  const n = ulong(c, 1);
  if (n > 65536) fail(E.EINVAL);
  const b = t.readBytes(addr, POLLFD.size * n);
  const list: Polled[] = [];
  for (let i = 0; i < n; i++) {
    const e = b.subarray(POLLFD.size * i);
    list.push({ fd: POLLFD.get(e, "fd"), events: POLLFD.get(e, "events"), revents: 0 });
  }
  if (ulong(c, 3) !== 0) temporaryMask(t, t.readBig(ulong(c, 3)));
  const r = pollFds(t, list, wait(c, 2));
  restoreMask(t);
  const d = new DataView(b.buffer);
  list.forEach((p, i) => d.setInt16(POLLFD.size * i + POLLFD.offset("revents"), p.revents, true));
  t.writeBytes(addr, b);
  return r;
}
/** Installs a mask for as long as a call waits (poll, sigsuspend). */
export function temporaryMask(t: Thread, mask: bigint): void {
  if (t.savedMask !== null) return;
  t.savedMask = t.mask;
  t.mask = mask & ~UNBLOCKABLE;
  // A signal that was only blocked until now comes first.
  if (t.hasSignal()) {
    t.call.noRestart = true;
    fail(E.EINTR);
  }
}
function restoreMask(t: Thread): void {
  if (t.savedMask === null) return;
  t.mask = t.savedMask;
  t.savedMask = null;
}

// ------------------------------------------------------------ the calls

const seekable = (f: OpenFile): OpenFile => (f.seekable ? f : fail(E.ESPIPE));
const offset = (c: Cpu, i: number): number => (long(c, i) < 0 ? fail(E.EINVAL) : long(c, i));

export function fileCalls(k: Kernel): void {
  /** Puts something new where (dirfd, path) says. */
  const create = (t: Thread, dirfd: number, pathAt: number, make: (dir: TmpDirectory, p: Process) => Inode, directory = false): number => {
    const path = t.readString(pathAt);
    const { dir, name } = forCreation(t.walker, at(t, dirfd, path), path, directory);
    if (!(dir instanceof TmpDirectory)) fail(E.EACCES);
    dir.insert(name, make(dir, t.proc));
    return 0;
  };
  install(k, {
    open: (t, c) => open(t, int(c, 0), t.readString(ulong(c, 1)), int(c, 2), int(c, 3)),
    close: (t, c) => (t.proc.fds.close(int(c, 0)) ? 0 : fail(E.EBADF)),
    read: (t, c) => read(t, readableFile(t, int(c, 0)), ulong(c, 1), ulong(c, 2)),
    write: (t, c) => write(t, writableFile(t, int(c, 0)), ulong(c, 1), ulong(c, 2)),
    pread: (t, c) => read(t, seekable(readableFile(t, int(c, 0))), ulong(c, 1), ulong(c, 2), offset(c, 3)),
    pwrite: (t, c) => write(t, seekable(writableFile(t, int(c, 0))), ulong(c, 1), ulong(c, 2), offset(c, 3)),
    readv: (t, c) => readv(t, readableFile(t, int(c, 0)), iovecs(t, ulong(c, 1), int(c, 2))),
    writev: (t, c) => writev(t, writableFile(t, int(c, 0)), iovecs(t, ulong(c, 1), int(c, 2))),
    preadv: (t, c) => readv(t, seekable(readableFile(t, int(c, 0))), iovecs(t, ulong(c, 1), int(c, 2)), offset(c, 3)),
    pwritev: (t, c) => writev(t, seekable(writableFile(t, int(c, 0))), iovecs(t, ulong(c, 1), int(c, 2)), offset(c, 3)),
    seek: (t, c) => seek(fileOf(t, int(c, 0)), long(c, 1), int(c, 2)),
    truncate: (t, c) => {
      const length = offset(c, 2);
      let i: Inode;
      if (ulong(c, 1) === 0) i = writableFile(t, int(c, 0)).inode;
      else {
        i = target(t, int(c, 0), ulong(c, 1), 0);
        if (i instanceof Directory) fail(E.EISDIR);
        i.check(t.proc, W_OK);
      }
      i.truncate(length);
      return 0;
    },
    allocate: (t, c) => {
      const f = writableFile(t, int(c, 0));
      if (!(f.inode instanceof RegularFile)) fail(f.inode.type === S_IFIFO ? E.ESPIPE : E.ENODEV);
      if (offset(c, 1) < 0 || long(c, 2) <= 0) fail(E.EINVAL);
      const end = long(c, 1) + long(c, 2);
      if (end > f.inode.size) f.inode.truncate(end);
      return 0;
    },
    stat: (t, c) => {
      t.writeBytes(ulong(c, 2), statBytes(target(t, int(c, 0), ulong(c, 1), int(c, 3))));
      return 0;
    },
    access: (t, c) => access(t, target(t, int(c, 0), ulong(c, 1), int(c, 3)), int(c, 2), int(c, 3)),
    chmod: (t, c) => chmod(t, target(t, int(c, 0), ulong(c, 1), int(c, 3)), int(c, 2)),
    chown: (t, c) => chown(t, target(t, int(c, 0), ulong(c, 1), int(c, 4)), int(c, 2), int(c, 3)),
    utimens: (t, c) => {
      setTimes(t, target(t, int(c, 0), ulong(c, 1), int(c, 4)), long(c, 2), long(c, 3));
      return 0;
    },
    link: (t, c) => {
      const path = t.readString(ulong(c, 1));
      const i = resolve(t.walker, at(t, int(c, 0), path), path, (int(c, 4) & AT.AT_SYMLINK_FOLLOW) !== 0);
      return create(t, int(c, 2), ulong(c, 3), (dir) => {
        if (i instanceof Directory) fail(E.EPERM);
        if (i.fs !== dir.fs) fail(E.EXDEV);
        i.nlink++;
        i.ctime = now();
        return i;
      });
    },
    unlink: (t, c) => {
      const path = t.readString(ulong(c, 1));
      unlink(t.walker, at(t, int(c, 0), path), path, (int(c, 2) & AT.AT_REMOVEDIR) !== 0);
      return 0;
    },
    rename: (t, c) => {
      const from = t.readString(ulong(c, 1));
      const to = t.readString(ulong(c, 3));
      rename(t.walker, at(t, int(c, 0), from), from, at(t, int(c, 2), to), to);
      return 0;
    },
    symlink: (t, c) => {
      const to = t.readString(ulong(c, 0));
      if (to === "") fail(E.ENOENT);
      return create(t, int(c, 1), ulong(c, 2), (dir, p) => new Symlink(dir.fs, p.euid, p.egid, to));
    },
    readlink: (t, c) => {
      const i = target(t, int(c, 0), ulong(c, 1), AT.AT_SYMLINK_NOFOLLOW);
      if (!(i instanceof Symlink)) fail(E.EINVAL);
      const to = i.resolve(t);
      const b = bytesOf(typeof to === "string" ? to : i.target).subarray(0, Math.min(ulong(c, 3), 4096));
      t.writeBytes(ulong(c, 2), b);
      return b.length;
    },
    mkdir: (t, c) =>
      create(t, int(c, 0), ulong(c, 1), (dir, p) => new TmpDirectory(dir.fs, (int(c, 2) & 0o1777 & ~p.umask) | (dir.mode & S_ISGID), p.euid, dir.mode & S_ISGID ? dir.gid : p.egid, dir), true),
    mknod: (t, c) =>
      create(t, int(c, 0), ulong(c, 1), (dir, p) => {
        const perm = int(c, 2) & 0o7777 & ~p.umask;
        const type = int(c, 2) & S_IFMT;
        if (type === S_IFIFO) return new Pipe(dir.fs, perm, p.euid, p.egid);
        return type === 0 || type === S_IFREG ? new RegularFile(dir.fs, perm, p.euid, p.egid) : fail(E.EPERM);
      }),
    getdents,
    statvfs: (t, c) => {
      t.writeBytes(ulong(c, 2), statvfs(k, target(t, int(c, 0), ulong(c, 1), 0)));
      return 0;
    },
    sync: (t, c) => {
      if (int(c, 0) !== -1) fileOf(t, int(c, 0)).sync();
      return 0;
    },
    dup: (t, c) => newFd(t, fileOf(t, int(c, 0)), fdFlags(int(c, 2)), int(c, 1)),
    dup2: (t, c) => {
      const f = fileOf(t, int(c, 0));
      const to = int(c, 1);
      if (to < 0 || to >= t.proc.fds.limit) fail(E.EBADF);
      if (int(c, 0) !== to) t.proc.fds.put(to, f, fdFlags(int(c, 2)));
      return to;
    },
    fcntl: (t, c) => fcntl(t, int(c, 0), int(c, 1), ulong(c, 2)),
    pipe: (t, c) => {
      const flags = int(c, 1);
      const [r, w] = makePipe(k.anonymous, flags, t.proc.euid, t.proc.egid);
      const [a, b] = newFds(t, [r, w], fdFlags(flags));
      t.writeU32(ulong(c, 0), a);
      t.writeU32(ulong(c, 0) + 4, b);
      return 0;
    },
    poll,
    chdir: (t, c) => {
      const d = target(t, int(c, 0), ulong(c, 1), 0);
      if (!(d instanceof Directory)) fail(E.ENOTDIR);
      d.check(t.proc, X_OK);
      t.proc.cwd = d;
      return 0;
    },
    getcwd: (t, c) => {
      const s = pathOf(t.proc.cwd, t.proc.root);
      if (s.length + 1 > ulong(c, 1)) fail(E.ERANGE);
      t.writeBytes(ulong(c, 0), bytesOf(`${s}\0`));
      return s.length;
    },
    available: (t, c) => fileOf(t, int(c, 0)).available(),
  });
}
