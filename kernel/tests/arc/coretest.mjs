// The arc driver's core (drivers/arc: registers.ts, log.ts, look.ts,
// pcode.ts, gt.ts, irq.ts and arc.ts's options and steps) by itself, against
// as little of a card as that takes: what the rules of registers let through
// and what they refuse, waking, steering, fuses, workarounds, the mailbox,
// interrupts, and `arc=look` from its probe to its last line, right and with
// each thing wrong that it's there to find. (The whole driver against the
// whole card is arctest.mjs's.)
//
//   node tests/arc/coretest.mjs [-v]     (from kernel/; -v prints the log of the first `look`)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { Machine, hex } from "./machine.mjs";

const VERBOSE = process.argv.includes("-v");
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const ALL = 0xffffffff;

let failures = 0;
let checks = 0;
let label = "";
function check(what, ok, detail = "") {
  checks++;
  if (ok || ++failures > 40) return;
  console.log(`FAIL: ${label}: ${what}${detail === "" ? "" : ` (${detail})`}`);
}
const same = (what, a, b) => check(what, a === b, `${a}, not ${b}`);
/** `f`, which has to throw something that `like` matches. */
async function refuses(what, like, f) {
  let e = null;
  try {
    await f();
  } catch (x) {
    e = x;
  }
  check(
    what,
    e !== null && like.test(e.message),
    e === null ? "it didn't throw" : e.message,
  );
  return e;
}

// ---------------------------------------------------------------- the driver

const kernel = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const T = (globalThis.__arccore = { m: null, edid: undefined, bridges: null });
const shims = {
  "jsos:intrinsics": `
    export const physRead = (...a) => T.m.physRead(...a);
    export const physWrite = (...a) => T.m.physWrite(...a);
    export const physWrite64 = (...a) => T.m.physWrite64(...a);
    export const mapPhys = (...a) => T.m.mapPhys(...a);
    export const deviceMemory = (...a) => T.m.deviceMemory(...a);
    export const irqEnable = (on) => T.m.irqEnable(on);
    export const timeNow = () => T.m.timeNow();
    export const bootOption = (name) => T.m.options[name];
    export const fbEdid = () => T.edid;
    export const fbPanicScreen = (w) => T.m.fbPanicScreen(w);
    export const asm = null;
    export const print = (s) => T.m.print(s);`,
  "@/hw/dma": `
    export const dmaBarrier = () => T.m.fence();
    export const dmaPages = null, dmaChunk = null;`,
  "@/hw/driverlog": `
    export const driverLog = () => ({
      line: (s) => T.m.line(s),
      kept: async (ms = 5000) => {
        if (T.m.keeps) return true;
        await T.m.sleep(ms);
        return false;
      },
      lost: "it takes too long",
      over: (s) => { T.m.over = s; T.m.line("arc: " + s); },
    });`,
  "@/hw/firmware": `export const firmware = async (name) => T.m.files[name] ?? null;`,
  "@/hw/wait": `
    export const sleep = (ms) => T.m.sleep(ms);
    export const timer = null;`,
  "@/hw/io": `
    export const hex = (v, n = 0) => "0x" + v.toString(16).padStart(n, "0");
    export const mapPhysRegister = (at, n) => T.m.mapPhys(at, n, true);`,
  "@/hw/device": `export class Device {} export const addDevice = null, removeDevice = null;`,
  "@/hw/pci/bridges": `
    export const bridgesAbove = async () => {
      if (T.bridges === null) throw new Error("agent 0 doesn't say");
      return T.bridges;
    };
    export const busMasterAbove = async () => [];`,
  "@/hw/pci/pci": `
    export const COMMAND_MEMORY = 2, COMMAND_BUS_MASTER = 4, CAP_MSI = 5;
    export const pciBar = (f, i) => f.bars.find((b) => b.index === i) ?? null;
    export const findCapability = (f, id) => f.capabilities.find((c) => c.id === id) ?? null;
    export const pciCommand = (f, set, clear = 0) => {
      const old = f.config.u16(4);
      f.config.w16(4, (old | set) & ~clear & 0xffff);
      return old;
    };`,
  "@/hw/pci/msi": `
    export const pciVectors = (dev, name, handler, o) => {
      T.vectors = { name, o };
      T.m.handler = handler;
      return { kind: "msi", lines: [] };
    };`,
  "@/display-adapter": `
    export const bootFramebuffer = () => T.screen;
    export const registerDisplayAdapter = () => {};
    export const displayModesChanged = () => {};`,
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arccore-"));
const out = path.join(dir, "driver.mjs");
const options = {
  stdin: {
    contents: [
      "registers",
      "gt",
      "irq",
      "log",
      "look",
      "pcode",
      "arc",
      "types",
      "regs/index",
    ]
      .map((f) => `export * from "../drivers/arc/${f}";`)
      .join("\n"),
    resolveDir: kernel,
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  outfile: out,
  logLevel: "silent",
  plugins: [
    {
      name: "shims",
      setup(b) {
        b.onResolve({ filter: /^(jsos:|@\/)/ }, (a) => {
          if (a.path in shims) return { path: a.path, namespace: "shim" };
          if (a.path === "@/hw/display/edid")
            return { path: path.join(kernel, "src/hw/display/edid.ts") };
          return undefined;
        });
        b.onResolve({ filter: /^@\// }, (a) => ({
          path: a.path,
          namespace: "nothing",
        }));
        b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
          contents: `const T = globalThis.__arccore;${shims[a.path]}`,
        }));
        // (What only parts that aren't tested here import.)
        b.onLoad({ filter: /.*/, namespace: "nothing" }, () => ({
          contents: `module.exports = {};`,
        }));
      },
    },
  ],
};
for (;;) {
  try {
    await esbuild.build(options);
    break;
  } catch (e) {
    // What another part of the driver wants of the kernel isn't there, and isn't missed here.
    const missing = (e.errors ?? []).map((x) =>
      x.text.match(/^No matching export in "shim:(.*)" for import "(.*)"$/),
    );
    if (missing.length === 0 || missing.includes(null)) throw e;
    for (const name of new Set(missing.map(([, shim, n]) => `${shim} ${n}`))) {
      const [shim, n] = name.split(" ");
      shims[shim] += `\nexport const ${n} = null;`;
    }
  }
}
/** A module of its own for each card, as each boot has. */
let boots = 0;
const load = () => import(`${pathToFileURL(out)}?${boots++}`);

