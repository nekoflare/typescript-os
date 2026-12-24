// The arc driver's engines (drivers/arc: engines.ts, context.ts, ring.ts,
// queue.ts, golden.ts, copy.ts, selftest.ts, native.ts) and the layer through
// which others draw with them (src/gpu/native/), against the simulated card's
// registers and memory (card.mjs, memory.mjs), and engines and a GuC that are
// written here: the engines read a context as the hardware does, by its
// descriptor, and carry out its ring and its batches through the GGTT and
// page tables, whatever they don't know being wrong; the GuC is only what
// guc/guc.ts promises (guctest.mjs has the messages). First what's put into
// rings, contexts and batches is compared with what Linux's own functions
// make of the same (linux-words.json), word for word.
//
//   node tests/arc/enginetest.mjs [-v] [FILTER]     (from kernel/)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { Card, ENGINES } from "./card.mjs";
import { Machine, PAGE, hex } from "./machine.mjs";

const VERBOSE = process.argv.includes("-v");
const FILTER = process.argv.slice(2).find((a) => a !== "-v") ?? "";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const KERNEL = path.resolve(HERE, "../..");
const MIB = 1024 * 1024;
const LINUX = JSON.parse(
  fs.readFileSync(path.join(HERE, "linux-words.json"), "utf8"),
);

let failures = 0;
let checks = 0;
let label = "";
function check(what, ok, detail = "") {
  checks++;
  if (ok || ++failures > 60) return;
  console.log(`FAIL: ${label}: ${what}${detail === "" ? "" : ` (${detail})`}`);
}
const text = (v) =>
  JSON.stringify(v, (_, x) => (ArrayBuffer.isView(x) ? Array.from(x) : x)) ??
  "nothing";
/** So much of it as a line has room for, from where they differ. */
function same(what, a, b) {
  const [x, y] = [text(a), text(b)];
  let at = 0;
  if (x !== y) while (x[at] === y[at]) at++;
  const part = (s) => (at > 40 ? `...${s.slice(at - 20)}` : s).slice(0, 200);
  check(what, x === y, `${part(x)}, not ${part(y)}`);
}
async function throws(what, f, like = /./, kind = Error) {
  let e = null;
  try {
    await f();
  } catch (x) {
    e = x;
  }
  check(what, e instanceof kind && like.test(e.message), `${e}`);
}

// ---------------------------------------------------------------- the driver

const T = (globalThis.__arcengines = { m: null });
const M = "const T = globalThis.__arcengines;";
const shims = {
  "jsos:intrinsics": `${M}
    export const print = (s) => T.m.print(s);
    export const timeNow = () => T.m.timeNow();
    export const physRead = (...a) => T.m.physRead(...a);
    export const physWrite = (...a) => T.m.physWrite(...a);
    export const physWrite64 = (...a) => T.m.physWrite64(...a);
    export const mapPhys = (...a) => T.m.mapPhys(...a);
    export const deviceMemory = (...a) => T.m.deviceMemory(...a);
    export const dmaAlloc = (...a) => T.m.dmaAlloc(...a);
    export const irqEnable = (on) => T.m.irqEnable(on);
    export const machineInfo = () => ({ memory: 2 ** 32 });
    export const agentAlive = (n) => !T.m.dead.has(n);
    export const asm = { volatile: () => (T.m.fence(), {}) };`,
  "@/globals": `${M}
    export const queueMicrotask = globalThis.queueMicrotask;
    export const setInterval = (f, ms) => T.m.every(f, ms);
    export const clearInterval = (n) => void T.m.timers.delete(n);`,
  "@/hw/wait": `${M}
    export const sleep = (ms) => T.m.sleep(ms);
    export const timer = (ms) => ({ done: T.m.sleep(ms), cancel() {} });`,
  // One agent is all of them; what it says to itself is cloned, and comes later.
  "@/hw/link": `${M}
    const handlers = new Map();
    const send = (to, f) => {
      if (T.m.dead.has(to)) return false;
      T.m.every(f, 0.01, false);
      return true;
    };
    export const handle = (name, f) => void handlers.set(name, f);
    export const tell = (to, name, ...args) => {
      const a = structuredClone(args);
      return send(to, () => handlers.get(name)(T.agent ?? 1, ...a));
    };
    export const ask = async (to, name, ...args) => {
      const a = structuredClone(args);
      return new Promise((ok, no) => {
        const go = async () => structuredClone(await handlers.get(name)(T.agent ?? 1, ...a));
        send(to, () => void go().then(ok, (e) => no(new Error(e.message))));
      });
    };
    export const askNow = () => { throw new Error("nobody waits here"); };`,
  "@/hw/driverlog": `export const driverLog = null;`,
  "@/hw/firmware": `export const firmware = null;`,
  "@/hw/pci/msi": `export const pciVectors = null;`,
  "@/hw/device": `export class Device {}`,
  "@/hw/pci/pci": `
    export const COMMAND_BUS_MASTER = 4, COMMAND_MEMORY = 2;
    export const pciCommand = (f, set, clear = 0) => {
      const old = f.config.u16(4);
      f.config.w16(4, (old | set) & ~clear & 0xffff);
      return old;
    };
    export const pciBar = () => null, findCapability = () => null;
    export const address = () => "0000:0c:00.0";`,
  "@/hw/pci/bridges": `${M}
    export const busMasterAbove = async () => T.m.card.bridges.map((b) => {
      const before = b.command;
      b.command |= 4;
      return { address: b.address, before, after: b.command };
    });`,
};
const PARTS = [
  ...["vram", "ggtt", "space", "cache", "registers", "types", "engines", "gt"],
  ...["context", "ring", "queue", "golden", "copy", "selftest", "native"],
];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arcengines-"));
const out = path.join(dir, "driver.mjs");
await esbuild.build({
  stdin: {
    contents: [
      ...PARTS.map((f) => `export * as ${f} from "../drivers/arc/${f}";`),
      `export { openNative } from "@/gpu/native/client";`,
      `export { gpus } from "@/gpu/client";`,
    ].join("\n"),
    resolveDir: KERNEL,
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  nodePaths: [path.join(KERNEL, "node_modules")],
  define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
  outfile: out,
  logLevel: "error",
  plugins: [
    {
      name: "shims",
      setup(b) {
        b.onResolve({ filter: /^(jsos:|@\/)/ }, (a) => {
          if (a.path in shims) return { path: a.path, namespace: "shim" };
          const at = path.join(KERNEL, "src", a.path.slice(2));
          for (const end of [".ts", ".tsx", "/index.ts"])
            if (fs.existsSync(at + end)) return { path: at + end };
          return undefined;
        });
        b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
          contents: shims[a.path],
          loader: "js",
        }));
      },
    },
  ],
});
let loads = 0;
const load = () => import(`${pathToFileURL(out)}?${loads++}`);

/** The machine, with shared memory that's apart from the rest, and agents that can end. */
class Host extends Machine {
  dead = new Set();
  shared = [];
  dmaAlloc(bytes, low, shared) {
    if (!shared) return super.dmaAlloc(bytes, low);
    const size = Math.ceil(bytes / PAGE) * PAGE;
    const phys = this.nextPhys;
    this.nextPhys += size + PAGE;
    const buffer = new SharedArrayBuffer(size);
    this.shared.push({ phys, size, u8: new Uint8Array(buffer) });
    return { bytes: buffer, phys };
  }
  memory(phys, n) {
    const s = this.shared.find(
      (b) => phys >= b.phys && phys + n <= b.phys + b.size,
    );
    if (s !== undefined) return s.u8.subarray(phys - s.phys, phys - s.phys + n);
    return super.memory(phys, n);
  }
}

// --------------------------------------------------------------- the engines

/** What a job hangs by, in tests: a semaphore that's never given (MI_SEMAPHORE_WAIT). */
const HANG = 0x0e00c003;
/** Words of the commands that have no length in them. */
const SHORT = new Set([0x00, 0x02, 0x05, 0x08, 0x0a]);
class Fault extends Error {
  constructor(at) {
    super(hex(at));
    this.at = at;
  }
}

