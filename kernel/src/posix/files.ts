// System calls on files and directories.
import type { Cpu } from "./cpu";
import { PAGE } from "./pool";
import {
  AT,
  DIRENT,
  FCNTL,
  FD,
  IOC,
  IOCPARM_MASK,
  MNT,
  MOUNT_ARGS,
  POLLFD,
  SEEK,
  ST,
  STAT,
  STATVFS,
  TIME_NOW,
  TIME_OMIT,
  TTY,
} from "./abi";
import {
  MAX_IO,
  at,
  fdFlags,
  fileOf,
  gatherBytes,
  install,
  int,
  iovecLength,
  iovecs,
  long,
  newFd,
  newFds,
  onPath,
  onTarget,
  readPath,
  readableFile,
  scatterBytes,
  ulong,
  wait,
  withNames,
  writableFile,
} from "./calls";
import type { InFiles, InMemory, Iovec } from "./calls";
import * as E from "./errno";
import { fail } from "./errno";
import { fcntlLock } from "./locks";
import { FileNode, FileOpen, Node, sync } from "./nodes";
import { makePipe } from "./pipe";
import {
  OPEN_CREATE,
  OPEN_DIRECTORY,
  OPEN_EXCLUSIVE,
  OPEN_EXEC,
  OPEN_NOFOLLOW,
  OPEN_READ,
  OPEN_TRUNCATE,
  OPEN_WRITE,
  unpack,
} from "@/fs/protocol";
import type { Opened, Space, Stat } from "@/fs/protocol";
import type { Kernel, Thread } from "./process";
import { UNBLOCKABLE } from "./signals";
import {
  MemoryFile,
  O_ACCMODE,
  O_APPEND,
  O_CLOEXEC,
  O_CLOFORK,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_EXEC,
  O_NOCTTY,
  O_NOFOLLOW,
  O_NONBLOCK,
  O_TRUNC,
  OpenFile,
  POLLERR,
  POLLHUP,
  POLLNVAL,
  R_OK,
  S_IFDIR,
  S_IFIFO,
  S_IFMT,
  S_IFREG,
  SearchOpen,
  W_OK,
  bytesOf,
} from "./vfs";
import { socketOf } from "./sockets";
import { terminalControl } from "./termcalls";
import { isMaster, ttyOf } from "./tty";

// ------------------------------------------------------------ opening

/** How the filesystem is to open what O_ flags open. */
function openBits(flags: number): number {
  const access = flags & O_ACCMODE;
  return (
    (access === O_EXEC
      ? OPEN_EXEC
      : [OPEN_READ, OPEN_WRITE, OPEN_READ | OPEN_WRITE][access]) |
    (flags & O_CREAT ? OPEN_CREATE : 0) |
    (flags & O_EXCL ? OPEN_EXCLUSIVE : 0) |
    (flags & O_TRUNC ? OPEN_TRUNCATE : 0) |
    (flags & O_NOFOLLOW ? OPEN_NOFOLLOW : 0) |
    (flags & O_DIRECTORY ? OPEN_DIRECTORY : 0)
  );
}
/** The open file of what the filesystem opened. */
function opened(t: Thread, o: Opened, flags: number): OpenFile {
  const node = t.kernel.nodes.take(o);
  node.users++;
  try {
    const f =
      (flags & O_ACCMODE) === O_EXEC
        ? new SearchOpen(node)
        : node.open(t, flags);
    f.path = o.path;
    return f;
  } finally {
    node.users--;
    node.released();
  }
}
function open(
  t: Thread,
  dirfd: number,
  path: string,
  flags: number,
  mode: number,
): number {
  const k = t.kernel;
  const kept = flags & ~(O_CREAT | O_EXCL | O_TRUNC | O_CLOEXEC | O_CLOFORK);
  const f = onPath(
    t,
    at(t, dirfd, path),
    path,
    (root, dir, p, who) =>
      opened(
        t,
        k.nodes.call(
          "open",
          root,
          dir,
          p,
          who,
          openBits(flags),
          mode & ~t.proc.umask & 0o7777,
        ),
        kept,
      ),
    (i, who) => {
      if (flags & O_CREAT && flags & O_EXCL) fail(E.EEXIST);
      if (flags & O_DIRECTORY) fail(E.ENOTDIR);
      const access = flags & O_ACCMODE;
      if (access === O_EXEC) return fail(E.EACCES);
      i.check(
        who,
        (access === 1 ? 0 : R_OK) |
          (access === 0 ? 0 : W_OK) |
          (flags & O_TRUNC ? W_OK : 0),
      );
      const again = i.open(t, kept);
      if (flags & O_TRUNC && i.type === S_IFREG) i.truncate(0);
      return again;
    },
  );
  f.flags &= ~(O_NOCTTY | O_DIRECTORY | O_NOFOLLOW);
  // (ttyname's.)
  const tty = ttyOf(f);
  if (tty !== null && !isMaster(f)) f.path = tty.path;
  return newFd(t, f, fdFlags(flags));
}

