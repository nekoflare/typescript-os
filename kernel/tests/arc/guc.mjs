// The simulated card's GuC: a boot ROM that checks what it's given, a kernel
// that reads its parameters and its ADS and refuses what's wrong, messages
// by registers and by rings, and contexts that it hands to the engines
// (engines.mjs): by priority, a while each, taken off by force if they don't
// let go. After Linux's side of all that (v7.3's xe/abi/, xe/xe_guc*.c); how
// GuC does it inside, and how long it takes, are guesses.
//
// It says what's wrong as the real one would (a status, an error), and
// fails at once besides, with why.
import { createHash } from "crypto";
import { hex, whole } from "./machine.mjs";
import { ENGINES, ONES, field } from "./card.mjs";

const bit = (n) => 2 ** n;
const PAGE = 4096;
const WHO = "GuC";
export const GUC_FILE = "bmg_guc_70.bin";

/** A file as GuC's are made (xe/abi/uc_fw_abi.h): the CSS header, code, a key. The key says what the code's hash is, which is what this ROM checks: nobody can sign for the real one. */
export function makeFirmware(o = {}) {
  const ucode = o.ucode ?? 0x5d700;
  const key = 96;
  const b = new Uint8Array(128 + ucode + key * 4 + 96 * 4 + 4);
  const w = new Uint32Array(b.buffer);
  for (let i = 32; i < 32 + ucode / 4; i++) w[i] = Math.imul(i, 0x9e3779b1);
  // Header, all, key, modulus and exponent, in words; the versions.
  w[0] = 6;
  w[1] = 32 + key + 96 + 1;
  w[6] = w[1] + ucode / 4;
  w[7] = key;
  w[8] = 96;
  w[9] = 1;
  w[16] = o.version ?? (70 << 16) | (72 << 8) | 1;
  w[17] = o.submission ?? (1 << 16) | (38 << 8) | 1;
  w[30] = o.privateData ?? 0x901000;
  b.set(
    createHash("sha256")
      .update(b.subarray(0, 128 + ucode))
      .digest(),
    128 + ucode,
  );
  return b;
}

/** Of struct guc_ads and what follows (xe/xe_guc_fwif.h, xe/xe_guc_ads.c __guc_ads_blob): byte offsets. */
const ADS = {
  registers: 0,
  policies: 4100,
  systemInfo: 4104,
  goldens: 4116,
  goldenSizes: 4180,
  privateData: 4244,
  faults: 4248,
  captureInstance: 4252,
  captureClass: 4380,
  captureGlobal: 4508,
  keys: 4516,
  bytes: 4572,
};
/** Its engines' state, less the status page and the ring's own 96 words (xe_lrc.c:93, xe_guc_ads.c:460): by GuC's class. */
const GOLDEN_BYTES = { 0: 3 * PAGE - 384, 3: PAGE - 384, 4: 2 * PAGE - 384 };

/** The hardware's table, [key, values], as the real card's GuC 70.72.1 gives it. 1: the most slices, 70: the most cores in all. */
// prettier-ignore
const TABLE = [
  [1, [5]],
  [70, [20]],
  [71, [8]],
  [4, [2]],
  [63, [1]],
  [64, [768]],
  [10, [2]],
  [11, [4]],
  [12, [1]],
  [13, [1075908608]],
  [73, [160]],
  [15, [8]],
  [16, [546]],
  [17, [312]],
  [18, [336]],
  [19, [546]],
  [21, [96]],
  [66, [16]],
  [23, [1]],
  [24, [2]],
  [25, [2]],
  [26, [2]],
  [27, [1]],
  [81, [1]],
  [68, [768]],
  [29, [64]],
  [30, [5888]],
  [31, [0]],
  [32, [0]],
  [33, [0]],
  [34, [1548]],
  [35, [2]],
  [36, [1952]],
  [37, [50]],
  [38, [4480]],
  [77, [0]],
  [78, [1548]],
  [79, [4]],
  [80, [1952]],
  [39, [32768]],
  [41, [8192]],
  [42, [64]],
  [44, [192]],
  [45, [324]],
  [46, [2048]],
  [47, [127]],
  [59, [0]],
  [60, [26]],
];

/** Errors it answers with: xe/abi/guc_errors_abi.h. */
const E = {
  unknownAction: 0x30,
  parameter: 0x60,
  contextId: 0x61,
  ggtt: 0x80,
  notRegistered: 0x100,
  registered: 0x101,
  size: 0x102,
  malformedKey: 0x103,
  unknownKey: 0x105,
};

export class Guc {
  constructor(card) {
    this.card = card;
    this.m = card.m;
    this.generation = 0;
    this.running = false;
    this.loads = 0;
    /** What was heard, each an array of words, the first the action. */
    this.heard = [];
    this.contexts = new Map();
    this.table = Uint32Array.from(
      TABLE.flatMap(([k, v]) => [
        k,
        v.length,
        // (The most cores there might be, by the slices: how many a group has.)
        ...(k === 70 ? [5 * this.card.coresAGroup] : v),
      ]),
    );
    this.registers();
    this.forget();
  }
  get memory() {
    return this.card.memory;
  }
  reg(at, name, v, o = {}) {
    return this.card.reg(at, name, v, { bits: ONES, ...o });
  }
  get(at) {
    return this.card.regs.get(at).value;
  }
  forget() {
    this.running = false;
    this.to = this.from = null;
    this.config = new Map();
    this.ads = null;
    this.slpc = null;
    this.optIns = new Set();
    this.share = null;
    for (const c of this.contexts.values()) this.unpin(c);
    this.contexts.clear();
  }
  /** Later, unless it was reset by then. */
  later(ms, f) {
    const g = this.generation;
    return this.m.later(ms, () => {
      if (g === this.generation && !this.card.isGone) f();
    });
  }

