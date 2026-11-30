// A process's address space: mappings (what mmap made) and the page table
// the emulator's TLBs are filled from. Guest addresses are below 4 GiB, so
// an address is a non-negative number and a page number has 20 bits.
//
// Pages appear when they're touched: anonymous ones as the zero frame until
// written, a file's from its page cache (shared with every other mapping of
// it). A private page is writable only while its frame has one reference;
// writing it otherwise copies it (fork and private file mappings alike).
import { PAGE, ZERO_FRAME } from "./pool";
import type { Pool } from "./pool";

export const PROT_READ = 1;
export const PROT_WRITE = 2;
export const PROT_EXEC = 4;

/** Addresses end here. */
export const SPACE_END = 0x100000000;
/** How many pages that is. */
const PAGES = SPACE_END / PAGE;
/** Changes of translations that are remembered (a power of two). */
export const CHANGES = 32;
/** The lowest address mmap gives out, and where it starts looking from (downwards). */
const MMAP_LOW = 0x10000;
export const MMAP_TOP = 0xe0000000;

/** What a file mapping gets its pages from. */
export interface PageSource {
  /** Page `index`'s frame, with a reference for the caller; 0 past the end of the file (or if it can't be read), -1 if there's no memory for it, -2 if it isn't there yet. */
  pageFrame(index: number): number;
  /** A page of it is about to be mapped writable and shared: what's said of that as pageFrame does (or more than 0). */
  markDirty?(index: number): number;
  /** Mappings of it come and go (and keep it alive). */
  mapped(delta: number): void;
  /** Translations of code in it, by the mapping (jit.ts); forgotten when it's written. */
  code?: Map<string, object> | undefined;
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
  /** What /proc/PID/maps calls it. */
  name: string;
  /** The translations of code in it (jit.ts): shared by every process that maps the same code the same way. */
  code: object | null;
  /** Some private page of a file's was written: its code is its own. */
  modified?: boolean;
};

// Page table entries: frame << 4, and what the CPU may do with the page
// now. W is clear while the page must be copied or its first write noticed.
export const PTE_R = 1;
export const PTE_W = 2;
export const PTE_X = 4;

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
}
const unavailable = (frame: number): number => (frame === 0 ? -Fault.Bus : frame === -2 ? -Fault.Wait : -Fault.OutOfMemory);

export class AddressSpace {
  /** Sorted by address, not overlapping. */
  mappings: Mapping[] = [];
  /** The page table: 1024 entries of 1024 each, made as needed. */
  private tables: (Int32Array | null)[] = new Array(1024).fill(null);
  /** Counts changes that make cached translations wrong, which the threads' TLBs then forget (Cpu.sync). */
  version = 1;
  /** The pages that each of the last changes was about: [first, end), by the version it made. */
  readonly changes = new Int32Array(2 * CHANGES);
  /** The same for code: what the JIT's lookups depend on. */
  codeVersion = 1;
  /** Pages with a frame of their own or a file's: the resident set. */
  resident = 0;
  users = 1;

  constructor(readonly pool: Pool) {}

  // ------------------------------------------------------------ pages

