// Globals the browser and Node give JS and npm packages expect: timers,
// microtasks, performance.now() and console. esbuild injects these
// (kernel/Makefile, --inject): a free reference to `setTimeout` anywhere in
// the bundle becomes this module's export, which is faster than a global
// object lookup. They are also on the global object, for code that reads
// `globalThis.setTimeout` or `window.setTimeout`, and the global object is
// `window` and `self` as in a browser.
//
// Time is virtual until the kernel has a timer interrupt: runEventLoop()
// runs the timers in order of their due time, jumping the clock forward to
// each, and the microtask queue empties after every task.
import { print } from "jsos:intrinsics";

type Timer = { id: number; at: number; seq: number; fn: (...args: unknown[]) => void; args: unknown[] };

let clock = 0;
let nextId = 1;
let seq = 0;
let timers: Timer[] = [];
let microtasks: (() => void)[] = [];

function report(e: unknown): void {
  print(`Uncaught ${e}`);
}

export function setTimeout(fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]): number {
  const id = nextId++;
  timers.push({ id, at: clock + Math.max(0, ms), seq: seq++, fn, args });
  return id;
}

export function clearTimeout(id: number | undefined): void {
  timers = timers.filter((t) => t.id !== id);
}

export function queueMicrotask(fn: () => void): void {
  microtasks.push(fn);
}

export const performance = { now: (): number => clock };

export const console = {
  log: (...args: unknown[]): void => print(args.join(" ")),
  warn: (...args: unknown[]): void => print("warning: " + args.join(" ")),
  error: (...args: unknown[]): void => print("error: " + args.join(" ")),
};

function runMicrotasks(): void {
  while (microtasks.length) {
    const fn = microtasks.shift()!;
    try {
      fn();
    } catch (e) {
      report(e);
    }
  }
}

/** Runs everything queued until there is nothing left to do. */
export function runEventLoop(): void {
  runMicrotasks();
  while (timers.length) {
    let next = timers[0];
    for (const t of timers) if (t.at < next.at || (t.at === next.at && t.seq < next.seq)) next = t;
    timers = timers.filter((t) => t !== next);
    clock = Math.max(clock, next.at);
    try {
      next.fn(...next.args);
    } catch (e) {
      report(e);
    }
    runMicrotasks();
  }
}

const global = globalThis as unknown as Record<string, unknown>;
global.window = global.self = globalThis;
Object.assign(global, { setTimeout, clearTimeout, queueMicrotask, performance, console });
