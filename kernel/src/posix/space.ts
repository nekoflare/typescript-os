// A process's address space: mappings (what mmap made) and the page tables the CPU walks,
// which are frames like those they lead to: 4 KiB pages, four levels of 512 entries.
//
// Pages appear when they're touched: anonymous ones as the zero frame until
// written, a file's from its page cache (shared with every other mapping of
// it). A private page is writable only while its frame has one reference;
// writing it otherwise copies it (fork and private file mappings alike).
//
// A device's memory (a GPU's, through its BAR) can be mapped, too: its pages
// aren't frames of the pool, so they have no references, and nothing of
// theirs is ever copied. Processes share them, write-combined, and the
// kernel itself doesn't touch them: a system call given an address there
// fails with EFAULT.
import { OutOfMemory, PAGE, WORDS, ZERO_FRAME } from "./pool";
import type { Pool } from "./pool";

export const PROT_READ = 1;
export const PROT_WRITE = 2;
export const PROT_EXEC = 4;

/**
 * Addresses end here: a page before the CPU's do. On the web all are below
 * 4 GiB (and below the last 64 KiB of those), as its CPU is fast there only.
 */
export const SPACE_END = __JSOS_ARCH__ === "web" ? 0xffff0000 : 0x7ffffffff000;
/** The lowest address mmap gives out, and where it starts looking from (downwards). */
const MMAP_LOW = 0x10000;
export const MMAP_TOP = __JSOS_ARCH__ === "web" ? 0xf0000000 : 0x7f0000000000;

/** What a file mapping gets its pages from. */
export interface PageSource {
  /** Page `index`'s frame, with a reference for the caller; 0 past the end of the file (or if it can't be read), -1 if there's no memory for it, -2 if it isn't there yet. */
  pageFrame(index: number): number;
  /** The same of one that's there, and anybody's to have: 0 if it isn't. */
  knownFrame?(index: number): number;
  /** A page of it is about to be mapped writable and shared: what's said of that as pageFrame does (or more than 0). */
  markDirty?(index: number): number;
  /** Mappings of it come and go (and keep it alive). */
  mapped(delta: number): void;
  /** It's a device's memory: page `index`'s physical address, in pages; 0 past its end. Then nothing else here is asked for frames. */
  devicePage?(index: number): number;
}

/** A range of addresses mapped the same way. */
export type Mapping = {
  start: number;
  end: number;
  prot: number;
  shared: boolean;
  source: PageSource | null;
  /** The source's byte offset at `start`. */
  offset: number;
  /** Grows down to the next mapping when touched below. */
  stack: boolean;
  /** What it's called, for whoever looks. */
  name: string;
};

export const enum Access {
  Read = 1,
  Write = 2,
  Exec = 4,
}

/** Why an access failed, as SIGSEGV's and SIGBUS's si_code say it. */
export const enum Fault {
  None,
  /** Nothing there. */
  Unmapped,
  /** The mapping's protection doesn't allow it. */
  Protection,
  /** Past the end of the mapped file. */
  Bus,
  OutOfMemory,
  /** It isn't there yet: the same again, later. */
  Wait,
  /** It's a device's, and the program has it now; the kernel doesn't. */
  Device,
}
const unavailable = (frame: number): number =>
  frame === 0 ? -Fault.Bus : frame === -2 ? -Fault.Wait : -Fault.OutOfMemory;

/** What address spaces need of the machine. */
export type Machine = {
  /** The frame at that address is a top table; it isn't any more. */
  root(lo: number, hi: number): void;
  forget(lo: number, hi: number): void;
  /** What the CPU knows of an address, or of all, in the address space that ran last goes. */
  flush(address: number): void;
  flushAll(): void;
};
let machine: Machine = {
  root: () => {},
  forget: () => {},
  flush: () => {},
  flushAll: () => {},
};
/** The address space the CPU has. */
let loaded: AddressSpace | null = null;
export function setMachine(m: Machine): void {
  machine = m;
}

