// DRM's driver `xe` as programs have it (src/posix/drm.ts and drm/), over the
// layer that speaks to a GPU's driver in its agent (src/gpu/native/), against
// a GPU that's written here: address spaces, queues and memory as NativeOps
// (native/gpu.ts) promises them, late, out of order where nothing says
// otherwise, and carrying out batches of a small language, whose addresses it
// looks up as they're bound by then. What it reaches must be somebody's: a
// page that was given back and is touched all the same is a failure, and so
// is a mapping that changes while a job that was submitted before may use it.
//
// Programs have address spaces of their own (src/posix/space.ts), so what
// they map of video memory is read and written through their page tables, as
// their CPU would. What Mesa's drivers do (iris, anv) is done as they do it:
// with the structures of Mesa's own <drm-uapi/*.h>, by the same calls in the
// same order. Then everything at random, by programs that come and are killed.
//
//   node tests/arc/drmtest.mjs [SEED] [ROUNDS] [-v] [FILTER]     (from kernel/)
import {
  COMPUTE,
  COPY,
  HEAP,
  MIB,
  PAGE,
  Program,
  RENDER,
  System,
  fill,
  i32,
  is,
  u16,
  u32,
  u64,
} from "./programs.mjs";

const VERBOSE = process.argv.includes("-v");
const args = process.argv.slice(2).filter((a) => a !== "-v");
const numbers = args.filter((a) => /^\d+$/.test(a)).map(Number);
const FILTER = args.find((a) => !/^\d+$/.test(a)) ?? "";
const seed = numbers[0] ?? 1;
const ROUNDS = numbers[1] ?? 3000;

const G4 = 2 ** 32;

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
const same = (what, a, b) => check(what, a === b, `${a}, not ${b}`);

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
const pick = (all) => all[random(all.length)];

// ---------------------------------------------------------------- the GPU

/** Where the pool's memory is, and the card's. */
const POOL = 0x140000000;
const BAR = 0x7800000000;

// What a batch says, in words of 32 bits: each address is two.
const END = 0;
const STORE = 1; // address, value
const MOVE = 2; // from, to, bytes
const HANG = 3;
const JUMP = 4; // address

const FACTS = {
  device: 0xe20b,
  revision: 0,
  subsystem: [0x1849, 0x6020],
  gmdid: (20 << 22) | (1 << 14) | 4,
  pci: "0000:0c:00.0",
  clockHz: 19200000,
  engines: [
    { kind: RENDER, instance: 0 },
    { kind: COPY, instance: 0 },
    { kind: COMPUTE, instance: 0 },
  ],
  topology: {
    geometry: Uint32Array.of(0xf0fff, 0, 0),
    compute: Uint32Array.of(0xf0fff, 0, 0),
    eus: 0xff,
    nodes: 0x2f,
    banks: 0xf,
  },
  table: Uint8Array.from({ length: 96 }, (_, i) => i),
  submission: [1, 38, 1],
};
const RESERVED = [16, 17, 18, 19];

/** The GPU's driver, as native/gpu.ts has it: every answer takes a while. */
class Gpu {
  /** Buffers by number, spaces, queues. */
  buffers = new Map();
  spaces = new Map();
  queues = new Map();
  last = 0;
  /** Video memory: which pages are whose, and what's in them. */
  owner;
  pages = new Map();
  hangs = 0;
  jobs = 0;
  copies = 0;
  /** While it's not null, nothing's done: what's to be done is here. */
  held = null;

  constructor(m, vram) {
    this.m = m;
    this.owner = new Array(vram / PAGE).fill(0);
    this.facts = { ...FACTS, vram: { total: vram, visible: vram } };
  }
  late(ms = 3) {
    return new Promise((go) => {
      const after = () => this.m.at(random(ms * 10) / 10, go);
      if (this.held !== null) this.held.push(after);
      else after();
    });
  }
  hold() {
    this.held = [];
  }
  release() {
    const all = this.held ?? [];
    this.held = null;
    for (const f of all) f();
  }
  used() {
    return this.owner.filter((x) => x !== 0).length * PAGE;
  }

  // Memory, by its physical address.
  page(phys) {
    if (phys >= BAR) {
      const n = Math.floor((phys - BAR) / PAGE);
      let p = this.pages.get(n);
      if (p === undefined) this.pages.set(n, (p = new Uint8Array(PAGE)));
      return p;
    }
    const at = Math.floor((phys - POOL) / PAGE) * PAGE;
    return this.m.bytes.subarray(at, at + PAGE);
  }
  /** Bytes the GPU reads or writes: whoever's they are has to have them there still. */
  reach(phys, buffer) {
    if (!this.buffers.has(buffer.n) || buffer.freed)
      fail(`the GPU reaches memory that was given back (${buffer.n})`);
    return this.page(phys);
  }

