// Globals the browser and Node give JS and npm packages expect: timers,
// microtasks, performance.now(), console and Worker (TextEncoder and
// TextDecoder are the runtime's, runtime/src/encoding.c). esbuild injects these
// (kernel/GNUmakefile, --inject): a free reference to `setTimeout` anywhere in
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
  setImportHook,
  takeUnhandledRejections,
  timeNow,
} from "jsos:intrinsics";
import { deserialize, withSerialized } from "./clone";
import { clock as tsc, span } from "./profile";

// import() of a path: a driver's file, which agent 0 loads.
if (__JSOS_ARCH__ === "x86_64")
  setImportHook((specifier: string, module?: string) =>
    import("./loader/imports").then((m) => m.moduleFor(specifier, module)),
  );

type Timer = {
  id: number;
  at: number;
  seq: number;
  fn: (...args: unknown[]) => void;
  args: unknown[];
};

/** What a real-time event loop needs from the machine. */
export type Host = {
  /** Milliseconds since boot. */
  now(): number;
  /** Handles the input that has arrived. */
  poll(): void;
  /**
   * Returns when there may be input, or at `until` (Infinity: only for
   * input). On the web it doesn't wait but says when the loop is to run
   * again (agentNextTimer), and the loop returns: the browser has its turn
   * (platform/web/agent.ts runs the loop again then, or at a message).
   */
  wait(until: number): void;
};

let host: Host | null = null;
let clock = 0;
/** On the web: for how long the loop runs at most before the browser has its turn (ms). */
const TURN = 8;

/** Switches the event loop to real time and input. */
export function setHost(h: Host): void {
  host = h;
}

/** Whether timers run on the machine's clock (a Host is set), not the scripted boot's virtual one. */
export const realTime = (): boolean => host !== null;

/** On the virtual clock: finishes devices' work under way (a disk's reads), true if there was some. */
let settleDevices: () => boolean = () => false;
/**
 * Without a Host, the loop runs no interrupts: before it moves the clock it calls `f`,
 * which waits for what drivers were asked to do (block/serve.ts), so that arrives at the
 * same virtual time every run, as workers' messages do (settleAgents).
 */
export function setDeviceSettler(f: () => boolean): void {
  settleDevices = f;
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
    agentPost(agentParent(), MESSAGE_ERROR, new Encoder().encode(`${e}`));
    return;
  }
  print(`${prefix}${e}`);
  tell(e);
}

export function setTimeout(
  fn: (...args: unknown[]) => void,
  ms = 0,
  ...args: unknown[]
): number {
  const id = nextId++;
  timers.push({ id, at: now() + Math.max(0, ms), seq: seq++, fn, args });
  return id;
}

export function clearTimeout(id: number | undefined): void {
  timers = timers.filter((t) => t.id !== id);
}

// (Read here, as a driver's agent has them no longer when it needs them: hw/sdk/hide.ts.)
const Encoder = TextEncoder;
const Decoder = TextDecoder;

// The runtime's, read before the global is overwritten below.
const runtimeQueueMicrotask = (
  globalThis as unknown as { queueMicrotask: (fn: () => void) => void }
).queueMicrotask;

export function queueMicrotask(fn: () => void): void {
  runtimeQueueMicrotask(fn);
}

export const performance = { now };

// setInterval, on setTimeout: the id stays the same across runs.
const intervals = new Map<number, number>();
let nextInterval = 1;

export function setInterval(
  fn: (...args: unknown[]) => void,
  ms = 0,
  ...args: unknown[]
): number {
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

// encodeURIComponent and the rest, which the runtime lacks: UTF-8, %XX.
const HEX = "0123456789ABCDEF";
const URI_UNRESERVED =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()";

function uriEncode(s: string, keep: string): string {
  s = String(s);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (URI_UNRESERVED.includes(ch) || keep.includes(ch)) {
      out += ch;
      continue;
    }
    const c = s.charCodeAt(i);
    let cp = c;
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) throw new URIError("URI malformed");
      cp = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) throw new URIError("URI malformed");
    const bytes =
      cp < 0x80
        ? [cp]
        : cp < 0x800
          ? [0xc0 | (cp >> 6), 0x80 | (cp & 63)]
          : cp < 0x10000
            ? [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63)]
            : [
                0xf0 | (cp >> 18),
                0x80 | ((cp >> 12) & 63),
                0x80 | ((cp >> 6) & 63),
                0x80 | (cp & 63),
              ];
    for (const b of bytes) out += "%" + HEX[b >> 4] + HEX[b & 15];
  }
  return out;
}

function uriDecode(s: string, keep: string): string {
  s = String(s);
  let out = "";
  for (let i = 0; i < s.length;) {
    if (s[i] !== "%") {
      out += s[i++];
      continue;
    }
    const start = i;
    const bytes: number[] = [];
    while (i < s.length && s[i] === "%") {
      const b = parseInt(s.slice(i + 1, i + 3), 16);
      if (!/^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3)))
        throw new URIError("URI malformed");
      bytes.push(b);
      i += 3;
      // One character's bytes: stop after a whole sequence.
      const lead = bytes[0];
      const need =
        lead < 0x80
          ? 1
          : lead >= 0xf0
            ? 4
            : lead >= 0xe0
              ? 3
              : lead >= 0xc0
                ? 2
                : 0;
      if (need === 0) throw new URIError("URI malformed");
      if (bytes.length === need) break;
    }
    const text = new Decoder("utf-8", { fatal: true }).decode(
      new Uint8Array(bytes),
    );
    out += text.length === 1 && keep.includes(text) ? s.slice(start, i) : text;
  }
  return out;
}

