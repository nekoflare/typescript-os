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
import {
  agentId,
  agentKill,
  agentLoop,
  agentParent,
  agentPost,
  agentReceive,
  agentSpawn,
  agentsBusy,
  agentNextTimer,
  agentsNextTimer,
  clockNow,
  clockSet,
  clockVirtual,
  agentWait,
  print,
  runMicrotasks,
  takeUnhandledRejections,
  timeNow,
} from "jsos:intrinsics";
import { deserialize, serialize } from "./clone";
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

/** An exception nothing caught: printed (and told), or in a worker, sent to its creator's Worker as an error event. */
function report(e: unknown, prefix = "Uncaught "): void {
  if (inWorker) {
    agentPost(agentParent(), MESSAGE_ERROR, new TextEncoder().encode(`${e}`));
    return;
  }
  print(`${prefix}${e}`);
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

// ---------------------------------------------------------------- workers

// Agents' messages (platform/agent.h): data is a structured clone
// (clone.ts), an error the text of an exception a worker didn't catch.
const MESSAGE_DATA = 0;
const MESSAGE_ERROR = 1;
/** In a worker: the agent that started it gets its postMessage()s. */
const inWorker = agentParent() >= 0;

type Listener = (event: never) => void;
/** addEventListener/removeEventListener/dispatch, for Worker and a worker's global object. */
class Listeners {
  private readonly map = new Map<string, Listener[]>();
  add(type: string, fn: Listener): void {
    const list = this.map.get(type) ?? [];
    if (!list.includes(fn)) list.push(fn);
    this.map.set(type, list);
  }
  remove(type: string, fn: Listener): void {
    const list = this.map.get(type);
    if (list) this.map.set(type, list.filter((f) => f !== fn));
  }
  /** Calls the `on<type>` handler, then the listeners; whether anyone was there. */
  dispatch(target: object, type: string, event: object): boolean {
    const on = (target as Record<string, unknown>)[`on${type}`];
    const list = [...(this.map.get(type) ?? [])];
    if (typeof on === "function") list.unshift(on as Listener);
    for (const fn of list) {
      try {
        (fn as (this: object, e: object) => void).call(target, event);
      } catch (e) {
        report(e);
      }
      drainMicrotasks();
    }
    return list.length > 0;
  }
}

type ErrorEventLike = { type: "error"; message: string; filename: string; lineno: number; colno: number; error: null; defaultPrevented: boolean; preventDefault(): void };

const workers = new Map<number, Worker>();

/**
 * Web Workers: `new Worker(new URL("./w.ts", import.meta.url))` runs w.ts
 * in an agent of its own (platform/agent.c): its own heap and instances of
 * the modules, preemptively scheduled below the main program, so a worker
 * that computes for seconds doesn't stop the desktop. The build
 * (tools/modules.mjs) turns the URL, which must be a literal, into the
 * module's ID. Messages are structured clones (clone.ts), both ways; an
 * exception the worker doesn't catch is an error event here (printed if
 * nothing handles it), and the worker goes on. terminate() ends it at once,
 * wherever it is, and frees all it had.
 */
export class Worker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEventLike) => void) | null = null;
  private readonly agent: number;
  private readonly name: string;
  private readonly listeners = new Listeners();
  private ended = false;

  constructor(url: string | URL, options?: { type?: "classic" | "module"; name?: string }) {
    const id = String(url);
    const n = agentSpawn(id);
    if (n < 0) throw new Error(`Worker: no module ${id} (name it with new URL("./file.ts", import.meta.url))`);
    this.agent = n;
    this.name = options?.name ?? id;
    workers.set(n, this);
  }
  postMessage(message: unknown, _transfer?: unknown): void {
    const bytes = serialize(message);
    if (!this.ended) agentPost(this.agent, MESSAGE_DATA, bytes);
  }
  terminate(): void {
    if (this.ended) return;
    this.ended = true;
    workers.delete(this.agent);
    agentKill(this.agent);
  }
  addEventListener(type: string, fn: Listener): void {
    this.listeners.add(type, fn);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.remove(type, fn);
  }
  /** A message from the worker (deliverMessages). */
  receive(kind: number, data: Uint8Array): void {
    if (kind === MESSAGE_DATA) {
      this.listeners.dispatch(this, "message", { type: "message", data: deserialize(data), target: this });
      return;
    }
    let prevented = false;
    const message = `Uncaught ${new TextDecoder().decode(data)}`;
    const event: ErrorEventLike = {
      type: "error",
      message,
      filename: this.name,
      lineno: 0,
      colno: 0,
      error: null,
      get defaultPrevented() {
        return prevented;
      },
      preventDefault: () => {
        prevented = true;
      },
    };
    this.listeners.dispatch(this, "error", event);
    if (!prevented) report(`${message} (in worker ${this.name})`, "");
  }
}

