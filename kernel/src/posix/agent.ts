// The POSIX agent: the kernel of userland's programs (kernel.ts), in an
// agent of its own, so that it neither delays the desktop nor is delayed by
// its collections. Started by service.ts when the first terminal opens.
import { execCall, execMemory, execSync, gc, gcStats, initramfs, machineInfo, rawMemory, timeNow, wallClock } from "jsos:intrinsics";
import { Posix, SysError } from "./kernel";
import type { Account, Process, Tty } from "./kernel";
import { Jit } from "../riscv/jit";
import { A64 } from "../riscv/jit-a64";
import { X64 } from "../riscv/jit-x64";
import { OutOfMemory, PAGE } from "../riscv/pool";
import type { FromPosix, ToPosix } from "./protocol";
import { DISPLAY, Server, runtimeDirectory } from "../wayland/server";
import type { ToWayland } from "../wayland/messages";

/** Output a terminal may have on its way before it's acknowledged. */
const WINDOW = 65536;
const MIB = 1 << 20;

type Terminal = { tty: Tty; proc: Process | null; unacked: number; ended: boolean };

const terminals = new Map<number, Terminal>();
const send = (m: FromPosix): void => postMessage(m);

// Where the architecture has no executable memory yet, programs are interpreted.
const code = execMemory(64 * MIB);

const posix = new Posix(
  {
    now: timeNow,
    wallClock,
    memory: (n) => {
      const m = rawMemory(n);
      if (m === undefined) throw new OutOfMemory("out of memory (POSIX)");
      return m;
    },
    random: (b) => {
      for (let i = 0; i < b.length; i += 65536) crypto.getRandomValues(b.subarray(i, Math.min(b.length, i + 65536)) as Uint8Array<ArrayBuffer>);
    },
    log: (line) => send({ type: "log", line }),
    network: send,
    // Less than half of the machine's memory, and not more than a frame number can say.
    guestMemory: Math.floor(Math.min(1536 * MIB, machineInfo().memory * 0.45) / PAGE) * PAGE,
    // What's beyond that (and running out is the whole system's end) is for everybody else.
    heap: { used: () => gcStats().inUse, limit: Math.max(64 * MIB, machineInfo().memory * 0.15), collect: gc },
    run: code === undefined ? undefined : (cpu, count) => jit!.run(cpu, count),
  },
  initramfs() ?? null,
);
const jit =
  code === undefined
    ? null
    : __JSOS_ARCH__ === "aarch64"
      ? new Jit(code, posix.kernel.pool.memory, new A64(), execCall, (offset, bytes) => {
          const lo = code.lo + offset;
          execSync(lo >>> 0, code.hi + (lo >= 4294967296 ? 1 : 0), bytes);
        })
      : new Jit(code, posix.kernel.pool.memory, new X64(), execCall);
// The desktop is somebody's, and so is what's started from it; but for a terminal for root, which only
// who's in front of the machine can open.
const user = posix.desktopUser();
const wayland = new Server(posix, send, user, posix.account(user).gid);
posix.directory(runtimeDirectory(0), 0, 0);
posix.kernel.onShutdown = (restart) => send({ type: "shutdown", restart });

const environment = (a: Account): string[] => [
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin",
  `HOME=${a.home}`,
  `USER=${a.name}`,
  `LOGNAME=${a.name}`,
  `SHELL=${a.shell}`,
  "LANG=C.UTF-8",
  `XDG_RUNTIME_DIR=${runtimeDirectory(a.uid)}`,
  `WAYLAND_DISPLAY=${a.uid === user ? DISPLAY : `${runtimeDirectory(user)}/${DISPLAY}`}`,
  "XDG_SESSION_TYPE=wayland",
  "XDG_CURRENT_DESKTOP=TypeScriptOS",
];

function open(m: Extract<ToPosix, { type: "open" }>): void {
  const a = posix.account(m.admin ? 0 : user);
  const tty = posix.openTerminal(m.rows, m.cols, a.uid);
  const t: Terminal = { tty, proc: null, unacked: 0, ended: false };
  terminals.set(m.id, t);
  try {
    // (A login shell.)
    t.proc = posix.start(a.shell, [`-${a.shell.split("/").pop()}`], ["TERM=xterm-256color", ...environment(a)], tty, a.home, a);
  } catch (e) {
    if (!(e instanceof SysError)) throw e;
    t.ended = true;
    send({ type: "exit", id: m.id, message: `cannot run ${a.shell}: ${e}` });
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
    if (!t.ended && t.proc !== null && t.proc.status !== null && t.tty.output.length === 0) {
      t.ended = true;
      const s = t.proc.status;
      send({ type: "exit", id, message: s & 0x7f ? `killed by signal ${s & 0x7f}` : s >> 8 ? `exited with status ${s >> 8}` : "" });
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
    send({ type: "log", line: `the kernel failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}` });
  }
  flush();
  idleSince = timeNow();
  const at = busy ? idleSince : posix.kernel.nextTimer;
  if (at !== Infinity) timer = setTimeout(pump, Math.max(0, at - idleSince)) as unknown as number;
}
function soon(): void {
  if (timer !== 0) clearTimeout(timer);
  timer = setTimeout(pump, 0) as unknown as number;
}

const isWayland = (m: ToPosix): m is ToWayland => m.type.startsWith("wl-");

onmessage = (e: MessageEvent<ToPosix>) => {
  try {
    receive(e.data);
  } catch (x) {
    send({ type: "log", line: `${e.data.type} failed: ${x instanceof Error ? (x.stack ?? x.message) : String(x)}` });
    soon();
  }
};
function receive(m: ToPosix): void {
  if (m.type === "open") {
    open(m);
    soon();
    return;
  }
  if (m.type === "launch") {
    try {
      const a = posix.account(user);
      posix.start(m.path, m.args, environment(a), null, a.home, a);
    } catch (x) {
      if (!(x instanceof SysError)) throw x;
      send({ type: "log", line: `cannot run ${m.path}: ${x}` });
    }
    soon();
    return;
  }
  if (isWayland(m)) {
    wayland.receive(m);
    soon();
    return;
  }
  if (m.type !== "input" && m.type !== "resize" && m.type !== "ack" && m.type !== "close") {
    posix.network(m);
    soon();
    return;
  }
  const t = terminals.get(m.id);
  if (t === undefined) return;
  if (m.type === "input") t.tty.input(m.data);
  else if (m.type === "resize") t.tty.resize(m.rows, m.cols);
  else if (m.type === "ack") t.unacked -= m.bytes;
  else {
    terminals.delete(m.id);
    posix.closeTerminal(t.tty);
  }
  soon();
}