// ------------------------------------------------------------ entries
//
// An entry is two words: the frame, and what may be done with the page now (Access's bits).
// Writing isn't allowed while the page must be copied or its first write noticed. One that
// allows nothing (PROT_NONE) keeps its frame all the same. A table's is a frame, too.
// A device's page says so in a bit of its own, whatever it allows.

const TABLE = __JSOS_USER_ARCH__ === "x86_64" ? 0x27 : 3;
const VALID = 1;
// x86-64: present, writable, user's, accessed, dirty, and (for us) an entry at all; the last bit: not executable.
// aarch64: valid, a page, EL0's, read-only, inner shareable, accessed, not global; not executable by EL1, by EL0, and (for us) an entry at all.
const X86_PAGE = 0x265;
const X86_WRITE = 2;
const X86_ENTRY = 0x200;
// (Write-combining, as hw.c has it: PAT and PWT. PAT is where a table has its size.)
const X86_DEVICE = 0x400;
const X86_COMBINING = 0x88;
const A64_PAGE = 0xf43;
const A64_READ_ONLY = 0x80;
const A64_PXN = 1 << 21;
const A64_UXN = 1 << 22;
const A64_ENTRY = 1 << 23;
const A64_DEVICE = 1 << 24;
// (MAIR's Normal non-cacheable: mmu.h's JSOS_MAP_NONCACHED.)
const A64_NONCACHED = 1 << 2;

const lowWord = (pfn: number, can: number): number => {
  const at = ((pfn % 0x100000) << 12) | 0;
  if (__JSOS_USER_ARCH__ === "x86_64")
    return can === 0
      ? at | X86_ENTRY
      : at | X86_PAGE | (can & Access.Write ? X86_WRITE : 0);
  return can === 0
    ? at
    : at | A64_PAGE | (can & Access.Write ? 0 : A64_READ_ONLY);
};
/** The same of a device's page. */
const deviceLow = (pfn: number, can: number): number => {
  const lo = lowWord(pfn, can);
  if (__JSOS_USER_ARCH__ === "x86_64")
    return lo | X86_DEVICE | (can === 0 ? 0 : X86_COMBINING);
  return can === 0 ? lo : lo | A64_NONCACHED;
};
const highWord = (pfn: number, can: number): number => {
  const at = Math.floor(pfn / 0x100000);
  if (__JSOS_USER_ARCH__ === "x86_64")
    return can & Access.Exec ? at : at | 0x80000000;
  return at | A64_ENTRY | A64_PXN | (can & Access.Exec ? 0 : A64_UXN);
};
const deviceHigh = (pfn: number, can: number): number =>
  __JSOS_USER_ARCH__ === "x86_64"
    ? highWord(pfn, can)
    : highWord(pfn, can) | A64_DEVICE;
const isDevice = (lo: number, hi: number): boolean =>
  __JSOS_USER_ARCH__ === "x86_64"
    ? (lo & X86_DEVICE) !== 0
    : (hi & A64_DEVICE) !== 0;
const isEntry = (lo: number, hi: number): boolean =>
  __JSOS_USER_ARCH__ === "x86_64"
    ? (lo & X86_ENTRY) !== 0
    : (hi & A64_ENTRY) !== 0;
const canOf = (lo: number, hi: number): number => {
  if ((lo & VALID) === 0) return 0;
  if (__JSOS_USER_ARCH__ === "x86_64")
    return Access.Read | (lo & X86_WRITE) | (hi < 0 ? 0 : Access.Exec);
  return (
    Access.Read |
    (lo & A64_READ_ONLY ? 0 : Access.Write) |
    (hi & A64_UXN ? 0 : Access.Exec)
  );
};
const PFN_HIGH = __JSOS_USER_ARCH__ === "x86_64" ? 0xfffff : 0xffff;
const pfnOf = (lo: number, hi: number): number =>
  (hi & PFN_HIGH) * 0x100000 + (lo >>> 12);