  // ------------------------------------------------------------- registers

  /** xe/regs/xe_guc_regs.h. */
  registers() {
    const { m, card } = this;
    this.reg(0xc000, "GUC_STATUS", 1, { bits: 0 });
    this.reg(0xc010, "BOOT_HASH_CHK", 0, { bits: 0 });
    this.reg(0xc014, "GUC_HEADER_INFO", 0, { bits: 0 });
    // Each can be written once, until the power's off (xe/xe_wopcm.c).
    const once = (name) => ({
      write: (v, old) => {
        if (old & 1) {
          m.fail(`${name} is written, and it's locked`);
          return old;
        }
        return (v | 1) >>> 0;
      },
    });
    this.reg(0xc050, "GUC_WOPCM_SIZE", 0, once("GUC_WOPCM_SIZE"));
    this.reg(0xc340, "DMA_GUC_WOPCM_OFFSET", 0, once("DMA_GUC_WOPCM_OFFSET"));
    this.reg(0xc064, "GUC_SHIM_CONTROL", 0);
    for (let i = 0; i < 16; i++)
      this.reg(0xc180 + i * 4, `SOFT_SCRATCH(${i})`, 0);
    this.reg(0xc200, "UOS_RSA_SCRATCH(0)", 0);
    this.reg(0xc300, "DMA_ADDR_0_LOW", 0);
    this.reg(0xc304, "DMA_ADDR_0_HIGH", 0);
    this.reg(0xc308, "DMA_ADDR_1_LOW", 0);
    this.reg(0xc30c, "DMA_ADDR_1_HIGH", 0);
    this.reg(0xc310, "DMA_COPY_SIZE", 0);
    this.reg(0xc314, "DMA_CTRL", 0, {
      bits: 0x11,
      masked: true,
      write: (v, old) => {
        if ((v & 1) !== 0 && (old & 1) === 0) this.load(v);
        else if ((v & 1) === 0 && (old & 1) !== 0)
          m.fail("GuC's DMA is called off in the middle");
      },
    });
    // (All masked but what the GT's own power management needs: a guess.)
    this.reg(0xa168, "PMINTRMSK", ONES, { bits: bit(9) });
    this.reg(0x13816c, "GT_PM_CONFIG", 0, { only: [1] });
    this.reg(0x1901f0, "GUC_HOST_INTERRUPT", 0, {
      only: [0],
      write: () => {
        if (this.running) this.later(0.005, () => this.look());
        else m.fail("GuC is told to look, and doesn't run");
        return 0;
      },
    });
    for (let i = 0; i < 4; i++)
      this.reg(0x190240 + i * 4, `VF_SW_FLAG(${i})`, 0);
    this.ready = () => card.faults;
  }

  reset(whole_) {
    this.generation++;
    this.forget();
    this.card.engines.stopAll();
    this.card.poke(0xc314, 0);
    this.m.later(0.3, () => {
      if (!this.running) this.card.poke(0xc000, 1);
    });
    if (whole_) this.card.poke(0xc000, 1);
    else this.card.poke(0xc000, this.get(0xc000) & ~1);
  }

  // --------------------------------------------------------------- the ROM

