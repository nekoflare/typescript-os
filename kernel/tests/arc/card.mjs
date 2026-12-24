// The simulated Arc B580: its registers but the display's (display.mjs),
// GuC's (guc.mjs) and what engines do (engines.mjs). What's here is after
// Linux's driver (v7.3's drivers/gpu/drm/xe), by its files and lines, and
// never after the driver's own table (drivers/arc/regs/): a register that's
// wrong there shows here. It's stricter than the hardware is: a register it
// doesn't know, a write Linux doesn't make, a GT register while the GT may
// sleep, a steered one without its semaphore are all a fail() of the
// machine's (machine.mjs), whether or not the card would have minded.
//
// What's a guess, as no source says it, is marked so: "(guess)".
import { hex, whole } from "./machine.mjs";
import {
  GIB,
  Memory,
  PAT_ATS_VALUE,
  PAT_PTA_VALUE,
  PAT_VALUES,
} from "./memory.mjs";
import { Display } from "./display.mjs";
import { Guc } from "./guc.mjs";
import { Engines } from "./engines.mjs";

export const ONES = 0xffffffff;
const MIB = 1024 * 1024;
const bit = (n) => 2 ** n;
/** Bits high to low of v. */
export const field = (v, high, low) =>
  Math.floor((v >>> 0) / 2 ** low) % 2 ** (high - low + 1);

/** What can go wrong, on demand: `new Card(m, { faults: { ... } })`, or card.faults.X = ... in the middle. */
export const NO_FAULTS = {
  /** From that time on it reads as all ones (Infinity: never). card.vanish() does it now. */
  goneAt: Infinity,
  /** Forcewake isn't acknowledged: "gt", "render". */
  asleep: null,
  /** The steering semaphore is never given. */
  semaphoreStuck: false,
  /** The power controller: "busy" its mailbox is, "never" it answers, "error" it answers 1, "notReady" it isn't done. */
  pcode: null,
  /** Bits of GFX_MSTR_IRQ and DEV_ERR_STAT_*: { correctable, nonfatal, fatal }. */
  errors: null,
  /** Values of registers other than they should be: { [offset]: value }. */
  reads: {},
  /** A reset of the GT or GuC doesn't end. */
  resetStuck: false,
  /** The L2 isn't written back: XE2_GLOBAL_INVAL stays 1. */
  flushStuck: false,
  /** Registers whose writes are lost: [offset]. */
  deaf: [],
  // guc.mjs
  /** GuC doesn't start: { bootrom, kernel, auth }: its status then. */
  gucRefuses: null,
  /** Its DMA doesn't end. */
  dmaStuck: false,
  /** It says nothing to messages by registers. */
  gucDeaf: false,
  /** Answers by registers: how many are BUSY first, how many RETRY. */
  gucBusy: 0,
  gucRetry: 0,
  /** Messages in the ring are never read; answers to them come so late, ms. */
  ctStuck: false,
  ctLate: 0,
  /** The answer to that action (its number) is lost, or is that error: { action, error }. */
  ctLost: null,
  ctFails: null,
  /** The descriptor's status word is set by it: 1 overflow, 2 underflow, 4 mismatch. */
  ctBroken: 0,
  // engines.mjs
  /** The next so many jobs never end by themselves. */
  hang: 0,
  /** An engine reset fails. */
  engineResetFails: false,
  /** Interrupts never arrive. */
  noInterrupts: false,
  /** What an engine writes to the machine's memory is lost. */
  dmaLost: false,
  /** Copies leave their last byte wrong. */
  badCopy: false,
  // display.mjs
  /** No monitor answers (NAK), or it goes on for ever with nothing. */
  noMonitor: false,
  gmbusStuck: false,
  /** Its EDID's sum is wrong. */
  badEdid: false,
  /** Flips never get there. */
  flipStuck: false,
  /** They do, but PLANE_SURFLIVE says something else. */
  surfLiveOdd: false,
  /** The display runs out of pixels, after every flip. */
  underruns: false,
  /** The PHY doesn't answer its message bus; its PLL doesn't lock; a transcoder never starts. */
  phyDeaf: false,
  pllStuck: false,
  pipeStuck: false,
  /** A port's link works, but never says that it's up. */
  linkQuiet: false,
  /** The power controller takes no wish of the display's. */
  demandStuck: false,
  /** The display's interrupts for its vertical blanks: "never" they come, "twice" each does, or so late, ms. */
  blanks: null,
  /** Others of the display's that are raised, and that nobody acknowledges: bits of DISPLAY_INT_CTL. */
  displayOthers: 0,
};

// ------------------------------------------------------------- steering

/** xe/xe_gt_mcr.c:206-280 and 115-165, in the order of enum xe_steering_type. */
const STEERED = [
  ["bank", [[0xb100, 0xb3ff]]],
  [
    "node",
    [
      [0xb000, 0xb0ff],
      [0xd880, 0xd8ff],
    ],
  ],
  [
    "core",
    [
      [0x5200, 0x52ff],
      [0x5500, 0x7fff],
      [0x8140, 0x815f],
      [0x94d0, 0x955f],
      [0x9680, 0x96ff],
      [0xd800, 0xd87f],
      [0xdc00, 0xdcff],
      [0xde00, 0xe8ff],
      [0xe980, 0xe9ff],
      [0x13000, 0x133ff],
    ],
  ],
  [
    "node",
    [
      [0xb00, 0xbff],
      [0x1000, 0x1fff],
    ],
  ],
  [
    "one",
    [
      [0x4000, 0x4aff],
      [0x8700, 0x887f],
      [0xc800, 0xcfff],
      [0xdd00, 0xddff],
      [0xe900, 0xe97f],
      [0xf000, 0xffff],
      [0x13400, 0x135ff],
    ],
  ],
];
const steeredBy = (at) =>
  STEERED.find(([, r]) => r.some(([a, b]) => at >= a && at <= b))?.[0] ?? null;

// ------------------------------------------- what Linux leaves registers at

/** xe/xe_mocs.c:528, by xe_mocs.c:66-93; what isn't there is as entry 4 (unused_entries_index, :686). */
export const MOCS_VALUES = [
  0x00c,
  0x10c,
  0x130,
  0x13c,
  ...Array(12).fill(0x100),
];

