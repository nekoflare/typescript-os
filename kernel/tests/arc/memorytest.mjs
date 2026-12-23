// The arc driver's memory (drivers/arc: vram.ts, ggtt.ts, space.ts, cache.ts
// and ranges.ts) by itself, through its registers.ts, against the simulated
// card's memory (memory.mjs) and no more of the card than that takes: cases
// first, then address spaces bound and unbound at random, compared with a
// map of pages after each change, with video memory running out now and then.
//
//   node tests/arc/memorytest.mjs [SEED] [ROUNDS]     (from kernel/)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { Machine, PAGE, hex } from "./machine.mjs";
import { Memory, PAT_ATS_VALUE, PAT_PTA_VALUE, PAT_VALUES } from "./memory.mjs";

const seed = Number(process.argv[2] ?? 1);
const ROUNDS = Number(process.argv[3] ?? 3000);
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

let failures = 0;
let checks = 0;
let label = "";
function check(what, ok, detail = "") {
  checks++;
  if (ok || ++failures > 40) return;
  console.log(`FAIL: ${label}: ${what}${detail === "" ? "" : ` (${detail})`}`);
}
const same = (what, a, b) => check(what, a === b, `${a}, not ${b}`);
/** What `f` throws, or null. */
function thrown(f) {
  try {
    f();
    return null;
  } catch (e) {
    return e;
  }
}
const throws = (what, kind, f) => {
  const e = thrown(f);
  check(what, e instanceof kind, `${e}`);
};
let state = seed >>> 0 || 1;
function random(n) {
  state ^= state << 13;
  state >>>= 0;
  state ^= state >>> 17;
  state ^= state << 5;
  state >>>= 0;
  return state % n;
}

// ---------------------------------------------------------------- the driver

const kernel = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const T = (globalThis.__arcmemory = { m: null });
const shims = {
  "jsos:intrinsics": `
    const T = globalThis.__arcmemory;
    export const physRead = (...a) => T.m.physRead(...a);
    export const physWrite = (...a) => T.m.physWrite(...a);
    export const physWrite64 = (...a) => T.m.physWrite64(...a);
    export const mapPhys = (...a) => T.m.mapPhys(...a);
    export const deviceMemory = (...a) => T.m.deviceMemory(...a);
    export const irqEnable = (on) => T.m.irqEnable(on);
    export const timeNow = () => T.m.timeNow();`,
  "@/hw/dma": `export const dmaBarrier = () => globalThis.__arcmemory.m.fence();`,
  // (log.ts's: the log is a test's here.)
  "@/hw/driverlog": `export const driverLog = null;`,
  "@/hw/wait": `export const sleep = (ms) => globalThis.__arcmemory.m.sleep(ms);`,
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arcmemory-"));
const out = path.join(dir, "driver.mjs");
await esbuild.build({
  stdin: {
    contents: ["vram", "ggtt", "space", "cache", "registers", "ranges", "types"]
      .map((f) => `export * from "../drivers/arc/${f}";`)
      .join("\n"),
    resolveDir: kernel,
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  outfile: out,
  logLevel: "error",
  plugins: [
    {
      name: "shims",
      setup(b) {
        b.onResolve({ filter: /^(jsos:|@\/)/ }, (a) =>
          a.path in shims
            ? { path: a.path, namespace: "shim" }
            : { errors: [{ text: `no ${a.path} in this test` }] },
        );
        b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
          contents: shims[a.path],
        }));
      },
    },
  ],
});
/** A module of its own for each card, as each boot has. */
let boots = 0;
const load = () => import(`${pathToFileURL(out)}?${boots++}`);

// ------------------------------------------------- as much card as this takes