  status(rom, kernel, more = 0) {
    this.card.poke(0xc000, more + kernel * 256 + rom * 2);
  }
  /** xe/xe_uc_fw.c:865, xe/xe_guc.c:1019-1060. */
  load(control) {
    const { m, card, memory } = this;
    const wrong = (why) => m.fail(`GuC is loaded, and ${why}`);
    const is = (at, right, why) => {
      if (this.get(at) !== right)
        wrong(`${why} (${card.name(at)} is ${hex(this.get(at))})`);
    };
    this.loads++;
    this.generation++;
    if ((this.get(0xc000) & 1) === 0) wrong("it isn't in reset");
    if ((control & 0x10) === 0)
      wrong("DMA_CTRL doesn't say it's GuC's kernel (bit 4)");
    is(0xc304, 0x80000, "the source isn't the GGTT");
    is(0xc30c, 0x70000, "it doesn't go to WOPCM");
    is(0xc308, 0x2000, "it doesn't go to 2000 there");
    is(0xc064, 0x03008602, "the caches aren't as Linux has them");
    is(0x13816c, 1, "doorbells are off");
    if ((this.get(0xa168) & bit(9)) !== 0) wrong("ARAT's interrupt is masked");

    const f = card.faults;
    if (f.dmaStuck) return;
    const size = this.get(0xc310);
    const code = memory.ggttRead(
      this.get(0xc300),
      Math.min(size, 0x800000),
      WHO,
    );
    const header = new Uint32Array(code.slice(0, 128).buffer);
    const keyBytes = header[7] * 4;
    const ucode = (header[6] - header[1]) * 4;
    this.later(0.4, () => {
      card.poke(0xc314, this.get(0xc314) & ~1);
      this.status(0x1a, 0);
    });
    const end = (rom) => this.later(1, () => this.status(rom, 0, bit(30)));

    // WOPCM: xe/xe_wopcm.c __check_layout.
    const [base, room] = [this.get(0xc340), this.get(0xc050)];
    const [from, bytes] = [base - (base % 0x4000), room - (room % PAGE)];
    if (
      (base & 1) === 0 ||
      (room & 1) === 0 ||
      from < 0x4000 ||
      from + bytes > 0x800000 - 0x9000 ||
      bytes < size + 0x6000
    ) {
      wrong(
        `WOPCM's parts make no sense: ${hex(from)}+${hex(bytes)} for ${hex(size)}`,
      );
      return end(0x74);
    }
    if (header[0] !== 6 || size !== 128 + ucode) {
      wrong(
        `what's moved isn't its header and code (${size} bytes, of ${128 + ucode})`,
      );
      return end(0x13);
    }
    // The signature: that of the file that's really Intel's, or this one's own (makeFirmware).
    const key = memory.ggttRead(this.get(0xc200), keyBytes, WHO);
    const real = this.genuine ?? m.files[GUC_FILE];
    const signed =
      real !== undefined &&
      Buffer.compare(code, real.subarray(0, size)) === 0 &&
      Buffer.compare(key, real.subarray(size, size + keyBytes)) === 0;
    if (!signed) return end(0x50);
    const refuses = f.gucRefuses;
    if (refuses?.bootrom !== undefined) return end(refuses.bootrom);

    this.header = header;
    this.later(1, () => this.status(0x76, 1));
    this.later(3, () => this.status(0x76, 0x05));
    this.later(9, () => {
      if (refuses?.kernel !== undefined) {
        if (refuses.kernel === 0x70) card.poke(0xc1b4, 0xabcde);
        return this.status(0x76, refuses.kernel, bit(31));
      }
      const error = this.start();
      if (error !== 0) return this.status(0x76, error, bit(31));
      this.running = true;
      this.status(0x76, 0xf0, bit(31) + bit(16));
    });
  }

  // ------------------------------------------------------------- its kernel

