// jsos:intrinsics on the web (vite.config.ts aliases it here): what the
// kernel's C (kernel/platform/, the runtime) gives TypeScript, done with
// what a browser has. An agent is a Web Worker (agent.ts); the page
// (page.ts) shows agent 0's framebuffer, gives it the keyboard and the
// mouse, and starts and ends workers. There is no hardware: what reaches
// it (physical memory, interrupt controllers, DMA, user mode, `asm`)
// throws, and the firmware's tables aren't there.
import {
  Agents,
  ALIVE,
  LOGICAL,
  PRESENTED,
  lockScreen,
  unlockScreen,
} from "./shared";
import type { Init, Screen, ToPage } from "./shared";
import type { createMachine, Machine, Memory } from "./machine";
import {
  runMicrotasks as drainJobs,
  takeUnhandledRejections as takeRejections,
} from "./promise";

// The browser's, before the kernel's globals (src/globals.ts) replace them.
const nativePost = globalThis.postMessage?.bind(globalThis) as
  ((m: unknown) => void) | undefined;
const perf = globalThis.performance;
const perfNow = perf.now.bind(perf);

let init: Init | null = null;
let agents: Agents | null = null;
let loop: (() => void) | null = null;

function toPage(m: ToPage): void {
  nativePost?.(m);
}

function unsupported(name: string): never {
  throw new Error(`${name}: not on the web`);
}

/** agent.ts: what this worker was told when it started. */
export function setup(i: Init): void {
  init = i;
  agents = new Agents(i.shared, true);
  if (i.screen) setScreen(i.screen);
}

/** agent.ts: what agentLoop was given, if anything. */
export function takeLoop(): (() => void) | null {
  const f = loop;
  loop = null;
  return f;
}

function self(): number {
  return init?.agent ?? 0;
}

function mail(): Agents {
  if (agents === null) throw new Error("agents: not started");
  return agents;
}

// ---------------------------------------------------------------- console

export function print(value: unknown): void {
  toPage({ type: "print", agent: self(), text: String(value) });
}

export const kernelLogged = (): number => 0;
export const kernelLog = (): Uint8Array => new Uint8Array(0);

export function gc(): void {}

export function gcStats() {
  return {
    heap: 0,
    live: 0,
    peakLive: 0,
    inUse: 0,
    collections: 0,
    fullCollections: 0,
    pauseMs: 0,
    sweepMs: 0,
    maxPauseMs: 0,
    maxSweepMs: 0,
    lastPauseMs: 0,
  };
}

// ---------------------------------------------------------------- the screen

let screen: Screen | null = null;
let screenCtl: Int32Array | null = null;
let scale = 100;
let width = 0;
let height = 0;
let back: Uint32Array | undefined;
let front: Uint32Array | null = null;
const dirty = new Int32Array(4);
const flushed = new Int32Array(4);

function setScreen(s: Screen): void {
  screen = s;
  screenCtl = new Int32Array(s.control);
  scale = s.scale;
  layout();
}

/** The logical screen for the scale, its back buffer empty. */
function layout(): void {
  if (screen === null || screenCtl === null) return;
  width = Math.floor((screen.width * 100) / scale);
  height = Math.floor((screen.height * 100) / scale);
  back = new Uint32Array(screen.back, 0, width * height);
  back.fill(0);
  front = new Uint32Array(screen.front, 0, width * height);
  dirty.fill(0);
  lockScreen(screenCtl);
  screenCtl[LOGICAL] = width;
  screenCtl[LOGICAL + 1] = height;
  screenCtl[PRESENTED] = 0;
  screenCtl[PRESENTED + 1] = 0;
  screenCtl[PRESENTED + 2] = 0;
  screenCtl[PRESENTED + 3] = 0;
  unlockScreen(screenCtl);
}

export const fbWidth = (): number => width;
export const fbHeight = (): number => height;
/** (What's said this way is of what the kernel loads from files, which the web's doesn't.) */
export const fbMessage = (heading: string, text: string): void =>
  print(`${heading}: ${text}`);
export const fbScreenWidth = (): number => screen?.width ?? 0;
export const fbScreenHeight = (): number => screen?.height ?? 0;

export function fbScale(percent?: number): number {
  if (percent !== undefined) {
    const p = Math.max(100, Math.min(400, Math.trunc(Number(percent)) || 100));
    if (p !== scale) {
      scale = p;
      layout();
    }
  }
  return scale;
}

export const fbBackBuffer = (): Uint32Array | undefined => back;
export const fbDirty = (): Int32Array => dirty;
export const fbFlushed = (): Int32Array => flushed;