/** [offset, bits, value]: xe/xe_wa.c gt_was, xe/xe_tuning.c gt_tunings. */
const GT_SETUP = [
  [0xb0c8, 0xfffff000, 0x11111000],
  [0xe7cc, bit(8), bit(8)],
  [0xb158, 0x3ff, 0x7f],
  [0x8828, bit(18) + bit(23), bit(23)],
  [0xb108, bit(28), bit(28)],
  [0xb104, bit(20), bit(20)],
  [0x4148, 0xf, 0],
];
/** xe/xe_wa.c engine_was, xe/xe_tuning.c engine_tunings, for the render engine. */
const RENDER_SETUP = [
  [0xe7c8, bit(13) + bit(26), bit(13) + bit(26)],
  [0xe7cc, bit(12) + bit(15), bit(12) + bit(15)],
  [0xe530, bit(10), bit(10)],
  [0xe49c, bit(14), bit(14)],
  [0xe194, bit(6), bit(6)],
  [0xe4c4, bit(6) + bit(12), bit(6) + bit(12)],
  [0xe48c, bit(9), bit(9)],
  [0xe4f0, bit(1), bit(1)],
];

/** xe/regs/xe_engine_regs.h:18: base, class and instance as interrupts have them. */
export const ENGINES = {
  rcs0: {
    base: 0x2000,
    irqClass: 0,
    instance: 0,
    gucClass: 0,
    logical: 0,
    irqBit: 0,
    needs: "render",
  },
  bcs0: {
    base: 0x22000,
    irqClass: 3,
    instance: 0,
    gucClass: 3,
    logical: 0,
    irqBit: 15,
    needs: "gt",
  },
  bcs8: {
    base: 0x3ee000,
    irqClass: 3,
    instance: 8,
    gucClass: 3,
    logical: 1,
    irqBit: 23,
    needs: "gt",
  },
  ccs0: {
    base: 0x1a000,
    irqClass: 5,
    instance: 0,
    gucClass: 4,
    logical: 0,
    irqBit: 4,
    needs: "render",
  },
  ccs1: {
    base: 0x1c000,
    irqClass: 5,
    instance: 1,
    gucClass: 4,
    logical: 1,
    irqBit: 5,
    needs: "render",
  },
};

/** Never written, whoever asks: what would lose the picture, or touch what isn't the driver's. */
const FORBIDDEN = new Map([
  [0x101010, "GU_CNTL (bit 31 resets the function, and wipes video memory)"],
  [0x10100c, "GU_CNTL_PROTECTED (Linux's flash code has it)"],
  [0x45230, "PMDEMAND_0 (14:12 is a voltage's index)"],
  [0x138000, "MTL_RP_STATE_CAP (fuses)"],
  [0xa008, "RPNSWREQ (the clock)"],
  [0xa024, "RP_CONTROL (the clock)"],
]);

export class Card {
  constructor(m, o = {}) {
    this.m = m;
    m.card = this;
    this.bar0 = 0xfb000000;
    this.bar0Size = o.bar0Size ?? 16 * MIB;
    this.bar2 = 0x7800000000;
    this.bar2Size = o.bar2Size ?? 16 * GIB;
    this.faults = { ...NO_FAULTS, ...o.faults };
    this.isGone = false;
    /** Its place on the bus: PCI's command register, and the bridges above it. */
    this.command = o.command ?? 0x0003;
    this.bridges = o.bridges ?? [
      { address: "0000:00:03.1", command: 0x0407 },
      { address: "0000:0a:00.0", command: 0x0407 },
      { address: "0000:0b:01.0", command: 0x0407 },
    ];
    this.msi = false;
    this.interruptsSent = 0;

    /** Fuses, as the real card has them. */
    this.nodes = o.nodes ?? 0x3f;
    this.banks = o.banks ?? 0xf;
    this.geometry = o.geometry ?? 0xfffff;
    this.compute = o.compute ?? 0xfffff;
    this.ccsMask = o.ccsMask ?? 3;
    /** MEM_COPY's strides are the other way round than Linux's names say. */
    this.swapStrides = o.swapStrides ?? false;
    /** Cores to a group, as GuC's table says it. */
    this.coresAGroup = o.coresAGroup ?? 4;

    /** offset -> { name, value, bits, needs, steered, copies, masked, only, read, write } */
    this.regs = new Map();
    /** All that was written: [offset, value], for cases that look at the order. */
    this.writes = [];
    this.awake = { gt: false, render: false };
    this.taken = false;
    this.takenAt = 0;
    this.selector = bit(31);
    this.patDone = false;
    this.pending = [new Map(), new Map()];
    this.identity = [0, 0];

    this.memory = new Memory(this, {
      vram: 12 * GIB,
      ccs: 0x2fb800000,
      gsm: 0x2fd000000,
      dsm: 0x2fd800000,
    });
    this.whole();
    this.gt();
    this.interrupts();
    this.guc = new Guc(this);
    this.engines = new Engines(this);
    this.display = new Display(this, o);
  }

  // ----------------------------------------------------------- the registers

  /**
   * Defines one. `bits`: which can be written, 0 (nobody writes it), or ONES.
   * `only`: values that may be written. `masked`: the upper 16 bits say which
   * of the lower ones a write changes. `read(v)`: what it reads as; `write(v,
   * old)`: what happens, and what it's then (undefined: v).
   */
  reg(at, name, value = 0, o = {}) {
    if (this.regs.has(at))
      throw new Error(`${hex(at)} is there twice: ${name}`);
    const r = {
      at,
      name,
      value: value >>> 0,
      reset: value >>> 0,
      bits: o.bits ?? 0,
      only: o.only ?? null,
      masked: o.masked ?? false,
      drain: o.drain ?? false,
      read: o.read ?? null,
      write: o.write ?? null,
      gate: o.gate ?? null,
      needs: o.needs === undefined ? this.needs(at) : o.needs,
      steered: at < 0x40000 && o.steered !== false ? steeredBy(at) : null,
      copies: null,
      gt: at < 0x40000 || (at >= 0x3e0000 && at < 0x3f0000),
    };
    if (r.steered !== null) r.copies = new Map();
    this.regs.set(at, r);
    return r;
  }
  /** The forcewake domain of an offset. (What's render's is as far as Linux's files here say it, xe_reg_sr.c takes both; the ranges are i915's for Meteor Lake, from memory: a guess.) */
  needs(at) {
    if (at >= 0x3e0000 && at < 0x3f0000) return "gt";
    if (at >= 0x40000) return null;
    const render =
      (at >= 0x2000 && at < 0x2700) ||
      (at >= 0x3000 && at < 0x4000) ||
      (at >= 0x5200 && at < 0x8000) ||
      (at >= 0x8140 && at < 0x8180) ||
      (at >= 0x94d0 && at < 0x9560) ||
      (at >= 0xd800 && at < 0xd880) ||
      (at >= 0xdc00 && at < 0xdd00) ||
      (at >= 0xde80 && at < 0xe900) ||
      (at >= 0x14800 && at < 0x1e000);
    return render ? "render" : "gt";
  }
  name(at) {
    return `${this.regs.get(at)?.name ?? "?"} (${hex(at)})`;
  }
  /** What it holds, for cases and the other parts: nothing happens by it. A steered one's first copy. */
  peek(at) {
    const r = this.regs.get(at);
    if (r === undefined) throw new Error(`no register at ${hex(at)}`);
    if (r.copies !== null) return r.copies.get(this.copies(r)[0]) ?? r.value;
    return r.value;
  }
  poke(at, v) {
    const r = this.regs.get(at);
    r.value = v >>> 0;
    if (r.copies !== null) r.copies.clear();
  }

