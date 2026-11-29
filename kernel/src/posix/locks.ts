// Advisory file locks: a process's (fcntl F_SETLK), which go when it closes
// any descriptor of the file; an open file description's (F_OFD_SETLK),
// which go with it and are of one kind with a process's; and flock's, also
// an open file description's, which nothing but each other minds. Nobody
// looks for deadlocks.
import type { Thread } from "./process";
import { EAGAIN, EBADF, EINVAL, fail } from "./errno";
import type { Inode, OpenFile, WaitQueue } from "./vfs";

const F_RDLCK = 0;
const F_WRLCK = 1;
export const F_UNLCK = 2;

type Lock = { owner: object; type: number; start: number; end: number; pid: number };

/** The locks on one file. */
export class FileLocks {
  private records: Lock[] = [];
  private whole: Lock[] = [];
  constructor(private readonly wait: WaitQueue) {}

  /** A lock that rules out `owner`'s of this type on [start, end). */
  conflict(flock: boolean, owner: object, type: number, start: number, end: number): Lock | undefined {
    if (type === F_UNLCK) return undefined;
    return (flock ? this.whole : this.records).find((x) => x.owner !== owner && x.start < end && start < x.end && (type === F_WRLCK || x.type === F_WRLCK));
  }

  /** Makes `owner`'s locks on [start, end) of this type (F_UNLCK: none), when it's possible. */
  set(t: Thread, flock: boolean, owner: object, type: number, start: number, end: number, wait: boolean): void {
    if (this.conflict(flock, owner, type, start, end) !== undefined) {
      if (!wait) fail(EAGAIN);
      t.block([this.wait]);
    }
    const kept: Lock[] = [];
    for (const x of flock ? this.whole : this.records) {
      if (x.owner !== owner || x.end < start || x.start > end) kept.push(x);
      else if (x.type === type) {
        // One lock with what's there already, next to it or over it.
        start = Math.min(start, x.start);
        end = Math.max(end, x.end);
      } else {
        if (x.start < start) kept.push({ ...x, end: Math.min(x.end, start) });
        if (x.end > end) kept.push({ ...x, start: Math.max(x.start, end) });
      }
    }
    if (type !== F_UNLCK) kept.push({ owner, type, start, end, pid: owner === t.proc ? t.proc.pid : -1 });
    if (flock) this.whole = kept;
    else this.records = kept;
    this.wait.wake();
  }

  /** The owner's locks go. */
  release(owner: object): void {
    const records = this.records.filter((x) => x.owner !== owner);
    const whole = this.whole.filter((x) => x.owner !== owner);
    if (records.length === this.records.length && whole.length === this.whole.length) return;
    this.records = records;
    this.whole = whole;
    this.wait.wake();
  }
}

const locksOf = (t: Thread, i: Inode): FileLocks => (i.locks ??= new FileLocks(t.kernel.newQueue()));

/** fcntl's F_GETLK, F_SETLK, F_SETLKW (5 to 7) and the F_OFD_ ones (36 to 38). */
export function fcntlLock(t: Thread, f: OpenFile, cmd: number, arg: number): number {
  const b = t.readBytes(arg, 32);
  const d = new DataView(b.buffer);
  const type = d.getInt16(0, true);
  const whence = d.getInt16(2, true);
  let start = t.readI64(arg + 8);
  const length = t.readI64(arg + 16);
  const ofd = cmd >= 36;
  const what = ofd ? cmd - 36 : cmd - 5;
  if (type < 0 || type > 2 || whence < 0 || whence > 2 || (ofd && d.getInt32(24, true) !== 0)) fail(EINVAL);
  start += whence === 1 ? f.pos : whence === 2 ? f.inode.size : 0;
  let end = length === 0 ? Infinity : start + length;
  if (length < 0) [start, end] = [start + length, start];
  if (start < 0) fail(EINVAL);
  const owner: object = ofd ? f : t.proc;
  const locks = locksOf(t, f.inode);
  if (what === 0) {
    const c = locks.conflict(false, owner, type, start, end);
    if (c === undefined) d.setInt16(0, F_UNLCK, true);
    else {
      d.setInt16(0, c.type, true);
      d.setInt16(2, 0, true);
      const put = (at: number, v: number): void => {
        d.setUint32(at, v % 4294967296, true);
        d.setUint32(at + 4, Math.floor(v / 4294967296), true);
      };
      put(8, c.start);
      put(16, c.end === Infinity ? 0 : c.end - c.start);
      d.setInt32(24, c.pid, true);
    }
    t.writeBytes(arg, b);
    return 0;
  }
  if ((type === F_RDLCK && !f.readable) || (type === F_WRLCK && !f.writable)) fail(EBADF);
  locks.set(t, false, owner, type, start, end, what === 2);
  return 0;
}

/** flock: 1 shared, 2 exclusive, 8 unlock; 4 without waiting. */
export function flock(t: Thread, f: OpenFile, op: number): number {
  const what = op & ~4;
  if (what !== 1 && what !== 2 && what !== 8) fail(EINVAL);
  locksOf(t, f.inode).set(t, true, f, what === 8 ? F_UNLCK : what === 2 ? F_WRLCK : F_RDLCK, 0, Infinity, (op & 4) === 0);
  return 0;
}
