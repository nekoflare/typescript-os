// The native GPU on the host: virtio-gpu's driver (drivers/virtio-gpu/virtio-gpu.ts
// and virtio-gpu-3d.ts), the layer through which others draw with it
// (src/gpu/), and programs' way to it (posix/gpu.ts, posix/drm.ts), against a
// simulated device behind real virtqueues. Each runs in an agent of its own,
// simulated too: the kernel's code is bundled by esbuild with what's below it
// replaced by what's here, and loaded once for each. The device checks what
// it's told against a model: resources and contexts have to be there, what's
// read has to be what was sent, memory has to be still lent, a command's
// request may not change while the device has it; and it answers late, with
// fences out of order. Time is virtual. Some cases first, then random
// drawing by programs and apps that come, go and are killed. Agent 0's
// display (src/display.ts) is there too, with a framebuffer that's a note.
//
//   node tests/gputest.mjs [SEED] [ROUNDS] [-v]     (from kernel/; -v prints what the kernel prints)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";

const VERBOSE = process.argv.includes("-v");
const numbers = process.argv.slice(2).filter((a) => a !== "-v");
const seed = Number(numbers[0] ?? 1);
const ROUNDS = Number(numbers[1] ?? 16000);

let failures = 0;
let checks = 0;
let label = "";
function fail(what) {
  if (++failures <= 40) console.log(`FAIL: ${label}: ${what}`);
}
function check(what, ok, detail = "") {
  checks++;
  if (!ok) fail(`${what}${detail === "" ? "" : ` (${detail})`}`);
}

let state = seed >>> 0 || 1;
/** 0 to n - 1. */
function random(n) {
  state ^= state << 13;
  state >>>= 0;
  state ^= state >>> 17;
  state ^= state << 5;
  state >>>= 0;
  return state % n;
}

// ---------------------------------------------------------------- the kernel

const PAGE = 4096;
const T = (globalThis.__gputest = { machine: null, agent: 0 });
const contents = {
  "jsos:intrinsics": `
    const { machine: M, agent: me } = globalThis.__gputest;
    export const print = (s) => M.print(s);
    export const timeNow = () => M.now;
    export const machineInfo = () => ({ memory: M.memory });
    export const agentAlive = (n) => M.agents.get(n)?.alive === true;
    export const dmaAlloc = (bytes, _low, shared) => M.dmaAlloc(bytes, shared);
    export const fbPanicKick = (avail, size, head) => {
      if (avail === undefined) M.kicks = [];
      else if (M.kicks.length === 4) return false;
      else M.kicks.push({ avail, size, head });
      return true;
    };
    export const fbSetMode = (address, width, height) => {
      M.screen = { address, width, height };
      return true;
    };
    export const fbAddress = () => M.screen?.address ?? 0;
    export const fbWidth = () => M.screen?.width ?? 0, fbScreenWidth = fbWidth;
    export const fbHeight = () => M.screen?.height ?? 0, fbScreenHeight = fbHeight;
    export const fbScale = () => 100;
    export const fbEdid = () => undefined, fbHardwareCursor = (on) => void (M.hardwareCursor = on);
    export const asm = { volatile() {} };`,
  "@/globals": `
    const { machine: M, agent: me } = globalThis.__gputest;
    export const queueMicrotask = globalThis.queueMicrotask;
    export const setInterval = (f, ms) => M.every(me, f, ms);
    export const clearInterval = (n) => M.never(n);
    export const onPeer = (f) => void M.agents.get(me).peers.push(f);
    export const postPeer = (to, kind, m) => M.post(me, to, kind, m);
    export const awaitPeer = (...a) => M.awaitPeer(me, ...a);`,
  "@/clone": `export const deserialize = (x) => x;`,
  // (The tests have the driver's adapter itself, too.)
  "@/display-adapter": `
    import * as display from "./src/display-adapter";
    export * from "./src/display-adapter";
    const { machine: M } = globalThis.__gputest;
    export const registerDisplayAdapter = (a, ...more) => {
      M.display = a;
      display.registerDisplayAdapter(a, ...more);
    };`,
  "./fb": `
    export const ARROW = { pixels: new Uint32Array(4).fill(0xff000000), width: 2, height: 2, hotX: 0, hotY: 0 };
    export const refreshScreen = () => {}, screen = () => null;
    export const setDisplayHooks = (h) => {
      h.cursor?.(undefined);
      h.pointer?.(100, 100);
    };`,
  "./input": `export const clampPointer = () => {};`,
  "./hw/driver-agent": `export const bootScreen = () => null;`,
  "@/hw/device": `
    export class Device {}
    export const addDevice = (_parent, d) => d;
    export const memoryOwner = () => null, root = new Device();
    export const removeDevice = () => {};`,
  "@/hw/wait": `
    const { machine: M, agent: me } = globalThis.__gputest;
    export const sleep = (ms) => new Promise((r) => M.at(ms, r, me));`,
  "@/hw/irq/irq": `export const interruptsRunning = () => true;`,
  "@/hw/pci/pci": `
    export const address = () => "0000:00:01.0";
    export const COMMAND_BUS_MASTER = 4;
    export const pciCommand = (f, set, clear = 0) => void (f.command = (f.command | set) & ~clear);`,
  "@/hw/virtio/mmio": `
    export const VIRTIO_MMIO_MATCHES = [], virtioMmioId = () => 0;
    export class VirtioMmio {}`,
  "@/hw/virtio/pci": `
    import { Features, Virtqueue } from "@/hw/virtio/virtio";
    const { machine: M } = globalThis.__gputest;
    export const virtioPciIds = () => [];
    export const virtioPci = () => M.device.transport(Features, Virtqueue);`,
  "./calls": `
    import { EBADF, fail } from "./src/posix/errno";
    export const fileOf = (t, fd) => t.fds[fd] ?? fail(EBADF);
    export const newFd = (t, f) => t.fds.push(f.ref()) - 1;`,
};
const shims = {
  name: "shims",
  setup(b) {
    b.onResolve({ filter: /^(jsos:|@\/|\.\/calls$)/ }, (a) =>
      a.path in contents ? { path: a.path, namespace: "shim" } : undefined,
    );
    b.onResolve({ filter: /^\.\.\/calls$/ }, () => ({
      path: "./calls",
      namespace: "shim",
    }));
    b.onResolve(
      { filter: /^\.\/(fb|input|hw\/device|hw\/driver-agent)$/ },
      (a) =>
        /\/src\/display(-adapter)?\.ts$/.test(a.importer)
          ? {
              path: a.path === "./hw/device" ? "@/hw/device" : a.path,
              namespace: "shim",
            }
          : undefined,
    );
    b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
      contents: contents[a.path],
      loader: "js",
      resolveDir: process.cwd(),
    }));
  },
};
const out = path.join(os.tmpdir(), `jsos-gputest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export { virtioGpuDriver } from "../drivers/virtio-gpu/virtio-gpu";
      export * as display from "./src/display";
      export * as adapters from "@/display-adapter";
      export * as framerate from "./src/framerate";
      export { becomeDriverAgent } from "./src/hw/link";
      export * as gpu from "./src/gpu/gpu";
      export * as protocol from "./src/gpu/protocol";
      export { GpuClient, gpus, openVirgl } from "./src/gpu/client";
      export { GpuRenderer } from "./src/posix/gpu";
      export { Drm, RENDER } from "./src/posix/drm";
      export { VirglCard } from "./src/posix/drm/virgl";
      export { Pool } from "./src/posix/pool";
      export { MemoryFile } from "./src/posix/vfs";
      export * as errno from "./src/posix/errno";
      export { iow, iowr } from "./src/posix/abi";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
  outfile: out,
  plugins: [shims],
  logLevel: "error",
});
process.on("exit", () => fs.rmSync(out, { force: true }));

// ---------------------------------------------------------------- the machine

const settle = () => new Promise((r) => setImmediate(r));
let loads = 0;

/** Agents, their mail, the clock and memory. */
class Machine {
  now = 1000;
  memory = 512 << 20;
  agents = new Map();
  timers = [];
  order = 0;
  nextAgent = 0;
  printed = [];
  dma = [];
  nextPhys = 0x100000;
  dmaLeft = 256 << 20;
  display = null;
  /** Agent 0's framebuffer (fbSetMode). */
  screen = null;
  /** What fb.c was told to do for the panic screen (fbPanicKick). */
  kicks = [];

  constructor(options = {}) {
    this.device = new Device(this, options);
  }
  /** An agent with the kernel's code; its number, and what that exports. */
  async load() {
    const id = this.nextAgent++;
    this.agents.set(id, { id, alive: true, mail: [], peers: [] });
    T.machine = this;
    T.agent = id;
    const k = await import(`${pathToFileURL(out)}?${loads++}`);
    return { id, k };
  }
  kill(id) {
    const a = this.agents.get(id);
    a.alive = false;
    a.mail = [];
    this.timers = this.timers.filter((t) => t.agent !== id);
  }
  print(s) {
    this.printed.push(s);
    if (VERBOSE) console.log(`  | ${s}`);
  }

  at(ms, f, agent = null) {
    const t = { at: this.now + ms, order: this.order++, f, agent };
    this.timers.push(t);
    return t;
  }
  every(agent, f, ms) {
    const n = ++this.order;
    const set = () => {
      const t = this.at(
        ms,
        () => {
          set();
          f();
        },
        agent,
      );
      t.interval = n;
    };
    set();
    return n;
  }
  never(n) {
    this.timers = this.timers.filter((t) => t.interval !== n);
  }

  post(from, to, kind, m) {
    const a = this.agents.get(to);
    if (a === undefined || !a.alive) return false;
    a.mail.push({ from, kind, data: structuredClone(m) });
    return true;
  }
  deliver(a, m) {
    for (const f of a.peers) f(m.from, m.kind, m.data);
  }
  awaitPeer(me, agent, until, take, done) {
    const mine = this.agents.get(me);
    const theirs = this.agents.get(agent);
    for (;;) {
      if (done()) return true;
      const i = mine.mail.findIndex((m) => m.from === agent);
      if (i >= 0) {
        const [m] = mine.mail.splice(i, 1);
        take(m.kind, m.data);
      } else if (theirs.alive && theirs.mail.length > 0)
        this.deliver(theirs, theirs.mail.shift());
      else {
        if (until === Infinity) throw new Error("it waits for ever");
        this.now = Math.max(this.now, until);
        return false;
      }
    }
  }
  /** The kernel panics: no TypeScript runs any more, and fb.c puts the chains it was told of in their queues. */
  async panic() {
    for (const id of this.agents.keys()) this.kill(id);
    for (const { avail, size, head } of this.kicks) {
      const b = this.bytes(avail, 4 + 2 * size);
      const idx = b[2] | (b[3] << 8);
      const at = 4 + 2 * (idx % size);
      [b[at], b[at + 1]] = [head & 0xff, head >> 8];
      [b[2], b[3]] = [(idx + 1) & 0xff, ((idx + 1) >> 8) & 0xff];
    }
    this.device.interrupt = () => {};
    this.device.work();
    await this.run(100);
  }
  /** Lets what can happen happen until `done()`, for `ms` at most: whether it was. */
  async run(ms = Infinity, done = () => false) {
    const end = this.now + ms;
    for (let i = 0; i < 1e6; i++) {
      await settle();
      if (done()) return true;
      const some = [...this.agents.values()].filter((a) => a.mail.length > 0);
      if (some.length > 0) {
        const a = some[random(some.length)];
        this.deliver(a, a.mail.shift());
        continue;
      }
      let next = null;
      for (const t of this.timers)
        if (
          next === null ||
          t.at < next.at ||
          (t.at === next.at && t.order < next.order)
        )
          next = t;
      if (next === null || next.at > end) {
        if (ms !== Infinity) this.now = end;
        return done();
      }
      this.timers.splice(this.timers.indexOf(next), 1);
      this.now = Math.max(this.now, next.at);
      next.f();
    }
    fail("it never comes to rest");
    return false;
  }

  dmaAlloc(bytes, shared) {
    const n = Math.ceil(bytes / PAGE) * PAGE;
    if (n > this.dmaLeft) return undefined;
    this.dmaLeft -= n;
    const b = shared ? new SharedArrayBuffer(n) : new ArrayBuffer(n);
    const phys = this.nextPhys;
    this.nextPhys += n + PAGE;
    this.dma.push({ phys, u8: new Uint8Array(b) });
    return { bytes: shared ? b : new Uint8Array(b), phys };
  }
  /** Memory by its physical address, as a device has it. */
  bytes(phys, length) {
    let [lo, hi] = [0, this.dma.length - 1];
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.dma[mid].phys <= phys) lo = mid;
      else hi = mid - 1;
    }
    const d = this.dma[lo];
    if (
      d !== undefined &&
      phys >= d.phys &&
      phys + length <= d.phys + d.u8.length
    )
      return d.u8.subarray(phys - d.phys, phys - d.phys + length);
    const p = this.pool;
    if (p !== undefined && phys >= p.memory.phys) {
      for (
        let f = Math.floor((phys - p.memory.phys) / PAGE);
        f * PAGE < phys - p.memory.phys + length;
        f++
      )
        if (!(p.refs[f] > 0))
          fail(`the device is at frame ${f}, which isn't lent any more`);
      return p.memory.bytes.subarray(
        phys - p.memory.phys,
        phys - p.memory.phys + length,
      );
    }
    fail(`no memory at 0x${phys.toString(16)} (${length} bytes)`);
    return new Uint8Array(length);
  }
}