/** One engine: it runs one context at a time, and saves it when it's given another. */
class Engine {
  /** The context that's on it, by GuC's number. */
  on = null;
  waiting = [];
  busy = false;
  hung = null;
  jobs = 0;
  /** What it was told: names of commands, for cases that look. */
  did = [];
  flushes = 0;
  constructor(name, w) {
    this.name = name;
    this.w = w;
    this.base = ENGINES[name].base;
    this.registers = new Map();
  }
  get mem() {
    return this.w.card.memory;
  }
  fail(what) {
    this.w.m.fail(`${this.name}: ${what}`);
  }
  run(c) {
    if (!this.waiting.includes(c)) this.waiting.push(c);
    this.next();
  }
  next() {
    if (this.busy || this.hung !== null || this.waiting.length === 0) return;
    const c = this.waiting.shift();
    this.busy = true;
    this.w.m.later(this.w.slow, () => {
      this.busy = false;
      if (this.w.card.isGone) return;
      if (c.gone) return this.next();
      this.put(c);
      this.next();
    });
  }
  /** The context that's on it is saved, as the hardware does: its image is the driver's to look at only then. */
  save() {
    const c = this.on;
    this.on = null;
    if (c === null || c.gone) return;
    const at = c.image + PAGE;
    const words = [
      [0x05, c.head],
      [0x07, c.tail],
      [0x23, Math.floor(c.clock) >>> 0],
    ];
    if (c.first) words.push([0x03, 0x00090008]);
    for (const [i, v] of words)
      this.mem.ggttWriteWords(at + i * 4, [v], this.name);
    // What it's been told goes with it: a word of it, after the registers.
    this.mem.ggttWriteWords(at + 0x60 * 4, [c.states], this.name);
    c.first = false;
  }
  put(c) {
    const { mem } = this;
    const bad = this.w.card.notSetUp(this.name);
    if (bad.length > 0) this.fail(`it runs, and ${bad.join(", ")}`);
    if (this.on !== c) {
      this.save();
      this.on = c;
      this.restore(c);
    }
    const s = mem.ggttWords(c.image + PAGE, 0x34, this.name);
    if (s[0x07] === c.head && !this.w.idleOk)
      this.fail(`context ${c.id} is run, and there's nothing in its ring`);
    c.tail = s[0x07];
    c.states ??= 0;
    try {
      this.ring(c);
    } catch (e) {
      if (!(e instanceof Fault)) throw e;
      this.hung = c;
      c.fault = e.at;
      this.w.guc.fault(c, e.at);
    }
  }
  restore(c) {
    const { mem } = this;
    const s = mem.ggttWords(c.image + PAGE, 0x60, this.name);
    // Its registers are where the hardware has them.
    const layout = LINUX[`state_${KIND[this.name]}`];
    for (let i = 0; i < layout.length;) {
      const op = layout[i];
      if (op >>> 23 !== 0x22) {
        i++;
        continue;
      }
      const n = ((op & 0xff) + 1) / 2;
      if (s[i] !== op) this.fail(`word ${i} of a context is ${hex(s[i])}`);
      for (let k = 0; k < n; k++) {
        const at = i + 1 + 2 * k;
        // (By its offset only: the one that's recorded for a class is its
        // first engine's, for all of them. The command says so: bit 19.)
        const base =
          c.first && !this.w.goldens
            ? this.base
            : layout[at] - (layout[at] & 0xfff);
        const right = (layout[at] & 0xfff) + base;
        if (s[at] !== right)
          this.fail(`word ${at} of a context is ${hex(s[at])}: ${hex(right)}`);
      }
      i += 1 + 2 * n;
    }
    if (s[0x0b] !== 0x3001) this.fail(`RING_CTL is ${hex(s[0x0b])}`);
    if (s[0x09] !== c.image - 0x4000) this.fail(`RING_START ${hex(s[0x09])}`);
    if (s[0x13] !== 0) this.fail(`BB_PER_CTX_PTR ${hex(s[0x13])}`);
    if (c.first && s[0x05] !== 0) this.fail(`a new ring's head is ${s[0x05]}`);
    if (c.first && s[0x23] !== 0)
      this.fail(`a new context's clock is ${s[0x23]}`);
    if (this.w.goldens) {
      if (s[0x03] >>> 0 !== 0x00090008)
        this.fail(
          `a context's control is ${hex(s[0x03])}: it isn't the first's`,
        );
    } else if (c.first && s[0x03] !== 0x00090009)
      this.fail(`the first context's control is ${hex(s[0x03])}`);
    c.ring = s[0x09];
    c.head = s[0x05];
    c.clock = s[0x23];
    c.space = null;
    const ldw = s[0x33];
    if (c.descriptor & 0x100) {
      if ((ldw & 0xfff) !== 0x1b) this.fail(`the root is ${hex(ldw)}`);
      c.space = {
        root: s[0x31] * 2 ** 32 + (ldw - (ldw % PAGE)),
        asid: s[0x2f],
      };
      // (The last is the driver's own copier's.)
      const other = this.w.asids.get(c.space.asid);
      if (other !== undefined && other !== c.space.root)
        this.fail(`two spaces are number ${c.space.asid} in the TLB`);
      this.w.asids.set(c.space.asid, c.space.root);
    }
  }

  // -------------------------------------------------------- its commands

  /** Runs what's in the ring until its tail. */
  ring(c) {
    while (c.head !== c.tail) {
      const read = (at, n) => {
        const w = [];
        for (let i = 0; i < n; i++) {
          const off = (at + i * 4) % 0x4000;
          w.push(this.mem.ggttWords(c.ring + off, 1, this.name)[0]);
        }
        return w;
      };
      const [op] = read(c.head, 1);
      const n = this.length(op);
      const left = (c.tail - c.head + 0x4000) % 0x4000;
      if (n * 4 > left) {
        this.fail(`the ring ends in the middle of ${hex(op)}`);
        c.head = c.tail;
        return;
      }
      const w = read(c.head, n);
      const at = c.head;
      c.head = (c.head + n * 4) % 0x4000;
      if (this.command(c, w, "ring") === "hang") {
        c.head = at;
        this.hung = c;
        this.preempt(c);
        return;
      }
    }
  }
  /** Its time is over, and it doesn't let go: GuC resets the engine, if another waits. */
  preempt(c) {
    if (!this.w.preempts) return;
    this.w.m.later(641, () => {
      if (this.hung !== c || c.stopping) return;
      if (this.waiting.length > 0)
        this.w.guc.onReset(c.id, "GuC reset the engine under it");
      else this.preempt(c);
    });
  }
  length(op) {
    const kind = op >>> 29;
    if (kind === 0) return SHORT.has(op >>> 23) ? 1 : (op & 0xff) + 2;
    return (op & 0xff) + 2;
  }
  batch(c, at, own) {
    const read = (from, bytes, ahead = false) => {
      if (!own) return this.mem.ggttRead(from, bytes, this.name);
      const r = this.mem.spaceRead(c.space, from, bytes, this.name);
      if (r.bytes) return r.bytes;
      if (ahead)
        this.fail(`it reads on past a batch's end, at ${hex(r.bad)}: nothing`);
      throw new Fault(r.bad);
    };
    const words = (from, n) =>
      Array.from(new Uint32Array(read(from, n * 4).buffer));
    for (let i = 0; i < 100000; i++) {
      const [op] = words(at, 1);
      if (op === 0x05000000) {
        read(at + 4, 1024, true);
        return;
      }
      const w = words(at, this.length(op));
      at += w.length * 4;
      const r = this.command(c, w, own ? "own" : "batch");
      if (r === "hang") return r;
    }
    this.fail("a batch without an end");
  }
  write(c, at, words, ggtt) {
    const bytes = new Uint8Array(Uint32Array.from(words).buffer);
    if (ggtt) return this.mem.ggttWrite(at, bytes, this.name);
    if (c.space === null) return this.fail("an address of a space it hasn't");
    const r = this.mem.spaceWrite(c.space, at, bytes, this.name);
    if ("bad" in r) throw new Fault(r.bad);
  }
  /** `from`: the ring, a batch of the GGTT's, or one of the context's "own" space. */
  command(c, w, from) {
    const [op] = w;
    const address = (i) => w[i] + w[i + 1] * 2 ** 32;
    const privileged = from !== "own";
    const copy = ENGINES[this.name].gucClass === 3;
    c.clock += 20;
    if (op === HANG) return "hang";
    if (op >>> 29 === 2) return this.blit(c, w, privileged);
    if (op >>> 29 === 3) {
      if (copy) return this.fail(`${hex(op)} isn't a copy engine's`);
      if (op >>> 16 === 0x7a00) return this.pipeControl(c, w, privileged);
      if (this.name !== "rcs0") return this.fail(`3D state: ${hex(op)}`);
      if (w.slice(1).some((v) => v !== 0))
        this.fail(`a first state that isn't 0: ${hex(op)}`);
      c.states++;
      return;
    }
    switch (op >>> 23) {
      case 0x00:
      case 0x05:
        return;
      case 0x08:
        c.preempt = (op & 1) !== 0;
        return;
      case 0x02:
        if (from === "own") return;
        this.w.interrupts.push(this.name);
        this.w.onInterrupt?.(this.name);
        return;
      case 0x24:
        if (op !== 0x12480002 || !privileged) this.fail(`SRM ${hex(op)}`);
        if (w[1] !== 0x3a8) this.fail(`it stores register ${hex(w[1])}`);
        return this.write(c, address(2), [Math.floor(c.clock) >>> 0], true);
      case 0x20: {
        const ggtt = (op & 0x400000) !== 0;
        if (ggtt && !privileged) throw new Fault(address(1));
        return this.write(c, address(1), w.slice(3), ggtt);
      }
      case 0x26: {
        if (!copy) this.fail("MI_FLUSH_DW isn't a render engine's");
        if (op & 0x40000) this.forget();
        if (!(op & 0x4000)) return;
        const ggtt = (w[1] & 4) !== 0;
        return this.write(
          c,
          w[1] - (w[1] % 8) + w[2] * 2 ** 32,
          w.slice(3),
          ggtt,
        );
      }
      case 0x31: {
        if (from !== "ring") this.fail("a batch in a batch");
        const own = (op & 0x100) !== 0;
        if (own && c.space === null) this.fail("a batch in no space");
        this.jobs++;
        return this.batch(c, address(1), own);
      }
      case 0x22:
        if (!privileged) return;
        for (let i = 1; i < w.length; i += 2)
          this.set(op & 0x80000 ? w[i] + this.base : w[i], w[i + 1]);
        return;
      case 0x2a: {
        const src = op & 0x40000 ? w[1] + this.base : w[1];
        const dst = op & 0x80000 ? w[2] + this.base : w[2];
        if (dst === 0x6210 || src === 0x6210) this.touched.push("FF_MODE");
        const steer = this.registers.get(this.base + 0xcc) ?? 0;
        if (src === 0x6210 && !(steer & 0x40000000))
          this.fail("FF_MODE is read from no copy in particular");
        return this.set(dst, this.registers.get(src) ?? 0);
      }
      case 0x1a: {
        const r = (n) => this.registers.get(this.base + 0x600 + n * 8) ?? 0;
        if (text(w.slice(1)) !== text(LINUX.math.slice(0, 8)))
          this.fail(`arithmetic nobody knows: ${w.map((v) => hex(v))}`);
        return this.set(this.base + 0x600, ((r(0) & ~r(1)) | r(2)) >>> 0);
      }
      default:
        this.fail(`what's ${hex(op)}?`);
    }
  }
  touched = [];
  set(at, v) {
    const masked =
      at === this.base + 0x580 ||
      [
        0x5588, 0x6204, 0x6208, 0x62a8, 0x7010, 0x7044, 0x7300, 0x7304, 0x83a8,
      ].includes(at);
    const was = this.registers.get(at) ?? 0;
    if (masked) v = (was & ~(v >>> 16)) | (v & (v >>> 16) & 0xffff);
    this.registers.set(at, v >>> 0);
  }
  forget() {
    this.flushes++;
    this.mem.forget();
  }
  pipeControl(c, w, privileged) {
    const flags = w[1];
    if (w.length !== 6) this.fail(`PIPE_CONTROL of ${w.length} words`);
    if (this.name.startsWith("ccs") && flags & 0x120b3013)
      this.fail(`PIPE_CONTROL ${hex(flags)} has 3D's bits`);
    if (flags & 0x40000) this.forget();
    if (!(flags & 0x4000)) return;
    // Within the status page: nobody reads it.
    if (flags & 0x200000) {
      if (w[2] !== 0xd0) this.fail(`it writes its status page at ${hex(w[2])}`);
      return;
    }
    const ggtt = (flags & 0x1000000) !== 0;
    if (ggtt && !privileged) throw new Fault(w[2]);
    this.write(c, w[2] + w[3] * 2 ** 32, w.slice(4), ggtt);
  }
  blit(c, w, privileged) {
    if (!this.name.startsWith("bcs")) return this.fail(`a copy: ${hex(w[0])}`);
    void privileged;
    const at = (i) => w[i] + w[i + 1] * 2 ** 32;
    const op = (w[0] >>> 22) & 0x7f;
    const read = (va, n) => {
      const r = this.mem.spaceRead(c.space, va, n, this.name);
      if (r.bytes) return r.bytes;
      throw new Fault(r.bad);
    };
    const write = (va, b) => {
      const r = this.mem.spaceWrite(c.space, va, b, this.name);
      if ("bad" in r) throw new Fault(r.bad);
    };
    if (op === 0x5b) {
      if (w[0] !== 0x56c20005 || (w[6] & 0xffffff) !== 0x18)
        this.fail(`MEM_SET ${hex(w[0])} ${hex(w[6])}`);
      const [width, height, pitch] = [w[1] + 1, w[2] + 1, w[3] + 1];
      this.did.push(["fill", width * height]);
      if (pitch !== width) this.fail("MEM_SET with gaps");
      for (let y = 0; y < height; y++)
        write(at(4) + y * pitch, new Uint8Array(width).fill(w[6] >>> 24));
      return;
    }
    if (op !== 0x5a) return this.fail(`what's ${hex(w[0])}?`);
    if (w[9] !== 0x30000018) this.fail(`MEM_COPY's MOCS ${hex(w[9])}`);
    const pages = (w[0] & 0x80000) !== 0;
    const rows = (w[0] & 0x20000) !== 0;
    if (pages === rows) this.fail(`MEM_COPY ${hex(w[0])}`);
    let [width, height] = [w[1] + 1, w[2] + 1];
    let [a, b] = [w[3] + 1, w[4] + 1];
    if (this.w.swapped) [a, b] = [b, a];
    if (Math.max(w[1], w[2], w[3], w[4]) > 65535)
      this.fail("a field of MEM_COPY's is too big");
    if (pages) {
      if (at(5) % 256 !== 0 || at(7) % 256 !== 0)
        this.fail("MEM_COPY by pages that aren't aligned");
      [width, height] = [width * 256, 1];
    }
    this.did.push([pages ? "pages" : "rows", width, height]);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x += PAGE) {
        const n = Math.min(PAGE, width - x);
        write(at(7) + y * b + x, read(at(5) + y * a + x, n));
      }
  }
}
const KIND = {
  rcs0: "render",
  bcs0: "copy",
  bcs8: "copy",
  ccs0: "compute",
  ccs1: "compute",
};