  /** Its 14 parameters (xe/xe_guc_fwif.h GUC_CTL_*, xe/xe_guc.c:80-330), and the ADS: 0, or the status it ends with. */
  start() {
    const { m, memory, card } = this;
    const p = Array.from({ length: 14 }, (_, i) => this.get(0xc184 + i * 4));
    let error = 0;
    const wrong = (why, code = 0x71) => {
      m.fail(`GuC's data: ${why}`);
      error ||= code;
    };
    const [log, wa, features, debug, ads, device] = p;
    // LOG: 0 it's there; 5:4, 9:6 and 11:10 the parts' sizes, less 1, in pages or (2, 3) MiB.
    if ((log & 1) === 0) wrong("it has no log");
    const parts = [
      (field(log, 5, 4) + 1) * PAGE * (log & 8 ? 256 : 1),
      (field(log, 9, 6) + 1) * PAGE * (log & 8 ? 256 : 1),
      (field(log, 11, 10) + 1) * PAGE * (log & 4 ? 256 : 1),
    ];
    this.log = {
      at: log - (log % PAGE),
      bytes: PAGE + parts[0] + parts[1] + parts[2],
    };
    memory.ggttRead(this.log.at + this.log.bytes - 4, 4, "GuC (its log)");
    if ((features & ~0x14) !== 0) wrong(`features ${hex(features)}`, 0x76);
    if ((debug & ~0x43) !== 0) wrong(`debug flags ${hex(debug)}`);
    if (device >>> 16 !== 0xe20b)
      wrong(`the device's ID is ${hex(device >>> 16)}`, 0x02);
    p.slice(6).forEach(
      (v, i) =>
        v !== 0 && wrong(`parameter ${i + 6} is ${hex(v)}, and should be 0`),
    );
    if ((wa & ~0x800) !== 0) wrong(`workarounds ${hex(wa)}`);
    if ((ads & 1) !== 0 || ads === 0) {
      wrong(`its ADS is at ${hex(ads)}`);
      return error;
    }
    this.features = features;
    this.workarounds = wa;
    const base = Math.floor(ads / 2) * PAGE;
    const w = memory.ggttWords(base, ADS.bytes / 4, WHO);
    const u = (at) => w[at / 4];
    const need = (at, n, what) => {
      if (at === 0 || at % 4 !== 0) {
        wrong(`${what} is at ${hex(at)}`);
        return null;
      }
      return memory.ggttWords(at, n, `GuC (${what})`);
    };

    const policies = need(u(ADS.policies), 20, "the policies");
    // dpc_promote_time, is_valid, max_num_work_items, global_flags: after 16 queues' depths.
    if (
      policies !== null &&
      (policies[17] !== 1 || policies[18] !== 15 || policies[16] !== 500000)
    )
      wrong(`its policies are ${[...policies.slice(16)]}`);
    const info = need(u(ADS.systemInfo), 160, "the system's description");
    if (info === null) return error;
    const mapping = new Uint8Array(info.slice(0, 128).buffer);
    const enabled = info.subarray(128, 144);
    const list = [];
    for (let c = 0; c < 16; c++)
      for (let l = 0; l < 32; l++) {
        const instance = mapping[c * 32 + l];
        if (instance === 32) continue;
        const e = Object.entries(ENGINES).find(
          ([, e]) => e.gucClass === c && e.instance === instance,
        );
        if (
          e === undefined ||
          (e[1].gucClass === 4 && !((card.ccsMask >>> instance) & 1))
        )
          wrong(`it's told of an engine ${c}:${instance}, which isn't there`);
        else if (!((enabled[c] >>> instance) & 1))
          wrong(`engine ${e[0]} isn't enabled`);
        else list.push({ name: e[0], info: e[1], logical: l });
      }

    // Its own memory: zeroed, and all of it there.
    const privateData = u(ADS.privateData);
    const bytes = this.header[30];
    if (privateData === 0 || privateData % PAGE !== 0)
      wrong(`its private data is at ${hex(privateData)}`);
    else {
      if (
        Buffer.compare(
          memory.ggttRead(privateData, bytes, WHO),
          new Uint8Array(bytes),
        ) !== 0
      )
        wrong("its private data isn't zeroed");
      memory.ggttWrite(privateData, new Uint8Array(bytes).fill(0xee), WHO);
    }

    // What it keeps of each engine: {offset, value, flags, mask}.
    const kept = new Map();
    /** Of each steered register, the copy it's kept from. */
    const copies = new Map();
    for (const e of list) {
      const at = ADS.registers + (e.info.gucClass * 32 + e.info.instance) * 8;
      const [address, count] = [u(at), u(at + 4)];
      if (count > 0xffff) wrong(`${e.name}'s list has ${count} registers`);
      const words =
        count === 0
          ? new Uint32Array(0)
          : need(address, count * 4, `${e.name}'s registers`);
      const regs = [];
      for (let i = 0; i < count && words !== null; i++) {
        const [offset, , flags] = words.subarray(i * 4);
        const r = card.regs.get(offset);
        if (
          r === undefined ||
          !r.gt ||
          (r.bits === 0 && r.name !== `RING_IMR(${e.name})`)
        ) {
          wrong(
            `${e.name}'s list has ${hex(offset)}, which it may not keep`,
            0x74,
          );
          continue;
        }
        if (((flags & 1) !== 0) !== r.masked)
          wrong(
            `${r.name} is${r.masked ? "" : "n't"} masked, and the list says otherwise`,
            0x74,
          );
        const steered = r.copies !== null;
        if (((flags & 2) !== 0) !== steered)
          wrong(
            `${r.name} is${steered ? "" : "n't"} steered, and the list says otherwise`,
            0x74,
          );
        else if (
          steered &&
          !card
            .copies(r)
            .includes(`${field(flags, 16, 12)},${field(flags, 23, 20)}`)
        )
          wrong(
            `${r.name} is kept from copy ${field(flags, 16, 12)},${field(flags, 23, 20)}, which isn't there`,
            0x74,
          );
        if (regs.includes(offset))
          wrong(`${r.name} is in ${e.name}'s list twice`, 0x74);
        regs.push(offset);
        if (steered)
          copies.set(offset, `${field(flags, 16, 12)},${field(flags, 23, 20)}`);
      }
      kept.set(e.name, regs);
    }

    // First contexts: where they'll be. Zeroes until there are any.
    const goldens = new Map();
    for (const c of new Set(list.map((e) => e.info.gucClass))) {
      const [address, size] = [
        u(ADS.goldens + c * 4),
        u(ADS.goldenSizes + c * 4),
      ];
      if (size !== GOLDEN_BYTES[c])
        wrong(
          `class ${c}'s first context has ${size} bytes: ${GOLDEN_BYTES[c]}`,
        );
      need(address, 1, `class ${c}'s first context`);
      if (address % PAGE !== 0)
        wrong(`class ${c}'s first context is at ${hex(address)}`);
      goldens.set(c, address);
    }

    // Workarounds by key (xe/xe_guc_ads.c:328): {key:16, words:16}, and those words.
    const [keysAt, keysUpper, keysBytes] = [
      u(ADS.keys),
      u(ADS.keys + 4),
      u(ADS.keys + 8),
    ];
    if (keysBytes > 0) {
      if (keysUpper !== 0) wrong("the workarounds' keys are above 4 GiB", 0x75);
      const k = memory.ggttWords(keysAt, keysBytes / 4, WHO);
      this.keys = [];
      for (let i = 0; i < k.length; i += 1 + (k[i] & 0xffff)) {
        if (
          ![0x9005, 0x9007, 0x9009, 0x900b].includes(k[i] >>> 16) ||
          (k[i] & 0xffff) !== 0
        )
          wrong(`a workaround's key ${hex(k[i])}`, 0x75);
        this.keys.push(k[i] >>> 16);
      }
      // (Those xe has for 20.01, all of them.)
      if (list.length > 0 && this.keys.length !== 4)
        wrong(`${this.keys.length} workarounds' keys`, 0x75);
    } else if (list.length > 0) wrong("no workarounds' keys", 0x75);

    if (list.length > 0) {
      for (const [at, n] of [
        [ADS.captureInstance, 2],
        [ADS.captureClass, 2],
      ])
        for (let o = 0; o < n; o++)
          for (let c = 0; c < 6; c++)
            need(u(at + (o * 16 + c) * 4), 1, "a capture list");
      for (let o = 0; o < 2; o++)
        need(u(ADS.captureGlobal + o * 4), 1, "a global capture list");
      const q = need(u(ADS.faults), 32, "the page faults' queues");
      if (q !== null) {
        if (q[0] !== ONES || q[1] !== ONES)
          wrong("page faults have a time limit");
        for (let i = 0; i < 3; i++) {
          const [lo, hi, ggtt, size] = q.subarray(8 + i * 8);
          const p = memory.ggtt(Math.floor(ggtt / PAGE), WHO);
          if (
            size !== 65536 ||
            p === null ||
            p.system ||
            p.at !== whole(lo, hi)
          )
            wrong(`page faults' queue ${i} isn't at both its addresses`);
        }
      }
    }
    this.ads = { list, kept, copies, goldens };
    return error;
  }

