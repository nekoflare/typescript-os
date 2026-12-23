// Fences as files, which a program waits for by poll() and may give to
// another: a sync file (<linux/sync_file.h>'s, by whose name Mesa knows it).
// And a shared buffer's (a dma-buf's: ../drm.ts SharedBuffer), whose users
// say by such files what they'll do with it, as nobody else knows.
import { FD, OPEN, iow, iowr } from "../abi";
import { fileOf, newFd } from "../calls";
import { ECANCELED, EINVAL, ENOENT, ENOTTY, ENXIO, fail } from "../errno";
import type { Thread } from "../process";
import { LocalInode, OpenFile, POLLIN, POLLOUT, S_IFREG } from "../vfs";
import { Args } from "./driver";
import type { Shareable } from "./driver";
import { DONE, all } from "./fence";
import type { Fence } from "./fence";

/** What a file that has no name and no contents of its own is. */
export class Nameless extends LocalInode {
  constructor(private readonly bytes: number) {
    super(S_IFREG | 0o600, 0, 0);
  }
  override get size(): number {
    return this.bytes;
  }
  open(): OpenFile {
    return fail(ENXIO);
  }
}

const MERGE = iowr(">", 3, 48);
const FILE_INFO = iowr(">", 4, 56);
/** struct sync_fence_info's bytes. */
const FENCE_INFO = 80;

export class SyncFile extends OpenFile {
  private name = "";
  constructor(readonly fence: Fence) {
    super(new Nameless(0), OPEN.O_RDWR);
  }
  read(): number {
    return fail(EINVAL);
  }
  write(): number {
    return fail(EINVAL);
  }
  override poll(t: Thread | null): number {
    if (!this.fence.pending) return POLLIN;
    for (const q of this.fence.queues()) t?.watch(q);
    return 0;
  }
  override control(t: Thread, request: number, data: Uint8Array): number {
    const a = new Args(data);
    if (request === MERGE) {
      if (a.u32(40) !== 0 || a.u32(44) !== 0) return fail(EINVAL);
      const other = fileOf(t, a.i32(32));
      if (!(other instanceof SyncFile)) return fail(ENOENT);
      const f = new SyncFile(all([this.fence, other.fence]));
      const end = data.subarray(0, 31).indexOf(0);
      f.name = String.fromCharCode(...data.subarray(0, end < 0 ? 31 : end));
      a.put32(36, newFd(t, f, FD.FD_CLOEXEC));
      return 0;
    }
    if (request !== FILE_INFO) return fail(ENOTTY);
    if (a.u32(36) !== 0 || a.u32(44) !== 0) return fail(EINVAL);
    const leaves = this.fence.leaves();
    const fences = leaves.length === 0 ? [this.fence] : leaves;
    const room = a.u32(40);
    if (room !== 0) {
      if (room < fences.length) return fail(EINVAL);
      const out = new Uint8Array(fences.length * FENCE_INFO);
      const o = new Args(out);
      fences.forEach((f, i) => {
        put(out, i * FENCE_INFO, "job");
        put(out, i * FENCE_INFO + 32, "drm");
        o.put32(i * FENCE_INFO + 64, status(f));
      });
      t.writeBytes(a.u64(48), out);
    }
    data.fill(0, 0, 32);
    put(data, 0, this.name);
    a.put32(32, status(this.fence));
    a.put32(40, fences.length);
    return 0;
  }
}
const put = (to: Uint8Array, at: number, s: string): void => {
  for (let i = 0; i < s.length; i++) to[at + i] = s.charCodeAt(i);
};
/** 1: it's done, 0: it isn't; or why it failed. */
const status = (f: Fence): number =>
  f.state === "pending" ? 0 : f.state === "done" ? 1 : -ECANCELED;

// ------------------------------------------------------------ dma-bufs

const SYNC = iow("b", 0, 8);
const EXPORT_SYNC_FILE = iowr("b", 2, 8);
const IMPORT_SYNC_FILE = iow("b", 3, 8);
const READ = 1;
const WRITE = 2;
const END = 4;

/** What has to be over before a buffer is read (whoever writes it), or written (all else, too). */
const before = (s: Shareable, writes: boolean): Fence =>
  s.work === null
    ? DONE
    : writes
      ? all([s.work.written, s.work.read])
      : s.work.written;

export function pollBuffer(s: Shareable, t: Thread | null): number {
  let can = 0;
  for (const [writes, bit] of [
    [false, POLLIN],
    [true, POLLOUT],
  ] as const) {
    const f = before(s, writes);
    if (!f.pending) can |= bit;
    else for (const q of f.queues()) t?.watch(q);
  }
  return can;
}

/** What's asked of a shared buffer's descriptor. */
export function controlBuffer(
  s: Shareable,
  t: Thread,
  request: number,
  data: Uint8Array,
): number {
  const { work } = s;
  if (work === null) return fail(ENOTTY);
  const a = new Args(data);
  const flags = a.u32(0);
  switch (request) {
    case SYNC: {
      // The CPU begins to do something with a mapping of it, or has. (Its
      // memory is coherent: only what's being drawn is waited for.)
      if (a.u32(4) !== 0 || flags & ~(READ | WRITE | END)) return fail(EINVAL);
      if ((flags & (READ | WRITE)) === 0) return fail(EINVAL);
      const f = before(s, (flags & WRITE) !== 0);
      if ((flags & END) === 0 && f.pending) return t.block(f.queues());
      return 0;
    }
    case EXPORT_SYNC_FILE: {
      if (flags === 0 || flags & ~(READ | WRITE)) return fail(EINVAL);
      const f = new SyncFile(before(s, (flags & WRITE) !== 0));
      a.put32(4, newFd(t, f, FD.FD_CLOEXEC));
      return 0;
    }
    case IMPORT_SYNC_FILE: {
      if (flags === 0 || flags & ~(READ | WRITE)) return fail(EINVAL);
      const f = fileOf(t, a.i32(4));
      if (!(f instanceof SyncFile)) return fail(EINVAL);
      if (flags & WRITE) work.written = all([work.written, f.fence]);
      else work.read = all([work.read, f.fence]);
      return 0;
    }
  }
  return fail(ENOTTY);
}