// ------------------------------------------------------- GuC, as guc.ts has it

class Guc {
  file = { submission: [1, 38, 1], version: [70, 72, 1] };
  table = new Uint8Array([1, 2, 3, 4]);
  onReset = () => {};
  onLost = () => {};
  contexts = new Map();
  closed = null;
  told = [];
  invalidations = 0;
  /** What goes wrong. */
  neverForgets = false;
  neverStops = false;
  constructor(w) {
    this.w = w;
  }
  usable() {
    if (this.closed !== null) throw new this.w.D.types.ArcError(this.closed);
  }
  async wait(ms) {
    await this.w.m.sleep(ms);
    this.usable();
  }
  async register(c) {
    this.usable();
    if (this.contexts.has(c.id)) this.w.m.fail(`context ${c.id} is there`);
    const name = Object.keys(ENGINES).find(
      (n) =>
        ENGINES[n].gucClass === c.gucClass &&
        1 << ENGINES[n].logical === c.mask,
    );
    if (name === undefined) this.w.m.fail(`no engine ${c.gucClass}/${c.mask}`);
    if ((c.descriptor & 0xeff) !== 0x19)
      this.w.m.fail(`a descriptor of ${hex(c.descriptor)}`);
    const image = c.descriptor - (c.descriptor % PAGE);
    this.contexts.set(c.id, {
      ...c,
      image,
      first: true,
      gone: false,
      engine: this.w.engine(name),
      stopping: false,
    });
    await this.wait(0.02);
  }
  async submit(id) {
    this.usable();
    const c = this.contexts.get(id);
    if (c === undefined || c.stopping)
      throw new this.w.D.types.ArcError(`context ${id} can't be run`);
    this.told.push(id);
    this.w.m.later(0.01, () => c.gone || this.closed || c.engine.run(c));
    await this.wait(0.02);
  }
  async stop(id, now) {
    this.usable();
    const c = this.contexts.get(id);
    if (c === undefined) throw new this.w.D.types.ArcError(`no context ${id}`);
    c.stopping = true;
    if (this.neverStops) {
      await this.w.m.sleep(5000);
      this.onLost("GuC doesn't stop a context");
      throw new this.w.D.types.ArcError("GuC doesn't stop a context");
    }
    const e = c.engine;
    if (e.hung === c) {
      if (!now) await this.wait(640);
      e.hung = null;
      this.w.engineResets++;
    }
    if (e.on === c) e.save();
    c.gone = true;
    await this.wait(0.2);
    this.contexts.delete(id);
    e.next();
  }
  async invalidate(what) {
    this.usable();
    this.invalidations++;
    if (this.neverForgets) {
      await this.w.m.sleep(2250);
      const why = "the TLB doesn't forget";
      this.onLost(why);
      throw new this.w.D.types.ArcError(why);
    }
    await this.wait(0.05);
    const { memory } = this.w.card;
    if (what === "ggtt") return memory.forgetGgtt();
    memory.forget(what);
    this.w.asids.delete(what);
  }
  close(why) {
    this.closed ??= why;
  }
  poll() {}
  fault(c) {
    this.w.m.later(0.05, () => {
      if (this.closed === null) this.onReset(c.id, "an address led nowhere");
    });
  }
}

// ------------------------------------------------------------------- a world