  read(at, width) {
    this.tick();
    if (this.isGone) return width === 32 ? ONES : ONES >>> (32 - width);
    if (width !== 32)
      this.m.fail(`${width} bits of BAR 0 are read at ${hex(at)}`);
    if (at >= 0x800000) return this.memory.readEntry(at - 0x800000);
    const r = this.regs.get(at);
    if (r === undefined) {
      this.m.fail(`a register at ${hex(at)} is read, which isn't known here`);
      return 0;
    }
    if (!this.reachable(r, "read")) return 0;
    if (at in this.faults.reads) return this.faults.reads[at] >>> 0;
    if (r.copies !== null) return this.steeredRead(r);
    return (r.read !== null ? r.read(r.value) : r.value) >>> 0;
  }
  write(at, width, v) {
    this.tick();
    if (this.isGone) return;
    if (at >= 0x800000)
      return this.m.fail(
        `half of a GGTT entry is written, at ${hex(at)}: physWrite64() is for them`,
      );
    if (width !== 32)
      return this.m.fail(`${width} bits of BAR 0 are written at ${hex(at)}`);
    // (Uncached writes push out what's combined, but it isn't there by that: post().)
    this.memory.fence();
    this.writes.push([at, v]);
    const never = FORBIDDEN.get(at);
    if (never !== undefined)
      return this.m.fail(`FORBIDDEN: ${hex(v)} is written to ${never}`);
    const r = this.regs.get(at);
    if (r === undefined)
      return this.m.fail(
        `${hex(v)} is written to a register at ${hex(at)}, which isn't known here`,
      );
    if (!this.reachable(r, `written (${hex(v)})`)) return;
    if (r.drain) {
      if (v !== 0)
        this.m.fail(
          `${hex(v)} is written to ${this.name(at)}: only 0 is, to drain`,
        );
      return r.write(v, r.value);
    }
    if (r.bits === 0)
      return this.m.fail(
        `${hex(v)} is written to ${this.name(at)}, which Linux only reads`,
      );
    if (r.only !== null && !r.only.includes(v))
      return this.m.fail(
        `${hex(v)} is written to ${this.name(at)}: Linux never does that`,
      );
    if (this.faults.deaf.includes(at)) return;
    if (r.copies !== null) return this.steeredWrite(r, v);
    const old = r.value;
    let now = v;
    if (r.masked) {
      const mask = v >>> 16;
      if (mask === 0)
        this.m.fail(
          `${hex(v)} is written to ${this.name(at)}, which is masked: nothing changes`,
        );
      now = ((old & ~mask) | (v & mask)) >>> 0;
    }
    this.onlyBits(r, old, now);
    const after = r.write !== null ? r.write(now, old) : undefined;
    r.value = (after === undefined ? now : after) >>> 0;
  }
  onlyBits(r, old, now) {
    const other = ((old ^ now) & ~r.bits) >>> 0;
    if (other !== 0)
      this.m.fail(
        `${this.name(r.at)} goes from ${hex(old, 8)} to ${hex(now, 8)}: Linux doesn't change ${hex(other, 8)} of it`,
      );
  }
  write64(at, lo, hi) {
    this.tick();
    if (this.isGone) return;
    if (at < 0x800000 || at >= 0x1000000)
      return this.m.fail(`64 bits are written to BAR 0 at ${hex(at)}`);
    this.memory.fence();
    this.memory.writeEntry(at - 0x800000, lo, hi);
  }
  reachable(r, how) {
    if (r.needs !== null && !this.awake[r.needs]) {
      this.m.fail(
        `${this.name(r.at)} is ${how} while its forcewake domain (${r.needs}) may sleep`,
      );
      return false;
    }
    const shut = r.gate?.() ?? null;
    if (shut !== null) {
      this.m.fail(`${this.name(r.at)} is ${how}, and ${shut}`);
      return false;
    }
    return true;
  }
  /** Time went by. */
  tick() {
    if (!this.isGone && this.m.now >= this.faults.goneAt) this.isGone = true;
  }
  vanish() {
    this.isGone = true;
  }

  // -------------------------------------------------------- steered registers

  /** The copies there are, "group,instance". */
  copies(r) {
    const nodes = [...Array(16).keys()].filter((n) => (this.nodes >>> n) & 1);
    if (r.steered === "node") return nodes.map((n) => `${n >> 1},${n & 1}`);
    if (r.steered === "bank")
      return nodes.flatMap((n) =>
        [0, 1, 2, 3]
          .filter((b) => (this.banks >>> b) & 1)
          .map((b) => `${n},${b}`),
      );
    if (r.steered === "core") {
      const there = (this.geometry | this.compute) >>> 0;
      return [...Array(32).keys()]
        .filter((n) => (there >>> n) & 1)
        .map(
          (n) => `${Math.floor(n / this.coresAGroup)},${n % this.coresAGroup}`,
        );
    }
    return ["0,0"];
  }
  steer(r, how) {
    if (!this.taken)
      this.m.fail(
        `${this.name(r.at)} is ${how} without the steering semaphore`,
      );
    return `${field(this.selector, 12, 8)},${field(this.selector, 3, 0)}`;
  }
  steeredRead(r) {
    const to = this.steer(r, "read");
    if (!this.copies(r).includes(to)) {
      this.m.fail(
        `${this.name(r.at)} is read at ${to}, where there's no copy of it`,
      );
      return 0;
    }
    const v = r.copies.get(to) ?? r.value;
    return (r.read !== null ? r.read(v) : v) >>> 0;
  }
  steeredWrite(r, v) {
    const to = this.steer(r, `written (${hex(v)})`);
    const all = this.selector >= bit(31);
    if (!all && !this.copies(r).includes(to))
      return this.m.fail(
        `${this.name(r.at)} is written at ${to}, where there's no copy of it`,
      );
    const targets = all ? this.copies(r) : [to];
    let old = 0;
    let now = 0;
    targets.forEach((c, i) => {
      old = r.copies.get(c) ?? r.value;
      now = r.masked
        ? ((old & ~(v >>> 16)) | (v & (v >>> 16) & 0xffff)) >>> 0
        : v;
      if (i === 0) this.onlyBits(r, old, now);
      r.copies.set(c, now);
    });
    r.write?.(now, old, all);
  }

