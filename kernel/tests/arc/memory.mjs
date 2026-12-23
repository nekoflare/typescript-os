// The simulated card's memory: video memory as each sees it (the CPU through
// BAR 2, the engines and GuC, the display), the GGTT and address spaces with
// their TLBs, and what may be where. After Linux's xe: xe_vram.c, xe_ggtt.c,
// xe_pt.c, xe_vm.c, xe_pat.c, regs/xe_gtt_defs.h.
//
// Video memory is there three times, 12 GiB each of which only what's used
// takes any: `cpu`, what the CPU wrote or would read; `gpu`, what of that has
// got there (post()), which GuC and the engines see; `shown`, what's in the
// memory chips, which is all the display sees: once the CPU's writes go
// through the L2 (Wa_16023588340), it's behind until the L2 is flushed.
import { PAGE, hex, whole } from "./machine.mjs";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;
const TWO_32 = 4294967296;

export const GGTT_START = 0x800000;
export const GGTT_END = 0xfee00000;

/** xe_pat.c's xe2_pat_table: [no_promote, comp_en, l3clos, l3_policy, l4_policy, coh_mode]. */
const XE2_PAT = [
  [0, 0, 0, 0, 3, 0],
  [0, 0, 0, 0, 3, 2],
  [0, 0, 0, 0, 3, 3],
  [0, 0, 0, 3, 3, 0],
  [0, 0, 0, 3, 0, 2],
  [0, 0, 0, 3, 3, 2],
  [1, 0, 0, 1, 3, 0],
  [0, 0, 0, 3, 0, 3],
  [0, 0, 0, 3, 0, 0],
  [0, 1, 0, 0, 3, 0],
  [0, 1, 0, 3, 0, 0],
  [1, 1, 0, 1, 3, 0],
  [0, 1, 0, 3, 3, 0],
  [0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 0],
  [1, 1, 0, 1, 1, 0],
  null,
  null,
  null,
  null,
  [0, 0, 1, 0, 3, 0],
  [0, 1, 1, 0, 3, 0],
  [0, 0, 1, 0, 3, 2],
  [0, 0, 1, 0, 3, 3],
  [0, 0, 2, 0, 3, 0],
  [0, 1, 2, 0, 3, 0],
  [0, 0, 2, 0, 3, 2],
  [0, 0, 2, 0, 3, 3],
];
/** As the register has it (xe_pat.c: XE2_NO_PROMOTE 10, XE2_COMP_EN 9, XE2_L3_CLOS 7:6, XE2_L3_POLICY 5:4, XE2_L4_POLICY 3:2, XE2_COH_MODE 1:0). */
const patValue = (e) =>
  e === null
    ? 0
    : e[0] * 0x400 + e[1] * 0x200 + e[2] * 0x40 + e[3] * 0x10 + e[4] * 4 + e[5];
export const PAT_VALUES = XE2_PAT.map(patValue);
export const PAT_ATS_VALUE = patValue([0, 0, 0, 0, 3, 3]);
export const PAT_PTA_VALUE = patValue([0, 0, 0, 0, 3, 0]);

export class Memory {
  constructor(card, o) {
    this.card = card;
    this.m = card.m;
    this.size = o.vram;
    /** Compression's state, the GGTT's entries, stolen memory: xe_vram.c:137. */
    this.ccs = o.ccs;
    this.gsm = o.gsm;
    this.dsm = o.dsm;
    this.cpu = new Uint8Array(new ArrayBuffer(this.size));
    this.gpu = new Uint8Array(new ArrayBuffer(this.size));
    this.shown = new Uint8Array(new ArrayBuffer(this.size));
    /** What of it the CPU has mapped: only that can be behind. */
    this.windows = [];
    this.fenced = true;
    /** Wa_16023588340 is on; and what's in the L2 alone. */
    this.l2 = false;
    this.behind = [];
    this.posts = 0;
    this.flushes = 0;

    /** The GGTT: a million entries. */
    this.table = new Uint8Array(8 * MIB);
    this.entries = new Uint32Array(this.table.buffer);
    /** Entries nobody may write: the firmware's picture's. */
    this.kept = [];
    this.sinceDrain = 0;
    this.entriesThere = true;
    /** Those written since: nobody may use them yet, though others may be used meanwhile. */
    this.pending = new Set();
    this.ggttTlb = new Map();
    /** GGTT pages of contexts GuC knows: see guc.mjs. */
    this.pinned = new Map();
    this.entryWrites = 0;

    this.tlb = new Map();
    /** 4 KiB pages of video memory that are compressed: their bytes are scrambled for whoever doesn't say so. */
    this.compressed = new Set();
  }

