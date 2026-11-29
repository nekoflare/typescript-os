// A terminal with a small shell: a made-up filesystem, history, tab
// completion, and commands that look at the machine and drive the desktop.
// In the classic look it is a Command Prompt: Fixedsys, gray on black, a
// C:\> prompt, a blinking underscore, cmd's messages and DOS's commands.
// A command may keep running (ping): it returns a promise, the prompt
// waits for it, and Ctrl+C tells it to stop (c.job.cancelled).
import { acpi, describeAcpi } from "../../hw/acpi";
import { amlSummary, describeAml, describeValue, evaluate, namespaceLines, opsLine } from "../../hw/aml";
import { eachDevice } from "../../hw/device";
import { eventStats } from "../../hw/events";
import { describeResource } from "../../hw/resource";
import { describeBars, describePci, pciDevices } from "../../hw/pci";
import { lsusb } from "../../usb/core";
import { formatIp, parseIp } from "../../net/addr";
import { formatMac } from "../../net/nic";
import { allIfaces, describeIface, ping } from "../../net/stack";
import type { PingResult } from "../../net/stack";
import { sleep } from "../../hw/wait";
import { gc, gcStats, machineInfo, physRead, wallClock } from "jsos:intrinsics";
import { version as reactVersion } from "react";
import { useEffect, useReducer, useRef, useState } from "react";
import { font, lineHeight, textWidth } from "../../fb";
import { Text, View } from "../../react-fb";
import type { KeyEvent } from "../../react-fb";
import { clearInterval, performance, setInterval } from "../../globals";
import { idleTime } from "../../input";
import type { AppProps } from "../apps";
import { APPS } from "../apps";
import { formatDate, formatDuration } from "../clock";
import { useSystem } from "../../store";
import { log } from "../log";
import { useColors, useTerminalColors, useTheme } from "../theme";
import type { Palette, TerminalColors } from "../theme";
import { bytes } from "../ui";
import { useWM } from "../wm";
import type { WM } from "../wm";

/** A line of output, in one of the terminal's colors (the look's, when shown) or a color of its own. */
type Line = { text: string; color?: Shade | number };
type Shade = Exclude<keyof TerminalColors, "background">;

const SIZE = 14;
const MONO = font("monospace", false, false);
const CONSOLE = font("pixel-mono", false, false);

// ---- The filesystem ----

type File = string | (() => string);
type Dir = { [name: string]: Dir | File };

const README = `Welcome to jsOS!

Everything here is TypeScript: compiled to JavaScript by tsc, bundled with
React 19 by esbuild, and compiled ahead of time to x86-64 by jsosc (Rust,
LLVM). There is no interpreter and no JIT. The desktop is React, rendered by
react-fb onto the framebuffer.

Try: neofetch, ls /proc, cat /proc/meminfo, fib 25, calc 2^10 + sqrt(2), open notes`;

function meminfo(): string {
  const g = gcStats();
  const m = machineInfo();
  return [
    `MemTotal:     ${bytes(m.memory)}`,
    `GCHeap:       ${bytes(g.heap)}`,
    `GCLive:       ${bytes(g.live)}`,
    `GCInUse:      ${bytes(g.inUse)}`,
    `Collections:  ${g.collections}`,
  ].join("\n");
}

const BIN: Dir = {};

const FS: Dir = {
  home: {
    root: {
      "readme.txt": README,
      "todo.txt": "- interrupts and a real timer\n- a DOM, and react-dom on it\n- a filesystem that isn't made up\n- TCP and DNS",
      projects: { "kernel.ts": 'print("hello from ring 0");' },
    },
  },
  etc: {
    hostname: "jsos",
    motd: "Have a nice day.",
    "os-release": 'NAME="jsOS"\nVERSION="0.1"\nID=jsos\nPRETTY_NAME="jsOS 0.1 (TypeScript on bare metal)"',
  },
  proc: {
    meminfo,
    cpuinfo: () => {
      const m = machineInfo();
      return `model name: ${m.cpu}\ntsc:        ${Math.round(m.tscHz / 1e6)} MHz\nflags:      x86-64-v3 (avx2 fma bmi2)`;
    },
    uptime: () => formatDuration(performance.now()),
    version: () => `jsOS 0.1, React ${reactVersion}, compiled by jsosc`,
  },
  bin: BIN,
};

/** An absolute path; DOS's (C:\HOME, ..\ROOT) work too. */
function resolve(cwd: string, path: string): string {
  path = path.replace(/\\/g, "/").replace(/^[cC]:/, "");
  const parts = (path.startsWith("/") ? path : `${cwd}/${path}`).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return "/" + out.join("/");
}