  // ----------------------------------------------------------- it looks

  look() {
    if (!this.running) return;
    const w = [0, 4, 8, 12].map((o) => this.get(0x190240 + o));
    if (w[0] !== 0 && w[0] < bit(31)) {
      if (this.card.faults.gucDeaf) return;
      return this.later(0.03, () => this.byRegisters(w));
    }
    if (this.to !== null) this.readRing();
  }
  answer(words) {
    [0, 1, 2, 3].forEach(
      (i) => i < words.length && this.card.poke(0x190240 + i * 4, words[i]),
    );
    this.card.raise("guc", bit(15));
  }
  /** xe/abi/guc_messages_abi.h: origin 31, type 30:28 (3 busy, 5 retry, 6 failure, 7 success). */
  byRegisters(w) {
    const f = this.card.faults;
    const reply = (type, v, ...rest) =>
      this.answer([bit(31) + type * bit(28) + v, ...rest]);
    const ok = (v = 0, ...rest) => reply(7, v, ...rest);
    if (f.gucRetry > 0) {
      f.gucRetry--;
      return reply(5, 1);
    }
    if (f.gucBusy > 0) {
      f.gucBusy--;
      reply(3, 0);
      return this.later(80, () => this.byRegisters(w));
    }
    if (field(w[0], 30, 28) !== 0)
      this.m.fail(`GuC is asked ${hex(w[0])} by registers: not a request`);
    const action = w[0] & 0xffff;
    this.heard.push([action, ...w.slice(1)]);
    if (f.ctFails?.action === action) return reply(6, f.ctFails.error);
    switch (action) {
      case 0x4100: {
        // GET_HWCONFIG: xe/abi/guc_actions_abi.h, xe/xe_guc_hwconfig.c.
        const bytes = this.table.length * 4;
        if (w[1] === 0 && w[2] === 0 && w[3] === 0) return ok(bytes);
        if (w[3] < bytes) return reply(6, E.size);
        if (w[2] !== 0 || w[1] % 4 !== 0) return reply(6, E.ggtt);
        this.memory.ggttWriteWords(w[1], this.table, WHO);
        return ok(0);
      }
      case 0x508: {
        // SELF_CFG: a key, how many words, and those. 0 is the answer to a key it doesn't know.
        const [key, n] = [w[1] >>> 16, w[1] & 0xffff];
        const words = {
          0x902: 2,
          0x903: 2,
          0x904: 1,
          0x905: 2,
          0x906: 2,
          0x907: 1,
        }[key];
        if (words === undefined) {
          this.m.fail(`GuC is told a key ${hex(key)}`);
          return ok(0);
        }
        if (n !== words) return reply(6, E.malformedKey);
        this.config.set(key, whole(w[2], n === 2 ? w[3] : 0));
        return ok(1);
      }
      case 0x4509: {
        if (w[1] !== 1) {
          this.to = this.from = null;
          return ok(0);
        }
        const c = (k) => this.config.get(k);
        const ring = (at, state, size, who) => {
          if ([at, state, size].includes(undefined))
            return void this.m.fail(`the ring ${who} isn't described`);
          if (at % PAGE !== 0 || size % PAGE !== 0 || size > 0x400000)
            this.m.fail(`the ring ${who} is ${size} bytes at ${hex(at)}`);
          return { at, state, words: size / 4 };
        };
        this.to = ring(c(0x902), c(0x903), c(0x904), "to GuC");
        this.from = ring(c(0x905), c(0x906), c(0x907), "from GuC");
        if (!this.to || !this.from) return reply(6, E.parameter);
        // Both empty.
        for (const r of [this.to, this.from]) {
          const d = this.memory.ggttWords(r.state, 3, WHO);
          if (d.some((v) => v !== 0))
            this.m.fail(`a ring's state is ${[...d]} as it's turned on`);
          r.head = r.tail = 0;
        }
        return ok(0);
      }
      default:
        this.m.fail(
          `GuC is asked ${w.map((v) => hex(v)).join(" ")} by registers`,
        );
        return reply(6, E.unknownAction);
    }
  }

  // ------------------------------------------------------------- the rings