// ---------------------------------------------------------------- the device

const F_VIRGL = 0;
const F_VERSION_1 = 32;
const MAGIC = 0x4c524756;
/** Commands that say themselves whether they're what was sent: magic, words, their sum. */
function commands(words) {
  const c = new Uint32Array(Math.max(3, words));
  c[0] = MAGIC;
  let sum = MAGIC;
  for (let i = 1; i < c.length - 1; i++)
    sum = (sum + (c[i] = random(2 ** 32))) >>> 0;
  c[c.length - 1] = sum;
  return c;
}

class Device {
  constructor(
    M,
    {
      virgl = true,
      size = 256,
      legacy = false,
      drawing = 5,
      dead = false,
      manual = false,
      window = [800, 600],
    } = {},
  ) {
    Object.assign(this, { M, virgl, size, legacy, drawing, dead, manual });
    /** The host's window's size, and whether it changed since the driver last asked. */
    this.window = window;
    this.event = false;
    /** A command that's refused, once. */
    this.refuse = 0;
    /** It doesn't reset any more. */
    this.stuck = false;
    this.queues = [];
    this.live = false;
    this.rings = 0;
    this.commands = 0;
    this.resources = new Map();
    this.contexts = new Map();
    this.cmdq = [];
    this.fenceq = [];
    this.has = new Map();
    this.shown = 0;
    /** What's on the scanout; and what of each resource was drawn when it was flushed there, by how many submissions there were. */
    this.scanout = 0;
    this.frames = [];
    this.submitted = 0;
    this.held = false;
    this.working = false;
  }

  transport(Features, Virtqueue) {
    const d = this;
    const offered = new Features([
      ...(this.virgl ? [F_VIRGL] : []),
      ...(this.legacy ? [] : [F_VERSION_1]),
    ]);
    const t = {
      offered,
      accepted: new Features(),
      legacy: this.legacy,
      negotiate(wanted) {
        t.accepted = offered.and(wanted);
      },
      interrupts: (_n, _q, f) => void (d.interrupt = f),
      describeInterrupts: () => "simulated",
      queue(index, most = 256) {
        const size = d.legacy ? d.size : Math.min(d.size, most);
        const q = new Virtqueue(index, size, () => d.notified(index), d.legacy);
        d.queues[index] = { q, taken: 0, used: 0 };
        return q;
      },
      notifyTarget: () => ({ address: 0, how: 0, value: 0 }),
      ready: () => void (d.live = true),
      reset() {
        if (d.stuck) throw new Error("it didn't reset");
        d.live = false;
        d.cmdq = [];
        d.fenceq = [];
        d.resources.clear();
        d.contexts.clear();
      },
      config: (f) =>
        f({
          u32: (at) =>
            at === 0 ? Number(d.event) : at === 8 ? 1 : at === 12 ? 2 : 0,
          w32: () => void (d.event = false),
        }),
    };
    return t;
  }
  /** The host's window has another size. */
  resize(...size) {
    this.window = size;
    this.event = true;
    this.interrupt({ config: true, queue: null });
  }

