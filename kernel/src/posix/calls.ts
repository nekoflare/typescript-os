// What the system calls (files.ts, processes.ts, memory.ts, time.ts,
// signalcalls.ts, terminals.ts, sockets.ts, system.ts) have in common:
// reading their arguments, file descriptors, and the table of them.
import type { Cpu } from "./cpu";
import { AT, CALL, FAILS, FD, IOVEC } from "./abi";
import { EBADF, EINVAL, EMFILE, ENOENT, ENOTDIR, EPERM, fail } from "./errno";
import type { Credentials } from "@/fs/vnode";
import { Node } from "./nodes";
import { Portal } from "./port";
import type { Kernel, SystemCall, Thread } from "./process";
import { LocalInode, O_CLOEXEC, O_CLOFORK, OpenFile, S_IFDIR } from "./vfs";
import type { Inode } from "./vfs";

/** Some of the calls, by name. */
export type Calls = { [N in keyof typeof CALL]?: SystemCall };

export function install(k: Kernel, calls: Calls): void {
  for (const [name, f] of Object.entries(calls)) {
    const n = CALL[name as keyof typeof CALL];
    k.calls[n] = f;
    k.names[n] = name;
    k.fails[n] = FAILS[name as keyof typeof CALL];
  }
}

// ------------------------------------------------------------ arguments

/** An int argument. */
export const int = (c: Cpu, i: number): number => c.x[c.argument(i)];
/** A pointer, size or other unsigned one. */
export const ulong = (c: Cpu, i: number): number =>
  (c.x[c.argument(i)] >>> 0) + (c.x[c.argument(i) + 1] >>> 0) * 4294967296;
/** A signed 64-bit one. */
export const long = (c: Cpu, i: number): number =>
  c.x[c.argument(i) + 1] * 4294967296 + (c.x[c.argument(i)] >>> 0);
/** A signal set. */
export const sigset = (c: Cpu, i: number): bigint =>
  (BigInt(c.x[c.argument(i) + 1] >>> 0) << 32n) |
  BigInt(c.x[c.argument(i)] >>> 0);
/** Nanoseconds, as the milliseconds everything here counts in. */
export const time = (c: Cpu, i: number): number => long(c, i) / 1e6;
/** How long to wait: milliseconds, or Infinity. */
export const wait = (c: Cpu, i: number): number =>
  c.x[c.argument(i) + 1] < 0 ? Infinity : long(c, i) / 1e6;
/** Milliseconds, as a result. */
export const nanoseconds = (ms: number): number => Math.floor(ms * 1e6);

// ------------------------------------------------------------ files

export function fileOf(t: Thread, fd: number): OpenFile {
  const e = t.proc.fds.get(fd);
  return e === null ? fail(EBADF) : e.file;
}
export function readableFile(t: Thread, fd: number): OpenFile {
  const f = fileOf(t, fd);
  return f.readable ? f : fail(EBADF);
}
export function writableFile(t: Thread, fd: number): OpenFile {
  const f = fileOf(t, fd);
  return f.writable ? f : fail(EBADF);
}
/** The descriptor's flags that open's (or a socket type's) flags ask for. */
export const fdFlags = (flags: number): number =>
  (flags & O_CLOEXEC ? FD.FD_CLOEXEC : 0) |
  (flags & O_CLOFORK ? FD.FD_CLOFORK : 0);