  // --------------------------------------------------------- the CPU's view

  window(at, size) {
    if (at + size > this.ccs)
      this.m.fail(
        `video memory at ${hex(at)}, ${size} bytes, is mapped: compression's state begins at ${hex(this.ccs)}`,
      );
    if (size > 256 * MIB)
      this.m.fail(`${size} bytes of video memory are mapped at once`);
    this.watch(at, size);
    return this.cpu.subarray(at, at + size);
  }
  /** The CPU can write there from now on. (Windows that touch are one: no page is looked at twice.) */
  watch(at, size) {
    if (this.windows.some((w) => w.at <= at && w.at + w.size >= at + size))
      return;
    let from = at;
    let end = at + size;
    const rest = [];
    for (const w of this.windows)
      if (w.at <= end && w.at + w.size >= from) {
        from = Math.min(from, w.at);
        end = Math.max(end, w.at + w.size);
      } else rest.push(w);
    this.windows = [...rest, { at: from, size: end - from }];
  }
  cpuRead(at, width) {
    let v = 0;
    for (let i = width / 8 - 1; i >= 0; i--) v = v * 256 + this.cpu[at + i];
    return v;
  }
  cpuWrite(at, width, v) {
    if (at >= this.ccs)
      return this.m.fail(
        `the CPU writes video memory at ${hex(at)}, which isn't the driver's`,
      );
    for (let i = 0; i < width / 8; i++) {
      this.cpu[at + i] = v % 256;
      v = Math.floor(v / 256);
    }
    this.watch(Math.floor(at / PAGE) * PAGE, PAGE);
  }
  fence() {
    this.fenced = true;
  }
  /** What `from` has that `to` hasn't, a page at a time, in what's mapped. */
  *changed(from, to) {
    const CHUNK = 256 * 1024;
    for (const w of this.windows)
      for (let c = w.at; c < w.at + w.size; c += CHUNK) {
        const end = Math.min(c + CHUNK, w.at + w.size);
        if (same(from, to, c, end)) continue;
        for (let p = c; p < end; p += PAGE)
          if (!same(from, to, p, Math.min(p + PAGE, end))) yield p;
      }
  }
  /** VF_CAP_REG was written: what the CPU wrote before is there (xe_device.c:1204). */
  post() {
    this.posts++;
    for (const p of this.changed(this.cpu, this.gpu)) {
      this.gpu.set(this.cpu.subarray(p, p + PAGE), p);
      if (!this.l2) this.shown.set(this.cpu.subarray(p, p + PAGE), p);
    }
  }
  /** XE2_GLOBAL_INVAL: the L2 written back and emptied. (That write itself pushes out what the CPU has combined.) */
  flush() {
    this.flushes++;
    this.post();
    for (const p of this.changed(this.gpu, this.shown))
      this.shown.set(this.gpu.subarray(p, p + PAGE), p);
    for (const [at, n] of this.behind)
      this.shown.set(this.gpu.subarray(at, at + n), at);
    this.behind = [];
  }
  /** What engines wrote is out of the L2 (a flush by an engine, or by GuC). */
  writeBack() {
    for (const [at, n] of this.behind)
      this.shown.set(this.gpu.subarray(at, at + n), at);
    this.behind = [];
  }
  hostL2(on) {
    if (on && !this.l2) {
      this.post();
      for (const p of this.changed(this.gpu, this.shown))
        this.shown.set(this.gpu.subarray(p, p + PAGE), p);
    }
    this.l2 = on;
  }

  // ------------------------------------------------------- the card's own view

  /** [at, at + n) of video memory for GuC or an engine. */
  vramRead(at, n, who) {
    if (at + n > this.size) {
      this.m.fail(`${who} reads video memory at ${hex(at)}: there isn't any`);
      return new Uint8Array(n);
    }
    if (!same(this.cpu, this.gpu, at, at + n))
      this.m.fail(
        `${who} reads video memory at ${hex(at)}, ${n} bytes, which the CPU wrote and didn't post()`,
      );
    return this.gpu.subarray(at, at + n);
  }
  vramWrite(at, bytes, who, cached = true) {
    if (at + bytes.length > this.ccs)
      return this.m.fail(
        `${who} writes video memory at ${hex(at)}, which isn't the driver's`,
      );
    const b = this.card.display?.boot;
    if (b && at < b.vram + b.size && at + bytes.length > b.vram)
      this.m.fail(`${who} writes over the firmware's picture, at ${hex(at)}`);
    this.gpu.set(bytes, at);
    this.cpu.set(bytes, at);
    if (cached) this.behind.push([at, bytes.length]);
    else this.shown.set(bytes, at);
  }
  systemRead(phys, n, who) {
    if (!this.card.mayMaster(who, phys)) return new Uint8Array(n).fill(0xff);
    const b = this.m.memory(phys, n);
    if (b === null) {
      this.m.fail(
        `${who} reads the machine's memory at ${hex(phys)}, which nobody gave it`,
      );
      return new Uint8Array(n);
    }
    return b;
  }
  systemWrite(phys, bytes, who) {
    if (!this.card.mayMaster(who, phys)) return;
    const b = this.m.memory(phys, bytes.length);
    if (b === null)
      return this.m.fail(
        `${who} writes the machine's memory at ${hex(phys)}, which nobody gave it`,
      );
    b.set(bytes);
  }