  notified(index) {
    if (index === 0) this.rings++;
    if (!this.live) return fail("it's notified, but isn't live");
    if (!this.working) this.work(index);
  }
  work() {
    this.working = true;
    this.M.at(random(3) / 10, () => {
      this.working = false;
      if (!this.live || this.dead) return;
      for (const n of [0, 1]) this.take(n);
      this.process();
    });
  }
  /** What's in a queue's available ring, off it. */
  take(n) {
    const s = this.queues[n];
    if (s === undefined) return;
    const { q } = s;
    const r16 = (b, at) => b.u8[at] | (b.u8[at + 1] << 8);
    const idx = r16(q.avail, 2);
    if (((idx - s.taken) & 0xffff) > q.size)
      fail("more is available than there's room for");
    while (s.taken !== idx) {
      const head = r16(q.avail, 4 + 2 * (s.taken % q.size));
      s.taken = (s.taken + 1) & 0xffff;
      if (this.has.has(`${n}:${head}`)) fail(`chain ${head} is given twice`);
      const chain = { n, head, read: [], write: [] };
      for (let d = head, i = 0; ; i++) {
        if (i >= q.size) return fail("a chain without an end");
        const flags = r16(q.desc, d * 16 + 12);
        const piece = {
          phys: q.desc.r64(d * 16),
          length: q.desc.r32(d * 16 + 8),
        };
        // (QEMU stops the device at one.)
        if (piece.length === 0) fail("a descriptor of no bytes");
        if (flags & 2) chain.write.push(piece);
        else {
          if (chain.write.length > 0)
            fail("what's read comes after what's written");
          chain.read.push(piece);
        }
        if (!(flags & 1)) break;
        d = r16(q.desc, d * 16 + 14);
      }
      this.has.set(`${n}:${head}`, chain);
      if (n === 1) {
        // (QEMU goes by the resource for a move, too.)
        const b = this.M.bytes(chain.read[0].phys, 56);
        this.pointer = b[40] !== 0;
        this.answered(chain);
        continue;
      }
      chain.request = this.M.bytes(
        chain.read[0].phys,
        chain.read[0].length,
      ).slice();
      this.cmdq.push(chain);
      this.commands++;
    }
  }
  /** Some commands, in order; the rest later. */
  process() {
    if (this.held) return;
    for (let i = random(8); i >= 0 && this.cmdq.length > 0; i--) {
      const c = this.cmdq.shift();
      const v = new DataView(c.request.buffer);
      let r = this.carryOut(c, v);
      if (typeof r === "number") r = { type: r };
      if (r.type >= 0x1200 && !this.refused)
        fail(
          `command 0x${v.getUint32(0, true).toString(16)} is refused (0x${r.type.toString(16)}, context ${v.getUint32(16, true)}, resource ${v.byteLength > 24 ? v.getUint32(24, true) : 0})`,
        );
      if (r.type < 0x1200 && v.getUint32(4, true) & 1) {
        c.fence = v.getUint32(8, true);
        if (v.getUint32(12, true) !== 0)
          fail("a fence that virglrenderer can't tell of");
        this.fenceq.push(c);
        if (!this.manual)
          this.M.at(random(this.drawing * 10) / 10, () => this.signal(c.fence));
      } else this.answer(c, r);
    }
    if (this.cmdq.length > 0) this.work();
  }
  /** Fence n's, and all before it. */
  signal(n) {
    const some = this.fenceq.filter((c) => c.fence <= n);
    this.fenceq = this.fenceq.filter((c) => c.fence > n);
    for (const c of some) this.answer(c, { type: 0x1100 });
  }
  answer(c, r) {
    const now = this.M.bytes(c.read[0].phys, c.read[0].length);
    if (now.some((b, i) => b !== c.request[i]))
      fail("a request changed while the device had it");
    const at = this.M.bytes(c.write[0].phys, c.write[0].length);
    const v = new DataView(at.buffer, at.byteOffset, at.length);
    v.setUint32(0, r.type, true);
    r.body?.(v);
    this.answered(c);
  }
  answered(c) {
    this.has.delete(`${c.n}:${c.head}`);
    const s = this.queues[c.n];
    const { q } = s;
    q.used.w32(4 + 8 * (s.used % q.size), c.head);
    q.used.w32(8 + 8 * (s.used % q.size), 0);
    s.used = (s.used + 1) & 0xffff;
    q.used.u8[2] = s.used & 0xff;
    q.used.u8[3] = s.used >> 8;
    if (s.interrupting) return;
    s.interrupting = true;
    this.M.at(random(5) / 10, () => {
      s.interrupting = false;
      if (this.live) this.interrupt({ config: false, queue: c.n });
    });
  }

  /** The response: its type, and maybe what's in it. */
  carryOut(c, v) {
    const u32 = (at) => (at < v.byteLength ? v.getUint32(at, true) : 0);
    const u64 = (at) => u32(at) + u32(at + 4) * 2 ** 32;
    const context = u32(16);
    const id = u32(24);
    const res = this.resources.get(id);
    this.lent();
    if (this.refuse !== 0 && u32(0) === this.refuse) {
      this.refuse = 0;
      this.refused = true;
      return 0x1200;
    }
    switch (u32(0)) {
      case 0x100:
        return {
          type: 0x1101,
          body: (r) =>
            [0, 0, ...this.window, 1].forEach((x, i) =>
              r.setUint32(24 + i * 4, x, true),
            ),
        };
      case 0x101: // RESOURCE_CREATE_2D
      case 0x204: // RESOURCE_CREATE_3D
        if (id === 0 || res !== undefined) return 0x1203;
        this.resources.set(id, {
          memory: null,
          data: null,
          screen: u32(0) === 0x101,
          size: u32(0) === 0x101 ? [u32(32), u32(36)] : [u32(40), u32(44)],
          // (VIRGL_RESOURCE_Y_0_TOP.)
          turned: u32(0) === 0x204 && (u32(64) & 1) === 1,
        });
        return 0x1100;
      case 0x102:
        if (res === undefined) return 0x1203;
        if (this.scanout === id) fail("what's on the scanout is destroyed");
        this.resources.delete(id);
        for (const has of this.contexts.values()) has.delete(id);
        return 0x1100;
      case 0x103: {
        const r = this.resources.get(u32(44));
        if (r === undefined) return 0x1203;
        if (r.size[0] !== u32(32) || r.size[1] !== u32(36)) return 0x1202;
        if (!r.screen && r.turned) fail("a resource is shown upside down");
        this.scanout = u32(44);
        return 0x1100;
      }
      case 0x104:
        this.shown++;
        if (u32(40) === this.scanout && !this.resources.get(u32(40)).screen)
          this.frames.push(this.submitted);
        return this.resources.has(u32(40)) ? 0x1100 : 0x1203;
      case 0x105:
        return this.resources.get(u32(48))?.memory ? 0x1100 : 0x1203;
      case 0x106: {
        if (res === undefined) return 0x1203;
        const n = u32(28);
        if (n > 16384) return 0x1200;
        const list = new Uint8Array(n * 16);
        let at = 0;
        const put = (b) => {
          list.set(b, at);
          at += b.length;
        };
        put(c.request.subarray(32));
        for (const p of c.read.slice(1)) put(this.M.bytes(p.phys, p.length));
        if (at !== list.length) fail(`${at} bytes of a list of ${n}`);
        const l = new DataView(list.buffer);
        res.memory = [];
        for (let i = 0; i < n; i++)
          res.memory.push({
            phys:
              l.getUint32(i * 16, true) +
              l.getUint32(i * 16 + 4, true) * 2 ** 32,
            length: l.getUint32(i * 16 + 8, true),
          });
        return 0x1100;
      }
      case 0x107:
        if (res === undefined) return 0x1203;
        res.memory = null;
        return 0x1100;
      case 0x108:
        return {
          type: 0x1102,
          body: (r) =>
            [id + 1, 1, 64].forEach((x, i) => r.setUint32(24 + i * 4, x, true)),
        };
      case 0x109:
        return { type: 0x1103, body: (r) => r.setUint32(24, 7, true) };
      case 0x200:
        if (context === 0 || this.contexts.has(context)) return 0x1204;
        this.contexts.set(context, new Set());
        return 0x1100;
      case 0x201:
        return this.contexts.delete(context) ? 0x1100 : 0x1204;
      case 0x202:
      case 0x203: {
        const has = this.contexts.get(context);
        if (has === undefined || res === undefined) return 0x1204;
        if (u32(0) === 0x202) has.add(id);
        else if (!has.delete(id)) return 0x1203;
        return 0x1100;
      }
      case 0x205:
      case 0x206: {
        const r = this.resources.get(u32(56));
        if (
          r === undefined ||
          (context !== 0 && !this.contexts.get(context)?.has(u32(56)))
        )
          return 0x1203;
        // (Its box's width is so many bytes here. What's outside of its memory the host ignores.)
        const all = this.spread(r.memory ?? [], u64(48), u32(36));
        if (all === null) return 0x1100;
        if (u32(0) === 0x205)
          r.data = Buffer.concat(all.map((b) => Buffer.from(b)));
        else if (r.data !== null) {
          let at = 0;
          for (const b of all)
            at += Buffer.from(b.buffer, b.byteOffset, b.length).write(
              r.data.toString("latin1", at, at + b.length),
              "latin1",
            );
        }
        return 0x1100;
      }
      case 0x207: {
        if (!this.contexts.has(context)) return 0x1204;
        const b = this.M.bytes(c.read[1].phys, c.read[1].length).slice();
        if (b.length !== id) return 0x1205;
        const w = new Uint32Array(b.buffer);
        let sum = 0;
        for (let i = 0; i < w.length - 1; i++) sum = (sum + w[i]) >>> 0;
        if (w[0] !== MAGIC || w[w.length - 1] !== sum)
          fail("commands that aren't what was sent");
        this.submitted++;
        return 0x1100;
      }
    }
    return 0x1200;
  }
  /** The bytes of a resource's memory from `offset` on, in pieces; null: it hasn't as many. */
  spread(memory, offset, length) {
    const out = [];
    for (const m of memory) {
      if (offset < m.length && length > 0) {
        const n = Math.min(length, m.length - offset);
        out.push(this.M.bytes(m.phys + offset, n));
        length -= n;
        offset = 0;
      } else offset -= m.length;
    }
    return length === 0 ? out : null;
  }
  /** Programs' pages that resources have are nobody else's. */
  lent() {
    const p = this.M.pool;
    if (p === undefined) return;
    for (const [id, r] of this.resources)
      for (const m of r.memory ?? [])
        if (m.phys >= p.memory.phys)
          for (let a = m.phys; a < m.phys + m.length; a += PAGE)
            if (!(p.refs[(a - p.memory.phys) / PAGE] > 0))
              return fail(`resource ${id} has a page that was given back`);
  }
  /** Resources that aren't the screen's or the pointer's. */
  get drawn() {
    return [...this.resources.values()].filter((r) => !r.screen).length;
  }
}