export function fbPresent(): void {
  if (back === undefined || front === null || screenCtl === null) return;
  const x0 = Math.max(0, dirty[0]);
  const y0 = Math.max(0, dirty[1]);
  const x1 = Math.min(width, dirty[2]);
  const y1 = Math.min(height, dirty[3]);
  dirty.fill(0);
  if (x0 >= x1 || y0 >= y1) return;
  for (let y = y0; y < y1; y++) {
    const row = y * width;
    front.set(back.subarray(row + x0, row + x1), row + x0);
  }
  const c = screenCtl;
  lockScreen(c);
  if (c[PRESENTED] >= c[PRESENTED + 2]) {
    c[PRESENTED] = x0;
    c[PRESENTED + 1] = y0;
    c[PRESENTED + 2] = x1;
    c[PRESENTED + 3] = y1;
  } else {
    c[PRESENTED] = Math.min(c[PRESENTED], x0);
    c[PRESENTED + 1] = Math.min(c[PRESENTED + 1], y0);
    c[PRESENTED + 2] = Math.max(c[PRESENTED + 2], x1);
    c[PRESENTED + 3] = Math.max(c[PRESENTED + 3], y1);
  }
  unlockScreen(c);
}

// The page draws the pointer: the browser's own arrow, or an image.
export function fbCursor(x?: number, y?: number): void {
  if (x === undefined || y === undefined)
    toPage({ type: "cursor", x: 0, y: 0, shown: false });
  else toPage({ type: "cursor", x: Number(x), y: Number(y), shown: true });
}

export function fbCursorImage(
  pixels?: Uint32Array,
  w?: number,
  h?: number,
  hx?: number,
  hy?: number,
): void {
  if (pixels === undefined) {
    toPage({ type: "cursorImage", pixels: null, w: 0, h: 0, hx: 0, hy: 0 });
    return;
  }
  const cw = Math.min(32, w ?? 0);
  const ch = Math.min(32, h ?? 0);
  toPage({
    type: "cursorImage",
    pixels: pixels.slice(0, cw * ch),
    w: cw,
    h: ch,
    hx: hx ?? 0,
    hy: hy ?? 0,
  });
}

export function fbHardwareCursor(_on: boolean): void {}
export const fbPanicKick = (): boolean => false;
export const fbPanicScreen = (): boolean => false;
export const fbAttach = (): boolean => false;
export const fbSetMode = (): boolean => false;
export const fbPalette = (): Uint32Array | undefined => undefined;
export const fbEdid = (): Uint8Array | undefined => undefined;
export const fbAddress = (): number => 0;

// ---------------------------------------------------------------- files

// What the kernel image embeds (fonts, icons, pictures, sounds, Doom's
// WAD), fetched from next to the page (vite.config.ts) when first asked
// for: synchronously, which workers may.
const files = new Map<string, Uint8Array | undefined>();

function file(path: string): Uint8Array | undefined {
  if (files.has(path)) return files.get(path);
  const xhr = new XMLHttpRequest();
  const name = new URL(`@jsos/${path}`, init?.base).href;
  toPage({ type: "fetching", name });
  xhr.open("GET", name, false);
  xhr.responseType = "arraybuffer";
  let bytes: Uint8Array | undefined;
  try {
    xhr.send();
    if (xhr.status === 200) bytes = new Uint8Array(xhr.response as ArrayBuffer);
  } catch {
    bytes = undefined;
  }
  toPage({ type: "fetched", name, bytes: bytes?.length ?? 0 });
  files.set(path, bytes);
  return bytes;
}

export const fontFile = (id: number): Uint8Array | undefined =>
  file(`font/${id}`);
export const fbIconFile = (id: number): Uint8Array | undefined =>
  file(`icon/${id}`);
export const imageFile = (id: number): Uint8Array | undefined =>
  file(`image/${id}`);
export const soundFile = (id: number): Uint8Array | undefined =>
  file(`sound/${id}`);
export const doomWad = (): Uint8Array => file("wad/0") ?? new Uint8Array(0);

// ---------------------------------------------------------------- the machine

/** Milliseconds since the page started. */
export function timeNow(): number {
  return perf.timeOrigin + perfNow() - (init?.origin ?? perf.timeOrigin);
}

export const wallClock = (): number => Date.now();

export function bootOption(name: string): string | undefined {
  const options = init?.options;
  return options && Object.hasOwn(options, name) ? options[name] : undefined;
}

export function machineInfo() {
  const nav = globalThis.navigator as
    (Navigator & { deviceMemory?: number }) | undefined;
  return {
    cpu: nav?.userAgent ?? "a browser",
    memory: (nav?.deviceMemory ?? 4) * 2 ** 30,
    largest: (nav?.deviceMemory ?? 4) * 2 ** 30,
    tscHz: 0,
    firmware: null,
    bootPartition: null,
  };
}

