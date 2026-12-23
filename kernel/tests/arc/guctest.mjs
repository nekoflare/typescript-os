// The arc driver's side of GuC (drivers/arc/guc/) by itself: its firmware's
// file, both loads, the data it's given, messages both ways, contexts, clocks,
// and all of that going wrong. Through the driver's own registers, video
// memory and GGTT, against the simulated card's memory (memory.mjs) and a GuC
// that's written here after Linux's side of the interface (xe/abi/,
// xe/xe_guc*.c): it knows no context's contents and runs no job.
//
//   node tests/arc/guctest.mjs [-v]     (from kernel/)
//   GUC=bmg_guc_70.bin node ...         a real file is read, too
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { Machine, PAGE, hex } from "./machine.mjs";
import { Memory } from "./memory.mjs";

const VERBOSE = process.argv.includes("-v");
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

let failures = 0;
let checks = 0;
let label = "";
function check(what, ok, detail = "") {
  checks++;
  if (ok || ++failures > 60) return;
  console.log(`FAIL: ${label}: ${what}${detail === "" ? "" : ` (${detail})`}`);
}
const same = (what, a, b) =>
  check(
    what,
    JSON.stringify(a) === JSON.stringify(b),
    `${JSON.stringify(a)}, not ${JSON.stringify(b)}`,
  );

// ---------------------------------------------------------------- the driver