/** Takes the right to write away. */
const readOnly = (lo: number): number =>
  (lo & VALID) === 0
    ? lo
    : __JSOS_USER_ARCH__ === "x86_64"
      ? lo & ~X86_WRITE
      : lo | A64_READ_ONLY;

/** Pages one last table leads to, and their bytes. */
const FAN = 512;
const REACH = FAN * PAGE;
/** Entries of the top table that are programs'. */
const TOP = 256;
/** Pages of a file that are mapped with one that's touched, those that are there. */
const AROUND = 16;
/** Pages of anonymous memory that are there at once for whoever writes one after another, at the most. */
const AHEAD = 16;
/** Pages whose translations are forgotten one by one, at the most. */
const FEW = 16;

export class AddressSpace {
  /** Sorted by address, not overlapping. */
  mappings: Mapping[] = [];
  /** The top table's frame. */
  readonly root: number;
  /** Translations the CPU may have aren't right. */
  private stale = false;
  /** Pages with a frame of their own or a file's: the resident set. */
  resident = 0;
  users = 1;
  /** Stretches of it whose private pages a device has (Pool.pin). */
  pins = 0;
  /** The last table that was walked to, and what it's for. */
  private lastReach = -1;
  private lastTable = 0;
  /** Where the last page of anonymous memory was written for the first time, and how many come next. */
  private written = -1;
  private ahead = 1;

  /** What mmap gives out is below that. */
  top = MMAP_TOP;

  constructor(readonly pool: Pool) {
    this.root = pool.allocZeroed();
    machine.root(pool.lo(this.root), pool.hi(this.root));
  }

  // ------------------------------------------------------------ pages

  /** The table of a table's entry: made, if it's to be, or 0. */
  private next(table: number, index: number, make: boolean): number {
    const { pool } = this;
    const at = table * WORDS + (index << 1);
    const lo = pool.i32[at];
    if ((lo & VALID) !== 0) return pfnOf(lo, pool.i32[at + 1]) - pool.first;
    if (!make) return 0;
    const t = pool.allocZeroed();
    const pfn = pool.first + t;
    pool.i32[at + 1] = Math.floor(pfn / 0x100000);
    pool.i32[at] = ((pfn % 0x100000) << 12) | TABLE;
    return t;
  }
  /** Where the entry of the page at `addr` is (in pool.i32), or -1 if there's no table for it. */
  private entry(addr: number, make: boolean): number {
    const reach = Math.floor(addr / REACH);
    const page = Math.floor(addr / PAGE) % FAN;
    if (reach !== this.lastReach) {
      let t = this.next(this.root, Math.floor(reach / (FAN * FAN)), make);
      if (t !== 0) t = this.next(t, Math.floor(reach / FAN) % FAN, make);
      if (t !== 0) t = this.next(t, reach % FAN, make);
      if (t === 0) return -1;
      this.lastReach = reach;
      this.lastTable = t;
    }
    return this.lastTable * WORDS + (page << 1);
  }
  private flush(addr: number): void {
    if (loaded === this && !this.stale) machine.flush(addr);
  }
  /** The entry at `at`, the page at `addr`'s, is that (the frame with a reference for it) from now on. */
  private set(at: number, addr: number, frame: number, can: number): void {
    const { i32, first } = this.pool;
    const oldLo = i32[at];
    const oldHi = i32[at + 1];
    // (A mapping's pages are all a device's or none: what was there is a frame.)
    const was = isEntry(oldLo, oldHi) ? pfnOf(oldLo, oldHi) - first : 0;
    if (can & Access.Exec) this.pool.runs(frame);
    if (can & Access.Write) this.pool.wrote(frame);
    const pfn = first + frame;
    const lo = lowWord(pfn, can);
    const hi = highWord(pfn, can);
    if (was !== 0 && (oldLo & VALID) !== 0 && (lo !== oldLo || hi !== oldHi)) {
      // (What was there and what will be mustn't be known at once.)
      i32[at] = 0;
      this.flush(addr);
    }
    i32[at + 1] = hi;
    i32[at] = lo;
    if (was === 0) this.resident++;
    else this.pool.unref(was);
  }
  /** The entry at `at` goes. */
  private clear(at: number): void {
    const { i32, first } = this.pool;
    const lo = i32[at];
    const hi = i32[at + 1];
    if (!isEntry(lo, hi)) return;
    i32[at] = i32[at + 1] = 0;
    if (isDevice(lo, hi)) return;
    this.pool.unref(pfnOf(lo, hi) - first);
    this.resident--;
  }

