// The POSIX agent: the kernel of userland's programs (kernel.ts), in an
// agent of its own, so that it neither delays the desktop nor is delayed by
// its collections. Started by service.ts when the first terminal opens (and
// imported by start.ts, but on the web).
import {
  agentMail,
  gc,
  gcStats,
  machineInfo,
  rawMemory,
  rawMemoryAt,
  timeNow,
  userBegin,
  userCode,
  userFlush,
  userFlushAll,
  userForget,
  userRoot,
  userRun,
  wallClock,
} from "jsos:intrinsics";
import { deserialize } from "@/clone";
import { MEMORY } from "@/fs/protocol";
import { CreateRenderer, EnumAdapters } from "@/gfx/device";
import type { CardDriver } from "./drm/driver";
import { VirglCard, isCard } from "./drm/virgl";
import { onPeer } from "@/globals";
import { Posix, SysError } from "./kernel";
import type { Process, Tty } from "./kernel";
import { OutOfMemory } from "./pool";
import { PeerPort } from "./peerport";
import type {
  FromPosix,
  FromSerial,
  FromSound,
  Start,
  ToPosix,
  User,
} from "./protocol";
import { DISPLAY, Server, runtimeDirectory } from "@/wayland/server";
import type { ToWayland } from "@/wayland/messages";

/** Output a terminal may have on its way before it's acknowledged. */
const WINDOW = 65536;
const MIB = 1 << 20;

type Terminal = {
  tty: Tty;
  proc: Process | null;
  unacked: number;
  ended: boolean;
};

const terminals = new Map<number, Terminal>();
const send = (m: FromPosix): void => postMessage(m);

// (With the first message, which says where the filesystem is.)
let posix!: Posix;
let wayland!: Server;
let port!: PeerPort;
/** The desktop's session, and whose it is. */
let session = 0;
let user: User | null = null;

function begin(m: Start): void {
  const memory = rawMemoryAt(m.memory.lo, m.memory.hi, m.memory.bytes, shared);
  port = new PeerPort(m.files, memory, soon);
  const contextBytes = userBegin();
  if (contextBytes === 0) throw new Error("this CPU can't run programs");
  posix = new Posix({
    now: timeNow,
    wallClock,
    files: port,
    memory: (n) => {
      const m = rawMemory(n);
      if (m === undefined) throw new OutOfMemory("out of memory (POSIX)");
      m.bytes.fill(0);
      return m;
    },
    contextBytes,
    ...(__JSOS_ARCH__ !== "web" && { physical: machineInfo().memory }),
    random: (b) => {
      for (let i = 0; i < b.length; i += 65536)
        crypto.getRandomValues(
          b.subarray(
            i,
            Math.min(b.length, i + 65536),
          ) as Uint8Array<ArrayBuffer>,
        );
    },
    log: (line) => send({ type: "log", line }),
    network: send,
    sound: send,
    serial: send,
    // What's beyond that (and running out is the whole system's end) is for everybody else.
    heap: {
      used: () => gcStats().inUse,
      limit: Math.max(64 * MIB, machineInfo().memory * 0.15),
      collect: gc,
    },
    run: (cpu, until) => {
      const { pool, root } = cpu.space;
      return userRun(cpu.lo, cpu.hi, pool.lo(root), pool.hi(root), until);
    },
    machine: {
      root: userRoot,
      forget: userForget,
      flush: userFlush,
      flushAll: userFlushAll,
    },
    code: userCode,
    waited: agentMail,
  });
  wayland = new Server(posix, send);
  posix.kernel.onShutdown = (restart) => send({ type: "shutdown", restart });
  posix.kernel.onHostname = (name) => send({ type: "hostname", name });
  posix.kernel.hostname = m.hostname;
  // (A browser takes its time to say what GPUs there are, and nothing's told
  // of one there unasked: nobody waits for it.)
  void lookForGpus().then(release);
  if (__JSOS_ARCH__ === "web") release();
  else setTimeout(release, GPUS_MS);
}

/** What came since the first program was to start, until it's known what programs are told of GPUs. */
let held: ToPosix[] | null = [];
/** How long that may take. */
const GPUS_MS = 3000;
function release(): void {
  const all = held ?? [];
  held = null;
  for (const m of all) hear(m);
}

const drmLog = (line: string): void =>
  send({ type: "log", line: `drm: ${line}` });