  async make(size) {
    if (!(size > 0) || size % PAGE !== 0) fail(`a buffer of ${size} bytes`);
    await this.late();
    const want = size / PAGE;
    const free = [];
    for (let i = 0; i < this.owner.length && free.length < want; i++)
      if (this.owner[i] === 0) free.push(i);
    if (free.length < want) throw new RangeError("video memory is full");
    const n = ++this.last;
    const ranges = [];
    for (const i of free) {
      this.owner[i] = n;
      this.pages.delete(i);
      const end = ranges[ranges.length - 1];
      if (end !== undefined && end.phys + end.length === BAR + i * PAGE)
        end.length += PAGE;
      else ranges.push({ phys: BAR + i * PAGE, length: PAGE });
    }
    this.buffers.set(n, { n, ranges, size, video: true, freed: false });
    return { buffer: n, ranges };
  }
  adopt(ranges) {
    const n = ++this.last;
    for (const r of ranges) {
      if (r.phys % PAGE !== 0 || r.length % PAGE !== 0 || r.length === 0)
        fail("a stretch that isn't whole pages");
      if (r.phys < POOL || r.phys + r.length > POOL + this.m.bytes.length)
        fail("a stretch that isn't of the machine's memory");
      for (let i = 0; i < r.length; i += PAGE)
        if (this.m.pool.refs[(r.phys + i - POOL) / PAGE] < 1)
          fail("a page that's nobody's is given to the GPU");
    }
    const size = ranges.reduce((s, r) => s + r.length, 0);
    this.buffers.set(n, { n, ranges, size, video: false, freed: false });
    return n;
  }
  async free(n) {
    const b = this.buffers.get(n);
    // It's unbound everywhere, and only then forgotten.
    await this.late();
    for (const s of this.spaces.values())
      for (const [va, p] of s.pages) if (p.buffer === b) s.pages.delete(va);
    await this.late();
    b.freed = true;
    this.buffers.delete(n);
    if (b.video)
      for (const r of b.ranges)
        for (let i = 0; i < r.length; i += PAGE)
          this.owner[(r.phys + i - BAR) / PAGE] = 0;
  }
  async space(scratch) {
    const n = ++this.last;
    this.spaces.set(n, { n, scratch, pages: new Map(), using: new Set() });
    await this.late();
    return n;
  }
  async endSpace(n) {
    const s = this.spaces.get(n);
    if (s === undefined) return fail("a space ends twice");
    for (const q of this.queues.values()) if (q.space === s) await q.ending;
    await this.late();
    this.spaces.delete(n);
  }
  physical(b, offset) {
    for (const r of b.ranges) {
      if (offset < r.length) return r.phys + offset;
      offset -= r.length;
    }
    return null;
  }
  async bind(n, all) {
    const s = this.spaces.get(n);
    await this.late();
    if (this.m.noTables) throw new RangeError("no memory for tables");
    for (const b of all) {
      if (b.pat >= 28 || RESERVED.includes(b.pat)) fail(`PAT index ${b.pat}`);
      if (b.va % PAGE !== 0 || b.size % PAGE !== 0 || b.size === 0)
        fail("a bind that isn't whole pages");
      if (b.va < 0 || b.va + b.size > 2 ** 48) fail("a bind out of bounds");
      if (typeof b.what !== "string") {
        const o = this.buffers.get(b.what.buffer);
        if (o === undefined || o.freed) return fail("a bind of nothing");
        if (b.what.offset < 0 || b.what.offset % PAGE !== 0)
          fail(`a bind from byte ${b.what.offset} of a buffer`);
        if (b.what.offset + b.size > o.size) fail("a bind past a buffer's end");
      }
      // (Null binds can be huge: they're noted where something's asked.)
      if (b.what === "null" && b.size > 64 * MIB) {
        s.zeroes = { va: b.va, size: b.size };
        continue;
      }
      for (let i = 0; i < b.size; i += PAGE) {
        const page = (b.va + i) / PAGE;
        // Whoever was submitted before, and may use it, has to be done.
        for (const u of s.using)
          if (u.pages.has(page))
            fail("a page changes under a job that uses it");
        if (b.what === "none") s.pages.delete(page);
        else if (b.what === "null") s.pages.set(page, { zero: true });
        else
          s.pages.set(page, {
            buffer: this.buffers.get(b.what.buffer),
            at: this.physical(
              this.buffers.get(b.what.buffer),
              b.what.offset + i,
            ),
            write: b.write,
          });
      }
    }
    await this.late();
  }
  async queue(space, kind, o, banned) {
    const s = this.spaces.get(space);
    if (s === undefined) return fail("a queue of no space");
    if (
      !FACTS.engines.some((e) => e.kind === kind && e.instance === o.instance)
    )
      fail("a queue of no engine");
    if (o.priority < 0 || o.priority > 3) fail(`priority ${o.priority}`);
    await this.late();
    if (this.m.noQueues) throw new RangeError("no memory for a context");
    const n = ++this.last;
    this.queues.set(n, {
      n,
      space: s,
      kind,
      o,
      banned,
      why: null,
      chain: Promise.resolve(),
    });
    return n;
  }
  endQueue(n) {
    const q = this.queues.get(n);
    if (q === undefined || q.ending !== undefined)
      return fail("a queue ends twice");
    return (q.ending = this.stop(q));
  }
  async stop(q) {
    q.why ??= "it was ended";
    q.stop?.();
    await q.chain.catch(() => {});
    await this.late();
    this.queues.delete(q.n);
  }
  run(n, batch) {
    const q = this.queues.get(n);
    if (batch !== null && !(batch >= 0 && batch < 2 ** 48 && batch % 8 === 0))
      fail(`a batch at ${batch}`);
    const p = q.chain.then(async () => {
      if (q.why !== null) throw new Error(q.why);
      if (batch === null) return;
      this.jobs++;
      await this.carryOut(q, batch);
    });
    q.chain = p.catch(() => {});
    return p;
  }
  /** A stretch of a space's memory, page by page. */
  *walk(q, va, bytes, write, job) {
    const s = q.space;
    for (let i = 0; i < bytes;) {
      const at = va + i;
      const n = Math.min(PAGE - (at % PAGE), bytes - i);
      const page = Math.floor(at / PAGE);
      job.pages.add(page);
      const p = s.pages.get(page);
      const zeroes =
        s.zeroes !== undefined &&
        at >= s.zeroes.va &&
        at < s.zeroes.va + s.zeroes.size;
      if (p === undefined && !s.scratch && !zeroes)
        throw new Error(`nothing's at ${at.toString(16)}`);
      if (p === undefined || p.zero) yield { i, n, m: null };
      else {
        if (write && !p.write)
          throw new Error(`${at.toString(16)} is read-only`);
        const m = this.reach(p.at, p.buffer);
        yield { i, n, m: m.subarray(at % PAGE, (at % PAGE) + n) };
      }
      i += n;
    }
  }
  read(q, va, bytes, job) {
    const b = new Uint8Array(bytes);
    for (const { i, m } of this.walk(q, va, bytes, false, job))
      if (m !== null) b.set(m, i);
    return b;
  }
  write(q, va, b, job) {
    for (const { i, n, m } of this.walk(q, va, b.length, true, job))
      m?.set(b.subarray(i, i + n));
  }
  async carryOut(q, at) {
    const job = { pages: new Set() };
    q.space.using.add(job);
    try {
      for (let steps = 0; ; steps++) {
        if (steps % 3 === 0) await this.late();
        if (q.why !== null) throw new Error(q.why);
        const w = new Uint32Array(this.read(q, at, 24, job).buffer);
        const address = (i) => w[i + 1] * G4 + w[i];
        if (w[0] === END) return;
        if (w[0] === STORE) {
          const v = Uint32Array.of(w[3]);
          this.write(q, address(1), new Uint8Array(v.buffer), job);
          at += 16;
        } else if (w[0] === MOVE) {
          const b = this.read(q, address(1), w[5], job);
          await this.late();
          this.write(q, address(3), b, job);
          at += 24;
        } else if (w[0] === JUMP) at = address(1);
        else if (w[0] === HANG) {
          this.hangs++;
          await new Promise((go) => {
            q.stop = go;
            this.m.at(5000, go);
          });
          throw new Error(q.why ?? "it hung");
        } else throw new Error(`what's ${w[0]}?`);
      }
    } catch (e) {
      if (q.why === null) {
        q.why = e.message;
        q.banned(e.message);
      }
      throw e;
    } finally {
      q.space.using.delete(job);
    }
  }
  async copy(from, to, r) {
    this.copies++;
    const [a, b] = [this.buffers.get(from), this.buffers.get(to)];
    if (a === undefined || b === undefined) return fail("a copy of nothing");
    if (
      !Object.values(r).every((x) => Number.isInteger(x) && x >= 0) ||
      !(r.width >= 1 && r.height >= 1) ||
      Math.min(r.stride, r.toStride) < r.width
    )
      fail(`rows that make no sense: ${JSON.stringify(r)}`);
    await this.late();
    for (let y = 0; y < r.height; y++)
      for (let x = 0; x < r.width; x += 4) {
        const f = this.physical(a, r.offset + y * r.stride + x);
        const t = this.physical(b, r.toOffset + y * r.toStride + x);
        if (f === null || t === null) return fail("a copy past a buffer's end");
        const m = this.reach(f, a);
        this.reach(t, b).set(m.subarray(f % PAGE, (f % PAGE) + 4), t % PAGE);
      }
    await this.late();
  }
}

// ---------------------------------------------------------------- the machine

const settle = () => new Promise((r) => setImmediate(r));

/** The clock, what's under way, and memory: programs' (the pool's) and the card's. */
class Machine extends System {
  now = 1000;
  timers = [];
  order = 0;
  printed = [];
  alive = true;
  noTables = false;
  noQueues = false;

  static async boot({ frames = 4096, vram = 16 * MIB } = {}) {
    const m = new Machine();
    m.bytes = new Uint8Array(frames * PAGE);
    await m.load({ bytes: m.bytes, phys: POOL });
    m.gpu = new Gpu(m, vram);
    m.gone = m.k.addNativeGpu({ pci: {}, path: () => "/pci/arc" }, m.gpu);
    await m.attach(7);
    return m;
  }
  fail(what) {
    fail(what);
  }
  page(phys) {
    return this.gpu.page(phys);
  }
  print(s) {
    this.printed.push(s);
    if (VERBOSE) console.log(`  | ${s}`);
  }
  at(ms, f) {
    const t = { at: this.now + ms, order: this.order++, f };
    this.timers.push(t);
    return t;
  }
  every(f, ms) {
    const t = this.at(ms, () => {
      f();
      if (t.live) Object.assign(t, { at: this.now + ms, order: this.order++ });
      if (t.live) this.timers.push(t);
    });
    t.live = true;
    t.idle = true;
    return t;
  }
  never(t) {
    t.live = false;
    this.timers = this.timers.filter((x) => x !== t);
  }
  /** Both sides are here (this one agent 5, the GPU's 7): what they say takes a while, and comes in order. */
  post(to, kind, v) {
    if (to === 0) return true;
    if (to === 7 && !this.alive) return false;
    const bytes = this.k.serialize(v);
    // (Never one before another that was sent sooner.)
    this.last = Math.max(this.now + random(5) / 20, this.last ?? 0);
    const t = this.at(0, () => this.hears(to === 7 ? 5 : 7, kind, bytes));
    t.at = this.last;
    return true;
  }
  /** Until `end`, or `until` says so. */
  async pass(end, until) {
    for (;;) {
      await settle();
      if (until()) return;
      this.timers.sort((a, b) => a.at - b.at || a.order - b.order);
      const t = this.timers[0];
      if (t === undefined || t.at > end) return void (this.now = end);
      this.timers.shift();
      this.now = Math.max(this.now, t.at);
      t.f();
    }
  }
  /** Until nothing's under way. */
  async quiet() {
    await this.run(20000, () => this.timers.every((t) => t.idle));
    await this.run(50);
  }
  /** Nothing's left of what programs had. */
  async clean(leaked = 0) {
    await this.quiet();
    const { gpu, card, pool } = this;
    same("video memory in use", gpu.used(), 0);
    same("buffers the GPU has", gpu.buffers.size, 0);
    same("address spaces", gpu.spaces.size, 0);
    same("queues", gpu.queues.size, 0);
    same("frames that are missing", this.whole - pool.available, leaked);
    for (const [what, n] of Object.entries(card.has)) same(what, n, 0);
    same("things undone", card.undone, 0);
    same("queues known", card.queues.size, 0);
  }
}

/** A batch's words. */
export const store = (va, v) => [STORE, va % G4, Math.floor(va / G4), v];
export const move = (from, to, n) => [
  MOVE,
  from % G4,
  Math.floor(from / G4),
  to % G4,
  Math.floor(to / G4),
  n,
];

// ---------------------------------------------------------------- cases

const only = [];
async function test(what, f) {
  if (!what.includes(FILTER)) return;
  label = what;
  const before = failures;
  const start = performance.now();
  try {
    await f();
  } catch (e) {
    fail(e instanceof Error ? e.stack : String(e));
  }
  const ms = Math.round(performance.now() - start);
  console.log(`${failures === before ? "ok" : "FAILED"}: ${what} (${ms} ms)`);
  only.push(what);
}