export function newFd(t: Thread, f: OpenFile, flags: number, from = 0): number {
  const fd = t.proc.fds.add(f, flags, from);
  if (fd < 0) {
    if (f.refs === 0) f.ref().unref();
    fail(EMFILE);
  }
  return fd;
}
/** Descriptors for all of them, or for none. */
export function newFds(t: Thread, files: OpenFile[], flags: number): number[] {
  const out: number[] = [];
  for (const f of files) {
    const fd = t.proc.fds.add(f, flags);
    if (fd < 0) break;
    out.push(fd);
  }
  if (out.length === files.length) return out;
  for (const f of files.slice(out.length)) if (f.refs === 0) f.ref().unref();
  for (const fd of out) t.proc.fds.close(fd);
  return fail(EMFILE);
}
/** A path a program gave, which must be one. */
export function readPath(t: Thread, addr: number): string {
  const path = t.readString(addr);
  return path === "" ? fail(ENOENT) : path;
}
/** Where a dirfd says a relative path starts. */
export function at(t: Thread, dirfd: number, path: string): Node {
  if (path.charCodeAt(0) === 47 || dirfd === AT.AT_FDCWD) return t.proc.cwd;
  const i = fileOf(t, dirfd).inode;
  return i instanceof Node && i.type === S_IFDIR ? i : fail(ENOTDIR);
}
/** What's done in the filesystem, at a path from a directory (both by their ids; an empty path is `at` itself). */
export type InFiles<R> = (
  root: number,
  at: number,
  path: string,
  who: Credentials,
) => R;
/** What's done with an inode of our own. */
export type InMemory<R> = (i: LocalInode, who: Credentials) => R;

function onInode<R>(
  t: Thread,
  i: Inode,
  remote: InFiles<R>,
  local: InMemory<R>,
): R {
  const who = t.proc.who;
  if (i instanceof Node) return remote(t.proc.root.id, i.id, "", who);
  return i instanceof LocalInode ? local(i, who) : fail(EINVAL);
}
/** Does something with what a path names, wherever that is. */
export function onPath<R>(
  t: Thread,
  from: Node,
  path: string,
  remote: InFiles<R>,
  local: InMemory<R>,
): R {
  for (;;) {
    try {
      return remote(t.proc.root.id, from.id, path, t.proc.who);
    } catch (e) {
      if (!(e instanceof Portal)) throw e;
      // /dev/fd/N, and what's in it where that's a directory.
      const slash = e.rest.indexOf("/");
      const name = slash < 0 ? e.rest : e.rest.slice(0, slash);
      const rest = slash < 0 ? "" : e.rest.slice(slash + 1);
      const f = /^(0|[1-9]\d*)$/.test(name)
        ? t.proc.fds.get(Number(name))
        : null;
      if (f === null) fail(ENOENT);
      const i = f.file.inode;
      if (slash < 0) return onInode(t, i, remote, local);
      if (!(i instanceof Node) || i.type !== S_IFDIR) return fail(ENOTDIR);
      from = i;
      path = rest === "" ? "." : rest;
    }
  }
}
/** The same for (dirfd, path): dirfd's own inode where there's no path. */
export function onTarget<R>(
  t: Thread,
  dirfd: number,
  pathAt: number,
  remote: InFiles<R>,
  local: InMemory<R>,
): R {
  if (pathAt === 0)
    return onInode(
      t,
      dirfd === AT.AT_FDCWD ? t.proc.cwd : fileOf(t, dirfd).inode,
      remote,
      local,
    );
  const path = readPath(t, pathAt);
  return onPath(t, at(t, dirfd, path), path, remote, local);
}
/** Does something with names, which can't be /dev/fd's. */
export function withNames<R>(f: () => R): R {
  try {
    return f();
  } catch (e) {
    if (e instanceof Portal) fail(EPERM);
    throw e;
  }
}
export function privileged(t: Thread): void {
  if (t.proc.euid !== 0) fail(EPERM);
}

// ------------------------------------------------------------ memory

/** The most one read or write copies at once. */
export const MAX_IO = 1 << 20;

export type Iovec = { base: number; len: number }[];
export function iovecs(t: Thread, addr: number, n: number): Iovec {
  if (n < 0 || n > 1024) fail(EINVAL);
  const b = t.readBytes(addr, IOVEC.size * n);
  const out: Iovec = [];
  for (let i = 0; i < n; i++) {
    const e = b.subarray(IOVEC.size * i);
    out.push({ base: IOVEC.get(e, "iov_base"), len: IOVEC.get(e, "iov_len") });
  }
  return out;
}
export const iovecLength = (v: Iovec): number =>
  Math.min(
    MAX_IO,
    v.reduce((n, e) => n + e.len, 0),
  );
export function gatherBytes(t: Thread, v: Iovec): Uint8Array {
  const out = new Uint8Array(iovecLength(v));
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