  // --------------------------------------------------------------- the GGTT

  /** The firmware's entries for its picture, before anybody else. */
  mapBoot(ggtt, vram, size, flags) {
    for (let i = 0; i < Math.ceil(size / PAGE); i++) {
      const at = vram + i * PAGE;
      const e = (ggtt / PAGE + i) * 2;
      this.entries[e] = (at % TWO_32) + flags.lo;
      this.entries[e + 1] = Math.floor(at / TWO_32) + flags.hi;
    }
    this.kept.push({
      from: ggtt / PAGE,
      to: ggtt / PAGE + Math.ceil(size / PAGE),
    });
    this.flags = flags;
  }
  readEntry(off) {
    return this.entries[off / 4];
  }
  writeEntry(off, lo, hi) {
    const page = off / 8;
    const va = page * PAGE;
    const at = `the GGTT's entry of ${hex(va, 8)}`;
    this.entryWrites++;
    if (++this.sinceDrain > 1100)
      this.m.fail(
        `${at}: more than 1100 entries were written without a write of GMD_ID (Wa_22019338487)`,
      );
    this.entriesThere = false;
    this.pending.add(page);
    if (this.kept.some((k) => page >= k.from && page < k.to))
      return this.m.fail(`${at} is written: the firmware's picture is there`);
    if (va < GGTT_START || va >= GGTT_END)
      this.m.fail(
        `${at} is written: the driver has ${hex(GGTT_START)} to ${hex(GGTT_END)}`,
      );
    const pinned = this.pinned.get(page);
    if (
      pinned !== undefined &&
      (this.entries[page * 2] !== lo || this.entries[page * 2 + 1] !== hi)
    )
      this.m.fail(`${at} is changed, which ${pinned} still has`);
    const c = this.card.display?.uses(page);
    if (
      c &&
      (this.entries[page * 2] !== lo || this.entries[page * 2 + 1] !== hi)
    )
      this.m.fail(`${at} is changed while ${c}`);
    if (lo & 1) this.checkEntry(at, lo, hi);
    else if (lo !== 0 || hi !== 0)
      this.m.fail(`${at}: ${hex(hi)}:${hex(lo, 8)} isn't there, and isn't 0`);
    this.entries[page * 2] = lo;
    this.entries[page * 2 + 1] = hi;
  }
  checkEntry(at, lo, hi) {
    if ((lo & 0xffc) !== 0 || (hi & ~0x3fffff) !== 0)
      this.m.fail(`${at}: ${hex(hi)}:${hex(lo, 8)} has bits nobody knows`);
    const to = whole(lo - (lo % PAGE), hi % 0x100000);
    if (lo & 2) {
      if (to >= this.ccs)
        this.m.fail(
          `${at} leads to video memory at ${hex(to)}, which isn't the driver's`,
        );
    } else if (this.m.memory(to, PAGE) === null)
      this.m.fail(
        `${at} leads to the machine's memory at ${hex(to)}, which nobody gave it`,
      );
    const pat = (hi >>> 20) & 3;
    if (!this.card.patDone && pat !== ((this.flags.hi >>> 20) & 3))
      this.m.fail(
        `${at} has PAT index ${pat}, before the driver has a PAT: the firmware's have ${(this.flags.hi >>> 20) & 3}`,
      );
    if (this.card.patDone && pat < 2)
      this.m.fail(`${at} has PAT index ${pat}: 2 or 3 are for it`);
  }
  /** GMD_ID was written, or VF_CAP_REG read or written: the entries written before are there. */
  drain(gmdId) {
    if (gmdId) this.sinceDrain = 0;
    this.entriesThere = true;
    this.pending.clear();
  }
  forgetGgtt() {
    this.ggttTlb.clear();
  }
  /** Where a page of the GGTT is, for GuC or an engine: { system, at, cached }, or null. */
  ggtt(page, who) {
    let e = this.ggttTlb.get(page);
    const lo = this.entries[page * 2];
    const hi = this.entries[page * 2 + 1];
    if (e === undefined) {
      if (this.pending.has(page))
        this.m.fail(
          `${who} uses the GGTT at ${hex(page * PAGE, 8)}: entries were written, and nothing after them (GMD_ID, VF_CAP_REG)`,
        );
      e = { lo, hi };
      this.ggttTlb.set(page, e);
    } else if (e.lo !== lo || e.hi !== hi)
      this.m.fail(
        `${who} uses the GGTT at ${hex(page * PAGE, 8)}, whose entry was changed and the TLB not told`,
      );
    if (!(e.lo & 1)) return null;
    return {
      system: !(e.lo & 2),
      at: whole(e.lo - (e.lo % PAGE), e.hi % 0x100000),
      cached: ((e.hi >>> 20) & 3) !== 3,
    };
  }
  /** `n` bytes at a GGTT address; zeroes, and a fail(), where there's nothing. */
  ggttRead(at, n, who) {
    const out = new Uint8Array(n);
    this.eachPage(at, n, (a, off, part) => {
      const p = this.ggtt(Math.floor(a / PAGE), who);
      if (p === null)
        return this.m.fail(
          `${who} reads the GGTT at ${hex(a, 8)}: nothing's there`,
        );
      const phys = p.at + (a % PAGE);
      out.set(
        p.system
          ? this.systemRead(phys, part, who)
          : this.vramRead(phys, part, who),
        off,
      );
    });
    return out;
  }
  ggttWrite(at, bytes, who) {
    this.eachPage(at, bytes.length, (a, off, part) => {
      const p = this.ggtt(Math.floor(a / PAGE), who);
      if (p === null)
        return this.m.fail(
          `${who} writes the GGTT at ${hex(a, 8)}: nothing's there`,
        );
      const b = bytes.subarray(off, off + part);
      const phys = p.at + (a % PAGE);
      if (p.system) this.systemWrite(phys, b, who);
      else this.vramWrite(phys, b, who, p.cached);
    });
  }
  /** Words, as most of what's read there is. */
  ggttWords(at, n, who) {
    return new Uint32Array(this.ggttRead(at, n * 4, who).buffer);
  }
  ggttWriteWords(at, words, who) {
    this.ggttWrite(at, new Uint8Array(Uint32Array.from(words).buffer), who);
  }
  eachPage(at, n, f) {
    for (let off = 0; off < n;) {
      const part = Math.min(n - off, PAGE - ((at + off) % PAGE));
      f(at + off, off, part);
      off += part;
    }
  }