export const encodeURIComponent = (s: string): string => uriEncode(s, "");
export const encodeURI = (s: string): string => uriEncode(s, ";/?:@&=+$,#");
export const decodeURIComponent = (s: string): string => uriDecode(s, "");
export const decodeURI = (s: string): string => uriDecode(s, ";/?:@&=+$,#");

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
/** Kinds from this on are peers': between agents that needn't be one the other's worker. */
const PEERS = 16;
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
    if (list)
      this.map.set(
        type,
        list.filter((f) => f !== fn),
      );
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

type ErrorEventLike = {
  type: "error";
  message: string;
  filename: string;
  lineno: number;
  colno: number;
  error: null;
  defaultPrevented: boolean;
  preventDefault(): void;
};

const workers = new Map<number, Worker>();

/**
 * Web Workers: `new Worker(new URL("./w.ts", import.meta.url))` runs w.ts
 * in an agent of its own (platform/agent.c): its own heap and instances of
 * the modules, preemptively scheduled below the main program, so a worker
 * that computes for seconds doesn't stop the desktop. The build
 * (tools/modules.mjs) turns the URL, which must be a literal, into the
 * module's ID. Messages are structured clones (clone.ts), both ways; an
 * exception the worker doesn't catch is an error event here (printed if
 * nothing handles it), and the worker goes on, unless it ran out of memory:
 * then it has ended (agentAlive says no) when the event comes. There being
 * no memory for one to start is a RangeError. terminate() ends it at once,
 * wherever it is, and frees all it had.
 */
export class Worker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEventLike) => void) | null = null;
  /** Its agent's number, by which peers speak to it. */
  readonly agent: number;
  private readonly name: string;
  private readonly listeners = new Listeners();
  private ended = false;

  /**
   * A `service` outranks other workers: what they ask of it is done before
   * they go on. A `driver`'s agent (hw/agent.ts) outranks services.
   * An `app`'s (agent-app.tsx), and what it starts, can't have the memory
   * the system keeps for itself.
   */
  constructor(
    url: string | URL,
    options?: {
      type?: "classic" | "module";
      name?: string;
      service?: boolean;
      driver?: boolean;
      app?: boolean;
    },
  ) {
    const id = String(url);
    const n = agentSpawn(
      id,
      options?.driver ? 2 : options?.service ? 1 : 0,
      options?.app === true,
    );
    if (n === -2) throw new RangeError("Worker: not enough memory");
    if (n < 0)
      throw new Error(
        `Worker: no module ${id} (name it with new URL("./file.ts", import.meta.url))`,
      );
    this.agent = n;
    this.name = options?.name ?? id;
    workers.set(n, this);
  }
  postMessage(message: unknown, _transfer?: unknown): void {
    withSerialized(
      message,
      (bytes) => !this.ended && agentPost(this.agent, MESSAGE_DATA, bytes),
    );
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
      this.listeners.dispatch(this, "message", {
        type: "message",
        data: deserialize(data),
        target: this,
      });
      return;
    }
    let prevented = false;
    const message = `Uncaught ${new Decoder().decode(data)}`;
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
  selfListeners.dispatch(globalThis, "message", {
    type: "message",
    data: deserialize(data),
    target: globalThis,
  });
}

// Peers: messages between any two agents, of kinds they agree on (fs/agent.ts
// and its clients, drivers' agents and agent 0: hw/link.ts). What isn't waited
// for is given to every onPeer function, each of which takes what's its own;
// what arrives while callPeer() waits for something else is delivered afterwards.
type Message = { from: number; kind: number; data: Uint8Array };
type PeerHandler = (from: number, kind: number, data: Uint8Array) => void;
const peerHandlers: PeerHandler[] = [];
let deferred: Message[] = [];

export function onPeer(f: PeerHandler): void {
  peerHandlers.push(f);
}
/** Posts a structured clone of something: whether there's such an agent. */
export function postPeer(
  agent: number,
  kind: number,
  message: unknown,
): boolean {
  return withSerialized(message, (bytes) => agentPost(agent, kind, bytes));
}
/**
 * Posts something and waits (nothing else of this agent's runs) for that agent's answer,
 * a message of the kind `answer`; null if the agent isn't there. `meanwhile` is given its
 * other messages that arrive before that: those it says it took aren't delivered later.
 */
export function callPeer(
  agent: number,
  kind: number,
  message: unknown,
  answer: number,
  meanwhile: (kind: number, data: Uint8Array) => boolean,
): Uint8Array | null {
  if (!postPeer(agent, kind, message)) return null;
  for (;;) {
    const m = agentReceive();
    if (m === null) agentWait(Infinity);
    else if (m.from !== agent) deferred.push(m);
    else if (m.kind === answer) return m.data;
    else if (!meanwhile(m.kind, m.data)) deferred.push(m);
  }
}