  // ------------------------------------------------------- the card as a whole

  whole() {
    const m = this.m;
    // xe/regs/xe_regs.h
    this.reg(0x1901f8, "VF_CAP_REG", 0, {
      drain: true,
      write: () => this.posted(),
    });
    this.reg(0xd8c, "GMD_ID", (20 << 22) | (1 << 14) | 0, {
      needs: null,
      drain: true,
      write: () => this.memory.drain(true),
    });
    this.reg(0x380d8c, "GMD_ID (media)", (13 << 22) | (1 << 14) | 1);
    this.reg(0x510a0, "GMD_ID (display)", (14 << 22) | (1 << 14) | 4);
    this.reg(0x101010, "GU_CNTL", bit(7));
    this.reg(0x10100c, "GU_CNTL_PROTECTED", bit(9));
    this.reg(0x138320, "PCODE_SCRATCH0", 0);
    // What's written goes; GFX_MSTR_IRQ has the kind's bit for as long as one is there.
    const errors = (kind) => ({
      bits: ONES,
      read: () => this.faults.errors?.[kind] ?? 0,
      write: (v) => {
        const { [kind]: is = 0, ...others } = this.faults.errors ?? {};
        const left = (is & ~v) >>> 0;
        this.faults.errors = left === 0 ? others : { ...others, [kind]: left };
        return 0;
      },
    });
    this.reg(0x100174, "DEV_ERR_STAT_FATAL", 0, errors("fatal"));
    this.reg(0x100178, "DEV_ERR_STAT_NONFATAL", 0, errors("nonfatal"));
    this.reg(0x10017c, "DEV_ERR_STAT_CORRECTABLE", 0, errors("correctable"));

    const mem = this.memory;
    this.reg(0x1083a0, "SG_TILE_ADDR_RANGE", (mem.size / GIB) << 8);
    this.reg(0x1080c0, "DSMBASE", mem.dsm % 2 ** 32);
    this.reg(0x1080c4, "DSMBASE (upper)", Math.floor(mem.dsm / 2 ** 32));
    this.reg(0x108100, "GSMBASE", mem.gsm % 2 ** 32);
    this.reg(0x108104, "GSMBASE (upper)", Math.floor(mem.gsm / 2 ** 32));
    // (9:7 = 3: 8 MiB of WOPCM, xe_ttm_stolen_mgr.c:46.)
    this.reg(0x1082c0, "STOLEN_RESERVED", 3 << 7);
    this.reg(0x1082c4, "STOLEN_RESERVED (upper)", 0);

    this.reg(0x138434, "BMG_PACKAGE_TEMPERATURE", 38);
    this.reg(0x1382c0, "BMG_VRAM_TEMPERATURE", 42);
    // (All twelve channels of memory's are there on the real card.)
    for (let i = 0; i < 12; i++)
      this.reg(0x138260 + i * 4, `BMG_VRAM_TEMPERATURE_N(${i})`, 42 << 8);
    this.reg(0xc60, "MTL_MIRROR_TARGET_WP1", 0, {
      needs: null,
      read: () => (this.awake.gt ? 24 : 0),
    });
    // Units of 50/3 MHz: 400 to 2850 MHz, 400 the most efficient, as the real card has them.
    this.reg(0x138000, "MTL_RP_STATE_CAP", (24 << 16) | 171);
    this.reg(0x138008, "MTL_GT_RPA_FREQUENCY", 171);
    this.reg(0x13800c, "MTL_GT_RPE_FREQUENCY", 24);
    this.reg(0x1381a8, "GT0_PERF_LIMIT_REASONS", 0);

    // The mailbox: xe/xe_pcode.c:73. One command, and Linux's others never.
    this.pcodeBusy = null;
    this.reg(0x138124, "PCODE_MAILBOX", 0, {
      bits: ONES,
      only: [0x8000007e],
      read: (v) => (this.faults.pcode === "busy" ? bit(31) : v),
      write: (v) => {
        const data = [this.peek(0x138128), this.peek(0x13812c)];
        if (this.peek(0x138124) >= bit(31) || this.faults.pcode === "busy")
          m.fail("PCODE_MAILBOX is written while it's busy");
        if (data[0] !== 0 || data[1] !== 0)
          m.fail(`PCODE_DATA are ${data}: 0 and 0 for that command`);
        if (this.faults.pcode === "never") return;
        m.later(0.2, () => {
          const e = this.faults.pcode === "error" ? 1 : 0;
          this.poke(0x138124, (v & 0x7fffff00) | e);
          this.poke(0x138128, this.faults.pcode === "notReady" ? 0 : 1);
        });
      },
    });
    this.reg(0x138128, "PCODE_DATA0", 0xdead, { bits: ONES, only: [0] });
    this.reg(0x13812c, "PCODE_DATA1", 0xdead, { bits: ONES, only: [0] });
  }
  /** VF_CAP_REG was written: all that was written before it is there. */
  posted() {
    this.memory.post();
    this.memory.drain(false);
  }

  // -------------------------------------------------------------- the main GT

