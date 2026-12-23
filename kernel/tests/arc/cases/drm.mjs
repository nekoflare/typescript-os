// Programs on the driver itself: what Mesa's drivers call of DRM (../programs.mjs:
// src/posix/drm/), the layer between the agents (src/gpu/native/), and the
// driver with all its steps done, on the simulated card, whose GuC and
// engines carry out what programs put into their batches: real commands, in
// their own address spaces. (What's asked wrongly, and everything at random,
// is drmtest.mjs's, on a GPU that's quicker to have.)
import fs from "fs";
import os from "os";
import path from "path";
import { makeFirmware } from "../guc.mjs";
import {
  COMPUTE,
  COPY,
  MIB,
  PAGE,
  Program,
  RENDER,
  System,
  is,
} from "../programs.mjs";
import { boot, test } from "../rig.mjs";

const FILE = makeFirmware();
const G4 = 2 ** 32;
/** The driver's agent, and the POSIX kernel's. */
const DRIVER = 1;
const POSIX = 5;

/**
 * The rig's kernel has nobody to write to: its driver's agent has from now
 * on (`peers`, by its machine). The bundle is the rig's, made with the first
 * machine, and loaded anew for each.
 */
let linked = false;
const peers = (globalThis.__arcpeers = { hears: null, post: () => true });
async function link() {
  if (linked) return;
  await boot({});
  const file = path.join(os.tmpdir(), `jsos-arctest-${process.pid}.mjs`);
  let s = fs.readFileSync(file, "utf8");
  for (const [from, to] of [
    [
      /^var onPeer = \(\) => \{\n\};$/m,
      "var onPeer = (f) => void (globalThis.__arcpeers.hears = f);",
    ],
    [
      /^var postPeer = \(\) => \{\n\};$/m,
      "var postPeer = (...a) => globalThis.__arcpeers.post(...a);",
    ],
  ]) {
    if (!from.test(s)) throw new Error("the rig's bundle isn't as it was");
    s = s.replace(from, to);
  }
  fs.writeFileSync(file, s);
  linked = true;
}

/** Programs' kernel, in time with the driver's machine. */
class Kernel extends System {
  constructor(sim, gpu) {
    super();
    this.sim = sim;
    this.gpu = gpu;
  }
  get now() {
    return this.sim.now;
  }
  fail(what) {
    this.sim.fail(what);
  }
  print(s) {
    this.sim.print(`drm: ${s}`);
  }
  at(ms, f) {
    return this.sim.every(f, ms, false);
  }
  every(f, ms) {
    return this.sim.every(f, ms);
  }
  never(id) {
    this.sim.timers.delete(id);
  }
  async pass(end, until) {
    await this.sim.pass(Math.max(0, end - this.sim.now), until);
  }
  /** To the driver's agent. */
  post(to, kind, v) {
    if (to !== DRIVER) return true;
    const bytes = this.k.serialize(v);
    this.at(0.02, () => this.driver(POSIX, kind, bytes));
    return true;
  }
  page(phys) {
    const { sim, gpu } = this;
    if (phys >= gpu.bar2 && phys < gpu.bar2 + gpu.bar2Size)
      return gpu.memory.window(phys - gpu.bar2, PAGE);
    return sim.memory(phys, PAGE) ?? this.fail("no such memory");
  }
}

/** A machine whose programs can draw. */
async function whole(o = {}) {
  await link();
  peers.post = () => true;
  const rig = await boot({
    options: { arc: "gpu", log: "10" },
    files: { "bmg_guc_70.bin": FILE },
    card: o.card,
  });
  const { m: sim, card, arc, dev } = rig;
  const k = new Kernel(sim, card);
  const frames = 4096;
  await k.load(sim.dmaAlloc(frames * PAGE));
  k.driver = peers.hears;
  peers.post = (to, kind, v) => {
    if (to !== POSIX) return true;
    const bytes = k.k.serialize(v);
    k.at(0.02, () => k.hears(DRIVER, kind, bytes));
    return true;
  };
  rig.driver = arc["arc"].arcDriver.probe(dev);
  await sim.run(rig.driver.ready, 300000);
  await sim.pass(1);
  // (attach() waits itself.)
  await k.attach(DRIVER);
  rig.used = await k.wait(k.client.used());
  return Object.assign(rig, { k });
}
/** All that programs had is gone. */
async function clean(t, { k, used }) {
  await k.run(300);
  t.same("video memory", await k.wait(k.client.used()), used);
  t.same("frames", k.whole - k.pool.available, 0);
  for (const [what, n] of Object.entries(k.card.has)) t.same(what, n, 0);
  t.same("things undone", k.card.undone, 0);
}

// ------------------------------------------------------------------ commands

const at = (va) => [va % G4, Math.floor(va / G4)];
const MI = (op, words) => ((op << 23) | (words - 2)) >>> 0;
const store = (va, v) => [MI(0x20, 4), ...at(va), v];
const move = (from, to) => [MI(0x2e, 5), ...at(to), ...at(from)];
/** Until the word there is that (MI_SEMAPHORE_WAIT, polling). */
const until = (va, v) => [
  (MI(0x1c, 5) | (1 << 15) | (4 << 12)) >>> 0,
  v,
  ...at(va),
  0,
];
const END = [0x0a << 23, 0];