// A worker's side: its global object has onmessage, postMessage(),
// close() and message listeners, and its event loop (runEventLoop, on real
// time) waits for messages as the main program's waits for interrupts.
const selfListeners = new Listeners();

function receiveFromParent(data: Uint8Array): void {
  selfListeners.dispatch(globalThis, "message", { type: "message", data: deserialize(data), target: globalThis });
}

/**
 * Delivers the messages that arrived for this agent (to its Workers, or in
 * a worker, from its creator), each a task; whether there were any. The
 * event loop does this; so does boot's waitFor (hw/wait.ts).
 */
export function deliverMessages(): boolean {
  let any = false;
  for (let m = agentReceive(); m !== null; m = agentReceive()) {
    any = true;
    const w = workers.get(m.from);
    if (w !== undefined) w.receive(m.kind, m.data);
    else if (inWorker && m.from === agentParent() && m.kind === MESSAGE_DATA) receiveFromParent(m.data);
    // Else from a worker since terminated: dropped.
  }
  return any;
}

/** Workers settleAgents stopped waiting for: busy for longer than SETTLE_MS (one that hangs), until they're quiet again. */
const SETTLE_MS = 3000;
let unsettled = new Set<number>();

/**
 * Without a Host (the scripted boot's virtual clock), before the clock
 * moves: waits until every worker is idle, waiting for a message, so what
 * they send arrives at the same virtual time every run. A worker still busy
 * after SETTLE_MS of real time (one that hangs) isn't waited for again
 * until it has been quiet. Whether messages were delivered meanwhile (the
 * loop then looks again).
 */
function settleAgents(): boolean {
  const start = timeNow();
  for (;;) {
    if (deliverMessages()) return true;
    const busy = agentsBusy();
    unsettled = new Set(busy.filter((n) => unsettled.has(n)));
    if (busy.every((n) => unsettled.has(n))) return false;
    if (timeNow() - start > SETTLE_MS) {
      for (const n of busy) unsettled.add(n);
      return false;
    }
    agentWait(timeNow() + 1);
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
  for (const reason of takeUnhandledRejections()) report(reason, "Uncaught (in promise) ");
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
    deliverMessages();
    let next: Timer | null = null;
    for (const t of timers) if (next === null || t.at < next.at || (t.at === next.at && t.seq < next.seq)) next = t;
    if (host !== null) {
      if (next === null || next.at > host.now()) {
        host.wait(next === null ? Infinity : next.at);
        continue;
      }
    } else {
      // The virtual clock: once the workers are idle, on to the earliest
      // timer, this agent's or a worker's (moving the clock wakes those).
      if (settleAgents()) continue;
      const theirs = agentsNextTimer();
      if (next === null && theirs === Infinity) return;
      if (next === null || theirs < next.at) {
        // A worker's timer is due: wake it. If it was already (the worker
        // hasn't run since: one settleAgents stopped waiting for), give it
        // the CPU, which this agent outranks it for.
        if (theirs <= clock) agentWait(timeNow() + 1);
        clock = Math.max(clock, theirs);
        clockSet(clock);
        continue;
      }
      clock = Math.max(clock, next.at);
      clockSet(clock);
    }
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

if (inWorker) {
  Object.assign(global, {
    onmessage: null,
    postMessage: (message: unknown, _transfer?: unknown): void => {
      agentPost(agentParent(), MESSAGE_DATA, serialize(message));
    },
    close: (): void => {
      agentKill(agentId());
    },
    addEventListener: (type: string, fn: Listener): void => selfListeners.add(type, fn),
    removeEventListener: (type: string, fn: Listener): void => selfListeners.remove(type, fn),
  });
  // On the scripted boot's virtual clock (agent 0 moves it) when that's in
  // use, so timers fire in the same order every run; on real time otherwise.
  if (clockVirtual())
    setHost({
      // The clock counts whole µs: a timer within one of it is due.
      now: () => clockNow() + 0.001,
      poll() {},
      wait: (until) => {
        agentNextTimer(until);
        agentWait(Infinity);
        agentNextTimer(Infinity);
      },
    });
  else setHost({ now: timeNow, poll() {}, wait: (until) => agentWait(until) });
  agentLoop(runEventLoop);
}