function lookup(path: string): Dir | File | undefined {
  let node: Dir | File = FS;
  for (const p of path.split("/")) {
    if (p === "") continue;
    if (typeof node !== "object") return undefined;
    node = node[p];
    if (node === undefined) return undefined;
  }
  return node;
}

// ---- calc: + - * / % ^, parentheses, a few functions ----

function calc(src: string): number {
  let i = 0;
  const peek = () => {
    while (src[i] === " ") i++;
    return src[i];
  };
  const fail = (what: string): never => {
    throw new Error(`${what} at column ${i + 1}`);
  };
  const FUNCS: Record<string, (x: number) => number> = {
    sqrt: Math.sqrt,
    abs: Math.abs,
    floor: Math.floor,
    ceil: Math.ceil,
    round: Math.round,
    sign: Math.sign,
  };
  const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E };
  const atom = (): number => {
    const c = peek();
    if (c === "(") {
      i++;
      const v = sum();
      if (peek() !== ")") fail("expected )");
      i++;
      return v;
    }
    if (c === "-") {
      i++;
      return -power();
    }
    if (c === "+") {
      i++;
      return power();
    }
    let j = i;
    if (c !== undefined && ((c >= "0" && c <= "9") || c === ".")) {
      while (j < src.length && ((src[j] >= "0" && src[j] <= "9") || src[j] === ".")) j++;
      const v = Number(src.slice(i, j));
      if (Number.isNaN(v)) fail("bad number");
      i = j;
      return v;
    }
    while (j < src.length && src[j] >= "a" && src[j] <= "z") j++;
    const name = src.slice(i, j);
    if (!name) return fail(c === undefined ? "unexpected end" : `unexpected "${c}"`);
    i = j;
    if (name in CONSTS) return CONSTS[name];
    if (!(name in FUNCS)) return fail(`unknown name "${name}"`);
    if (peek() !== "(") fail("expected (");
    return FUNCS[name](atom());
  };
  const power = (): number => {
    const base = atom();
    if (peek() === "^") {
      i++;
      return base ** power();
    }
    return base;
  };
  const product = (): number => {
    let v = power();
    for (let c = peek(); c === "*" || c === "/" || c === "%"; c = peek()) {
      i++;
      const r = power();
      v = c === "*" ? v * r : c === "/" ? v / r : v % r;
    }
    return v;
  };
  const sum = (): number => {
    let v = product();
    for (let c = peek(); c === "+" || c === "-"; c = peek()) {
      i++;
      const r = product();
      v = c === "+" ? v + r : v - r;
    }
    return v;
  };
  const v = sum();
  if (peek() !== undefined) fail(`unexpected "${peek()}"`);
  return v;
}

function fib(n: number): number {
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

// ---- The shell ----

/** A command still running: Ctrl+C sets `cancelled`, and `stop` (if it has one) wakes it to notice. */
type Job = { cancelled: boolean; stop: (() => void) | null };

type State = { lines: Line[]; input: string; history: string[]; hpos: number; cwd: string; job: Job | null };

const LOGO = [
  "      _      ___  ____  ",
  "     (_)___ / _ \\/ ___| ",
  "     | / __| | | \\___ \\ ",
  "     | \\__ \\ |_| |___) |",
  "    _/ |___/\\___/|____/ ",
  "   |__/                 ",
];

type Ctx = { st: State; wm: WM; id: number; colors: Palette; classic: boolean; out: (text: string, color?: Shade | number) => void; job: Job };

/** A path as DOS shows it: C:\HOME\ROOT. */
const dosPath = (path: string) => "C:" + (path === "/" ? "\\" : path.replace(/\//g, "\\").toUpperCase());

/** How big a file is: its text's length. */
const fileSize = (f: File) => (typeof f === "function" ? f() : f).length;

// ---- ping: ICMP echo, as iputils' ping says it (cmd's in the classic look)

/** Waits `ms`, or less if Ctrl+C comes. */
function pause(job: Job, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      job.stop = null;
      resolve();
    };
    job.stop = finish;
    void sleep(ms).then(finish);
  });
}

let pingId = 0x4a53;