const worlds = [];
/** A card whose steps before `empty` are done, by the driver's own code but for GuC. */
async function world(o = {}) {
  const m = new Host({ verbose: VERBOSE });
  T.m = m;
  const D = await load();
  const hw = new Card(m, o.card);
  // (Linux has them as registers that aren't steered: xe/regs/xe_guc_regs.h.)
  m.expect(/PVC_GUC_TLB_INV_DESC.*without the steering semaphore/, true);
  m.mapPhys(hw.bar0, hw.bar0Size, true);
  const log = {
    lines: [],
    async step(n) {
      this.say(`step ${n}`);
    },
    say(s) {
      this.lines.push(s);
      m.print(s);
    },
    ok() {},
    stop() {},
  };
  const b = hw.display.boot;
  const facts = {
    revision: 0,
    subsystem: [0x1849, 0x6020],
    graphics: 0x05004000,
    media: 0x03404000,
    displayIp: 0x03804004,
    vram: 12 * 1024 * MIB,
    gsm: 0x2fd000000,
    dsm: 0x2fd800000,
    wopcm: 8 * MIB,
    bar0: hw.bar0,
    bar2: { address: hw.bar2, size: hw.bar2Size },
    boot: { ...b, surface: b.ggtt },
  };
  const regs = D.registers.openRegisters(hw.bar0, "gpu", log);
  const vram = D.vram.makeVram(facts, regs);
  vram.reserve(b.vram, b.size, "the firmware's picture");
  const ggtt = D.ggtt.makeGgtt(facts, regs, vram, log);
  const dev = {
    pci: {
      deviceId: 0xe20b,
      config: {
        u16: (at) => hw.config(at, 16),
        w16: (at, v) => hw.configWrite(at, 16, v),
      },
    },
    path: () => "/arc",
  };
  const card = { dev, log, regs, facts, vram, ggtt, topology: null };
  await m.run(D.gt.wake(card));
  card.topology = D.gt.readTopology(card);
  D.cache.readCcsBase(card);
  D.cache.programCaches(card);
  D.cache.hostL2(card);
  ggtt.fillScratch();
  D.gt.gtWorkarounds(card);
  const engines = D.engines.enginesOf(card.topology.ccs);
  const w = {
    D,
    m,
    card: hw,
    c: card,
    log,
    engines,
    interrupts: [],
    slow: 0.05,
    idleOk: true,
    swapped: false,
    goldens: false,
    preempts: false,
    asids: new Map(),
    engineResets: 0,
    all: new Map(),
    engine(name) {
      if (!this.all.has(name)) this.all.set(name, new Engine(name, this));
      return this.all.get(name);
    },
    said: (what) => log.lines.some((l) => what.test(l)),
  };
  // GDRST: nothing runs any more, and nothing's saved.
  hw.engines = {
    reset() {
      for (const e of w.all.values()) {
        for (const c of [e.on, e.hung, ...e.waiting]) if (c) c.gone = true;
        e.on = e.hung = null;
        e.waiting = [];
      }
      for (const c of w.guc?.contexts.values() ?? []) c.gone = true;
    },
  };
  w.saved = D.engines.setUpEngines(card, engines);
  await m.run(ggtt.settled());
  w.guc = new Guc(w);
  ggtt.invalidate = () => w.guc.invalidate("ggtt");
  D.engines.computeMode(card);
  w.g = D.queue.makeGpu(card, w.guc, engines);
  worlds.push(w);
  return w;
}
/** And its first contexts and copier are there, too. */
async function ready(o) {
  const w = await world(o);
  const { D, m, g } = w;
  await m.run(D.selftest.reachMemory(g));
  await m.run(D.golden.recordGoldens(g));
  w.goldens = true;
  w.copier = await m.run(D.copy.openCopier(g));
  return w;
}

const cases = [];
const test = (name, f) => cases.push([name, f]);

// --------------------------------------------------- the words, as Linux's are

test("rings, contexts and copies are Linux's, word for word", async () => {
  const D = await load();
  const e = Object.fromEntries(D.engines.enginesOf(3).map((x) => [x.name, x]));
  for (const [kind, name] of Object.entries({
    render: "rcs0",
    copy: "bcs0",
    compute: "ccs0",
  })) {
    for (const tlb of [false, true])
      for (const ggtt of [false, true]) {
        const n = `${kind}_${tlb ? "tlb" : "plain"}_${ggtt ? "ggtt" : "space"}`;
        const j = { batch: 0x123456789000, ggtt, flushTlb: tlb };
        const w = D.ring.jobWords(e[name], j, 0x1008000, 0x77);
        same(n, w, LINUX[n]);
        check(
          `${n} isn't more than a job may be`,
          w.length <= D.ring.JOB_WORDS,
        );
      }
    const state = Array.from(D.context.emptyState(e[name]).subarray(0, 96));
    // (Linux sets that one after: set_context_control.)
    same(`${kind}'s control`, state[3], 0x00090009);
    state[3] = 0;
    same(`${kind}'s registers`, state, LINUX[`state_${kind}`]);
    // What there is without a batch: the same, but for its three words.
    const all = LINUX[`${kind}_plain_ggtt`].slice();
    all.splice(all.indexOf(0x18800001), 3);
    while (all.at(-1) === 0) all.pop();
    const none = { batch: null, ggtt: true, flushTlb: false };
    const w = D.ring.jobWords(e[name], none, 0x1008000, 0x77);
    same(`${kind}'s job of nothing`, w.slice(0, all.length), all);
    same("an even number of words", w.length % 2, 0);
  }
  const { copyWords, fillWords } = D.copy;
  const [a, b] = [0x4000001000, 0x4200003000];
  same(
    "a copy by pages",
    copyWords(a, 4096, b, 4096, 4096, 16),
    LINUX.copy_pages,
  );
  same(
    "a copy by rows",
    copyWords(a + 4, 512, b, 512, 512, 16),
    LINUX.copy_matrix,
  );
  same("a fill", fillWords(a, 8 * MIB, 0), LINUX.fill);
  same("another's byte", fillWords(a, 8 * MIB, 0xa5)[6], 0xa5000018);
  const batch = Array.from(
    D.golden.renderBatch(0x2000, {
      group: 1,
      instance: 2,
      threadGroups: false,
    }),
  );
  same("the first context's states", batch.slice(-323, -1), LINUX.svg);
  same("and the batch's end", batch.at(-1), 0x05000000);
  const at = batch.indexOf(LINUX.math[8]);
  same("its arithmetic", batch.slice(at + 1, at + 9), LINUX.math.slice(0, 8));
  same(
    "its loads",
    [batch.includes(LINUX.math[9]), batch.includes(LINUX.math[10])],
    [true, true],
  );
  for (const bad of [
    () => copyWords(a, 100, b, 100, 200, 1),
    () => copyWords(a, 70000, b, 70000, 4, 2),
    () => copyWords(a, 4096, b, 4096, 0, 1),
    () => fillWords(a, 100, 0),
    () => fillWords(a, 16 * MIB, 0),
  ])
    await throws("what a command can't say", bad, /./, RangeError);
});

test("the idle delay, and who has the slices", async () => {
  const D = await load();
  const { idleDelay, sliceModes, groupsMissing } = D.engines;
  const ns = (v) => ((v & 0x1fffff) * 8 * 52083) / 1000;
  // As it should be: it stays.
  same("5.4 us of 20", idleDelay(13, 0x20, 1), 13);
  // Too short, too long, kept from switching, and no most at all.
  const short = idleDelay(2, 0x20, 1);
  check("5 us at least", ns(short) >= 5000 && ns(short) < 5500, `${ns(short)}`);
  const long = idleDelay(1000, 0x20, 1);
  check(
    "less than the most",
    ns(long) < 0x20 * 640 && ns(long) > 19000,
    `${ns(long)}`,
  );
  // (A tick more, by rounding up what was rounded: as Linux's is.)
  same("bit 31 goes", idleDelay(0x80000000 + 13, 0x20, 1), 14);
  same("nothing at the most", idleDelay(13, 0, 1), 0);
  const tight = idleDelay(1, 8, 1);
  check("the most comes first", ns(tight) < 8 * 640, `${ns(tight)}`);
  same("both slices are ccs0's", sliceModes(3), 0xfc0);
  same("one that's alone", sliceModes(2), 0b111_111_001_111);
  same("all four", sliceModes(15), 0);
  const t = (geometry) => ({
    geometry: Uint32Array.of(geometry, 0, 0),
    compute: new Uint32Array(3),
  });
  same("no group's missing", groupsMissing(t(0xfffff)), false);
  same("some of a group's cores", groupsMissing(t(0x11111)), false);
  same("one is", groupsMissing(t(0xff0ff)), true);
  same("the first is", groupsMissing(t(0xffff0)), true);
});

// ------------------------------------------------------------------- its steps

