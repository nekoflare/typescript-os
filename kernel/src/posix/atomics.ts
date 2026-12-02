// Waiting on what's in memory, as JavaScript's Atomics do, and what's done about the robust
// mutexes of a thread that ends.
import type { Cpu } from "./cpu";
import { PAGE } from "./pool";
import { Access } from "./space";
import { CLOCK, ROBUST, ROBUST_LIST, TIMER_ABSTIME } from "./abi";
import { int, long, time, ulong } from "./calls";
import * as E from "./errno";
import { fail } from "./errno";
import type { Thread } from "./process";
import { now } from "./vfs";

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

/** atomic_wait. */
export function atomicWait(t: Thread, c: Cpu): number {
  if (t.call.woken) return 0;
  if (t.timedOut) return fail(E.ETIMEDOUT);
  if (t.waitKey === null) {
    const addr = ulong(c, 0);
    const key = keyOf(t, addr);
    const clock = int(c, 2);
    if (clock !== CLOCK.CLOCK_REALTIME && clock !== CLOCK.CLOCK_MONOTONIC)
      fail(E.EINVAL);
    if ((t.readU32(addr) | 0) !== int(c, 1)) fail(E.EAGAIN);
    const absolute = (int(c, 3) & TIMER_ABSTIME) !== 0;
    const begin = t.kernel.now();
    t.call.deadline =
      long(c, 4) < 0
        ? Infinity
        : begin +
          time(c, 4) -
          (!absolute ? 0 : clock === CLOCK.CLOCK_REALTIME ? now() : begin);
    if (t.call.deadline <= begin) fail(E.ETIMEDOUT);
    t.waitKey = key;
    t.call.cleanup = () => leave(t);
    const list = sleepers.get(key);
    if (list === undefined) sleepers.set(key, [t]);
    else list.push(t);
  }
  return t.block([], t.call.deadline);
}

/** Wakes at most `count` of who sleeps on what's at an address: how many that were. */
export function notify(t: Thread, addr: number, count: number): number {
  const key = keyOf(t, addr);
  const list = sleepers.get(key);
  if (list === undefined) return 0;
  const woken = list.splice(0, count);
  if (list.length === 0) sleepers.delete(key);
  for (const n of woken) {
    n.waitKey = null;
    n.call.woken = true;
    n.wake();
  }
  return woken.length;
}

/** The mutexes a thread can have of those that are robust. */
const MAX = 2048;

/** A thread ends, or its program does: the robust mutexes it has are nobody's, and say so. */
export function releaseRobust(t: Thread): void {
  const head = t.robustList;
  t.robustList = 0;
  if (head === 0) return;
  const { space } = t.proc;
  const b = new Uint8Array(8);
  const d = new DataView(b.buffer);
  const word = (addr: number): number | null =>
    addr > 0 && addr < 2 ** 47 && space.read(addr, b.subarray(0, 4))
      ? d.getUint32(0, true)
      : null;
  const pointer = (addr: number): number | null =>
    addr > 0 && addr < 2 ** 47 && space.read(addr, b)
      ? d.getUint32(4, true) * 4294967296 + d.getUint32(0, true)
      : null;
  const list = new Uint8Array(ROBUST_LIST.size);
  if (!space.read(head, list)) return;
  const offset = ROBUST_LIST.get(list, "offset");
  const release = (entry: number, pending: boolean): void => {
    // (Its lowest bit isn't the address's.)
    const addr = Math.floor(entry / 2) * 2 + offset;
    const v = word(addr);
    if (v === null) return;
    const its = (v & ROBUST.TID) >>> 0 === t.tid;
    if (its) {
      d.setUint32(0, ((v & ROBUST.WAITERS) | ROBUST.OWNER_DIED) >>> 0, true);
      if (!space.write(addr, b.subarray(0, 4))) return;
    }
    // (One it was about to unlock may be unlocked already, but its waiters not awake.)
    if (its ? (v & ROBUST.WAITERS) !== 0 : pending && v === 0) {
      try {
        notify(t, addr, 1);
      } catch {
        // It can't be waited on, either.
      }
    }
  };
  const pending = ROBUST_LIST.get(list, "pending");
  let entry: number | null = ROBUST_LIST.get(list, "list");
  for (
    let i = 0;
    i < MAX &&
    entry !== null &&
    entry !== 0 &&
    Math.floor(entry / 2) * 2 !== head;
    i++
  ) {
    const next: number | null = pointer(Math.floor(entry / 2) * 2);
    if (entry !== pending) release(entry, false);
    entry = next;
  }
  if (pending !== 0) release(pending, true);
}
