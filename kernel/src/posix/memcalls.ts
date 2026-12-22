// System calls on memory.
import type { Cpu } from "./cpu";
import { PAGE } from "./pool";
import { Access, MMAP_TOP, PROT_WRITE, SPACE_END } from "./space";
import type { Mapping, PageSource } from "./space";
import { MAP, MS, OPEN } from "./abi";
import { atomicWait, notify } from "./atomics";
import { fdFlags, fileOf, install, int, long, newFd, ulong } from "./calls";
import * as E from "./errno";
import { fail } from "./errno";
import type { Kernel, Thread } from "./process";
import { ZERO } from "@/fs/devices";
import { FileNode, Node, sync } from "./nodes";
import {
  MemoryFile,
  O_ACCMODE,
  O_CREAT,
  O_EXCL,
  O_TRUNC,
  R_OK,
  W_OK,
} from "./vfs";

function mmap(t: Thread, cpu: Cpu): number {
  const space = t.proc.space;
  const addr = ulong(cpu, 0);
  const length = Math.ceil(ulong(cpu, 1) / PAGE) * PAGE;
  const prot = int(cpu, 2) & 7;
  const flags = int(cpu, 3);
  const fd = int(cpu, 4);
  const offset = long(cpu, 5);
  const shared = (flags & MAP.MAP_SHARED) !== 0;
  if (
    length === 0 ||
    shared === ((flags & MAP.MAP_PRIVATE) !== 0) ||
    offset < 0 ||
    offset % PAGE !== 0
  )
    fail(E.EINVAL);
  if (length > MMAP_TOP) fail(E.ENOMEM);
  let source: PageSource | null = null;
  let name = "";
  let from = offset;
  const anonymous = (flags & MAP.MAP_ANONYMOUS) !== 0;
  if (!anonymous) {
    const f = fileOf(t, fd);
    const part = f.mapping(offset, length);
    if (part !== null) {
      if (!shared) fail(E.EINVAL);
      source = part.source;
      from = part.offset;
    } else if (f.inode instanceof FileNode || f.inode instanceof MemoryFile)
      source = f.inode;
    else if (!(f.inode instanceof Node && f.inode.rdev === ZERO))
      fail(E.ENODEV);
    if (!f.readable || (shared && prot & PROT_WRITE && !f.writable))
      fail(E.EACCES);
    name = f.path;
  }
  let start: number;
  if (flags & MAP.MAP_FIXED) {
    if (addr % PAGE !== 0 || addr < PAGE) fail(E.EINVAL);
    if (addr + length > SPACE_END) fail(E.ENOMEM);
    start = addr;
    space.unmap(start, start + length);
  } else {
    start = space.findFree(length, Math.ceil(addr / PAGE) * PAGE);
    if (start === 0) fail(E.ENOMEM);
  }
  if (shared && source === null) {
    // Shared anonymous memory is a file nobody can name.
    const memory = new MemoryFile(t.kernel.pool, 0o600, 0, 0);
    memory.truncate(length);
    source = memory;
  }
  const m: Mapping = {
    start,
    end: start + length,
    prot,
    shared,
    source,
    offset: anonymous ? 0 : from,
    stack: false,
    name,
  };
  space.add(m);
  return start;
}

// ------------------------------------------------------------ shared memory objects

/** POSIX's, by name: files in no directory. */
const objects = new Map<string, MemoryFile>();
const OBJECTS_MAX = 4096;

function shmName(t: Thread, addr: number): string {
  const name = t.readString(addr, 1024).replace(/^\/+/, "");
  if (name.length > 255) fail(E.ENAMETOOLONG);
  return name === "" || name.includes("/") ? fail(E.EINVAL) : name;
}
function shmOpen(t: Thread, c: Cpu): number {
  const p = t.proc;
  const name = shmName(t, ulong(c, 0));
  const flags = int(c, 1);
  const access = flags & O_ACCMODE;
  if (access !== OPEN.O_RDONLY && access !== OPEN.O_RDWR) fail(E.EINVAL);
  let f = objects.get(name);
  if (f === undefined) {
    if (!(flags & O_CREAT)) fail(E.ENOENT);
    if (objects.size >= t.kernel.room(OBJECTS_MAX)) fail(E.ENOSPC);
    f = new MemoryFile(
      t.kernel.pool,
      int(c, 2) & ~p.umask & 0o777,
      p.euid,
      p.egid,
    );
    f.named = true;
    objects.set(name, f);
  } else {
    if (flags & O_CREAT && flags & O_EXCL) fail(E.EEXIST);
    f.check(p.who, access === OPEN.O_RDWR ? R_OK | W_OK : R_OK);
    if (flags & O_TRUNC) f.truncate(0);
  }
  return newFd(t, f.open(t, access), fdFlags(flags | OPEN.O_CLOEXEC));
}

export function memoryCalls(k: Kernel): void {
  install(k, {
    mmap,
    munmap: (t, c) => {
      const a = ulong(c, 0);
      const len = Math.ceil(ulong(c, 1) / PAGE) * PAGE;
      if (a % PAGE !== 0 || len === 0 || a + len > SPACE_END) fail(E.EINVAL);
      t.proc.space.unmap(a, a + len);
      return 0;
    },
    mprotect: (t, c) => {
      const a = ulong(c, 0);
      const len = Math.ceil(ulong(c, 1) / PAGE) * PAGE;
      if (a % PAGE !== 0) fail(E.EINVAL);
      if (a + len > SPACE_END) fail(E.ENOMEM);
      return len === 0 || t.proc.space.protect(a, a + len, int(c, 2) & 7)
        ? 0
        : fail(E.ENOMEM);
    },
    // (Mappings and files are the same memory.)
    msync: (t, c) => {
      const a = ulong(c, 0);
      if (a % PAGE !== 0) fail(E.EINVAL);
      for (let at = a; at < a + ulong(c, 1);) {
        const m = t.proc.space.find(at);
        if (m === null) fail(E.ENOMEM);
        at = m.end;
      }
      return int(c, 2) & MS.MS_SYNC ? sync(t) : 0;
    },
    shm_open: shmOpen,
    shm_unlink: (t, c) => {
      const name = shmName(t, ulong(c, 0));
      const f = objects.get(name);
      if (f === undefined) fail(E.ENOENT);
      if (t.proc.euid !== 0 && t.proc.euid !== f.uid) fail(E.EACCES);
      objects.delete(name);
      f.named = false;
      f.released();
      return 0;
    },
    atomic_wait: atomicWait,
    atomic_notify: (t, c) => notify(t, ulong(c, 0), Math.max(0, int(c, 1))),
  });
}