await test("who it says it is", async () => {
  const m = await Machine.boot();
  const p = new Program(m);
  const { iowr, ior } = m.k;
  // drmGetVersion, as intel_get_kmd_type does.
  const [name, desc] = [p.put(new Uint8Array(16)), p.put(new Uint8Array(32))];
  const v = p.good(
    "GET_VERSION",
    await p.ioctl(
      p.fd,
      iowr("d", 0, 64),
      fill(64, { 16: [16], 24: [name], 48: [32], 56: [desc] }),
    ),
  );
  same("major", u32(v, 0), 1);
  same("the name's length", u64(v, 16), 2);
  const text = (at) => Buffer.from(p.get(at, 32)).toString().split("\0")[0];
  same("name", text(name).slice(0, 2), "xe");
  same("description", text(desc), "Intel Xe2 Graphics");
  for (const [cap, value] of [
    [5, 3],
    [6, 1],
    [0x13, 1],
    [0x14, 1],
  ])
    same(`cap ${cap}`, u64(await p.drm(0x0c, 16, { 0: [cap] }), 8), value);
  // OpenBSD's GET_PCIINFO, as the port libdrm asks.
  const i = p.good(
    "GET_PCIINFO",
    await p.ioctl(p.fd, ior("d", 0x15, 16), new Uint8Array(16)),
  );
  same("domain", u16(i, 0), 0);
  same("bus", i[2], 0x0c);
  same("device and function", i[3] * 8 + i[4], 0);
  same("vendor", u16(i, 6), 0x8086);
  same("device", u16(i, 8), 0xe20b);
  same("subsystem", `${u16(i, 10)}:${u16(i, 12)}`, `${0x1849}:${0x6020}`);
  p.kill();
  await m.clean();
});

await test("what it says there is, as Mesa reads it", async () => {
  const m = await Machine.boot();
  const p = new Program(m);
  const engines = await p.query(0);
  same("engines", u32(engines, 0), 3);
  same("their bytes", engines.length, 8 + 3 * 32);
  same("render", u16(engines, 8), 0);
  same("copy", u16(engines, 40), 1);
  same("compute", u16(engines, 72), 4);
  const regions = await p.query(1);
  same("regions", u32(regions, 0), 2);
  same("the machine's", u16(regions, 8) + u16(regions, 10), 0);
  same("its page", u32(regions, 12), 4096);
  check("it has some", u64(regions, 16) > 0);
  same("the card's class", u16(regions, 96), 1);
  same("and instance", u16(regions, 98), 1);
  same("its bytes", u64(regions, 104), 16 * MIB);
  same("those the CPU reaches", u64(regions, 120), 16 * MIB);
  const h = await p.create(MIB);
  same("those in use", u64(await p.query(1), 112), MIB);
  await p.closeHandle(h);
  const config = await p.query(2);
  same("parameters", u32(config, 0), 5);
  same("device and revision", u64(config, 8), 0xe20b);
  same("flags", u64(config, 16), 1 | 8 | 16);
  same("alignment", u64(config, 24), 4096);
  same("address bits", u64(config, 32), 48);
  same("priority", u64(config, 40), 1);
  const gts = await p.query(3);
  same("GTs", u32(gts, 0), 1);
  same("their bytes", gts.length, 8 + 96);
  same("the main one", u16(gts, 8), 0);
  same("clock", u32(gts, 20), 19200000);
  same("near memory", u64(gts, 24), 2);
  same("far memory", u64(gts, 32), 1);
  same("IP", `${u16(gts, 40)}.${u16(gts, 42)}.${u16(gts, 44)}`, "20.1.4");
  const table = await p.query(4);
  check(
    "the hardware's table",
    table.every((v, i) => v === i),
  );
  // The masks, as xe_query_topology goes through them.
  const topology = await p.query(5);
  const masks = new Map();
  for (let at = 0; at < topology.length;) {
    same("a mask's GT", u16(topology, at), 0);
    const n = u32(topology, at + 4);
    masks.set(u16(topology, at + 2), topology.subarray(at + 8, at + 8 + n));
    at += 8 + n;
  }
  same("types of masks", [...masks.keys()].join(), "1,2,3,5");
  same("cores that draw", u32(masks.get(1), 0), 0xf0fff);
  check("room for 8 slices of them", masks.get(1).length >= 7);
  same("L3 banks", u32(masks.get(3), 0), 0xf0ffff);
  same("EUs", u32(masks.get(5), 0), 0xff);
  check("in 64 bits", masks.get(5).length <= 8);
  const guc = await p.query(7);
  same("submission", [8, 12, 16].map((o) => u32(guc, o)).join("."), "1.38.1");
  const huc = p.put(fill(32, { 0: { u16: 1 } }));
  const ask = (n, size, at) => p.tryXe(0, 40, { 8: n, 12: size, 16: [at] });
  check("there's no HuC", is(await ask(7, 32, huc), "ENODEV"));
  for (const n of [6, 8, 9, 10])
    check(`query ${n}`, is(await ask(n, 0, 0), "ENODEV"));
  check("an unknown one", is(await ask(11, 0, 0), "EINVAL"));
  check("another size", is(await ask(2, 40, HEAP), "EINVAL"));
  check("nowhere to put it", is(await ask(2, 48, 0x5000), "EFAULT"));
  const r = new Program(m, { root: true });
  same("root's priority", u64(await r.query(2), 40), 2);
  r.kill();
  p.kill();
  await m.clean();
});

/** What iris has before it draws: an address space, the binds' timeline, queues. */
async function iris(m, options) {
  const p = new Program(m, options);
  p.space_ = await p.vm(true);
  p.timeline = await p.syncobj();
  p.point = 0;
  p.next = 0x100000000;
  p.queues_ = {
    render: await p.queue(p.space_, RENDER),
    compute: await p.queue(p.space_, COMPUTE),
    copy: await p.queue(p.space_, COPY),
  };
  /** A buffer, bound and mapped: as iris_bo_alloc and xe_gem_vm_bind_op do. */
  p.buffer = async (size, o = {}) => {
    const cached = o.caching === 1;
    const handle = await p.create(size, {
      vm: o.shared ? 0 : p.space_,
      ...o,
    });
    const va = p.next;
    p.next += Math.ceil(size / 65536) * 65536;
    await p.bind(
      p.space_,
      [{ handle, pat: cached ? 1 : 0, size, va }],
      [{ handle: p.timeline, point: ++p.point, signal: true }],
    );
    return { handle, va, size, at: await p.mapped(handle, size) };
  };
  p.unbind = (b) =>
    p.bind(
      p.space_,
      [{ op: 1, size: b.size, va: b.va }],
      [{ handle: p.timeline, point: ++p.point, signal: true }],
    );
  /** A batch in a buffer, submitted after all binds. */
  p.submit = async (batch, words, queue, syncs = []) => {
    p.poke(batch.at, [...words, END]);
    await p.exec(queue, batch.va, [
      ...syncs,
      { handle: p.timeline, point: p.point },
    ]);
  };
  return p;
}

await test("iris: a batch writes memory that its program maps", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const batch = await p.buffer(65536);
  const target = await p.buffer(3 * PAGE);
  const cached = await p.buffer(2 * PAGE, { placement: 1, caching: 1 });
  p.poke(target.at + PAGE, [77]);
  const done = await p.syncobj();
  await p.submit(
    batch,
    [
      ...store(target.va + 8, 0x1234),
      ...move(target.va, cached.va + PAGE - 8, 32),
      ...move(target.va + PAGE, cached.va, 4),
    ],
    p.queues_.render,
    [{ handle: done, signal: true }],
  );
  p.good("the wait", await p.waitFor([done]));
  same("what it stored", p.peek(target.at + 8), 0x1234);
  same("and copied across pages", p.peek(cached.at + PAGE), 0x1234);
  same("what the CPU wrote", p.peek(cached.at), 77);
  check(
    "the kernel doesn't read video memory for a program",
    !p.space.read(target.at, new Uint8Array(4)),
  );
  check("but the machine's", p.space.read(cached.at, new Uint8Array(4)));
  // It's idle: how iris asks before it destroys a queue.
  const idle = await p.syncobj();
  await p.exec(p.queues_.render, 0, [{ handle: idle, signal: true }], 0);
  p.good("the wait", await p.waitFor([idle]));
  // A mapping outlives its buffer's handle.
  await p.unbind(target);
  await p.closeHandle(target.handle);
  await m.quiet();
  same("it's there while it's mapped", p.peek(target.at + 8), 0x1234);
  const used = m.gpu.used();
  p.munmap(target.at, target.size);
  await m.quiet();
  same("and gone after that", m.gpu.used(), used - target.size);
  p.kill();
  await m.clean();
});

await test("a job waits for those before it", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const batches = [];
  for (let i = 0; i < 6; i++) batches.push(await p.buffer(PAGE));
  const t = await p.buffer(PAGE);
  // A chain across queues: each copies what the one before stored.
  const syncs = [];
  for (let i = 0; i < 6; i++) syncs.push(await p.syncobj());
  await p.submit(batches[0], store(t.va, 5), p.queues_.render, [
    { handle: syncs[0], signal: true },
  ]);
  const queues = Object.values(p.queues_);
  for (let i = 1; i < 6; i++)
    await p.submit(
      batches[i],
      move(t.va + (i - 1) * 4, t.va + i * 4, 4),
      queues[i % 3],
      [{ handle: syncs[i - 1] }, { handle: syncs[i], signal: true }],
    );
  p.good("the wait", await p.waitFor(syncs));
  same("the last has the first's", p.peek(t.at + 20), 5);
  p.kill();
  await m.clean();
});

await test("what's unbound stays for the jobs that use it", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const batch = await p.buffer(PAGE);
  const a = await p.buffer(PAGE);
  const b = await p.buffer(PAGE);
  p.poke(a.at, [1]);
  p.poke(b.at, [2]);
  const done = await p.syncobj();
  const words = [];
  for (let i = 0; i < 20; i++) words.push(...move(a.va, b.va + 64 + i * 4, 4));
  await p.submit(batch, words, p.queues_.render, [
    { handle: done, signal: true },
  ]);
  // At once another buffer is there instead, and the first is let go of.
  await p.bind(
    p.space_,
    [{ handle: b.handle, size: PAGE, va: a.va }],
    [{ handle: p.timeline, point: ++p.point, signal: true }],
  );
  await p.closeHandle(a.handle);
  p.munmap(a.at, PAGE);
  p.good("the wait", await p.waitFor([done]));
  for (let i = 0; i < 20; i++)
    same("what it copied", p.peek(b.at + 64 + i * 4), 1);
  p.kill();
  await m.clean();
});

