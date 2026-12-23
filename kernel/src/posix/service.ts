// The desktop's side of the POSIX agent (agent.ts): terminals for the
// windows that show them, the network (netservice.ts), sound
// (soundservice.ts) and serial ports (serialservice.ts).
import { cardNodes } from "@/devnodes";
import { print } from "jsos:intrinsics";
import { attach, detach, filesAgent } from "@/fs/client";
import { startFilesystem } from "@/fs/service";
import { gpusLetGo } from "@/gpu/ended";
import { onGpu } from "@/gpu/gpu";
import { Worker } from "@/globals";
import { NetService } from "./netservice";
import type {
  FromPosix,
  ToNet,
  ToPosix,
  ToSerial,
  ToSound,
  User,
} from "./protocol";
import { SerialService } from "./serialservice";
import { SoundService } from "./soundservice";
import type { FromWayland, ToWayland } from "@/wayland/messages";

export type Session = {
  input(data: Uint8Array): void;
  resize(rows: number, cols: number): void;
  /** The output handed over was dealt with. */
  ack(bytes: number): void;
  close(): void;
};
export type Events = {
  onOutput(data: Uint8Array): void;
  onExit(message: string): void;
};

let worker: Worker | null = null;
/** What it's told once it knows where the filesystem is (null: it does). */
let waiting: ToPosix[] | null = null;
let nextId = 1;
const sessions = new Map<number, Events>();

let wayland: ((m: FromWayland) => void) | null = null;
/** What it was last told of the desktop, of who's logged on and of the system's name, for when it starts. */
let desktop: ToWayland | null = null;
let keymap: ToWayland | null = null;
let loggedOn: Extract<ToPosix, { type: "log-on" }> | null = null;
let hostname = "tsos";
let onHostname: ((name: string) => void) | null = null;

let onShutdown: ((restart: boolean) => void) | null = null;
/** Programs may end the system: `f` does. */
export function whenShutdown(f: (restart: boolean) => void): void {
  onShutdown = f;
}
/** How long GPUs' drivers have to say so (ms): with what programs have to end (kernel.ts), less than shutdown.ts waits. */
const GPU_MS = 2500;
/** What the agent, which has ended, had of files and memory is given back; but not before GPUs are done with that memory, which they may be writing still: it'd be files' next. */
async function giveBack(agent: number): Promise<void> {
  const why = await gpusLetGo(agent, GPU_MS);
  if (why === null) detach(agent);
  else
    print(
      `posix: what memory programs had stays taken: a GPU may write there still (${why})`,
    );
}
let stopped: (() => void) | null = null;
/** Every program ends, and what they had of files is given back. */
export async function stopPrograms(): Promise<void> {
  const w = worker;
  if (w === null) return;
  await new Promise<void>((resolve) => {
    stopped = resolve;
    post({ type: "stop" });
  });
  worker = null;
  w.terminate();
  await giveBack(w.agent);
}

function post(m: ToPosix): void {
  if (waiting !== null) waiting.push(m);
  else worker?.postMessage(m);
}

/** Clients' windows are `f`'s to show. */
export function onWayland(f: ((m: FromWayland) => void) | null): void {
  wayland = f;
}
/** Says something to the Wayland server, if it's there. */
export function toWayland(m: ToWayland): void {
  if (m.type === "wl-desktop") desktop = m;
  if (m.type === "wl-keymap") keymap = m;
  if (worker !== null) post(m);
}
/** Programs are somebody's session's from now on (null: nobody's; those of the last one end). */
export function setSession(number: number, user: User | null): void {
  loggedOn = user === null ? null : { type: "log-on", session: number, user };
  if (worker !== null) post(loggedOn ?? { type: "log-off" });
}
/** The system is called that; `f` hears when a program calls it something else. */
export function setHostname(name: string): void {
  hostname = name;
  if (worker !== null) post({ type: "hostname", name });
}
export function whenHostname(f: (name: string) => void): void {
  onHostname = f;
}
const isWayland = (m: FromPosix): m is FromWayland => m.type.startsWith("wl-");
const isSound = (m: FromPosix): m is ToSound => m.type.startsWith("sound-");
const isSerial = (m: FromPosix): m is ToSerial => m.type.startsWith("serial-");

/** Why it couldn't be loaded the last time. */
let told = "";