  gt() {
    const { m } = this;
    // Forcewake: xe/xe_force_wake.c. Bit 0 is ours; the firmware may keep others.
    for (const [name, at, ack, label] of [
      ["gt", 0xa188, 0xdfc, "GT"],
      ["render", 0xa278, 0xd84, "RENDER"],
    ]) {
      this.reg(ack, `FORCEWAKE_ACK_${label}`, 0, { needs: null });
      this.reg(at, `FORCEWAKE_${label}`, 0, {
        needs: null,
        bits: 1,
        masked: true,
        write: (v) => {
          const on = (v & 1) === 1;
          if (name === "render" && on && !this.awake.gt)
            m.fail("the render domain is woken before the GT");
          if (on && this.faults.asleep === name) return;
          // It may sleep as soon as it's let; it's awake once it says so.
          if (!on) this.awake[name] = false;
          m.later(0.03, () => {
            if ((this.peek(at) & 1) !== (on ? 1 : 0)) return;
            this.poke(ack, on ? 1 : 0);
            this.awake[name] = on;
          });
        },
      });
    }

    // Steering: xe/xe_gt_mcr.c:640-760.
    this.reg(0xfd0, "STEER_SEMAPHORE", 0, {
      bits: ONES,
      only: [1],
      read: () => {
        if (this.faults.semaphoreStuck || this.taken) return 0;
        this.taken = true;
        this.takenAt = m.now;
        if (m.interrupts)
          m.fail(
            "the steering semaphore is taken with interrupts on: GuC may have to wait for it long",
          );
        return 1;
      },
      write: () => {
        if (!this.taken)
          m.fail("the steering semaphore is given back by whom it isn't");
        if (this.selector < bit(31))
          m.fail(
            "the steering semaphore is given back, and writes still go to one copy only",
          );
        if (m.now - this.takenAt > 0.1)
          m.fail(
            `the steering semaphore was held ${(m.now - this.takenAt).toFixed(3)} ms`,
          );
        this.taken = false;
        return 0;
      },
    });
    this.reg(0xfd4, "MTL_MCR_SELECTOR", bit(31), {
      bits: ONES,
      write: (v) => {
        if (!this.taken) m.fail("steering is changed without its semaphore");
        if ((v & 0x7fffe0f0) !== 0)
          m.fail(`MTL_MCR_SELECTOR: ${hex(v)} has bits nobody knows`);
        this.selector = v;
      },
    });

    // Fuses: xe/xe_gt_topology.c, xe/xe_hw_engine.c:800.
    this.reg(0x9114, "XEHP_FUSE4", this.ccsMask << 16);
    this.reg(
      0x9118,
      "MIRROR_FUSE3",
      ((this.nodes << 16) | (this.banks << 4)) >>> 0,
    );
    this.reg(0x9120, "FUSE2", bit(2));
    this.reg(0x9134, "XELP_EU_ENABLE", 0xff);
    this.reg(0x913c, "XELP_GT_GEOMETRY_DSS_ENABLE", this.geometry);
    this.reg(0x9150, "XEHPC_GT_GEOMETRY_1", 0);
    this.reg(0x9154, "XEHPC_GT_GEOMETRY_2", 0);
    this.reg(0x9144, "XEHP_GT_COMPUTE_DSS_ENABLE", this.compute);
    this.reg(0x9148, "XEHPC_GT_COMPUTE_DSS_ENABLE_EXT", 0);
    this.reg(0x914c, "XE2_GT_COMPUTE_DSS_2", 0);
    // (38.4 MHz, and half of it for timestamps.)
    this.reg(0xd00, "RPM_CONFIG0", (2 << 3) | (2 << 1));
    this.reg(0xa008, "RPNSWREQ", 24 << 23);
    this.reg(0xa024, "RP_CONTROL", 0);

    this.reg(0x941c, "GDRST", 0, {
      bits: ONES,
      only: [1, 8],
      write: (v, old) => {
        if (old !== 0) m.fail("GDRST is written while a reset is under way");
        this.reset(v);
        if (this.faults.resetStuck) return;
        m.later(0.4, () => this.poke(0x941c, 0));
      },
    });

    // What compression's state is at: xe/xe_vram.c:137. In units of the nodes.
    const nodes = [...Array(16).keys()].filter(
      (n) => (this.nodes >>> n) & 1,
    ).length;
    const each = this.memory.ccs / nodes;
    if (each % 64 !== 0) throw new Error("these nodes don't divide it");
    this.reg(0x8800, "XE2_FLAT_CCS_BASE_RANGE_LOWER", (each % 2 ** 32) + 1);
    this.reg(
      0x8804,
      "XE2_FLAT_CCS_BASE_RANGE_UPPER",
      Math.floor(each / 2 ** 32),
    );

    // PAT: xe/xe_pat.c:23-27, 420-470; MOCS: xe/xe_mocs.c:700.
    // `kept`: the bits of it that there are. The real card's PAT_ATS reads 0x3
    // after Linux's 0xf: it has 1:0 only.
    const pat = (at, name, right, kept = ONES) =>
      this.reg(at, name, 0x3, {
        bits: ONES,
        read: (v) => (v & kept) >>> 0,
        write: (v, _old, all) => {
          if (v !== right)
            m.fail(`${name} is ${hex(v)}: Linux's is ${hex(right)}`);
          if (!all) m.fail(`${name} is written to one copy only`);
          this.patDone = this.pats.every(([a, r]) => this.peek(a) === r);
        },
      });
    this.pats = PAT_VALUES.map((v, i) => [
      i < 8 ? 0x4800 + i * 4 : 0x4848 + (i - 8) * 4,
      v,
    ]);
    this.pats.forEach(([at, v], i) => pat(at, `PAT_INDEX(${i})`, v));
    // (Those of Wa_16023588340: the last four aren't written. PAT_INDEX(31) would be at 48a4.)
    pat(0x47fc, "PAT_ATS", PAT_ATS_VALUE, 0x3);
    pat(0x4820, "PAT_PTA", PAT_PTA_VALUE);
    this.pats.push([0x47fc, PAT_ATS_VALUE], [0x4820, PAT_PTA_VALUE]);
    MOCS_VALUES.forEach((right, i) =>
      this.reg(0x4000 + i * 4, `GLOBAL_MOCS(${i})`, 0, {
        bits: ONES,
        write: (v) => {
          if (v !== right)
            m.fail(`GLOBAL_MOCS(${i}) is ${hex(v)}: Linux's is ${hex(right)}`);
        },
      }),
    );

    // Wa_16023588340: xe/xe_gt.c:115.
    this.reg(0x4194, "XE2_GAMREQSTRM_CTRL", 0x100, {
      bits: bit(6),
      write: (v) => this.memory.hostL2((v & bit(6)) !== 0),
    });
    this.reg(0xb1ac, "XEHPC_L3CLOS_MASK(3)", 0, { bits: ONES, only: [0xf] });
    let flushed = -Infinity;
    this.reg(0xb404, "XE2_GLOBAL_INVAL", 0, {
      bits: ONES,
      only: [1],
      write: (_v, old) => {
        // (Linux waits for 1 ms, and then the next may come: xe_device.c:1279.)
        if (old !== 0 && m.now - flushed < 1)
          m.fail("XE2_GLOBAL_INVAL is written while a flush is under way");
        flushed = m.now;
        if (this.faults.flushStuck) return;
        m.later(0.02, () => {
          this.memory.flush();
          this.poke(0xb404, 0);
        });
      },
    });

    // The GGTT's TLB without GuC: xe/xe_guc_tlb_inval.c (PVC_GUC_TLB_INV_DESC).
    // (In a steered range, and Linux writes them without steering all the same.)
    this.reg(0xcf80, "PVC_GUC_TLB_INV_DESC1", 0, {
      bits: ONES,
      only: [0x40],
      steered: false,
    });
    this.reg(0xcf7c, "PVC_GUC_TLB_INV_DESC0", 0, {
      steered: false,
      bits: ONES,
      only: [1],
      write: () => {
        if (this.peek(0xcf80) !== 0x40)
          m.fail(
            "PVC_GUC_TLB_INV_DESC0 is written, and DESC1 doesn't say all of it",
          );
        if (!this.memory.entriesThere)
          m.fail(
            "the GGTT's TLB is told, and entries written before aren't drained",
          );
        this.memory.forgetGgtt();
        return 0;
      },
    });

    // Workarounds and tuning. (What they were is a guess: some bits set that have to stay.)
    const setup = (at, name, bits, value = 0, o = {}) =>
      this.reg(at, name, value, { bits, ...o });
    setup(0x4148, "STATELESS_COMPRESSION_CTRL", 0xf, 0x13);
    setup(0x8828, "CCCHKNREG1", bit(18) + bit(23), bit(18) + bit(3));
    setup(0xb0c8, "LSN_VC_REG2", 0xfffff000, 0x43210abc);
    setup(0xb104, "L3SQCREG2", bit(20), 0x7);
    setup(0xb108, "L3SQCREG3", bit(28), 0x40);
    setup(0xb158, "XEHP_L3SQCREG5", 0x3ff, 0x1010);
    setup(0xe7c8, "LSC_CHICKEN_BIT_0", bit(13) + bit(26), 0x1);
    setup(0xe7cc, "LSC_CHICKEN_BIT_0_UDW", bit(8) + bit(12) + bit(15), 0x2);
    setup(0xe530, "RT_CTRL", bit(10), 0x4);
    const masked = { masked: true };
    setup(0xe194, "HALF_SLICE_CHICKEN7", bit(6), 0, masked);
    setup(0xe48c, "ROW_CHICKEN4", bit(9), 0, masked);
    setup(0xe49c, "ROW_CHICKEN3", bit(14), 0, masked);
    setup(0xe4c4, "TDL_TSL_CHICKEN", bit(6) + bit(12), 0, masked);
    setup(0xe4f0, "ROW_CHICKEN", bit(1), 0, masked);
    setup(0xe5f4, "TDL_CHICKEN", bit(5), 0, {
      masked: true,
      write: (v) => {
        if (v & bit(5) && !this.gapInGroups())
          m.fail(
            "TDL_CHICKEN: 18041344222 is for cards with a group of cores missing in the middle",
          );
      },
    });
    setup(0x14800, "RCU_MODE", 3, 0, masked);
    setup(0x14804, "CCS_MODE", 0xfff, 0, masked);

    for (const [name, e] of Object.entries(ENGINES)) this.engineRegs(name, e);
  }