await test("iris: a buffer that's shared, and shown", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const [w, h, stride] = [24, 9, 128];
  const offset = 256;
  const picture = await p.buffer(2 * PAGE, { shared: true, flags: 8 | 2 });
  const own = await p.buffer(PAGE);
  const batches = [await p.buffer(4 * PAGE), await p.buffer(4 * PAGE)];
  check(
    "an address space's own isn't to be shared",
    is(await p.tryDrm(0x2d, 12, { 0: own.handle, 4: 2 }), "EPERM"),
  );
  const fd = await p.share(picture.handle);
  const file = p.fds[fd];
  same("its size, as lseek says it", file.inode.size, 2 * PAGE);
  check("which can be asked for", file.seekable);
  const again = u32(await p.drm(0x2e, 12, { 8: fd }), 0);
  same("taken by who has it, it's the same", again, picture.handle);

  const { iow, iowr } = m.k;
  /** As iris_bo_export_sync_state: what's to be waited for, in a sync object. */
  const exported = async (flags = 3) => {
    const s = await p.syncobj();
    const e = p.good(
      "EXPORT_SYNC_FILE",
      await p.ioctl(fd, iowr("b", 2, 8), fill(8, { 0: flags, 4: 0xffffffff })),
    );
    await p.drm(0xc2, 16, { 0: s, 4: 1, 8: i32(e, 4) });
    p.close(i32(e, 4));
    return s;
  };
  /** And _import_sync_state, of what a job signals. */
  const imported = async (handle) => {
    const f = i32(await p.drm(0xc1, 16, { 0: handle, 4: 1 }), 8);
    p.good(
      "IMPORT_SYNC_FILE",
      await p.ioctl(fd, iow("b", 3, 8), fill(8, { 0: 2, 4: f })),
    );
    p.close(f);
  };
  const pixel = (frame, x, y) => ((frame << 16) | (y << 8) | x) >>> 0;
  const draw = async (frame) => {
    const words = [];
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        words.push(
          ...store(
            picture.va + offset + y * stride + x * 4,
            pixel(frame, x, y),
          ),
        );
    const before = await exported();
    const after = await p.syncobj();
    await p.submit(batches[frame > 100 ? 1 : 0], words, p.queues_.render, [
      { handle: before },
      { handle: after, signal: true },
    ]);
    await imported(after);
    return after;
  };
  const shape = { width: w, height: h, offset, stride, modifier: [0, 0] };
  check(
    "nothing past its end",
    file.shared.show({ ...shape, height: 64 }) === null,
  );
  check(
    "nothing that's tiled",
    file.shared.show({ ...shape, modifier: [1, 2] }) === null,
  );
  check(
    "no rows that overlap",
    file.shared.show({ ...shape, stride: 64 }) === null,
  );
  const shown = file.shared.show(shape);
  check("it can be shown", shown !== null);
  const seen = (rows, x, y) => {
    const at = rows.offset + y * rows.stride + x * 4;
    const frame = rows.memory.frameAt(Math.floor(at / PAGE));
    return m.pool.u32[(frame * PAGE + (at % PAGE)) / 4];
  };
  let drawn = 0;
  for (let frame = 1; frame <= 3; frame++) {
    await draw(frame);
    const watcher = { watch() {} };
    check("poll says it's being drawn", (file.poll(watcher) & 1) === 0);
    let rows;
    shown.fetch((r) => (rows = r));
    check("it isn't there at once", rows === undefined);
    // Drawing goes on at once: it has to wait until that was read.
    drawn = await draw(frame + 100);
    await m.run(10000, () => rows !== undefined);
    check("it's there", rows?.memory !== undefined);
    let right = 0;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        if (seen(rows, x, y) === pixel(frame, x, y)) right++;
    same("pixels that are right", right, w * h);
  }
  // Its program ends while it's shown: what's shown stays until it's let go of.
  // (What it has drawn by then: what's under way ends with it.)
  p.good("the wait", await p.waitFor([drawn]));
  let last = null;
  shown.fetch((r) => (last = r));
  p.kill();
  await m.run(10000, () => last !== null);
  same("the last frame", seen(last, 3, 4), pixel(103, 3, 4));
  shown.end();
  await m.clean();
});

await test("poll and waits on shared buffers and sync files", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const { iow, iowr } = m.k;
  const b = await p.buffer(PAGE, { shared: true });
  const batch = await p.buffer(PAGE);
  const fd = await p.share(b.handle);
  same("it's idle", p.fds[fd].poll(null), 5);
  const s = await p.syncobj();
  await p.submit(batch, store(b.va, 9), p.queues_.copy, [
    { handle: s, signal: true },
  ]);
  const f = i32(await p.drm(0xc1, 24, { 0: s, 4: 1 }), 8);
  p.good("import", await p.ioctl(fd, iow("b", 3, 8), fill(8, { 0: 1, 4: f })));
  same("who only reads it isn't in the way of who does", p.fds[fd].poll(p), 1);
  p.good("import", await p.ioctl(fd, iow("b", 3, 8), fill(8, { 0: 2, 4: f })));
  same("who writes it is", p.fds[fd].poll(p), 0);
  same("a sync file isn't over", p.fds[f].poll(p), 0);
  const info = p.good("info", await p.ioctl(f, iowr(">", 4, 56), fill(56, {})));
  same("its fences", u32(info, 40), 1);
  same("their status", i32(info, 32), 0);
  // The CPU's turn: it waits until it's been drawn.
  p.good("SYNC", await p.ioctl(fd, iow("b", 0, 8), fill(8, { 0: 1 })));
  same("then it's there", p.peek(b.at), 9);
  same("poll says so", p.fds[f].poll(null), 1);
  const at = p.put(new Uint8Array(80));
  const after = p.good(
    "info",
    await p.ioctl(f, iowr(">", 4, 56), fill(56, { 40: 1, 48: [at] })),
  );
  same("it's done", i32(after, 32), 1);
  same("each is", i32(p.get(at, 80), 64), 1);
  // sync_merge.
  const other = await p.syncobj(1);
  const g = i32(await p.drm(0xc1, 24, { 0: other, 4: 1 }), 8);
  const merged = p.good(
    "merge",
    await p.ioctl(f, iowr(">", 3, 48), fill(48, { 0: 0x6162, 32: g })),
  );
  same("both are over", p.fds[i32(merged, 36)].poll(null), 1);
  check(
    "not a sync file",
    is(await p.ioctl(f, iowr(">", 3, 48), fill(48, { 32: fd })), "ENOENT"),
  );
  check(
    "one of nothing",
    is(await p.tryDrm(0xc1, 16, { 0: await p.syncobj(), 4: 1 }), "EINVAL"),
  );
  p.kill();
  await m.clean();
});

await test("anv: queues of binds, sparse memory, all of a buffer's unbound", async () => {
  const m = await Machine.boot();
  const p = new Program(m);
  const vm = await p.vm(false);
  const queue = await p.queue(vm, RENDER, [
    [0, 1],
    [6, 1],
  ]);
  await m.quiet();
  const [made] = m.gpu.queues.values();
  same("the queue is as asked", made.o.noStateCacheFix, true);
  const binds = await p.queue(vm, 5, []);
  const size = 16 * PAGE;
  const [a, b] = [await p.create(size, { vm }), await p.create(size, { vm })];
  const [atA, atB] = [await p.mapped(a, size), await p.mapped(b, size)];
  const heap = 0x200000000;
  const line = await p.syncobj();
  // A sparse resource: all of it reads as 0 first.
  await p.bind(
    vm,
    [{ size: 64 * PAGE, va: heap, flags: 4 }],
    [{ handle: line, point: 1, signal: true }],
    binds,
  );
  // Pages of it get memory, from both, in one call.
  const pages = Array.from({ length: 8 }, (_, i) => ({
    handle: i % 2 === 0 ? a : b,
    size: PAGE,
    offset: i * PAGE,
    va: heap + i * 2 * PAGE,
  }));
  await p.bind(
    vm,
    pages,
    [
      { handle: line, point: 1 },
      { handle: line, point: 2, signal: true },
    ],
    binds,
  );
  p.poke(atB + PAGE, [55]);
  const code = await p.create(PAGE, { vm });
  const codeAt = await p.mapped(code, PAGE);
  await p.bind(
    vm,
    [{ handle: code, size: PAGE, va: 0x1000 }],
    [{ handle: line, point: 3, signal: true }],
  );
  const words = [
    ...move(heap + 2 * PAGE, heap, 4),
    // (Where there's no memory: it reads as 0, and what's written is nowhere.)
    ...store(heap + PAGE, 1),
    ...move(heap + PAGE, heap + 4, 4),
    ...store(heap + 14 * PAGE, 7),
  ];
  p.poke(atA + 4, [99]);
  p.poke(codeAt, [...words, END]);
  await p.exec(queue, 0x1000, [
    { handle: line, point: 3 },
    { handle: line, point: 4, signal: true },
  ]);
  p.good("the wait", await p.waitPoints([[line, 4]]));
  same("from one to the other", p.peek(atA), 55);
  same("nothing's 0", p.peek(atA + 4), 0);
  same("the last page", p.peek(atB + 7 * PAGE), 7);
  // All of one buffer's, wherever it is (as anv unbinds).
  await p.bind(
    vm,
    [{ op: 3, handle: b }],
    [{ handle: line, point: 5, signal: true }],
  );
  p.good("the wait", await p.waitPoints([[line, 5]]));
  const space = [...m.gpu.spaces.values()][0];
  const buffers = new Set([...space.pages.values()].map((x) => x.buffer?.n));
  same("what's bound still", buffers.size, 3);
  // Twice: there's nothing any more, and it's said to be done.
  await p.bind(
    vm,
    [{ op: 3, handle: b }],
    [{ handle: line, point: 6, signal: true }],
  );
  p.good("the wait", await p.waitPoints([[line, 6]]));
  // How it asks whether a queue of binds is idle.
  const idle = await p.syncobj();
  await p.bind(vm, [], [{ handle: idle, signal: true }], binds);
  p.good("the wait", await p.waitFor([idle]));
  p.kill();
  await m.clean();
});

