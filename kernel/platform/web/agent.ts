// An agent's worker: told what it is by the page (page.ts), it becomes a
// world as the kernel's agents are (platform/agent.c), and runs its module
// and then its event loop. Promises are ours (promise.ts), so that the
// kernel drains their jobs itself; and what the kernel doesn't have and npm
// packages would prefer to its own (MessageChannel for React's scheduler)
// isn't there.
//
// The event loop returns whenever it would wait (src/globals.ts Host), so
// that the browser has its turn: the page can give the worker
// SharedArrayBuffers then, which is the only way it can. It runs again at a
// message, as the buffers a message passes arrive, or when it said
// (agentNextTimer). Waits inside a task (hw/wait.ts waitFor, callPeer)
// block the worker.
import { JsPromise, queueMicrotask, runMicrotasks } from "./promise";
import {
  agentKill,
  agentPost,
  give,
  giveMachine,
  nudge,
  print,
  setup,
  takeDeadline,
  takeLoop,
  timeNow,
  whenGiven,
} from "./intrinsics";
import { openDisk } from "./disk";
import { createHal } from "./webgpu";
import { Agents, BELL, SOUND_FRAME, SOUND_INTS, SOUND_RATE } from "./shared";
import type { Give, Init, ToPage } from "./shared";
import entries from "virtual:jsos-entries";

// What it downloads, for the page to show.
const toPage = globalThis.postMessage.bind(globalThis) as (
  m: ToPage,
  transfer?: Transferable[],
) => void;
new PerformanceObserver((list) => {
  for (const e of list.getEntries() as PerformanceResourceTiming[])
    toPage({ type: "fetched", name: e.name, bytes: e.encodedBodySize });
}).observe({ type: "resource", buffered: true });

// The browser's, before the kernel's globals replace them.
const browserTimeout = globalThis.setTimeout.bind(globalThis);
const browserClearTimeout = globalThis.clearTimeout.bind(globalThis);
const BrowserChannel = globalThis.MessageChannel;
const BrowserPromise = globalThis.Promise;

// Older engines (Pale Moon's) have globals with a getter and nothing to set
// them by, which the kernel's couldn't replace: they're plain ones.
for (let o: object = globalThis; o !== Object.prototype;) {
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(o)))
    if (d.get !== undefined && d.set === undefined && k !== "__proto__")
      try {
        Object.defineProperty(globalThis, k, {
          value: (globalThis as unknown as Record<string, unknown>)[k],
          writable: true,
          enumerable: d.enumerable,
          configurable: true,
        });
      } catch {
        // (It's there to stay, or can't be read here.)
      }
  o = Object.getPrototypeOf(o) as object;
}

/**
 * Where a page's scripts run (src/shell/apps/ie/dom/world.ts): a sandbox the
 * page makes (page.ts), out of everything's reach, and the line to it.
 * Agent 0's, as IE is; what it says is given to `heard` between turns.
 */
let nextSandbox = 1;
class PageSandbox {
  private readonly id = nextSandbox++;
  private readonly port: MessagePort;
  constructor(heard: (m: unknown) => void) {
    const { port1, port2 } = new BrowserChannel();
    this.port = port1;
    port1.onmessage = (e) => heard(e.data);
    toPage({ type: "sandbox", id: this.id, port: port2 }, [port2]);
  }
  post(m: unknown): void {
    this.port.postMessage(m);
  }
  close(): void {
    this.port.onmessage = null;
    this.port.close();
    toPage({ type: "sandboxEnd", id: this.id });
  }
}

/** The sound output (src/aud/browser.ts), agent 0's, which the page plays (sound.ts). */
class SoundOutput {
  readonly rate = SOUND_RATE;
  private control = new Int32Array(new SharedArrayBuffer(SOUND_INTS * 4));
  start(
    format: { rate: number; channels: number },
    frames: number,
    period: number,
  ): Int16Array {
    const { rate, channels } = format;
    const ring = new SharedArrayBuffer(frames * channels * 2);
    const control = new SharedArrayBuffer(SOUND_INTS * 4);
    this.control = new Int32Array(control);
    toPage({
      type: "soundStart",
      start: { ring, control, rate, channels, frames, period },
    });
    return new Int16Array(ring);
  }
  position(): number {
    return Atomics.load(this.control, SOUND_FRAME);
  }
  stop(): void {
    toPage({ type: "soundStop" });
  }
  setVolume(volume: number, muted: boolean): void {
    toPage({ type: "soundVolume", volume, muted });
  }
}

/** The filesystem's agent fetches the userland's pieces, which come between its turns. */
const browserFetch = globalThis.fetch?.bind(globalThis);
const fetchPiece =
  (base: string) =>
  (path: string): Promise<Uint8Array | null> =>
    new JsPromise((resolve, reject) => {
      const url = new URL(`@jsos/userland/${path}`, base).href;
      // (A piece never changes: one that's kept is that, however old.)
      const cache = path === "index" ? "no-cache" : "force-cache";
      browserFetch(url, { cache })
        .then((r) =>
          r.ok
            ? r.arrayBuffer()
            : r.status === 404
              ? null
              : BrowserPromise.reject(new Error(`${path}: ${r.status}`)),
        )
        .then(
          (b) => resolve(b === null ? null : new Uint8Array(b)),
          (e: unknown) => reject(e),
        )
        .then(nudge);
    }) as unknown as Promise<Uint8Array | null>;

