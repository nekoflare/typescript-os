// Advisory file locks: a process's (fcntl F_SETLK), which go when it closes
// any descriptor of the file, and an open file description's (F_OFD_SETLK),
// which go with it. Nobody looks for deadlocks.
import { FCNTL, FLOCK, LOCK, SEEK } from "./abi";
import type { Thread } from "./process";
import { EAGAIN, EBADF, EINVAL, ENOLCK, fail } from "./errno";
import type { Inode, OpenFile, WaitQueue } from "./vfs";

const { F_RDLCK, F_WRLCK, F_UNLCK } = LOCK;

/** Records one file can have. */
const RECORDS_MAX = 4096;

type Lock = {
  owner: object;
  type: number;
  start: number;
  end: number;
  pid: number;
};

/** The locks on one file. */
export class FileLocks {
  private records: Lock[] = [];
  constructor(private readonly wait: WaitQueue) {}

  /** A lock that rules out `owner`'s of this type on [start, end). */
  conflict(
    owner: object,
    type: number,
    start: number,
    end: number,
  ): Lock | undefined {
    if (type === F_UNLCK) return undefined;
    return this.records.find(
      (x) =>
        x.owner !== owner &&
        x.start < end &&
        start < x.end &&
        (type === F_WRLCK || x.type === F_WRLCK),
    );
  }

  /** Makes `owner`'s locks on [start, end) of this type (F_UNLCK: none), when it's possible. */
  set(
    t: Thread,
    owner: object,
    type: number,
    start: number,
    end: number,
    wait: boolean,
  ): void {
    if (this.conflict(owner, type, start, end) !== undefined) {
      if (!wait) fail(EAGAIN);
      t.block([this.wait]);
    }
    const kept: Lock[] = [];
    for (const x of this.records) {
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
    if (type !== F_UNLCK)
      kept.push({
        owner,
        type,
        start,
        end,
        pid: owner === t.proc ? t.proc.pid : -1,
      });
    if (kept.length > RECORDS_MAX && kept.length > this.records.length)
      fail(ENOLCK);
    this.records = kept;
    this.wait.wake();
  }

  /** The owner's locks go. */
  release(owner: object): void {
    const records = this.records.filter((x) => x.owner !== owner);
    if (records.length === this.records.length) return;
    this.records = records;
    this.wait.wake();
  }
}

const locksOf = (t: Thread, i: Inode): FileLocks =>
  (i.locks ??= new FileLocks(t.kernel.newQueue()));

/** fcntl's F_GETLK, F_SETLK, F_SETLKW, and the F_OFD_ ones. */
export function fcntlLock(
  t: Thread,
  f: OpenFile,
  cmd: number,
  arg: number,
): number {
  const b = t.readBytes(arg, FLOCK.size);
  const type = FLOCK.get(b, "l_type");
  const whence = FLOCK.get(b, "l_whence");
  let start = FLOCK.get(b, "l_start");
  const length = FLOCK.get(b, "l_len");
  const ofd = cmd >= FCNTL.F_OFD_GETLK;
  const what = cmd - (ofd ? FCNTL.F_OFD_GETLK : FCNTL.F_GETLK);
  if (
    (type !== F_RDLCK && type !== F_WRLCK && type !== F_UNLCK) ||
    whence < 0 ||
    whence > 2 ||
    (ofd && FLOCK.get(b, "l_pid") !== 0)
  )
    fail(EINVAL);
  start +=
    whence === SEEK.SEEK_CUR
      ? f.pos
      : whence === SEEK.SEEK_END
        ? f.inode.size
        : 0;
  let end = length === 0 ? Infinity : start + length;
  if (length < 0) [start, end] = [start + length, start];
  if (start < 0) fail(EINVAL);
  const owner: object = ofd ? f : t.proc;
  const locks = locksOf(t, f.inode);
  if (what === 0) {
    const c = locks.conflict(owner, type, start, end);
    const found =
      c === undefined
        ? { l_type: F_UNLCK }
        : {
            l_type: c.type,
            l_whence: 0,
            l_start: c.start,
            l_len: c.end === Infinity ? 0 : c.end - c.start,
            l_pid: c.pid,
          };
    if (c === undefined) {
      const at = FLOCK.offset("l_type");
      b.set(FLOCK.encode(found).subarray(at, at + 2), at);
      t.writeBytes(arg, b);
    } else t.writeBytes(arg, FLOCK.encode(found));
    return 0;
  }
  if ((type === F_RDLCK && !f.readable) || (type === F_WRLCK && !f.writable))
    fail(EBADF);
  locks.set(t, owner, type, start, end, what === 2);
  return 0;
}