// ------------------------------------------------- as much card as this takes

const BAR0 = 0xfb000000;
const BAR2 = 0x7800000000;
/** What an idle B580 says that lights 1920x1080 at 60 Hz by HDMI on TC3, pipe A: what Linux reads on one, or what its sources say it should be. */
const VALUES = {
  0x1901f8: 0,
  0x138320: 0x20000000,
  0x101010: 0x00000080,
  0x10100c: 0x00000200,
  0xd8c: 0x05004000,
  0x380d8c: 0x03404000,
  0x510a0: 0x03804004,
  0x190010: 0,
  0x1083a0: 12 << 8,
  0x108100: 0xfd000000,
  0x108104: 2,
  0x1080c0: 0xfd800001,
  0x1080c4: 2,
  0x1082c0: 3 << 7,
  0x138434: 38,
  0x1382c0: 42,
  0x138260: 42 << 8,
  0x138264: (0x80000000 | (3 << 8)) >>> 0,
  0xc60: 3 << 9,
  0x138000: (24 << 16) | 171,
  0x138008: 144,
  0x13800c: 24,
  0x1381a8: 0,
  // The display.
  0x51000: 0,
  0x51004: 0x40000000,
  0x45400: 0x00000c0f,
  0x45404: 0x00000405,
  0x42000: 0x0c000000,
  0x46070: 0xc0000022,
  0x46000: 0x00380518,
  0x46008: 0x8f00ffff,
  0x60400: 0xb0030006,
  0x70008: 0xc0000000,
  0x46140: 0x80000000,
  0x60000: (2199 << 16) | 1919,
  0x60004: (2199 << 16) | 1919,
  0x60008: (2051 << 16) | 2007,
  0x6000c: (1124 << 16) | 1079,
  0x60010: 1124 << 16,
  0x60014: (1088 << 16) | 1083,
  0x6001c: (1919 << 16) | 1079,
  0x70180: 0x84000000,
  0x70188: 120,
  0x70190: (1079 << 16) | 1919,
  0x7019c: 0,
  0x701ac: 0,
  0x7027c: 1055 << 16,
  // The fuses.
  0x9120: 4,
  0x913c: 0xfffff,
  0x9144: 0xfffff,
  0x9134: 0xff,
  0x9118: 0x003f00f0,
  0x9114: 3 << 16,
  0xd00: (1 << 3) | (3 << 1),
};
const GT_ACK = 0xdfc;
const RENDER_ACK = 0xd84;
/** Those of the GT that are there while it sleeps. */
const AWAKE = [0xd8c, 0xc60, GT_ACK, RENDER_ACK, 0xa188, 0xa278];
/** Steered, from Linux's tables: of these copies, group * 256 + instance, only some are there. */
const STEERED = [
  0x4148, 0x8828, 0xb0c8, 0xb104, 0xb108, 0xb158, 0xe7cc, 0x8800, 0x8804,
];
/** What this part of the driver may write at `gpu`, and how, by Linux: xe_force_wake.c, xe_gt_mcr.c, xe_pcode.c, xe_gt.c, xe_wa.c, xe_tuning.c, xe_irq.c, xe_hw_error.c. */
const WRITTEN = new Set([
  0xa188, 0xa278, 0xfd0, 0xfd4, 0x138124, 0x138128, 0x13812c, 0x941c, 0x1901f8,
  0x4148, 0x8828, 0xb0c8, 0xb104, 0xb108, 0xb158, 0xe7cc, 0xd8c, 0xcf7c, 0xcf80,
  0x100174, 0x100178, 0x10017c, 0x44200, 0x444e4, 0x444e8, 0x444ec, 0x444f4,
  0x444f8, 0x444fc, 0x190008, 0x190010, 0x190018, 0x19001c, 0x190030, 0x190034,
  0x190038, 0x19003c, 0x190040, 0x190044, 0x190048, 0x190060, 0x190064,
  0x190070, 0x190074, 0x190090, 0x1900a0, 0x1900a8, 0x1900ac, 0x1900d0,
  0x1900e4, 0x1900e8, 0x1900ec, 0x1900f0, 0x1900f4, 0x190100, 0x190104,
  0x19011c,
]);