// No hardware.
export const mapPhys = (): void => unsupported("mapPhys");
export const physRead = (): number => unsupported("physRead");
export const physWrite = (): void => unsupported("physWrite");
export const physWrite64 = (): void => unsupported("physWrite64");
export const deviceMemory = (): Uint8Array | undefined => undefined;
export const physCompareExchange = (): number =>
  unsupported("physCompareExchange");
export const dmaAlloc = (): never => unsupported("dmaAlloc");
/** Memory of this agent's own (files' pages, without a userland): it has no address another can find it at. */
let rawNext = 0x100000000;
const blocks: Memory[] = [];
/** What's at an address of it. */
function blockAt(at: number): { bytes: Uint8Array; offset: number } {
  for (const b of blocks)
    if (at >= b.phys && at < b.phys + b.bytes.length)
      return { bytes: b.bytes, offset: at - b.phys };
  throw new Error(`no memory at ${at.toString(16)}`);
}
export function rawMemory(bytes: number): Memory | undefined {
  const size = Math.ceil(Math.max(0, bytes) / 4096) * 4096;
  let memory: Uint8Array;
  try {
    memory = new Uint8Array(size);
  } catch {
    return undefined;
  }
  const at = rawNext;
  rawNext += size;
  const block = {
    bytes: memory,
    lo: at % 2 ** 32,
    hi: Math.floor(at / 2 ** 32),
    phys: at,
  };
  blocks.push(block);
  return block;
}
/** The filesystem's memory, which programs' is part of. */
let programs: Memory | null = null;
export function rawMemoryAt(
  lo: number,
  hi: number,
  bytes: number,
  shared?: SharedArrayBuffer,
): Memory {
  if (shared === undefined) return unsupported("rawMemoryAt");
  programs = {
    bytes: new Uint8Array(shared, 0, bytes),
    lo,
    hi,
    phys: hi * 2 ** 32 + lo,
  };
  return programs;
}

// Programs run on a CPU that's a program itself (userland.ts gives it to the
// one agent that has them).
let machine: Machine | null = null;
let makeMachine: typeof createMachine | null = null;
export function giveMachine(make: typeof createMachine): void {
  makeMachine = make;
}
const cpu = (): Machine => machine ?? unsupported("user mode");
const address = (lo: number, hi: number): number => hi * 2 ** 32 + lo;
export function userBegin(): number {
  if (programs === null || makeMachine === null) return 0;
  machine = makeMachine(programs, blockAt, timeNow, agentMail);
  return CONTEXT_BYTES;
}
export const userRoot = (): void => {};
export const userForget = (lo: number, hi: number): void =>
  cpu().forget(address(lo, hi));
export const userFlush = (at: number): void => cpu().flush(at);
export const userFlushAll = (): void => cpu().flushAll();
export const userCode = (lo: number, hi: number): void =>
  cpu().code(address(lo, hi));
export const userRun = (
  lo: number,
  hi: number,
  rootLo: number,
  rootHi: number,
  until: number,
): number => cpu().run(address(lo, hi), address(rootLo, rootHi), until);
export const acpiRsdp = (): number => 0;
export const fdtAddress = (): number => 0;
export const irqController = (): void => unsupported("irqController");
export const irqLevel = (): void => unsupported("irqLevel");
export const libraryArea = (): undefined => unsupported("libraryArea");
export const libraryImport = (): null => null;
export const libraryString = (): null => null;
export const libraryMap = (): void => unsupported("libraryMap");
export const libraryRegister = (): boolean => false;
export const sdkSymbol = (): undefined => undefined;
export const sdkRegister = (): boolean => false;
export const sdkRun = (): void => unsupported("sdkRun");
export const gicInfo = (): undefined => undefined;
export const gicLine = (): void => unsupported("gicLine");
export const gicEnable = (): void => unsupported("gicEnable");
export const gicPend = (): void => unsupported("gicPend");
export const eiointcInfo = (): undefined => undefined;
export const eiointcLine = (): void => unsupported("eiointcLine");
export const eiointcEnable = (): void => unsupported("eiointcEnable");
export const irqEnable = (): void => unsupported("irqEnable");
export const irqTake = (): number => unsupported("irqTake");
export const irqOwner = (): void => unsupported("irqOwner");
export const irqDone = (): void => unsupported("irqDone");

/** No interrupts: it waits for a message (the page's input is one) as agentWait does. */
export function irqWait(until: number): void {
  agentWait(until);
}