// ------------------------------------------------------------ reading and writing

// Pipes, terminals, devices and so on take MAX_IO bytes at most in one call; of
// files, programs expect all they ask for, which goes by pieces of that (but
// for more than MAX_FILE_IO, for which everybody else would have to wait).
const MAX_FILE_IO = 1 << 30;
const limited = (f: OpenFile, n: number): number =>
  Math.min(n, f.inode.type === S_IFREG ? MAX_FILE_IO : MAX_IO);

/**
 * Reads or writes a file of the filesystem's, piece by piece (`one` does one: how much
 * of it there was). Where one has to wait, the call goes on there when it's made again;
 * where one fails, what there was before counts.
 */
function pieces(
  t: Thread,
  v: Iovec,
  one: (addr: number, n: number, done: number) => number,
): number {
  let done = t.call.fileDone ?? 0;
  let skip = done;
  for (const e of v) {
    let at = Math.min(skip, e.len);
    skip -= at;
    while (at < e.len && done < MAX_FILE_IO) {
      const want = Math.min(e.len - at, MAX_IO, MAX_FILE_IO - done);
      let n: number;
      try {
        n = one(e.base + at, want, done);
      } catch (x) {
        if (done > 0 && x instanceof E.SysError) return done;
        throw x;
      }
      at += n;
      t.call.fileDone = done += n;
      if (n < want) return done;
    }
  }
  return done;
}
/** (Without a copy of it in between.) */
const fileRead = (
  t: Thread,
  f: FileOpen,
  v: Iovec,
  pos: number | null,
): number =>
  pieces(t, v, (addr, n, done) => {
    const b = f.fetch(n, pos === null ? f.pos : pos + done);
    t.writeBytes(addr, b);
    if (pos === null) f.pos += b.length;
    return b.length;
  });
const fileWrite = (
  t: Thread,
  f: FileOpen,
  v: Iovec,
  pos: number | null,
): number =>
  pieces(t, v, (addr, n, done) => {
    t.readInto(addr, f.transfer(n));
    return pos !== null
      ? f.put(n, pos + done, false)
      : f.put(n, f.flags & O_APPEND ? -1 : f.pos);
  });

