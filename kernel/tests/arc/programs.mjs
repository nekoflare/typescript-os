// Programs that make DRM's calls: the POSIX kernel's part of them
// (src/posix/drm.ts, drm/ and space.ts, bundled by esbuild), on whatever
// GPU there is: drmtest.mjs has one of its own, cases/drm.mjs the driver
// (drivers/arc) on the simulated card. A program here is what Mesa's drivers
// are: the calls are theirs, with their structures (<drm-uapi/xe_drm.h>).
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KERNEL = path.resolve(HERE, "../..");
export const PAGE = 4096;
export const MIB = 1 << 20;
const G4 = 2 ** 32;
/** Kinds of engines. */
export const RENDER = 0;
export const COPY = 1;
export const COMPUTE = 4;

// ---------------------------------------------------------------- the kernel

/** Set while a kernel is loaded: whose it is. */
const T = (globalThis.__drmtest = { machine: null });
const M = "const { machine: M } = globalThis.__drmtest;";
const contents = {
  "jsos:intrinsics": `${M}
    export const print = (s) => M.print(s);
    export const timeNow = () => M.now;
    export const agentAlive = () => M.alive;
    export const machineInfo = () => ({ memory: 1 << 30 });
    export const sharedHandle = () => { throw new Error("nothing's shared here"); };
    export const sharedAdopt = sharedHandle;`,
  "@/globals": `${M}
    export const queueMicrotask = globalThis.queueMicrotask;
    export const setInterval = (f, ms) => M.every(f, ms);
    export const clearInterval = (n) => M.never(n);
    export const onPeer = (f) => void (M.hears = f);
    export const postPeer = (to, kind, v) => M.post(to, kind, v);
    export const awaitPeer = () => { throw new Error("nobody waits so here"); };`,
  "@/hw/dma": `export const dmaPages = () => { throw new Error("there's no DMA memory here"); };`,
  "@/hw/pci/pci": `export const address = () => "0000:0c:00.0";`,
  "@/hw/device": `export class Device {}`,
  "@/fs/client": `export {};`,
  "./calls": `
    import { EBADF, EMFILE, fail } from "./src/posix/errno";
    export const fileOf = (t, fd) => t.fds[fd] ?? fail(EBADF);
    export const newFd = (t, f) => {
      let n = t.fds.findIndex((x) => x == null);
      if (n < 0) n = t.fds.length;
      if (n >= 1024) { f.ref().unref(); fail(EMFILE); }
      t.fds[n] = f.ref();
      return n;
    };`,
};
const shims = {
  name: "shims",
  setup(b) {
    b.onResolve({ filter: /^(jsos:|@\/)/ }, (a) =>
      a.path in contents ? { path: a.path, namespace: "shim" } : undefined,
    );
    b.onResolve({ filter: /^\.\.?\/calls$/ }, () => ({
      path: "./calls",
      namespace: "shim",
    }));
    b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
      contents: contents[a.path],
      loader: "js",
      resolveDir: KERNEL,
    }));
  },
};
const out = path.join(os.tmpdir(), `jsos-drmtest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export { addNativeGpu } from "./src/gpu/native/gpu";
      export { openNative } from "./src/gpu/native/client";
      export { Drm, RENDER } from "./src/posix/drm";
      export { XeCard } from "./src/posix/drm/xe";
      export { Fence, all, DONE } from "./src/posix/drm/fence";
      export { SyncObject, SyncObjects } from "./src/posix/drm/sync";
      export { SyncFile } from "./src/posix/drm/syncfile";
      export { AddressSpace } from "./src/posix/space";
      export { Pool, OutOfMemory } from "./src/posix/pool";
      export { MemoryFile } from "./src/posix/vfs";
      export * as errno from "./src/posix/errno";
      export { serialize } from "./src/clone";
      export { io, ior, iow, iowr } from "./src/posix/abi";`,
    resolveDir: KERNEL,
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

let loads = 0;

const settle = () => new Promise((r) => setImmediate(r));

/**
 * The kernel around the POSIX one, and its clock. What it's on says the rest:
 * `now`, at() and never(), every(), pass(end, until), post() to other
 * agents, page(phys): 4 KiB of the machine's memory or the card's as the CPU
 * has it, print() and fail().
 */
export class System {
  /** `memory`: the pool's, { bytes, phys }. */
  async load(memory) {
    T.machine = this;
    const k = (this.k = await import(`${pathToFileURL(out)}?${loads++}`));
    const { bytes, phys } = memory;
    this.base = phys;
    const frames = bytes.length / PAGE;
    const free = Array.from({ length: frames - 2 }, (_, i) => frames - 1 - i);
    this.pool = new k.Pool({
      memory: { bytes, lo: 0, hi: 0, phys },
      lend: (n) => Int32Array.from(free.splice(-n)),
      give: (f) => free.push(...f),
      free: () => free.length,
    });
    this.whole = this.pool.available;
    this.waiting = new Set();
  }
  /** Programs have that GPU: agent `agent`'s, the first there. */
  async attach(agent) {
    const { k } = this;
    this.client = await this.wait(k.openNative({ kind: "xe", agent, gpu: 1 }));
    this.card = new k.XeCard(
      this.client,
      this.pool,
      (s) => this.print(s),
      // (Those that were woken between the agent's turns go on only if the kernel's told to.)
      () => this.go(),
    );
    this.drm = new k.Drm();
    this.drm.attach([this.card]);
  }
  /** Lets things happen until `until` says so (true), or for so long. Several may wait at once: there's one clock. */
  run(ms, until = () => false) {
    return new Promise((go) => {
      this.waits.push({ end: this.now + ms, until, go });
      if (this.waits.length === 1) void this.tick();
    });
  }
  waits = [];
  async tick() {
    while (this.waits.length > 0) {
      const over = this.waits.filter((w) => w.until() || w.end <= this.now);
      if (over.length === 0) {
        await this.pass(Math.min(...this.waits.map((w) => w.end)), () =>
          this.waits.some((w) => w.until()),
        );
        continue;
      }
      this.waits = this.waits.filter((w) => !over.includes(w));
      for (const w of over) w.go(w.until());
      await settle();
    }
  }
  /** Threads that were woken go on. */
  go() {
    for (const t of this.waiting) t.goes = true;
    this.waiting.clear();
  }
  async wait(p, ms = 100000) {
    let r = null;
    p.then(
      (value) => (r = { value }),
      (error) => (r = { error }),
    );
    if (!(await this.run(ms, () => r !== null)))
      throw new Error("it's never answered");
    if (r.error) throw r.error;
    return r.value;
  }
}

// ---------------------------------------------------------------- programs

const BLOCKED = { blocked: true };
/** Where a program's memory for calls is. */
export const HEAP = 0x10000000;
const HEAP_SIZE = 1 * MIB;

/** A structure: offsets, each with a value (numbers of 4 bytes, [n] of 8, or {u16}). */
export function fill(size, fields) {
  const b = new Uint8Array(size);
  const d = new DataView(b.buffer);
  for (const [at, v] of Object.entries(fields)) {
    const o = Number(at);
    if (typeof v === "number") d.setUint32(o, v >>> 0, true);
    else if (typeof v === "bigint") d.setBigUint64(o, v, true);
    else if (Array.isArray(v)) {
      d.setUint32(o, v[0] % G4, true);
      d.setUint32(o + 4, Math.floor(v[0] / G4), true);
    } else d.setUint16(o, v.u16, true);
  }
  return b;
}
export const u32 = (b, at) =>
  new DataView(b.buffer, b.byteOffset).getUint32(at, true);
export const i32 = (b, at) =>
  new DataView(b.buffer, b.byteOffset).getInt32(at, true);
export const u16 = (b, at) =>
  new DataView(b.buffer, b.byteOffset).getUint16(at, true);
export const u64 = (b, at) => u32(b, at + 4) * G4 + u32(b, at);

/** A program with one thread. */
export class Program {
  constructor(m, { root = false, space = null } = {}) {
    this.m = m;
    this.fds = [];
    this.call = {};
    this.timedOut = false;
    this.goes = false;
    this.queues = [];
    this.space = space ?? new m.k.AddressSpace(m.pool);
    this.proc = { space: this.space, euid: root ? 0 : 1000 };
    this.kernel = {
      pool: m.pool,
      room: (n) => (root ? n : n - Math.floor(n / 8)),
      now: () => m.now,
      nodes: { orWait() {} },
    };
    if (space === null) {
      this.map(HEAP, HEAP_SIZE, null, 0, false);
      this.heap = HEAP;
      this.fd = this.open();
    }
  }
  open(render = true) {
    const node = { users: 0, locks: null, released() {} };
    const minor = render ? this.m.k.RENDER : 0;
    const f = this.m.drm.open(node, this, 2, minor).ref();
    this.fds.push(f);
    return this.fds.length - 1;
  }
  get card() {
    return this.fds[this.fd];
  }
  close(fd) {
    this.fds[fd].unref();
    this.fds[fd] = null;
  }

  // ------------------------------------------------------------ memory

  map(start, size, source, offset, shared, prot = 3) {
    this.space.add({
      start,
      end: start + size,
      prot,
      shared,
      source,
      offset,
      stack: false,
      name: "",
    });
  }
  mmap(size, source, offset = 0) {
    const at = this.space.findFree(size, 0);
    this.map(at, size, source, offset, source !== null);
    return at;
  }
  munmap(at, size) {
    this.space.unmap(at, at + size);
  }
  /** What the CPU has at an address of the program's, through its page tables. */
  cpu(at, write) {
    if (this.space.fault(at, write ? 2 : 1) !== 0) return null;
    const { pool } = this.m;
    let table = this.space.root;
    for (let level = 3; ; level--) {
      const i = Math.floor(at / PAGE / 512 ** level) % 512;
      const lo = pool.i32[(table << 10) + i * 2];
      const hi = pool.i32[(table << 10) + i * 2 + 1];
      if ((lo & 1) === 0 || (level === 0 && write && !(lo & 2))) {
        this.m.fail("a page isn't there after its fault");
        return null;
      }
      const pfn = (hi & 0xfffff) * 0x100000 + (lo >>> 12);
      if (level > 0) table = pfn - this.m.base / PAGE;
      else return this.m.page(pfn * PAGE);
    }
  }
  poke(at, words) {
    words.forEach((v, i) => {
      const a = at + i * 4;
      const p = this.cpu(a, true);
      if (p !== null)
        new DataView(p.buffer, p.byteOffset).setUint32(a % PAGE, v >>> 0, true);
    });
  }
  peek(at) {
    const p = this.cpu(at, false);
    return p === null ? null : u32(p, at % PAGE);
  }
  /** Room in its heap for something, for a call. */
  put(bytes) {
    if (this.heap + bytes.length > HEAP + HEAP_SIZE) this.heap = HEAP;
    const at = this.heap;
    this.heap += Math.ceil(bytes.length / 8) * 8;
    if (!this.space.write(at, bytes))
      this.m.fail("a program can't write its heap");
    return at;
  }
  get(at, n) {
    const b = new Uint8Array(n);
    if (!this.space.read(at, b)) this.m.fail("a program can't read its heap");
    return b;
  }

  // ------------------------------------------------------------ the kernel's Thread

  readBytes(at, n) {
    const b = new Uint8Array(n);
    if (n > 0 && !this.space.read(at, b)) this.m.k.errno.fail(EFAULT(this.m));
    return b;
  }
  writeBytes(at, b) {
    if (b.length > 0 && !this.space.write(at, b))
      this.m.k.errno.fail(EFAULT(this.m));
  }
  watch(q) {
    q.waiters.add(this);
    this.queues.push(q);
  }
  block(queues, deadline = Infinity) {
    for (const q of queues) this.watch(q);
    if (deadline !== Infinity)
      this.timer = this.m.at(Math.max(0, deadline - this.m.now), () => {
        this.timer = null;
        this.timedOut = this.goes = true;
      });
    throw BLOCKED;
  }
  unwatch() {
    for (const q of this.queues.splice(0)) q.waiters.delete(this);
    if (this.timer) this.m.never(this.timer);
    this.timer = null;
  }
  wake() {
    this.m.waiting.add(this);
  }

  // ------------------------------------------------------------ calls

  /** One try at a call: "blocked", what came of it, or the error. */
  once(fd, request, data) {
    const b = data.slice();
    this.goes = false;
    const { SysError } = this.m.k.errno;
    try {
      this.fds[fd].control(this, request, b);
    } catch (e) {
      if (e === BLOCKED) return "blocked";
      this.over();
      this.m.go();
      if (e instanceof SysError) return e;
      if (e instanceof this.m.k.OutOfMemory) return new SysError(12);
      throw e;
    }
    this.over();
    this.m.go();
    return b;
  }
  over() {
    this.unwatch();
    const f = this.call.cleanup;
    this.call = {};
    this.timedOut = false;
    f?.();
  }
  async ioctl(fd, request, data) {
    for (;;) {
      const r = this.once(fd, request, data);
      if (r !== "blocked") return r;
      if (!(await this.m.run(200000, () => this.goes || this.dead)))
        throw new Error(`a program waits for ever in ${request.toString(16)}`);
      if (this.dead) return "dead";
      this.unwatch();
    }
  }
  /** One of xe's calls, which has to work: its structure afterwards. */
  async xe(n, size, fields) {
    return this.good(`xe ${n}`, await this.tryXe(n, size, fields));
  }
  tryXe(n, size, fields) {
    const request = this.m.k.iowr("d", 0x40 + n, size);
    return this.ioctl(this.fd, request, fill(size, fields));
  }
  async drm(n, size, fields) {
    return this.good(
      `drm ${n.toString(16)}`,
      await this.tryDrm(n, size, fields),
    );
  }
  tryDrm(n, size, fields) {
    const make = n === 9 ? this.m.k.iow : this.m.k.iowr;
    return this.ioctl(this.fd, make("d", n, size), fill(size, fields));
  }
  good(what, r) {
    if (r instanceof Uint8Array || r === "dead") return r;
    this.m.fail(`${what} fails: ${r}`);
    throw new Error(`${what}: ${r}`);
  }

  // ------------------------------------------------------------ as Mesa does it

  async query(n) {
    const size = u32(await this.xe(0, 40, { 8: n }), 12);
    const at = this.put(new Uint8Array(size));
    await this.xe(0, 40, { 8: n, 12: size, 16: [at] });
    return this.get(at, size);
  }
  async syncobj(flags = 0) {
    return u32(await this.drm(0xbf, 8, { 4: flags }), 0);
  }
  /** struct drm_xe_sync, some of them. */
  syncs(list) {
    const b = new Uint8Array(48 * Math.max(1, list.length));
    list.forEach(({ handle, point = 0, signal = false }, i) =>
      b.set(
        fill(48, {
          8: point > 0 ? 1 : 0,
          12: signal ? 1 : 0,
          16: handle,
          24: [point],
        }),
        i * 48,
      ),
    );
    return this.put(b);
  }
  async vm(scratch = true) {
    return u32(await this.xe(3, 32, { 8: scratch ? 1 : 0 }), 12);
  }
  engines(list) {
    const b = new Uint8Array(list.length * 8);
    list.forEach(([kind, instance], i) =>
      b.set(fill(8, { 0: { u16: kind }, 2: { u16: instance } }), i * 8),
    );
    return this.put(b);
  }
  /** Extensions that set properties: [property, value]. */
  properties(list) {
    let next = 0;
    for (const [property, value] of list)
      next = this.put(fill(48, { 0: [next], 16: property, 24: [value] }));
    return next;
  }
  async queue(vm, kind = RENDER, properties = [[0, 1]]) {
    const r = await this.xe(6, 48, {
      0: [this.properties(properties)],
      8: { u16: 1 },
      10: { u16: 1 },
      12: vm,
      24: [this.engines([[kind, 0]])],
    });
    return u32(r, 20);
  }
  async create(size, { placement = 2, flags = 8, vm = 0, caching = 2 } = {}) {
    const r = await this.xe(1, 56, {
      8: [size],
      16: placement,
      20: flags,
      24: vm,
      32: { u16: caching },
    });
    return u32(r, 28);
  }
  /** A buffer's memory, mapped as Mesa does. */
  async mapped(handle, size) {
    const r = await this.xe(2, 40, { 8: handle });
    const part = this.card.mapping(u64(r, 16), size);
    if (part === null) throw new Error("a buffer can't be mapped");
    return this.mmap(size, part.source, part.offset);
  }
  bindOp({
    op = 0,
    handle = 0,
    pat = 0,
    offset = 0,
    size = 0,
    va = 0,
    flags = 0,
  }) {
    return fill(80, {
      8: handle,
      12: { u16: pat },
      16: [offset],
      24: [size],
      32: [va],
      40: op,
      44: flags,
    });
  }
  tryBind(vm, ops, syncs = [], queue = 0) {
    const data = fill(136, {
      8: vm,
      12: queue,
      20: ops.length,
      108: syncs.length,
      112: [syncs.length === 0 ? 0 : this.syncs(syncs)],
    });
    const list = ops.map((o) => this.bindOp(o));
    if (list.length === 1) data.set(list[0], 24);
    else if (list.length > 1) {
      const all = new Uint8Array(80 * list.length);
      list.forEach((o, i) => all.set(o, i * 80));
      data.set(fill(8, { 0: [this.put(all)] }), 24);
    }
    return this.ioctl(this.fd, this.m.k.iow("d", 0x45, 136), data);
  }
  async bind(...a) {
    return this.good("a bind", await this.tryBind(...a));
  }
  tryExec(queue, address, syncs = [], batches = 1) {
    return this.ioctl(
      this.fd,
      this.m.k.iow("d", 0x49, 56),
      fill(56, {
        8: queue,
        12: syncs.length,
        16: [syncs.length === 0 ? 0 : this.syncs(syncs)],
        24: [address],
        32: { u16: batches },
      }),
    );
  }
  async exec(...a) {
    return this.good("a job", await this.tryExec(...a));
  }
  /** SYNCOBJ_WAIT, as long as it takes, or until that time. */
  waitFor(handles, { until = null, flags = 1 } = {}) {
    return this.tryDrm(0xc3, 40, {
      0: [this.put(new Uint8Array(Uint32Array.from(handles).buffer))],
      8: until === null ? 0x7fffffffffffffffn : [until * 1e6],
      16: handles.length,
      20: flags,
    });
  }
  waitPoints(list, { until = null, flags = 1 } = {}) {
    const points = new BigUint64Array(list.map(([, p]) => BigInt(p)));
    const handles = Uint32Array.from(list.map(([h]) => h));
    return this.tryDrm(0xca, 48, {
      0: [this.put(new Uint8Array(handles.buffer))],
      8: [this.put(new Uint8Array(points.buffer))],
      16: until === null ? 0x7fffffffffffffffn : [until * 1e6],
      24: handles.length,
      28: flags,
    });
  }
  async banned(queue) {
    return u32(await this.xe(8, 40, { 8: queue }), 16);
  }
  closeHandle(handle) {
    return this.tryDrm(9, 8, { 0: handle });
  }
  async share(handle) {
    return i32(await this.drm(0x2d, 12, { 0: handle, 4: 2 }), 8);
  }

  /** It ends, wherever it is: in a call, too. */
  kill() {
    this.dead = true;
    this.over();
    for (const f of this.fds.splice(0)) f?.unref();
    this.space.destroy();
  }
}
const EFAULT = (m) => m.k.errno.EFAULT;
/** Whether a call failed with that. */
export const is = (r, error) => String(r).startsWith(`${error} (`);