// ---------------------------------------------------------------- those who draw

/** Agent 0, and the driver in its own; `ready` once it started. */
async function boot(options) {
  const M = new Machine(options);
  const zero = await M.load();
  const driver = await M.load();
  const dev = { name: "gpu", pci: { command: 4 }, path: () => "pci/gpu" };
  driver.k.becomeDriverAgent();
  M.dev = dev;
  M.instance = driver.k.virtioGpuDriver.probe(dev);
  let ready = false;
  void M.instance.ready.then(() => (ready = true));
  M.driver = driver;
  M.zero = zero;
  options?.starting?.(M);
  if (!M.device.dead)
    check(
      "the driver starts",
      await M.run(5000, () => ready),
      M.instance.status(),
    );
  await M.run(5);
  return M;
}
/** What a promise came to, letting things happen until then. */
async function wait(M, p, ms = 200000) {
  let r = null;
  p.then(
    (value) => (r = { value }),
    (error) => (r = { error }),
  );
  if (!(await M.run(ms, () => r !== null))) {
    fail("it's never answered");
    throw new Error("no answer");
  }
  if (r.error) throw r.error;
  return r.value;
}
async function app(M) {
  const a = await M.load();
  const [g] = await wait(M, a.k.gpus());
  return { ...a, virgl: await wait(M, a.k.openVirgl(g)) };
}
const desc = (bind = 0) => ({
  target: 0,
  format: 1,
  bind,
  width: 64,
  height: 1,
  depth: 1,
  layers: 1,
  lastLevel: 0,
  samples: 0,
});
const copy = (offset, w) => ({
  level: 0,
  box: { x: 0, y: 0, z: 0, w, h: 1, d: 1 },
  offset,
  stride: 0,
  layerStride: 0,
});

/** Whether a call failed with that. */
const is = (r, error) => String(r).startsWith(`${error} (`);
const BLOCKED = { blocked: true };
/** The POSIX kernel: its pages, its card, and programs that make DRM's calls. */
async function posix(M, frames = 4096) {
  const a = await M.load();
  const { k } = a;
  const bytes = new Uint8Array(frames * PAGE);
  const all = Array.from({ length: frames - 2 }, (_, i) => frames - 1 - i);
  const pool = new k.Pool({
    memory: { bytes, lo: 0, hi: 0, phys: 2 ** 40 },
    lend: (n) => Int32Array.from(all.splice(-n)),
    give: (f) => all.push(...f),
    free: () => all.length,
  });
  M.pool = pool;
  const runnable = new Set();
  const [g] = await wait(M, a.k.gpus());
  const client = await wait(M, k.GpuClient.open(g));
  const said = [];
  const renderer = new k.GpuRenderer(
    client,
    g.pci,
    (s) => said.push(s),
    () => {
      // (Threads that were woken go on only if the kernel's told to run them.)
      for (const t of runnable) t.goes = true;
      runnable.clear();
    },
  );
  const drm = new k.Drm();
  drm.attach([
    new k.VirglCard({ DriverType: "HAL", Software: false }, renderer),
  ]);
  const free = pool.available;
  return {
    ...a,
    pool,
    client,
    renderer,
    drm,
    runnable,
    said,
    M,
    used: () => free - pool.available,
  };
}

class Program {
  constructor(P, root = false) {
    this.P = P;
    this.user = new Uint8Array(5 << 20);
    this.fds = [];
    this.woken = false;
    this.goes = false;
    this.queues = [];
    this.kernel = {
      pool: P.pool,
      room: (n) => (root ? n : n - Math.floor(n / 8)),
    };
    this.card = this.open();
  }
  open() {
    const node = { users: 0, locks: null, released() {} };
    return this.P.drm.open(node, this, 2, this.P.k.RENDER).ref();
  }
  readBytes(at, n) {
    return this.user.subarray(at, at + n);
  }
  writeBytes(at, b) {
    this.user.set(b, at);
  }
  block(queues) {
    for (const q of queues) q.waiters.add(this);
    this.queues = queues;
    throw BLOCKED;
  }
  wake() {
    this.woken = true;
    this.P.runnable.add(this);
  }
  /** One of virtio-gpu's calls, once: its structure after it, "blocked", or the error's name. */
  once(nr, size, fields, card = this.card, own = true) {
    const { k } = this.P;
    const d = new DataView(new ArrayBuffer(size));
    for (const [at, v] of Object.entries(fields))
      if (Number(at) + 4 <= size) d.setUint32(Number(at), v, true);
    const request = own
      ? k.iowr("d", 0x40 + nr, size)
      : nr === 9
        ? k.iow("d", nr, size)
        : k.iowr("d", nr, size);
    this.goes = false;
    try {
      card.control(this, request, new Uint8Array(d.buffer));
    } catch (e) {
      if (e === BLOCKED) return "blocked";
      if (e instanceof k.errno.SysError) return e;
      throw e;
    }
    return d;
  }
  /** And until it doesn't block. */
  async call(...a) {
    for (;;) {
      const r = this.once(...a);
      if (r !== "blocked") return r;
      if (!(await this.P.M.run(300000, () => this.goes))) {
        fail(`a program waits for ever in call ${a[0]}`);
        throw new Error("no answer");
      }
      for (const q of this.queues) q.waiters.delete(this);
    }
  }
  async create(size, bind = 0) {
    const r = await this.call(4, 56, {
      0: 0,
      4: 1,
      8: bind,
      12: size,
      16: 1,
      20: 1,
      24: 1,
      48: size,
    });
    return r instanceof DataView ? r.getUint32(40, true) : r;
  }
  close(handle) {
    return this.once(9, 8, { 0: handle }, this.card, false);
  }
  memory(handle) {
    const r = this.once(1, 16, { 8: handle });
    if (!(r instanceof DataView)) return r;
    const at = r.getUint32(0, true) + r.getUint32(4, true) * 2 ** 32;
    return this.card.mapping(at, PAGE);
  }
  exec(c, handles = []) {
    const b = new Uint8Array(c.buffer, c.byteOffset, c.byteLength);
    this.user.set(b, 65536 * 8);
    this.user.set(new Uint8Array(Uint32Array.from(handles).buffer), 0);
    return this.call(2, 64, {
      4: b.length,
      8: 65536 * 8,
      16: 0,
      24: handles.length,
    });
  }
  upload(handle, offset, n) {
    return this.call(7, 44, { 0: handle, 16: n, 20: 1, 24: 1, 32: offset });
  }
  download(handle, offset, n) {
    return this.call(6, 44, { 0: handle, 16: n, 20: 1, 24: 1, 32: offset });
  }
  wait(handle) {
    return this.call(8, 8, { 0: handle });
  }
  share(handle) {
    const r = this.once(0x2d, 12, { 0: handle, 4: 2 }, this.card, false);
    return this.fds[r.getInt32(8, true)];
  }
  async take(file) {
    const r = await this.call(
      0x2e,
      12,
      { 8: this.fds.push(file.ref()) - 1 },
      this.card,
      false,
    );
    return r instanceof DataView ? r.getUint32(0, true) : r;
  }
  exit() {
    this.card.unref();
    for (const f of this.fds.splice(0)) f.unref();
  }
}

