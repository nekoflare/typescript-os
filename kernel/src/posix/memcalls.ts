// System calls on memory, and waiting on what's in it.
import type { Cpu } from "../riscv/cpu";
import { PAGE } from "../riscv/pool";
import { Access, MMAP_TOP, PROT_WRITE } from "../riscv/space";
import type { Mapping, PageSource } from "../riscv/space";
import { MAP, MS, OPEN } from "./abi";
import { fdFlags, fileOf, install, int, long, newFd, ulong, wait } from "./calls";
import * as E from "./errno";
import { fail } from "./errno";
import type { Kernel, Thread } from "./process";
import { ZERO } from "../fs/devices";
import { sync } from "./files";
import { FileNode, Node } from "./nodes";
import { MemoryFile, O_ACCMODE, O_CREAT, O_EXCL, O_TRUNC, R_OK, W_OK } from "./vfs";

/** No mapping goes past this. */
const ADDRESS_TOP = 0xf0000000;

function mmap(t: Thread, cpu: Cpu): number {
  const space = t.proc.space;
  const addr = ulong(cpu, 0);
  const length = Math.ceil(ulong(cpu, 1) / PAGE) * PAGE;
  const prot = int(cpu, 2) & 7;
  const flags = int(cpu, 3);
  const fd = int(cpu, 4);
  const offset = long(cpu, 5);
  const shared = (flags & MAP.MAP_SHARED) !== 0;
  if (length === 0 || shared === ((flags & MAP.MAP_PRIVATE) !== 0) || offset < 0 || offset % PAGE !== 0) fail(E.EINVAL);
  if (length > MMAP_TOP) fail(E.ENOMEM);
  let source: PageSource | null = null;
  let name = "";
  const anonymous = (flags & MAP.MAP_ANONYMOUS) !== 0;
  if (!anonymous) {
    const f = fileOf(t, fd);
    if (f.inode instanceof FileNode || f.inode instanceof MemoryFile) source = f.inode;
    else if (!(f.inode instanceof Node && f.inode.rdev === ZERO)) fail(E.ENODEV);
    if (!f.readable || (shared && prot & PROT_WRITE && !f.writable)) fail(E.EACCES);
    name = f.path;
  }
  let start: number;
  if (flags & MAP.MAP_FIXED) {
    if (addr % PAGE !== 0 || addr < PAGE) fail(E.EINVAL);
    if (addr + length > ADDRESS_TOP) fail(E.ENOMEM);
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
  const m: Mapping = { start, end: start + length, prot, shared, source, offset: anonymous ? 0 : offset, stack: false, name, code: null };
  space.add(m);
  return start;
}

// ------------------------------------------------------------ waiting on memory

const sleepers = new Map<string, Thread[]>();
const spaceIds = new WeakMap<object, number>();
let nextSpaceId = 1;

/** What names a word, for whoever shares it. */
function keyOf(t: Thread, addr: number): string {
  if (addr % 4 !== 0) fail(E.EINVAL);
  const space = t.proc.space;
  const frame = space.touch(addr, Access.Read);
  if (frame < 0) {
    t.kernel.nodes.orWait();
    fail(E.EFAULT);
  }
  const m = space.find(addr);
  if (m !== null && m.shared) return `s${frame * PAGE + (addr % PAGE)}`;
  let id = spaceIds.get(space);
  if (id === undefined) {
    id = nextSpaceId++;
    spaceIds.set(space, id);
  }
  return `${id}:${addr}`;
}
function leave(t: Thread): void {
  if (t.waitKey === null) return;
  const list = sleepers.get(t.waitKey);
  if (list !== undefined) {
    const i = list.indexOf(t);
    if (i >= 0) list.splice(i, 1);
    if (list.length === 0) sleepers.delete(t.waitKey);
  }
  t.waitKey = null;
}
function atomicWait(t: Thread, c: Cpu): number {
  if (t.call.woken) return 0;
  if (t.timedOut) {
    leave(t);
    return fail(E.ETIMEDOUT);
  }
  if (t.waitKey === null) {
    const addr = ulong(c, 0);
    const key = keyOf(t, addr);
    if ((t.readU32(addr) | 0) !== int(c, 1)) fail(E.EAGAIN);
    t.call.deadline = t.kernel.now() + wait(c, 2);
    t.waitKey = key;
    const list = sleepers.get(key);
    if (list === undefined) sleepers.set(key, [t]);
    else list.push(t);
  }
  return t.block([], t.call.deadline);
}
function atomicNotify(t: Thread, c: Cpu): number {
  const key = keyOf(t, ulong(c, 0));
  const list = sleepers.get(key);
  if (list === undefined) return 0;
  const woken = list.splice(0, Math.max(0, int(c, 1)));
  if (list.length === 0) sleepers.delete(key);
  for (const n of woken) {
    n.waitKey = null;
    n.call.woken = true;
    n.wake();
  }
  return woken.length;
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
    f = new MemoryFile(t.kernel.pool, int(c, 2) & ~p.umask & 0o777, p.euid, p.egid);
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
      if (a % PAGE !== 0 || len === 0 || a + len > ADDRESS_TOP) fail(E.EINVAL);
      t.proc.space.unmap(a, a + len);
      return 0;
    },
    mprotect: (t, c) => {
      const a = ulong(c, 0);
      const len = Math.ceil(ulong(c, 1) / PAGE) * PAGE;
      if (a % PAGE !== 0) fail(E.EINVAL);
      if (a + len > ADDRESS_TOP) fail(E.ENOMEM);
      return len === 0 || t.proc.space.protect(a, a + len, int(c, 2) & 7) ? 0 : fail(E.ENOMEM);
    },
    // (Mappings and files are the same memory.)
    msync: (t, c) => {
      const a = ulong(c, 0);
      if (a % PAGE !== 0) fail(E.EINVAL);
      for (let at = a; at < a + ulong(c, 1); ) {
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
    atomic_notify: atomicNotify,
  });
}