  /** xe/xe_guc_ct.c h2g_write. */
  readRing() {
    const f = this.card.faults;
    if (f.ctStuck || this.to === null) return;
    const { to, memory, m } = this;
    if (f.ctBroken) {
      memory.ggttWriteWords(to.state + 8, [f.ctBroken], WHO);
      memory.ggttWriteWords(this.from.state + 8, [f.ctBroken], WHO);
      return void this.card.raise("guc", bit(15));
    }
    const [head, tail] = this.state(to.state, 3);
    if (head !== to.head)
      m.fail(
        `the head of the ring to GuC is ${head}, and GuC left it at ${to.head}`,
      );
    if (tail >= to.words)
      return m.fail(`the tail of the ring to GuC is ${tail}`);
    const messages = [];
    while (to.head !== tail) {
      const [first] = memory.ggttWords(to.at + to.head * 4, 1, WHO);
      if (first === 0) {
        to.head = (to.head + 1) % to.words;
        continue;
      }
      const n = first & 0xff;
      if ((first & 0xff00) !== 0 || n === 0)
        return m.fail(`a message to GuC begins with ${hex(first)}`);
      if (to.head + n + 1 > to.words)
        return m.fail("a message to GuC wraps round the ring's end");
      if ((tail - to.head + to.words) % to.words < n + 1)
        return m.fail("a message to GuC is longer than its ring says");
      messages.push([
        first >>> 16,
        [...memory.ggttWords(to.at + (to.head + 1) * 4, n, WHO)],
      ]);
      to.head = (to.head + n + 1) % to.words;
    }
    memory.ggttWriteWords(to.state, [to.head], WHO);
    for (const [fence, w] of messages) this.message(fence, w);
  }
  /** A ring's state as it got here. What the CPU has written since, and will post, isn't wrong. */
  state(at, n) {
    const p = this.memory.ggtt(Math.floor(at / PAGE), WHO);
    if (p === null) return new Uint32Array(n);
    const from = p.at + (at % PAGE);
    return new Uint32Array(this.memory.gpu.slice(from, from + n * 4).buffer);
  }
  /** Words into the ring to the host, which may wrap. */
  say(fence, words) {
    const { from, memory, m } = this;
    if (from === null) return;
    const [head] = this.state(from.state, 1);
    const free = (head - from.tail - 1 + from.words) % from.words;
    if (words.length + 1 > free)
      return m.fail("GuC has no room for what it has to say");
    for (const v of [fence * 65536 + words.length, ...words]) {
      memory.ggttWriteWords(from.at + from.tail * 4, [v >>> 0], WHO);
      from.tail = (from.tail + 1) % from.words;
    }
    memory.ggttWriteWords(from.state + 4, [from.tail], WHO);
    this.card.raise("guc", bit(15));
  }
  /** An event: type 1, from GuC. */
  news(action, ...words) {
    if (this.card.faults.ctLost?.action === action) return;
    this.later(this.card.faults.ctLate, () =>
      this.say(0, [bit(31) + bit(28) + action, ...words]),
    );
  }

  message(fence, w) {
    const { m } = this;
    const f = this.card.faults;
    const type = w[0] >>> 28;
    const action = w[0] & 0xffff;
    this.heard.push([action, ...w.slice(1)]);
    if (type !== 0 && type !== 2)
      return m.fail(`a message to GuC of type ${type}`);
    const reply = (v) => this.later(f.ctLate, () => this.say(fence, [v]));
    const ok = (v = 0) =>
      void (
        type === 0 &&
        f.ctLost?.action !== action &&
        reply(bit(31) + 7 * bit(28) + v)
      );
    /** Refused, and it's the driver's fault. */
    const no = (error, why) => {
      m.fail(`GuC refuses ${w.map((v) => hex(v)).join(" ")}: ${why}`);
      reply(bit(31) + 6 * bit(28) + error);
    };
    if (f.ctFails?.action === action)
      return reply(bit(31) + 6 * bit(28) + f.ctFails.error);
    const words = (n) => {
      if (w.length === n) return true;
      no(E.parameter, `${w.length} words, of ${n}`);
      return false;
    };
    const context = () => {
      const c = this.contexts.get(w[1]);
      if (c === undefined)
        no(E.notRegistered, `context ${w[1]} isn't registered`);
      return c;
    };
    switch (action) {
      case 0x550e: {
        // Opt-in: xe/abi/guc_klvs_abi.h 0x4001, 0x4003.
        const k = this.memory.ggttWords(w[1], w[3], WHO);
        if (w[2] !== 0) return no(E.ggtt, "its address is above 4 GiB");
        for (const v of k)
          if (![0x40010000, 0x40030000].includes(v))
            return no(E.unknownKey, `it knows no key ${hex(v)}`);
          else this.optIns.add(v >>> 16);
        return ok();
      }
      case 0x509:
        // xe/xe_guc_submit.c:331: key 1001, two words: 80 ms, 20 %.
        if (w[1] !== 0x10010002 || w[2] !== 80 || w[3] !== 20)
          return no(E.parameter, "that's not Linux's");
        this.share = w.slice(2);
        return ok();
      // (0x7002, all of it, a B580's GuC 70 doesn't know: it's refused below.)
      case 0x7000:
        return this.invalidate(w, no);
      case 0x4502: {
        // REGISTER_CONTEXT, xe/xe_guc_submit.c __register_exec_queue.
        if (!words(12)) return;
        if (this.contexts.has(w[2]))
          return no(E.registered, `context ${w[2]} is registered already`);
        if (w[2] >= 65535) return no(E.contextId, "that's no context's number");
        if (w[1] !== 1) return no(E.parameter, `flags ${hex(w[1])}`);
        if (w.slice(5, 10).some((v) => v !== 0))
          return no(E.parameter, "it has a work queue");
        const engines = this.ads.list.filter(
          (e) => e.info.gucClass === w[3] && (w[4] >>> e.logical) & 1,
        );
        if (engines.length === 0)
          return no(0x64, `there's no engine ${w[3]}:${hex(w[4])}`);
        const c = {
          id: w[2],
          engines: engines.map((e) => e.name),
          gucClass: w[3],
          descriptor: whole(w[10], w[11]),
          policies: new Map(),
          on: false,
          ready: false,
          changing: false,
          stopped: false,
          engine: null,
          since: 0,
          last: 0,
          hw: null,
        };
        const at = c.descriptor % bit(32);
        c.at = at - (at % PAGE);
        // Valid, 64-bit addresses, private: xe/xe_lrc.c:39.
        if ((at & 0xe7) !== 1 || field(at, 4, 3) !== 3 || w[11] !== 0)
          return no(0x104, `a descriptor ${hex(c.descriptor)}`);
        c.space = (at & bit(8)) !== 0;
        this.contexts.set(c.id, c);
        return this.pin(c);
      }
      case 0x100b: {
        const c = context();
        if (c === undefined) return;
        for (let i = 2; i < w.length; i += 2) {
          const key = w[i] >>> 16;
          if ((w[i] & 0xffff) !== 1)
            return no(E.malformedKey, `a policy ${hex(w[i])}`);
          if (key < 0x2001 || key > 0x2005)
            return no(E.unknownKey, `a policy ${hex(key)}`);
          c.policies.set(key, w[i + 1]);
        }
        // (A shorter preemption while it's being taken off counts at once.)
        this.schedule();
        return ok();
      }
      case 0x1001: {
        // SCHED_CONTEXT_MODE_SET, answered by news 0x1002.
        const c = context();
        if (c === undefined || !words(3)) return;
        if (c.changing)
          return no(0x0a, `context ${c.id} is being changed already`);
        if (c.on === (w[2] === 1))
          return no(0x0a, `context ${c.id} is that already`);
        if (c.policies.size < 3 && w[2] === 1)
          m.fail(`context ${c.id} runs, and has no policies`);
        c.changing = true;
        if (w[2] === 1) {
          c.on = true;
          c.ready = true;
          this.later(0.02, () => {
            c.changing = false;
            this.news(0x1002, c.id, 1);
            this.schedule();
          });
        } else {
          c.on = false;
          c.ready = false;
          this.takeOff(c, () => {
            c.changing = false;
            this.news(0x1002, c.id, 0);
          });
        }
        return;
      }
      case 0x1000: {
        const c = context();
        if (c === undefined || !words(2)) return;
        if (!c.on)
          return no(0x0a, `context ${c.id} is given to run, and isn't on`);
        c.ready = true;
        return void this.later(0.005, () => this.schedule());
      }
      case 0x4503: {
        const c = context();
        if (c === undefined || !words(2)) return;
        if (c.on || c.changing)
          return no(0x62, `context ${c.id} is forgotten while it's on`);
        this.card.engines.forget(c);
        this.unpin(c);
        this.contexts.delete(c.id);
        return void this.later(0.02, () => this.news(0x4600, c.id));
      }
      case 0x3003:
        return this.clocks(w, ok, no);
      case 0x3004:
        return ok();
      default:
        return no(E.unknownAction, "it doesn't know that");
    }
  }