/** An address space, its timeline of binds and queues, as iris has them. */
async function drawer(k, scratch = true) {
  const p = new Program(k);
  p.vmId = await p.vm(scratch);
  p.line = await p.syncobj();
  p.point = 0;
  p.next = 0x100000000;
  p.lanes = {};
  p.lane = async (kind) => (p.lanes[kind] ??= await p.queue(p.vmId, kind));
  p.bound = (ops) =>
    p.bind(p.vmId, ops, [{ handle: p.line, point: ++p.point, signal: true }]);
  p.buffer = async (size, o = {}) => {
    const handle = await p.create(size, { vm: o.shared ? 0 : p.vmId, ...o });
    const va = p.next;
    p.next += Math.ceil(size / 65536) * 65536;
    const pat = o.caching === 1 ? 1 : 0;
    await p.bound([{ handle, pat, size, va }]);
    return { handle, va, size, pat, at: await p.mapped(handle, size) };
  };
  p.submit = async (batch, words, kind = RENDER, syncs = []) => {
    p.poke(batch.at, [...words.flat(), ...END]);
    await p.exec(await p.lane(kind), batch.va, [
      ...syncs,
      { handle: p.line, point: p.point },
    ]);
  };
  /** Submits it, and waits until it's done. */
  p.draw = async (batch, words, kind) => {
    const s = await p.syncobj();
    await p.submit(batch, words, kind, [{ handle: s, signal: true }]);
    p.good("the wait", await p.waitFor([s]));
  };
  return p;
}

// --------------------------------------------------------------------- cases

test("drm: what programs are told of the card", async (t) => {
  const rig = await whole();
  const { k } = rig;
  const p = new Program(k);
  const { facts } = k.client;
  t.same("the device", facts.device, 0xe20b);
  t.same("engines", facts.engines.length, 3);
  const regions = await p.query(1);
  const d = new DataView(regions.buffer);
  const total = Number(d.getBigUint64(104, true));
  t.check("video memory", total > 1024 * MIB, total);
  t.same("all of it can be mapped", Number(d.getBigUint64(120, true)), total);
  t.same(
    "the table of the hardware",
    (await p.query(4)).length,
    facts.table.length,
  );
  t.check("it has some", facts.table.length > 0);
  t.check("cores and banks", (await p.query(5)).length > 40);
  p.kill();
  await clean(t, rig);
});

test("drm: batches on every engine", async (t) => {
  const rig = await whole();
  const { k } = rig;
  const p = await drawer(k);
  const batch = await p.buffer(PAGE);
  const video = await p.buffer(2 * MIB);
  const cached = await p.buffer(3 * PAGE, { placement: 1, caching: 1 });
  p.poke(video.at + MIB, [77]);
  let n = 0x1000;
  for (const kind of [RENDER, COPY, COMPUTE]) {
    n++;
    await p.draw(
      batch,
      [
        store(video.va + 8, n),
        move(video.va + 8, cached.va + PAGE),
        move(video.va + MIB, cached.va + 2 * PAGE + 4),
      ],
      kind,
    );
    t.same(`${kind}: into video memory`, p.peek(video.at + 8), n);
    t.same(`${kind}: into the machine's`, p.peek(cached.at + PAGE), n);
    t.same(`${kind}: what the CPU wrote`, p.peek(cached.at + 2 * PAGE + 4), 77);
  }
  p.kill();
  await clean(t, rig);
});

test("drm: batches at the top of the address space, where iris has them", async (t) => {
  const rig = await whole();
  const { k } = rig;
  const p = await drawer(k);
  p.next = 2 ** 48 - 64 * MIB;
  const batch = await p.buffer(65536);
  const target = await p.buffer(PAGE);
  // (Its bit 47 goes on to the top, in the call too.)
  batch.va += 0xffff * 2 ** 48;
  for (const kind of [RENDER, COPY, COMPUTE]) {
    await p.draw(batch, [store(target.va + 8, 0x100 + kind)], kind);
    t.same(`${kind}: it ran`, p.peek(target.at + 8), 0x100 + kind);
  }
  p.kill();
  await clean(t, rig);
});