/** Nothing's left of what programs and apps had. */
async function clean(M, P) {
  await M.run(5000);
  check(
    "the device has no resources of theirs",
    M.device.drawn === 0,
    `${M.device.drawn}`,
  );
  if (P !== undefined) {
    check("the GPU wasn't lost", P.client.lost === null, `${P.client.lost}`);
    check("programs' pages are back", P.used() === 0, `${P.used()} aren't`);
  }
}

// ---------------------------------------------------------------- cases

const only = process.env.CASE;
async function test(name, f) {
  if (only !== undefined && !name.includes(only)) return;
  label = name;
  const [before, t0] = [failures, performance.now()];
  try {
    await f();
  } catch (e) {
    fail(e.stack ?? String(e));
  }
  console.log(
    `${failures === before ? "ok" : "FAILED"}: ${name} (${Math.round(performance.now() - t0)} ms)`,
  );
}

for (const [name, options] of [
  ["a GPU without 3D", { virgl: false, size: 64 }],
  ["one with the legacy interface", { virgl: false, size: 64, legacy: true }],
])
  await test(name, async () => {
    const M = await boot(options);
    const g = await wait(M, M.zero.k.gpus());
    check("it isn't one to draw with", g.length === 0);
    const { rings, shown } = M.device;
    M.display.flush(0, 0, 10, 10);
    await M.run(50);
    check("a flush is shown", M.device.shown === shown + 1);
    check(
      "with one notification",
      M.device.rings === rings + 1,
      `${M.device.rings - rings}`,
    );
    check(
      "a mode is set",
      (await wait(M, M.display.set({ width: 1024, height: 768, bpp: 32 }))) !==
        null,
    );
    // The machine was paused: the clock's further, the answer isn't there.
    M.device.held = true;
    M.display.flush(0, 0, 10, 10);
    await M.run(100);
    M.now += 60000;
    await M.run(600);
    M.device.held = false;
    M.device.work();
    await M.run(3000);
    check(
      "a pause isn't the device's death",
      !M.instance.status().includes("stopped"),
      M.instance.status(),
    );
    M.device.dead = true;
    M.display.flush(0, 0, 10, 10);
    await M.run(3000);
    check(
      "a dead one is given up on",
      M.instance.status().includes("stopped answering"),
    );
  });

await test("a device that never answers", async () => {
  const M = await boot({ dead: true });
  await M.run(70000);
  check(
    "it's given up on",
    !M.device.live && M.instance.status().includes("stopped"),
    M.instance.status(),
  );
});

await test("a batch is one notification", async () => {
  const M = await boot();
  const a = await app(M);
  await M.run(50);
  const { rings, commands: n } = M.device;
  const memory = a.virgl.memory(PAGE);
  for (let i = 0; i < 3; i++) {
    const r = a.virgl.create(desc(), memory);
    a.virgl.upload(r, copy(0, 64));
  }
  await wait(M, a.virgl.finished());
  check(
    "all of it came",
    M.device.commands - n === 12,
    `${M.device.commands - n}`,
  );
  check(
    "the device was notified once",
    M.device.rings - rings === 1,
    `${M.device.rings - rings}`,
  );
});

await test("more than the queue has room for", async () => {
  for (const size of [16, 64, 256]) {
    const M = await boot({ size });
    const P = await posix(M);
    const p = new Program(P);
    // Every other page is somebody else's: no two are together.
    const held = Array.from({ length: 1600 }, () => P.pool.alloc());
    held.filter((_, i) => i % 2 === 0).forEach((f) => P.pool.unref(f));
    const h = await p.create(700 * PAGE);
    const m = p.memory(h).source;
    m.write(new Uint8Array(1000).fill(9), 699 * PAGE);
    await p.upload(h, 699 * PAGE, 1000);
    await p.wait(h);
    m.write(new Uint8Array(1000), 699 * PAGE);
    await p.download(h, 699 * PAGE, 1000);
    await p.wait(h);
    const back = new Uint8Array(1000);
    m.read(back, 699 * PAGE);
    check(
      "a resource in many pieces has its memory",
      back.every((b) => b === 9),
      `a queue of ${size}`,
    );
    for (let i = 0; i < 300; i++) await p.exec(commands(20), [h]);
    await p.wait(h);
    check(
      "all is submitted",
      M.device.submitted === 300,
      `${M.device.submitted}`,
    );
    p.exit();
    held.filter((_, i) => i % 2 === 1).forEach((f) => P.pool.unref(f));
    await clean(M, P);
  }
});

await test("a chain that never fits", async () => {
  const M = await boot({ size: 8 });
  const P = await posix(M, 16384);
  const p = new Program(P);
  const held = Array.from({ length: 6200 }, () => P.pool.alloc());
  held.filter((_, i) => i % 2 === 0).forEach((f) => P.pool.unref(f));
  const h = await p.create(3000 * PAGE);
  check("there's no memory like that", is(p.memory(h), "ENOMEM"));
  await p.exec(commands(20), [h]);
  check("what comes after it is done", (await p.wait(h)) instanceof DataView);
  p.exit();
  held.filter((_, i) => i % 2 === 1).forEach((f) => P.pool.unref(f));
  await clean(M, P);
});

await test("the screen while the GPU is far behind", async () => {
  const M = await boot({ manual: true });
  const a = await app(M);
  for (let i = 0; i < 200; i++) a.virgl.submit(commands(10));
  await M.run(100);
  const { shown } = M.device;
  M.display.flush(0, 0, 10, 10);
  await M.run(100);
  check("a flush is shown all the same", M.device.shown === shown + 1);
  M.device.manual = false;
  M.device.signal(1e9);
  await wait(M, a.virgl.finished());
  check("and then all is drawn", M.device.submitted === 200);
});

await test("a client that says what makes no sense", async () => {
  const M = await boot({ manual: true });
  const P = await posix(M);
  const a = await app(M);
  const p = new Program(P);
  const h = await p.create(4 * PAGE);
  p.memory(h).source.write(new Uint8Array(PAGE).fill(1), 0);
  await p.upload(h, 0, PAGE);
  await M.run(20);
  M.device.held = true;
  await p.download(h, 0, PAGE);
  P.client.attach(5, 5);
  await M.run(20);
  p.exit();
  await M.run(20);
  check(
    "it isn't told while the device is at its memory",
    P.client.lost === null && P.used() > 0,
  );
  M.device.held = false;
  M.device.work();
  await M.run(50);
  check("it's lost then", P.client.lost !== null);
  check("and its pages are back", P.used() === 0, `${P.used()}`);
  const q = new Program(P);
  check("programs are told", is(await q.create(PAGE), "EINVAL"));
  M.device.manual = false;
  a.virgl.submit(commands(10));
  await wait(M, a.virgl.finished());
  check("others draw on", M.device.submitted === 1);
});

await test("a client that didn't hear", async () => {
  const M = await boot();
  const a = await app(M);
  // (As if gpu.lost had come before it was listening.)
  a.virgl.submit(commands(10));
  await wait(M, a.virgl.finished());
  const n = a.virgl.client.opened.client;
  M.post(a.id, M.driver.id, 42, ["gpu.close", [n]]);
  await M.run(20);
  a.virgl.submit(commands(10));
  let why = null;
  await wait(
    M,
    a.virgl.finished().catch((e) => void (why = e.message)),
  );
  check("it's told when it says something", why !== null);
});

await test("agents that end", async () => {
  const M = await boot({ drawing: 200 });
  const b = await app(M);
  for (let i = 0; i < 6; i++) {
    const a = await M.load();
    const [g] = await wait(M, a.k.gpus());
    if (i % 2 === 0) {
      // Before it hears that the GPU is open.
      void a.k.openVirgl(g);
      await settle();
      M.driver.k &&
        M.deliver(
          M.agents.get(M.driver.id),
          M.agents.get(M.driver.id).mail.shift(),
        );
    } else {
      const v = await wait(M, a.k.openVirgl(g));
      const r = v.create(desc(), v.memory(PAGE));
      for (let j = 0; j < 80; j++) v.submit(commands(100));
      void v.download(r, copy(0, 64)).catch(() => {});
      await M.run(random(10));
    }
    M.kill(a.id);
    for (let j = 0; j < 40; j++) b.virgl.submit(commands(100));
    await M.run(3000);
    check(
      "nothing's left of it",
      M.device.drawn === 0 && M.device.contexts.size === 1,
      `${M.device.drawn}, ${M.device.contexts.size}`,
    );
  }
  await wait(M, b.virgl.finished());
});