class Card {
  bar0 = BAR0;
  bar0Size = 16 * MIB;
  bar2 = BAR2;
  bar2Size = 16 * GIB;
  memory = { fence() {}, cpuRead: () => ALL, cpuWrite() {} };
  regs = new Map(Object.entries(VALUES).map(([k, v]) => [Number(k), v >>> 0]));
  /** Everything reads as all ones from now on. */
  gone = false;
  mayWrite = false;
  writes = [];
  // The GT.
  awake = { gt: false, render: false };
  wakes = true;
  semaphore = false;
  /** How often the semaphore is somebody else's before it's to be had. */
  busy = 0;
  selector = 0x80000000;
  /** The copies that are there; null: any. */
  copies = () => true;
  /** Registers that don't keep what's written. */
  deaf = new Set();
  // The mailbox: what it answers, one after another ([error, data]; null: nothing, ever).
  answers = [[0, 1]];
  // Interrupts: identities by bank and bit.
  pending = [new Map(), new Map()];
  raised = 0;
  frame0 = 0;
  constructor(m) {
    this.m = m;
    m.card = this;
  }
  get(off) {
    return (this.regs.get(off) ?? 0) >>> 0;
  }
  domain(off) {
    if (off >= 0x40000 || AWAKE.includes(off)) return null;
    return (off >= 0x2000 && off < 0x3000) || (off >= 0xe000 && off < 0xe980)
      ? "render"
      : "gt";
  }
  read(off, width) {
    if (width !== 32) this.m.fail(`${width} bits of ${hex(off)} are read`);
    if (this.gone) return ALL;
    if (off >= 8 * MIB) {
      const page = (off - 8 * MIB) >>> 3;
      const e = this.entry(page);
      return (off & 4 ? e[1] : e[0]) >>> 0;
    }
    if (off >= 4 * MIB) this.m.fail(`${hex(off)} isn't a register`);
    const domain = this.domain(off);
    if (domain !== null && !this.awake[domain])
      this.m.fail(`${hex(off)} is read while ${domain} sleeps`);
    const pipe =
      off >= 0x60000 && off < 0x64000
        ? (off - 0x60000) >> 12
        : off >= 0x70000 && off < 0x74000
          ? (off - 0x70000) >> 12
          : null;
    if (pipe !== null && !((this.get(0x45400) >>> (2 * (5 + pipe))) & 1))
      this.m.fail(`${hex(off)} is read while pipe ${pipe}'s well is off`);
    if (off === 0xfd0) {
      if (this.semaphore || this.busy-- > 0) return 0;
      this.semaphore = true;
      return 1;
    }
    if (STEERED.includes(off)) {
      if (!this.semaphore)
        this.m.fail(`${hex(off)} is read without the semaphore`);
      if (this.selector < 0x80000000)
        this.m.fail("a read with writes to one copy");
      const copy = this.selector & 0x1fff;
      if (!this.copies(off, copy >> 8, copy & 15)) return 0;
    }
    if (off === 0x70040)
      return Math.floor(this.m.now / (1000 / 60)) + this.frame0;
    if (off === 0x70000) return Math.floor(this.m.now * 67.5) % 1125;
    if (off === 0x190008) return this.raised;
    return this.get(off);
  }
  entry(page) {
    return page < 2025 && !this.noPicture
      ? [page * 4096 + 3, 0x00300000]
      : [0, 0];
  }
  write(off, width, v) {
    if (this.gone) return;
    if (width !== 32) this.m.fail(`${width} bits of ${hex(off)} are written`);
    if (!this.mayWrite)
      return this.m.fail(`${hex(off)} is written (${hex(v)})`);
    if (!WRITTEN.has(off))
      return this.m.fail(`${hex(off)} is written, which nothing here should`);
    this.writes.push([off, v]);
    const domain = this.domain(off);
    if (domain !== null && !this.awake[domain])
      this.m.fail(`${hex(off)} is written while ${domain} sleeps`);
    if (off === 0xfd0) {
      if (!this.semaphore)
        this.m.fail("the semaphore is given back by who hasn't got it");
      if (v !== 1) this.m.fail(`the semaphore is given ${hex(v)}`);
      return void (this.semaphore = false);
    }
    if (off === 0xfd4) {
      if (!this.semaphore) this.m.fail("steered without the semaphore");
      return void (this.selector = v);
    }
    if (off === 0xa188 || off === 0xa278) {
      if (v !== 0x10001 && v !== 0x10000) this.m.fail(`forcewake is ${hex(v)}`);
      const on = (v & 1) === 1;
      const [name, ack] =
        off === 0xa188 ? ["gt", GT_ACK] : ["render", RENDER_ACK];
      if (on && !this.wakes) return;
      this.m.later(0.3, () => {
        this.awake[name] = on;
        this.regs.set(ack, on ? 1 : 0);
      });
      return;
    }
    if (off === 0x138124) {
      if (v !== 0x8000007e) this.m.fail(`PCODE is told ${hex(v)}`);
      if (this.get(0x138124) & 0x80000000) this.m.fail("PCODE is busy");
      if (this.get(0x138128) !== 0 || this.get(0x13812c) !== 0)
        this.m.fail("PCODE is given something else than 0");
      this.regs.set(off, v);
      const a =
        this.answers.length > 1 ? this.answers.shift() : this.answers[0];
      if (a !== null)
        this.m.later(0.05, () => {
          this.regs.set(0x138124, a[0]);
          this.regs.set(0x138128, a[1]);
        });
      return;
    }
    if (off === 0x941c) {
      if (v !== 1 && v !== 8) this.m.fail(`GDRST is ${hex(v)}`);
      this.regs.set(off, v);
      if (!this.stuck) this.m.later(0.2, () => this.regs.set(off, 0));
      return;
    }
    if (off === 0x190008) {
      if (v >= 0x80000000) this.masterOn = true;
      else if (v === 0) this.masterOn = false;
      else this.raised = (this.raised & ~v) >>> 0;
      return this.deliver();
    }
    if ([0x190010, 0x100174, 0x100178, 0x10017c].includes(off))
      return void this.regs.set(off, (this.get(off) & ~v) >>> 0);
    if (off === 0x190070 || off === 0x190074) {
      const bank = (off - 0x190070) / 4;
      const who = this.pending[bank].get(31 - Math.clz32(v));
      if (who !== undefined)
        this.m.later(0.01, () => this.regs.set(0x190060 + bank * 4, who));
      return;
    }
    if (off === 0x190060 || off === 0x190064) return void this.regs.set(off, 0);
    if (off === 0x190018 || off === 0x19001c) {
      const bank = (off - 0x190018) / 4;
      for (let b = 0; b < 32; b++)
        if ((v >>> b) & 1) this.pending[bank].delete(b);
      return void this.regs.set(off, (this.get(off) & ~v) >>> 0);
    }
    if (STEERED.includes(off)) {
      if (!this.semaphore)
        this.m.fail(`${hex(off)} is written without the semaphore`);
      if (this.selector < 0x80000000)
        this.m.fail(`${hex(off)} is written to one copy`);
    }
    if (!this.deaf.has(off)) this.regs.set(off, v);
  }
  /** Something interrupts: `who` is its identity. */
  raise(bank, bit, who) {
    this.pending[bank].set(bit, who);
    this.regs.set(
      0x190018 + bank * 4,
      (this.get(0x190018 + bank * 4) | (2 ** bit)) >>> 0,
    );
    this.regs.set(0x190010, (this.get(0x190010) | (1 << bank)) >>> 0);
    this.raised |= 1;
    this.deliver();
  }
  deliver() {
    if (this.masterOn && this.raised !== 0) this.m.messages++;
  }
}