/** GPUs that were found: those that come later (a driver may take its time) are looked for again. */
const found = new Set<string>();
async function findGpus(): Promise<void> {
  const cards: CardDriver[] = [];
  // Those that are drawn with by their own commands, and those by virgl's.
  if (__JSOS_ARCH__ !== "web") await findNative(cards);
  for (const desc of await EnumAdapters())
    if (isCard(desc) && !found.has(desc.Id)) {
      found.add(desc.Id);
      cards.push(new VirglCard(desc, await CreateRenderer(desc, drmLog, soon)));
    }
  if (cards.length === 0) return;
  const { drm } = posix.kernel;
  const drew = drm.drawing >= 0;
  send({ type: "gpus", count: posix.gpus(cards) });
  if (!drew && drm.drawing >= 0) wayland.gpu();
}
async function findNative(cards: CardDriver[]): Promise<void> {
  const { gpus } = await import("@/gpu/client");
  for (const g of await gpus()) {
    const id = `${g.agent}:${g.gpu}`;
    if (g.kind !== "xe" || found.has(id)) continue;
    found.add(id);
    try {
      const { openNative } = await import("@/gpu/native/client");
      const { XeCard } = await import("./drm/xe");
      const { pool } = posix.kernel;
      cards.push(new XeCard(await openNative(g), pool, drmLog, soon));
    } catch (e) {
      drmLog(`${g.path}: ${e}`);
    }
  }
}
/** (One search after the other.) */
let searching: Promise<void> = Promise.resolve();
function lookForGpus(): Promise<void> {
  return (searching = searching
    .then(findGpus)
    .catch((e: unknown) => drmLog(String(e))));
}

/** Somebody logged on: windows are theirs from now on. */
function logOn(number: number, who: User): void {
  if (session !== 0) logOff();
  session = number;
  user = who;
  wayland.listen(who.uid, who.gid);
}
function logOff(): void {
  wayland.close();
  posix.endDesktop(session);
  session = 0;
  user = null;
}

const environment = (a: User): string[] => {
  const display =
    user === null || a.uid === user.uid
      ? DISPLAY
      : `${runtimeDirectory(user.uid)}/${DISPLAY}`;
  return [
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin",
    `HOME=${a.home}`,
    `USER=${a.name}`,
    `LOGNAME=${a.name}`,
    `SHELL=${a.shell}`,
    "LANG=C.UTF-8",
    `XDG_RUNTIME_DIR=${runtimeDirectory(a.uid)}`,
    `WAYLAND_DISPLAY=${display}`,
    "XDG_SESSION_TYPE=wayland",
    "XDG_CURRENT_DESKTOP=TypeScriptOS",
    // (Where too little of OpenGL is drawn by the GPU: 0 is that all the same.)
    ...(posix.kernel.drm.complete ? [] : ["LIBGL_ALWAYS_SOFTWARE=1"]),
  ];
};

function open(m: Extract<ToPosix, { type: "open" }>): void {
  const a = m.user;
  try {
    posix.directory(runtimeDirectory(a.uid), a.uid, a.gid);
    const tty = posix.openTerminal(m.rows, m.cols, a.uid);
    const t: Terminal = { tty, proc: null, unacked: 0, ended: false };
    terminals.set(m.id, t);
    const argv = m.argv ?? [a.shell, `-${a.shell.split("/").pop()}`];
    t.ended = true;
    const failed = (e: SysError): void => {
      t.ended = true;
      send({ type: "exit", id: m.id, message: `cannot run ${argv[0]}: ${e}` });
    };
    // (A login shell, or a program that isn't one.)
    t.proc = posix.start(
      argv[0],
      argv.slice(1),
      ["TERM=xterm-256color", ...environment(a)],
      tty,
      m.cwd ?? a.home,
      a,
      session,
      failed,
    );
    t.ended = false;
  } catch (e) {
    if (!(e instanceof SysError)) throw e;
    send({
      type: "exit",
      id: m.id,
      message: `cannot run ${m.argv?.[0] ?? a.shell}: ${e}`,
    });
  }
}

/** Sends what terminals have to show, and tells of programs that ended. */
function flush(): void {
  for (const [id, t] of terminals) {
    while (t.tty.output.length > 0 && t.unacked < WINDOW) {
      const data = t.tty.takeOutput(Math.min(16384, WINDOW - t.unacked));
      t.unacked += data.length;
      send({ type: "output", id, data });
    }
    if (
      !t.ended &&
      t.proc !== null &&
      t.proc.status !== null &&
      t.tty.output.length === 0
    ) {
      t.ended = true;
      const s = t.proc.status;
      send({
        type: "exit",
        id,
        message:
          s & 0x7f
            ? `killed by signal ${s & 0x7f}`
            : s >> 8
              ? `exited with status ${s >> 8}`
              : "",
      });
    }
  }
}

