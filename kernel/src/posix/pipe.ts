// Pipes and FIFOs.
import { EAGAIN, EINVAL, ENXIO, EPIPE, ENOTTY, fail } from "./errno";
import type { Thread } from "./process";
import { SIG } from "./signals";
import { Inode, O_ACCMODE, O_NONBLOCK, OpenFile, POLLERR, POLLHUP, POLLIN, POLLOUT, S_IFIFO, WaitQueue } from "./vfs";
import type { FileSystem } from "./vfs";

const CAPACITY = 65536;
/** Writes up to this long are never mixed with others'. */
export const PIPE_BUF = 4096;

/** Bytes on their way: a ring. */
export class ByteQueue {
  private buf = new Uint8Array(4096);
  private head = 0;
  length = 0;
  constructor(readonly capacity: number) {}
  get room(): number {
    return this.capacity - this.length;
  }
  push(data: Uint8Array): void {
    if (this.length + data.length > this.buf.length) {
      const bigger = new Uint8Array(Math.max(this.buf.length * 2, this.length + data.length));
      const n = this.length;
      this.copyOut(bigger, 0, n);
      this.buf = bigger;
      this.head = 0;
    }
    let at = (this.head + this.length) % this.buf.length;
    const first = Math.min(data.length, this.buf.length - at);
    this.buf.set(data.subarray(0, first), at);
    if (first < data.length) this.buf.set(data.subarray(first), 0);
    at += data.length;
    this.length += data.length;
  }
  private copyOut(out: Uint8Array, skip: number, n: number): void {
    const at = (this.head + skip) % this.buf.length;
    const first = Math.min(n, this.buf.length - at);
    out.set(this.buf.subarray(at, at + first));
    if (first < n) out.set(this.buf.subarray(0, n - first), first);
  }
  /** Takes up to out.length bytes; how many. */
  take(out: Uint8Array): number {
    const n = Math.min(out.length, this.length);
    this.copyOut(out, 0, n);
    this.head = (this.head + n) % this.buf.length;
    this.length -= n;
    return n;
  }
  peek(out: Uint8Array): number {
    const n = Math.min(out.length, this.length);
    this.copyOut(out, 0, n);
    return n;
  }
  clear(): void {
    this.length = 0;
    this.head = 0;
  }
}

export class Pipe extends Inode {
  readonly data = new ByteQueue(CAPACITY);
  readers = 0;
  writers = 0;
  /** How many have opened each end, ever: an open() waiting for the other end sees it come and go. */
  readerCount = 0;
  writerCount = 0;
  readonly canRead = new WaitQueue();
  readonly canWrite = new WaitQueue();
  readonly opened = new WaitQueue();
  constructor(fs: FileSystem, mode: number, uid: number, gid: number) {
    super(fs, S_IFIFO | (mode & 0o7777), uid, gid);
  }
  /** A FIFO's open: waits for the other end. */
  open(t: Thread | null, flags: number): OpenFile {
    const access = flags & O_ACCMODE;
    if (access === 2 || t === null) return new PipeEnd(this, flags);
    if (access === 0) {
      if (this.writers === 0 && !(flags & O_NONBLOCK)) {
        if (t.call.fifo === undefined) {
          t.call.fifo = this.writerCount;
          this.readers++;
          this.readerCount++;
          this.opened.wake();
        }
        if (this.writerCount === t.call.fifo) t.block([this.opened]);
        this.readers--;
      }
    } else if (this.readers === 0) {
      if (flags & O_NONBLOCK) fail(ENXIO);
      if (t.call.fifo === undefined) {
        t.call.fifo = this.readerCount;
        this.writers++;
        this.writerCount++;
        this.opened.wake();
      }
      if (this.readerCount === t.call.fifo) t.block([this.opened]);
      this.writers--;
    }
    return new PipeEnd(this, flags);
  }
}

export class PipeEnd extends OpenFile {
  constructor(
    private readonly pipe: Pipe,
    flags: number,
  ) {
    super(pipe, flags);
    if (this.readable) {
      pipe.readers++;
      pipe.readerCount++;
    }
    if (this.writable) {
      pipe.writers++;
      pipe.writerCount++;
    }
    pipe.opened.wake();
  }
  read(t: Thread, out: Uint8Array): number {
    const p = this.pipe;
    if (out.length === 0) return 0;
    if (p.data.length === 0) {
      if (p.writers === 0) return 0;
      if (this.flags & O_NONBLOCK) fail(EAGAIN);
      t.block([p.canRead]);
    }
    const n = p.data.take(out);
    p.canWrite.wake();
    return n;
  }
  write(t: Thread, data: Uint8Array): number {
    const p = this.pipe;
    let done = t.call.done ?? 0;
    for (;;) {
      if (p.readers === 0) {
        if (done > 0) return done;
        t.proc.signalThread(t, { signo: SIG.PIPE, code: 0, pid: t.proc.pid, uid: t.proc.ruid });
        fail(EPIPE);
      }
      const left = data.length - done;
      if (left === 0) return done;
      // Small writes go whole or not at all.
      const need = data.length <= PIPE_BUF ? left : 1;
      if (p.data.room >= need) {
        const n = Math.min(left, p.data.room);
        p.data.push(data.subarray(done, done + n));
        done += n;
        t.call.done = done;
        p.canRead.wake();
        continue;
      }
      if (this.flags & O_NONBLOCK) {
        if (done > 0) return done;
        fail(EAGAIN);
      }
      t.block([p.canWrite]);
    }
  }
  override poll(t: Thread | null): number {
    const p = this.pipe;
    let r = 0;
    if (this.readable) {
      if (p.data.length > 0) r |= POLLIN;
      if (p.writers === 0 && p.writerCount > 0) r |= POLLHUP;
      t?.watch(p.canRead);
    }
    if (this.writable) {
      if (p.readers === 0) r |= POLLERR;
      else if (p.data.room >= PIPE_BUF) r |= POLLOUT;
      t?.watch(p.canWrite);
    }
    return r;
  }
  override ioctl(t: Thread, request: number, arg: number): number {
    if (request === 0x541b) {
      t.writeU32(arg, this.pipe.data.length);
      return 0;
    }
    return fail(ENOTTY);
  }
  protected override closed(): void {
    const p = this.pipe;
    if (this.readable && --p.readers === 0) p.canWrite.wake();
    if (this.writable && --p.writers === 0) p.canRead.wake();
    if (p.readers === 0 && p.writers === 0) p.data.clear();
  }
}

/** A new pipe's two ends: for reading, for writing. */
export function makePipe(fs: FileSystem, flags: number, uid: number, gid: number): [OpenFile, OpenFile] {
  if (flags & ~(O_NONBLOCK | 0o2000000)) fail(EINVAL);
  const p = new Pipe(fs, 0o600, uid, gid);
  p.nlink = 0;
  return [new PipeEnd(p, flags & O_NONBLOCK), new PipeEnd(p, 1 | (flags & O_NONBLOCK))];
}