const scope = globalThis as unknown as Record<string, unknown>;
for (const name of [
  "MessageChannel",
  "MessagePort",
  "BroadcastChannel",
  "setImmediate",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "requestIdleCallback",
  "cancelIdleCallback",
])
  delete scope[name];
// The kernel's globals set `self` (and `window`) as a browser's are, and
// workers' modules `onmessage`, which is the kernel's (src/globals.ts): a
// worker's are its own accessors.
for (const name of ["self", "onmessage"])
  Object.defineProperty(globalThis, name, {
    value: name === "self" ? globalThis : null,
    writable: true,
    configurable: true,
  });
scope.Promise = JsPromise;
scope.queueMicrotask = queueMicrotask;
/** What @/gfx reaches the GPU by (src/gfx/device.ts), in every agent. */
scope.graphicsHal = createHal(globalThis.navigator?.gpu);

const MESSAGE_ERROR = 1;

function uncaught(init: Init, e: unknown): void {
  const text = e instanceof Error && e.stack ? `${e}\n${e.stack}` : String(e);
  if (init.parent >= 0)
    agentPost(init.parent, MESSAGE_ERROR, new TextEncoder().encode(String(e)));
  print(`Uncaught ${text}`);
}

function drain(init: Init): void {
  for (;;) {
    try {
      runMicrotasks();
      return;
    } catch (e) {
      uncaught(init, e);
    }
  }
}

/** Runs the event loop, and again whenever there's something for it. */
function turns(init: Init, loop: () => void): void {
  const agents = new Agents(init.shared, true);
  const bell = agents.at(init.agent, BELL);
  // (Not an older engine's: Pale Moon's, 35.1, freezes the page sooner or
  // later when it's used.)
  const waitAsync = (
    Atomics as unknown as {
      waitAsync?: (
        a: Int32Array,
        i: number,
        v: number,
        ms?: number,
      ) => { async: boolean; value: Promise<string> | string };
    }
  ).waitAsync;
  let waiting = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // (Not by a timer: browsers have those wait 4 ms, which is half of a turn.)
  const channel = new BrowserChannel();
  channel.port1.onmessage = (): void => turn();
  const again = (): void => channel.port2.postMessage(null);
  const turn = (): void => {
    if (!waiting) return;
    waiting = false;
    whenGiven(null);
    if (timer !== undefined) browserClearTimeout(timer);
    timer = undefined;
    agents.setIdle(init.agent, false);
    // What it had before it ran is looked at again after.
    const rung = agents.bell(init.agent);
    try {
      loop();
    } catch (e) {
      uncaught(init, e);
    }
    const until = takeDeadline();
    waiting = true;
    whenGiven(turn);
    if (agents.bell(init.agent) !== rung) return again();
    agents.setIdle(init.agent, until === Infinity);
    const ms = until - timeNow();
    if (ms <= 0) return again();
    if (ms !== Infinity) timer = browserTimeout(turn, ms);
    if (waitAsync && init.modules) {
      const w = waitAsync(agents.ctl, bell, rung);
      if (w.async) (w.value as Promise<string>).then(turn);
      else browserTimeout(turn, 0);
    } else {
      // No Atomics.waitAsync (Firefox) to go by: it looks at the bell now and then.
      const poll = (): void => {
        if (!waiting) return;
        if (agents.bell(init.agent) !== rung) turn();
        else browserTimeout(poll, 4);
      };
      browserTimeout(poll, 4);
    }
  };
  waiting = true;
  turn();
}

function start(init: Init): void {
  setup(init);
  if (init.agent === 0) {
    scope.PageSandbox = PageSandbox;
    if (init.sound) scope.soundOutput = new SoundOutput();
    // The disk is there before the kernel is.
    openDisk(browserTimeout).then((disk) => {
      scope.keptDisk = disk;
      run(init);
    });
  } else run(init);
}

/** What only one agent has: the userland's files, and the CPU its programs run on. */
function equip(init: Init): Promise<void> | null {
  if (init.entry === "src/fs/agent.ts" && browserFetch !== undefined)
    return import("./userland").then(({ openUserland }) => {
      scope.streamedUserland = openUserland(fetchPiece(init.base)).catch(
        (e: unknown) => {
          print(`userland: ${e instanceof Error ? e.message : String(e)}`);
          return null;
        },
      );
    });
  if (init.entry === "src/posix/agent.ts")
    return import("./machine").then((m) => giveMachine(m.createMachine));
  return null;
}

function run(init: Init): void {
  // The browser's own promises (import()'s), not ours; but in the one script
  // (vite.config.ts classicAgent) import() gives ours, which want draining.
  import("@/globals")
    .then((globals) => {
      const load = entries[init.entry];
      if (!load) throw new Error(`No agent module ${init.entry}`);
      return (equip(init)?.then(load) ?? load()).then(() => globals);
    })
    .then(
      (globals) => {
        drain(init);
        // A worker's module has given its loop; agent 0's (src/main.ts)
        // ran the loop itself, which came back at its first wait.
        turns(init, takeLoop() ?? globals.runEventLoop);
      },
      (err) => {
        uncaught(init, err);
        agentKill(init.agent);
      },
    );
  drain(init);
}

addEventListener("message", (e: MessageEvent<Init | Give>) => {
  const m = e.data;
  if ("entry" in m) start(m);
  else if (m.type === "give") give(m.handles);
});