let timer = 0;
let idleSince = timeNow();
/** Runs programs for a while, then comes back when there's more to do. */
function pump(): void {
  timer = 0;
  posix.kernel.idleTime += timeNow() - idleSince;
  let busy = true;
  try {
    busy = posix.kernel.step(8);
  } catch (e) {
    // (What can be blamed on a process is the kernel's to deal with.)
    send({
      type: "log",
      line: `the kernel failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
    });
  }
  flush();
  port.flush();
  idleSince = timeNow();
  const at = busy ? idleSince : posix.kernel.nextTimer;
  if (at !== Infinity)
    timer = setTimeout(pump, Math.max(0, at - idleSince)) as unknown as number;
}
function soon(): void {
  if (timer !== 0) clearTimeout(timer);
  timer = setTimeout(pump, 0) as unknown as number;
}

const isWayland = (m: ToPosix): m is ToWayland => m.type.startsWith("wl-");
const isSound = (m: ToPosix): m is FromSound => m.type.startsWith("sound-");
const isSerial = (m: ToPosix): m is FromSerial => m.type.startsWith("serial-");

/** On the web: the files' memory, which the filesystem's agent gives; and what came before it did, "start" first. */
let shared: SharedArrayBuffer | undefined;
let early: ToPosix[] | null = __JSOS_ARCH__ === "web" ? [] : null;
if (__JSOS_ARCH__ === "web")
  onPeer((from, kind, data) => {
    if (kind !== MEMORY || early === null) return;
    given.set(from, deserialize(data) as SharedArrayBuffer);
    startOnWeb();
  });
const given = new Map<number, SharedArrayBuffer>();
function startOnWeb(): void {
  const m = early?.[0];
  // (Anybody can say something here: it's the filesystem's that counts.)
  if (m?.type === "start") shared = given.get(m.files);
  if (shared === undefined) return;
  const all = early!;
  early = null;
  for (const m of all) hear(m);
}

onmessage = (e: MessageEvent<ToPosix>) => {
  if (early === null) return hear(e.data);
  early.push(e.data);
  startOnWeb();
};
function hear(m: ToPosix): void {
  if (m.type === "start") return begin(m);
  const starts = m.type === "open" || m.type === "launch";
  if (held !== null && (held.length > 0 || starts)) return void held.push(m);
  try {
    receive(m);
  } catch (x) {
    send({
      type: "log",
      line: `${m.type} failed: ${x instanceof Error ? (x.stack ?? x.message) : String(x)}`,
    });
  }
  soon();
}
function receive(m: Exclude<ToPosix, Start>): void {
  switch (m.type) {
    case "log-on":
      return logOn(m.session, m.user);
    case "log-off":
      return logOff();
    case "stop":
      return posix.end(() => {
        port.flush();
        send({ type: "stopped" });
      });
    case "hostname":
      posix.kernel.hostname = m.name;
      return;
    case "gpu":
      return void lookForGpus();
    case "open":
      return open(m);
    case "launch":
      try {
        posix.directory(runtimeDirectory(m.user.uid), m.user.uid, m.user.gid);
        const p = posix.start(
          m.path,
          m.args,
          environment(m.user),
          null,
          m.cwd ?? m.user.home,
          m.user,
          m.system === true ? 0 : session,
          (x) => send({ type: "log", line: `cannot run ${m.path}: ${x}` }),
        );
        // (The system's own housekeeping: what the user does comes before it.)
        if (m.system === true) p.nice = 19;
      } catch (x) {
        if (!(x instanceof SysError)) throw x;
        send({ type: "log", line: `cannot run ${m.path}: ${x}` });
      }
      return;
    case "input":
    case "resize":
    case "ack":
    case "close":
      return terminal(m);
  }
  if (isWayland(m)) wayland.receive(m);
  else if (isSound(m)) posix.sound(m);
  else if (isSerial(m)) posix.serial(m);
  else posix.network(m);
}
function terminal(
  m: Extract<ToPosix, { type: "input" | "resize" | "ack" | "close" }>,
): void {
  const t = terminals.get(m.id);
  if (t === undefined) return;
  if (m.type === "input") t.tty.input(m.data);
  else if (m.type === "resize") t.tty.resize(m.rows, m.cols);
  else if (m.type === "ack") t.unacked -= m.bytes;
  else {
    terminals.delete(m.id);
    posix.closeTerminal(t.tty);
  }
}
