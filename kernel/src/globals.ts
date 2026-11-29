// Globals the browser and Node give JS and npm packages expect: timers,
// microtasks, performance.now() and console. esbuild injects these
// (kernel/Makefile, --inject): a free reference to `setTimeout` anywhere in
// the bundle becomes this module's export, which is faster than a global
// object lookup. They are also on the global object, for code that reads
// `globalThis.setTimeout` or `window.setTimeout`, and the global object is
// `window` and `self` as in a browser.
//
// Time is virtual unless a Host is set: then runEventLoop() runs timers
// when the machine's clock says they are due, handles input in between, and
// never returns. Without one, it runs the timers in order of their due time,
// jumping the clock forward to each, and returns once none are left (what
// the scripted boot does, so tests are deterministic). Either way the
// microtask queue empties after every task. The queue is the runtime's
// (runtime/src/promise.c), shared with promise jobs, so queueMicrotask
// callbacks and then() handlers interleave as in node.
import { print, runMicrotasks, takeUnhandledRejections } from "jsos:intrinsics";
import { clock as tsc, span } from "./profile";

type Timer = { id: number; at: number; seq: number; fn: (...args: unknown[]) => void; args: unknown[] };

/** What a real-time event loop needs from the machine. */
export type Host = {
  /** Milliseconds since boot. */
  now(): number;
  /** Handles the input that has arrived. */
  poll(): void;
  /** Returns when there may be input, or at `until` (Infinity: only for input). */
  wait(until: number): void;
};

let host: Host | null = null;
let clock = 0;

/** Switches the event loop to real time and input. */
export function setHost(h: Host): void {
  host = h;
}

const now = (): number => (host !== null ? host.now() : clock);
let nextId = 1;
let seq = 0;
let timers: Timer[] = [];

let onUncaught: ((e: unknown) => void) | null = null;

/** Also tells `fn` about every exception a task throws (the desktop's error screen). */
export function setUncaughtHandler(fn: ((e: unknown) => void) | null): void {
  onUncaught = fn;
}

function tell(e: unknown): void {
  if (onUncaught === null) return;
  try {
    onUncaught(e);
  } catch (e2) {
    print(`the uncaught-exception handler threw: ${e2}`);
  }
}

function report(e: unknown): void {
  print(`Uncaught ${e}`);
  tell(e);
}

export function setTimeout(fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]): number {
  const id = nextId++;
  timers.push({ id, at: now() + Math.max(0, ms), seq: seq++, fn, args });
  return id;
}

export function clearTimeout(id: number | undefined): void {
  timers = timers.filter((t) => t.id !== id);
}

// The runtime's, read before the global is overwritten below.
const runtimeQueueMicrotask = (globalThis as unknown as { queueMicrotask: (fn: () => void) => void }).queueMicrotask;

export function queueMicrotask(fn: () => void): void {
  runtimeQueueMicrotask(fn);
}

export const performance = { now };

// setInterval, on setTimeout: the id stays the same across runs.
const intervals = new Map<number, number>();
let nextInterval = 1;

export function setInterval(fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]): number {
  const id = nextInterval++;
  const tick = () => {
    intervals.set(id, setTimeout(tick, ms));
    fn(...args);
  };
  intervals.set(id, setTimeout(tick, ms));
  return id;
}

export function clearInterval(id: number | undefined): void {
  if (id === undefined) return;
  clearTimeout(intervals.get(id));
  intervals.delete(id);
}

export const console = {
  log: (...args: unknown[]): void => print(args.join(" ")),
  warn: (...args: unknown[]): void => print("warning: " + args.join(" ")),
  error: (...args: unknown[]): void => print("error: " + args.join(" ")),
};

// Empties the job queue, reporting what a callback throws (and carrying
// on), then the rejections nobody handled.
function drainMicrotasks(): void {
  for (;;) {
    try {
      runMicrotasks();
      break;
    } catch (e) {
      report(e);
    }
  }
  for (const reason of takeUnhandledRejections()) {
    print(`Uncaught (in promise) ${reason}`);
    tell(reason);
  }
}

/**
 * Runs timers, microtasks and (with a Host) input. Without a Host it returns
 * when nothing is left to do; with one it never returns.
 */
export function runEventLoop(): void {
  drainMicrotasks();
  for (;;) {
    if (host !== null) {
      const t0 = tsc();
      try {
        host.poll();
      } catch (e) {
        report(e); // an input handler threw
      }
      drainMicrotasks();
      span("event loop: input", t0);
    }
    if (!timers.length) {
      if (host === null) return;
      host.wait(Infinity);
      continue;
    }
    let next = timers[0];
    for (const t of timers) if (t.at < next.at || (t.at === next.at && t.seq < next.seq)) next = t;
    if (host !== null) {
      if (next.at > host.now()) {
        host.wait(next.at);
        continue;
      }
    } else clock = Math.max(clock, next.at);
    timers = timers.filter((t) => t !== next);
    const t0 = tsc();
    try {
      next.fn(...next.args);
    } catch (e) {
      report(e);
    }
    drainMicrotasks();
    span("event loop: busy", t0);
  }
}

const global = globalThis as unknown as Record<string, unknown>;
global.window = global.self = globalThis;
Object.assign(global, { setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, performance, console });