await test("anv: a wait for what nobody has submitted yet", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const q = new Program(m, { space: null });
  // The same objects in another program, by a file.
  const line = await p.syncobj();
  const fd = i32(await p.drm(0xc1, 24, { 0: line }), 8);
  q.fds.push(p.fds[fd].ref());
  const theirs = u32(await q.drm(0xc2, 24, { 8: q.fds.length - 1 }), 0);
  check("it isn't there", is(await q.waitPoints([[theirs, 3]]), "EINVAL"));
  let there = null;
  void q.waitPoints([[theirs, 3]], { flags: 1 | 2 }).then((r) => (there = r));
  let submitted = null;
  const r = new Program(m);
  r.fds.push(p.fds[fd].ref());
  const third = u32(await r.drm(0xc2, 24, { 8: r.fds.length - 1 }), 0);
  void r
    .waitPoints([[third, 3]], { flags: 1 | 4 })
    .then((x) => (submitted = x));
  await m.run(100);
  check("they wait", there === null && submitted === null);
  const batch = await p.buffer(PAGE);
  m.gpu.hold();
  await p.submit(batch, [], p.queues_.render, [
    { handle: line, point: 3, signal: true },
  ]);
  await m.run(100);
  check("one waits for it to be submitted", submitted instanceof Uint8Array);
  check("the other until it's done", there === null);
  m.gpu.release();
  await m.run(1000, () => there !== null);
  check("which it is", there instanceof Uint8Array);
  for (const x of [r, q, p]) x.kill();
  await m.clean();
});

await test("a program's own pages", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const batch = await p.buffer(PAGE);
  const size = 4 * PAGE;
  const at = p.mmap(size, null);
  p.poke(at + PAGE, [31]);
  const va = 0x7000000000;
  const user = { op: 2, pat: 1, offset: at, size, va };
  const point = () => [{ handle: p.timeline, point: ++p.point, signal: true }];
  await p.bind(p.space_, [user], point());
  const done = async () => {
    const s = await p.syncobj();
    await p.exec(p.queues_.render, 0, [{ handle: s, signal: true }], 0);
    p.good("the wait", await p.waitFor([s]));
  };
  await p.submit(batch, move(va + PAGE, va, 4), p.queues_.render);
  await done();
  same("the GPU reads and writes them", p.peek(at), 31);
  // It forks: the GPU's go on being the parent's.
  const child = new Program(m, { space: p.space.fork() });
  p.poke(at + PAGE, [32]);
  child.poke(at + PAGE, [1000]);
  await p.submit(batch, move(va + PAGE, va + 8, 4), p.queues_.render);
  await done();
  same("the parent's, as written since", p.peek(at + 8), 32);
  same("which the child doesn't see", child.peek(at + 8), 0);
  same("who has its own", child.peek(at + PAGE), 1000);
  child.space.destroy();
  // It's unmapped while it's bound: the GPU has the pages all the same.
  p.munmap(at, size);
  await p.submit(batch, store(va + 2 * PAGE, 5), p.queues_.render);
  await done();
  await p.bind(p.space_, [{ op: 1, size, va }], point());
  await m.quiet();
  // What can't be: addresses that aren't its, memory of a file's or the card's, a compressing or incoherent index.
  const no = async (what, o, error) =>
    check(what, is(await p.tryBind(p.space_, [{ ...user, ...o }]), error));
  await no("nothing there", {}, "EFAULT");
  await no("an index that isn't coherent", { offset: HEAP, pat: 0 }, "EINVAL");
  await no("one that compresses", { offset: HEAP, pat: 9 }, "EINVAL");
  await no("half pages", { offset: HEAP + 8 }, "EINVAL");
  await no("the card's own memory", { offset: batch.at, size: PAGE }, "EFAULT");
  const constant = p.mmap(PAGE, null);
  p.poke(constant, [3]);
  p.space.protect(constant, constant + PAGE, 1);
  const c = { offset: constant, size: PAGE };
  await no("what the program can't write", c, "EFAULT");
  await p.bind(p.space_, [{ ...user, ...c, flags: 1 }], point());
  p.kill();
  await m.clean();
});

await test("a job that hangs, or leads nowhere, ends its queue alone", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const other = await iris(m);
  const batch = await p.buffer(PAGE);
  const [first, second] = [await p.syncobj(), await p.syncobj()];
  await p.submit(batch, [HANG], p.queues_.render, [
    { handle: first, signal: true },
  ]);
  await p.exec(p.queues_.render, batch.va, [{ handle: second, signal: true }]);
  // Others go on meanwhile.
  const b = await other.buffer(PAGE);
  const s = await other.syncobj();
  await other.submit(b, store(b.va + 512, 3), other.queues_.render, [
    { handle: s, signal: true },
  ]);
  const start = m.now;
  other.good("the wait", await other.waitFor([s]));
  check("which doesn't take long", m.now - start < 1000, m.now - start);
  same("it's not banned yet", await p.banned(p.queues_.render), 0);
  p.good("the wait is over all the same", await p.waitFor([first, second]));
  check("after the time it has", m.now - start >= 4000, m.now - start);
  same("it's banned", await p.banned(p.queues_.render), 1);
  check(
    "it does nothing more",
    is(await p.tryExec(p.queues_.render, batch.va), "ECANCELED"),
  );
  const f = i32(await p.drm(0xc1, 24, { 0: first, 4: 1 }), 8);
  const { iowr } = m.k;
  const info = p.good("info", await p.ioctl(f, iowr(">", 4, 56), fill(56, {})));
  check("a sync file says that it failed", i32(info, 32) < 0);
  // Another queue of the program's does, as iris makes one instead.
  await p.xe(7, 24, { 0: p.queues_.render });
  p.queues_.render = await p.queue(p.space_);
  const third = await p.syncobj();
  await p.submit(batch, store(batch.va + 1024, 8), p.queues_.render, [
    { handle: third, signal: true },
  ]);
  p.good("the wait", await p.waitFor([third]));
  same("it draws again", p.peek(batch.at + 1024), 8);
  // A space without scratch pages: what isn't bound is a fault.
  const vm = await p.vm(false);
  const q = await p.queue(vm);
  await p.exec(q, 0x5000, [{ handle: third, signal: true }]);
  p.good("the wait", await p.waitFor([third]));
  same("that's a ban, too", await p.banned(q), 1);
  for (const x of [p, other]) x.kill();
  await m.clean();
});

await test("the driver has no memory for tables, or for a queue", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const b = await p.buffer(PAGE);
  await m.quiet();
  m.noQueues = true;
  const q = await p.queue(p.space_);
  const s = await p.syncobj();
  await p.exec(q, b.va, [{ handle: s, signal: true }]);
  p.good("the wait", await p.waitFor([s]));
  same("a queue there never was is banned", await p.banned(q), 1);
  m.noQueues = false;
  m.noTables = true;
  await p.bind(
    p.space_,
    [{ handle: b.handle, size: PAGE, va: 0x4000 }],
    [{ handle: s, signal: true }],
  );
  p.good("the wait", await p.waitFor([s]));
  check(
    "nothing's done in a space that isn't what it should be",
    is(await p.tryExec(p.queues_.render, b.va), "ECANCELED"),
  );
  check(
    "nor bound",
    is(
      await p.tryBind(p.space_, [{ op: 1, size: PAGE, va: 0x4000 }]),
      "ENOENT",
    ),
  );
  m.noTables = false;
  p.kill();
  await m.clean();
});

await test("memory: what there is, and no more", async () => {
  const m = await Machine.boot({ frames: 2048, vram: 4 * MIB });
  const p = new Program(m);
  const all = [];
  let r;
  for (;;) {
    r = await p.tryXe(1, 56, {
      8: [MIB / 2],
      16: 2,
      20: 0,
      32: { u16: 2 },
    });
    if (!(r instanceof Uint8Array)) break;
    all.push(u32(r, 28));
  }
  check("video memory runs out", is(r, "ENOMEM"), r);
  same("a part's kept for root", all.length, 7);
  const system = await p.create(MIB / 2, { placement: 3 });
  const at = await p.mapped(system, MIB / 2);
  check("then the machine's does", p.space.read(at, new Uint8Array(4)));
  const root = new Program(m, { root: true });
  const last = await root.create(MIB / 2);
  check("which root has", last > 0);
  for (const h of all) await p.closeHandle(h);
  const again = await p.create(MIB);
  check("what's freed is there again", again > 0);
  check(
    "too much at once",
    is(await p.tryXe(1, 56, { 8: [2 ** 40], 16: 3, 32: { u16: 2 } }), "ENOMEM"),
  );
  check(
    "the machine's runs out, too",
    is(await p.tryXe(1, 56, { 8: [7 * MIB], 16: 1, 32: { u16: 1 } }), "ENOMEM"),
  );
  for (const x of [p, root]) x.kill();
  await m.clean();
});