  // --------------------------------------------------------- address spaces

  /** What the tables say of an address: { at, system, write, pat, page } (page: its size), { null: true }, or null: nothing. Whatever is wrong with an entry fails. */
  walk(root, va, who) {
    let table = root;
    for (let level = 4; level >= 0; level--) {
      const size = PAGE * 512 ** level;
      const i = Math.floor(va / size) % 512;
      const e = new Uint32Array(
        this.vramRead(table + i * 8, 8, `${who} (page tables)`).slice().buffer,
      );
      const [lo, hi] = e;
      const what = `the level ${level} entry of ${hex(va)} (${hex(hi)}:${hex(lo, 8)})`;
      if (!(lo & 1)) {
        if (lo !== 0 || hi !== 0)
          this.m.fail(`${what} isn't there, and isn't 0`);
        return null;
      }
      const leaf = level === 0 || (lo & 0x80) !== 0;
      if (!leaf) {
        if ((lo & 0x40) !== 0)
          this.m.fail(`${what} leads to a compact 64 KiB table`);
        if ((lo & 0xfff) !== 0x1b)
          this.m.fail(
            `${what}: a table's has 01b in its lower 12 bits (present, writable, PAT 3)`,
          );
        if ((hi & ~0xfffff) !== 0)
          this.m.fail(`${what} has upper bits nobody knows`);
        table = whole(lo - (lo % PAGE), hi % 0x100000);
        if (table + PAGE > this.ccs) {
          this.m.fail(
            `${what} leads to a table at ${hex(table)}, which isn't the driver's video memory`,
          );
          return null;
        }
        continue;
      }
      if (level > 2) {
        this.m.fail(`${what}: no page is that big`);
        return null;
      }
      if ((hi & 0x9ff00000) !== 0)
        this.m.fail(`${what} has upper bits nobody knows`);
      const pat =
        ((lo >>> 3) & 3) +
        (level === 0 ? (lo >>> 7) & 1 : (lo >>> 12) & 1) * 4 +
        ((hi >>> 30) & 1) * 8 +
        ((hi >>> 29) & 1) * 16;
      if (PAT_VALUES[pat] === undefined || (pat >= 16 && pat < 20))
        this.m.fail(`${what} has PAT index ${pat}`);
      if (lo & 0x200) return { null: true, page: size, pat };
      const low = level === 0 ? lo - (lo % PAGE) : lo - (lo % 0x2000);
      const at = whole(low, hi % 0x100000);
      if (at % size !== 0)
        this.m.fail(`${what} isn't aligned to its size, ${size}`);
      const system = !(lo & 0x800);
      if (!system && at + size > this.ccs)
        this.m.fail(
          `${what} leads to video memory at ${hex(at)}, which isn't the driver's`,
        );
      if (system && level > 0 && size > 2 * MIB)
        this.m.fail(`${what}: 1 GiB of the machine's memory`);
      if (system && ![1, 2, 4, 5, 7, 22, 23, 26, 27].includes(pat))
        this.m.fail(
          `${what}: the machine's memory by PAT index ${pat}, which isn't coherent`,
        );
      return { at, system, write: (lo & 2) !== 0, pat, page: size, level };
    }
    return null;
  }
  forget(asid = null, from = 0, size = Infinity) {
    for (const [key, t] of this.tlb)
      if (
        asid === null ||
        (t.asid === asid && t.va < from + size && t.va + PAGE > from)
      )
        this.tlb.delete(key);
  }
  /** As an engine sees an address: its TLB first. */
  translate(space, va, who) {
    const page = Math.floor(va / PAGE) * PAGE;
    const key = `${space.root}/${space.asid}/${page}`;
    const now = this.walk(space.root, page, who);
    const e = this.tlb.get(key);
    if (e !== undefined) {
      if (JSON.stringify(e.to) !== JSON.stringify(now))
        this.m.fail(
          `${who} uses ${hex(page)} by what the TLB still has of it: it's bound otherwise now, and the TLB wasn't told`,
        );
      return e.to;
    }
    // (What isn't there isn't kept.)
    if (now !== null)
      this.tlb.set(key, { asid: space.asid, va: page, to: now });
    return now;
  }
  /** `n` bytes at an address of a space: null, and where, if nothing's bound there. */
  spaceRead(space, va, n, who) {
    const out = new Uint8Array(n);
    let bad = null;
    this.eachPage(va, n, (a, off, part) => {
      if (bad !== null) return;
      const p = this.translate(space, a, who);
      if (p === null) return void (bad = a);
      if (p.null) return;
      const at = p.at + (a % p.page);
      if (p.system) return void out.set(this.systemRead(at, part, who), off);
      out.set(this.vramRead(at, part, who), off);
      if (this.compressed.has(Math.floor(at / PAGE)) && !this.unpacks(p.pat))
        this.m.fail(
          `${who} reads video memory at ${hex(at)}, which is compressed, by PAT index ${p.pat}, which doesn't say so`,
        );
      else if (this.compressed.has(Math.floor(at / PAGE)))
        for (let i = 0; i < part; i++) out[off + i] ^= 0xa5;
    });
    return bad === null ? { bytes: out } : { bad };
  }
  spaceWrite(space, va, bytes, who) {
    let bad = null;
    this.eachPage(va, bytes.length, (a, off, part) => {
      if (bad !== null) return;
      const p = this.translate(space, a, who);
      if (p === null || (!p.null && !p.write)) return void (bad = a);
      if (p.null) return;
      const at = p.at + (a % p.page);
      const b = bytes.subarray(off, off + part);
      if (p.system) return this.systemWrite(at, b, who);
      if (!this.unpacks(p.pat) && part === PAGE)
        this.compressed.delete(at / PAGE);
      this.vramWrite(at, b, who, XE2_PAT[p.pat]?.[3] !== 3);
    });
    return bad === null ? {} : { bad };
  }
  unpacks(pat) {
    return XE2_PAT[pat]?.[1] === 1;
  }
  /** As a program's drawing leaves it: a page whose bytes mean something only with its state of compression. */
  compress(at) {
    for (let i = 0; i < PAGE; i++) this.gpu[at + i] ^= 0xa5;
    this.cpu.set(this.gpu.subarray(at, at + PAGE), at);
    this.shown.set(this.gpu.subarray(at, at + PAGE), at);
    this.compressed.add(at / PAGE);
  }
}

function same(a, b, from, to) {
  return (
    Buffer.compare(
      Buffer.from(a.buffer, from, to - from),
      Buffer.from(b.buffer, from, to - from),
    ) === 0
  );
}
export { GIB, MIB };