/** The card as a device of its driver's agent. */
function device(o = {}) {
  const config = new Map([
    [0, 0xe20b8086],
    [4, 0x00100000 | (o.command ?? 6)],
    [0x44, o.power ?? 0],
  ]);
  return {
    path: () => "/PCI0/0c:00.0",
    lines: [],
    pci: {
      revision: 0,
      subsystemVendor: 0x1849,
      subsystemId: 0x6020,
      bars: o.bars ?? [
        { index: 0, kind: "memory", address: BAR0, size: 16 * MIB },
        { index: 2, kind: "memory", address: BAR2, size: 16 * GIB },
      ],
      capabilities: [
        { id: 1, offset: 0x40 },
        { id: 5, offset: 0x50 },
      ],
      config: {
        u32: (off) => config.get(off) ?? 0,
        u16: (off) =>
          ((config.get(off & ~3) ?? 0) >>> ((off & 2) * 8)) & 0xffff,
        w16: (off, v) => {
          if (!o.mayConfigure)
            T.m.fail(`configuration space is written (${hex(off)}: ${hex(v)})`);
          config.set(off & ~3, v);
        },
      },
    },
  };
}

function machine(options = {}, o = {}) {
  const m = (T.m = new Machine({ options, ...o }));
  T.screen = {
    address: BAR2,
    width: 1920,
    height: 1080,
    owner: "/PCI0/0c:00.0",
  };
  T.bridges = [
    { address: "0000:00:03.1", before: 7, after: 7 },
    { address: "0000:0b:01.0", before: 7, after: 7 },
  ];
  return new Card(m);
}
/** Nothing went wrong that wasn't meant to. */
function clean(m) {
  same("wrong things", m.wrong.length, 0);
  for (const e of m.missing()) check("it was to be seen", false, e);
}

/** The registers at a level, and what's logged. */
async function registers(level) {
  const c = machine();
  const d = await load();
  const lines = [];
  const log = {
    say: (s) => void lines.push(s),
    step: async () => {},
    ok() {},
    stop() {},
  };
  c.m.mapPhys(BAR0, 16 * MIB, true);
  c.mayWrite = level !== "look";
  const regs = d.openRegisters(BAR0, level, log);
  const card = {
    dev: device({ mayConfigure: true }),
    log,
    regs,
    facts: null,
    vram: null,
    ggtt: {},
    topology: null,
  };
  return { c, m: c.m, d, lines, log, regs, card };
}

// ---------------------------------------------------------------- the cases

