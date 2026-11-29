// Globals the browser and Node give JS and npm packages expect: timers,
// microtasks, performance.now(), console, TextEncoder/TextDecoder and Worker. esbuild injects these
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
import { agentAlive, agentSpawn, print, runMicrotasks, takeUnhandledRejections } from "jsos:intrinsics";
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

/**
 * Web Workers, so far without messages: `new Worker(new URL("./w.ts",
 * import.meta.url))` runs w.ts in an agent of its own (platform/agent.c):
 * its own heap and instances of the modules, preemptively scheduled below
 * the main program, so a worker that computes for seconds doesn't stop the
 * desktop. The build (tools/modules.mjs) turns the URL, which must be a
 * literal, into the module's ID. The worker runs its module and the jobs
 * that queued, then ends: it has no event loop yet (no timers, no messages).
 */
export class Worker {
  private readonly agent: number;
  constructor(url: string | URL, _options?: { type?: "classic" | "module"; name?: string }) {
    const n = agentSpawn(String(url));
    if (n < 0) throw new Error(`Worker: no module ${String(url)} (name it with new URL("./file.ts", import.meta.url))`);
    this.agent = n;
  }
  /** Non-standard, until there are messages: whether it's still running. */
  get running(): boolean {
    return agentAlive(this.agent);
  }
}

/** The WHATWG TextEncoder: strings to UTF-8 (lone surrogates become U+FFFD). */
export class TextEncoder {
  readonly encoding = "utf-8";
  encode(s = ""): Uint8Array {
    const out: number[] = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdfff) {
        const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
        if (c <= 0xdbff && d >= 0xdc00 && d <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        } else c = 0xfffd;
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  }
}

/**
 * The WHATWG TextDecoder for UTF-8 (malformed sequences become U+FFFD, a
 * BOM is dropped) and windows-1252's Latin-1 subset ("latin1", "ascii").
 * Other encodings are a RangeError, as browsers say of ones they don't know.
 */
export class TextDecoder {
  readonly encoding: string;
  constructor(label = "utf-8") {
    const l = label.trim().toLowerCase();
    if (l === "utf-8" || l === "utf8" || l === "unicode-1-1-utf-8") this.encoding = "utf-8";
    else if (l === "latin1" || l === "ascii" || l === "us-ascii" || l === "iso-8859-1" || l === "windows-1252") this.encoding = "windows-1252";
    else throw new RangeError(`Failed to construct 'TextDecoder': The encoding label provided ('${label}') is invalid.`);
  }
  decode(input?: ArrayBuffer | ArrayBufferView): string {
    const b =
      input === undefined ? new Uint8Array(0) : input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    let s = "";
    if (this.encoding !== "utf-8") {
      for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
      return s;
    }
    let i = b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
    while (i < b.length) {
      const c = b[i];
      const n = c < 0x80 ? 0 : c >= 0xc2 && c < 0xe0 ? 1 : c >= 0xe0 && c < 0xf0 ? 2 : c >= 0xf0 && c < 0xf5 ? 3 : -1;
      if (n < 0) {
        s += "\ufffd";
        i++;
        continue;
      }
      let cp = n === 0 ? c : c & (0x3f >> n);
      let j = 1;
      for (; j <= n && i + j < b.length; j++) {
        const d = b[i + j];
        const lo = j === 1 && c === 0xe0 ? 0xa0 : j === 1 && c === 0xf0 ? 0x90 : 0x80;
        const hi = j === 1 && c === 0xed ? 0x9f : j === 1 && c === 0xf4 ? 0x8f : 0xbf;
        if (d < lo || d > hi) break;
        cp = (cp << 6) | (d & 63);
      }
      if (j <= n) {
        s += "\ufffd";
        i += j;
        continue;
      }
      s += String.fromCodePoint(cp);
      i += n + 1;
    }
    return s;
  }
}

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
Object.assign(global, { setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, performance, console, TextEncoder, TextDecoder, Worker });