/** Whether the framebuffer is what's shown. */
const atHome = (M) => M.device.resources.get(M.device.scanout)?.screen === true;
const SIZE = { width: 800, height: 600 };
const ALL = { x0: 0, y0: 0, x1: 800, y1: 600 };
/** Agent 0 draws a frame, and shows it. */
async function compositor(M) {
  const v = await wait(M, openZero(M));
  const flat = { ...desc(2), ...SIZE, target: 2 };
  const two = [0, 1].map(() => v.create(flat));
  let n = 0;
  const frame = (size = SIZE) => {
    v.submit(commands(10));
    v.show(two[n++ % 2], size, ALL);
  };
  return { v, two, frame };
}
async function openZero(M) {
  const [g] = await M.zero.k.gpus();
  check("the GPU has the screen", g.screen);
  return M.zero.k.openVirgl(g);
}

await test("a client's resource on the screen", async () => {
  const M = await boot();
  check("it's the framebuffer at first", atHome(M));
  const c = await compositor(M);
  const before = M.device.submitted;
  for (let i = 0; i < 10; i++) {
    c.frame();
    if (i % 3 === 0) await wait(M, c.v.finished());
  }
  await wait(M, c.v.finished());
  check("it's shown", !atHome(M));
  check(
    "each frame once it's submitted, and in order",
    M.device.frames.length === 10 &&
      M.device.frames.every((n, i) => n >= before + i + 1),
    M.device.frames.join(),
  );
  // Flushes of the framebuffer aren't seen, but do no harm.
  M.display.flush(0, 0, 10, 10);
  await M.run(20);
  check("a flush of the framebuffer doesn't show it", !atHome(M));

  c.v.hide();
  await M.run(20);
  check("and it's the framebuffer again", atHome(M));

  // Another mode: what's shown is of the old one's size, and what's still on its way, too.
  c.frame();
  await wait(M, c.v.finished());
  M.device.held = true;
  c.frame();
  await M.run(5);
  const set = M.display.set({ width: 1024, height: 768, bpp: 32 });
  c.frame();
  await M.run(5);
  M.device.held = false;
  M.device.work();
  check("a mode is set", (await wait(M, set)) !== null);
  c.frame();
  await wait(M, c.v.finished());
  check("with the framebuffer", atHome(M));
  await wait(M, M.display.set({ width: 640, height: 480, bpp: 32 }));
  check("and another", atHome(M));
  c.v.close();
  await clean(M);
});

await test("a client that ends while it's shown", async () => {
  for (const how of [
    "closes",
    "is wrong",
    "destroys it",
    "dies",
    "is behind",
  ]) {
    const M = await boot({ manual: how === "is behind" });
    const c = await compositor(M);
    c.frame();
    if (how === "is behind") for (let i = 0; i < 100; i++) c.frame();
    else await wait(M, c.v.finished());
    await M.run(20);
    check(`it's shown (${how})`, !atHome(M));
    if (how === "destroys it") {
      for (const r of c.two) c.v.destroy(r);
      await wait(M, c.v.finished());
      check("the framebuffer's there when it's gone", atHome(M));
      c.v.close();
    } else if (how === "is wrong") {
      c.v.client.attach(5, 5);
      c.frame();
    } else if (how === "dies") M.kill(0);
    else c.v.close();
    await M.run(3000);
    check(`it's the framebuffer then (${how})`, atHome(M));
    const { shown } = M.device;
    M.display.flush(0, 0, 10, 10);
    await M.run(50);
    check("which is flushed", M.device.shown > shown);
    M.device.manual = false;
    M.device.signal(1e9);
    await clean(M);
  }
});

await test("the panic screen", async () => {
  for (const shows of [false, true]) {
    const M = await boot();
    if (shows) {
      const c = await compositor(M);
      c.frame();
      await wait(M, c.v.finished());
      check("a client's resource is shown", !atHome(M));
      // (And another's on its way.)
      M.device.held = true;
      c.frame();
      await M.run(5);
      M.device.held = false;
    }
    const { shown } = M.device;
    await M.panic();
    check("it's in the framebuffer, which is shown", atHome(M));
    check("all of it", M.device.shown > shown);
  }
});

await test("a client that hasn't got the screen", async () => {
  const M = await boot();
  const c = await compositor(M);
  c.frame();
  await wait(M, c.v.finished());
  const { scanout } = M.device;
  // An app's: it's not for them to say.
  const a = await app(M);
  const r = a.virgl.create({ ...desc(2), ...SIZE, target: 2 });
  a.virgl.show(r, SIZE, ALL);
  let why = null;
  await wait(
    M,
    a.virgl.finished().catch((e) => void (why = e.message)),
  );
  check("it's refused", why !== null);
  c.v.show(12345, SIZE, ALL);
  await wait(
    M,
    c.v.finished().catch(() => {}),
  );
  check("and so is what isn't there", atHome(M) && scanout !== 0);
  await clean(M);
  // One with a small queue has no way back when the kernel panics.
  const S = await boot({ size: 16 });
  const [g] = await wait(S, S.zero.k.gpus());
  check("a small queue shows nobody's", !g.screen);
});

await test("numbers that come round", async () => {
  const M = await boot();
  const P = await posix(M);
  const p = new Program(P);
  const kept = [await p.create(PAGE), await p.create(PAGE)];
  const { OWN } = P.k.protocol;
  P.client.lastResource = P.client.lastContext =
    P.client.opened.first + OWN - 2;
  const q = new Program(P);
  for (let i = 0; i < 5; i++) await q.create(PAGE);
  await p.exec(commands(5), kept);
  await p.wait(kept[0]);
  p.exit();
  q.exit();
  await clean(M, P);
});

await test("memory of one size for all of it", async () => {
  const M = await boot();
  const a = await app(M);
  const all = [];
  for (const [size, has] of [
    [4 << 20, all],
    [PAGE, []],
  ])
    try {
      for (;;) has.push(a.virgl.memory(size));
    } catch (e) {
      check("it says when there's none", e instanceof RangeError);
    }
  for (const m of all) a.virgl.free(m);
  await wait(M, a.virgl.finished());
  await M.run(10);
  const b = await app(M);
  check("there's some for a smaller one then", b.virgl.memory(PAGE) !== null);
});

await test("programs that ask for too much", async () => {
  const M = await boot({ manual: true });
  const P = await posix(M);
  const p = new Program(P);
  const h = await p.create(PAGE);
  // Told more and more: it waits.
  let n = 0;
  let r;
  p.user.set(new Uint8Array(commands(8).buffer), 4096);
  while (
    (r = p.once(2, 64, { 4: 32, 8: 4096, 24: 0 })) !== "blocked" &&
    n < 5000
  )
    n++;
  check("submitting is paced", r === "blocked" && n <= 64, `${n}`);
  M.device.manual = false;
  await M.run(10);
  M.device.signal(1e9);
  check("and goes on", (await p.exec(commands(8))) instanceof DataView);
  check("a wrong handle", is(await p.exec(commands(8), [99]), "ENOENT"));
  check(
    "commands that are too long",
    is(p.once(2, 64, { 4: (4 << 20) + 4, 8: 0 }), "E2BIG"),
  );
  check("too many handles", is(p.once(2, 64, { 4: 4, 24: 1e9 }), "E2BIG"));
  check("a buffer that's too big", is(await p.create(2 ** 32 - 1), "ENOMEM"));
  const big = await p.create(1 << 30);
  check("a big one whose memory isn't there", is(p.memory(big), "ENOMEM"));
  check("and nothing's kept for it", P.used() < 100, `${P.used()} pages`);
  check("nor is there for a copy", is(await p.upload(big, 0, 10), "ENOMEM"));
  p.close(big);
  // (What's outside a buffer the host ignores.)
  for (const o of [PAGE - 1, 2 ** 32 - 1])
    check(
      "a copy from nowhere",
      (await p.upload(h, o, 64)) instanceof DataView,
    );
  await p.wait(h);
  // As many contexts as there may be.
  const cards = [];
  for (;;) {
    const c = p.open();
    cards.push(c);
    const got = await p.call(4, 56, { 0: 0, 4: 1, 12: 64, 16: 1, 48: 64 }, c);
    if (got instanceof DataView) continue;
    check(
      "there are only so many contexts",
      is(got, "ENOMEM") && cards.length > 500 && cards.length <= 1024,
      `${got}, ${cards.length}`,
    );
    break;
  }
  check("root has some still", (await new Program(P, true).create(PAGE)) > 0);
  const [last] = cards;
  for (const c of cards) c.unref();
  await M.run(1000);
  // Buffers made and closed at once.
  for (let i = 0; i < 3000; i++) p.close(await p.create(PAGE, 1 << 17));
  check(
    "its own go on",
    (await p.wait(h)) instanceof DataView && last !== undefined,
  );
  check("nothing of a handle that's closed", is(p.close(12345), "EINVAL"));
  p.exit();
  await M.run(3000);
  check("the GPU wasn't lost", P.client.lost === null, `${P.client.lost}`);
});