  /** What each engine has: xe/regs/xe_engine_regs.h; what's written, xe/xe_hw_engine.c:340-460. */
  engineRegs(name, e) {
    const { m } = this;
    const reg = (off, what, v = 0, o = {}) =>
      this.reg(e.base + off, `${what}(${name})`, v, { needs: e.needs, ...o });
    for (const [off, what] of [
      [0x30, "RING_TAIL"],
      [0x34, "RING_HEAD"],
      [0x38, "RING_START"],
      [0x3c, "RING_CTL"],
      [0x5c, "RING_ACTHD_UDW"],
      [0x68, "RING_IPEHR"],
      [0x6c, "RING_INSTDONE"],
      [0x74, "RING_ACTHD"],
      [0xb0, "RING_EIR"],
      [0xb8, "RING_ESR"],
      [0x140, "RING_BBADDR"],
      [0x168, "RING_BBADDR_UDW"],
      [0x234, "RING_EXECLIST_STATUS_LO"],
      [0x238, "RING_EXECLIST_STATUS_HI"],
      [0x240, "RING_CURRENT_LRCA"],
    ])
      reg(off, what);
    reg(0x358, "RING_TIMESTAMP", 0, { read: () => this.timestamp() % 2 ** 32 });
    reg(0x35c, "RING_TIMESTAMP_UDW", 0, {
      read: () => Math.floor(this.timestamp() / 2 ** 32),
    });
    // adjust_idledly, xe_hw_engine.c:578: this in units of 640 ns, that of 8 ticks of the crystal (52.083 ns).
    reg(0x54, "RING_PWRCTX_MAXCNT", name === "bcs8" ? 0x40 : 0x20);
    reg(0x23c, "RING_IDLEDLY", bit(31) + 3, {
      bits: ONES,
      write: (v) => {
        const most = field(this.peek(e.base + 0x54), 19, 0) * 640;
        const ns = (field(v, 20, 0) * 8 * 52083) / 1000;
        if (v >= bit(31))
          m.fail(`RING_IDLEDLY(${name}) keeps bit 31 (16023105232)`);
        if (ns >= most)
          m.fail(
            `RING_IDLEDLY(${name}) is ${ns} ns: less than ${most} it should be (16023105232)`,
          );
        if (ns < 5000)
          m.fail(
            `RING_IDLEDLY(${name}) is ${ns} ns: 5000 at least (14025941587)`,
          );
      },
    });
    reg(0x50, "RING_PSMI_CTL", 0, { bits: bit(12), masked: true });
    reg(0xc4, "RING_CMD_CCTL", 0, { bits: 0x3f7e, masked: true });
    reg(0xd4, "CSFE_CHICKEN1", 0, {
      bits: bit(7) + bit(14) + bit(15),
      masked: true,
    });
    reg(0x29c, "GFX_MODE", 0, { bits: bit(3) + bit(13), masked: true });
    reg(0x98, "RING_HWSTAM", 0, { bits: ONES, only: [ONES] });
    reg(0xa8, "RING_IMR", ONES, { bits: 0 });
    reg(0x80, "RING_HWS_PGA", 0, {
      bits: ONES,
      write: (v) => {
        if (v % 4096 !== 0)
          m.fail(`RING_HWS_PGA(${name}) is ${hex(v)}: not a page`);
        this.memory.ggttRead(v, 4, `RING_HWS_PGA(${name})`);
      },
    });
    for (let i = 0; i < 12; i++)
      reg(0x4d0 + i * 4, `RING_FORCE_TO_NONPRIV(${i})`, 0, { bits: ONES });
  }
  /** 19.2 MHz since the machine began. */
  timestamp() {
    return Math.floor(this.m.now * 19200);
  }
  /** xe/xe_wa.c, match_not_... Wa_18041344222: a group with nothing between groups with something. */
  gapInGroups() {
    const groups = [];
    for (let g = 0; g < 8; g++)
      groups.push(field(this.geometry | this.compute, g * 4 + 3, g * 4) !== 0);
    const last = groups.lastIndexOf(true);
    return groups.indexOf(true) !== 0 || groups.slice(0, last).includes(false);
  }