const BAR0 = 0xfb000000;
const BAR2 = 0x7800000000;
const CCS = 0x2fb800000;
const GSM = 0x2fd000000;
/** The firmware's picture reaches over 8 MiB of the GGTT, as a 4K one's does. */
const BOOT = {
  pipe: 0,
  surface: 0,
  vram: 0,
  size: 3840 * 2160 * 4,
  width: 3840,
  height: 2160,
  stride: 3840 * 4,
  flags: { lo: 3, hi: 0x100000 },
};
class Card {
  bar0 = BAR0;
  bar0Size = 16 * MIB;
  bar2 = BAR2;
  bar2Size = 16 * GIB;
  patDone = false;
  display = null;
  regs = new Map([
    [0x101010, 0x80],
    [0x8800, ((CCS / 4) % 2 ** 32) | 1],
    [0x8804, Math.floor(CCS / 4 / 2 ** 32)],
  ]);
  selector = 0x80000000;
  semaphore = false;
  /** The L2 is written back in this many ms. */
  flushMs = 0.02;
  /** GGTT TLB invalidations. */
  told = 0;
  writes = [];
  constructor(m) {
    this.m = m;
    m.card = this;
    this.memory = new Memory(this, {
      vram: 12 * GIB,
      ccs: CCS,
      gsm: GSM,
      dsm: GSM + 8 * MIB,
    });
    this.memory.mapBoot(BOOT.surface, BOOT.vram, BOOT.size, BOOT.flags);
  }
  mayMaster() {
    return true;
  }
  read(off) {
    if (off >= 8 * MIB) return this.memory.readEntry(off - 8 * MIB);
    if (off === 0xfd0) {
      const free = !this.semaphore;
      this.semaphore = true;
      return free ? 1 : 0;
    }
    if (off === 0x1901f8) this.memory.drain(false);
    return (this.regs.get(off) ?? 0) >>> 0;
  }
  write(off, width, v) {
    if (off >= 8 * MIB)
      return this.m.fail("half of an entry of the GGTT is written");
    this.writes.push([off, v]);
    if (off === 0xfd0) return void (this.semaphore = false);
    if (off === 0xfd4) return void (this.selector = v);
    if (off === 0x1901f8)
      return void (this.memory.drain(false), this.memory.post());
    if (off === 0xd8c) return void this.memory.drain(true);
    this.regs.set(off, v);
    if (off === 0x4194) this.memory.hostL2((v & 0x40) !== 0);
    if (off === 0xcf7c) {
      if (this.regs.get(0xcf80) !== 0x40) this.m.fail("DESC0 before DESC1");
      this.told++;
      this.memory.forgetGgtt();
    }
    if (off === 0xb404)
      this.m.later(this.flushMs, () => {
        this.memory.flush();
        this.regs.set(0xb404, 0);
      });
  }
  write64(off, lo, hi) {
    if (off < 8 * MIB)
      return this.m.fail(`64 bits are written to register ${hex(off)}`);
    this.memory.writeEntry(off - 8 * MIB, lo, hi);
  }
}

/** A machine that's just been turned on, and what the driver has by the step `wake` (`caches`: by `pat`). */
async function boot(o = {}) {
  const m = (T.m = new Machine());
  const c = new Card(m);
  const d = await load();
  const lines = [];
  const log = {
    say: (s) => void lines.push(s),
    step: async () => {},
    ok() {},
    stop() {},
  };
  const facts = {
    vram: 12 * GIB,
    gsm: GSM,
    dsm: GSM + 8 * MIB,
    bar0: BAR0,
    bar2: { address: BAR2, size: 16 * GIB },
    boot: BOOT,
    ...o.facts,
  };
  m.mapPhys(BAR0, 4 * MIB, true);
  const regs = d.openRegisters(BAR0, "gpu", log);
  regs.held.add("gt").add("render");
  const vram = d.makeVram(facts, regs);
  vram.reserve(BOOT.vram, BOOT.size, "the firmware's picture");
  const ggtt = d.makeGgtt(facts, regs, vram, log);
  const topology = {
    geometry: Uint32Array.of(0xfffff, 0, 0),
    compute: Uint32Array.of(0xfffff, 0, 0),
    eus: 0xff,
    nodes: 0xf,
    banks: 0xf,
    ccs: 3,
    clockHz: 19200000,
  };
  const card = { dev: null, log, regs, facts, vram, ggtt, topology };
  if (d.steerBy) d.steerBy(regs, topology);
  if (o.caches) {
    d.programCaches(card);
    c.patDone = true;
  }
  return { m, c, d, card, regs, vram, ggtt, lines, log, facts };
}
/** Ends a case: nothing the card or the machine objected to. */
function ends({ m, c }) {
  check("the card objects to nothing", m.wrong.length === 0, m.wrong[0]);
  check(
    "nothing that was expected is missing",
    m.missing().length === 0,
    m.missing()[0],
  );
  check("the steering semaphore was given back", !c.semaphore);
}
async function test(name, f) {
  label = name;
  try {
    await f();
  } catch (e) {
    check("it goes through", false, e.stack);
  }
}

// -------------------------------------------------------------------- cases