await test("a buffer that's shown after everybody let go of it", async () => {
  const M = await boot();
  const P = await posix(M);
  const p = new Program(P);
  const other = await p.create(PAGE);
  const h = await p.create(4 * PAGE);
  const { shared: buffer } = p.share(h);
  p.close(h);
  for (const f of p.fds.splice(0)) f.unref();
  let there = 0;
  for (let i = 0; i < 3; i++) {
    const end = buffer.begin();
    buffer.renderer.download(
      buffer.resource,
      buffer.backing,
      copy(0, 64),
      () => {
        end();
        there++;
      },
    );
  }
  await M.run(100);
  check("it's said to be there", there === 3);
  check(
    "its memory is let go of once",
    buffer.memory.users === 0,
    `${buffer.memory.users}`,
  );
  await p.wait(other);
  p.exit();
  await clean(M, P);
});

await test("a device that's taken away", async () => {
  const M = await boot({ manual: true });
  const P = await posix(M);
  const a = await app(M);
  const p = new Program(P);
  const h = await p.create(PAGE, 1 << 17);
  await p.exec(commands(10), [h]);
  a.virgl.submit(commands(10));
  const said = a.virgl.finished().then(
    () => "drawn",
    (e) => e.message,
  );
  await M.run(10);
  M.instance.remove();
  check("whoever waits is told", (await wait(M, said)) !== "drawn");
  check("programs, too", (await p.wait(h)) instanceof DataView);
  p.exit();
  await M.run(10);
  check("their pages are back", P.used() === 0, `${P.used()}`);
  check("there's no GPU any more", (await wait(M, a.k.gpus())).length === 0);
});

await test("a driver whose agent ended", async () => {
  const M = await boot();
  const P = await posix(M);
  const p = new Program(P);
  await p.create(PAGE);
  await M.run(10);
  M.kill(M.driver.id);
  let failed = false;
  try {
    P.client.memory(PAGE);
  } catch {
    failed = true;
  }
  check("nobody waits for it", failed && P.client.lost !== null);
});

await test("commands of no length", async () => {
  const M = await boot();
  const P = await posix(M);
  const p = new Program(P);
  const h = await p.create(PAGE);
  const { submitted } = M.device;
  check(
    "a program may submit nothing",
    (await p.exec(new Uint32Array(0), [h])) instanceof DataView,
  );
  check("and wait for it", (await p.wait(h)) instanceof DataView);
  check("which the device doesn't see", M.device.submitted === submitted);
  await p.exec(commands(5), [h]);
  await p.wait(h);
  check("it goes on", M.device.submitted === submitted + 1);
  p.exit();
  await clean(M, P);
  const a = await app(M);
  a.virgl.client.say([
    P.k.protocol.SUBMIT,
    a.virgl.context,
    a.virgl.memory(PAGE).phys,
    0,
    1,
  ]);
  a.virgl.client.flush();
  await M.run(20);
  check("a client that says so is wrong", a.virgl.client.lost !== null);
});

await test("the pointer", async () => {
  const M = await boot();
  await M.run(20);
  check("it's shown", M.device.pointer === true);
  M.display.cursor.move(5, 5);
  await M.run(20);
  check("and when it moved", M.device.pointer === true);
  M.display.cursor.move();
  await M.run(20);
  check("it's hidden", M.device.pointer === false);
});

/** Agent 0's display and the device are in the same mode, of that size. */
function agree(M, what, width, height) {
  const { mode } = M.zero.k.display.useDisplay.getState();
  const r = M.device.resources.get(M.device.scanout);
  const all = [
    [mode.width, mode.height],
    [M.screen.width, M.screen.height],
    r?.size ?? [],
  ].map((s) => s.join("x"));
  check(
    what,
    all.every((s) => s === `${width}x${height}`),
    all.join(", "),
  );
  check(
    "it's drawn where the device reads",
    r?.memory?.[0].phys === M.screen.address,
  );
}
const FULL = { width: 1920, height: 1080, bpp: 32 };

// (Here a driver's agent never answers while agent 0 waits: all it says is late.)
await test("modes that are set late", async () => {
  const M = await boot({ virgl: false });
  const { display } = M.zero.k;
  agree(M, "it's the host's window's at first", 800, 600);
  M.device.resize(1000, 700);
  await M.run(20000);
  agree(M, "it follows the window", 1000, 700);
  M.device.resize(1100, 700);
  M.device.resize(1200, 800);
  await M.run(50);
  M.device.resize(1300, 900);
  await M.run(20000);
  agree(M, "which changes again meanwhile", 1300, 900);
  display.setDisplayMode(FULL);
  display.setDisplayMode({ width: 640, height: 480, bpp: 32 });
  display.setDisplayMode(FULL);
  await M.run(20000);
  agree(M, "one after the other", 1920, 1080);
  check("it doesn't follow then", display.followedMode() === undefined);
  M.device.resize(1000, 700);
  await M.run(20000);
  agree(M, "as another was chosen", 1920, 1080);
  display.setDisplayMode({ width: 1000, height: 700, bpp: 32 });
  await M.run(20000);
  M.device.resize(800, 600);
  await M.run(20000);
  agree(M, "until the window's is again", 800, 600);
  check(
    "only the screen and the pointer are left",
    M.device.resources.size === 2,
  );
});

await test("a window that's resized while the driver starts", async () => {
  const M = await boot({
    virgl: false,
    starting(M) {
      const { carryOut } = M.device;
      M.device.carryOut = function (c, v) {
        const r = carryOut.call(this, c, v);
        // (The pointer's resource, after it asked for the size.)
        if (v.getUint32(0, true) === 0x101 && this.window[0] === 800)
          M.at(0, () => this.resize(1000, 700));
        return r;
      };
    },
  });
  await M.run(3000);
  agree(M, "it's followed", 1000, 700);
});

await test("a mode the host can't set", async () => {
  // Each step of it.
  for (const refuse of [0x101, 0x106, 0x103]) {
    const M = await boot({ virgl: false });
    M.device.refuse = refuse;
    let failed = false;
    await wait(
      M,
      M.display.set(FULL).catch(() => void (failed = true)),
    );
    await M.run(20);
    check("it says so", failed);
    agree(M, "what was there is", 800, 600);
    check("nothing's left of it", M.device.resources.size === 2);
    M.device.refused = false;
    M.zero.k.display.setDisplayMode(FULL);
    await M.run(3000);
    agree(M, "it can be tried again", 1920, 1080);
  }
});

await test("a display whose driver ended", async () => {
  const M = await boot({ virgl: false });
  await M.run(20);
  const { display } = M.zero.k;
  check("the display draws the pointer", M.hardwareCursor === true);
  M.kill(M.driver.id);
  display.displayAgentEnded(M.driver.id + 1);
  check("another's end is nothing to it", M.hardwareCursor === true);
  display.displayAgentEnded(M.driver.id);
  const { adapter, mode } = display.useDisplay.getState();
  check("fb.c draws it now", M.hardwareCursor === false);
  check("the picture stays", mode.width === 800 && mode.height === 600);
  check("one mode is left", adapter.modes.length === 1);
  check("the one it's in", display.setDisplayMode(mode));
  check("and no other", !display.setDisplayMode(FULL));
});

await test("modes with rates", async () => {
  const M = await boot({ virgl: false });
  const { display, framerate } = M.zero.k;
  const { adapters } = M.driver.k;
  const state = () => display.useDisplay.getState();
  check("one that isn't known is taken for 60", framerate.frameRate() === 60);
  check("nor said", state().mode.rate === undefined);
  const at = (rate, width = 1920, height = 1080) => ({
    width,
    height,
    bpp: 32,
    rate,
  });
  const fb = { address: M.screen.address, pitch: 7680 };
  const set = [];
  const a = {
    name: "rates",
    file: "",
    modes: [at(60.002)],
    set: (m) => (set.push(m.rate), fb),
  };
  // As drivers/arc does it: measured first, then what the monitor says, and its others.
  adapters.registerDisplayAdapter(a, at(60.002), fb);
  await M.run(20);
  check("as measured", Math.abs(framerate.frameRate() - 60.002) < 1e-9);
  const modes = [
    at(75, 1280, 1024),
    at(50),
    at(60),
    at(85),
    at(100),
    { width: 640, height: 480, bpp: 32 },
  ];
  adapters.displayModesChanged(a, modes, undefined, undefined);
  await M.run(20);
  check("as the monitor says it", state().mode.rate === 60);
  check("without another mode being set", set.length === 0);
  display.setDisplayMode(at(100));
  await M.run(5000);
  check("another rate", state().mode.rate === 100, `${set}`);
  check("frames go by it", framerate.frameTime() === 10);
  display.setDisplayMode(at(100));
  await M.run(5000);
  check("which it's in already", set.join() === "100", `${set}`);
  const { findMode, ratesOf, sizesOf } = display;
  const rate = (m) => findMode(modes, m)?.rate;
  check("one that's there", rate(at(85)) === 85);
  check("but for what's measured", rate(at(84.9)) === 85);
  check("60 where none is said", rate(at(undefined)) === 60);
  check("or one there isn't", rate(at(144)) === 60);
  check("else the nearest", rate(at(undefined, 1280, 1024)) === 75);
  check("no such size", findMode(modes, at(60, 800, 600)) === undefined);
  check("a size's rates", ratesOf(modes, at(60)).length === 4);
  check("none known", ratesOf(modes, modes[5]).length === 0);
  check(
    "sizes, each once",
    sizesOf(modes)
      .map((m) => `${m.width}@${m.rate}`)
      .join() === "1280@75,1920@60,640@undefined",
  );
  framerate.setFrameRate(0);
  check("no rate", framerate.frameRate() === 60);
});