  /** xe/xe_guc_tlb_inval.c. */
  invalidate(w, no) {
    const { memory } = this;
    const kind = w[2] & 0xff;
    if (kind === 1) {
      if (w.length !== 7) return no(E.parameter, "its words");
      if (w[3] === 0 || w[3] >= 2 ** 20)
        return no(E.parameter, `a space number ${w[3]}`);
      const [from, size] = [whole(w[4], w[5]), PAGE * 2 ** w[6]];
      if (from % size !== 0 || (size > 0x200000 && size < 0x1000000))
        return no(
          E.parameter,
          `the TLB can't forget ${hex(size)} at ${hex(from)}`,
        );
    } else if (kind !== 3 || w.length !== 3)
      // (Kind 0, all, is in the interface, but Linux never says it here.)
      return no(E.parameter, `a TLB invalidation of kind ${kind}`);
    if ((w[2] & 0x7fffff00) !== 0)
      return no(E.parameter, `a TLB invalidation ${hex(w[2])}`);
    this.later(0.03, () => {
      if (kind === 3) {
        // (The driver may be at others: it tells of those after them.)
        if (!memory.entriesThere && this.m.idle)
          this.m.fail(
            "the GGTT's TLB is told, and entries written before aren't drained",
          );
        memory.forgetGgtt();
      }
      if (kind === 1) memory.forget(w[3], whole(w[4], w[5]), PAGE * 2 ** w[6]);
      if (w[2] >= bit(31)) memory.writeBack();
      this.news(0x7001, w[1]);
    });
  }