  find(addr: number): Mapping | null {
    const m = this.mappings;
    let lo = 0;
    let hi = m.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (m[mid].end <= addr) lo = mid + 1;
      else hi = mid;
    }
    return lo < m.length && m[lo].start <= addr ? m[lo] : null;
  }
  private indexAt(addr: number): number {
    const m = this.mappings;
    let lo = 0;
    let hi = m.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (m[mid].end <= addr) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** The translations of [start, end) aren't what they were. */
  private changed(start: number, end: number): void {
    if (loaded !== this || this.stale) return;
    if (end - start > FEW * PAGE) this.stale = true;
    else for (let a = start; a < end; a += PAGE) machine.flush(a);
  }
  /** It's about to run. */
  load(): void {
    if (loaded === this && this.stale) machine.flushAll();
    // (What's loaded anew is, whatever it is.)
    this.stale = false;
    loaded = this;
  }

  /** The program failed at `access` to `addr`: 0 if it can now, or minus a Fault. */
  fault(addr: number, access: Access): number {
    const frame = this.touch(addr, access);
    return frame >= 0 || frame === -Fault.Device ? 0 : frame;
  }
  /** The page at `addr` made ready for `access`: its frame, or minus a Fault (Device's, where it's ready but has none). */
  touch(addr: number, access: Access): number {
    if (!(addr >= 0 && addr < SPACE_END)) return -Fault.Unmapped;
    const { pool } = this;
    const { i32 } = pool;
    let at = this.entry(addr, false);
    let frame = 0;
    if (at >= 0) {
      const lo = i32[at];
      const hi = i32[at + 1];
      if (isEntry(lo, hi) && isDevice(lo, hi)) {
        if ((canOf(lo, hi) & access) !== 0) return -Fault.Device;
      } else if (isEntry(lo, hi)) {
        frame = pfnOf(lo, hi) - pool.first;
        if ((canOf(lo, hi) & access) !== 0) return frame;
      }
    }
    let m = this.find(addr);
    if (m === null) {
      m = this.growStack(addr);
      if (m === null) return -Fault.Unmapped;
    }
    if ((m.prot & access) === 0) return -Fault.Protection;
    if (at < 0) {
      try {
        at = this.entry(addr, true);
      } catch (e) {
        if (!(e instanceof OutOfMemory)) throw e;
        return -Fault.OutOfMemory;
      }
    }
    const page = Math.floor(addr / PAGE) * PAGE;
    if (m.source?.devicePage !== undefined)
      // (Nothing's run there.)
      return access === Access.Exec
        ? -Fault.Protection
        : this.device(at, page, m);
    // (The CPU has no pages that can be run and not read, nor written and not read.)
    const can = Access.Read | (m.prot & PROT_EXEC ? Access.Exec : 0);
    const can2 = can | (m.prot & PROT_WRITE ? Access.Write : 0);
    if (frame === 0) {
      if (m.source === null) {
        if (access !== Access.Write && !m.shared) {
          this.set(at, page, ZERO_FRAME, can);
          return ZERO_FRAME;
        }
        return this.fresh(at, page, m, can2);
      }
      const index = Math.floor((m.offset + (page - m.start)) / PAGE);
      frame = m.source.pageFrame(index);
      if (frame <= 0) return unavailable(frame);
      this.set(at, page, frame, can);
      if (access !== Access.Write) {
        this.around(page, index, m, can);
        return frame;
      }
    }
    const now = canOf(i32[at], i32[at + 1]);
    if (access !== Access.Write) {
      // Mapped with less than the mapping allows (mprotect gave more).
      pool.ref(frame);
      this.set(at, page, frame, can | (now & Access.Write));
      return frame;
    }
    if (m.shared) {
      const marked =
        m.source?.markDirty?.(
          Math.floor((m.offset + (page - m.start)) / PAGE),
        ) ?? 1;
      if (marked <= 0) return unavailable(marked);
      pool.ref(frame);
      this.set(at, page, frame, can2);
      return frame;
    }
    // (A device that has it goes on having the one the program has.)
    if (
      frame !== ZERO_FRAME &&
      (pool.refs[frame] === 1 || pool.refs[frame] - pool.pinned(frame) === 1)
    ) {
      pool.ref(frame);
      this.set(at, page, frame, can2);
      return frame;
    }
    if (frame === ZERO_FRAME) return this.fresh(at, page, m, can2);
    if (pool.room === 0) return -Fault.OutOfMemory;
    const copy = pool.copy(frame);
    this.set(at, page, copy, can2);
    return copy;
  }
  /** Anonymous memory is written for the first time: the next pages are there, too, for whoever goes on. */
  private fresh(at: number, page: number, m: Mapping, can: number): number {
    const { pool } = this;
    if (pool.room === 0) return -Fault.OutOfMemory;
    const frame = pool.allocZeroed();
    this.set(at, page, frame, can);
    this.ahead = page === this.written ? Math.min(AHEAD, this.ahead * 2) : 1;
    this.written = page + PAGE;
    // (As far as this table goes.)
    const end = Math.min(
      m.end,
      page + this.ahead * PAGE,
      (Math.floor(page / REACH) + 1) * REACH,
    );
    for (
      let a = page + PAGE, next = at + 2;
      a < end && pool.room > 4 * AHEAD;
      a += PAGE, next += 2
    ) {
      if (isEntry(pool.i32[next], pool.i32[next + 1])) break;
      this.set(next, a, pool.allocZeroed(), can);
      this.written = a + PAGE;
    }
    return frame;
  }
  /** A device's page is touched: it's mapped as its mapping allows, and so are those around it, as far as this table goes (they cost nothing). */
  private device(at: number, page: number, m: Mapping): number {
    const { i32 } = this.pool;
    const { source } = m;
    const can = Access.Read | (m.prot & PROT_WRITE ? Access.Write : 0);
    const reach = Math.floor(page / REACH) * REACH;
    const from = Math.max(m.start, reach);
    const to = Math.min(m.end, reach + REACH);
    const first = Math.floor((m.offset + (from - m.start)) / PAGE);
    let there = false;
    let k = at - ((page - from) / PAGE) * 2;
    for (let a = from, n = first; a < to; a += PAGE, k += 2, n++) {
      if (a !== page && isEntry(i32[k], i32[k + 1])) continue;
      const pfn = source!.devicePage!(n);
      if (pfn <= 0) continue;
      // (It's the same page, if there was one: only what it allows is more.)
      i32[k + 1] = deviceHigh(pfn, can);
      i32[k] = deviceLow(pfn, can);
      if (a === page) there = true;
    }
    if (!there) return -Fault.Bus;
    this.flush(page);
    return -Fault.Device;
  }
  /** What's there of a file around a page of it that was touched is mapped, too. */
  private around(page: number, index: number, m: Mapping, can: number): void {
    const { source } = m;
    if (source?.knownFrame === undefined) return;
    const from = Math.max(
      m.start,
      page - (index % AROUND) * PAGE,
      Math.floor(page / REACH) * REACH,
    );
    const to = Math.min(
      m.end,
      page + (AROUND - (index % AROUND)) * PAGE,
      (Math.floor(page / REACH) + 1) * REACH,
    );
    const { i32 } = this.pool;
    let at = this.entry(from, false);
    for (let a = from; a < to; a += PAGE, at += 2) {
      if (isEntry(i32[at], i32[at + 1])) continue;
      const f = source.knownFrame(index + (a - page) / PAGE);
      if (f > 0) this.set(at, a, f, can);
    }
  }

  private growStack(addr: number): Mapping | null {
    const i = this.indexAt(addr);
    if (i >= this.mappings.length) return null;
    const m = this.mappings[i];
    if (!m.stack || m.end - addr > STACK_LIMIT) return null;
    const start = Math.floor(addr / PAGE) * PAGE;
    if (i > 0 && this.mappings[i - 1].end > start - 16 * PAGE) return null;
    m.start = start;
    return m;
  }

  // ------------------------------------------------------------ mappings

  /** Splits whatever mapping contains `addr`, so that one begins there. */
  private split(addr: number): void {
    const i = this.indexAt(addr);
    const m = this.mappings[i];
    if (m === undefined || m.start >= addr) return;
    const rest: Mapping = {
      ...m,
      start: addr,
      offset: m.source === null ? 0 : m.offset + (addr - m.start),
      stack: false,
    };
    m.source?.mapped(1);
    m.end = addr;
    this.mappings.splice(i + 1, 0, rest);
    if (m.stack) {
      // The part above keeps growing down only if it is the lower one's.
      m.stack = false;
      rest.stack = false;
    }
  }

  /** Does something with the entries of [start, end) there are tables for: where each is, and what page it's for. */
  private each(
    start: number,
    end: number,
    f: (at: number, addr: number) => void,
  ): void {
    for (let a = start; a < end;) {
      const next = Math.min(end, (Math.floor(a / REACH) + 1) * REACH);
      let at = this.entry(a, false);
      if (at < 0) {
        a = this.skip(a, end);
        continue;
      }
      for (; a < next; a += PAGE, at += 2) f(at, a);
    }
  }
  /** The next address there's a table for, or one further on: `a` has none. */
  private skip(a: number, end: number): number {
    const sizes = [FAN * FAN * REACH, FAN * REACH];
    let t = this.root;
    for (const size of sizes) {
      t = this.next(t, Math.floor(a / size) % FAN, false);
      if (t === 0) return Math.min(end, (Math.floor(a / size) + 1) * size);
    }
    return Math.min(end, (Math.floor(a / REACH) + 1) * REACH);
  }
  private dropPages(start: number, end: number): void {
    this.each(start, end, (at) => this.clear(at));
  }

  /** Removes every mapping in [start, end), page-aligned. */
  unmap(start: number, end: number): void {
    end = Math.min(end, SPACE_END);
    const first = this.indexAt(start);
    if (first >= this.mappings.length || this.mappings[first].start >= end)
      return;
    this.split(start);
    this.split(end);
    const i = this.indexAt(start);
    let n = 0;
    while (i + n < this.mappings.length && this.mappings[i + n].start < end) {
      const m = this.mappings[i + n];
      this.dropPages(m.start, m.end);
      m.source?.mapped(-1);
      n++;
    }
    this.mappings.splice(i, n);
    this.changed(start, end);
  }

  /** Maps [m.start, m.end), which must be free. */
  add(m: Mapping): void {
    m.source?.mapped(1);
    const i = this.indexAt(m.start);
    // Anonymous memory next to the same kind of it is one mapping.
    const before = i > 0 ? this.mappings[i - 1] : null;
    if (
      before !== null &&
      before.end === m.start &&
      m.source === null &&
      before.source === null &&
      before.prot === m.prot &&
      !m.shared &&
      !before.shared &&
      !m.stack &&
      !before.stack &&
      before.name === m.name
    ) {
      before.end = m.end;
      return;
    }
    this.mappings.splice(i, 0, m);
  }

  /** A free range of `length` bytes: at `hint` if it's free, else as high as it fits; 0 if there is none. */
  findFree(length: number, hint: number): number {
    if (hint >= MMAP_LOW && hint + length <= MMAP_TOP) {
      const i = this.indexAt(hint);
      if (i >= this.mappings.length || this.mappings[i].start >= hint + length)
        return hint;
    }
    let { top } = this;
    for (let i = this.mappings.length - 1; i >= 0; i--) {
      const m = this.mappings[i];
      if (m.start >= top) continue;
      if (top - m.end >= length && m.end < top) return top - length;
      top = Math.min(top, m.start);
    }
    return top - length >= MMAP_LOW ? top - length : 0;
  }

  /** mprotect: whether all of [start, end) is mapped (else what was is changed up to the hole). */
  protect(start: number, end: number, prot: number): boolean {
    if (end > SPACE_END) return false;
    this.split(start);
    this.split(end);
    const { i32 } = this.pool;
    let at = start;
    for (let i = this.indexAt(start); at < end; i++) {
      const m = this.mappings[i];
      if (m === undefined || m.start > at) break;
      if (m.prot !== prot) {
        m.prot = prot;
        // Writing, and running, are found out about again by a fault.
        const can = prot === 0 ? 0 : Access.Read;
        this.each(m.start, m.end, (k) => {
          const lo = i32[k];
          const hi = i32[k + 1];
          if (!isEntry(lo, hi)) return;
          const pfn = pfnOf(lo, hi);
          const now =
            canOf(lo, hi) & Access.Exec && prot & PROT_EXEC
              ? can | Access.Exec
              : can;
          const device = isDevice(lo, hi);
          i32[k] = device ? deviceLow(pfn, now) : lowWord(pfn, now);
          i32[k + 1] = device ? deviceHigh(pfn, now) : highWord(pfn, now);
        });
      }
      at = m.end;
    }
    this.changed(start, end);
    return at >= end;
  }

  /** madvise(MADV_DONTNEED): private pages are forgotten. */
  discard(start: number, end: number): void {
    this.dropPages(start, end);
    this.changed(start, end);
  }

  /** The address space of a forked child: the same mappings, private pages shared until written. Throws OutOfMemory. */
  fork(): AddressSpace {
    const s = new AddressSpace(this.pool);
    const { i32, refs, first } = this.pool;
    /** A table's copy: of `entries` entries, `levels` above the pages. */
    const copy = (
      from: number,
      to: number,
      entries: number,
      levels: number,
    ): void => {
      const a = from * WORDS;
      const b = to * WORDS;
      for (let i = 0; i < 2 * entries; i += 2) {
        const lo = i32[a + i];
        const hi = i32[a + i + 1];
        if (levels === 0) {
          if (!isEntry(lo, hi)) continue;
          if (isDevice(lo, hi)) {
            // (Shared, as all of it is: both go on as they were.)
            i32[b + i + 1] = hi;
            i32[b + i] = lo;
            continue;
          }
          refs[pfnOf(lo, hi) - first]++;
          i32[b + i + 1] = hi;
          i32[b + i] = i32[a + i] = readOnly(lo);
          s.resident++;
        } else if ((lo & VALID) !== 0)
          copy(
            pfnOf(lo, hi) - first,
            s.next(to, i >> 1, true),
            FAN,
            levels - 1,
          );
      }
    };
    try {
      copy(this.root, s.root, TOP, 3);
      if (this.pins > 0) this.keepPinned(s);
    } catch (e) {
      s.destroy();
      throw e;
    } finally {
      if (loaded === this) this.stale = true;
    }
    s.top = this.top;
    s.mappings = this.mappings.map((m) => ({ ...m }));
    for (const m of s.mappings) m.source?.mapped(1);
    return s;
  }

  /** What a device has of this one's stays this one's, to be written as before; the child, `s`, has copies. */
  private keepPinned(s: AddressSpace): void {
    const { pool } = this;
    const { i32, first } = pool;
    for (const m of this.mappings) {
      if (m.shared) continue;
      this.each(m.start, m.end, (at, addr) => {
        const lo = i32[at];
        const hi = i32[at + 1];
        if (!isEntry(lo, hi)) return;
        const frame = pfnOf(lo, hi) - first;
        if (pool.pinned(frame) === 0) return;
        const can = canOf(lo, hi);
        const theirs = s.entry(addr, true);
        s.set(theirs, addr, pool.copy(frame), can & ~Access.Write);
        if (
          m.prot & PROT_WRITE &&
          can !== 0 &&
          pool.refs[frame] - pool.pinned(frame) === 1
        )
          i32[at] = lowWord(first + frame, can | Access.Write);
      });
    }
  }

  /** Forgets everything (the process ended, or is becoming another program). */
  destroy(): void {
    const { pool } = this;
    const { i32, first } = pool;
    machine.forget(pool.lo(this.root), pool.hi(this.root));
    if (loaded === this) loaded = null;
    const drop = (table: number, entries: number, levels: number): void => {
      const at = table * WORDS;
      for (let i = 0; i < 2 * entries; i += 2) {
        const lo = i32[at + i];
        const hi = i32[at + i + 1];
        if (levels === 0 && isDevice(lo, hi)) continue;
        if (levels === 0 ? isEntry(lo, hi) : (lo & VALID) !== 0) {
          const frame = pfnOf(lo, hi) - first;
          if (levels > 0) drop(frame, FAN, levels - 1);
          else pool.unref(frame);
        }
      }
      pool.unref(table);
    };
    drop(this.root, TOP, 3);
    this.lastReach = -1;
    for (const m of this.mappings) m.source?.mapped(-1);
    this.mappings = [];
    this.resident = 0;
  }

  // ------------------------------------------------------------ the kernel's access

  /** Copies the program's memory out; false (having copied up to there) where it can't be read. */
  read(addr: number, into: Uint8Array): boolean {
    for (let i = 0; i < into.length;) {
      const frame = this.touch(addr + i, Access.Read);
      if (frame < 0) return false;
      const off = (addr + i) % PAGE;
      const n = Math.min(PAGE - off, into.length - i);
      const at = frame * PAGE + off;
      into.set(this.pool.u8.subarray(at, at + n), i);
      i += n;
    }
    return true;
  }
  /** Copies into it; false where it can't be written. */
  write(addr: number, from: Uint8Array): boolean {
    for (let i = 0; i < from.length;) {
      const frame = this.touch(addr + i, Access.Write);
      if (frame < 0) return false;
      const off = (addr + i) % PAGE;
      const n = Math.min(PAGE - off, from.length - i);
      this.pool.u8.set(from.subarray(i, i + n), frame * PAGE + off);
      this.pool.wrote(frame);
      i += n;
    }
    return true;
  }
  /** Zeros some of it. */
  zero(addr: number, length: number): boolean {
    for (let i = 0; i < length;) {
      const frame = this.touch(addr + i, Access.Write);
      if (frame < 0) return false;
      const off = (addr + i) % PAGE;
      const n = Math.min(PAGE - off, length - i);
      this.pool.u8.fill(0, frame * PAGE + off, frame * PAGE + off + n);
      i += n;
    }
    return true;
  }
  /** The bytes of a NUL-terminated string, null if it can't be read or is longer than `max`. */
  readString(addr: number, max: number): Uint8Array | null {
    let out = new Uint8Array(0);
    for (;;) {
      const frame = this.touch(addr, Access.Read);
      if (frame < 0) return null;
      const at = frame * PAGE + (addr % PAGE);
      const n = PAGE - (addr % PAGE);
      const rest = this.pool.u8.subarray(at, at + n);
      const end = rest.indexOf(0);
      const part = end < 0 ? rest : rest.subarray(0, end);
      if (out.length + part.length > max) return null;
      const all = new Uint8Array(out.length + part.length);
      all.set(out);
      all.set(part, out.length);
      if (end >= 0) return all;
      out = all;
      addr += n;
    }
  }
}

const STACK_LIMIT = 8 << 20;