await test("a device that doesn't reset", async () => {
  const M = await boot({ manual: true });
  const a = await app(M);
  a.virgl.submit(commands(10));
  const said = a.virgl.finished().catch((e) => e.message);
  await M.run(10);
  M.device.stuck = true;
  M.instance.remove();
  check("whoever waits is told", (await wait(M, said)) !== undefined);
  check("it's kept off memory", (M.dev.pci.command & 4) === 0);
  check("there's no GPU any more", (await wait(M, a.k.gpus())).length === 0);
});

await test("a second GPU", async () => {
  const M = await boot();
  const { virtioGpuDriver: driver } = M.driver.k;
  const kicks = M.kicks.length;
  check("it's left alone", driver.probe(M.dev) === null);
  check(
    "the first has the panic screen",
    kicks > 0 && M.kicks.length === kicks,
  );
  M.instance.remove();
  const again = driver.probe(M.dev);
  check("one that's gone can come back", again !== null);
  let ready = false;
  void again?.ready.then(() => (ready = true));
  check("and starts", await M.run(5000, () => ready), again?.status());
});

// ---------------------------------------------------------------- at random

for (let part = 0; part < 4; part++) {
  const size = [16, 64, 256, 256][part];
  await test(`at random (seed ${seed}, part ${part + 1}: a queue of ${size})`, async () => {
    const M = await boot({ size, drawing: [5, 60, 5, 200][part] });
    const P = await posix(M);
    const { SysError } = P.k.errno;
    const programs = [];
    const apps = [];
    /** What programs share, as windows' buffers. */
    const shared = [];
    let showing = 0;
    let serial = 0;
    const pick = (l) => l[random(l.length)];
    const pattern = (n) => {
      const b = new Uint8Array(n);
      for (let i = 0; i < n; i++) b[i] = (serial * 31 + i * 7) & 0xff;
      serial++;
      return b;
    };
    const compare = (what, got, want) =>
      check(what, Buffer.compare(Buffer.from(got), Buffer.from(want)) === 0);
    for (let round = 0; round < ROUNDS / 4 && failures < 40; round++) {
      await M.run(random(3) / 10);
      if (programs.length === 0 || (programs.length < 5 && random(40) === 0)) {
        const p = new Program(P);
        p.handles = new Map();
        programs.push(p);
      }
      if (apps.length === 0 || (apps.length < 3 && random(200) === 0)) {
        const a = await app(M);
        a.resources = [];
        apps.push(a);
      }
      const p = pick(programs);
      const handles = [...p.handles.keys()];
      const h = handles.length > 0 ? pick(handles) : 0;
      switch (random(16)) {
        case 0:
        case 1: {
          const n = 1 + random(5 * PAGE);
          const made = await p.create(n, pick([0, 1 << 17, 1 << 19, 1 << 3]));
          if (made instanceof SysError) {
            // (Whatever they ask for below may be much.)
            if (P.pool.available > 100) fail(`no buffer: ${made}`);
          } else p.handles.set(made, n);
          break;
        }
        case 2:
          if (h !== 0) p.handles.delete((p.close(h), h));
          break;
        case 3:
        case 4: {
          // There and back.
          if (h === 0) break;
          const n = 1 + random(p.handles.get(h));
          const offset = random(p.handles.get(h) - n + 1);
          const m = p.memory(h).source;
          if (m === undefined) {
            if (P.pool.available > 100) fail("no memory for a buffer");
            break;
          }
          const want = pattern(n);
          await p.wait(h);
          m.write(want, offset);
          await p.upload(h, offset, n);
          await p.wait(h);
          m.write(new Uint8Array(n), offset);
          await p.download(h, offset, n);
          await p.wait(h);
          const got = new Uint8Array(n);
          m.read(got, offset);
          compare("a program's buffer has what was put in it", got, want);
          break;
        }
        case 5:
        case 6:
        case 7: {
          const some = Array.from({ length: h === 0 ? 0 : random(4) }, () =>
            pick(handles),
          );
          const r = await p.exec(
            commands(random(random(10) === 0 ? 100000 : 200)),
            some,
          );
          if (!(r instanceof DataView)) fail(`commands aren't taken: ${r}`);
          break;
        }
        case 8:
          if (h !== 0 && shared.length < 10) shared.push(p.share(h).ref());
          break;
        case 9:
          if (shared.length > 0) {
            const f = pick(shared);
            const n = await p.take(f);
            p.handles.set(n, Math.min(PAGE, f.shared.size));
          }
          break;
        case 10: {
          // Shown, as the Wayland server does it; and maybe its file closed right away.
          if (shared.length === 0) break;
          const f = pick(shared);
          const { shared: buffer } = f;
          const end = buffer.begin();
          showing++;
          buffer.renderer.download(
            buffer.resource,
            buffer.backing,
            copy(0, 64),
            () => {
              showing--;
              end();
            },
          );
          if (random(2) === 0) {
            shared.splice(shared.indexOf(f), 1);
            f.unref();
          }
          break;
        }
        case 11: {
          // Whatever (but for commands, which are checked).
          const nr = 1 + random(9);
          p.once(nr, [16, 64, 16, 56, 16, 44, 44, 8, 24][nr - 1], {
            0: nr === 2 ? 1 : random(9),
            4: random(100),
            8: random(3),
            16: random(2 ** 32),
            20: random(3),
            24: random(9),
            32: random(2 ** 32),
            40: random(2),
            48: random(2 ** 32),
          });
          break;
        }
        case 12:
          if (random(6) === 0) {
            programs.splice(programs.indexOf(p), 1);
            p.exit();
          }
          break;
        case 13:
          if (random(6) === 0) {
            // Killed, or done.
            const a = apps.splice(random(apps.length), 1)[0];
            a.virgl.submit(commands(50));
            if (random(3) === 0) a.virgl.close();
            else M.kill(a.id);
          }
          break;
        default: {
          const a = pick(apps);
          for (let i = random(4); i >= 0; i--)
            a.virgl.submit(commands(random(500)));
          if (a.resources.length > 0 && random(3) === 0) {
            const r = a.resources.splice(random(a.resources.length), 1)[0];
            a.virgl.destroy(r.n);
            a.virgl.free(r.memory);
            break;
          }
          const memory = a.virgl.memory(PAGE * (1 + random(40)));
          const r = { memory, n: a.virgl.create(desc(), memory) };
          a.resources.push(r);
          const want = pattern(1 + random(PAGE));
          memory.bytes.set(want);
          a.virgl.upload(r.n, copy(0, want.length));
          await wait(M, a.virgl.finished());
          memory.bytes.fill(0, 0, want.length);
          await wait(M, a.virgl.download(r.n, copy(0, want.length)));
          compare(
            "an app's resource has what was put in it",
            memory.bytes.slice(0, want.length),
            want,
          );
        }
      }
      if (random(20) === 0)
        M.display.flush(random(10), 0, 20 + random(100), 100);
      if (random(100) === 0) M.display.cursor.move(random(100), random(100));
      if (random(400) === 0) {
        const m = pick(M.display.modes);
        check("a mode is set", (await wait(M, M.display.set(m))) !== null);
      }
    }
    for (const p of programs) p.exit();
    for (const f of shared) f.unref();
    for (const a of apps) a.virgl.close();
    await clean(M, P);
    check("what's shown came", showing === 0, `${showing}`);
    check(
      "no contexts are left",
      M.device.contexts.size === 0,
      `${M.device.contexts.size}`,
    );
    check("the device has no commands", M.device.has.size === 0);
    const wrong = M.printed.filter((s) => /command 0x|pointer|stopped/.test(s));
    check(
      "the driver had nothing to complain of",
      wrong.length === 0,
      wrong[0],
    );
  });
}

console.log(`${checks} checks, ${failures} failures (seed ${seed})`);
process.exit(failures === 0 ? 0 : 1);