await test("ranges", async () => {
  const { Ranges } = await load();
  const SIZE = 256;
  for (let turn = 0; turn < 20; turn++) {
    const r = new Ranges(0, SIZE);
    const taken = new Uint8Array(SIZE);
    const had = [];
    for (let i = 0; i < 300; i++) {
      if (had.length > 0 && random(5) < 2) {
        const [at, n] = had.splice(random(had.length), 1)[0];
        r.give(at, at + n);
        taken.fill(0, at, at + n);
      } else {
        const n = 1 + random(20);
        const align = 1 << random(5);
        const at = r.take(n, align);
        let fits = false;
        for (let a = 0; a + n <= SIZE && !fits; a += align)
          fits = taken.subarray(a, a + n).every((t) => t === 0);
        check("takes if there's room", at >= 0 === fits);
        if (at < 0) continue;
        check("aligned", at % align === 0);
        check(
          "nobody else's",
          taken.subarray(at, at + n).every((t) => t === 0),
        );
        taken.fill(1, at, at + n);
        had.push([at, n]);
      }
      same("free", r.free, taken.filter((t) => t === 0).length);
    }
    for (const [at, n] of had) r.give(at, at + n);
    let holes = 0;
    r.each(
      (at, end) => (holes++, check("one hole again", at === 0 && end === SIZE)),
    );
    same("holes", holes, 1);
    throws("what's free isn't given back", Error, () => r.give(10, 12));
  }
});

await test("video memory", async () => {
  const b = await boot();
  const { vram, d, c, m } = b;
  same("limit", vram.limit, 0x2f0000000);
  const picture = Math.ceil(BOOT.size / PAGE) * PAGE;
  same("free", vram.free, 0x2f0000000 - picture);
  const small = vram.take(100, 1, "small");
  check(
    "whole pages, after the picture",
    small.at >= picture && small.size === PAGE,
  );
  const big = vram.take(3 * MIB, PAGE, "big");
  same("big ones are aligned to 2 MiB", big.at % (2 * MIB), 0);
  throws("there isn't that much", RangeError, () =>
    vram.take(12 * GIB, PAGE, "all"),
  );
  throws("the picture's isn't given out", d.ArcError, () =>
    vram.reserve(small.at, 1, "x"),
  );
  const u8 = vram.bytes(big);
  same("its bytes", u8.length, 3 * MIB);
  check("mapped once", vram.bytes(big) === u8);
  u8[5] = 7;
  vram.words(big)[0x1000] = 0x12345678;
  b.regs.post();
  same("the card sees them", c.memory.vramRead(big.at + 5, 1, "a test")[0], 7);
  vram.clear(big);
  check(
    "cleared",
    c.memory.vramRead(big.at, 3 * MIB, "a test").every((v) => v === 0),
  );
  vram.give(big);
  throws("twice", Error, () => vram.give(big));
  throws("its bytes, given back", Error, () => vram.bytes(big));
  vram.lower(0x2e0000000);
  vram.lower(0x2f0000000);
  same("it's never more again", vram.limit, 0x2e0000000);
  throws("not to within what's somebody's", d.ArcError, () =>
    vram.lower(2 * MIB),
  );
  throws("not to an odd place", d.ArcError, () => vram.lower(0x200001000));
  same("and nothing changed", vram.limit, 0x2e0000000);
  // All of it, and nothing above.
  let last = 0;
  const all = [];
  for (;;) {
    const e = thrown(() => all.push(vram.take(256 * MIB, PAGE, "all")));
    if (e !== null) break;
    last = Math.max(last, all.at(-1).at + all.at(-1).size);
  }
  check(
    "up to the limit",
    last <= 0x2e0000000 && last > 0x2d0000000,
    hex(last),
  );
  for (const x of all) vram.give(x);
  vram.give(small);
  same("all is back", vram.free, 0x2e0000000 - picture);
  b.regs.gone = true;
  throws("a card that's gone", d.ArcError, () =>
    vram.bytes(vram.take(1, 1, "x")),
  );
  check(
    "one mapping each, combined",
    m.mapped.filter((x) => x.at >= BAR2).every((x) => x.how === "combined"),
  );
  ends(b);
  const bad = await boot().then((x) => x.d);
  throws("no room for the GGTT's memory", bad.ArcError, () =>
    bad.makeVram({ ...b.facts, gsm: 0x1000000 }, b.regs),
  );
  throws("a small BAR", bad.ArcError, () =>
    bad.makeVram(
      { ...b.facts, bar2: { address: BAR2, size: 256 * MIB } },
      b.regs,
    ),
  );
});