const kernel = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const T = (globalThis.__arcguc = { m: null, file: null });
const shims = {
  "jsos:intrinsics": `
    const T = globalThis.__arcguc;
    export const physRead = (...a) => T.m.physRead(...a);
    export const physWrite = (...a) => T.m.physWrite(...a);
    export const physWrite64 = (...a) => T.m.physWrite64(...a);
    export const mapPhys = (...a) => T.m.mapPhys(...a);
    export const deviceMemory = (...a) => T.m.deviceMemory(...a);
    export const irqEnable = (on) => T.m.irqEnable(on);
    export const timeNow = () => T.m.timeNow();`,
  "@/hw/dma": `export const dmaBarrier = () => globalThis.__arcguc.m.fence();`,
  "@/hw/driverlog": `export const driverLog = null;`,
  "@/hw/firmware": `export const firmware = async () => globalThis.__arcguc.file;`,
  "@/hw/pci/pci": `export const COMMAND_BUS_MASTER = 4;`,
  "@/hw/wait": `
    const T = globalThis.__arcguc;
    export const sleep = (ms) => T.m.sleep(ms);
    export const timer = (ms) => {
      const m = T.m;
      let s = null;
      const done = new Promise((r) => m.sleepers.push((s = { at: m.now + ms, done: r })));
      return { done, cancel() { const i = m.sleepers.indexOf(s); if (i >= 0) m.sleepers.splice(i, 1); } };
    };`,
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arcguc-"));
const out = path.join(dir, "driver.mjs");
await esbuild.build({
  stdin: {
    contents: [
      ...["vram", "ggtt", "cache", "registers", "types", "engines"],
      ...[
        "file",
        "load",
        "ads",
        "channel",
        "memory",
        "slpc",
        "submit",
        "guc",
      ].map((f) => `guc/${f}`),
    ]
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
const D = await import(pathToFileURL(out));
fs.rmSync(dir, { recursive: true });

// --------------------------------------------------------- what C has it as

/** offsetof() and sizeof() of Linux v7.3's structs (xe_guc_fwif.h, xe_guc_ads.c's __guc_ads_blob, abi/), as gcc gives them. */
const C = {
  regStateList: 0,
  schedulerPolicies: 4100,
  gtSystemInfo: 4104,
  goldenContext: 4116,
  engStateSize: 4180,
  privateData: 4244,
  umInitData: 4248,
  captureInstance: 4252,
  captureClass: 4380,
  captureGlobal: 4508,
  waKlvLow: 4516,
  waKlvHigh: 4520,
  waKlvSize: 4524,
  ads: 4572,
  policies: 4572,
  dpcPromote: 4636,
  policiesValid: 4640,
  maxItems: 4644,
  globalFlags: 4648,
  systemInfo: 4668,
  enabledMasks: 5180,
  engineUsage: 5308,
  umParams: 21692,
  umQueues: 21724,
  regset: 21820,
};

// --------------------------------------------------------- a firmware's file

/** As the real one is made: 128 bytes of header, code, 384 of key. */
function makeFile(o = {}) {
  const ucode = o.ucode ?? 0x10000;
  const key = o.key ?? 96;
  const b = new Uint8Array(128 + ucode + key * 4 + (o.more ?? 0));
  const w = new Uint32Array(b.buffer);
  for (let i = 32; i < w.length; i++) w[i] = (i * 0x9e3779b1) >>> 0;
  w[0] = 6;
  w[1] = 32 + key + (o.modulus ?? 96) + 1;
  w[2] = 0x10000;
  w[6] = w[1] + ucode / 4;
  w[7] = key;
  w[8] = o.modulus ?? 96;
  w[9] = 1;
  w[16] = o.version ?? 0x464801;
  w[17] = 0x12601;
  w[30] = o.privateData ?? 0x20000;
  return b;
}

// ---------------------------------------------------------------- the card

const BAR0 = 0xfb000000;
const BAR2 = 0x7800000000;
const CCS = 0x2fb800000;
const GSM = 0x2fd000000;
const BOOT = {
  pipe: 0,
  surface: 0,
  vram: 0,
  size: 1920 * 1080 * 4,
  width: 1920,
  height: 1080,
  stride: 1920 * 4,
  flags: { lo: 3, hi: 0x100000 },
};
const TABLE = [1, 1, 8, 2, 1, 4, 70, 1, 32, 75, 2, 0xabc, 0xdef];
const [RP0, RPN, RPE] = [171, 24, 96];

class Card {
  bar0 = BAR0;
  bar0Size = 16 * MIB;
  bar2 = BAR2;
  bar2Size = 16 * GIB;
  patDone = true;
  display = null;
  regs = new Map([
    [0x101010, 0x80],
    [0xc000, 1],
    [0x138000, RP0 + RPN * 65536],
    [0x13800c, RPE],
    [0xa008, 48 * 2 ** 23],
    [0xa168, 0xffffffff],
    [0xc60, 48],
  ]);
  gone = false;
  constructor(m, o) {
    this.m = m;
    m.card = this;
    this.o = o;
    this.memory = new Memory(this, {
      vram: 12 * GIB,
      ccs: CCS,
      gsm: GSM,
      dsm: GSM + 8 * MIB,
    });
    this.memory.mapBoot(BOOT.surface, BOOT.vram, BOOT.size, BOOT.flags);
    this.guc = new Guc(this, o);
    for (const [at, v] of o.regs ?? []) this.regs.set(at, v);
  }
  mayMaster() {
    return true;
  }
  read(off) {
    if (this.gone) return 0xffffffff;
    if (off >= 8 * MIB) return this.memory.readEntry(off - 8 * MIB);
    if (off === 0x1901f8) this.memory.drain(false);
    return (this.regs.get(off) ?? 0) >>> 0;
  }
  write(off, width, v) {
    if (this.gone) return;
    const was = (this.regs.get(off) ?? 0) >>> 0;
    const { m } = this;
    switch (off) {
      case 0x1901f8:
        return void (this.memory.drain(false), this.memory.post());
      case 0xd8c:
        return void this.memory.drain(true);
      case 0xc050:
      case 0xc340:
        if (was & 1)
          return m.fail(`${hex(off)} is written, though it's locked`);
        return void this.regs.set(
          off,
          this.o.wopcmSticks === false ? was : (v | 1) >>> 0,
        );
      case 0x941c:
        if (v !== 8) return m.fail(`GDRST = ${hex(v)}`);
        this.regs.set(off, 8);
        if (this.o.resetSticks) return;
        return void m.later(0.1, () => {
          this.regs.set(off, 0);
          this.guc.reset();
        });
      case 0xc314: {
        const now = (was & ~(v >>> 16)) | (v & (v >>> 16));
        this.regs.set(off, now);
        if (now & 1) this.guc.dma();
        return;
      }
      case 0xcf7c:
        if (this.regs.get(0xcf80) !== 0x40) m.fail("DESC0 before DESC1");
        this.memory.drain(false);
        return this.memory.forgetGgtt();
      case 0x1901f0:
        return this.guc.told();
      case 0xc000:
      case 0xa008:
      case 0xa024:
      case 0x138000:
        return m.fail(`${hex(off)} is written`);
      default:
        this.regs.set(off, v);
    }
  }
  write64(off, lo, hi) {
    if (off < 8 * MIB)
      return this.m.fail(`64 bits are written to register ${hex(off)}`);
    this.memory.writeEntry(off - 8 * MIB, lo, hi);
  }
}

// --------------------------------------------------------------------- GuC

const WHO = "GuC";
class Guc {
  running = false;
  generation = 0;
  loads = 0;
  config = new Map();
  on = false;
  contexts = new Map();
  /** Actions as they came, each its words. */
  heard = [];
  slpc = { state: 0, page: 0, clocks: [40, 200], set: [] };
  /** What it does wrong. */
  silent = new Set();
  refuse = new Map();
  /** Kinds it answers with before the right one: [action, kind, times]. */
  odd = [];
  deaf = false;
  constructor(card, o) {
    this.card = card;
    this.m = card.m;
    this.o = o;
    this.mem = card.memory;
  }
  get regs() {
    return this.card.regs;
  }
  later(ms, f) {
    const g = this.generation;
    this.m.later(ms, () => g === this.generation && f());
  }
  reset() {
    this.generation++;
    this.running = false;
    this.on = false;
    this.config.clear();
    this.contexts.clear();
    this.slpc.state = 0;
    this.regs.set(0xc000, 1);
  }

  // Loading (xe_guc.c:1019 to 1187, xe_uc_fw.c:865).
  dma() {
    const r = (at) => this.regs.get(at) ?? 0;
    const { m, mem } = this;
    if (!(r(0xc000) & 1)) m.fail("GuC is loaded, and isn't in reset");
    if (!(r(0xc050) & 1) || !(r(0xc340) & 1))
      m.fail("GuC is loaded, and WOPCM isn't said");
    same(
      "DMA's spaces",
      [r(0xc304), r(0xc30c), r(0xc308)],
      [0x80000, 0x70000, 0x2000],
    );
    same("DMA_CTRL", r(0xc314), 0x11);
    same("the shim", r(0xc064), 0x03008602);
    same("GT_PM_CONFIG", r(0x13816c), 1);
    check("ARAT isn't masked", ((r(0xa168) >>> 9) & 1) === 0);
    const from = r(0xc300);
    const size = r(0xc310);
    const file = this.o.file;
    const code = mem.ggttRead(from, size, WHO);
    same("what's moved", Buffer.compare(code, file.subarray(0, size)), 0);
    const words = new Uint32Array(code.slice(0, 128).buffer);
    const ucode = (words[6] - words[1]) * 4;
    same("how much is moved", size, 128 + ucode);
    const key = mem.ggttRead(r(0xc200), words[7] * 4, WHO);
    same(
      "the signature",
      Buffer.compare(key, file.subarray(size, size + words[7] * 4)),
      0,
    );
    this.parameters = Array.from({ length: 14 }, (_, i) => r(0xc184 + i * 4));
    same("SOFT_SCRATCH_0", r(0xc180), 0);
    const load = this.loads++;
    this.generation++;
    if (this.o.dmaSticks) return;
    const fails = this.o.status?.[load];
    const say = (rom, kernel, more = 0) =>
      this.regs.set(0xc000, (more + kernel * 256 + rom * 2) >>> 0);
    this.later(0.2, () => this.regs.set(0xc314, this.regs.get(0xc314) & ~1));
    this.later(1, () => say(0x1a, 0));
    this.later(2, () =>
      fails && fails[0] ? say(fails[0], 0, 0x40000000) : say(0x76, 1),
    );
    if (fails && fails[0]) return;
    this.later(6, () => say(0x76, 5));
    this.later(12, () => {
      if (fails) return fails[1] ? say(0x76, fails[1]) : undefined;
      this.start(load);
      say(0x76, 0xf0, 0x80010000);
    });
  }
  start(load) {
    this.running = true;
    const [log, wa, features, debug, ads, devid, ...rest] = this.parameters;
    const { mem } = this;
    same("the log's flags", log % PAGE, 0x3f7);
    same("DEBUG", debug, 0x40);
    same("DEVID", devid, 0xe20b0000);
    same("the other parameters", rest, [0, 0, 0, 0, 0, 0, 0, 0]);
    same("the ADS's bits", ads & 1, 0);
    // The log is GuC's: all of it is there, and zeroed.
    const logAt = log - (log % PAGE);
    same(
      "the log",
      mem.ggttWords(logAt, 27, WHO).some((v) => v !== 0),
      false,
    );
    mem.ggttWrite(logAt + 0x115000 - 4, new Uint8Array(4), WHO);
    this.log = logAt;
    this.features = features;
    this.wa = wa;
    this.ads = this.readAds((ads / 2) * PAGE, load === 0);
  }
  /** What's in the ADS, by C's offsets. */
  readAds(base, bare) {
    const { m, mem } = this;
    const w = mem.ggttWords(base, C.regset / 4, WHO);
    const u = (at) => w[at / 4];
    const list = (at, n) => Array.from(w.subarray(at / 4, at / 4 + n));
    same("policies", u(C.schedulerPolicies), base + C.policies);
    same("system info", u(C.gtSystemInfo), base + C.systemInfo);
    same("policies' values", list(C.dpcPromote, 4), [500000, 1, 15, 0]);
    // The private data: all of it GuC's, zeroed, and a page's beginning.
    const p = u(C.privateData);
    const size = new Uint32Array(this.o.file.slice(0, 128).buffer)[30];
    same("private data is a page's", p % PAGE, 0);
    check(
      "private data is zeroed",
      !mem.ggttRead(p, size, WHO).some((b) => b !== 0),
    );
    mem.ggttWrite(p, new Uint8Array(size).fill(0xee), WHO);
    const mapping = new Uint8Array(
      w.slice(C.systemInfo / 4, C.enabledMasks / 4).buffer,
    );
    const enabled = list(C.enabledMasks, 16);
    const a = {
      base,
      engines: [],
      lists: new Map(),
      goldens: new Map(),
      klvs: [],
    };
    for (let c = 0; c < 16; c++)
      for (let l = 0; l < 32; l++)
        if (mapping[c * 32 + l] !== 32)
          a.engines.push([c, l, mapping[c * 32 + l]]);
    a.enabled = enabled;
    if (bare) {
      same(
        "no engines at first",
        [a.engines, enabled.some((v) => v)],
        [[], false],
      );
      return a;
    }
    for (const [c, , i] of a.engines) {
      if (!((enabled[c] >>> i) & 1))
        m.fail(`engine ${c}:${i} is mapped, and not enabled`);
      const [at, n] = list(C.regStateList + (c * 32 + i) * 8, 2);
      const r = mem.ggttWords(at, n * 4, WHO);
      a.lists.set(
        `${c}:${i}`,
        Array.from({ length: n }, (_, k) =>
          Array.from(r.subarray(k * 4, k * 4 + 4)),
        ),
      );
    }
    for (let c = 0; c < 16; c++)
      if (enabled[c])
        a.goldens.set(c, {
          at: u(C.goldenContext + c * 4),
          size: u(C.engStateSize + c * 4),
        });
      else
        same(`class ${c} has no golden context`, u(C.goldenContext + c * 4), 0);
    same("keys' upper half", u(C.waKlvHigh), 0);
    a.klvs = Array.from(mem.ggttWords(u(C.waKlvLow), u(C.waKlvSize) / 4, WHO));
    for (const at of [C.captureInstance, C.captureClass])
      for (let o = 0; o < 2; o++)
        for (const v of list(at + o * 64, 6))
          same("a capture list", mem.ggttWords(v, 1, WHO)[0], 0);
    for (const v of list(C.captureGlobal, 2))
      same("a global capture list", mem.ggttWords(v, 1, WHO)[0], 0);
    same("fault parameters", u(C.umInitData), base + C.umParams);
    same("their timeout", list(C.umParams, 2), [0xffffffff, 0xffffffff]);
    for (let q = 0; q < 3; q++) {
      const [lo, hi, va, bytes] = list(C.umQueues + q * 32, 4);
      same("a fault queue's size", bytes, 65536);
      const e = mem.ggtt(va / PAGE, WHO);
      same(
        "a fault queue's two addresses",
        [e.at, e.system, e.cached],
        [hi * 2 ** 32 + lo, false, false],
      );
    }
    return a;
  }

  // Messages by registers (xe_guc.c:1497).
  told() {
    if (!this.running || this.deaf) return;
    const w = [0, 4, 8, 12].map(
      (o) => (this.regs.get(0x190240 + o) ?? 0) >>> 0,
    );
    if (w[0] >>> 31 === 0 && w[0] !== 0)
      return this.later(0.05, () => this.byRegisters(w));
    if (this.on) this.later(0.02, () => this.readRing());
  }
  reply(v, rest = []) {
    [v, ...rest].forEach((x, i) => this.regs.set(0x190240 + i * 4, x >>> 0));
  }
  byRegisters(w) {
    const odd = this.odd.find((o) => o[0] === w[0] && o[2] > 0);
    if (odd !== undefined) {
      odd[2]--;
      this.reply(0x80000000 + odd[1] * 2 ** 28 + 5);
      if (odd[1] === 3) this.later(100, () => this.byRegisters(w));
      return;
    }
    const ok = (v) => this.reply(0xf0000000 + v);
    const no = (e) => this.reply(0xe0000000 + e);
    if (this.silent.has(w[0])) return;
    if (this.refuse.has(w[0])) return no(this.refuse.get(w[0]));
    switch (w[0]) {
      case 0x4100: {
        const table = this.o.table ?? TABLE;
        if (w[3] === 0) return ok(table.length * 4);
        if (w[3] < table.length * 4) return no(0x102);
        this.mem.ggttWriteWords(w[1] + w[2] * 2 ** 32, table, WHO);
        return ok(0);
      }
      case 0x0508: {
        const [key, n] = [w[1] >>> 16, w[1] & 0xffff];
        if (key < 0x902 || key > 0x907) return ok(0);
        same("a key's length", n, key === 0x904 || key === 0x907 ? 1 : 2);
        this.config.set(key, w[2] + w[3] * 2 ** 32);
        return ok(1);
      }
      case 0x4509: {
        const c = (k) => this.config.get(k);
        same("the rings' sizes", [c(0x904), c(0x907)], [4096, 131072]);
        this.to = { state: c(0x903), ring: c(0x902), head: 0, words: 1024 };
        this.from = { state: c(0x906), ring: c(0x905), tail: 0, words: 32768 };
        this.on = w[1] === 1;
        return ok(0);
      }
      default:
        this.m.fail(
          `GuC is asked ${w.map((v) => hex(v)).join(" ")} by registers`,
        );
        return no(0x30);
    }
  }

  // The rings (xe_guc_ct.c).
  /** A ring's state: what has got there, as whoever's behind only thinks there's less than there is. */
  state(at, n) {
    const p = this.mem.ggtt(Math.floor(at / PAGE), WHO);
    const from = p.at + (at % PAGE);
    return new Uint32Array(this.mem.gpu.slice(from, from + n * 4).buffer);
  }
  readRing() {
    if (this.deaf) return;
    const { to, mem, m } = this;
    const [head, tail, status] = this.state(to.state, 3);
    if (head !== to.head || status !== 0)
      m.fail("somebody writes GuC's head or status");
    if (tail >= to.words)
      return m.fail(`the tail of the ring to GuC is ${tail}`);
    while (to.head !== tail) {
      const [h] = mem.ggttWords(to.ring + to.head * 4, 1, WHO);
      if (h === 0) {
        to.head = (to.head + 1) % to.words;
        continue;
      }
      const n = h & 0xff;
      if (h & 0xff00) m.fail(`a message's format is ${hex(h)}`);
      if (to.head + n + 1 > to.words) m.fail("a message to GuC wraps");
      if ((tail - to.head + to.words) % to.words < n + 1)
        m.fail("a message to GuC isn't all there");
      const w = Array.from(mem.ggttWords(to.ring + (to.head + 1) * 4, n, WHO));
      to.head = (to.head + n + 1) % to.words;
      this.message(h >>> 16, w);
    }
    mem.ggttWriteWords(to.state, [to.head], WHO);
  }
  say(fence, words) {
    const { from, mem, m } = this;
    const [head] = this.state(from.state, 1);
    const free = (head - from.tail - 1 + from.words) % from.words;
    if (words.length + 1 > free)
      return m.fail("GuC has no room for what it says");
    [fence * 65536 + words.length, ...words].forEach((v) => {
      mem.ggttWriteWords(from.ring + from.tail * 4, [v >>> 0], WHO);
      from.tail = (from.tail + 1) % from.words;
    });
    mem.ggttWriteWords(from.state + 4, [from.tail], WHO);
  }
  news(...words) {
    this.say(0, [0x90000000 + words[0], ...words.slice(1)]);
  }
  message(fence, w) {
    const kind = w[0] >>> 28;
    const action = w[0] & 0xffff;
    this.heard.push([action, ...w.slice(1)]);
    if (kind !== 0 && kind !== 2) this.m.fail(`a message of the kind ${kind}`);
    if ((kind === 2) !== fence >= 0x8000)
      this.m.fail(`message ${hex(fence)} is of the kind ${kind}`);
    const ok = (v = 0, ...rest) =>
      kind === 0 && this.say(fence, [0xf0000000 + v, ...rest]);
    const no = (e) => this.say(fence, [0xe0000000 + e]);
    if (this.silent.has(action)) return;
    if (this.refuse.has(action)) return no(this.refuse.get(action));
    const odd = this.odd.find((o) => o[0] === action && o[2] > 0);
    if (odd !== undefined) {
      odd[2]--;
      this.say(fence, [0x80000000 + odd[1] * 2 ** 28 + 5]);
      if (odd[1] === 3)
        this.later(this.o.busyMs ?? 700, () => this.message(fence, w));
      return;
    }
    const c = this.contexts.get(w[action === 0x4502 ? 2 : 1]);
    switch (action) {
      case 0x550e:
        this.optIns = Array.from(this.mem.ggttWords(w[1], w[3], WHO));
        return ok();
      case 0x509:
        this.policy = w.slice(1);
        return ok();
      case 0x7002: // (The real one's answer, too.)
        return no(0x30);
      case 0x7000:
        if (w[1] < 1 || w[1] > 0xfffff)
          this.m.fail(`the TLB's number is ${w[1]}`);
        if (
          w[2] === 0x80000003
            ? w.length !== 3
            : w[2] !== 0x80000001 ||
              w.length !== 7 ||
              w[3] === 0 ||
              w.slice(4).join() !== "0,0,36"
        )
          this.m.fail(`the TLB is told ${hex(w[2])}`);
        this.mem.drain(false);
        this.mem.forgetGgtt();
        return this.later(0.05, () => this.news(0x7001, w[1]));
      case 0x4502:
        if (c !== undefined) return no(0x101);
        same(
          "a registration",
          [w.length, w[2], w.slice(5, 10)],
          [12, w[2], [0, 0, 0, 0, 0]].map((x, i) => (i === 1 ? w[2] : x)),
        );
        if (w[1] !== 1) this.m.fail(`a context's flags are ${w[1]}`);
        this.contexts.set(w[2], {
          kind: w[3],
          mask: w[4],
          desc: w[10] + w[11] * 2 ** 32,
          policies: new Map(),
          on: false,
          runs: 0,
        });
        return;
      case 0x100b:
        if (c === undefined) return no(0x100);
        for (let i = 2; i < w.length; i += 2) {
          if ((w[i] & 0xffff) !== 1) return no(0x103);
          c.policies.set(w[i] >>> 16, w[i + 1]);
        }
        return;
      case 0x1000:
        if (c === undefined) return no(0x100);
        if (!c.on) this.m.fail(`context ${w[1]} is given to run, and isn't on`);
        c.runs++;
        return;
      case 0x1001: {
        if (c === undefined) return no(0x100);
        if (c.busy)
          this.m.fail(
            `context ${w[1]} is turned on or off while that's going on`,
          );
        if (c.on === (w[2] === 1))
          this.m.fail(`context ${w[1]} is that already: ${w[2]}`);
        c.on = w[2] === 1;
        c.busy = true;
        if (c.on) c.runs++;
        const hangs = c.hangs && !c.on;
        const ms = hangs ? c.policies.get(0x2002) / 1000 : 0.1;
        return this.later(ms, () => {
          c.busy = false;
          if (hangs) this.news(0x1008, w[1]);
          this.news(0x1002, w[1], w[2]);
        });
      }
      case 0x4503:
        if (c === undefined) return no(0x100);
        if (c.on || c.busy)
          this.m.fail(`context ${w[1]} is forgotten while it's on`);
        return this.later(0.1, () => {
          this.contexts.delete(w[1]);
          this.news(0x4600, w[1]);
        });
      case 0x3003:
        return this.clocks(w, ok, no);
      default:
        this.m.fail(`GuC is told ${w.map((v) => hex(v)).join(" ")}`);
        return no(0x30);
    }
  }
  // xe_guc_pc.c, abi/guc_actions_slpc_abi.h.
  clocks(w, ok, no) {
    const s = this.slpc;
    const { mem } = this;
    if (!(this.features & 4)) return no(0x0a);
    switch (w[1]) {
      case 0x0002:
        same("SLPC's page", mem.ggttWords(w[2], 2, WHO)[0], 8192);
        s.page = w[2];
        s.state = 1;
        mem.ggttWriteWords(s.page + 4, [1], WHO);
        if (!this.o.slpcSticks)
          this.later(3, () => {
            s.state = 3;
            mem.ggttWriteWords(s.page + 4, [3], WHO);
          });
        return ok();
      case 0x0502:
        if (s.state !== 3) return no(0x0a);
        mem.ggttWriteWords(
          s.page + 132,
          [s.clocks[1] + s.clocks[0] * 256],
          WHO,
        );
        return ok();
      case 0x0602: {
        if (s.state !== 3) return no(0x0a);
        if (![6, 7, 28].includes(w[2]))
          this.m.fail(`SLPC's parameter ${w[2]} is set`);
        const raw = Math.round((w[3] * 3) / 50);
        if (w[2] !== 28 && (raw > RP0 || raw < RPN))
          this.m.fail(`SLPC is asked for ${w[3]} MHz`);
        s.set.push([w[2], w[3]]);
        if (this.o.slpcCrashes) return this.news(0x8004);
        if (w[2] === 7 && !this.o.slpcIgnores) s.clocks[1] = raw;
        if (w[2] === 6) s.clocks[0] = raw;
        return ok();
      }
      default:
        return no(0x60);
    }
  }
}

// ----------------------------------------------------------------- a boot

function boot(o = {}) {
  const m = new Machine({ verbose: VERBOSE });
  T.m = m;
  o.file ??= makeFile();
  const hw = new Card(m, o);
  m.mapPhys(BAR0, 16 * MIB, true);
  const log = {
    lines: [],
    async step() {},
    say(s) {
      this.lines.push(s);
      if (VERBOSE) console.log(`${m.now.toFixed(2).padStart(9)}  ${s}`);
    },
    ok() {},
    stop() {},
  };
  const facts = {
    revision: 0,
    bar0: BAR0,
    bar2: { address: BAR2, size: 16 * GIB },
    vram: 12 * GIB,
    gsm: GSM,
    dsm: GSM + 8 * MIB,
    wopcm: 8 * MIB,
    boot: BOOT,
  };
  const regs = D.openRegisters(BAR0, "gpu", log);
  const vram = D.makeVram(facts, regs);
  vram.reserve(BOOT.vram, BOOT.size, "the picture");
  const ggtt = D.makeGgtt(facts, regs, vram, log);
  const card = { dev: null, log, regs, facts, vram, ggtt, topology: null };
  regs.held.add("gt");
  regs.held.add("render");
  ggtt.patReady = true;
  ggtt.invalidate = () => D.invalidateDirectly(card);
  ggtt.fillScratch();
  const b = { m, hw, guc: hw.guc, log, card, o, lost: [], resets: [] };
  b.file = () => D.parseGuc(o.file);
  b.first = async () => (b.table = await m.run(D.firstLoad(card, b.file())));
  b.engines = D.enginesOf(o.ccs ?? 3);
  b.full = async (slpc = false) => {
    const table = b.table ?? (await b.first());
    const g = await m.run(
      D.fullLoad(
        card,
        b.file(),
        b.engines,
        o.saved?.(b.engines) ?? new Map(),
        table,
        slpc,
      ),
    );
    g.onLost = (why) => b.lost.push(why);
    g.onReset = (id, why) => b.resets.push([id, why]);
    b.g = g;
    return g;
  };
  b.said = (what) => log.lines.some((l) => what.test(l));
  return b;
}
/** What it's rejected with, or null; in `ms`. */
async function fails(b, p, ms = 60000) {
  try {
    await b.m.run(p, ms);
    return null;
  } catch (e) {
    return e;
  }
}
async function rejects(b, what, p, why, ms) {
  const e = await fails(b, p, ms);
  check(what, e instanceof D.ArcError && why.test(e.message), `${e}`);
}
const cases = [];
const test = (name, f) => cases.push([name, f]);
/** What everybody has in the end: nothing the double found wrong. */
function clean(b) {
  same("nothing wrong", b.m.wrong, []);
  same("what was expected came", b.m.missing(), []);
}
const context = (id, more = {}) => ({
  id,
  gucClass: 3,
  mask: 2,
  descriptor: 0x01234000 + 0x19,
  priority: 2,
  ...more,
});

// ------------------------------------------------------------------ the file

test("the file", async () => {
  const wrong = (what, file, why) => {
    let e = null;
    try {
      D.parseGuc(file);
    } catch (x) {
      e = x;
    }
    check(what, e instanceof D.ArcError && why.test(e.message), `${e}`);
  };
  const f = D.parseGuc(makeFile());
  same(
    "versions",
    [f.version, f.submission],
    [
      [70, 72, 1],
      [1, 38, 1],
    ],
  );
  same("sizes", [f.ucode, f.key, f.privateData], [0x10000, 384, 0x20000]);
  wrong("nothing", new Uint8Array(0), /only 0 bytes/);
  wrong(
    "zstd",
    Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, ...new Array(200).fill(0)]),
    /compressed/,
  );
  wrong("noise", new Uint8Array(4096).fill(0x5a), /add up/);
  wrong("cut short", makeFile().subarray(0, 60000), /cut short/);
  wrong(
    "one byte short",
    makeFile().subarray(0, 128 + 0x10000 + 383),
    /cut short/,
  );
  wrong("an old one", makeFile({ version: 0x463501 }), /70\.53\.1/);
  wrong("another major", makeFile({ version: 0x474801 }), /71\.72\.1/);
  wrong("a small key", makeFile({ key: 64 }), /key of 256/);
  wrong("no private data", makeFile({ privateData: 0 }), /for itself/);
  wrong("too much of it", makeFile({ privateData: 0xffffffff }), /for itself/);
  if (process.env.GUC) {
    const real = D.parseGuc(new Uint8Array(fs.readFileSync(process.env.GUC)));
    console.log(
      `${process.env.GUC}: ${real.version.join(".")}, ${real.ucode} + ${real.key}, ${real.privateData}`,
    );
  }
  const b = boot();
  T.file = null;
  await rejects(b, "there's none", D.findGuc(b.card), /make firmware/);
  T.file = makeFile();
  same("it's found", (await b.m.run(D.findGuc(b.card))).ucode, 0x10000);
});

test("offsets are C's", async () => {
  const A = D.ADS;
  same(
    "guc_ads",
    [
      A.registers,
      A.policies,
      A.systemInfo,
      A.goldenContexts,
      A.goldenSizes,
      A.privateData,
      A.faultQueues,
    ],
    [
      C.regStateList,
      C.schedulerPolicies,
      C.gtSystemInfo,
      C.goldenContext,
      C.engStateSize,
      C.privateData,
      C.umInitData,
    ],
  );
  same(
    "its lists",
    [
      A.captureInstance,
      A.captureClass,
      A.captureGlobal,
      A.keysLow,
      A.keysHigh,
      A.keysSize,
      A.size,
    ],
    [
      C.captureInstance,
      C.captureClass,
      C.captureGlobal,
      C.waKlvLow,
      C.waKlvHigh,
      C.waKlvSize,
      C.ads,
    ],
  );
  const F = D.AFTER;
  same(
    "what follows",
    [
      F.policies,
      F.systemInfo,
      F.engineUsage,
      F.faultParameters,
      F.registerLists,
    ],
    [C.policies, C.systemInfo, C.engineUsage, C.umParams, C.regset],
  );
});

// ------------------------------------------------------------------- loading

test("both loads", async () => {
  const at = (e, off) => e.regs.base + off;
  const saved = (engines) =>
    new Map(
      engines.map((e) => [
        e,
        [
          { at: at(e, 0x80), masked: false, group: null, instance: 0 },
          { at: at(e, 0xd4), masked: true, group: null, instance: 0 },
          ...(e.name === "rcs0"
            ? [{ at: 0xe48c, masked: true, group: 3, instance: 2 }]
            : []),
        ],
      ]),
    );
  const b = boot({ saved });
  const table = await b.first();
  same("the table", Array.from(new Uint32Array(table.buffer)), TABLE);
  same(
    "its entries",
    [...D.tableEntries(table)],
    [
      [1, [8]],
      [2, [4]],
      [70, [32]],
      [75, [0xabc, 0xdef]],
    ],
  );
  same("the first load's features", [b.guc.features, b.guc.wa], [0, 0]);
  same(
    "WOPCM",
    [b.hw.regs.get(0xc340), b.hw.regs.get(0xc050)],
    [0x4001, 0x7f3001],
  );
  const g = await b.full();
  const { ads } = b.guc;
  same("loads", b.guc.loads, 2);
  same("features", [b.guc.features, b.guc.wa], [0x10, 0x800]);
  same("engines", ads.engines, [
    [0, 0, 0],
    [3, 0, 0],
    [3, 1, 8],
    [4, 0, 0],
    [4, 1, 1],
  ]);
  same("masks", ads.enabled.slice(0, 7), [1, 0, 0, 0x101, 3, 0, 0]);
  same("rcs0's registers", ads.lists.get("0:0"), [
    [0x2080, 0, 0, 0],
    [0x20d4, 0, 1, 0],
    [0xe48c, 0, 3 | (3 << 12) | (2 << 20), 0],
    [0x20a8, 0, 0, 0],
    [0x223c, 0, 0, 0],
    [0x14804, 0, 1, 0],
  ]);
  same(
    "bcs8's registers",
    ads.lists.get("3:8").map((r) => r[0]),
    [0x3ee080, 0x3ee0d4, 0x3ee0a8, 0x3ee23c],
  );
  same(
    "ccs0 has no CCS_MODE",
    ads.lists.get("4:0").some((r) => r[0] === 0x14804),
    false,
  );
  same(
    "golden contexts' sizes",
    [...ads.goldens].map(([c, v]) => [c, v.size]),
    [
      [0, 11904],
      [3, 3712],
      [4, 7808],
    ],
  );
  same(
    "workarounds",
    ads.klvs,
    [0x90050000, 0x90070000, 0x90090000, 0x900b0000],
  );
  same("opt-ins", b.guc.optIns, [0x40010000, 0x40030000]);
  same("how render and compute share", b.guc.policy, [0x10010002, 80, 20]);
  check(
    "the TLB is GuC's to tell",
    b.guc.heard.some((w) => w[0] === 0x7000),
  );

  // Golden contexts, once they're recorded.
  const images = new Map(
    [
      [0, 16384],
      [3, 8192],
      [4, 12288],
    ].map(([c, n]) => [c, new Uint8Array(n).fill(c + 1)]),
  );
  D.giveGoldens(g, images);
  for (const [c, image] of images)
    same(
      `class ${c}'s`,
      Buffer.compare(
        b.guc.mem.ggttRead(ads.goldens.get(c).at, image.length, WHO),
        image,
      ),
      0,
    );
  let e = null;
  try {
    D.giveGoldens(g, new Map([...images, [3, new Uint8Array(4096)]]));
  } catch (x) {
    e = x;
  }
  check("one of another size is refused", e instanceof D.ArcError, `${e}`);
  await b.m.pass(500);
  same("lost", b.lost, []);
  clean(b);
});

test("without compute", async () => {
  const b = boot({ ccs: 0 });
  await b.full();
  same("engines", b.guc.ads.engines, [
    [0, 0, 0],
    [3, 0, 0],
    [3, 1, 8],
  ]);
  same(
    "features",
    [b.guc.features, b.guc.wa, b.guc.policy],
    [0x10, 0, undefined],
  );
  same(
    "no CCS_MODE",
    b.guc.ads.lists.get("0:0").some((r) => r[0] === 0x14804),
    false,
  );
  clean(b);
});

test("one compute engine", async () => {
  const b = boot({ ccs: 1 });
  await b.full();
  same(
    "no CCS_MODE",
    b.guc.ads.lists.get("0:0").some((r) => r[0] === 0x14804),
    false,
  );
  clean(b);
});

test("WOPCM that's locked", async () => {
  const will = [
    [0x4001, 0x7f3001],
    [0x100001, 0x600001],
    [0, 0x7f3001],
    [0x4001, 0],
  ];
  for (const [base, size] of will) {
    const b = boot({
      regs: [
        [0xc340, base],
        [0xc050, size],
      ],
    });
    await b.first();
    check("it's kept", (base & 1) === 0 || b.hw.regs.get(0xc340) === base);
    clean(b);
  }
  const wont = [
    [0x1, 0x7f3001, /can't be/],
    [0x4001, 0x7f4001, /can't be/],
    [0x4001, 0x10001, /GuC needs/],
    [0, 0x600001, /locked at 00600000/],
    [0x8001, 0, /locked at 00008000/],
  ];
  for (const [base, size, why] of wont) {
    const b = boot({
      regs: [
        [0xc340, base],
        [0xc050, size],
      ],
    });
    await rejects(
      b,
      `${hex(base)}+${hex(size)}`,
      D.firstLoad(b.card, b.file()),
      why,
    );
    same("nothing was loaded", b.guc.loads, 0);
    same(
      "nor written",
      [b.hw.regs.get(0xc340), b.hw.regs.get(0xc050)],
      [base, size],
    );
    clean(b);
  }
  const b = boot({ wopcmSticks: false });
  await rejects(
    b,
    "it isn't taken",
    D.firstLoad(b.card, b.file()),
    /after 007f3000 was written/,
  );
  same("and the other isn't written then", b.hw.regs.get(0xc340) ?? 0, 0);
});

test("a GuC that runs already is reset first", async () => {
  const b = boot({ regs: [[0xc000, 0x8001f0ec]] });
  await b.first();
  check("it says so", b.said(/GuC was running: reset/));
  clean(b);
  const c = boot({ regs: [[0xc000, 0x8001f0ec]], resetSticks: true });
  await rejects(
    c,
    "a reset that doesn't end",
    D.firstLoad(c.card, c.file()),
    /GDRST/,
  );
});

test("loads that fail", async () => {
  const all = [
    [[0x50, 0], /signature's wrong \(0x50\)/],
    [[0x13, 0], /no key/],
    [[0x2b, 0], /aren't|not for cards that are sold/],
    [[0x74, 0], /WOPCM is wrong/],
    [[0, 0x71], /parameters or its ADS/],
    [[0, 0x74], /register it's to keep/],
    [[0, 0x75], /workaround's key/],
    [[0, 0x70], /exception/],
    [[0, 0], /doesn't start in 3000 ms/],
  ];
  for (const [status, why] of all) {
    const b = boot({ status: [status] });
    await rejects(b, String(status), D.firstLoad(b.card, b.file()), why);
    check(
      "it's dumped",
      b.said(/GuC, as it is/) && b.said(/GUC_STATUS [0-9a-f]{8} .*BOOT_HASH/),
    );
    clean(b);
  }
  const b = boot({ dmaSticks: true });
  await rejects(
    b,
    "a DMA that doesn't end",
    D.firstLoad(b.card, b.file()),
    /DMA_CTRL/,
  );
  check("it's dumped", b.said(/GuC, as it is/));
  const c = boot({ status: [undefined, [0, 0x71]] });
  const e = await c.full().then(
    () => null,
    (x) => x,
  );
  check(
    "the second load",
    e instanceof D.ArcError && /ADS are wrong/.test(e.message),
    `${e}`,
  );
  same("two loads", c.guc.loads, 2);
});

test("status for people", async () => {
  const s = D.describeStatus;
  same("all ones", s(0xffffffff), "all ones: the card is gone");
  same("running", s(0x8001f0ec), "running");
  same("in reset", s(1), "in reset");
  same("signature", s(0x400000a0), "the signature's wrong (0x50)");
  check("unknown", /unknown \(0x99\)/.test(s(0x99ec)), s(0x99ec));
});

test("a table that makes no sense", async () => {
  for (const [table, why] of [
    [[], /0 bytes/],
    [[1, 1, 8, 2, 99, 4], /entry 2/],
    [[1, 1, 8, 2], /entry 2/],
  ]) {
    const b = boot({ table });
    await rejects(b, `${table}`, D.firstLoad(b.card, b.file()), why);
  }
});

// ------------------------------------------------------------------ messages

test("by registers: busy, later, refused, silent", async () => {
  const b = boot();
  b.guc.odd = [
    [0x4100, 3, 1],
    [0x4100, 5, 3],
  ];
  same("it's asked again", (await b.first()).length, TABLE.length * 4);
  same(
    "both came",
    b.guc.odd.map((o) => o[2]),
    [0, 0],
  );
  clean(b);
  const r = boot();
  r.guc.refuse.set(0x4100, 0x201);
  await rejects(
    r,
    "refused",
    D.firstLoad(r.card, r.file()),
    /no such table \(0x201\)/,
  );
  const s = boot();
  s.guc.silent.add(0x4100);
  await rejects(s, "silent", D.firstLoad(s.card, s.file()), /VF_SW_FLAG_0/);
  const e = boot();
  e.guc.odd = [[0x4100, 5, 1e9]];
  await rejects(
    e,
    "later for ever",
    D.firstLoad(e.card, e.file()),
    /"later" for 10 s/,
  );
});

test("rings that go round", async () => {
  const b = boot();
  const g = await b.full();
  await b.m.run(g.register(context(7)));
  await b.m.run(g.submit(7));
  await b.m.pass(5);
  // To GuC: 3 words each, more than ten times round. From it: 3 each, twice.
  const from = b.guc.heard.length;
  const all = [];
  for (let i = 0; i < 4000; i++) all.push(g.submit(7));
  await b.m.run(Promise.all(all), 1e6);
  await b.m.pass(20);
  same("all of them came", b.guc.contexts.get(7).runs, 4001);
  same("and nothing else", b.guc.heard.length - from, 4000);
  for (let i = 0; i < 11500; i += 500)
    await b.m.run(
      Promise.all(Array.from({ length: 500 }, () => g.invalidate(5))),
      1e6,
    );
  const n = b.guc.heard
    .filter((w) => w[0] === 0x7000 && w[2] === 0x80000001)
    .map((w) => w[1]);
  same(
    "the TLB's numbers",
    [n.length, n.every((v, i) => i === 0 || v === n[i - 1] + 1)],
    [11500, true],
  );
  same("lost", b.lost, []);
  clean(b);
});

test("the order is kept while there's no room", async () => {
  const b = boot();
  const g = await b.full();
  b.guc.deaf = true;
  const from = b.guc.heard.length;
  const all = [];
  for (let id = 0; id < 100; id++) {
    all.push(g.register(context(id)));
    all.push(g.submit(id));
    all.push(g.submit(id));
  }
  b.m.later(300, () => {
    b.guc.deaf = false;
    b.guc.readRing();
  });
  await b.m.run(Promise.all(all));
  await b.m.pass(20);
  const heard = b.guc.heard
    .slice(from)
    .map((w) => [w[0], w[0] === 0x4502 ? w[2] : w[1]]);
  same(
    "each context's messages",
    heard,
    Array.from({ length: 100 }, (_, id) => [
      [0x4502, id],
      [0x100b, id],
      [0x1001, id],
      [0x1000, id],
    ]).flat(),
  );
  clean(b);
});

test("a GuC that doesn't read", async () => {
  const b = boot();
  const g = await b.full();
  b.guc.deaf = true;
  const all = Array.from({ length: 200 }, (_, id) => g.register(context(id)));
  const e = await Promise.all(
    all
      .map((p) =>
        p.then(
          () => null,
          (x) => x,
        ),
      )
      .concat(b.m.pass(3000)),
  );
  check(
    "those with no room hear of it",
    e.some((x) => x instanceof D.ArcError && /doesn't read/.test(x.message)),
  );
  same("it's lost once", b.lost.length, 1);
  await rejects(b, "nothing goes after that", g.submit(0), /doesn't read/);
  clean(b);
});

test("asked: busy, later, refused, silent, late", async () => {
  const b = boot();
  const g = await b.full();
  const ask = [0x509, 0x10010002, 80, 20];
  b.guc.odd = [[0x509, 3, 1]];
  same("busy", await b.m.run(g.ask(ask)), [0]);
  b.guc.odd = [[0x509, 5, 4]];
  same("later", await b.m.run(g.ask(ask)), [0]);
  b.guc.refuse.set(0x509, 0x60);
  await rejects(
    b,
    "refused",
    g.ask(ask),
    /GuC refuses 509 .*a parameter \(0x60\)/,
  );
  b.guc.refuse.clear();
  b.guc.odd = [[0x509, 3, 1]];
  b.o.busyMs = 3000;
  await rejects(
    b,
    "no answer in time",
    g.ask(ask),
    /doesn't answer 509 .* 1000 ms/,
  );
  await b.m.pass(4000);
  check("it comes late", b.said(/answers \d+ late/));
  same("that isn't the end", await b.m.run(g.ask(ask)), [0]);
  same("lost", b.lost, []);
  clean(b);
});

test("a message that isn't answered but refused", async () => {
  const b = boot();
  const g = await b.full();
  await b.m.run(g.tell([0x1000, 99]));
  await b.m.pass(200);
  same("GuC is lost", b.lost, [
    "GuC refuses 1000: the context isn't registered (0x100)",
  ]);
});

test("what GuC says makes no sense", async () => {
  const each = [
    [
      "a status",
      /status 00000002/,
      (g) => g.mem.ggttWriteWords(g.from.state + 8, [2], WHO),
    ],
    [
      "a tail",
      /tail of the ring from GuC is 00008000/,
      (g) => g.mem.ggttWriteWords(g.from.state + 4, [32768], WHO),
    ],
    [
      "a length",
      /GuC says 200 words/,
      (g) => {
        g.mem.ggttWriteWords(
          g.from.ring + g.from.tail * 4,
          [200, 0x90007001],
          WHO,
        );
        g.mem.ggttWriteWords(
          g.from.state + 4,
          [(g.from.tail + 2) % 32768],
          WHO,
        );
      },
    ],
    ["a kind", /no kind/, (g) => g.say(0, [0xc0000000])],
    ["whose", /isn't its/, (g) => g.say(0, [0x10000000])],
    ["a crash", /GuC crashed/, (g) => g.news(0x8004)],
    ["an exception", /exception/, (g) => g.news(0x8005)],
    [
      "an engine",
      /can't reset engine 3:8 \(1f\)/,
      (g) => g.news(0x1009, 3, 8, 0x1f),
    ],
  ];
  for (const [what, why, f] of each) {
    const b = boot();
    const g = await b.full();
    f(b.guc);
    g.poll();
    const waits = g.invalidate(5).then(
      () => null,
      (e) => e,
    );
    await b.m.pass(300);
    check(what, b.lost.length === 1 && why.test(b.lost[0]), String(b.lost));
    check(
      `${what}: whoever waited hears of it, or was done`,
      ["object"].includes(typeof (await b.m.run(waits))),
    );
    check(`${what}: it's dumped`, b.said(/GuC, as it is/));
    clean(b);
  }
  const b = boot();
  const g = await b.full();
  b.guc.news(0x8002, 0);
  b.guc.news(0x8003);
  b.guc.news(0x7777, 1, 2);
  b.guc.news(0x6002, 0, 0, 0, 0);
  b.guc.news(0x7001, 12345);
  b.guc.news(0x4600, 3);
  b.guc.news(0x1002, 3, 1);
  b.guc.news(0x6000, 0xffffffff, 0xdeadbeef);
  await b.m.pass(300);
  same("what's only odd isn't the end", b.lost, []);
  check(
    "but it's logged",
    b.said(/7777/) && b.said(/a page fault/) && b.said(/doesn't know whose/),
  );
  same(
    "and it goes on",
    await b.m.run(g.ask([0x509, 0x10010002, 80, 20])),
    [0],
  );
});

test("the TLB isn't forgotten", async () => {
  const b = boot();
  const g = await b.full();
  b.guc.silent.add(0x7000);
  const t = b.m.now;
  await rejects(b, "it says so", g.invalidate(5), /doesn't forget in 2250 ms/);
  check("in time", b.m.now - t > 2200 && b.m.now - t < 2400, `${b.m.now - t}`);
  same("lost once", b.lost.length, 1);
  await rejects(b, "for good", g.invalidate("ggtt"), /doesn't forget/);
  clean(b);
});

test("the card goes", async () => {
  const b = boot();
  const g = await b.full();
  await b.m.run(g.register(context(1)));
  b.hw.gone = true;
  const { block } = D.memoryOf(b.card).rings;
  b.card.vram.bytes(block).fill(0xff);
  b.m.expect(/didn't post/, true);
  const e = await fails(b, g.submit(1));
  await b.m.pass(500);
  check(
    "it's lost",
    b.lost.length === 1 && /gone/.test(b.lost[0]),
    `${b.lost} ${e}`,
  );
});

test("closed", async () => {
  const b = boot();
  const g = await b.full();
  await b.m.run(g.register(context(1)));
  await b.m.run(g.submit(1));
  b.guc.silent.add(0x1001);
  const waits = [
    g.stop(1, true),
    g.invalidate("ggtt"),
    g.ask([0x509, 0x10010002, 80, 20]),
  ];
  const heard = waits.map((p) =>
    p.then(
      () => "done",
      (e) => e.message,
    ),
  );
  b.m.atOnce(() => g.close("the driver goes"));
  same(
    "all hear why",
    await b.m.run(Promise.all(heard)),
    new Array(3).fill("the driver goes"),
  );
  await b.m.pass(5);
  const n = b.guc.heard.length;
  await b.m.pass(6000);
  same("onLost isn't called", b.lost, []);
  check("nothing's told after", b.guc.heard.length === n);
  same("and nobody's left to look", b.m.sleepers.length, 0);
  clean(b);
});

// ------------------------------------------------------------------ contexts

test("a context's life", async () => {
  const b = boot();
  const g = await b.full();
  const from = b.guc.heard.length;
  await b.m.run(g.register(context(65534)));
  await b.m.run(g.submit(65534));
  await b.m.run(g.submit(65534));
  await b.m.pass(5);
  const c = b.guc.contexts.get(65534);
  same(
    "as it was said",
    [c.kind, c.mask, c.desc, c.runs, c.on],
    [3, 2, 0x1234019, 2, true],
  );
  same(
    "its policies",
    [...c.policies],
    [
      [0x2003, 2],
      [0x2001, 1000],
      [0x2002, 640000],
      [0x2005, 0],
    ],
  );
  const one = g.stop(65534, false);
  const two = g.stop(65534, true);
  await rejects(
    b,
    "nothing goes to one that's being stopped",
    g.submit(65534),
    /being stopped/,
  );
  await b.m.run(Promise.all([one, two]));
  same("it's forgotten", b.guc.contexts.size, 0);
  same(
    "in that order",
    b.guc.heard.slice(from).map((w) => w[0]),
    [0x4502, 0x100b, 0x1001, 0x1000, 0x1001, 0x4503],
  );
  await rejects(b, "it isn't there", g.submit(65534), /doesn't have context/);
  // Its number is free, and one that never ran is only forgotten.
  await b.m.run(g.register(context(65534)));
  await rejects(b, "twice", g.register(context(65534)), /can't be registered/);
  await rejects(b, "65535", g.register(context(65535)), /can't be registered/);
  await rejects(
    b,
    "no engine",
    g.register(context(5, { mask: 0 })),
    /no engine/,
  );
  await b.m.run(g.stop(65534, true));
  same(
    "forgotten",
    [b.guc.contexts.size, b.guc.heard.at(-1)],
    [0, [0x4503, 65534]],
  );
  // Stopped before GuC has said that it runs.
  await b.m.run(g.register(context(1)));
  const s = g.submit(1);
  await b.m.run(Promise.all([s, g.stop(1, true)]));
  same("forgotten, too", b.guc.contexts.size, 0);
  same("lost", b.lost, []);
  clean(b);
});

test("a context that hangs", async () => {
  const b = boot();
  const g = await b.full();
  await b.m.run(g.register(context(2)));
  await b.m.run(g.submit(2));
  await b.m.pass(5);
  b.guc.contexts.get(2).hangs = true;
  const t = b.m.now;
  await b.m.run(g.stop(2, true));
  check("it's stopped at once", b.m.now - t < 20, `${b.m.now - t}`);
  same("nobody's told of one that's being stopped", b.resets, []);
  await b.m.run(g.register(context(3)));
  await b.m.run(g.submit(3));
  await b.m.pass(5);
  b.guc.news(0x1008, 3);
  b.guc.news(0x6000, 3, 5);
  await b.m.pass(300);
  same("who's told", b.resets, [
    [3, "GuC reset the engine under it"],
    [3, "an address of its led nowhere (type 5)"],
  ]);
  await b.m.run(g.stop(3, true));
  same("lost", b.lost, []);
  clean(b);
});

test("a context that isn't stopped", async () => {
  for (const [silent, why] of [
    [0x1001, /start context 4|forget context 4/],
    [0x4503, /forget context 4/],
  ]) {
    const b = boot();
    const g = await b.full();
    await b.m.run(g.register(context(4)));
    await b.m.run(g.submit(4));
    await b.m.pass(5);
    b.guc.silent.add(silent);
    const t = b.m.now;
    await rejects(b, "it rejects", g.stop(4, true), why);
    check(
      "after 5 s",
      b.m.now - t > 4900 && b.m.now - t < 5500,
      `${b.m.now - t}`,
    );
    same("lost once", b.lost.length, 1);
    clean(b);
  }
});

test("many contexts at once", async () => {
  const b = boot();
  const g = await b.full();
  const life = async (id) => {
    await g.register(context(id));
    for (let i = 0; i < 5; i++) await g.submit(id);
    await g.stop(id, (id & 1) === 0);
  };
  for (let round = 0; round < 3; round++)
    await b.m.run(
      Promise.all(Array.from({ length: 300 }, (_, id) => life(id))),
      1e6,
    );
  same("none is left", b.guc.contexts.size, 0);
  same("lost", b.lost, []);
  clean(b);
});

// -------------------------------------------------------------------- clocks

test("the clocks' bounds", async () => {
  same("this card's", D.clockRange(24, 171), { lowest: 1200, highest: 2600 });
  same("a slow one's", D.clockRange(24, 60), { lowest: 1000, highest: 1000 });
  same("one that's never slow", D.clockRange(90, 171), {
    lowest: 1500,
    highest: 2600,
  });
  for (const [n, p] of [
    [0, 0],
    [24, 0],
    [60, 24],
    [24, 511],
  ]) {
    let e = null;
    try {
      D.clockRange(n, p);
    } catch (x) {
      e = x;
    }
    check(`${n} to ${p}`, e instanceof D.ArcError);
  }
});

test("SLPC", async () => {
  const b = boot();
  const g = await b.full(true);
  same("GuC is started with it", b.guc.features, 0x14);
  await b.m.run(D.startSlpc(b.card, g));
  same("the highest first", b.guc.slpc.set, [
    [7, 2600],
    [28, 1],
    [6, 1200],
  ]);
  same("clocks", b.guc.slpc.clocks, [72, 156]);
  same("one load", b.guc.loads, 2);
  await b.m.run(g.register(context(1)));
  await b.m.run(g.submit(1));
  await b.m.run(g.stop(1, true));
  clean(b);
});

test("SLPC that fails", async () => {
  const each = [
    [{ slpcSticks: true }, /doesn't start/],
    [{ slpcIgnores: true }, /keeps 3333 MHz/],
    [{ slpcCrashes: true }, /crashed/],
    [{ regs: [[0x138000, 0]] }, /make no sense/],
  ];
  for (const [o, why] of each) {
    const b = boot(o);
    const g = await b.full(true);
    await rejects(b, String(why), D.startSlpc(b.card, g), why);
    same(
      `${why}: loaded again without it`,
      [b.guc.loads, b.guc.features, b.guc.running],
      [3, 0x10, true],
    );
    same(`${why}: not lost`, b.lost, []);
    await b.m.run(g.register(context(1)));
    await b.m.run(g.submit(1));
    await b.m.run(g.invalidate("ggtt"));
    await b.m.run(g.stop(1, true));
    clean(b);
  }
  const b = boot({
    slpcCrashes: true,
    status: [undefined, undefined, [0, 0x70]],
  });
  const g = await b.full(true);
  await rejects(b, "nor does it load", D.startSlpc(b.card, g), /exception/);
  await rejects(b, "then it's lost", g.submit(1), /isn't loaded/);
});

test("not loaded again with contexts", async () => {
  const b = boot();
  const g = await b.full();
  await b.m.run(g.register(context(1)));
  await rejects(b, "refused", g.reload(false), /has contexts/);
  same(
    "and nothing's lost by it",
    await b.m.run(g.ask([0x509, 0x10010002, 80, 20])),
    [0],
  );
});

for (const [name, f] of cases) {
  label = name;
  const t = performance.now();
  try {
    await f();
  } catch (e) {
    check("it ends", false, e?.stack ?? String(e));
  }
  if (VERBOSE)
    console.log(`-- ${name}: ${(performance.now() - t).toFixed(0)} ms`);
}
console.log(`guctest: ${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