  /** GDRST: 1 the whole GT, 8 GuC. What the GT's registers were is lost by the first, but forcewake, steering and WOPCM's split. */
  reset(what) {
    const keep = [
      0xa188, 0xa278, 0xdfc, 0xd84, 0xfd0, 0xfd4, 0x941c, 0xc050, 0xc340,
    ];
    if (what & 1) {
      for (const r of this.regs.values())
        if (r.gt && r.bits !== 0 && !keep.includes(r.at)) {
          r.value = r.reset;
          r.copies?.clear();
        }
      this.patDone = false;
      this.memory.hostL2(false);
      this.memory.forgetGgtt();
      this.memory.forget();
      this.engines.reset();
    }
    this.guc.reset((what & 1) !== 0);
  }
  /** What Linux would have set by the time an engine runs, and isn't: names. */
  notSetUp(name) {
    const out = [];
    const look = (at, bits, right) => {
      const v = this.peek(at);
      if (((v ^ right) & bits) >>> 0 !== 0)
        out.push(`${this.name(at)} is ${hex(v, 8)}`);
    };
    for (const [at, bits, v] of GT_SETUP) look(at, bits, v);
    for (const [at, bits, v] of RENDER_SETUP) look(at, bits, v);
    if (this.gapInGroups()) look(0xe5f4, bit(5), bit(5));
    for (const [at, v] of this.pats) look(at, ONES, v);
    MOCS_VALUES.forEach((v, i) => look(0x4000 + i * 4, ONES, v));
    look(0x4194, bit(6), bit(6));
    look(0xb1ac, 0xf, 0xf);
    const e = ENGINES[name];
    look(e.base + 0xd4, 0xc080, 0xc080);
    look(e.base + 0x50, bit(12), bit(12));
    // xe_tuning.c/xe_hw_engine.c:389: uncached, and a compute engine's reads from the L3.
    look(e.base + 0xc4, 0x3f7e, (3 << 8) | ((e.gucClass === 4 ? 4 : 3) << 1));
    look(e.base + 0x98, ONES, ONES);
    look(e.base + 0x29c, bit(3), bit(3));
    look(e.base + 0x23c, bit(31), 0);
    if (this.peek(e.base + 0x80) === 0)
      out.push(`${this.name(e.base + 0x80)} is 0`);
    if (e.gucClass === 4) {
      look(0x14800, 1, 1);
      // xe_gt_ccs_mode.c: slices of three bits; 7: nobody's.
      const mode = this.peek(0x14804);
      const mine = [0, 1, 2, 3].some(
        (s) => field(mode, s * 3 + 2, s * 3) === e.instance,
      );
      if (!mine) out.push(`CCS_MODE (${hex(mode)}) gives ${name} no slice`);
    }
    return out;
  }

  // -------------------------------------------------------------- interrupts