test("the steps from `engines` to `interrupts`", async () => {
  const w = await world();
  const { D, m, g, c, saved } = w;
  same(
    "the engines",
    w.engines.map((e) => [e.name, e.use]),
    [
      ["rcs0", "programs"],
      ["bcs0", "programs"],
      ["bcs8", "driver"],
      ["ccs0", "programs"],
      ["ccs1", "nobody"],
    ],
  );
  for (const e of w.engines) {
    const base = ENGINES[e.name].base;
    const has = saved.get(e).map((s) => s.at);
    for (const at of [0x80, 0xa8, 0x23c, 0xc4, 0xd4, 0x50, 0x98, 0x29c])
      check(`GuC restores ${e.name}+${hex(at)}`, has.includes(base + at));
    same("each once", new Set(has).size, has.length);
  }
  const render = saved.get(w.engines[0]);
  for (const at of [
    0x14800, 0x14804, 0xe7c8, 0xe7cc, 0xe530, 0xe49c, 0xe194, 0xe4c4, 0xe48c,
    0xe4f0, 0x24d0, 0x24d4,
  ])
    check(
      `GuC restores ${hex(at)}`,
      render.some((s) => s.at === at),
    );
  check(
    "steered ones say where",
    render.every(
      (s) => (s.group !== null) === (s.at >= 0xe000 && s.at < 0xf000),
    ),
  );
  const free = c.vram.free;

  await m.run(D.selftest.emptyJobs(g));
  same(
    "an empty job each, twice",
    [...w.all].map(([n, e]) => [n, e.jobs]),
    [
      ["bcs8", 0],
      ["rcs0", 0],
      ["bcs0", 0],
      ["ccs0", 0],
    ],
  );
  same("interrupts it would have", w.interrupts.length, 8);
  same("and all is given back", [c.vram.free, w.guc.contexts.size], [free, 0]);
  same("the card isn't on the bus", w.card.command & 4, 0);

  await m.run(D.selftest.reachMemory(g));
  same("now it is", w.card.command & 4, 4);

  await m.run(D.golden.recordGoldens(g));
  w.goldens = true;
  same(
    "three kinds",
    [...g.goldens].map(([k, i]) => [k, i.length]),
    [
      [0, 16384],
      [3, 8192],
      [4, 12288],
    ],
  );
  const word = (k, i) => new Uint32Array(g.goldens.get(k).buffer)[1024 + i];
  same("every state was said", word(0, 0x60), 50);
  const r = (at) => w.all.get("rcs0").registers.get(at);
  same(
    "the workarounds of a context",
    [0x5588, 0x6204, 0x6208, 0x62a8, 0x7010, 0x7044, 0x7300, 0x83a8].map(r),
    [0x400, 0x40, 0x20, 0x240, 0x4000, 0x420, 0x1000, 0x2000],
  );
  same("FF_MODE", r(0x6210), 0x03f18000);
  same(
    "and nothing is left behind",
    [r(0x20cc), r(0x2600), r(0x2608), r(0x2610)],
    [0, 0, 0, 0],
  );
  same("given back, too", [c.vram.free, w.guc.contexts.size], [free, 0]);

  const copier = await m.run(D.copy.openCopier(g));
  await m.run(D.selftest.testCopies(g, copier));
  check("MEM_COPY is as it's taken to be", !w.said(/the other way round/));
  const before = c.vram.free;
  await m.run(D.selftest.testRender(g));
  same("given back after that", c.vram.free, before);

  // By interrupts: whoever has them says so.
  w.onInterrupt = () => m.later(0.01, () => g.completed());
  same("they come", await m.run(D.selftest.testInterrupts(g)), true);
  same("it's polled seldom", g.interrupts, true);
  w.onInterrupt = null;
  same("they don't", await m.run(D.selftest.testInterrupts(g)), false);
  same("it's polled as before", g.interrupts, false);
  same("nothing's lost", g.lost, null);
});

test("MEM_COPY's strides the other way round", async () => {
  const w = await ready();
  w.swapped = true;
  await w.m.run(w.D.selftest.testCopies(w.g, w.copier));
  check("it's found out", w.said(/the other way round/));
});