async function pingCommand(a: string[], c: Ctx): Promise<void> {
  let count = 4, size = c.classic ? 32 : 56, interval = 1000, target: string | null = null;
  for (let k = 0; k < a.length; k++) {
    const flag = c.classic ? a[k].toLowerCase().replace(/^\//, "-") : a[k];
    const num = () => Number(a[++k]);
    if (flag === "-c" || flag === "-n") count = num();
    else if (flag === "-s" || flag === "-l") size = num();
    else if (flag === "-i") interval = num() * 1000;
    else if (flag === "-t") count = Infinity;
    else if (flag.startsWith("-")) return c.out(`ping: unknown option ${a[k]}`, "red");
    else target = a[k];
  }
  if (target === null) return c.out(c.classic ? "usage: ping [-t] [-n count] [-l size] host" : "usage: ping [-c count] [-s size] [-i interval] [-t] host", "red");
  if (!(count >= 1) || !Number.isInteger(size) || size < 0 || size > 1472 || !(interval >= 200)) return c.out("ping: bad count, size (0-1472) or interval (0.2 s at least)", "red");
  const dst = parseIp(target);
  if (dst === null) {
    // No DNS resolver yet: addresses only.
    return c.out(c.classic ? `Ping request could not find host ${target}. Please check the name and try again.` : `ping: ${target}: Name or service not known (no DNS yet: use an address)`, "red");
  }
  const ip = formatIp(dst);
  const id = pingId++ & 0xffff;
  c.out(c.classic ? `Pinging ${ip} with ${size} bytes of data:` : `PING ${ip} (${ip}) ${size}(${size + 28}) bytes of data.`);
  const times: number[] = [];
  let sent = 0, errors = 0;
  const started = performance.now();
  for (let seq = 1; seq <= count && !c.job.cancelled; seq++) {
    const t0 = performance.now();
    sent++;
    const r: PingResult = await ping(dst, id, seq, size, 1000);
    if (c.job.cancelled && r.kind === "timeout") {
      sent--;
      break;
    }
    if (r.kind === "reply") {
      times.push(r.ms);
      const ms = r.ms < 1 ? Math.round(r.ms * 1000) / 1000 : Math.round(r.ms * 10) / 10;
      c.out(c.classic ? `Reply from ${formatIp(r.from)}: bytes=${r.bytes - 8} time${r.ms < 1 ? "<1" : "=" + Math.round(r.ms)}ms TTL=${r.ttl}` : `${r.bytes} bytes from ${formatIp(r.from)}: icmp_seq=${seq} ttl=${r.ttl} time=${ms} ms`);
    } else if (r.kind === "error") {
      errors++;
      const from = r.from !== 0 ? formatIp(r.from) : ip;
      c.out(c.classic ? `Reply from ${from}: ${r.message[0] + r.message.slice(1).toLowerCase()}.` : `From ${from} icmp_seq=${seq} ${r.message}`, "red");
    } else c.out(c.classic ? "Request timed out." : `Request timeout for icmp_seq ${seq}`, "subtext");
    if (seq < count && !c.job.cancelled) await pause(c.job, Math.max(0, interval - (performance.now() - t0)));
  }
  const got = times.length;
  const loss = sent ? Math.round(((sent - got) / sent) * 100) : 0;
  const min = got ? Math.min(...times) : 0, max = got ? Math.max(...times) : 0;
  const avg = got ? times.reduce((x, y) => x + y, 0) / got : 0;
  const r3 = (x: number) => (Math.round(x * 1000) / 1000).toFixed(3);
  if (c.classic) {
    c.out("");
    c.out(`Ping statistics for ${ip}:`);
    c.out(`    Packets: Sent = ${sent}, Received = ${got}, Lost = ${sent - got} (${loss}% loss),`);
    if (got) {
      c.out("Approximate round trip times in milli-seconds:");
      c.out(`    Minimum = ${Math.round(min)}ms, Maximum = ${Math.round(max)}ms, Average = ${Math.round(avg)}ms`);
    }
    if (c.job.cancelled) c.out("Control-C");
  } else {
    c.out("");
    c.out(`--- ${ip} ping statistics ---`);
    c.out(`${sent} packets transmitted, ${got} received${errors ? `, +${errors} errors` : ""}, ${loss}% packet loss, time ${Math.round(performance.now() - started)}ms`);
    if (got) {
      const mdev = Math.sqrt(times.reduce((x, t) => x + (t - avg) * (t - avg), 0) / got);
      c.out(`rtt min/avg/max/mdev = ${r3(min)}/${r3(avg)}/${r3(max)}/${r3(mdev)} ms`);
    }
  }
}

function ifconfigCommand(c: Ctx): void {
  const ifs = allIfaces();
  if (!ifs.length) return c.out("no network interfaces (no NIC with a driver: lsdev)", "red");
  ifs.forEach((i, k) => {
    if (k) c.out("");
    describeIface(i).forEach((l, n) => c.out(l, n === 0 ? "accent" : undefined));
  });
}

/** Windows' ipconfig, for the classic look. */
function ipconfigCommand(a: string[], c: Ctx): void {
  const ifs = allIfaces();
  const all = (a[0] ?? "").toLowerCase() === "/all";
  c.out("");
  c.out("Windows IP Configuration");
  for (const i of ifs) {
    c.out("");
    c.out(`Ethernet adapter ${i.name}:`);
    c.out("");
    if (all) {
      c.out(`        Description . . . . . . . . . . . : ${i.nic.describe()}`);
      c.out(`        Physical Address. . . . . . . . . : ${formatMac(i.nic.mac).toUpperCase().replace(/:/g, "-")}`);
      c.out(`        DHCP Enabled. . . . . . . . . . . : Yes`);
    }
    if (!i.nic.link) {
      c.out("        Media State . . . . . . . . . . . : Cable Disconnected");
      continue;
    }
    const mask = i.ip ? formatIp(i.prefix === 0 ? 0 : (0xffffffff << (32 - i.prefix)) >>> 0) : "0.0.0.0";
    c.out(`        IP Address. . . . . . . . . . . . : ${i.ip ? formatIp(i.ip) : "0.0.0.0"}`);
    c.out(`        Subnet Mask . . . . . . . . . . . : ${mask}`);
    c.out(`        Default Gateway . . . . . . . . . : ${i.gateway ? formatIp(i.gateway) : ""}`);
    if (all && i.dns.length) c.out(`        DNS Servers . . . . . . . . . . . : ${i.dns.map(formatIp).join(", ")}`);
  }
}

const COMMANDS: Record<string, { help: string; run: (args: string[], c: Ctx) => void | Promise<void> }> = {
  help: {
    help: "list the commands",
    run: (_a, c) => {
      for (const [name, cmd] of Object.entries(COMMANDS)) c.out(`  ${name.padEnd(10)} ${cmd.help}`);
    },
  },
  clear: { help: "clear the screen (or Ctrl+L)", run: (_a, c) => void (c.st.lines = []) },
  cls: { help: "clear the screen, as DOS says it", run: (_a, c) => void (c.st.lines = []) },
  dir: {
    help: "list a directory, the DOS way",
    run: (a, c) => {
      const p = resolve(c.st.cwd, a[0] ?? ".");
      const node = lookup(p);
      if (typeof node !== "object") return c.out("File Not Found", "red");
      c.out(" Volume in drive C is JSOS");
      c.out(` Directory of ${dosPath(p)}`);
      c.out("");
      let files = 0;
      let total = 0;
      for (const name of Object.keys(node).sort()) {
        const f = node[name];
        if (typeof f === "object") c.out(`<DIR>          ${name}`);
        else {
          const n = fileSize(f);
          files++;
          total += n;
          c.out(`${String(n).padStart(14)} ${name}`);
        }
      }
      c.out(`${String(files).padStart(16)} File(s) ${String(total).padStart(14)} bytes`);
    },
  },
  echo: { help: "print its arguments", run: (a, c) => c.out(a.join(" ")) },
  pwd: { help: "the current directory", run: (_a, c) => c.out(c.st.cwd) },
  cd: {
    help: "change directory",
    run: (a, c) => {
      const p = resolve(c.st.cwd, a[0] ?? "/home/root");
      if (typeof lookup(p) !== "object") return c.out(`cd: ${a[0]}: no such directory`, "red");
      c.st.cwd = p;
    },
  },
  ls: {
    help: "list a directory",
    run: (a, c) => {
      const p = resolve(c.st.cwd, a[0] ?? ".");
      const node = lookup(p);
      if (node === undefined) return c.out(`ls: ${a[0]}: no such file or directory`, "red");
      if (typeof node !== "object") return c.out(a[0]);
      const names = Object.keys(node).sort();
      c.out(names.map((n) => (typeof node[n] === "object" ? n + "/" : n)).join("  ") || "(empty)", "sky");
    },
  },
  cat: {
    help: "print a file (or type)",
    run: (a, c) => {
      if (!a.length) return c.out("cat: which file?", "red");
      for (const name of a) {
        const node = lookup(resolve(c.st.cwd, name));
        if (node === undefined) c.out(`cat: ${name}: no such file`, "red");
        else if (typeof node === "object") c.out(`cat: ${name}: is a directory`, "red");
        else for (const l of (typeof node === "function" ? node() : node).split("\n")) c.out(l);
      }
    },
  },
  date: { help: "the date and time (by the RTC)", run: (_a, c) => c.out(formatDate(wallClock(), true, useSystem.getState().clock24)) },
  uptime: {
    help: "time since boot (and how much of it the CPU was halted)",
    run: (_a, c) => {
      const up = performance.now();
      c.out(`up ${formatDuration(up)}, CPU halted ${Math.round((idleTime() / up) * 100)}% of it (${Math.round(idleTime())} ms)`);
    },
  },
  free: {
    help: "memory and the garbage collector",
    run: (_a, c) => {
      for (const l of meminfo().split("\n")) c.out(l);
    },
  },
  gc: {
    help: "collect garbage now",
    run: (_a, c) => {
      const before = gcStats().inUse;
      const t = performance.now();
      gc();
      const after = gcStats().inUse;
      c.out(`freed ${bytes(Math.max(0, before - after))} in ${Math.round((performance.now() - t) * 10) / 10} ms, ${bytes(after)} in use`);
    },
  },
  ver: { help: "which version this is", run: (_a, c) => c.out("jsOS [Version 0.1]") },
  uname: { help: "what system this is", run: (a, c) => c.out(a[0] === "-a" ? "jsOS jsos 0.1 x86_64 TypeScript/jsosc React/" + reactVersion : "jsOS") },
  whoami: { help: "who you are", run: (_a, c) => c.out("root") },
  neofetch: {
    help: "the system, with a logo",
    run: (_a, c) => {
      const m = machineInfo();
      const g = gcStats();
      const info = [
        "root@jsos",
        "---------",
        "OS: jsOS 0.1 x86_64",
        "Kernel: TypeScript, AOT-compiled",
        `Uptime: ${formatDuration(performance.now())}`,
        "Shell: jsosh",
        `UI: React ${reactVersion} + react-fb`,
        `CPU: ${m.cpu.length > 34 ? m.cpu.slice(0, 33) + "…" : m.cpu}`,
        `Memory: ${bytes(g.inUse)} / ${bytes(m.memory)}`,
      ];
      for (let i = 0; i < Math.max(LOGO.length, info.length); i++) {
        c.out((LOGO[i] ?? "".padEnd(LOGO[0].length)) + "  " + (info[i] ?? ""), i < LOGO.length ? "accent" : undefined);
      }
    },
  },
  fib: {
    help: "fib n, recursively (a benchmark)",
    run: (a, c) => {
      const n = Number(a[0] ?? 25);
      if (!Number.isInteger(n) || n < 0 || n > 35) return c.out("fib: n must be an integer from 0 to 35", "red");
      const t = performance.now();
      const v = fib(n);
      c.out(`fib(${n}) = ${v} in ${Math.round((performance.now() - t) * 10) / 10} ms`);
    },
  },
  calc: {
    help: "calc 2^10 + sqrt(2) * pi",
    run: (a, c) => {
      try {
        c.out(String(calc(a.join(" "))), "green");
      } catch (e) {
        c.out(`calc: ${(e as Error).message}`, "red");
      }
    },
  },
  open: {
    help: "open an app: open notes",
    run: (a, c) => {
      const app = APPS.find((x) => x.id === a[0] || x.title.toLowerCase() === (a[0] ?? "").toLowerCase());
      if (app === undefined) return c.out(`open: try one of ${APPS.map((x) => x.id).join(", ")}`, "red");
      c.wm.open(app.id);
    },
  },
  history: { help: "the commands so far", run: (_a, c) => c.st.history.forEach((h, i) => c.out(`${String(i + 1).padStart(4)}  ${h}`)) },
  colors: {
    help: "the palette",
    run: (_a, c) => {
      for (const [name, color] of Object.entries(c.colors)) c.out(`██████ ${name}`, color);
    },
  },
  react: { help: "which React this is", run: (_a, c) => c.out(`React ${reactVersion}, unmodified from npm`) },
  npm: {
    help: "npm ls [--all], npm view <package>",
    run: (a, c) => {
      const pkgs = __JSOS_PACKAGES__;
      if (a[0] === "ls" || a[0] === "list") {
        c.out("jsos-kernel@0.1 (bundled into the kernel)");
        pkgs.bundled.forEach((p, i) => {
          const last = i === pkgs.bundled.length - 1 && a[1] !== "--all";
          c.out(`${last ? "└──" : "├──"} ${p.name}@${p.version}  ${p.license}, ${bytes(p.bytes)}`, "accent");
        });
        if (a[1] === "--all") {
          c.out("└── (building it)");
          pkgs.build.forEach((p, i) => c.out(`    ${i === pkgs.build.length - 1 ? "└──" : "├──"} ${p.name}@${p.version}  ${p.license}`, "subtext"));
        } else c.out(`${pkgs.build.length} more build it: npm ls --all`, "subtext");
        return;
      }
      if (a[0] === "view" || a[0] === "info") {
        const p = [...pkgs.bundled, ...pkgs.build].find((x) => x.name === a[1]);
        if (p === undefined) return c.out(`npm: no package ${a[1] ?? ""} here (npm ls lists them)`, "red");
        c.out(`${p.name}@${p.version} | ${p.license}`, "accent");
        c.out(p.description);
        if (p.homepage) c.out(p.homepage, "sky");
        if (p.author) c.out(`by ${p.author}`);
        const b = p as BundledPackage;
        if (b.bytes !== undefined) c.out(`${bytes(b.bytes)} of the kernel, ${b.files} file${b.files === 1 ? "" : "s"}`);
        const deps = p.dependents.filter((d) => d !== "jsos-kernel");
        if (deps.length) c.out(`needed by ${deps.join(", ")}`);
        return;
      }
      c.out("npm: try npm ls, npm ls --all or npm view react (there's no network for install)", "red");
    },
  },
  lspci: {
    help: "list PCI devices (-v: BARs, capabilities)",
    run: (a, c) => {
      const devs = pciDevices();
      if (!devs.length) return c.out("lspci: no PCI (no MCFG table)", "red");
      for (const f of devs) {
        c.out(describePci(f));
        if (a[0] !== "-v") continue;
        if (f.bars.length) c.out(`        ${describeBars(f)}`, "subtext");
        if (f.capabilities.length) c.out(`        capabilities: ${f.capabilities.map((x) => x.name).join(", ")}`, "subtext");
      }
    },
  },
  lsusb: {
    help: "list USB devices (-v: their descriptors)",
    run: (a, c) => {
      const lines = lsusb(a[0] === "-v");
      if (!lines.length) return c.out("lsusb: no USB host controllers", "red");
      for (const line of lines) c.out(line, line.startsWith("Bus") ? undefined : "subtext");
    },
  },
  lsdev: {
    help: "the device tree: every device, what found it and its driver (-v: resources)",
    run: (a, c) => {
      eachDevice((d, depth) => {
        if (depth === 0) return;
        let pad = "";
        for (let i = 1; i < depth; i++) pad += "  ";
        const ids = d.ids.length ? ` [${d.ids.join(", ")}]` : "";
        c.out(`${pad}${d.name} ${d.description}${ids}`);
        const status = d.instance && d.instance.status ? d.instance.status() : "";
        if (d.driver !== null) c.out(`${pad}  driver: ${d.driver.name}${status ? ` (${status})` : ""}`, "green");
        if (d.problem !== null) c.out(`${pad}  problem: ${d.problem}`, "red");
        if (a[0] === "-v") for (const r of d.resources) c.out(`${pad}  ${describeResource(r)}`, "subtext");
      });
    },
  },
  acpi: {
    help: "what the ACPI tables say",
    run: (_a, c) => {
      const t = acpi();
      if (t === null) return c.out("acpi: no ACPI", "red");
      for (const line of describeAcpi(t)) c.out(line);
    },
  },
  aml: {
    help: "the ACPI namespace: aml, aml ls [path] [depth], aml eval path, aml events",
    run: (a, c) => {
      const s = amlSummary();
      if (s === null) return c.out("aml: no namespace", "red");
      if (a[0] === "ls") {
        for (const line of namespaceLines(a[1] ?? "\\", a[2] !== undefined ? parseInt(a[2]) : 1)) c.out(line);
      } else if (a[0] === "eval" && a[1] !== undefined) {
        const v = evaluate(a[1]);
        if (v === null) c.out(`aml: ${a[1]}: not there, or it failed`, "red");
        else c.out(describeValue(v));
      } else if (a[0] === "events") {
        const e = eventStats();
        c.out(`power button: ${e.powerButton} presses`);
        for (const g of e.gpes) c.out(`GPE ${g.number} (${g.edge ? "edge" : "level"}): ${g.count}`);
      } else {
        for (const line of describeAml(s, true)) c.out(line);
        c.out(opsLine());
      }
    },
  },
  crash: {
    help: "read unmapped memory: see what a page fault does",
    run: (a, c) => {
      if (a[0] !== "--yes") return c.out("crash: this stops the machine; crash --yes to mean it", "red");
      physRead(0x700000000000, 32);
    },
  },
  ping: { help: "ping 10.0.2.2: ICMP echo (-c count, -s size, -t until Ctrl+C)", run: (a, c) => pingCommand(a, c) },
  ifconfig: { help: "the network interfaces: addresses, links, counters", run: (_a, c) => ifconfigCommand(c) },
  ipconfig: { help: "the network interfaces, as Windows says it (/all)", run: (a, c) => ipconfigCommand(a, c) },
  arp: {
    help: "the ARP caches: addresses and the MACs they're at",
    run: (_a, c) => {
      let n = 0;
      for (const i of allIfaces())
        for (const [ip, e] of i.arp) {
          if (e.mac === null) continue;
          if (n++ === 0) c.out("Address          HWaddress          Iface", "subtext");
          c.out(`${formatIp(ip).padEnd(16)} ${formatMac(e.mac)}  ${i.name}`);
        }
      if (n === 0) c.out("arp: nothing cached");
    },
  },
  exit: { help: "close this terminal", run: (_a, c) => c.wm.close(c.id) },
  shutdown: { help: "power off", run: (_a, c) => c.wm.shutdown() },
};

COMMANDS.type = { ...COMMANDS.cat, help: "print a file, as DOS says it" };

const PROMPT = (cwd: string, classic: boolean) =>
  classic ? `${dosPath(cwd)}>` : `root@jsos:${cwd.startsWith("/home/root") ? "~" + cwd.slice(10) : cwd}$ `;

// /bin has an entry per command.
for (const name of Object.keys(COMMANDS)) BIN[name] = `#!builtin ${name}`;

/** cmd leaves a blank line before the next prompt. */
function done(name: string, c: Ctx): void {
  if (c.classic && name !== "cls" && name !== "clear") c.out("");
}

function run(line: string, c: Ctx, refresh: () => void): void {
  c.out(PROMPT(c.st.cwd, c.classic) + line, "subtext");
  const words = line.trim().split(" ").filter((w) => w !== "");
  if (!words.length) return;
  c.st.history.push(line.trim());
  log("terminal", `$ ${line.trim()}`);
  // DOS's commands don't mind case; cd.. is cd ..
  const name = c.classic ? words[0].toLowerCase().replace(/^cd(\.\.|\\)$/, "cd") : words[0];
  if (name === "cd" && words[0].length > 2) words.splice(1, 0, words[0].slice(2));
  const cmd = COMMANDS[name];
  if (cmd === undefined && c.classic) {
    c.out(`'${words[0]}' is not recognized as an internal or external command,`, "red");
    c.out("operable program or batch file.", "red");
  } else if (cmd === undefined) return c.out(`${words[0]}: command not found (try help)`, "red");
  else {
    let result: void | Promise<void> = undefined;
    try {
      result = cmd.run(words.slice(1), c);
    } catch (e) {
      c.out(`${name}: ${e instanceof Error ? e.message : String(e)}`, "red");
    }
    if (result instanceof Promise) {
      // It keeps running: the prompt comes back when it's done.
      c.st.job = c.job;
      result
        .catch((e: unknown) => c.out(`${name}: ${e instanceof Error ? e.message : String(e)}`, "red"))
        .then(() => {
          c.st.job = null;
          done(name, c);
          refresh();
        });
      return;
    }
  }
  done(name, c);
}

function initial(classic: boolean): State {
  return {
    lines: classic
      ? [{ text: "jsOS [Version 0.1]" }, { text: "(C) jsOS. TypeScript all the way down." }, { text: "" }]
      : [{ text: "jsOS terminal. Type help for the commands.", color: "subtext" }, { text: "" }],
    input: "",
    history: [],
    hpos: -1,
    cwd: "/home/root",
    job: null,
  };
}

export function Terminal({ id, width, height }: AppProps) {
  const wm = useWM();
  const { theme } = useTheme();
  const T = useTerminalColors();
  const colors = useColors();
  const classic = theme.look === "classic";
  const state = useRef<State>(initial(classic));
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const st = state.current;
  const mono = classic ? CONSOLE : MONO;

  // cmd's cursor blinks (unless you're typing) and its title says what it is.
  const [blink, setBlink] = useState(true);
  useEffect(() => {
    if (!classic) return;
    const t = setInterval(() => setBlink((b) => !b), 530);
    return () => clearInterval(t);
  }, [classic]);
  useEffect(() => wm.setTitle(id, classic ? "Command Prompt" : "Terminal"), [classic]);

  const padX = classic ? 2 : 10;
  const padY = classic ? 1 : 8;
  const charW = textWidth("M", SIZE, mono);
  const lh = lineHeight(SIZE, mono);
  const cols = Math.max(10, Math.floor((width - 2 * padX) / charW));
  const rows = Math.max(2, Math.floor((height - 2 * padY) / lh));

  const onKeyDown = (e: KeyEvent) => {
    // Output can come later (a command still running): each line shows when it comes.
    const out = (text: string, color?: Shade | number) => {
      st.lines.push({ text, color });
      if (st.lines.length > 500) st.lines = st.lines.slice(-300);
      log("terminal", text);
      if (st.job !== null) rerender();
    };
    const c: Ctx = { st, wm, id, colors, classic, out, job: { cancelled: false, stop: null } };
    const job = st.job;
    if (job !== null) {
      // While a command runs, Ctrl+C is the only key it takes.
      if (e.ctrlKey && e.code === "KeyC" && !job.cancelled) {
        job.cancelled = true;
        out("^C", "subtext");
        if (job.stop !== null) job.stop();
      } else if (!(e.ctrlKey && e.code === "KeyL")) return;
      else st.lines = [];
    } else if (e.ctrlKey && e.code === "KeyL") st.lines = [];
    else if (e.ctrlKey && e.code === "KeyC") {
      out(PROMPT(st.cwd, classic) + st.input + "^C", "subtext");
      st.input = "";
    } else if (e.ctrlKey && e.code === "KeyU") st.input = "";
    else if (e.key === "Enter") {
      const line = st.input;
      st.input = "";
      st.hpos = -1;
      run(line, c, rerender);
    } else if (e.key === "Backspace") st.input = st.input.slice(0, -1);
    else if (e.key === "ArrowUp" && st.history.length) {
      st.hpos = st.hpos < 0 ? st.history.length - 1 : Math.max(0, st.hpos - 1);
      st.input = st.history[st.hpos];
    } else if (e.key === "ArrowDown" && st.hpos >= 0) {
      st.hpos = st.hpos + 1 < st.history.length ? st.hpos + 1 : -1;
      st.input = st.hpos < 0 ? "" : st.history[st.hpos];
    } else if (e.key === "Tab") {
      const words = st.input.split(" ");
      if (words.length === 1) {
        const matches = Object.keys(COMMANDS).filter((n) => n.startsWith(words[0]));
        if (matches.length === 1) st.input = matches[0] + " ";
        else if (matches.length > 1) out(matches.join("  "), "subtext");
      }
    } else if (e.key.length === 1 && !e.ctrlKey && !e.altKey) st.input += e.key;
    else return; // the shell's shortcuts, say
    e.stopPropagation();
    if (st.lines.length > 500) st.lines = st.lines.slice(-300);
    setBlink(true);
    rerender();
  };

  // Long lines wrap at the terminal's width; the newest rows that fit are shown.
  const wrapped: Line[] = [];
  for (const l of st.lines) {
    if (l.text.length <= cols) wrapped.push(l);
    else for (let i = 0; i < l.text.length; i += cols) wrapped.push({ text: l.text.slice(i, i + cols), color: l.color });
  }
  const prompt = PROMPT(st.cwd, classic) + st.input;
  const promptRows: string[] = [];
  // No prompt while a command runs: just the cursor.
  if (st.job !== null) promptRows.push("");
  else for (let i = 0; i < prompt.length + 1; i += cols) promptRows.push(prompt.slice(i, i + cols));
  const shown = wrapped.slice(Math.max(0, wrapped.length - (rows - promptRows.length)));
  const style = { fontFamily: classic ? ("pixel-mono" as const) : ("monospace" as const), fontSize: SIZE };
  // cmd's cursor: an underscore, the bottom of a cell, after the input.
  const cursor = classic ? (
    <View style={{ width: charW, height: lh, justifyContent: "end" }}>
      <View style={{ height: 2, backgroundColor: blink ? T.text : T.background }} />
    </View>
  ) : (
    <Text style={{ color: T.accent }}>█</Text>
  );

  return (
    <View
      testID={`terminal-${id}`}
      autoFocus
      style={{ flexGrow: 1, padding: padY, paddingX: padX, backgroundColor: T.background, color: T.text, borderRadius: classic ? 0 : 7 }}
      onKeyDown={onKeyDown}
    >
      {shown.map((l, i) => (
        <Text key={i} style={{ ...style, color: typeof l.color === "number" ? l.color : T[l.color ?? "text"] }}>
          {l.text === "" ? " " : l.text}
        </Text>
      ))}
      {promptRows.map((r, i) =>
        i < promptRows.length - 1 ? (
          <Text key={`p${i}`} style={style}>
            {r}
          </Text>
        ) : classic ? (
          <View key={`p${i}`} style={{ flexDirection: "row" }}>
            {r === "" ? null : <Text style={style}>{r}</Text>}
            {cursor}
          </View>
        ) : (
          <Text key={`p${i}`} style={style}>
            {r}
            {cursor}
          </Text>
        ),
      )}
    </View>
  );
}