test("drm: a queue waits for another, and what's unbound for both", async (t) => {
  const rig = await whole();
  const { k } = rig;
  const p = await drawer(k);
  const batches = [await p.buffer(PAGE), await p.buffer(PAGE)];
  // (In the machine's memory: what the CPU writes to the card's while a job runs may come late.)
  const go = await p.buffer(PAGE, { placement: 1, caching: 1 });
  const a = await p.buffer(PAGE);
  const b = await p.buffer(PAGE);
  p.poke(go.at, [0]);
  p.poke(a.at, [1]);
  p.poke(b.at, [2]);
  const [first, second] = [await p.syncobj(), await p.syncobj()];
  await p.submit(
    batches[0],
    [until(go.va, 1), move(a.va, b.va + 4), store(a.va + 8, 9)],
    RENDER,
    [{ handle: first, signal: true }],
  );
  await p.submit(batches[1], [move(a.va + 8, b.va + 8)], COPY, [
    { handle: first },
    { handle: second, signal: true },
  ]);
  // Another buffer in its place, and its own let go of, while they wait.
  await p.bound([{ handle: b.handle, size: PAGE, va: a.va }]);
  await p.closeHandle(a.handle);
  p.munmap(a.at, PAGE);
  await k.run(20);
  t.same("nothing's done yet", p.peek(b.at + 4) === 1, false);
  p.poke(go.at, [1]);
  p.good("the wait", await p.waitFor([first, second]));
  t.same("the first job's", p.peek(b.at + 4), 1);
  t.same("the second's", p.peek(b.at + 8), 9);
  // Now it's the other that's there.
  await p.draw(batches[0], [store(a.va + 12, 5)]);
  t.same("bound anew", p.peek(b.at + 12), 5);
  p.kill();
  await clean(t, rig);
});

test("drm: a program's own pages, and a buffer that's shown", async (t) => {
  const rig = await whole();
  const { k } = rig;
  const p = await drawer(k);
  const batch = await p.buffer(4 * PAGE);
  const own = p.mmap(2 * PAGE, null);
  p.poke(own + PAGE, [31]);
  const va = 0x7000000000;
  await p.bound([{ op: 2, pat: 1, offset: own, size: 2 * PAGE, va }]);
  await p.draw(batch, [move(va + PAGE, va + 4)]);
  t.same("read and written", p.peek(own + 4), 31);
  await p.bound([{ op: 1, size: 2 * PAGE, va }]);

  const [width, height, stride] = [16, 8, 256];
  const picture = await p.buffer(PAGE, { shared: true, flags: 8 | 2 });
  const file = p.fds[await p.share(picture.handle)];
  const shape = { width, height, offset: 0, stride, modifier: [0, 0] };
  const shown = file.shared.show(shape);
  const words = [];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      words.push(
        store(picture.va + y * stride + x * 4, (y << 8) | x | 0xff0000),
      );
  await p.draw(batch, words);
  let rows;
  shown.fetch((r) => (rows = r));
  await k.run(1000, () => rows !== undefined);
  t.check("it's there", rows?.memory !== undefined);
  let right = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const o = rows.offset + y * rows.stride + x * 4;
      const frame = rows.memory.frameAt(Math.floor(o / PAGE));
      const v = k.pool.u32[(frame * PAGE + (o % PAGE)) / 4];
      if (v === ((y << 8) | x | 0xff0000)) right++;
    }
  t.same("its pixels", right, width * height);
  shown.end();
  p.kill();
  await clean(t, rig);
});

test("drm: a queue that hangs, and one that's lost, end alone", async (t) => {
  const rig = await whole();
  const { k } = rig;
  const p = await drawer(k);
  const other = await drawer(k);
  const batch = await p.buffer(PAGE);
  const never = await p.buffer(PAGE);
  p.poke(never.at, [0]);
  const s = await p.syncobj();
  await p.submit(batch, [until(never.va, 1)], RENDER, [
    { handle: s, signal: true },
  ]);
  const b = await other.buffer(PAGE);
  await other.draw(b, [store(b.va + 1024, 6)], COPY);
  t.same("another's goes on", other.peek(b.at + 1024), 6);
  p.good("the wait ends", await p.waitFor([s]));
  t.same("it's banned", await p.banned(p.lanes[RENDER]), 1);
  t.check(
    "and does no more",
    is(await p.tryExec(p.lanes[RENDER], batch.va), "ECANCELED"),
  );
  await other.draw(b, [store(b.va + 1024, 7)]);
  t.same("another's still does", other.peek(b.at + 1024), 7);
  // Nothing's at that address, and there are no scratch pages.
  const q = await drawer(k, false);
  const c = await q.buffer(PAGE);
  const e = await q.syncobj();
  await q.submit(c, [store(0x5000000000, 1)], RENDER, [
    { handle: e, signal: true },
  ]);
  q.good("the wait ends", await q.waitFor([e]));
  t.same("that's one, too", await q.banned(q.lanes[RENDER]), 1);
  for (const x of [p, other, q]) x.kill();
  await clean(t, rig);
});

test("drm: programs that are killed while they draw", async (t) => {
  const rig = await whole();
  const { k } = rig;
  const p = await drawer(k);
  const batch = await p.buffer(PAGE);
  const never = await p.buffer(PAGE);
  p.poke(never.at, [0]);
  await p.submit(batch, [until(never.va, 1)]);
  await p.submit(batch, [until(never.va, 1)], COMPUTE);
  await k.run(5);
  p.kill();
  const q = await drawer(k);
  const b = await q.buffer(PAGE);
  await q.draw(b, [store(b.va + 64, 3)]);
  t.same("the next one draws", q.peek(b.at + 64), 3);
  q.kill();
  await clean(t, rig);
});