await test("the GGTT before there's a PAT", async () => {
  const b = await boot();
  const { ggtt, vram, d, c, m } = b;
  const e = ggtt.peek(0x5000);
  check("the firmware's", e.lo === 0x5003 && e.hi === 0x100000);
  const s = vram.take(BOOT.size, PAGE, "surface");
  const at = ggtt.map(
    [{ at: s.at, size: s.size, system: false }],
    "display",
    "surface",
  );
  check(
    "after the picture's",
    at.at >= Math.ceil(BOOT.size / PAGE) * PAGE,
    hex(at.at),
  );
  const last = ggtt.peek(at.at + at.size - 1);
  same("its last page", last.lo, s.at + s.size - PAGE + 3);
  same("as the firmware's are", last.hi, 0x100000);
  throws("not the engines' yet", d.ArcError, () =>
    ggtt.map([{ at: s.at, size: PAGE, system: false }], "cached", "x"),
  );
  throws("not what isn't the driver's", d.ArcError, () =>
    ggtt.map([{ at: 0x2f0000000, size: PAGE, system: false }], "display", "x"),
  );
  throws("nor half pages", d.ArcError, () =>
    ggtt.map([{ at: s.at + 8, size: PAGE, system: false }], "display", "x"),
  );
  await m.run(ggtt.unmap(at));
  same("nowhere after", ggtt.peek(at.at).lo, 0);
  let twice = null;
  await ggtt.unmap(at).catch((x) => (twice = x));
  check("not twice", twice !== null);
  throws("what's mapped can't be kept", d.ArcError, () => {
    const x = ggtt.map(
      [{ at: s.at, size: s.size, system: false }],
      "display",
      "surface",
    );
    ggtt.keep(x.at + PAGE, 1, "x");
  });
  same("nobody was told", c.told, 0);
  ends(b);
});

await test("PAT, MOCS and compression's state", async () => {
  const b = await boot({ caches: true });
  const { c, d, card, vram, m } = b;
  PAT_VALUES.forEach((v, i) =>
    same(
      `PAT ${i}`,
      c.regs.get(i < 8 ? 0x4800 + 4 * i : 0x4848 + 4 * (i - 8)),
      v,
    ),
  );
  same("PAT of ATS", c.regs.get(0x47fc), PAT_ATS_VALUE);
  same("PAT of page tables", c.regs.get(0x4820), PAT_PTA_VALUE);
  // xe_mocs.c xe2_mocs_table: IG_PAT 8, L3 5:4, L4 3:2.
  const mocs = [
    [0, 0, 3],
    [1, 0, 3],
    [1, 3, 0],
    [1, 3, 3],
    [1, 0, 0],
  ];
  for (let i = 0; i < 16; i++) {
    const [ig, l3, l4] = mocs[Math.min(i, 4)];
    same(`MOCS ${i}`, c.regs.get(0x4000 + 4 * i), ig * 256 + l3 * 16 + l4 * 4);
  }
  for (let i = 0; i < 32; i++) {
    const v = i < 16 || i >= 20 ? PAT_VALUES[i] : undefined;
    check(`PAT ${i} is for programs`, d.patAllowed(i) === (v !== undefined));
    check(
      `PAT ${i} is coherent`,
      d.patCoherent(i) ===
        (v !== undefined && (v & 3) >= 2 && (v & 0x200) === 0),
    );
  }
  same("compression's state", d.readCcsBase(card), CCS);
  same("the limit stays", vram.limit, 0x2f0000000);
  c.regs.set(0x8800, ((0x2e1300000 / 4) % 2 ** 32) | 1);
  c.regs.set(0x8804, 0);
  c.regs.set(0x8804, Math.floor(0x2e1300000 / 4 / 2 ** 32));
  same("rounded down", d.readCcsBase(card), 0x2e1200000);
  same("the limit comes down", vram.limit, 0x2e1200000);
  c.regs.set(0x8800, ((0x2fc000000 / 4) % 2 ** 32) | 1);
  throws("over GSMBASE", d.ArcError, () => d.readCcsBase(card));
  c.regs.set(0x8800, 0);
  c.regs.set(0x8804, 0);
  throws("zeroes", d.ArcError, () => d.readCcsBase(card));
  ends(b);
  const x = await boot();
  const write = x.c.write.bind(x.c);
  x.c.write = (off, w, v) => write(off, w, off === 0x4004 ? 0 : v);
  throws("a register that doesn't take it", x.d.ArcError, () =>
    x.d.programCaches(x.card),
  );
  check("then there's no PAT of ours", !x.ggtt.patReady);
});