/**
 * Waits (nothing else of this agent's runs) until `done()`, or the time is
 * `until` (timeNow() ms): whether it was done. Agent `agent`'s messages are
 * given to `take` as they come (what it doesn't take is delivered later,
 * as everyone else's is).
 */
export function awaitPeer(
  agent: number,
  until: number,
  take: (kind: number, data: Uint8Array) => boolean,
  done: () => boolean,
): boolean {
  // What it sent before comes first.
  const earlier = deferred.filter((m) => m.from === agent);
  deferred = deferred.filter((m) => m.from !== agent);
  for (const m of earlier) if (!take(m.kind, m.data)) deferred.push(m);
  for (;;) {
    if (done()) return true;
    const m = agentReceive();
    if (m === null) {
      if (timeNow() >= until) return false;
      agentWait(until);
    } else if (m.from !== agent || !take(m.kind, m.data)) deferred.push(m);
  }
}

function deliver(m: Message): void {
  const w = workers.get(m.from);
  if (m.kind >= PEERS) {
    for (const f of peerHandlers) {
      try {
        f(m.from, m.kind, m.data);
      } catch (e) {
        report(e);
      }
    }
    drainMicrotasks();
  } else if (w !== undefined) w.receive(m.kind, m.data);
  else if (inWorker && m.from === agentParent() && m.kind === MESSAGE_DATA)
    receiveFromParent(m.data);
  // Else from a worker since terminated: dropped.
}

/**
 * Delivers the messages that arrived for this agent (to its Workers, or in
 * a worker, from its creator), each a task; whether there were any. The
 * event loop does this; so does boot's waitFor (hw/wait.ts).
 */
export function deliverMessages(): boolean {
  let any = false;
  for (;;) {
    const m = deferred.shift() ?? agentReceive();
    if (m === null) return any;
    any = true;
    deliver(m);
  }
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
  for (const reason of takeUnhandledRejections())
    report(reason, "Uncaught (in promise) ");
}

/**
 * Runs timers, microtasks and (with a Host) input. Without a Host it returns
 * when nothing is left to do; with one it never returns, but on the web,
 * where it returns whenever it would wait (Host.wait), and after a while even
 * if it wouldn't: what the browser did for it (what the GPU drew is there)
 * only arrives in between.
 */
export function runEventLoop(): void {
  const began = __JSOS_ARCH__ === "web" ? timeNow() : 0;
  if (host === null) clockSet(clock);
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
    for (const t of timers)
      if (
        next === null ||
        t.at < next.at ||
        (t.at === next.at && t.seq < next.seq)
      )
        next = t;
    if (host !== null) {
      if (next === null || next.at > host.now()) {
        host.wait(next === null ? Infinity : next.at);
        if (__JSOS_ARCH__ === "web") return;
        continue;
      }
      if (__JSOS_ARCH__ === "web" && timeNow() - began >= TURN)
        return host.wait(next.at);
    } else {
      // The virtual clock: once the workers are idle, on to the earliest
      // timer, this agent's or a worker's (moving the clock wakes those).
      if (settleAgents() || settleDevices()) continue;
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
Object.assign(global, {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  performance,
  console,
  Worker,
  encodeURIComponent,
  encodeURI,
  decodeURIComponent,
  decodeURI,
});

if (inWorker) {
  Object.assign(global, {
    onmessage: null,
    postMessage: (message: unknown, _transfer?: unknown): void => {
      withSerialized(message, (bytes) =>
        agentPost(agentParent(), MESSAGE_DATA, bytes),
      );
    },
    close: (): void => {
      agentKill(agentId());
    },
    addEventListener: (type: string, fn: Listener): void =>
      selfListeners.add(type, fn),
    removeEventListener: (type: string, fn: Listener): void =>
      selfListeners.remove(type, fn),
  });
  // On the scripted boot's virtual clock (agent 0 moves it) when that's in
  // use, so timers fire in the same order every run; on real time otherwise.
  // A worker of the boot's (the filesystem's) was there before that clock: it
  // goes over, with the timers it has. (One on real time isn't idle to
  // settleAgents while it waits for a timer.)
  let onVirtual = false;
  const virtual = (): boolean => {
    if (onVirtual || !clockVirtual()) return onVirtual;
    onVirtual = true;
    const ahead = timeNow() - clockNow();
    for (const t of timers) t.at -= ahead;
    return true;
  };
  setHost({
    // The clock counts whole µs: a timer within one of it is due.
    now: () => (virtual() ? clockNow() + 0.001 : timeNow()),
    poll() {},
    wait: (until) => {
      if (__JSOS_ARCH__ === "web") return agentNextTimer(until);
      const was = onVirtual;
      if (!virtual()) return agentWait(until);
      // (`until` is the other clock's: the loop looks again.)
      if (!was) return;
      agentNextTimer(until);
      agentWait(Infinity);
      agentNextTimer(Infinity);
    },
  });
  agentLoop(runEventLoop);
}