/** GPUs whose drivers take their time come when programs run already. */
let forGpus = false;
function start(): void {
  if (worker !== null) return;
  if (__JSOS_ARCH__ !== "web" && !forGpus) {
    forGpus = true;
    onGpu(() => {
      if (worker !== null) post({ type: "gpu" });
    });
  }
  // (The web has all there is from the start.)
  const w =
    __JSOS_ARCH__ === "web"
      ? new Worker(new URL("./agent.ts", import.meta.url))
      : new Worker(new URL("./start.ts", import.meta.url));
  worker = w;
  waiting = [];
  let net: NetService | null = null;
  let sound: SoundService | null = null;
  let serial: SerialService | null = null;
  /** It has ended, `why`; or `missing`: it couldn't be loaded. The next to need it starts another. */
  const failed = (why: string, missing: boolean): void => {
    print(`posix: ${why}`);
    w.terminate();
    void giveBack(w.agent);
    if (worker === w) worker = null;
    net?.stop();
    sound?.stop();
    serial?.stop();
    const lost = [...sessions.values()];
    sessions.clear();
    for (const s of lost)
      s.onExit(missing ? why : `the POSIX kernel failed: ${why}`);
    // (The first time the desktop says it by itself: loader.ts.)
    wayland?.({
      type: "wl-reset",
      missing: missing && lost.length === 0 && why === told ? why : undefined,
    });
    if (missing) told = why;
    // (Whoever waits for its programs' end.)
    stopped?.();
  };
  w.onmessage = (e: MessageEvent<FromPosix>) => {
    const m = e.data;
    if (m.type === "missing") failed(m.why, true);
    else if (m.type === "log") print(`posix: ${m.line}`);
    else if (m.type === "shutdown") onShutdown?.(m.restart);
    else if (m.type === "stopped") stopped?.();
    else if (m.type === "hostname") onHostname?.((hostname = m.name));
    else if (m.type === "gpus") cardNodes(m.count);
    else if (m.type === "output") sessions.get(m.id)?.onOutput(m.data);
    else if (m.type === "exit") sessions.get(m.id)?.onExit(m.message);
    else if (isWayland(m)) wayland?.(m);
    else if (isSound(m)) sound?.receive(m);
    else if (isSerial(m)) serial?.receive(m);
    else net?.receive(m as ToNet);
  };
  w.onerror = (e) => {
    e.preventDefault();
    // What a program does to it ends that program (process.ts): this is the end of all of it.
    failed(e.message, false);
  };
  void startFilesystem().then((memory) => {
    if (worker !== w || memory === null) return;
    attach(w.agent, null);
    w.postMessage({
      type: "start",
      files: filesAgent(),
      memory,
      hostname,
    } satisfies ToPosix);
    net = new NetService((m) => w.postMessage(m));
    sound = new SoundService((m) => w.postMessage(m));
    serial = new SerialService((m) => w.postMessage(m));
    if (desktop !== null) w.postMessage(desktop);
    if (keymap !== null) w.postMessage(keymap);
    if (loggedOn !== null) w.postMessage(loggedOn);
    for (const m of waiting ?? []) w.postMessage(m);
    waiting = null;
  });
}

/** Starts a program that has windows of its own (a Wayland client). */
export function launch(
  path: string,
  args: string[],
  user: User,
  cwd?: string,
): void {
  start();
  post({ type: "launch", path, args, user, cwd });
}

/** Starts a program of the system's, as `user`, without a terminal: no session's end ends it. */
export function runForSystem(path: string, args: string[], user: User): void {
  start();
  post({ type: "launch", path, args, user, cwd: "/", system: true });
}

/** Runs somebody's shell on a new terminal, or a program: its path, and argv. */
export function openSession(
  rows: number,
  cols: number,
  user: User,
  events: Events,
  argv?: string[],
  cwd?: string,
): Session {
  start();
  const id = nextId++;
  sessions.set(id, events);
  post({ type: "open", id, rows, cols, user, argv, cwd });
  return {
    input: (data) => post({ type: "input", id, data }),
    resize: (r, c) => post({ type: "resize", id, rows: r, cols: c }),
    ack: (bytes) => post({ type: "ack", id, bytes }),
    close: () => {
      sessions.delete(id);
      post({ type: "close", id });
    },
  };
}