  /** The page table entry of page `vpn` (0: none). */
  pte(vpn: number): number {
    const t = this.tables[vpn >>> 10];
    return t === null ? 0 : t[vpn & 1023];
  }
  private setPte(vpn: number, pte: number): void {
    let t = this.tables[vpn >>> 10];
    if (t === null) t = this.tables[vpn >>> 10] = new Int32Array(1024);
    const old = t[vpn & 1023];
    if (old !== 0) this.pool.unref(old >>> 4);
    else if (pte !== 0) this.resident++;
    if (pte === 0 && old !== 0) this.resident--;
    t[vpn & 1023] = pte;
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

  /** The translations of pages [first, end) aren't what they were. */
  private changed(first: number, end: number): void {
    const i = (++this.version & (CHANGES - 1)) << 1;
    this.changes[i] = Math.max(0, Math.min(first, PAGES));
    this.changes[i + 1] = Math.max(0, Math.min(end, PAGES));
  }

  /** The page at `addr` made ready for `access`: its frame, or minus a Fault. */
  touch(addr: number, access: Access): number {
    const vpn = Math.floor(addr / PAGE);
    if (vpn >= 0x100000 || addr < 0) return -Fault.Unmapped;
    const pte = this.pte(vpn);
    if ((pte & access) !== 0) return pte >>> 4;
    let m = this.find(addr);
    if (m === null) {
      m = this.growStack(addr);
      if (m === null) return -Fault.Unmapped;
    }
    if ((m.prot & access) === 0) return -Fault.Protection;
    const can = (m.prot & PROT_READ ? PTE_R : 0) | (m.prot & PROT_EXEC ? PTE_X : 0);
    const pool = this.pool;
    let frame = pte >>> 4;
    if (frame === 0) {
      if (m.source === null) {
        if (access !== Access.Write && !m.shared) {
          this.setPte(vpn, (ZERO_FRAME << 4) | can);
          return ZERO_FRAME;
        }
        if (pool.room === 0) return -Fault.OutOfMemory;
        frame = pool.allocZeroed();
        this.setPte(vpn, (frame << 4) | can | (m.prot & PROT_WRITE ? PTE_W : 0));
        return frame;
      }
      const index = Math.floor((m.offset + (vpn * PAGE - m.start)) / PAGE);
      frame = m.source.pageFrame(index);
      if (frame <= 0) return unavailable(frame);
      this.setPte(vpn, (frame << 4) | can);
      if (access !== Access.Write) return frame;
    }
    if (access !== Access.Write) {
      // Mapped with less than the mapping allows (mprotect gave more).
      pool.ref(frame);
      this.setPte(vpn, (frame << 4) | can | (pte & PTE_W));
      return frame;
    }
    if (m.shared) {
      const marked = m.source?.markDirty?.(Math.floor((m.offset + (vpn * PAGE - m.start)) / PAGE)) ?? 1;
      if (marked <= 0) return unavailable(marked);
      pool.ref(frame);
      this.setPte(vpn, (frame << 4) | can | PTE_W);
      return frame;
    }
    if (frame !== ZERO_FRAME && pool.refs[frame] === 1) {
      m.modified = true;
      pool.ref(frame);
      this.setPte(vpn, (frame << 4) | can | PTE_W);
      return frame;
    }
    if (pool.room === 0) return -Fault.OutOfMemory;
    const copy = frame === ZERO_FRAME ? pool.allocZeroed() : pool.copy(frame);
    this.setPte(vpn, (copy << 4) | can | PTE_W);
    // Other threads (and this one) may have the old frame in their TLBs.
    this.changed(vpn, vpn + 1);
    m.modified = true;
    if (can & PTE_X) this.codeChanged(m);
    return copy;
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

  private codeChanged(m: Mapping): void {
    m.code = null;
    this.codeVersion++;
  }

  /** Code that was written is to be run as it is now (fence.i). */
  flushCode(): void {
    for (const m of this.mappings) if (m.source === null || m.shared || m.modified) m.code = null;
    this.codeVersion++;
  }

  // ------------------------------------------------------------ mappings

  /** Splits whatever mapping contains `addr`, so that one begins there. */
  private split(addr: number): void {
    const i = this.indexAt(addr);
    const m = this.mappings[i];
    if (m === undefined || m.start >= addr) return;
    const rest: Mapping = { ...m, start: addr, offset: m.source === null ? 0 : m.offset + (addr - m.start), stack: false, code: null };
    m.source?.mapped(1);
    m.end = addr;
    if (m.code !== null) this.codeChanged(m);
    this.mappings.splice(i + 1, 0, rest);
    if (m.stack) {
      // The part above keeps growing down only if it is the lower one's.
      m.stack = false;
      rest.stack = false;
    }
  }

  private dropPages(start: number, end: number): void {
    const from = start / PAGE;
    const to = end / PAGE;
    for (let vpn = from; vpn < to; ) {
      const t = this.tables[vpn >>> 10];
      const next = Math.min(to, ((vpn >>> 10) + 1) * 1024);
      if (t !== null)
        for (; vpn < next; vpn++) {
          const pte = t[vpn & 1023];
          if (pte === 0) continue;
          this.pool.unref(pte >>> 4);
          t[vpn & 1023] = 0;
          this.resident--;
        }
      vpn = next;
    }
  }

  /** Removes every mapping in [start, end), page-aligned. */
  unmap(start: number, end: number): void {
    end = Math.min(end, SPACE_END);
    const first = this.indexAt(start);
    if (first >= this.mappings.length || this.mappings[first].start >= end) return;
    this.split(start);
    this.split(end);
    const i = this.indexAt(start);
    let n = 0;
    while (i + n < this.mappings.length && this.mappings[i + n].start < end) {
      const m = this.mappings[i + n];
      this.dropPages(m.start, m.end);
      m.source?.mapped(-1);
      if (m.prot & PROT_EXEC) this.codeVersion++;
      n++;
    }
    this.mappings.splice(i, n);
    this.changed(start / PAGE, end / PAGE);
  }

  /** Maps [m.start, m.end), which must be free. */
  add(m: Mapping): void {
    m.source?.mapped(1);
    const i = this.indexAt(m.start);
    // Anonymous memory next to the same kind of it is one mapping.
    const before = i > 0 ? this.mappings[i - 1] : null;
    if (before !== null && before.end === m.start && m.source === null && before.source === null && before.prot === m.prot && !m.shared && !before.shared && !m.stack && !before.stack && before.name === m.name && !(m.prot & PROT_EXEC)) {
      before.end = m.end;
      return;
    }
    this.mappings.splice(i, 0, m);
    if (m.prot & PROT_EXEC) this.codeVersion++;
  }

  /** A free range of `length` bytes: at `hint` if it's free, else as high as it fits below MMAP_TOP; 0 if there is none. */
  findFree(length: number, hint: number): number {
    if (hint >= MMAP_LOW && hint + length <= MMAP_TOP) {
      const i = this.indexAt(hint);
      if (i >= this.mappings.length || this.mappings[i].start >= hint + length) return hint;
    }
    let top = MMAP_TOP - this.pool.slide.mappings;
    for (let i = this.mappings.length - 1; i >= 0; i--) {
      const m = this.mappings[i];
      if (m.start >= top) continue;
      if (top - m.end >= length && m.end < top) return top - length;
      top = Math.min(top, m.start);
    }
    return top - length >= MMAP_LOW ? top - length : 0;
  }

  /** mprotect: whether all of [start, end) is mapped (else what was is changed up to the hole, as on Linux). */
  protect(start: number, end: number, prot: number): boolean {
    if (end > SPACE_END) return false;
    this.split(start);
    this.split(end);
    let at = start;
    for (let i = this.indexAt(start); at < end; i++) {
      const m = this.mappings[i];
      if (m === undefined || m.start > at) break;
      if (m.prot !== prot) {
        if ((m.prot | prot) & PROT_EXEC) this.codeChanged(m);
        m.prot = prot;
        const can = (prot & PROT_READ ? PTE_R : 0) | (prot & PROT_EXEC ? PTE_X : 0);
        for (let vpn = m.start / PAGE; vpn < m.end / PAGE; vpn++) {
          const t = this.tables[vpn >>> 10];
          if (t === null) {
            vpn |= 1023;
            continue;
          }
          const pte = t[vpn & 1023];
          // Writing is found out about again by a fault.
          if (pte !== 0) t[vpn & 1023] = (pte & ~15) | can;
        }
      }
      at = m.end;
    }
    this.changed(start / PAGE, end / PAGE);
    return at >= end;
  }

  /** Moves the pages of [from, from + length) to `to` (mremap). */
  move(from: number, to: number, length: number): void {
    for (let i = 0; i < length; i += PAGE) {
      const pte = this.pte((from + i) / PAGE);
      if (pte === 0) continue;
      this.pool.ref(pte >>> 4);
      this.setPte((to + i) / PAGE, pte & ~PTE_W);
      this.setPte((from + i) / PAGE, 0);
    }
    this.changed(from / PAGE, (from + length) / PAGE);
  }

  /** madvise(MADV_DONTNEED): private pages are forgotten. */
  discard(start: number, end: number): void {
    this.dropPages(start, end);
    this.changed(start / PAGE, end / PAGE);
  }

  /** The address space of a forked child: the same mappings, private pages shared until written. */
  fork(): AddressSpace {
    const s = new AddressSpace(this.pool);
    s.mappings = this.mappings.map((m) => ({ ...m }));
    for (const m of s.mappings) m.source?.mapped(1);
    const refs = this.pool.refs;
    for (let i = 0; i < 1024; i++) {
      const t = this.tables[i];
      if (t === null) continue;
      const copy = new Int32Array(1024);
      for (let k = 0; k < 1024; k++) {
        const pte = t[k];
        if (pte === 0) continue;
        refs[pte >>> 4]++;
        copy[k] = t[k] = pte & ~PTE_W;
      }
      s.tables[i] = copy;
    }
    s.resident = this.resident;
    this.changed(0, 0x100000);
    return s;
  }

  /** Forgets everything (the process ended, or is becoming another program). */
  destroy(): void {
    for (let i = 0; i < 1024; i++) {
      const t = this.tables[i];
      if (t === null) continue;
      for (let k = 0; k < 1024; k++) if (t[k] !== 0) this.pool.unref(t[k] >>> 4);
      this.tables[i] = null;
    }
    for (const m of this.mappings) m.source?.mapped(-1);
    this.mappings = [];
    this.resident = 0;
    this.changed(0, 0x100000);
    this.codeVersion++;
  }

  // ------------------------------------------------------------ the kernel's access

  /** Copies guest memory out; false (having copied up to there) where it can't be read. */
  read(addr: number, into: Uint8Array): boolean {
    for (let i = 0; i < into.length; ) {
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
  /** Copies into guest memory; false where it can't be written. */
  write(addr: number, from: Uint8Array): boolean {
    for (let i = 0; i < from.length; ) {
      const frame = this.touch(addr + i, Access.Write);
      if (frame < 0) return false;
      const off = (addr + i) % PAGE;
      const n = Math.min(PAGE - off, from.length - i);
      this.pool.u8.set(from.subarray(i, i + n), frame * PAGE + off);
      i += n;
    }
    return true;
  }
  /** Zeros guest memory. */
  zero(addr: number, length: number): boolean {
    for (let i = 0; i < length; ) {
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
    const out: number[] = [];
    for (;;) {
      const frame = this.touch(addr, Access.Read);
      if (frame < 0) return null;
      const u8 = this.pool.u8;
      const at = frame * PAGE + (addr % PAGE);
      const n = PAGE - (addr % PAGE);
      for (let i = 0; i < n; i++) {
        const c = u8[at + i];
        if (c === 0) return Uint8Array.from(out);
        if (out.length >= max) return null;
        out.push(c);
      }
      addr += n;
    }
  }
}

const STACK_LIMIT = 8 << 20;