const cases = {
  async "the rules of registers"() {
    const look = await registers("look");
    await refuses("a write at look", /arc=look, only from gpu/, () =>
      look.regs.write(look.d.FORCEWAKE_GT, look.d.WAKE),
    );
    await refuses("post at look", /arc=look/, () => look.regs.post());
    clean(look.m);

    const { regs, d, m, c, lines } = await registers("gpu");
    await refuses("one that's only read", /nobody writes it/, () =>
      regs.write(d.GU_CNTL, 0),
    );
    await refuses("another value", /isn't one of its values/, () =>
      regs.write(d.PCODE_MAILBOX, 0x8000007c),
    );
    await refuses("no number", /isn't 32 bits/, () =>
      regs.write(d.PCODE_DATA0, 0.5),
    );
    await refuses("too big a number", /isn't 32 bits/, () =>
      regs.write(d.PCODE_DATA0, 2 ** 32),
    );
    await refuses("a GT register asleep", /isn't held awake/, () =>
      regs.read(d.FUSE2),
    );
    await refuses("its write", /isn't held awake/, () =>
      regs.write(d.GDRST, 1),
    );
    await refuses("one of steering's", /alone/, () =>
      regs.read(d.STEER_SEMAPHORE),
    );
    await refuses("a pipe's before any is known", /no pipe/, () =>
      regs.read(d.PLANE_CTL[0]),
    );
    d.pipeAwake(regs, { wells: 1 << 6 });
    await refuses("a pipe's that's off", /pipe A's power is off/, () =>
      regs.read(d.PLANE_CTL[0]),
    );
    await refuses("a wide one", /64 bits/, () => regs.read(d.GSMBASE));
    await refuses("one that only drains", /drain/, () =>
      regs.write(d.VF_CAP_REG, 0),
    );
    await refuses("one that doesn't", /drain/, () => regs.drain(d.GU_CNTL));
    await refuses("a stranger", /table/, () => regs.read({ ...d.GU_CNTL }));
    await refuses("too long a spin", /too long/, () =>
      regs.spin(d.GU_CNTL, 1, 0, 5001),
    );
    regs.held.add("gt").add("render");
    c.awake.gt = c.awake.render = true;
    await refuses("bits that aren't ours", /bits 00000001 aren't ours/, () =>
      regs.modify(d.CCCHKNREG1, 1, 0),
    );
    await refuses("a masked one whole", /masked/, () =>
      regs.write(d.CCS_MODE, 0),
    );
    await refuses("a whole one masked", /isn't masked/, () =>
      regs.masked(d.GDRST, 1, 1),
    );
    await refuses("a value outside its mask", /no value and mask/, () =>
      regs.masked(d.CCS_MODE, 1, 2),
    );
    await refuses("part of a register whole", /aren't ours/, () =>
      regs.write(d.CCCHKNREG1, 0),
    );
    same("writes that arrived", c.writes.length, 0);
    lines.length = 0;
    regs.write(d.PCODE_DATA0, 0);
    same(
      "a write's lines",
      lines.join("|"),
      "w PCODE_DATA0 138128 00000000 > 00000000",
    );
    lines.length = 0;
    regs.quietly(() => regs.write(d.PCODE_DATA0, 0));
    regs.quietly(() => regs.read(d.GU_CNTL));
    same("quiet lines", lines.length, 0);
    clean(m);
  },

  async together() {
    const { regs, d, m, c, lines } = await registers("gpu");
    regs.together(() => {
      check("interrupts are off", !m.interrupts);
      regs.write(d.PCODE_DATA0, 0);
      regs.write(d.PCODE_DATA1, 0);
      same("lines meanwhile", lines.length, 0);
    });
    check("interrupts are on", m.interrupts);
    same("lines after", lines.length, 2);
    c.writes.length = 0;
    await refuses("what's refused", /refused/, () =>
      regs.together(() => {
        regs.write(d.PCODE_DATA0, 0);
        regs.write(d.GU_CNTL, 0);
        regs.write(d.PCODE_DATA1, 0);
      }),
    );
    same("nothing after it", c.writes.length, 1);
    check("interrupts are on again", m.interrupts);
    await refuses("what throws", /mine/, () =>
      regs.together(() => {
        throw new Error("mine");
      }),
    );
    check("and again", m.interrupts);
    regs.write(d.PCODE_DATA1, 0);
    clean(m);
  },

  async waits() {
    const { regs, d, m, c, lines } = await registers("gpu");
    m.later(3, () => c.regs.set(0x138124, 0));
    c.regs.set(0x138124, 0x80000000);
    const p = regs.wait(d.PCODE_MAILBOX, 0x80000000, 0, 10);
    same("what it was", await m.run(p), 0);
    check(
      "its line",
      /^\. PCODE_MAILBOX 138124 & 80000000 = 0 after [34]\.\d ms$/.test(
        lines.at(-1),
      ),
      lines.at(-1),
    );
    c.regs.set(0x138124, 0x80000011);
    await refuses(
      "too long",
      /PCODE_MAILBOX 138124 is 80000011 after 1\d ms/,
      () => m.run(regs.wait(d.PCODE_MAILBOX, 0x80000000, 0, 10)),
    );
    const before = m.now;
    await refuses("a spin too long", /after/, () =>
      m.atOnce(() => regs.spin(d.PCODE_MAILBOX, 0x80000000, 0, 100)),
    );
    check("it took 0.1 ms", m.now - before < 0.2, m.now - before);
    const waiting = regs.wait(d.PCODE_MAILBOX, 0x80000000, 0, 1000);
    waiting.catch(() => {});
    await m.pass(5);
    d.closeRegisters(regs, "it's over");
    await refuses("one that's let go of meanwhile", /it's over/, () =>
      m.run(waiting),
    );
    clean(m);
  },

  async "a card that's gone"() {
    const { regs, d, m, c } = await registers("gpu");
    c.regs.set(0x1381a8, ALL);
    same("one register's all ones", regs.read(d.GT0_PERF_LIMIT_REASONS), ALL);
    check("it's there", !regs.gone);
    c.gone = true;
    const e = await refuses("it's gone", /gone/, () =>
      regs.read(d.GFX_MSTR_IRQ),
    );
    check("it says so", e.gone && regs.gone);
    c.gone = false;
    const e2 = await refuses("for good", /gone/, () =>
      regs.write(d.PCODE_DATA0, 0),
    );
    check("that too", e2.gone);
    same("writes", c.writes.length, 0);
    clean(m);
  },

  async steering() {
    const { regs, d, m, c, card, lines } = await registers("gpu");
    regs.held.add("gt").add("render");
    c.awake.gt = c.awake.render = true;
    c.regs.set(0x8800, 0x1234);
    same(
      "one whose first copy is there",
      regs.read(d.XE2_FLAT_CCS_BASE_RANGE_LOWER),
      0x1234,
    );
    await refuses("one that needs the fuses", /isn't known yet/, () =>
      regs.read(d.L3SQCREG2),
    );
    // Linux's: first node 2, first bank 1, first core 6 (of computing).
    const t = {
      geometry: Uint32Array.of(0xff00, 0, 0),
      compute: Uint32Array.of(0xffc0, 0, 0),
      eus: 0xff,
      nodes: 0b1100,
      banks: 0b1110,
      ccs: 3,
      clockHz: 1,
    };
    const at = (r) => {
      const s = d.steeringOf(t, r);
      return `${s.group},${s.instance}`;
    };
    same("a bank's", at(d.L3SQCREG2), "2,1");
    same("a node's", at(d.LSN_VC_REG2), "1,0");
    same("a core's", at(d.LSC_CHICKEN_BIT_0_UDW), "1,2");
    same("anyone's", at(d.CCCHKNREG1), "0,0");
    const eight = d.steeringOf(
      { ...t, coresAGroup: 8 },
      d.LSC_CHICKEN_BIT_0_UDW,
    );
    same("with 8 to a group", `${eight.group},${eight.instance}`, "0,6");
    same(
      "a high core",
      (() => {
        const s = d.steeringOf(
          {
            ...t,
            geometry: Uint32Array.of(0, 0x80000000, 0),
            compute: Uint32Array.of(0, 0, 1),
          },
          d.LSC_CHICKEN_BIT_0_UDW,
        );
        return `${s.group},${s.instance}`;
      })(),
      "15,3",
    );
    for (const r of d.table.values())
      if (r.steered && d.steeringOf(t, r) === null)
        check(`${r.name} is in a table`, false);
      else if (
        !r.steered &&
        r.needs !== "nothing" &&
        r.at >= 0xe000 &&
        r.at < 0xe900
      )
        check(`${r.name} is steered`, false);
    d.steerBy(regs, t);
    c.copies = (off, group, instance) =>
      off !== 0xb104 || (group === 2 && instance === 1);
    c.regs.set(0xb104, 5);
    same("a bank's register", regs.read(d.L3SQCREG2), 5);
    same("another copy", regs.readAt(d.L3SQCREG2, 0, 0), 0);
    check(
      "its line",
      lines.at(-1) === "r L3SQCREG2 b104[0,0] = 00000000",
      lines.at(-1),
    );
    check("the selector is left at all", c.selector >= 0x80000000);
    // The semaphore is somebody else's: for a while, and for good.
    c.busy = 3;
    same("after a while", regs.read(d.L3SQCREG2), 5);
    c.writes.length = 0;
    c.busy = Infinity;
    await refuses("never", /semaphore/, () =>
      regs.modify(d.L3SQCREG2, 0, 1 << 20),
    );
    same("nothing's written then", c.writes.length, 0);
    check("interrupts are on", m.interrupts);
    check(
      "and were off for 0.12 ms at most",
      m.longestOff < 0.12,
      m.longestOff,
    );
    clean(m);
  },

  async "waking, fuses, workarounds, and the end"() {
    const { regs, d, m, c, card, lines } = await registers("gpu");
    await m.run(d.wake(card));
    check("both are held", regs.held.has("gt") && regs.held.has("render"));
    check("the TLB can be told", typeof card.ggtt.invalidate === "function");
    same(
      "in that order",
      c.writes.map(([off]) => hex(off)).join(" "),
      "a188 a278",
    );
    const t = (card.topology = d.readTopology(card));
    same("cores", t.geometry[0], 0xfffff);
    same("nodes", t.nodes, 0x3f);
    same("banks", t.banks, 0xf);
    same("compute engines", t.ccs, 3);
    same("the clock", t.clockHz, 19200000);
    c.regs.set(0xb0c8, 0xabcde123);
    c.regs.set(0x8828, 1 << 18);
    c.regs.set(0x4148, 0xf5);
    d.gtWorkarounds(card);
    same("LSN_VC_REG2", hex(c.get(0xb0c8)), "11111123");
    same("LSC_CHICKEN_BIT_0_UDW", hex(c.get(0xe7cc)), "100");
    same("XEHP_L3SQCREG5", hex(c.get(0xb158)), "7f");
    same("CCCHKNREG1", hex(c.get(0x8828)), "800000");
    same("L3SQCREG3", hex(c.get(0xb108)), "10000000");
    same("L3SQCREG2", hex(c.get(0xb104)), "100000");
    same("STATELESS_COMPRESSION_CTRL", hex(c.get(0x4148)), "f0");
    check("all stayed", /7 of 7/.test(lines.at(-1)), lines.at(-1));
    // Bad copies, and registers that don't keep what they're given.
    for (const off of [0xb0c8, 0xe7cc, 0xb158, 0x8828, 0xb108, 0xb104]) {
      c.regs.set(off, 0);
      c.deaf.add(off);
    }
    d.gtWorkarounds(card);
    check("one stayed", /1 of 7/.test(lines.at(-1)), lines.at(-1));
    c.regs.set(0x4148, 5);
    c.deaf.add(0x4148);
    await refuses("none did", /nothing that's written stays/, () =>
      d.gtWorkarounds(card),
    );
    check(
      "a reset",
      m.atOnce(() => d.endGt(regs)),
    );
    c.stuck = true;
    const before = m.now;
    check("one that doesn't end", !m.atOnce(() => d.endGt(regs)));
    check("within 5 ms", m.now - before < 5.1, m.now - before);
    c.writes.length = 0;
    m.atOnce(() => d.release(regs));
    same(
      "asleep",
      c.writes.map((w) => w.map((x) => hex(x)).join("=")).join(" "),
      "a278=10000 a188=10000",
    );
    clean(m);

    const no = await registers("gpu");
    no.c.wakes = false;
    await refuses(
      "one that doesn't wake",
      /FORCEWAKE_ACK_GT_MTL dfc is 00000000/,
      () => no.m.run(no.d.wake(no.card)),
    );
    same("nothing's held", no.regs.held.size, 0);
    same(
      "and it's let go",
      no.c.writes.map(([, v]) => hex(v)).join(" "),
      "10001 10000 10000",
    );
    clean(no.m);
  },

  async "how many cores a group has"() {
    const d = await load();
    const n = (slices, cores) =>
      d.coresAGroup(
        new Map(
          [
            [9, [2, 1]],
            [1, slices],
            [70, cores],
          ].filter(([, v]) => v !== null),
        ),
      );
    same("20 in 5", n([5], [20]), 4);
    same("rounded up", n([3], [20]), 7);
    same("no cores", n([5], null), null);
    same("no slices", n(null, [20]), null);
    same("nonsense", n([1], [100]), null);
  },

  async "the power controller's mailbox"() {
    const a = await registers("gpu");
    a.c.answers = [
      [0, 0],
      [2, 0],
      [0, 1],
    ];
    await a.m.run(a.d.pcodeReady(a.card));
    same(
      "asked three times",
      a.c.writes.filter(([off]) => off === 0x138124).length,
      3,
    );
    clean(a.m);
    for (const [answer, like] of [
      [[0, 0], /isn't done yet/],
      [[1, 1], /illegal command \(0x1\)/],
      [null, /PCODE_MAILBOX/],
    ]) {
      const b = await registers("gpu");
      b.c.answers = [answer];
      const before = b.m.now;
      await refuses("never ready", like, () => b.m.run(b.d.pcodeReady(b.card)));
      check("in 5 s", b.m.now - before < 5100, b.m.now - before);
      clean(b.m);
    }
  },

  async interrupts() {
    const { regs, d, m, c, card, lines } = await registers("gpu");
    const heard = [];
    const users = {
      engine: (...a) => void heard.push(`engine ${a.join(" ")}`),
      guc: () => void heard.push("guc"),
      off: () => void heard.push("off"),
      gone: (why) => void heard.push(`gone: ${why}`),
    };
    c.regs.set(0x190010, 0x10003 + (1 << 27));
    c.regs.set(0x100178, 0x40);
    c.raised = 1;
    d.startInterrupts(card, users);
    same("only an MSI", T.vectors.o.kinds.join(), "msi");
    same("render and copy", hex(c.get(0x190030)), "110011");
    same("compute", hex(c.get(0x190048)), "110000");
    same(
      "their masks",
      [0x190090, 0x1900a0, 0x19011c, 0x190100]
        .map((o) => hex(c.get(o)))
        .join(" "),
      "ffeeffff ffeeffff ffeeffee ffeeffee",
    );
    same(
      "GuC's",
      `${hex(c.get(0x190038))} ${hex(c.get(0x1900e8))}`,
      "80000000 7fffffff",
    );
    same("what was there before is gone", c.get(0x190010) + c.raised, 0);
    same("an error's bit, too", c.get(0x100178), 0);
    await m.pass(1);
    same("so nothing's heard", heard.length, 0);
    lines.length = 0;
    // bcs8, rcs0, ccs0 and GuC.
    c.raise(0, 23, 0x80000000 + (8 << 20) + (3 << 16) + 1);
    c.raise(0, 0, 0x80000000 + 0x10);
    await m.pass(1);
    c.raise(0, 4, 0x80000000 + (5 << 16) + 1);
    c.raise(0, 25, 0x80000000 + (4 << 16) + 0x8000);
    await m.pass(1);
    same(
      "each its own",
      heard.sort().join("; "),
      "engine 0 0 16; engine 3 8 1; engine 4 0 1; guc",
    );
    same("without a line", lines.length, 0);
    same("all acknowledged", c.get(0x190018) + c.get(0x190010) + c.raised, 0);
    check("on again", c.masterOn);
    // One that doesn't say whose it is; then a fatal error.
    heard.length = 0;
    c.raise(1, 3, undefined);
    await m.pass(1);
    check(
      "it's logged",
      /interrupt 3 of bank 1/.test(lines.at(-1)),
      lines.at(-1),
    );
    // (A correctable one is told, and cleared where it's from.)
    c.regs.set(0x10017c, 0x20);
    c.regs.set(0x190010, 1 << 26);
    c.raised = 1;
    c.deliver();
    await m.pass(1);
    check(
      "a correctable error is told",
      heard.length === 0 && /a correctable hardware error/.test(lines.at(-1)),
      lines.at(-1),
    );
    same("and gone", c.get(0x10017c), 0);
    c.regs.set(0x100174, 1);
    c.regs.set(0x190010, 1 << 28);
    c.raised = 1;
    c.deliver();
    await m.pass(1);
    check(
      "a fatal error ends it",
      heard.length === 1 &&
        /gone: a fatal hardware error \(DEV_ERR_STAT_FATAL 00000001\)/.test(
          heard[0],
        ),
      heard.join(),
    );
    check("off", !c.masterOn);
    m.atOnce(() => d.stopInterrupts(card));
    clean(m);

    // Those that are nobody's, for ever.
    const s = await registers("gpu");
    s.d.startInterrupts(s.card, users);
    let n = 0;
    s.c.deliver = function () {
      if (this.masterOn) {
        n++;
        this.raised = 1;
        this.m.messages++;
      }
    };
    s.c.raised = 1;
    s.c.deliver();
    await s.m.pass(100);
    check(
      "they're turned off",
      n <= 1001 && /nobody's/.test(s.lines.at(-1)) && heard.at(-1) === "off",
      `${n}, ${s.lines.at(-1)}`,
    );
    clean(s.m);
  },

  async options() {
    const d = await load();
    const read = (o) => d.readOptions((name) => o[name]);
    const is = (what, o, want) =>
      same(
        what,
        JSON.stringify(read(o)),
        JSON.stringify({
          level: "look",
          until: null,
          modes: false,
          slpc: false,
          nolog: false,
          unknown: [],
          ...want,
        }),
      );
    is("none", {}, {});
    is("off", { arc: "off" }, { level: "off" });
    is(
      "all",
      {
        arc: "GPU ",
        "arc.until": "guc",
        "arc.modes": "on",
        "arc.slpc": "on",
        "arc.nolog": "on",
      },
      { level: "gpu", until: "guc", modes: true, slpc: true, nolog: true },
    );
    is("a level that isn't one", { arc: "full" }, { unknown: ["arc=full"] });
    is("empty", { arc: "" }, { unknown: ["arc="] });
    is("an object's", { arc: "constructor" }, { unknown: ["arc=constructor"] });
    is(
      "a step that isn't one",
      { arc: "gpu", "arc.until": "gcu" },
      { unknown: ["arc.until=gcu"] },
    );
    is(
      "a step that isn't one, off",
      { arc: "off", "arc.until": "gcu" },
      { level: "off", unknown: ["arc.until=gcu"] },
    );
    is(
      "a flag that isn't",
      { arc: "gpu", "arc.nolog": "1" },
      { level: "gpu", unknown: ["arc.nolog=1"] },
    );
    T.m = new Machine({ options: { arc: "off" } });
    check("declines at off", d.arcDriver.accepts(device()) === false);
    T.m = new Machine({ options: {} });
    check("takes it otherwise", d.arcDriver.accepts(device()) === true);
  },
};

/** A boot with `arc=look` (and `o`), to its end: the log. */
async function look(change = () => {}, o = {}) {
  const c = machine(o.options ?? {}, {
    verbose: o.verbose ?? false,
    keeps: o.keeps,
  });
  change(c);
  const d = await load();
  const arc = d.arcDriver.probe(o.device ?? device());
  same("nothing's done in the probe", c.m.log.length, 0);
  await c.m.run(arc.ready);
  await c.m.pass(1);
  return { c, m: c.m, arc, log: c.m.log, d };
}
const LOOK = ["pci", "alive", "memory", "picture", "proof", "health"];

cases["arc=look"] = async () => {
  const { m, arc, log, c, d } = await look(undefined, { verbose: VERBOSE });
  for (const [i, name] of LOOK.entries()) {
    const n = String(i + 1).padStart(2, "0");
    const at = log.indexOf(`arc: ${n} ${name}`);
    check(`${name} begins`, at >= 0);
    check(
      `${name} ends well`,
      log.slice(at).find((l) => l.startsWith(`arc: ${n} ok`)) !== undefined,
    );
  }
  check("no step more", !log.some((l) => /^arc: 07/.test(l)));
  check(
    "a register's line",
    log.includes("arc:   r GU_CNTL 101010 = 00000080"),
  );
  same(
    "its status",
    arc.status(),
    "Arc B580, 12 GB, 38 °C, memory 42 °C, asleep, 1920x1080 at 60 Hz",
  );
  const lines = log.length;
  c.regs.set(0x138434, 50);
  check("not looked at again at once", /38 °C/.test(arc.status()));
  await m.pass(11000);
  check("but later", /50 °C/.test(arc.status()), arc.status());
  same("without a line", log.length, lines);
  m.atOnce(() => arc.remove());
  check("it says so", /ended$/.test(arc.status()), arc.status());
  m.atOnce(() => arc.powerDown());
  same("writes", c.writes.length, 0);
  check(
    "the steps are those there are bodies for",
    d.STEPS.every((s) => s.name in d.BODIES),
    d.STEPS.filter((s) => !(s.name in d.BODIES))
      .map((s) => s.name)
      .join(),
  );
  clean(m);
};

cases["arc=look, with something wrong"] = async () => {
  const set =
    (...pairs) =>
    (c) => {
      for (const [off, v] of pairs) c.regs.set(off, v >>> 0);
    };
  for (const [what, step, like, change, o] of [
    [
      "another card's version",
      "alive",
      /should be graphics 20.01/,
      set([0xd8c, 0x05001000]),
    ],
    ["a virtual function", "alive", /virtual/, set([0x1901f8, 1])],
    ["a boot that failed", "alive", /critical/, set([0x138320, 4 << 1])],
    [
      "memory that isn't ready",
      "alive",
      /isn't initialized/,
      set([0x101010, 0]),
    ],
    ["a reset under way", "alive", /under way/, set([0x101010, 0x80000080])],
    ["a card that's gone", "alive", /is gone/, (c) => (c.gone = true)],
    [
      "memory elsewhere",
      "memory",
      /begin at 0/,
      set([0x1083a0, (12 << 8) | 2]),
    ],
    ["no memory", "memory", /no video memory/, set([0x1083a0, 0])],
    ["a base beyond it", "memory", /GSMBASE/, set([0x108104, 3])],
    [
      "a small BAR",
      "memory",
      /resizable/,
      undefined,
      {
        device: device({
          bars: [
            { index: 0, kind: "memory", address: BAR0, size: 16 * MIB },
            { index: 2, kind: "memory", address: BAR2, size: 256 * MIB },
          ],
        }),
      },
    ],
    ["no pipe", "picture", /no pipe is lit/, set([0x70008, 0])],
    [
      "another framebuffer",
      "proof",
      /isn't what the bootloader says/,
      () => (T.screen.address += 4096),
    ],
    ["no framebuffer", "proof", /no framebuffer/, () => (T.screen = null)],
    ["no entries", "proof", /isn't there/, (c) => (c.noPicture = true)],
    [
      "memory off",
      "pci",
      /isn't decoded/,
      undefined,
      { device: device({ command: 4 }) },
    ],
    [
      "asleep",
      "pci",
      /asleep \(D3\)/,
      undefined,
      { device: device({ power: 3 }) },
    ],
  ]) {
    label = `arc=look, ${what}`;
    const { m, arc, log } = await look(change, {
      options: { arc: "gpu" },
      ...o,
    });
    const stop = log.find((l) => / STOP: /.test(l)) ?? "no stop";
    check(
      `stops at ${step}`,
      stop.startsWith(
        `arc: ${String(LOOK.indexOf(step) + 1).padStart(2, "0")} STOP`,
      ) && like.test(stop),
      stop,
    );
    check(
      "and says so",
      new RegExp(`stopped at ${step}: `).test(arc.status()),
      arc.status(),
    );
    same("one stop", log.filter((l) => / STOP: /.test(l)).length, 1);
    m.atOnce(() => arc.remove());
    clean(m);
  }
};

cases["errors that only `look` lives with"] = async () => {
  const { m, log, arc } = await look(
    (c) => {
      c.regs.set(0x190010, (1 << 27) | (1 << 26));
      c.regs.set(0x100178, 1 << 17);
      c.regs.set(0x10017c, 0x10000);
    },
    { options: { arc: "display" } },
  );
  check(
    "both are logged",
    log.some((l) => /a correctable/.test(l)) &&
      log.some((l) => /a nonfatal/.test(l)),
  );
  check(
    "look goes on",
    log.some((l) => /^arc: 06 ok/.test(l)),
  );
  check(
    "display doesn't begin",
    !log.some((l) => /^arc: 07/.test(l)) &&
      /display not begun: it had a nonfatal/.test(arc.status()),
    arc.status(),
  );
  check(
    "look said it would",
    log.some((l) => /would leave this display alone: it had a nonf/.test(l)),
  );
  clean(m);
};

cases["until, and what isn't known"] = async () => {
  const { m, log } = await look(undefined, {
    options: { arc: "gpu", "arc.until": "memory" },
  });
  check(
    "the last step",
    log.some((l) => /^arc: 03 ok/.test(l)) &&
      !log.some((l) => /^arc: 04/.test(l)),
  );
  clean(m);
  const b = await look(undefined, { options: { arc: "gpux" } });
  check(
    "it says so",
    b.log.some((l) => /arc=gpux: there's no such thing/.test(l)),
  );
  check("and only looks", !b.log.some((l) => /^arc: 07/.test(l)));
  clean(b.m);
};

cases["a log that isn't kept"] = async () => {
  const { m, log, arc } = await look(undefined, { keeps: false });
  check(
    "it says so, once",
    log.filter((l) => /isn't on the disk/.test(l)).length === 1,
  );
  check(
    "look goes on",
    log.some((l) => /^arc: 06 ok/.test(l)),
  );
  check("and waited once", m.now < 7500, m.now);
  check("fine", !/stopped/.test(arc.status()));
  clean(m);
  // A step that writes isn't begun then, but with arc.nolog=on.
  const d = await load();
  for (const mustKeep of [true, false]) {
    const c = machine({}, { keeps: false });
    const l = d.openLog({ mustKeep, writes: () => true });
    if (mustKeep)
      await refuses("not begun", /arc\.nolog=on/, () =>
        c.m.run(l.step("wake")),
      );
    else await c.m.run(l.step("wake"));
  }
};

cases["let go of in the middle"] = async () => {
  const c = machine({ arc: "gpu" });
  const d = await load();
  const arc = d.arcDriver.probe(device());
  let on = true;
  const kept = c.m.later.bind(c.m);
  kept(1, () =>
    c.m.atOnce(() => {
      arc.remove();
      on = false;
    }),
  );
  await c.m.run(arc.ready);
  await c.m.pass(100);
  check("it was", !on);
  same("writes", c.writes.length, 0);
  clean(c.m);
};

const only = process.argv.slice(2).filter((a) => !a.startsWith("-"));
for (const [name, f] of Object.entries(cases)) {
  if (only.length > 0 && !only.some((o) => name.includes(o))) continue;
  label = name;
  try {
    await f();
  } catch (e) {
    check("it runs", false, e.stack);
  }
}
fs.rmSync(dir, { recursive: true });
console.log(
  failures === 0
    ? `ok: ${checks} checks`
    : `${failures} of ${checks} checks failed`,
);
process.exit(failures === 0 ? 0 : 1);