await test("the L2", async () => {
  const b = await boot({ caches: true });
  const { c, d, card, vram, regs, m, lines } = b;
  const s = vram.take(PAGE, PAGE, "surface");
  const shown = () => c.memory.shown[s.at];
  const u8 = vram.bytes(s);
  const writes = c.writes.length;
  d.flushL2(card);
  check("nothing before", !d.l2On(card) && c.writes.length === writes);
  d.hostL2(card);
  check("on", d.l2On(card) && c.memory.l2 && c.regs.get(0xb1ac) === 0xf);
  u8[0] = 1;
  regs.post();
  same("hidden", shown(), 0);
  d.flushL2(card);
  same("shown", shown(), 1);
  c.flushMs = 5;
  d.flushL2(card);
  d.flushL2(card);
  c.flushMs = 0.02;
  m.advance(20);
  d.flushL2(card);
  check(
    "two that are late aren't the end",
    !lines.some((l) => /isn't flushed/.test(l)),
  );
  c.flushMs = 1e6;
  for (let i = 0; i < 6; i++) d.flushL2(card);
  same(
    "three are, and said once",
    lines.filter((l) => /isn't flushed/.test(l)).length,
    1,
  );
  ends(b);
  const x = await boot({ caches: true });
  x.c.flushMs = 1e6;
  throws("the step fails if the first one doesn't end", x.d.ArcError, () =>
    x.d.hostL2(x.card),
  );
  check("and it's on all the same", x.d.l2On(x.card));
});

await test("the GGTT with everything", async () => {
  const b = await boot({ caches: true });
  const { ggtt, vram, d, c, card, m } = b;
  ggtt.invalidate = () => d.invalidateDirectly(card);
  ggtt.fillScratch();
  const free = vram.free;
  const zero = ggtt.peek(0xfedff000);
  check("scratch to the end", (zero.lo & 3) === 3 && zero.hi >>> 20 === 2);
  same("not beyond", ggtt.peek(0xfee00000).lo, 0);
  same("nor below", ggtt.peek(0x7ff000).lo, 0x7ff003);
  same("a stray read", c.memory.ggttRead(0x40000000, 4, "a test")[0], 0);
  const told = c.told;
  const one = vram.take(16 * PAGE, PAGE, "one");
  const dma = m.dmaAlloc(3 * PAGE);
  const s = ggtt.map(
    [0, 2, 1].map((i) => ({
      at: dma.phys + i * PAGE,
      size: PAGE,
      system: true,
    })),
    "system",
    "pages",
  );
  const x = ggtt.map(
    [{ at: one.at, size: one.size, system: false }],
    "cached",
    "ring",
    16 * PAGE,
  );
  same("aligned", x.at % (16 * PAGE), 0);
  await m.run(ggtt.settled());
  same("the TLB was told", c.told, told + 2);
  c.memory.ggttWrite(s.at + PAGE, Uint8Array.of(9), "a test");
  same("the second is the third", dma.bytes[2 * PAGE], 9);
  c.memory.ggttWrite(x.at + 5000, Uint8Array.of(8), "a test");
  same("video memory", c.memory.vramRead(one.at + 5000, 1, "a test")[0], 8);
  throws("the machine's as video memory", d.ArcError, () =>
    ggtt.map([{ at: dma.phys, size: PAGE, system: true }], "cached", "x"),
  );
  await m.run(ggtt.unmap(x));
  same("scratch again", c.memory.ggttRead(x.at + 5000, 1, "a test")[0], 0);
  vram.give(one);
  // One that the TLB doesn't answer for.
  ggtt.invalidate = () => Promise.reject(new d.ArcError("no answer"));
  let why = null;
  await m.run(ggtt.unmap(s).catch((e) => (why = e)));
  check("unmap says so", why instanceof d.ArcError);
  ggtt.invalidate = () => d.invalidateDirectly(card);
  const y = ggtt.map(
    [{ at: one.at, size: 3 * PAGE, system: false }],
    "cached",
    "y",
  );
  check("and its addresses stay taken", y.at !== s.at);
  same("memory is as before", vram.free, free);
  // An entry that doesn't take.
  const write64 = c.write64.bind(c);
  c.write64 = () => {};
  throws("an entry that doesn't read back", d.ArcError, () =>
    ggtt.map([{ at: one.at, size: PAGE, system: false }], "cached", "z"),
  );
  c.write64 = write64;
  ends(b);
});

/** The physWrite64s into tables: what an entry leads to is posted before it. */
function watchLinks({ m, c }) {
  const write = m.physWrite64.bind(m);
  m.physWrite64 = (at, lo, hi) => {
    if (at >= BAR2 && (lo & 0xfff) === 0x1b) {
      const t = (hi % 0x100000) * 2 ** 32 + lo - (lo % PAGE);
      c.memory.vramRead(t, PAGE, "a table that's led to");
    }
    write(at, lo, hi);
  };
}
const UC = { pat: 3, write: true, atomics: false };

await test("an address space", async () => {
  const b = await boot({ caches: true });
  const { vram, d, c, card, m } = b;
  watchLinks(b);
  const before = vram.free;
  const s = d.openSpace(card, { asid: 0, scratch: false });
  const who = { root: s.root, asid: 0 };
  same("one table", before - vram.free, PAGE);
  same("nothing", c.memory.walk(s.root, 0x1000, "a test"), null);
  // All of video memory at 256 GiB, as the copy engine has it.
  const gone = s.bind(
    256 * GIB,
    [{ at: 0, size: vram.limit, system: false }],
    vram.limit,
    UC,
  );
  same("nothing goes", gone.length, 0);
  check("nothing's stale", !s.stale);
  const p = c.memory.walk(s.root, 256 * GIB + 0x123456789, "a test");
  check(
    "2 MiB pages",
    p.page === 2 * MIB && p.at === 0x123400000 && p.pat === 3 && !p.system,
    JSON.stringify(p),
  );
  same("tables", before - vram.free, 15 * PAGE); // the root, 3, 2, and 12 of 1 for 11.75 GiB
  s.bind(1024 * GIB, [{ at: 0, size: vram.limit, system: false }], vram.limit, {
    ...UC,
    pat: 12,
  });
  same(
    "PAT's bit 2 of a big page",
    c.memory.walk(s.root, 1024 * GIB, "a test").pat,
    12,
  );
  const w = c.memory.vramRead(s.root, PAGE, "a test");
  check(
    "the root has one entry",
    w.slice(8).every((v) => v === 0),
  );
  // Every index there is, both sizes.
  const dma = m.dmaAlloc(4 * MIB);
  for (let pat = 0; pat < 28; pat++) {
    if (!d.patAllowed(pat)) continue;
    s.bind(
      0x200000,
      [{ at: 0x40000000, size: 2 * MIB, system: false }],
      2 * MIB,
      { pat, write: false, atomics: true },
    );
    s.bind(0x400000, [{ at: 0x40001000, size: PAGE, system: false }], PAGE, {
      ...UC,
      pat,
    });
    const big = c.memory.walk(s.root, 0x200000, "a test");
    const small = c.memory.walk(s.root, 0x400000, "a test");
    check(
      `PAT ${pat}`,
      big.pat === pat &&
        small.pat === pat &&
        big.page === 2 * MIB &&
        small.page === PAGE,
    );
    check("read only", !big.write && small.write);
    const sys = () =>
      s.bind(0x600000, [{ at: dma.phys, size: PAGE, system: true }], PAGE, {
        ...UC,
        pat,
      });
    if (d.patCoherent(pat)) {
      sys();
      check("the machine's", c.memory.walk(s.root, 0x600000, "a test").system);
    } else throws(`the machine's memory by PAT ${pat}`, d.ArcError, sys);
  }
  for (const pat of [16, 19, 28, 31, -1, 2.5])
    throws(`PAT ${pat}`, d.ArcError, () =>
      s.bind(0, "null", PAGE, { ...UC, pat }),
    );
  const one = [{ at: 0, size: PAGE, system: false }];
  throws("not its size", d.ArcError, () => s.bind(0, one, 2 * PAGE, UC));
  throws("beyond 48 bits", d.ArcError, () => s.bind(2 ** 48, one, PAGE, UC));
  throws("compression's state", d.ArcError, () =>
    s.bind(0, [{ at: CCS, size: PAGE, system: false }], PAGE, UC),
  );
  throws("half a page", d.ArcError, () => s.bind(0x800, one, PAGE, UC));
  throws("NaN", d.ArcError, () => s.bind(NaN, one, PAGE, UC));
  s.bind(2 ** 48 - PAGE, one, PAGE, UC);
  same("the last page", c.memory.walk(s.root, 2 ** 48 - 1, "a test").at, 0);
  // Pieces that go on are one.
  const ps = Array.from({ length: 512 }, (_, i) => ({
    at: 0x80000000 + i * PAGE,
    size: PAGE,
    system: false,
  }));
  s.bind(4 * GIB, ps, 2 * MIB, UC);
  same(
    "pieces that go on",
    c.memory.walk(s.root, 4 * GIB, "a test").page,
    2 * MIB,
  );
  // The end of a big page goes: the rest is there still, by the same bits.
  s.stale = false;
  s.bind(4 * GIB, ps, 2 * MIB, { pat: 6, write: true, atomics: true });
  s.unbind(4 * GIB + MIB, MIB);
  check("stale", s.stale);
  const half = c.memory.walk(s.root, 4 * GIB + 5 * PAGE, "a test");
  check(
    "split",
    half.at === 0x80005000 &&
      half.pat === 6 &&
      half.write &&
      half.page === PAGE,
    JSON.stringify(half),
  );
  same("gone", c.memory.walk(s.root, 4 * GIB + MIB, "a test"), null);
  const f = s.find(4 * GIB + 5 * PAGE + 77);
  check("find", f.at === 0x80005000 && f.size === PAGE && !f.system);
  check(
    "find in a big one",
    s.find(256 * GIB + 0x123456789).at === 0x123400000,
  );
  same("find nothing", s.find(4 * GIB + MIB), null);
  // A write through it, as an engine's.
  const t = vram.take(PAGE, PAGE, "target");
  s.bind(0x10000000, [{ at: t.at, size: PAGE, system: false }], PAGE, UC);
  check(
    "written",
    c.memory.spaceWrite(who, 0x10000010, Uint8Array.of(5), "a test").bad ===
      undefined,
  );
  same("there", c.memory.vramRead(t.at + 16, 1, "a test")[0], 5);
  vram.give(t);
  for (const x of s.end()) vram.give(x);
  throws("after its end", Error, () => s.unbind(0, PAGE));
  same("all's back", vram.free, before);
  ends(b);
});

await test("a space with scratch", async () => {
  const b = await boot({ caches: true });
  const { vram, d, c, card } = b;
  const before = vram.free;
  const s = d.openSpace(card, { asid: 7, scratch: true });
  for (const va of [0, 0x1234567000, 2 ** 47, 2 ** 48 - 1]) {
    const p = c.memory.walk(s.root, va, "a test");
    check("null everywhere", p?.null && p.page === GIB);
  }
  s.bind(0x5000, [{ at: 0x40000000, size: PAGE, system: false }], PAGE, UC);
  check("what was there may be in the TLB", s.stale);
  check(
    "beside it",
    c.memory.walk(s.root, 0x4000, "a test").null &&
      c.memory.walk(s.root, 0x200000, "a test").page === 2 * MIB,
  );
  s.bind(3 * GIB, "null", 2 * GIB, UC);
  const old = s.unbind(0, 2 ** 48);
  check(
    "all of it",
    old.length >= 3 && c.memory.walk(s.root, 0x5000, "a test").page === GIB,
    old.length,
  );
  for (const x of [...old, ...s.end()]) vram.give(x);
  same("all's back", vram.free, before);
  ends(b);
});

// ---------------------------------------------------------------- at random

/** Runs of pages: where a space's are, by a map. */
await test(`spaces at random (seed ${seed})`, async () => {
  const b = await boot({ caches: true });
  const { vram, d, c, card, m } = b;
  watchLinks(b);
  const dma = m.dmaAlloc(8 * MIB);
  const take = vram.take;
  let left = Infinity;
  vram.take = (...a) => {
    if (left-- <= 0) throw new RangeError("a test says there's none");
    return take(...a);
  };
  const before = vram.free;
  // Places near where tables end: a stretch of 2 MiB, of 1 GiB, of 512 GiB.
  const bases = [0, GIB - 4 * MIB, 512 * GIB - 4 * MIB, 2 ** 47 - 4 * MIB];
  const REACH = 2048; // pages after each
  const spaces = [false, true].map((scratch, i) => ({
    s: d.openSpace(card, { asid: i + 1, scratch }),
    asid: i + 1,
    scratch,
    map: new Map(),
  }));
  let refused = 0;
  for (let round = 0; round < ROUNDS && failures < 10; round++) {
    const t = spaces[random(2)];
    const base = bases[random(bases.length)];
    let first = random(REACH);
    let pages = 1 + random(random(3) === 0 ? 1200 : 20);
    if (random(3) === 0) first = Math.floor(first / 512) * 512;
    if (random(4) === 0) pages = 512 * (1 + random(3));
    pages = Math.min(pages, REACH - first);
    const va = base + first * PAGE;
    const kind = random(8);
    const o = {
      pat: [0, 3, 6, 9, 11, 12][random(6)],
      write: random(4) !== 0,
      atomics: random(2) === 0,
    };
    const now = [];
    let pieces = null;
    if (kind >= 3) {
      pieces = [];
      const system = kind === 7;
      if (system) o.pat = [1, 2, 5, 7][random(4)];
      for (let n = pages; n > 0;) {
        const k = random(3) === 0 ? 1 + random(n) : n;
        // Often at the same place within 2 MiB as its address is.
        const within =
          random(2) === 0 ? (first + pages - n) % 512 : random(512);
        const at = system
          ? dma.phys + random(8 * 256 - Math.min(k, 2047)) * PAGE
          : 0x40000000 + random(64) * 2 * MIB + within * PAGE;
        const size = Math.min(k, 2047) * PAGE;
        pieces.push({ at, size, system });
        for (let i = 0; i < size; i += PAGE)
          now.push({ at: at + i, system, pat: o.pat, write: o.write });
        n -= size / PAGE;
      }
    }
    left = random(6) === 0 ? random(4) : Infinity;
    const free = vram.free;
    let gone = null;
    const e = thrown(() => {
      gone =
        kind < 2
          ? t.s.unbind(va, pages * PAGE)
          : t.s.bind(va, kind === 2 ? "null" : pieces, pages * PAGE, o);
    });
    left = Infinity;
    if (e !== null) {
      refused++;
      check("it's for want of memory", e instanceof RangeError, e.stack);
      same("and nothing's lost", vram.free, free);
    } else {
      for (let i = 0; i < pages; i++) {
        const at = va + i * PAGE;
        if (kind < 2) t.map.delete(at);
        else t.map.set(at, kind === 2 ? { null: true } : now[i]);
      }
      if (t.s.stale) c.memory.forget(t.asid);
      t.s.stale = false;
      for (const x of gone) {
        // Whoever has it next writes in it.
        vram.words(x).fill(0xdeadbeef);
        vram.give(x);
      }
      b.regs.post();
    }
    const who = { root: t.s.root, asid: t.asid };
    const look = (at) => {
      if (at < 0) return;
      const p = c.memory.translate(who, at, "a test");
      const want = t.map.get(at) ?? (t.scratch ? { null: true } : null);
      const ok =
        want === null || p === null
          ? want === p
          : want.null
            ? p.null === true
            : !p.null &&
              p.at + (at % p.page) === want.at &&
              p.system === want.system &&
              p.pat === want.pat &&
              p.write === want.write;
      check(
        `page ${hex(at)} in round ${round}`,
        ok,
        `${JSON.stringify(p)}, not ${JSON.stringify(want)}`,
      );
    };
    const end = va + (pages - 1) * PAGE;
    for (const at of [va - PAGE, va, end, end + PAGE]) look(at);
    for (let i = 0; i < 12; i++) look(va + random(pages) * PAGE);
    for (let i = 0; i < 12; i++)
      look(bases[random(bases.length)] + random(REACH) * PAGE);
  }
  check("some were refused", refused > 0 || ROUNDS < 200);
  for (const t of spaces) {
    for (const [at, want] of t.map) {
      const p = c.memory.walk(t.s.root, at, "a test");
      check(
        `page ${hex(at)} at the end`,
        want.null ? p.null : p.at + (at % p.page) === want.at,
      );
    }
    // With nothing bound, there's only what there was at first.
    for (const x of t.s.unbind(0, 2 ** 48)) vram.give(x);
    same(
      "tables that are left",
      t.s.end().map((x) => vram.give(x)).length,
      t.scratch ? 3 : 1,
    );
  }
  same("all's back", vram.free, before);
  ends(b);
});

fs.rmSync(dir, { recursive: true });
console.log(`arc's memory: ${checks} checks, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