  /** SLPC: xe/xe_guc_pc.c, xe/abi/guc_actions_slpc_abi.h. */
  clocks(w, ok, no) {
    if ((this.features & 4) === 0)
      return no(0x20, "it was started without SLPC");
    const { memory, card } = this;
    const [event, argc] = [field(w[1], 15, 8), w[1] & 0xff];
    if (w.length !== 2 + argc) return no(E.parameter, "its words");
    const cap = card.peek(0x138000);
    const [rp0, rpn] = [cap & 0x1ff, field(cap, 24, 16)];
    const raw = (mhz) => Math.round((mhz * 3) / 50);
    if (event === 0) {
      if (memory.ggttWords(w[2], 1, WHO)[0] !== 8192)
        return no(E.size, "its page doesn't say how big it is");
      // (Its own default may be more than the fuses': pc_adjust_freq_bounds.)
      this.slpc = { at: w[2], most: rp0 + 6, least: rpn, efficient: true };
      this.later(2, () => memory.ggttWriteWords(w[2] + 4, [3], WHO));
      return ok(0);
    }
    if (this.slpc === null) return no(0x0a, "SLPC wasn't started");
    const s = this.slpc;
    if (event === 5) {
      memory.ggttWriteWords(s.at + 132, [s.most + s.least * 256], WHO);
      return ok(0);
    }
    if (event !== 6) return no(E.parameter, `SLPC's event ${event}`);
    if (w[2] === 7) {
      if (raw(w[3]) > rp0)
        return no(
          E.parameter,
          `FORBIDDEN: ${w[3]} MHz are more than the fuses allow`,
        );
      s.most = raw(w[3]);
    } else if (w[2] === 6) {
      if (raw(w[3]) < rpn || raw(w[3]) > s.most)
        return no(E.parameter, `${w[3]} MHz as the lowest clock`);
      s.least = raw(w[3]);
    } else if (w[2] === 28) s.efficient = w[3] === 0;
    else return no(E.parameter, `FORBIDDEN: SLPC's parameter ${w[2]}`);
    return ok(0);
  }

  // --------------------------------------------------------------- contexts

  /** The GGTT's pages that a registered context has: nobody may change their entries. */
  pin(c) {
    const pages = 1 + { 0: 3, 3: 1, 4: 2 }[c.gucClass];
    c.pages = Array.from({ length: pages }, (_, i) => c.at / PAGE + i);
    for (const p of c.pages) this.memory.pinned.set(p, `context ${c.id}`);
  }
  unpin(c) {
    for (const p of c.pages ?? []) this.memory.pinned.delete(p);
  }
  priority(c) {
    return c.policies.get(0x2003) ?? 2;
  }
  /** Gives engines to who's ready: by priority, then who waited longest. */
  schedule() {
    if (!this.running) return;
    const { engines, m } = this.card;
    for (const e of this.ads.list) {
      const hw = engines.all[e.name];
      const waiting = [...this.contexts.values()]
        .filter(
          (c) =>
            c.on &&
            c.ready &&
            c.engine === null &&
            !c.stopped &&
            c.engines.includes(e.name),
        )
        .sort((a, b) => this.priority(a) - this.priority(b) || a.last - b.last);
      const now = hw.running;
      if (now !== null) {
        // More for the one that runs: it only sees its tail move.
        if (now.ready && !now.stopping) engines.moreFor(hw);
        const next = waiting[0];
        if (next === undefined || now.stopping) continue;
        const quantum = (now.policies.get(0x2001) ?? 1000) / 1000;
        const before = this.priority(next) < this.priority(now);
        const over =
          this.priority(next) === this.priority(now) &&
          m.now - now.since >= quantum;
        if (before || over) this.takeOff(now, null);
        else if (this.priority(next) === this.priority(now))
          this.later(quantum, () => this.schedule());
        continue;
      }
      const next = waiting[0];
      if (next === undefined) continue;
      // WA_DUAL_QUEUE: render's and compute's of different spaces not at once.
      if (e.info.needs === "render" && this.workarounds & 0x800) {
        const other = Object.values(engines.all).find(
          (o) =>
            o !== hw &&
            o.info.needs === "render" &&
            o.running !== null &&
            o.running.hw?.root !== undefined,
        );
        if (
          other !== undefined &&
          engines.rootOf(next) !== other.running.hw.root
        )
          continue;
      }
      next.engine = e.name;
      next.since = next.last = m.now;
      next.ready = false;
      engines.run(hw, next);
    }
  }
  /** It's done all there was (engines.mjs). */
  idle(c) {
    c.engine = null;
    this.later(0.002, () => this.schedule());
  }
  /** Off its engine, by force if it doesn't let go in time; then `done`. */
  takeOff(c, done) {
    const { engines, m } = this.card;
    const off = () => {
      c.stopping = false;
      c.engine = null;
      const all = c.waiters ?? [];
      c.waiters = [];
      for (const f of all) f();
      this.later(0.002, () => this.schedule());
    };
    (c.waiters ??= []).push(...(done === null ? [] : [done]));
    if (c.engine === null) {
      // It may still be what's in the engine, though it has nothing to do.
      engines.save(c);
      return void this.later(0.01, off);
    }
    if (c.stopping) return;
    c.stopping = true;
    const hw = engines.all[c.engine];
    const began = m.now;
    engines.letGo(hw, () => {
      if (c.on) c.ready = true;
      off();
    });
    const look = () => {
      if (!c.stopping || hw.running !== c) return;
      const most = (c.policies.get(0x2002) ?? 640000) / 1000;
      if (m.now - began < most) return this.later(Math.min(1, most), look);
      // An engine's reset: what it had is lost, GuC sets its registers again.
      if (this.card.faults.engineResetFails)
        return this.news(0x1009, hw.info.gucClass, hw.info.instance, 1);
      engines.resetEngine(hw, this.ads.kept.get(hw.name) ?? []);
      c.stopped = true;
      this.news(0x1008, c.id);
      off();
    };
    this.later(0.05, look);
  }
  /** An address of its led nowhere: a CAT error (0x6000). */
  badAddress(c) {
    c.stopped = true;
    this.news(0x6000, c.id, ...(this.optIns.has(0x4001) ? [0] : []));
  }
  /** On demand: it crashes. */
  crash() {
    this.news(0x8004);
    this.later(0.01, () => {
      this.running = false;
      this.generation++;
    });
  }
}