  /** xe/regs/xe_irq_regs.h, xe/xe_irq.c. */
  interrupts() {
    const { m } = this;
    const all = { bits: ONES };
    this.reg(0x190008, "DG1_MSTR_TILE_INTR", 0, {
      ...all,
      read: () => (this.masterOn ? bit(31) : 0) + (this.master() !== 0 ? 1 : 0),
      write: (v) => {
        this.masterOn = v >= bit(31);
        if (this.masterOn) this.signal();
      },
    });
    this.masterOn = false;
    this.ofDisplay = false;
    this.acked = 0;
    this.reg(0x190010, "GFX_MSTR_IRQ", 0, {
      ...all,
      read: () => this.master(),
      write: (v) => {
        if (field(v, 16, 16) === 1) this.ofDisplay = false;
        return 0;
      },
    });
    for (const bank of [0, 1]) {
      this.reg(0x190018 + bank * 4, `GT_INTR_DW(${bank})`, 0, {
        ...all,
        read: () =>
          [...this.pending[bank].keys()].reduce((v, b) => v + bit(b), 0),
        write: (v) => {
          for (const b of [...this.pending[bank].keys()])
            if (Math.floor(v / bit(b)) % 2 === 1) {
              if (!this.pending[bank].get(b).seen)
                m.fail(
                  `GT_INTR_DW(${bank})'s bit ${b} is cleared, and nobody asked whose it was`,
                );
              this.pending[bank].delete(b);
            }
          return 0;
        },
      });
      this.reg(0x190070 + bank * 4, `IIR_REG_SELECTOR(${bank})`, 0, {
        ...all,
        write: (v) => {
          const b = Math.log2(v);
          if (!Number.isInteger(b))
            m.fail(`IIR_REG_SELECTOR(${bank}) is ${hex(v)}: one bit`);
          const p = this.pending[bank].get(b);
          if (this.identity[bank] !== 0)
            m.fail(
              `IIR_REG_SELECTOR(${bank}) is written before the last identity was taken`,
            );
          if (p === undefined) return;
          m.later(0.003, () => {
            p.seen = true;
            this.identity[bank] =
              bit(31) + p.instance * bit(20) + p.irqClass * bit(16) + p.reasons;
          });
        },
      });
      this.reg(0x190060 + bank * 4, `INTR_IDENTITY_REG(${bank})`, 0, {
        ...all,
        read: () => this.identity[bank],
        write: (v) => {
          if (v < bit(31))
            m.fail(
              `INTR_IDENTITY_REG(${bank}) is written ${hex(v)}: what it was`,
            );
          this.identity[bank] = 0;
          return 0;
        },
      });
    }
    for (const [at, name, v] of [
      [0x190030, "RENDER_COPY_INTR_ENABLE", 0],
      [0x190034, "VCS_VECS_INTR_ENABLE", 0],
      [0x190038, "GUC_SG_INTR_ENABLE", 0],
      [0x19003c, "GPM_WGBOXPERF_INTR_ENABLE", 0],
      [0x190040, "CRYPTO_RSVD_INTR_ENABLE", 0],
      [0x190044, "GUNIT_GSC_INTR_ENABLE", 0],
      [0x190048, "CCS_RSVD_INTR_ENABLE", 0],
      [0x190090, "RCS0_RSVD_INTR_MASK", ONES],
      [0x1900a0, "BCS_RSVD_INTR_MASK", ONES],
      [0x1900a8, "VCS0_VCS1_INTR_MASK", ONES],
      [0x1900ac, "VCS2_VCS3_INTR_MASK", ONES],
      [0x1900d0, "VECS0_VECS1_INTR_MASK", ONES],
      [0x1900e4, "HECI2_RSVD_INTR_MASK", ONES],
      [0x1900e8, "GUC_SG_INTR_MASK", ONES],
      [0x1900ec, "GPM_WGBOXPERF_INTR_MASK", ONES],
      [0x1900f0, "CRYPTO_RSVD_INTR_MASK", ONES],
      [0x1900f4, "GUNIT_GSC_INTR_MASK", ONES],
      [0x190100, "CCS0_CCS1_INTR_MASK", ONES],
      [0x190104, "CCS2_CCS3_INTR_MASK", ONES],
      [0x19011c, "XEHPC_BCS7_BCS8_INTR_MASK", ONES],
    ])
      this.reg(at, name, v, all);
    for (const [base, unit] of [
      [0x444e0, "PCU"],
      [0x444f0, "GU_MISC"],
    ]) {
      // (Linux writes no ISR: mask_and_disable(), xe_irq.c:60.)
      this.reg(base, `${unit}_ISR`, 0);
      this.reg(base + 4, `${unit}_IMR`, ONES, all);
      this.reg(base + 8, `${unit}_IIR`, 0, { ...all, write: () => 0 });
      this.reg(base + 12, `${unit}_IER`, 0, all);
    }
  }
  master() {
    let v = 0;
    if (this.pending[0].size > 0) v += 1;
    if (this.pending[1].size > 0) v += 2;
    if (this.ofDisplay) v += bit(16);
    const e = this.faults.errors;
    if (e?.correctable !== undefined) v += bit(26);
    if (e?.nonfatal !== undefined) v += bit(27);
    if (e?.fatal !== undefined) v += bit(28);
    return v;
  }
  /** An engine ("rcs0"), or "guc", has `reasons`: they count if they're let. */
  raise(who, reasons) {
    const e = ENGINES[who];
    // Which half of which registers: xe_irq.c:180-215, xe_guc.c guc_enable_irq.
    const [enable, mask] = {
      rcs0: [
        [0x190030, 1],
        [0x190090, 1],
      ],
      bcs0: [
        [0x190030, 0],
        [0x1900a0, 1],
      ],
      bcs8: [
        [0x190030, 0],
        [0x19011c, 0],
      ],
      ccs0: [
        [0x190048, 1],
        [0x190100, 1],
      ],
      ccs1: [
        [0x190048, 1],
        [0x190100, 0],
      ],
      guc: [
        [0x190038, 1],
        [0x1900e8, 1],
      ],
    }[who];
    const half = ([at, upper]) =>
      upper ? this.peek(at) >>> 16 : this.peek(at) & 0xffff;
    const let_ = reasons & half(enable) & ~half(mask);
    if (let_ === 0) return;
    const b = who === "guc" ? 25 : e.irqBit;
    const p = this.pending[0].get(b);
    if (p !== undefined) p.reasons |= let_;
    else
      this.pending[0].set(b, {
        irqClass: who === "guc" ? 4 : e.irqClass,
        instance: who === "guc" ? 0 : e.instance,
        reasons: let_,
        seen: false,
      });
    this.signal();
  }
  /** An MSI, if there's something and all that's between lets it through. */
  signal() {
    if (
      !this.masterOn ||
      this.master() % bit(17) === 0 ||
      this.faults.noInterrupts
    )
      return;
    this.send();
  }
  send() {
    if (!this.msi) return;
    if (!this.busMaster()) return;
    this.interruptsSent++;
    this.m.messages++;
  }
  /** The display has something (display.mjs). */
  displays() {
    this.ofDisplay = true;
    this.signal();
  }

  // --------------------------------------------------------------------- PCI

  busMaster() {
    return (
      (this.command & 4) !== 0 &&
      this.bridges.every((b) => (b.command & 4) !== 0)
    );
  }
  /** Whether the card reaches the machine's memory. */
  mayMaster(who, phys) {
    if (this.busMaster()) return true;
    this.m.fail(
      `${who} reaches for the machine's memory at ${hex(phys)}, and it or a bridge above it isn't a bus master`,
    );
    return false;
  }
  /** Configuration space: the header, power management (D0), PCI Express, and MSI. */
  config(at, width) {
    if (this.isGone || this.m.now >= this.faults.goneAt)
      return ONES >>> (32 - width);
    const words = {
      0x00: 0xe20b8086,
      0x04: 0x00100000 + this.command,
      0x08: 0x03000000,
      0x10: this.bar0 + 0x4,
      0x14: 0,
      0x18: (this.bar2 % 2 ** 32) + 0xc,
      0x1c: Math.floor(this.bar2 / 2 ** 32),
      0x2c: 0x60201849,
      0x34: 0x40,
      0x40: 0x0002ac10,
      0x44: 0,
      0xac: (this.msi ? 0x01810000 : 0x01800000) + 0xd005,
      0xd0: 0x00030001,
      0xd4: this.powerState ?? 0,
    };
    const v = words[at - (at % 4)];
    if (v === undefined) {
      this.m.fail(`configuration space is read at ${hex(at)}`);
      return 0;
    }
    return Math.floor((v >>> 0) / 2 ** ((at % 4) * 8)) % 2 ** width;
  }
  configWrite(at, width, v) {
    if (this.isGone) return;
    if (at !== 4 || width !== 16)
      return this.m.fail(
        `configuration space is written at ${hex(at)}, ${width} bits: ${hex(v)}`,
      );
    const changed = (this.command ^ v) & 0xffff;
    if (changed & ~0x0404)
      this.m.fail(
        `the command register goes from ${hex(this.command)} to ${hex(v)}`,
      );
    this.command = v;
  }
}
export { whole };