export const runMicrotasks = (): void => drainJobs();
export const takeUnhandledRejections = (): unknown[] => takeRejections();
/** import() is the engine's here, which has no hook: what the build doesn't resolve isn't found. */
export const setImportHook = (
  _f?: (specifier: string, module?: string) => unknown,
): void => {};

// ---------------------------------------------------------------- agents

export function agentSpawn(
  id: string,
  _priority: 0 | 1 | 2,
  _app: boolean,
): number {
  const n = mail().allocate(self());
  if (n < 0) return -2;
  toPage({ type: "spawn", agent: n, parent: self(), entry: String(id) });
  return n;
}

export const agentAlive = (n: number): boolean => mail().state(n) === ALIVE;

export function agentKill(n: number): boolean {
  if (mail().state(n) !== ALIVE) return false;
  mail().kill(n);
  toPage({ type: "kill", agent: n });
  if (n === self())
    for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  return true;
}

export const agentId = (): number => self();
export const agentParent = (): number => init?.parent ?? -1;

export function agentLoop(fn: () => void): void {
  loop = fn;
}

// SharedArrayBuffers that messages pass: numbered by sharedHandle as a
// message is serialized, given to the page as it's posted (which gives them
// to the agent it's for), and taken by sharedAdopt as it's deserialized.
let passing: [number, SharedArrayBuffer][] = [];
const arrived = new Map<number, SharedArrayBuffer>();
const here = (handle: number): boolean => arrived.has(handle);
let onArrival: (() => void) | null = null;

/** Bytes a thread's context takes (machine.ts, which only the agent that runs programs has). */
const CONTEXT_BYTES = 1344;

/** agent.ts: something came of the browser's: the event loop has its turn. */
export function nudge(): void {
  onArrival?.();
}

/**
 * A promise of ours for one of the browser's, which only move while the
 * agent's event loop has returned. (What import() gives is one, too: the
 * build has the kernel's go through this, vite.config.ts.)
 */
export const given = <T>(p: PromiseLike<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    p.then(resolve, reject).then(nudge);
  });

/** agent.ts: the page gave this agent buffers. */
export function give(handles: [number, SharedArrayBuffer][]): void {
  for (const [h, sab] of handles) arrived.set(h, sab);
  onArrival?.();
}

/** agent.ts: `f` is called when buffers arrive (instead of what was). */
export function whenGiven(f: (() => void) | null): void {
  onArrival = f;
}

export function sharedHandle(sab: SharedArrayBuffer): number {
  const h = mail().handle();
  passing.push([h, sab]);
  return h;
}

export function sharedAdopt(handle: number): SharedArrayBuffer {
  const sab = arrived.get(handle);
  if (sab === undefined)
    throw new Error(`sharedAdopt: buffer ${handle} hasn't arrived`);
  arrived.delete(handle);
  return sab;
}

export function agentPost(n: number, kind: number, bytes: Uint8Array): boolean {
  const handles = passing;
  passing = [];
  if (handles.length) toPage({ type: "give", to: n, handles });
  return mail().post(
    n,
    self(),
    kind,
    bytes,
    handles.map(([h]) => h),
  );
}
export const agentReceive = () => mail().receive(self(), here);
export const agentMail = (): boolean => mail().hasMail(self(), here);

export function agentWait(until: number): void {
  mail().wait(self(), until, timeNow, here);
}

function others(): number[] {
  const out: number[] = [];
  for (let n = 0; n < 64; n++)
    if (n !== self() && mail().state(n) === ALIVE) out.push(n);
  return out;
}

export const agentsQuiet = (): boolean => others().every((n) => mail().idle(n));
export const agentsBusy = (): number[] =>
  others().filter((n) => !mail().idle(n));

// The scripted session's virtual clock isn't there: time is real.
export const clockVirtual = (): boolean => false;
export const clockNow = (): number => 0;
export const clockSet = (_ms: number): void => {};
export const agentsNextTimer = (): number => Infinity;

/**
 * When the event loop, which has returned to give the browser its turn
 * (src/globals.ts Host), is to run again if no message comes first
 * (timeNow() ms; Infinity: only for a message).
 */
let deadline = Infinity;
export function agentNextTimer(ms: number): void {
  deadline = ms;
}
/** agent.ts: what the event loop said, once. */
export function takeDeadline(): number {
  const d = deadline;
  deadline = Infinity;
  return d;
}

export const profileStart = (_hz: number): void => {};
export const profileDump = (): void => {};

// ---------------------------------------------------------------- asm

function noAsm(): never {
  throw new Error("asm: there are no instructions on the web");
}
export const asm = Object.assign(noAsm, {
  volatile: noAsm,
  goto: noAsm,
  global: noAsm,
});