/** Reads at `pos`, or (null) at the file's position. */
function read(
  t: Thread,
  f: OpenFile,
  addr: number,
  n: number,
  pos: number | null = null,
): number {
  if (f instanceof FileOpen)
    return fileRead(t, f, [{ base: addr, len: n }], pos);
  n = limited(f, n);
  let done = 0;
  do {
    const b = new Uint8Array(Math.min(n - done, MAX_IO));
    const got = pos === null ? f.read(t, b) : f.readAt(b, pos + done);
    if (got > 0)
      t.writeBytes(addr + done, got === b.length ? b : b.subarray(0, got));
    done += got;
    if (got < b.length) break;
  } while (done < n);
  return done;
}
function write(
  t: Thread,
  f: OpenFile,
  addr: number,
  n: number,
  pos: number | null = null,
): number {
  if (f instanceof FileOpen)
    return fileWrite(t, f, [{ base: addr, len: n }], pos);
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
function readv(
  t: Thread,
  f: OpenFile,
  v: Iovec,
  pos: number | null = null,
): number {
  if (f instanceof FileOpen) return fileRead(t, f, v, pos);
  if (!f.seekable) {
    const b = new Uint8Array(iovecLength(v));
    const n = f.read(t, b);
    scatterBytes(t, v, b.subarray(0, n));
    return n;
  }
  let done = 0;
  for (const e of v) {
    const n =
      e.len === 0
        ? 0
        : read(t, f, e.base, e.len, pos === null ? null : pos + done);
    done += n;
    if (n < e.len || done >= MAX_FILE_IO) break;
  }
  return done;
}
function writev(
  t: Thread,
  f: OpenFile,
  v: Iovec,
  pos: number | null = null,
): number {
  if (f instanceof FileOpen) return fileWrite(t, f, v, pos);
  if (!f.seekable) return f.write(t, gatherBytes(t, v));
  let done = 0;
  for (const e of v) {
    const n =
      e.len === 0
        ? 0
        : write(t, f, e.base, e.len, pos === null ? null : pos + done);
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

function statBytes(s: Stat): Uint8Array {
  return STAT.encode({
    st_dev: s.dev,
    st_ino: s.ino,
    st_mode: s.mode,
    st_nlink: s.nlink,
    st_uid: s.uid,
    st_gid: s.gid,
    st_rdev: s.rdev,
    st_size: s.size,
    st_atim: s.atime,
    st_mtim: s.mtime,
    st_ctim: s.ctime,
    st_blksize: PAGE,
    st_blocks: s.blocks,
  });
}
function statvfsBytes(s: Space): Uint8Array {
  return STATVFS.encode({
    f_bsize: PAGE,
    f_frsize: PAGE,
    f_blocks: s.total,
    f_bfree: s.free,
    f_bavail: s.available,
    f_files: s.files,
    f_ffree: s.filesFree,
    f_favail: s.filesFree,
    f_fsid: s.dev,
    f_namemax: 255,
    f_flag: (s.readOnly ? ST.ST_RDONLY : 0) | (s.noSuid ? ST.ST_NOSUID : 0),
    f_basetype: s.type,
  });
}
/** A time as the filesystem takes it. */
function timeOf(v: number): number {
  if (v < TIME_OMIT) fail(E.EINVAL);
  return v === TIME_NOW ? Infinity : v === TIME_OMIT ? -Infinity : v / 1e6;
}

function getdents(t: Thread, c: Cpu): number {
  const f = fileOf(t, int(c, 0));
  if (f.inode.type !== S_IFDIR) fail(E.ENOTDIR);
  const room = Math.min(ulong(c, 2), 65536);
  const out = new Uint8Array(room);
  const d = new DataView(out.buffer);
  let n = 0;
  let full = false;
  f.readdir(t, (ino, next, type, entry) => {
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
      return newFd(
        t,
        e.file,
        cmd === FCNTL.F_DUPFD_CLOEXEC
          ? FD.FD_CLOEXEC
          : cmd === FCNTL.F_DUPFD_CLOFORK
            ? FD.FD_CLOFORK
            : 0,
        arg,
      );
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
      p.revents =
        e === null
          ? POLLNVAL
          : e.file.poll(waiter) & (p.events | POLLERR | POLLHUP);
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
    list.push({
      fd: POLLFD.get(e, "fd"),
      events: POLLFD.get(e, "events"),
      revents: 0,
    });
  }
  if (ulong(c, 3) !== 0) temporaryMask(t, t.readBig(ulong(c, 3)));
  const r = pollFds(t, list, wait(c, 2));
  restoreMask(t);
  const d = new DataView(b.buffer);
  list.forEach((p, i) =>
    d.setInt16(POLLFD.size * i + POLLFD.offset("revents"), p.revents, true),
  );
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
const offset = (c: Cpu, i: number): number =>
  long(c, i) < 0 ? fail(E.EINVAL) : long(c, i);

/** What a device (or any file) is asked, whose argument goes as the request says. */
function ioctl(t: Thread, fd: number, request: number, at: number): number {
  const f = fileOf(t, fd);
  const data = new Uint8Array((request >>> 16) & IOCPARM_MASK);
  if (request & IOC.IOC_IN) data.set(t.readBytes(at, data.length));
  const d = new DataView(data.buffer);
  let r = 0;
  switch (request) {
    case TTY.FIOCLEX:
    case TTY.FIONCLEX:
      fcntl(t, fd, FCNTL.F_SETFD, request === TTY.FIOCLEX ? FD.FD_CLOEXEC : 0);
      break;
    case TTY.FIONBIO:
      f.flags =
        d.getInt32(0, true) !== 0
          ? f.flags | O_NONBLOCK
          : f.flags & ~O_NONBLOCK;
      break;
    case TTY.FIONREAD:
      d.setInt32(0, f.available(), true);
      break;
    case TTY.SIOCATMARK:
      d.setInt32(0, socketOf(t, fd).atMark ? 1 : 0, true);
      break;
    default:
      r = terminalControl(t, fd, request, data)
        ? 0
        : f.control(t, request, data);
  }
  if (request & IOC.IOC_OUT) t.writeBytes(at, data);
  return r;
}

/** Mounts a filesystem, as the BSDs' mount() does. */
function mount(
  t: Thread,
  type: string,
  path: string,
  flags: number,
  at: number,
): number {
  if (flags & ~(MNT.MNT_RDONLY | MNT.MNT_NOSUID | MNT.MNT_NODEV))
    fail(E.EINVAL);
  let source = type;
  const options: Record<string, string> = {};
  if (at !== 0) {
    const b = t.readBytes(at, MOUNT_ARGS.size);
    const string = (name: "fspec" | "options"): string =>
      MOUNT_ARGS.get(b, name) === 0
        ? ""
        : t.readString(MOUNT_ARGS.get(b, name));
    source = string("fspec") || type;
    for (const o of string("options").split(",")) {
      const equals = o.indexOf("=");
      if (o !== "")
        options[equals < 0 ? o : o.slice(0, equals)] =
          equals < 0 ? "" : o.slice(equals + 1);
    }
  }
  if (flags & MNT.MNT_RDONLY) options.ro = "";
  if (flags & MNT.MNT_NOSUID) options.nosuid = "";
  if (flags & MNT.MNT_NODEV) options.nodev = "";
  withNames(() =>
    t.kernel.nodes.call(
      "mount",
      t.proc.root.id,
      t.proc.cwd.id,
      path,
      t.proc.who,
      type,
      source,
      options,
    ),
  );
  return 0;
}

export function fileCalls(k: Kernel): void {
  /** (dirfd, path)'s arguments are the first two. */
  const on = <R>(
    t: Thread,
    c: Cpu,
    remote: InFiles<R>,
    local: InMemory<R>,
  ): R => onTarget(t, int(c, 0), ulong(c, 1), remote, local);
  const follow = (flags: number): boolean =>
    (flags & AT.AT_SYMLINK_NOFOLLOW) === 0;
  /** Where (dirfd, path) is, for what makes or takes away names. */
  const place = (
    t: Thread,
    dirfd: number,
    pathAt: number,
  ): [number, string] => {
    const path = readPath(t, pathAt);
    return [at(t, dirfd, path).id, path];
  };
  install(k, {
    open: (t, c) =>
      open(t, int(c, 0), readPath(t, ulong(c, 1)), int(c, 2), int(c, 3)),
    close: (t, c) => (t.proc.fds.close(int(c, 0)) ? 0 : fail(E.EBADF)),
    read: (t, c) =>
      read(t, readableFile(t, int(c, 0)), ulong(c, 1), ulong(c, 2)),
    write: (t, c) =>
      write(t, writableFile(t, int(c, 0)), ulong(c, 1), ulong(c, 2)),
    pread: (t, c) =>
      read(
        t,
        seekable(readableFile(t, int(c, 0))),
        ulong(c, 1),
        ulong(c, 2),
        offset(c, 3),
      ),
    pwrite: (t, c) =>
      write(
        t,
        seekable(writableFile(t, int(c, 0))),
        ulong(c, 1),
        ulong(c, 2),
        offset(c, 3),
      ),
    readv: (t, c) =>
      readv(t, readableFile(t, int(c, 0)), iovecs(t, ulong(c, 1), int(c, 2))),
    writev: (t, c) =>
      writev(t, writableFile(t, int(c, 0)), iovecs(t, ulong(c, 1), int(c, 2))),
    preadv: (t, c) =>
      readv(
        t,
        seekable(readableFile(t, int(c, 0))),
        iovecs(t, ulong(c, 1), int(c, 2)),
        offset(c, 3),
      ),
    pwritev: (t, c) =>
      writev(
        t,
        seekable(writableFile(t, int(c, 0))),
        iovecs(t, ulong(c, 1), int(c, 2)),
        offset(c, 3),
      ),
    seek: (t, c) => seek(fileOf(t, int(c, 0)), long(c, 1), int(c, 2)),
    truncate: (t, c) => {
      const length = offset(c, 2);
      if (ulong(c, 1) === 0) writableFile(t, int(c, 0));
      on(
        t,
        c,
        (root, dir, path, who) => {
          const n = k.nodes.find(
            k.nodes.call("truncate", root, dir, path, who, length),
          );
          if (n instanceof FileNode) n.forget();
        },
        (i, who) => {
          if (ulong(c, 1) !== 0) i.check(who, W_OK);
          i.truncate(length);
        },
      );
      return 0;
    },
    allocate: (t, c) => {
      const f = writableFile(t, int(c, 0));
      if (f.inode.type !== S_IFREG)
        fail(f.inode.type === S_IFIFO ? E.ESPIPE : E.ENODEV);
      if (offset(c, 1) < 0 || long(c, 2) <= 0) fail(E.EINVAL);
      const end = long(c, 1) + long(c, 2);
      if (f instanceof FileOpen) k.nodes.call("allocate", f.file.id, end);
      else if (f.inode instanceof MemoryFile && end > f.inode.size)
        f.inode.truncate(end);
      return 0;
    },
    stat: (t, c) => {
      const s = on(
        t,
        c,
        (root, dir, path, who) =>
          unpack(k.nodes.call("stat", root, dir, path, who, follow(int(c, 3)))),
        (i) => i.stat(),
      );
      t.writeBytes(ulong(c, 2), statBytes(s));
      return 0;
    },
    access: (t, c) => {
      const mode = int(c, 2);
      const flags = int(c, 3);
      if (mode & ~7) fail(E.EINVAL);
      const p = t.proc;
      const who =
        flags & AT.AT_EACCESS
          ? p.who
          : { uid: p.ruid, gid: p.rgid, groups: p.groups };
      on(
        t,
        c,
        (root, dir, path) =>
          void k.nodes.call(
            "access",
            root,
            dir,
            path,
            who,
            follow(flags),
            mode,
          ),
        (i) => i.check(who, mode),
      );
      return 0;
    },
    chmod: (t, c) => {
      const mode = int(c, 2) & 0o7777;
      on(
        t,
        c,
        (root, dir, path, who) =>
          k.nodes.call("chmod", root, dir, path, who, follow(int(c, 3)), mode),
        (i, who) => i.chmod(who, mode),
      );
      return 0;
    },
    chown: (t, c) => {
      on(
        t,
        c,
        (root, dir, path, who) =>
          k.nodes.call(
            "chown",
            root,
            dir,
            path,
            who,
            follow(int(c, 4)),
            int(c, 2),
            int(c, 3),
          ),
        (i, who) => i.chown(who, int(c, 2), int(c, 3)),
      );
      return 0;
    },
    utimens: (t, c) => {
      const atime = timeOf(long(c, 2));
      const mtime = timeOf(long(c, 3));
      on(
        t,
        c,
        (root, dir, path, who) =>
          k.nodes.call(
            "utimes",
            root,
            dir,
            path,
            who,
            follow(int(c, 4)),
            atime,
            mtime,
          ),
        (i, who) => i.utimes(who, atime, mtime),
      );
      return 0;
    },
    link: (t, c) => {
      const [dir, path] = place(t, int(c, 0), ulong(c, 1));
      const [toDir, to] = place(t, int(c, 2), ulong(c, 3));
      withNames(() =>
        k.nodes.call(
          "link",
          t.proc.root.id,
          dir,
          path,
          t.proc.who,
          toDir,
          to,
          (int(c, 4) & AT.AT_SYMLINK_FOLLOW) !== 0,
        ),
      );
      return 0;
    },
    unlink: (t, c) => {
      const [dir, path] = place(t, int(c, 0), ulong(c, 1));
      k.nodes.gone(
        withNames(() =>
          k.nodes.call(
            "unlink",
            t.proc.root.id,
            dir,
            path,
            t.proc.who,
            (int(c, 2) & AT.AT_REMOVEDIR) !== 0,
          ),
        ),
      );
      return 0;
    },
    rename: (t, c) => {
      const [dir, path] = place(t, int(c, 0), ulong(c, 1));
      const [toDir, to] = place(t, int(c, 2), ulong(c, 3));
      k.nodes.gone(
        withNames(() =>
          k.nodes.call(
            "rename",
            t.proc.root.id,
            dir,
            path,
            t.proc.who,
            toDir,
            to,
          ),
        ),
      );
      return 0;
    },
    symlink: (t, c) => {
      const to = t.readString(ulong(c, 0));
      const [dir, path] = place(t, int(c, 1), ulong(c, 2));
      withNames(() =>
        k.nodes.call("symlink", t.proc.root.id, dir, path, t.proc.who, to),
      );
      return 0;
    },
    readlink: (t, c) => {
      const to = on(
        t,
        c,
        (root, dir, path, who) =>
          k.nodes.call("readlink", root, dir, path, who),
        () => fail(E.EINVAL),
      );
      const b = bytesOf(to).subarray(0, Math.min(ulong(c, 3), 4096));
      t.writeBytes(ulong(c, 2), b);
      return b.length;
    },
    mkdir: (t, c) => {
      const [dir, path] = place(t, int(c, 0), ulong(c, 1));
      withNames(() =>
        k.nodes.call(
          "mkdir",
          t.proc.root.id,
          dir,
          path,
          t.proc.who,
          int(c, 2) & ~t.proc.umask,
        ),
      );
      return 0;
    },
    mknod: (t, c) => {
      const [dir, path] = place(t, int(c, 0), ulong(c, 1));
      const type = int(c, 2) & S_IFMT || S_IFREG;
      if (type !== S_IFIFO && type !== S_IFREG) fail(E.EPERM);
      withNames(() =>
        k.nodes.call(
          "mknod",
          t.proc.root.id,
          dir,
          path,
          t.proc.who,
          type | (int(c, 2) & 0o7777 & ~t.proc.umask),
          0,
          false,
        ),
      );
      return 0;
    },
    getdents,
    statvfs: (t, c) => {
      const s = on(
        t,
        c,
        (root, dir, path, who) => k.nodes.call("space", root, dir, path, who),
        (i) => i.space(),
      );
      t.writeBytes(ulong(c, 2), statvfsBytes(s));
      return 0;
    },
    ioctl: (t, c) => ioctl(t, int(c, 0), int(c, 1) >>> 0, ulong(c, 2)),
    mount: (t, c) =>
      mount(
        t,
        t.readString(ulong(c, 0)),
        readPath(t, ulong(c, 1)),
        int(c, 2),
        ulong(c, 3),
      ),
    unmount: (t, c) => {
      if (int(c, 1) !== 0) fail(E.EINVAL);
      const path = readPath(t, ulong(c, 0));
      // (What nobody uses any more isn't in the way.)
      k.nodes.letGo();
      withNames(() =>
        k.nodes.call("umount", t.proc.root.id, t.proc.cwd.id, path, t.proc.who),
      );
      return 0;
    },
    sync: (t, c) => {
      if (int(c, 0) !== -1 && !(fileOf(t, int(c, 0)).inode instanceof Node))
        return 0;
      return sync(t);
    },
    dup: (t, c) =>
      newFd(t, fileOf(t, int(c, 0)), fdFlags(int(c, 2)), int(c, 1)),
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
      const [r, w] = makePipe(flags, t.proc.euid, t.proc.egid);
      const [a, b] = newFds(t, [r, w], fdFlags(flags));
      t.writeU32(ulong(c, 0), a);
      t.writeU32(ulong(c, 0) + 4, b);
      return 0;
    },
    poll,
    chdir: (t, c) => {
      const d = on(
        t,
        c,
        (root, dir, path, who) => k.nodes.directory(root, dir, path, who),
        () => fail(E.ENOTDIR),
      );
      t.proc.changeDirectory(d);
      return 0;
    },
    chroot: (t, c) => {
      if (t.proc.euid !== 0) fail(E.EPERM);
      const d = on(
        t,
        c,
        (root, dir, path, who) => k.nodes.directory(root, dir, path, who),
        () => fail(E.ENOTDIR),
      );
      t.proc.changeRoot(d);
      return 0;
    },
    getcwd: (t, c) => {
      const room = ulong(c, 1);
      if (room === 0) fail(E.EINVAL);
      const s = k.nodes.call("path", t.proc.cwd.id, t.proc.root.id);
      if (s.length + 1 > room) fail(E.ERANGE);
      t.writeBytes(ulong(c, 0), bytesOf(`${s}\0`));
      return ulong(c, 0);
    },
  });
}