await test("a call that's given up, or whose program is killed in it", async () => {
  const m = await Machine.boot();
  for (let i = 0; i < 40; i++) {
    const p = new Program(m);
    const vm = await p.vm();
    const data = fill(56, { 8: [8 * PAGE], 16: 2, 24: vm, 32: { u16: 2 } });
    same(
      "memory is waited for",
      p.once(p.fd, m.k.iowr("d", 0x41, 56), data),
      "blocked",
    );
    await m.run(random(60) / 10);
    // (A signal's handler comes first; the call may be made anew then.)
    if (i % 2 === 0) p.over();
    if (i % 4 === 0) await p.create(PAGE);
    p.kill();
  }
  await m.clean();
});

await test("the GPU is lost", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const b = await p.buffer(PAGE);
  const s = await p.syncobj();
  m.gpu.hold();
  await p.submit(b, store(b.va + 64, 1), p.queues_.render, [
    { handle: s, signal: true },
  ]);
  await m.run(10);
  let over = null;
  void p.waitFor([s]).then((r) => (over = r));
  const asked = new Program(m);
  let answer = null;
  void asked
    .tryXe(1, 56, { 8: [PAGE], 16: 2, 32: { u16: 2 } })
    .then((r) => (answer = r));
  await m.run(10);
  m.gone("it doesn't answer");
  await m.run(100);
  check("who waited doesn't any more", over instanceof Uint8Array, over);
  check(
    "memory isn't given any more",
    is(answer, "ENOMEM") || is(answer, "ECANCELED"),
    answer,
  );
  check(
    "nothing's done any more",
    is(await p.tryExec(p.queues_.render, b.va), "ECANCELED"),
  );
  check("whatever it is", is(await p.tryXe(0, 40, { 8: 2 }), "ECANCELED"));
  same("sync objects go on", u32(await p.drm(0xbf, 8, {}), 0) > 0, true);
  check("it's said once", m.printed.filter((l) => /gone/.test(l)).length === 1);
  p.kill();
  asked.kill();
  m.gpu.release();
  await m.run(1000);
});

await test("the driver's agent ends, and nobody knows what the GPU does", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const b = await p.buffer(3 * PAGE, { placement: 1, caching: 1 });
  p.munmap(b.at, b.size);
  m.alive = false;
  await p.exec(p.queues_.render, b.va);
  await m.run(100);
  check(
    "it's found out",
    is(await p.tryExec(p.queues_.render, b.va), "ECANCELED"),
  );
  p.kill();
  await m.run(1000);
  // It may write there still.
  same("pages it had stay its", m.whole - m.pool.available, 3);
});

await test("what's asked wrongly", async () => {
  const m = await Machine.boot();
  const p = await iris(m);
  const b = await p.buffer(4 * PAGE);
  const vm2 = await p.vm();
  const cached = await p.create(PAGE, { placement: 1, caching: 1, flags: 0 });
  const free = await p.create(PAGE, { flags: 0 });
  const bad = p.put(new Uint8Array(64));
  const s = await p.syncobj();
  const create = (o) => [1, 56, { 8: [PAGE], 16: 2, 32: { u16: 2 }, ...o }];
  const queue = (o, e = [[0, 0]], x = []) => [
    6,
    48,
    {
      0: [p.properties(x)],
      8: { u16: 1 },
      10: { u16: e.length },
      12: p.space_,
      24: [p.engines(e)],
      ...o,
    },
  ];
  const calls = [
    ["no size", create({ 8: [0] }), "EINVAL"],
    ["half a page", create({ 8: [2048] }), "EINVAL"],
    ["nowhere", create({ 16: 0 }), "EINVAL"],
    ["a region there isn't", create({ 16: 4 }), "EINVAL"],
    ["unknown flags", create({ 20: 16 }), "EINVAL"],
    ["cached video memory", create({ 32: { u16: 1 } }), "EINVAL"],
    ["no caching", create({ 32: { u16: 0 } }), "EINVAL"],
    [
      "for the display, cached",
      create({ 16: 1, 20: 2, 32: { u16: 1 } }),
      "EINVAL",
    ],
    ["visible, but not video memory", create({ 16: 1, 20: 4 }), "EINVAL"],
    ["no such VM", create({ 24: 99 }), "ENOENT"],
    ["something reserved", create({ 40: 1 }), "EINVAL"],
    [
      "a size past what numbers are",
      create({ 8: 0xfffffffffffff000n }),
      "EINVAL",
    ],
    ["protected", create({ 0: [p.properties([[0, 1]])] }), "ENODEV"],
    ["an extension nowhere", create({ 0: [0x4000] }), "EFAULT"],
    ["a mapping of nothing", [2, 40, { 8: 99 }], "ENOENT"],
    ["a barrier's page", [2, 40, { 12: 1 }], "EINVAL"],
    ["a long-running VM", [3, 32, { 8: 2 }], "EOPNOTSUPP"],
    ["a VM of no kind", [3, 32, { 8: 32 }], "EINVAL"],
    ["no VM's end", [4, 24, { 0: 77 }], "ENOENT"],
    ["no engine", queue({}, [[1, 7]]), "EINVAL"],
    [
      "engines of two kinds",
      queue({}, [
        [0, 0],
        [1, 0],
      ]),
      "EINVAL",
    ],
    ["a video engine", queue({}, [[2, 0]]), "EINVAL"],
    [
      "two at once",
      queue({ 8: { u16: 2 }, 10: { u16: 1 } }, [
        [0, 0],
        [0, 0],
      ]),
      "EOPNOTSUPP",
    ],
    ["no engines", queue({ 10: { u16: 0 } }), "EINVAL"],
    ["a queue of no VM", queue({ 12: 55 }), "ENOENT"],
    ["root's priority", queue({}, [[0, 0]], [[0, 2]]), "EPERM"],
    ["nobody's priority", queue({}, [[0, 0]], [[0, 3]]), "EINVAL"],
    ["render's property, on copy", queue({}, [[1, 0]], [[6, 1]]), "EOPNOTSUPP"],
    ["a group of queues", queue({}, [[0, 0]], [[4, 1]]), "EOPNOTSUPP"],
    ["an unknown property", queue({}, [[0, 0]], [[9, 1]]), "EINVAL"],
    ["no queue's end", [7, 24, { 0: 88 }], "ENOENT"],
    ["a property of none", [8, 40, { 8: 88 }], "ENOENT"],
    ["an unknown property", [8, 40, { 8: p.queues_.copy, 12: 1 }], "EINVAL"],
    ["user fences", [0xa, 72, {}], "EOPNOTSUPP"],
    ["observation", [0xb, 32, {}], "EOPNOTSUPP"],
    ["madvise", [0xc, 64, {}], "EOPNOTSUPP"],
    // (How anv finds out whether faults can be asked for: ENOENT is yes.)
    ["faults", [0xf, 56, { 8: 0xffffffff }], "EOPNOTSUPP"],
  ];
  for (const [what, call, error] of calls)
    check(what, is(await p.tryXe(...call), error), await p.tryXe(...call));
  const loop = p.put(new Uint8Array(48));
  p.space.write(loop, fill(48, { 0: [loop], 16: 0, 24: [1] }));
  check(
    "extensions without an end",
    is(await p.tryXe(...queue({ 0: [loop] })), "E2BIG"),
  );

  const bind = { handle: b.handle, size: PAGE, va: 0x100000 };
  const binds = [
    ["no buffer", { handle: 99 }, "ENOENT"],
    ["none said", { handle: 0 }, "EINVAL"],
    ["another VM's", {}, "EINVAL", vm2],
    ["no such VM", {}, "EINVAL", 66],
    ["past its end", { offset: 4 * PAGE }, "EINVAL"],
    ["more than it has", { size: 5 * PAGE }, "EINVAL"],
    ["nothing of it", { size: 0 }, "EINVAL"],
    ["half a page", { size: 100 }, "EINVAL"],
    ["at half a page", { va: 100 }, "EINVAL"],
    ["past the last address", { va: 2 ** 48 - PAGE, size: 2 * PAGE }, "EINVAL"],
    ["an address of 52 bits", { va: 2 ** 51 }, "EINVAL"],
    ["a reserved PAT index", { pat: 17 }, "EINVAL"],
    ["one there isn't", { pat: 28 }, "EINVAL"],
    ["compressed, though it said never", { pat: 9 }, "EINVAL"],
    ["cached, but not coherent", { handle: cached, pat: 0 }, "EINVAL"],
    ["an unknown flag", { flags: 256 }, "EINVAL"],
    ["mirrored addresses", { flags: 32 }, "EINVAL"],
    ["zeroes, and a buffer", { flags: 4 }, "EINVAL"],
    [
      "zeroes without end",
      { handle: 0, flags: 4, va: 0, size: 2 ** 47 },
      "ENOMEM",
    ],
    ["decompressed", { flags: 128 }, "EOPNOTSUPP"],
    ["an unknown kind", { op: 5 }, "EINVAL"],
    ["unbound, of a buffer", { op: 1 }, "EINVAL"],
    ["all unbound, of none", { op: 3, handle: 0, size: 0, va: 0 }, "EINVAL"],
    ["all unbound, somewhere", { op: 3 }, "EINVAL"],
  ];
  for (const [what, o, error, vm = p.space_] of binds) {
    const r = await p.tryBind(vm, [{ ...bind, ...o }]);
    check(`a bind: ${what}`, is(r, error), r);
    // One that's wrong among others: none of them is done.
    const spans = m.card.has.spans;
    const all = await p.tryBind(vm, [
      { ...bind, va: 0x900000 },
      { ...bind, ...o },
    ]);
    check(`among others: ${what}`, is(all, error), all);
    same("nothing's bound by it", m.card.has.spans, spans);
  }
  await p.bind(p.space_, [{ ...bind, handle: free, pat: 9 }]);
  await p.bind(p.space_, [{ ...bind, handle: cached, pat: 1 }]);
  await p.bind(p.space_, [{ ...bind, op: 4, handle: 0 }]);
  for (const [what, syncs, error] of [
    ["an object there isn't", [{ handle: 99 }], "ENOENT"],
    ["one that has nothing", [{ handle: s }], "EINVAL"],
    ["a point that isn't there", [{ handle: s, point: 4 }], "EINVAL"],
  ]) {
    check(
      `a bind waits for ${what}`,
      is(await p.tryBind(p.space_, [bind], syncs), error),
    );
    check(
      `a job waits for ${what}`,
      is(await p.tryExec(p.queues_.copy, b.va, syncs), error),
    );
  }
  const exec = (o) =>
    p.tryXe(9, 56, { 8: p.queues_.copy, 24: [b.va], 32: { u16: 1 }, ...o });
  check("no queue", is(await exec({ 8: 99 }), "ENOENT"));
  check("two batches", is(await exec({ 32: { u16: 2 } }), "EINVAL"));
  check("an odd address", is(await exec({ 24: [b.va + 2] }), "EINVAL"));
  check("syncs nowhere", is(await exec({ 12: 1, 16: [0x100] }), "EFAULT"));
  check("too many", is(await exec({ 12: 1025, 16: [bad] }), "EINVAL"));
  const fence = p.put(fill(48, { 8: 2, 12: 1, 16: [bad] }));
  check("a user fence", is(await exec({ 12: 1, 16: [fence] }), "EOPNOTSUPP"));
  // Canonical addresses are taken as they are.
  p.good("a high address", await exec({ 24: 0xffff800000001000n }));
  check(
    "one that isn't",
    is(await exec({ 24: 0xfff0800000001000n }), "EINVAL"),
  );
  check("GEM_CLOSE of nothing", is(await p.closeHandle(99), "EINVAL"));
  p.kill();
  await m.clean();
});

