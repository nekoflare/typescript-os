// What the system calls (files.ts, processes.ts, memory.ts, time.ts,
// signalcalls.ts, terminals.ts, sockets.ts, system.ts) have in common:
// reading their arguments, file descriptors, and the table of them.
import type { Cpu } from "../riscv/cpu";
import { AT, CALL, FD, IOVEC } from "./abi";
import { EBADF, EINVAL, EMFILE, EPERM, EROFS, ENOTDIR, fail } from "./errno";
import type { Process, SystemCall, Thread } from "./process";
import { Directory, Inode, O_CLOEXEC, O_CLOFORK, OpenFile, resolve } from "./vfs";
import type { Kernel } from "./process";

/** Some of the calls, by name. */
export type Calls = { [N in keyof typeof CALL]?: SystemCall };

export function install(k: Kernel, calls: Calls): void {
  for (const [name, f] of Object.entries(calls)) {
    const n = CALL[name as keyof typeof CALL];
    k.calls[n] = f;
    k.names[n] = name;
  }
}

// ------------------------------------------------------------ arguments

/** An int argument. */
export const int = (c: Cpu, i: number): number => c.x[2 * (10 + i)];
/** A pointer, size or other unsigned one. */
export const ulong = (c: Cpu, i: number): number => c.reg(10 + i);
/** A signed 64-bit one. */
export const long = (c: Cpu, i: number): number => c.x[2 * (10 + i) + 1] * 4294967296 + (c.x[2 * (10 + i)] >>> 0);
/** A signal set. */
export const sigset = (c: Cpu, i: number): bigint => (BigInt(c.x[2 * (10 + i) + 1] >>> 0) << 32n) | BigInt(c.x[2 * (10 + i)] >>> 0);
/** Nanoseconds, as the milliseconds everything here counts in. */
export const time = (c: Cpu, i: number): number => long(c, i) / 1e6;
/** How long to wait: milliseconds, or Infinity. */
export const wait = (c: Cpu, i: number): number => (c.x[2 * (10 + i) + 1] < 0 ? Infinity : long(c, i) / 1e6);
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
export const fdFlags = (flags: number): number => (flags & O_CLOEXEC ? FD.FD_CLOEXEC : 0) | (flags & O_CLOFORK ? FD.FD_CLOFORK : 0);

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
/** Where a dirfd says a relative path starts. */
export function at(t: Thread, dirfd: number, path: string): Directory {
  if (path.charCodeAt(0) === 47 || dirfd === AT.AT_FDCWD) return t.proc.cwd;
  const i = fileOf(t, dirfd).inode;
  return i instanceof Directory ? i : fail(ENOTDIR);
}
/** The inode of (dirfd, path): dirfd's own where there's no path. */
export function target(t: Thread, dirfd: number, pathAt: number, flags: number): Inode {
  if (pathAt === 0) return dirfd === AT.AT_FDCWD ? t.proc.cwd : fileOf(t, dirfd).inode;
  const path = t.readString(pathAt);
  return resolve(t.walker, at(t, dirfd, path), path, (flags & AT.AT_SYMLINK_NOFOLLOW) === 0);
}
export const owns = (p: Process, i: Inode): boolean => p.euid === 0 || p.euid === i.uid;
export function mayWrite(i: Inode): void {
  if (i.fs.readOnly) fail(EROFS);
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
export const iovecLength = (v: Iovec): number => Math.min(MAX_IO, v.reduce((n, e) => n + e.len, 0));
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