test("what the card gets wrong is found", async () => {
  // It says that a job is done, and wrote nothing.
  let w = await world();
  w.card.bridges[1].command = 0x0403;
  const above = w.card.bridges[1];
  Object.defineProperty(above, "command", { get: () => 0x0403, set() {} });
  w.m.expect(/isn't a bus master/, true);
  await throws(
    "a bridge that lets nothing through",
    () => w.m.run(w.D.selftest.reachMemory(w.g)),
    /it isn't a bus master any more/,
  );
  same("it isn't, either", w.card.command & 4, 0);

  // A context that isn't saved.
  w = await world();
  w.engine("rcs0").save = function () {
    this.on = null;
  };
  await throws(
    "a context that isn't saved",
    () => w.m.run(w.D.golden.recordGoldens(w.g)),
    /didn't save its first context/,
  );

  // A copy that's wrong by a byte.
  w = await ready();
  const e = w.engine("bcs8");
  const blit = e.blit;
  let n = 0;
  e.blit = function (c, words, p) {
    blit.call(this, c, words, p);
    if (++n === 2) this.write(c, words[7] + words[8] * 2 ** 32, [1], false);
  };
  await throws(
    "a copy that's wrong",
    () => w.m.run(w.D.selftest.testCopies(w.g, w.copier)),
    /a copy: 0x00000001 at 0x00001000/,
  );
});

// --------------------------------------------------------------------- queues

test("many jobs, more than the ring has room for", async () => {
  const w = await ready();
  const { m, g } = w;
  const e = w.engines[1];
  const q = await m.run(g.open(e, null, { priority: 2, user: true }));
  const order = [];
  w.slow = 2;
  const all = [];
  for (let i = 0; i < 1000; i++)
    all.push(
      q
        .submit({ batch: null, ggtt: true, flushTlb: i % 3 === 0 })
        .then(() => order.push(i)),
    );
  await m.run(Promise.all(all), 100000);
  same(
    "done, in their order",
    order,
    Array.from({ length: 1000 }, (_, i) => i),
  );
  check(
    "told less often than there were jobs",
    w.guc.told.length < 300,
    `${w.guc.told.length}`,
  );
  same(
    "the TLB was told where it was asked for",
    w.engine("bcs0").flushes,
    334,
  );
  await m.run(q.end());
  await throws(
    "nothing after its end",
    () => m.run(q.submit({ batch: null, ggtt: true, flushTlb: false })),
    /was ended/,
  );
});

/** A batch in the GGTT. */
async function batchOf(w, words) {
  const b = w.c.vram.take(2 * PAGE, PAGE, "a batch");
  w.c.vram.clear(b);
  w.c.vram.words(b).set(words);
  w.c.regs.post();
  const at = w.c.ggtt.map(
    [{ at: b.at, size: b.size, system: false }],
    "cached",
    "a batch",
  );
  await w.m.run(w.c.ggtt.settled());
  return at.at;
}

test("one that hangs is banned, and the others go on", async () => {
  const w = await ready();
  const { m, g, c } = w;
  const e = w.engines[1];
  const free = c.vram.free;
  const at = await batchOf(w, [HANG, 0, 0, 0, 0, 0x05000000]);
  const o = { priority: 2, user: true };
  const [bad, good] = [
    await m.run(g.open(e, null, o)),
    await m.run(g.open(e, null, o)),
  ];
  const why = [];
  bad.onBanned = (s) => why.push(s);
  const nothing = { batch: null, ggtt: true, flushTlb: false };
  await m.run(bad.submit(nothing));
  const began = m.now;
  const results = Promise.allSettled([
    bad.submit({ ...nothing, batch: at }),
    bad.submit(nothing),
    good.submit(nothing),
  ]);
  const [a, b, third] = await m.run(results);
  same(
    "both of its are rejected",
    [a.status, b.status],
    ["rejected", "rejected"],
  );
  check("why", /hung/.test(a.reason.message), a.reason.message);
  same("the other's is done", third.status, "fulfilled");
  check(
    "after 5 s",
    m.now - began > 5000 && m.now - began < 5100,
    `${m.now - began}`,
  );
  same("it's told once", why.length, 1);
  same("GuC reset the engine once", w.engineResets, 1);
  check(
    "the log says how it was",
    w.said(/a job hung/) && w.said(/bcs0 \(bus master on\)/),
  );
  same("the GPU isn't lost", g.lost, null);
  await m.run(good.submit(nothing));
  await throws("nothing more of its", () => m.run(bad.submit(nothing)), /hung/);
  await m.run(Promise.all([bad.end(), good.end()]));
  same("its memory comes back", c.vram.free, free - 2 * PAGE);
});

test("a job that nobody begins", async () => {
  const w = await world();
  w.engine("bcs8").run = () => {};
  await throws(
    "the first step of all says so",
    () => w.m.run(w.D.selftest.emptyJobs(w.g)),
    /bcs8, the driver's own: a job wasn't begun in 5000 ms/,
  );
  check("and how it was", w.said(/Begun 0, done 0 of 1/));
});

test("GuC resets the engine under one that doesn't let go", async () => {
  const w = await ready();
  const { m, g } = w;
  w.preempts = true;
  const e = w.engines[1];
  const o = { priority: 2, user: true };
  const [bad, good] = [
    await m.run(g.open(e, null, o)),
    await m.run(g.open(e, null, o)),
  ];
  const at = await batchOf(w, [HANG, 0, 0, 0, 0, 0x05000000]);
  const job = { batch: null, ggtt: true, flushTlb: false };
  const began = m.now;
  const [a, b] = await m.run(
    Promise.allSettled([bad.submit({ ...job, batch: at }), good.submit(job)]),
  );
  same(
    "one is banned, the other's is done",
    [a.status, b.status],
    ["rejected", "fulfilled"],
  );
  check("sooner than after 5 s", m.now - began < 1000, `${m.now - began}`);
});

test("one that others only keep waiting isn't", async () => {
  const w = await ready();
  const { m, g } = w;
  const e = w.engines[1];
  const q = await m.run(g.open(e, null, { priority: 2, user: true }));
  const at = await batchOf(w, [HANG, 0, 0, 0, 0, 0x05000000]);
  const p = q.submit({ batch: at, ggtt: true, flushTlb: false });
  let state = "runs";
  p.then(
    () => (state = "done"),
    () => (state = "banned"),
  );
  // It's taken off and put back, and its clock goes on: a tenth of the time.
  const { state: image, numbers } = q.context;
  await m.pass(1);
  const from = numbers[4];
  for (let i = 0; i < 200; i++) {
    await m.pass(100);
    image[0x23] = from + (i + 1) * 0.01 * w.c.topology.clockHz;
  }
  same("after 20 s, of which it had 2", state, "runs");
  for (let i = 200; i < 700; i++) {
    await m.pass(100);
    image[0x23] = from + (i + 1) * 0.01 * w.c.topology.clockHz;
  }
  same("but not for ever", state, "banned");
});

test("an address that leads nowhere", async () => {
  const w = await ready();
  const { D, m, g, c } = w;
  const space = D.space.openSpace(c, { asid: 9, scratch: false });
  const o = { priority: 2, user: true };
  const q = await m.run(g.open(w.engines[0], space, o));
  await throws(
    "it's rejected",
    () => m.run(q.submit({ batch: 0x5000, ggtt: false, flushTlb: false })),
    /led nowhere/,
  );
  check("at once", w.said(/banned: an address led nowhere/));
  same("nobody else minds", g.lost, null);
});

test("what's the driver's own loses the GPU", async () => {
  const w = await ready();
  const { m, g, c } = w;
  const e = w.engines[1];
  const q = await m.run(g.open(e, null, { priority: 0, user: false }));
  const at = await batchOf(w, [HANG, 0, 0, 0, 0, 0x05000000]);
  const told = [];
  w.guc.onLost = (why) => told.push(why);
  const other = q.submit.bind(q);
  await throws(
    "a hang",
    () => m.run(other({ batch: at, ggtt: true, flushTlb: false })),
    /the driver's own: a job hung/,
  );
  check("it's lost", /hung/.test(g.lost));
  same("GuC's is told", told.length, 1);
  same("GuC is closed", w.guc.closed, g.lost);
  same("it's off the bus", w.card.command & 4, 0);
  check(
    "the GT was reset",
    w.card.writes.some(([a, v]) => a === 0x941c && v === 1),
  );
  await throws(
    "nothing after",
    () => m.run(g.open(e, null, { priority: 2, user: true })),
    /hung/,
  );
  await throws(
    "nor a copy",
    () => m.run(g.copier.fill({ at: 0x1000000, size: PAGE, system: false }, 0)),
    /hung/,
  );
  const free = c.vram.free;
  g.retire([{ at: 0, size: PAGE, what: "a table" }]);
  await m.run(q.end());
  await m.pass(100);
  same("what it had stays taken", c.vram.free, free);
  g.giveUp("again");
  same("it's lost once", told.length, 1);
});

test("GuC that doesn't stop, or a TLB that doesn't forget", async () => {
  let w = await ready();
  const o = { priority: 2, user: true };
  let q = await w.m.run(w.g.open(w.engines[1], null, o));
  w.guc.neverStops = true;
  await w.m.run(q.end());
  check("no answer to a stop", /doesn't stop/.test(w.g.lost), `${w.g.lost}`);

  w = await ready();
  const { D, c, m, g } = w;
  const s = D.space.openSpace(c, { asid: 3, scratch: false });
  q = await m.run(g.open(w.engines[1], s, o));
  await m.run(q.end());
  const free = c.vram.free;
  w.guc.neverForgets = true;
  g.retire(s.end());
  await m.pass(5000);
  check("no answer of the TLB's", /doesn't forget/.test(g.lost), `${g.lost}`);
  same("and the tables stay taken", c.vram.free, free);
});

test("what the TLB still has of the GGTT, and a loss in the middle of an end", async () => {
  const w = await ready();
  const { m, g, c } = w;
  const o = { priority: 2, user: true };
  // It has read ahead, wherever a new context may be: the scratch page.
  await m.pass(20);
  const { invalidate } = w.guc;
  w.guc.invalidate = async function (what) {
    await m.sleep(3);
    return invalidate.call(this, what);
  };
  for (let page = 0x800; page < 0x4000; page++) w.card.memory.ggtt(page, "GuC");
  const q = await m.run(g.open(w.engines[1], null, o));
  await m.run(q.submit({ batch: null, ggtt: true, flushTlb: false }));
  // It's stopped, and the GPU is lost before the TLB has said so.
  const free = c.vram.free;
  const ended = q.end();
  await m.pass(1);
  g.giveUp("in the middle");
  await m.run(ended);
  await m.pass(100);
  same("its memory stays taken", c.vram.free, free);
});

test("giving up in the middle, without waiting", async () => {
  const w = await ready();
  const { m, g } = w;
  w.slow = 50;
  const q = await m.run(
    g.open(w.engines[0], null, { priority: 2, user: true }),
  );
  const all = [1, 2, 3].map(() =>
    q.submit({ batch: null, ggtt: true, flushTlb: false }),
  );
  const ended = Promise.allSettled(all);
  await m.pass(1);
  m.atOnce(() => g.giveUp("the power goes"));
  same(
    "everybody hears",
    (await m.run(ended)).map((r) => r.reason?.message),
    Array(3).fill("the power goes"),
  );
  const seen = m.card.writes.length;
  await m.pass(1000);
  same("and nothing's written after", m.card.writes.length, seen);
});

test("a card that's gone", async () => {
  const w = await ready();
  const { m, g } = w;
  const q = await m.run(
    g.open(w.engines[0], null, { priority: 2, user: true }),
  );
  w.card.isGone = true;
  q.context.numbers.fill(0xffffffff);
  const p = q.submit({ batch: null, ggtt: true, flushTlb: false });
  await throws("it's noticed", () => m.run(p));
  check("and it's lost", g.lost !== null, `${g.lost}`);
});

test("numbers that begin again", async () => {
  const w = await ready();
  const { m, g } = w;
  const q = await m.run(
    g.open(w.engines[1], null, { priority: 2, user: true }),
  );
  // (As after four billion jobs.)
  q.last = q.finished = 0xfffffffd;
  q.context.numbers[0] = q.context.numbers[2] = 0xfffffffd;
  w.c.regs.post();
  const job = { batch: null, ggtt: true, flushTlb: false };
  await m.run(Promise.all(Array.from({ length: 8 }, () => q.submit(job))));
  same("5 after 2^32", q.context.numbers[0], 5);
  same("nobody minds", g.lost, null);
});

// --------------------------------------------------------------------- copies

let seed = 12345;
const random = (n) => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return Math.floor((seed / 2 ** 32) * n);
};

/** Memory in pieces of `most` pages at the most, of both kinds, and what's in it. */
function scattered(w, most) {
  const { m, c } = w;
  const { memory } = w.card;
  const make = (kind, pages) => {
    const pieces = [];
    for (let left = pages; left > 0;) {
      const n = Math.min(left, 1 + random(most));
      const size = n * PAGE;
      const at =
        kind === "system"
          ? m.dmaAlloc(size).phys
          : c.vram.take(size, PAGE, "a test's").at;
      if (kind === "vram") c.vram.take(PAGE, PAGE, "between");
      pieces.push({ at, size, system: kind === "system" });
      left -= n;
    }
    // (Not in their order.)
    if (random(2)) pieces.reverse();
    return { kind, pieces, size: pages * PAGE };
  };
  const get = (b) =>
    Buffer.concat(
      b.pieces.map((p) =>
        p.system
          ? Buffer.from(m.memory(p.at, p.size))
          : Buffer.from(memory.gpu.subarray(p.at, p.at + p.size)),
      ),
    );
  const put = (b, bytes) => {
    let off = 0;
    for (const p of b.pieces) {
      const part = bytes.subarray(off, off + p.size);
      if (p.system) m.memory(p.at, p.size).set(part);
      else
        for (const a of [memory.gpu, memory.cpu, memory.shown])
          a.set(part, p.at);
      off += p.size;
    }
  };
  const noise = (n) => {
    const all = Buffer.alloc(n);
    for (let i = 0; i < n; i++) all[i] = random(256);
    return all;
  };
  return { make, get, put, noise };
}

test("copies between scattered pages, against a model", async () => {
  const w = await ready();
  const { m, copier } = w;
  const { make, get, put, noise } = scattered(w, 5);
  for (let i = 0; i < 60; i++) {
    const kinds = ["system", "vram"];
    const [a, b] = [
      make(kinds[random(2)], 4 + random(30)),
      make(kinds[random(2)], 4 + random(30)),
    ];
    const [x, y] = [noise(a.size), noise(b.size)];
    put(a, x);
    put(b, y);
    const width = 1 + random(9000);
    const stride = width + random(3000);
    const toStride = width + random(3000);
    const offset = random(5000);
    const toOffset = random(5000);
    const fit = (size, off, s) => Math.floor((size - off - width) / s) + 1;
    const height = Math.min(
      1 + random(40),
      fit(a.size, offset, stride),
      fit(b.size, toOffset, toStride),
    );
    if (height < 1) continue;
    await m.run(
      copier.rows(
        { pieces: a.pieces, offset, stride },
        { pieces: b.pieces, offset: toOffset, stride: toStride },
        width,
        height,
      ),
    );
    const right = Buffer.from(y);
    for (let r = 0; r < height; r++)
      x.copy(
        right,
        toOffset + r * toStride,
        offset + r * stride,
        offset + r * stride + width,
      );
    check(
      `rows ${i}: ${width}x${height}, ${stride} to ${toStride}, ${a.kind} to ${b.kind}`,
      get(b).equals(right),
    );
    check("the source is as it was", get(a).equals(x));
  }
  // A window shows something else each time: its engine's TLB is told.
  const { flushes } = w.engine("bcs8");
  const [one, two] = [make("system", 1), make("system", 1)];
  await m.run(copier.copy(one.pieces, two.pieces));
  same("the TLB is told before", w.engine("bcs8").flushes, flushes + 1);
  // Whole buffers, bigger than a window, many at once.
  const [from, to] = [make("vram", 10000), make("system", 10000)];
  const bytes = Buffer.alloc(from.size);
  for (let i = 0; i < from.size; i += 4)
    bytes.writeUInt32LE((i * 2654435761) >>> 0, i);
  put(from, bytes);
  await m.run(
    Promise.all([
      copier.copy(from.pieces, to.pieces),
      ...Array.from({ length: 8 }, (_, i) => {
        const p = make("system", 3);
        return copier.fill(p.pieces[0], i);
      }),
    ]),
  );
  check("40 MB of them", get(to).equals(bytes));
  same("no window's left bound", copier.space.find(2 * 1024 * MIB), null);
  await throws(
    "not whole pages",
    () => m.run(copier.fill({ at: 0x100, size: PAGE, system: false }, 0)),
    /whole pages/,
    RangeError,
  );
  await throws(
    "into less",
    () => m.run(copier.copy(from.pieces, to.pieces.slice(1))),
    /less/,
    RangeError,
  );
  await throws(
    "past the end",
    () =>
      m.run(
        copier.rows(
          { pieces: from.pieces, offset: from.size - 10, stride: 100 },
          { pieces: to.pieces, offset: 0, stride: 100 },
          20,
          1,
        ),
      ),
    /past/,
    RangeError,
  );
  same("and it's all still there", w.g.lost, null);
});

// (A buffer that's written is one row, as wide as it is. A field of
// MEM_COPY's has 16 bits, and a window of the machine's memory 32 MiB.)
test("rows wider than a command has room for, against a model", async () => {
  const w = await ready();
  const { m, copier } = w;
  const { make, get, put, noise } = scattered(w, 3000);
  const K = 65536;
  let odd = 0;
  for (const [width, height = 1, more = 0] of [
    // What there's room for, and just not.
    ...[K - 1, K, K + 1, K + 4, K - PAGE, K + PAGE].map((n) => [n]),
    ...[
      [K, 3],
      [K - 1, 5, 1],
      [K - 1, 5, 2],
      [70001, 7, 11],
      [200, 9, 70000],
    ],
    ...[235520, 5009472, 20 * MIB, 40 * MIB + 12].map((n) => [n]),
    ...Array.from({ length: 12 }, () => [
      1 + random(400000),
      1 + random(4),
      random(2) * random(100000),
    ]),
  ])
    for (const [from, to] of [
      ["system", "vram"],
      ["vram", "system"],
      ["vram", "vram"],
    ]) {
      const [stride, toStride] = [width + more, width + random(more + 1)];
      // Wherever they begin, or where a buffer's do that is written.
      const [offset, toOffset] =
        odd++ % 2 === 0
          ? [random(9000), random(9000)]
          : [64 * random(200), 4 * random(3000)];
      const pages = (off, s) => Math.ceil((off + s * height) / PAGE);
      const [a, b] = [
        make(from, pages(offset, stride)),
        make(to, pages(toOffset, toStride)),
      ];
      const [x, y] = [noise(a.size), noise(b.size)];
      put(a, x);
      put(b, y);
      await m.run(
        copier.rows(
          { pieces: a.pieces, offset, stride },
          { pieces: b.pieces, offset: toOffset, stride: toStride },
          width,
          height,
        ),
      );
      for (let r = 0; r < height; r++)
        x.copy(
          y,
          toOffset + r * toStride,
          offset + r * stride,
          offset + r * stride + width,
        );
      check(
        `${width}x${height}, ${stride} to ${toStride}, ${from} to ${to}`,
        get(b).equals(y),
      );
    }
  same("no window's left bound", copier.space.find(2 * 1024 * MIB), null);
  same("nobody minds", w.g.lost, null);
});

test("what a program compressed is read as it was", async () => {
  const w = await ready();
  const { m, copier, c } = w;
  const [a, b] = [1, 2].map(() => c.vram.take(4 * PAGE, PAGE, "a program's"));
  const piece = (x) => ({ at: x.at, size: x.size, system: false });
  c.vram.words(a).fill(0x12345678);
  c.regs.post();
  w.card.memory.compress(a.at + PAGE);
  await m.run(copier.copy([piece(a)], [piece(b)], true));
  check(
    "all of it",
    c.vram.words(b).every((v) => v === 0x12345678),
  );
  await m.run(copier.fill(piece(a), 0));
  same("a fill ends that", w.card.memory.compressed.size, 0);
});

// ------------------------------------------------------- the layer for others

/** A client of it, with all it's told. */
async function client(w) {
  const { D, m, g } = w;
  w.gone = D.native.serveNative(g);
  await m.pass(1);
  const [gpu] = await m.run(D.gpus());
  same(
    "what agent 0 says",
    [gpu.kind, gpu.screen, gpu.pci],
    ["xe", false, "0000:0c:00.0"],
  );
  const n = await m.run(D.openNative(gpu));
  n.told = [];
  n.banned = [];
  n.onLost = (why) => n.told.push(why);
  n.onBanned = (q, why) => n.banned.push([q, why]);
  /** One that says so by a promise. */
  n.wait = (f) =>
    new Promise(
      (ok, no) => (n.last = f((e) => (e === null ? ok() : no(new Error(e))))),
    );
  return n;
}
const usual = { instance: 0, priority: 2, noStateCacheFix: false };

test("a program's drawing: memory, addresses, jobs", async () => {
  const w = await ready();
  const { m, c } = w;
  const n = await client(w);
  const f = n.facts;
  same(
    "facts",
    [f.device, f.gmdid, f.submission, f.engines],
    [
      0xe20b,
      0x05004000,
      [1, 38, 1],
      [
        { kind: 0, instance: 0 },
        { kind: 1, instance: 0 },
        { kind: 4, instance: 0 },
      ],
    ],
  );
  check(
    "video memory",
    f.vram.total > 11 * 1024 * MIB && f.vram.total < 12 * 1024 * MIB,
  );
  const free = c.vram.free;
  // Somebody else's was there before.
  const before = await m.run(n.make(3 * MIB, "vram"));
  for (const { phys, length } of before.ranges)
    for (const x of ["gpu", "cpu", "shown"])
      w.card.memory[x].fill(
        0xee,
        phys - w.card.bar2,
        phys - w.card.bar2 + length,
      );
  await m.run(n.wait((d) => (n.free(before.buffer, d), 0)));

  const space = n.space(false);
  const code = await m.run(n.make(8 * PAGE, "system"));
  const data = await m.run(n.make(3 * MIB, "vram"));
  same("where that was", data.ranges, before.ranges);
  same(
    "where it is",
    data.ranges.reduce((s, r) => s + r.length, 0),
    3 * MIB,
  );
  const at = data.ranges[0].phys - w.card.bar2;
  check(
    "it's cleared",
    !w.card.memory.gpu.subarray(at, at + 3 * MIB).some((b) => b !== 0),
  );
  same("in use", await m.run(n.used()), 3 * MIB);
  const page = m.memory(code.ranges[0].phys, code.ranges[0].length);
  same(
    "the machine's is, too",
    page.some((b) => b !== 0),
    false,
  );
  const batch = (off, words) =>
    page.set(
      new Uint8Array(Uint32Array.from([...words, 0x05000000]).buffer),
      off,
    );
  // Each kind writes a word where the buffer is bound.
  const va = 0x100000000;
  batch(0, [0x7a000004, 0x104000, 0x40, 1, 0x1111, 0]);
  batch(PAGE, [0x7a000004, 0x104000, 0x80, 1, 0x2222, 0]);
  batch(2 * PAGE, [0x13004003, 0xc0, 1, 0x3333, 0]);

  const all = [];
  const bound = n.bind(
    space,
    [
      {
        va: 0x10000,
        size: 8 * PAGE,
        pat: 0,
        write: false,
        what: { buffer: code.buffer, offset: 0 },
      },
      {
        va,
        size: 3 * MIB,
        pat: 1,
        write: true,
        what: { buffer: data.buffer, offset: 0 },
      },
    ],
    [],
    (e) => all.push(["bind", e]),
  );
  const queues = [0, 4, 1].map((kind) => n.queue(space, kind, usual));
  queues.forEach((q, i) =>
    n.run(q, 0x10000 + i * PAGE, [bound], (e) => all.push([i, e])),
  );
  await m.pass(20);
  same(
    "all are done",
    all.map(([k, e]) => [k, e]).sort(),
    [
      [0, null],
      [1, null],
      [2, null],
      ["bind", null],
    ].sort(),
  );
  same(
    "and wrote it",
    [0x40, 0x80, 0xc0].map(
      (o) => w.card.memory.gpu[at + o] + 256 * w.card.memory.gpu[at + o + 1],
    ),
    [0x1111, 0x2222, 0x3333],
  );

  // The rows of a picture, to the machine's memory.
  const shown = await m.run(n.make(PAGE, "system"));
  await m.run(
    n.wait((d) =>
      n.copy(
        data.buffer,
        shown.buffer,
        {
          offset: 0,
          stride: 0x40,
          toOffset: 0x100,
          toStride: 0x10,
          width: 4,
          height: 4,
          pat: 12,
        },
        [],
        d,
      ),
    ),
  );
  const got = new Uint32Array(
    m.memory(shown.ranges[0].phys, PAGE).slice(0x100, 0x140).buffer,
  );
  same(
    "rows",
    [0, 4, 8, 12].map((i) => got[i]),
    [0, 0x1111, 0x2222, 0x3333],
  );

  // It's freed while it's bound: whoever uses it after that is banned.
  const told = w.guc.invalidations;
  await m.run(n.wait((d) => (n.free(data.buffer, d), 0)));
  check("the TLB was asked", w.guc.invalidations > told);
  same("nothing's in use", await m.run(n.used()), 0);
  await throws(
    "a batch that writes there",
    () => m.run(n.wait((d) => n.run(queues[0], 0x10000, [], d))),
    /led nowhere/,
  );
  same(
    "its queue is banned",
    n.banned.map(([q]) => q),
    [queues[0]],
  );
  await m.run(n.wait((d) => n.run(queues[2], null, [], d)));

  n.close();
  await m.pass(50);
  same("all comes back", [c.vram.free, w.guc.contexts.size], [free, 1]);
  same("it isn't lost", [w.g.lost, n.told], [null, []]);
});

test("binds: all or none, in their order, and what was there before", async () => {
  const w = await ready();
  const { m } = w;
  const n = await client(w);
  const s = n.space(true);
  const [a, b] = [
    await m.run(n.make(4 * MIB, "vram")),
    await m.run(n.make(MIB, "vram")),
  ];
  const to = (x, va, size, offset = 0, more = {}) => ({
    va,
    size,
    pat: 2,
    write: true,
    what: { buffer: x.buffer, offset },
    ...more,
  });
  const none = (va, size) => ({ va, size, pat: 0, write: false, what: "none" });
  const bind = (...all) => m.run(n.wait((d) => n.bind(s, all, [], d)));
  const engine = w.engine("bcs0");
  const q = n.queue(s, 1, usual);
  const code = await m.run(n.make(4 * PAGE, "system"));
  const put = (v) =>
    m
      .memory(code.ranges[0].phys, PAGE)
      .set(
        new Uint8Array(Uint32Array.from([0x13004002, ...v, 0x05000000]).buffer),
      );
  const base = (x) => x.ranges[0].phys - w.card.bar2;
  const word = (x, off) =>
    new Uint32Array(
      w.card.memory.gpu.slice(base(x) + off, base(x) + off + 4).buffer,
    )[0];
  const write = async (va, v) => {
    put([va % 2 ** 32, Math.floor(va / 2 ** 32), v]);
    await m.run(n.wait((d) => n.run(q, 0x7000000, [], d)));
  };
  await bind(to(code, 0x7000000, 4 * PAGE));
  const va = 0x40000000;
  // What isn't bound reads as 0, and swallows what's written.
  await write(va, 1);
  let flushes = engine.flushes;
  await bind(to(a, va, 4 * MIB));
  await write(va + 8, 2);
  same("a new one", word(a, 8), 2);
  same(
    "the engine was told, where nothing was before",
    engine.flushes,
    flushes + 1,
  );
  await write(va + 16, 3);
  same("but once", engine.flushes, flushes + 1);
  // Another in the middle of it: the TLB forgets what was there.
  const asked = w.guc.invalidations;
  await bind(to(b, va + 2 * MIB + PAGE, 8 * PAGE, 4 * PAGE));
  check("GuC was asked for that", w.guc.invalidations > asked);
  await write(va + 2 * MIB + PAGE + 8, 4);
  await write(va + 2 * MIB + 8, 5);
  await write(va + 2 * MIB + 9 * PAGE, 6);
  same(
    "each where it's bound",
    [word(b, 4 * PAGE + 8), word(a, 2 * MIB + 8), word(a, 2 * MIB + 9 * PAGE)],
    [4, 5, 6],
  );

  // One of three that can't be: none of them is.
  const bad = [
    [to(b, va, PAGE, 0, { pat: 17 }), /PAT 17/],
    [to(b, va, PAGE, MIB), /isn't in a buffer/],
    [to(b, va + 1, PAGE), /no addresses/],
    [to(b, 2 ** 48 - PAGE, 2 * PAGE), /no addresses/],
  ];
  for (const [x, why] of bad)
    await throws("one that can't be", () => bind(none(va, 4 * MIB), x), why);
  await write(va + 24, 7);
  same("it's as it was", word(a, 24), 7);

  // No memory for a table, in the middle: what was done is undone.
  const { vram } = w.c;
  const take = vram.take;
  let left = 2;
  vram.take = (size, align, what) => {
    if (/page tables/.test(what) && left-- <= 0)
      throw new RangeError("no video memory");
    return take(size, align, what);
  };
  await throws(
    "no memory for tables",
    () =>
      bind(
        none(va, PAGE),
        to(b, va + 4 * PAGE, PAGE),
        to(b, 0x500000000, PAGE),
        to(b, 0x9900000000, PAGE),
      ),
    /no video memory/,
  );
  vram.take = take;
  await write(va + 40, 8);
  await write(va + 4 * PAGE, 9);
  same("what was there is", [word(a, 40), word(a, 4 * PAGE)], [8, 9]);
  same("nothing's lost", w.g.lost, null);

  // Null, and nothing.
  await bind({ va, size: 2 * MIB, pat: 0, write: false, what: "null" });
  await write(va + 32, 10);
  same("nowhere", word(a, 32), 0);
  await bind(none(va, 4 * MIB));

  // Jobs wait for what they're to wait for, though it was said before.
  w.slow = 3;
  const order = [];
  const slow = n.run(q, null, [], () => order.push("job"));
  const t = n.bind(s, [to(a, va, PAGE)], [slow], () => order.push("bind"));
  n.run(q, null, [t], () => order.push("after"));
  n.run(q, null, [], () => order.push("last"));
  await m.pass(200);
  same("in turn", order, ["job", "bind", "after", "last"]);
});

test("clients that end, or say what makes no sense", async () => {
  const w = await ready();
  const { D, m, c } = w;
  const n = await client(w);
  const free = c.vram.free;
  const [gpu] = await m.run(D.gpus());
  const two = await m.run(D.openNative(gpu));
  const why = [];
  two.onLost = (x) => why.push(x);
  const s = two.space(false);
  await m.run(two.make(MIB, "vram"));
  two.queue(s, 0, usual);
  two.queue(s, 2, usual);
  const errors = [];
  two.run(77, null, [], (e) => errors.push(e));
  await m.pass(50);
  same("it's let go of", why, ["no queue 77"]);
  same("and hears of its job", errors, ["no queue 77"]);
  same("nothing of its is left", c.vram.free, free);
  same("the other isn't told", n.told, []);

  // Its agent ends, with all it had; nobody says so.
  const three = await m.run(D.openNative(gpu));
  const space = three.space(true);
  await m.run(three.make(8 * MIB, "vram"));
  three.queue(space, 0, usual);
  await m.pass(10);
  check("it has something", c.vram.free < free);
  m.dead.add(1);
  await m.pass(2000);
  same("it's cleaned up after", c.vram.free, free);
  m.dead.delete(1);
});

test("the GPU is lost: clients hear it, and it's off the bus by then", async () => {
  const w = await ready();
  const { m, g } = w;
  const n = await client(w);
  const s = n.space(false);
  const q = n.queue(s, 0, usual);
  const mine = await m.run(n.make(PAGE, "vram"));
  w.slow = 100;
  const errors = [];
  n.run(q, null, [], (e) => errors.push(e));
  await m.pass(5);
  // (As arc.ts does it, whoever says so first.)
  const { onLost } = w.guc;
  w.guc.onLost = (why) => {
    onLost(why);
    w.gone(why);
  };
  n.onLost = (why) => n.told.push([why, w.card.command & 4]);
  m.atOnce(() => g.giveUp("GuC crashed"));
  await m.pass(5);
  same("it's told, and after that", n.told, [["GuC crashed", 0]]);
  same("the job is", errors, ["GuC crashed"]);
  await throws("nothing after", () => m.run(n.make(PAGE, "vram")), /crashed/);
  n.free(mine.buffer, (e) => errors.push(e));
  await m.pass(1);
  same("nor waits for ever", errors.length, 2);
  same("agent 0 has none", (await m.run(w.D.gpus())).length, 0);
});

// ------------------------------------------------------------------ all of them

for (const [name, f] of cases) {
  if (!name.includes(FILTER)) continue;
  label = name;
  worlds.length = 0;
  const began = Date.now();
  try {
    await f();
  } catch (e) {
    check(`it threw ${e.stack}`, false);
  }
  for (const w of worlds) {
    same("nothing the simulator minds", w.m.wrong.slice(0, 5), []);
    same("and what was expected came", w.m.missing(), []);
  }
  if (VERBOSE) console.log(`---- ${name}: ${Date.now() - began} ms`);
}
fs.rmSync(dir, { recursive: true });
console.log(
  failures === 0
    ? `the engines are fine (${checks} checks)`
    : `${failures} of ${checks} checks failed`,
);
process.exit(failures === 0 ? 0 : 1);