// ---------------------------------------------------------------- sync objects

await test("sync objects, as Linux has them, at random", async () => {
  const m = await Machine.boot();
  const p = new Program(m);
  const { SyncFile, Fence, DONE } = m.k;
  /**
   * What Linux does (dma-fence-chain.c, drm_syncobj.c), written down as it
   * is there: a chain's links, each with the number its fence was put at.
   */
  class Model {
    fence = null; // {plain} or a link {seqno, fence, prev}
    static over(f) {
      for (let x = f; x !== null; x = x.prev ?? null)
        if (!(x.plain ?? x.fence).over) return false;
      return true;
    }
    replace(f) {
      this.fence = f === null ? null : { plain: f };
    }
    add(seqno, f) {
      const prev = this.fence;
      if (prev !== null && "seqno" in prev) seqno = Math.max(seqno, prev.seqno);
      this.fence = { seqno, fence: f, prev };
    }
    /** dma_fence_chain_find_seqno: undefined is EINVAL. */
    find(seqno) {
      if (this.fence === null) return undefined;
      if (seqno === 0) return this.fence;
      if (!("seqno" in this.fence) || this.fence.seqno < seqno)
        return undefined;
      let f = this.fence;
      while (f.prev !== null && (f.prev.seqno ?? 0) >= seqno) f = f.prev;
      return f;
    }
    value() {
      if (this.fence === null || !("seqno" in this.fence)) return 0;
      for (let f = this.fence; f !== null; f = f.prev ?? null)
        if (Model.over(f)) return f.seqno ?? 0;
      return 0;
    }
  }
  const objects = [];
  for (let i = 0; i < 6; i++)
    objects.push({ handle: await p.syncobj(), model: new Model() });
  /** Fences that are over when it's said: a real one, and the model's. */
  let fences = [];
  const file = (f) => p.fds.push(new SyncFile(f).ref()) - 1;
  const handles = (list) =>
    p.put(new Uint8Array(Uint32Array.from(list).buffer));
  const points = (list) =>
    p.put(new Uint8Array(BigUint64Array.from(list.map(BigInt)).buffer));
  for (let round = 0; round < 6000; round++) {
    const o = pick(objects);
    const point = 1 + random(40);
    switch (random(9)) {
      case 0:
      case 1:
      case 2: {
        // What's submitted: a job signals it.
        const f = { over: false };
        const real = new Fence();
        fences.push({ f, real });
        const fd = file(real);
        const line = random(3) > 0;
        await p.drm(0xc2, 24, {
          0: o.handle,
          4: line ? 3 : 1,
          8: fd,
          16: [line ? point : 0],
        });
        p.close(fd);
        if (line) o.model.add(point, f);
        else o.model.replace(f);
        break;
      }
      case 3: {
        const i = random(fences.length + 1);
        if (i === fences.length) break;
        const [{ f, real }] = fences.splice(i, 1);
        f.over = true;
        real.settle(random(4) === 0);
        break;
      }
      case 4: {
        const n = random(3);
        if (n === 0) {
          await p.drm(0xc4, 16, { 0: [handles([o.handle])], 8: 1 });
          o.model.replace(null);
        } else if (n === 1) {
          await p.drm(0xc5, 16, { 0: [handles([o.handle])], 8: 1 });
          o.model.replace({ over: true });
        } else {
          await p.drm(0xcd, 24, {
            0: [handles([o.handle])],
            8: [points([point])],
            16: 1,
          });
          o.model.add(point, { over: true });
        }
        break;
      }
      case 5: {
        const at = points([0]);
        for (const last of [0, 1]) {
          await p.drm(0xcb, 24, {
            0: [handles([o.handle])],
            8: [at],
            16: 1,
            20: last,
          });
          const got = u64(p.get(at, 8), 0);
          const wanted =
            last === 0 ? o.model.value() : (o.model.fence?.seqno ?? 0);
          same(last === 0 ? "how far it is" : "how far it goes", got, wanted);
        }
        break;
      }
      case 6: {
        const to = pick(objects);
        const from = random(2) === 0 ? 0 : point;
        const there = random(2) === 0 ? 0 : 1 + random(40);
        const found = o.model.find(from);
        const r = await p.tryDrm(0xcc, 32, {
          0: o.handle,
          4: to.handle,
          8: [from],
          16: [there],
        });
        check(
          "what's taken over is there",
          r instanceof Uint8Array === (found !== undefined),
          r,
        );
        if (found === undefined) break;
        // (A fence that's over when all of that link's are.)
        const f = {
          get over() {
            return Model.over(found);
          },
        };
        if (there === 0) to.model.replace(f);
        else to.model.add(there, f);
        break;
      }
      default: {
        // A look at some of them: what's there, and what's over.
        const some = Array.from({ length: 1 + random(3) }, () => ({
          o: pick(objects),
          at: random(3) === 0 ? 0 : 1 + random(40),
        }));
        const flags = random(8);
        const r = await p.waitPoints(
          some.map((x) => [x.o.handle, x.at]),
          { until: 0, flags },
        );
        const found = some.map((x) => x.o.model.find(x.at));
        const later = (flags & 6) !== 0;
        const ready = found.map(
          (f) => f !== undefined && ((flags & 4) !== 0 || Model.over(f)),
        );
        const n = ready.filter(Boolean).length;
        const wanted =
          !later && found.includes(undefined)
            ? "EINVAL"
            : n === some.length || (n > 0 && !(flags & 1))
              ? "0"
              : "ETIME";
        const got = r instanceof Uint8Array ? "0" : String(r).split(" ")[0];
        same("a look", got, wanted);
        if (got === "0" && wanted === "0")
          same("the first that's over", u32(r, 32), ready.indexOf(true));
      }
    }
  }
  for (const { real } of fences) real.settle();
  same("one that's done", DONE.pending, false);
  p.kill();
  await m.clean();
});

await test("sync objects: what's asked wrongly, and older structures", async () => {
  const m = await Machine.boot();
  const p = new Program(m);
  const h = await p.syncobj(1);
  const list = p.put(new Uint8Array(Uint32Array.of(h).buffer));
  const none = p.put(new Uint8Array(Uint32Array.of(77).buffer));
  const no = async (what, n, size, fields, error) => {
    const r = await p.tryDrm(n, size, fields);
    check(what, is(r, error), r);
  };
  await no("unknown flags", 0xbf, 8, { 4: 2 }, "EINVAL");
  await no("none to destroy", 0xc0, 8, { 0: 77 }, "EINVAL");
  await no("none to reset", 0xc4, 16, { 0: [list] }, "EINVAL");
  await no("one there isn't", 0xc4, 16, { 0: [none], 8: 1 }, "ENOENT");
  await no("one nowhere", 0xc5, 16, { 0: [0x10], 8: 1 }, "EFAULT");
  await no("a wait's flags", 0xc3, 40, { 0: [list], 16: 1, 20: 16 }, "EINVAL");
  await no(
    "only timelines have that",
    0xc3,
    40,
    { 0: [list], 16: 1, 20: 4 },
    "EINVAL",
  );
  await no(
    "a wait for one there isn't",
    0xc3,
    40,
    { 0: [none], 16: 1 },
    "ENOENT",
  );
  await no("a file that isn't one", 0xc2, 24, { 8: p.fd }, "EINVAL");
  await no("no file", 0xc2, 24, { 8: 500 }, "EBADF");
  await no("eventfds", 0xcf, 24, {}, "EACCES");
  // As older programs have it, without a deadline.
  p.good("a wait", await p.tryDrm(0xc3, 32, { 0: [list], 16: 1 }));
  const empty = await p.syncobj();
  const e = p.put(new Uint8Array(Uint32Array.of(empty).buffer));
  const start = m.now;
  const until = start + 250;
  const r = await p.tryDrm(0xc3, 40, {
    0: [e],
    8: [until * 1e6],
    16: 1,
    20: 2,
  });
  check("a wait with an end", is(r, "ETIME"), r);
  check("which is when it's said", Math.abs(m.now - until) < 1, m.now - start);
  // The same one, in the same program, is another handle for it.
  const f = i32(await p.drm(0xc1, 16, { 0: empty }), 8);
  const twin = u32(await p.drm(0xc2, 16, { 8: f }), 0);
  check("another number", twin !== empty);
  await p.drm(0xc5, 16, {
    0: [p.put(new Uint8Array(Uint32Array.of(twin).buffer))],
    8: 1,
  });
  p.good("the same object", await p.waitFor([empty]));
  await p.drm(0xc0, 8, { 0: empty });
  p.good("which lives as long as either", await p.waitFor([twin]));
  p.kill();
  await m.clean();
});

// ---------------------------------------------------------------- at random

for (const part of [1, 2, 3]) {
  await test(`at random (seed ${seed}, part ${part})`, async () => {
    const m = await Machine.boot({ frames: 6144, vram: 6 * MIB });
    const programs = [];
    /** Buffers that were given to others: their files. */
    const shared = [];
    let value = 1;
    /** One program, which goes on by itself until it's killed. */
    const live = async (p) => {
      /** What the program knows is in its buffers: words, by buffer and place. */
      p.vmId = await p.vm(random(2) === 0);
      p.scratchy = m.gpu.spaces.size;
      p.line = await p.syncobj();
      p.at = 0;
      p.lanes = [];
      for (const kind of [RENDER, COPY, COMPUTE])
        p.lanes.push(await p.queue(p.vmId, kind));
      p.next = 0x100000;
      p.buffers = [];
      const first = await p.tryXe(1, 56, {
        8: [16 * PAGE],
        16: 2,
        24: p.vmId,
        32: { u16: 2 },
      });
      // (Others may have it all.)
      if (!(first instanceof Uint8Array))
        return check("only memory runs out", p.dead || is(first, "ENOMEM"));
      const code = u32(first, 28);
      p.code = { va: 0x10000, at: await p.mapped(code, 16 * PAGE), slot: 0 };
      await p.bind(
        p.vmId,
        [{ handle: code, size: 16 * PAGE, va: p.code.va }],
        [{ handle: p.line, point: ++p.at, signal: true }],
      );
      /** When each word was last written, and by what: a sync object. */
      while (!p.dead) {
        const op = random(12);
        if (op < 3 && p.buffers.length < 12) {
          const size = (1 + random(24)) * PAGE;
          const system = random(3) === 0;
          const r = await p.tryXe(1, 56, {
            8: [size],
            16: system ? 1 : random(2) === 0 ? 3 : 2,
            20: random(2),
            32: { u16: system ? 1 : 2 },
          });
          if (p.dead) return;
          if (!(r instanceof Uint8Array)) {
            check("only memory runs out", is(r, "ENOMEM"), r);
            continue;
          }
          const handle = u32(r, 28);
          const b = {
            handle,
            size,
            va: p.next,
            at: await p.mapped(handle, size),
            words: new Map(),
            pat: system ? 1 : 0,
          };
          p.next += size + random(3) * PAGE;
          const ok = await p.tryBind(
            p.vmId,
            [{ handle, size, va: b.va, pat: b.pat }],
            [{ handle: p.line, point: ++p.at, signal: true }],
          );
          if (p.dead) return;
          if (ok instanceof Uint8Array) p.buffers.push(b);
          else {
            check("only memory runs out", is(ok, "ENOMEM"), ok);
            p.at--;
            p.munmap(b.at, size);
            await p.closeHandle(handle);
          }
        } else if (op < 8 && p.buffers.length > 0) {
          // A job: it stores some and copies some, after all jobs before.
          const words = [];
          const written = [];
          for (let i = 0; i < 1 + random(6); i++) {
            const to = pick(p.buffers);
            const w = random(to.size / 4);
            const from = pick(p.buffers);
            const known = [...from.words.keys()];
            if (random(2) === 0 && known.length > 0) {
              const f = pick(known);
              words.push(...move(from.va + f * 4, to.va + w * 4, 4));
              written.push([to, w, from.words.get(f)]);
            } else {
              words.push(...store(to.va + w * 4, value));
              written.push([to, w, value++]);
            }
            const [b, word, v] = written[written.length - 1];
            b.words.set(word, v);
          }
          if (p.code.slot === 15) {
            // (The code's memory is used again once all of it was run.)
            await p.waitPoints([[p.line, p.at]]);
            if (p.dead) return;
            p.code.slot = 0;
          }
          const slot = p.code.slot++ * PAGE;
          p.poke(p.code.at + slot, [...words, END]);
          const r = await p.tryExec(pick(p.lanes), p.code.va + slot, [
            { handle: p.line, point: p.at },
            { handle: p.line, point: ++p.at, signal: true },
          ]);
          if (p.dead) return;
          p.good("a job", r);
        } else if (op === 8 && p.buffers.length > 0) {
          // The CPU looks, once all's done.
          p.good("the wait", await p.waitPoints([[p.line, p.at]]));
          if (p.dead) return;
          const b = pick(p.buffers);
          for (const [w, v] of b.words) same("a word", p.peek(b.at + w * 4), v);
        } else if (op === 9 && p.buffers.length > 0) {
          // One goes, or moves, with jobs that use it under way.
          const i = random(p.buffers.length);
          const b = p.buffers[i];
          const point = { handle: p.line, point: ++p.at, signal: true };
          if (random(2) === 0) {
            const va = p.next;
            p.next += b.size;
            await p.bind(
              p.vmId,
              [
                { op: 1, size: b.size, va: b.va },
                { handle: b.handle, size: b.size, va, pat: b.pat },
              ],
              [{ handle: p.line, point: p.at - 1 }, point],
            );
            b.va = va;
          } else {
            p.buffers.splice(i, 1);
            await p.bind(
              p.vmId,
              [
                random(2) === 0
                  ? { op: 1, size: b.size, va: b.va }
                  : { op: 3, handle: b.handle, pat: b.pat },
              ],
              [{ handle: p.line, point: p.at - 1 }, point],
            );
            if (random(2) === 0) p.munmap(b.at, b.size);
            await p.closeHandle(b.handle);
          }
        } else if (op === 10 && p.buffers.length > 0) {
          const b = pick(p.buffers);
          if (shared.length < 8)
            shared.push(p.fds[await p.share(b.handle)].ref());
        } else if (op === 11 && shared.length > 0) {
          // Another's: bound here too, and let go of.
          const f =
            random(3) === 0
              ? shared.splice(random(shared.length), 1)[0]
              : pick(shared).ref();
          p.fds.push(f);
          const fd = p.fds.length - 1;
          const handle = u32(await p.drm(0x2e, 12, { 8: fd }), 0);
          p.close(fd);
          const size = f.inode.size;
          if (!p.buffers.some((b) => b.handle === handle)) {
            const r = await p.tryBind(
              p.vmId,
              [{ handle, size, va: 0x40000000, pat: 1 }],
              [{ handle: p.line, point: ++p.at, signal: true }],
            );
            if (p.dead) return;
            if (!(r instanceof Uint8Array)) p.at--;
            await p.closeHandle(handle);
          }
        }
        await m.run(random(20) / 10);
      }
    };
    // (Each by turns: they share one clock.)
    const running = new Set();
    for (let round = 0; round < ROUNDS / 100; round++) {
      while (running.size < 1 + random(3)) {
        const p = new Program(m, { root: random(5) === 0 });
        programs.push(p);
        running.add(p);
      }
      for (const p of running) {
        const end = m.now + 60 + random(200);
        p.life ??= live(p).catch((e) => {
          if (!p.dead) fail(e.stack);
        });
        await m.run(end - m.now);
      }
      const p = pick([...running]);
      if (random(3) === 0) {
        running.delete(p);
        p.kill();
      }
      if (failures > 20) break;
    }
    for (const p of running) p.kill();
    for (const f of shared) f.unref();
    await m.quiet();
    check("jobs were done", m.gpu.jobs > 20, m.gpu.jobs);
    await m.clean();
  });
}

if (only.length === 0) fail(`there's no case like "${FILTER}"`);
console.log(`${checks} checks, ${failures} failures (seed ${seed})`);
process.exit(failures === 0 ? 0 : 1);
