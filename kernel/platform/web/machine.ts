// The CPU programs run on: packages/x86-64.js, behind what the kernel's C has
// for user mode (platform/user.h, platform/x86_64/): threads' contexts laid
// out as that has them, and page tables as src/posix/space.ts makes them,
// which are walked here. It's in the POSIX agent's worker, with the kernel
// whose programs it runs: what it makes JavaScript of is made of its own
// words and numbers alone, whatever a program's bytes are.
import { createX86, Exit } from "x86-64.js";

/** Memory, by the address the kernel's C would have it at. */
export type Memory = {
  bytes: Uint8Array;
  lo: number;
  hi: number;
  phys: number;
};

// A context (platform/user.h), in bytes.
const RIP = 128;
const FLAGS = 136;
const TP = 272;
const CODE = 284;
const ADDRESS = 288;
const ERROR = 296;
const BASES = 312;
const SEGMENTS = 340;
const FP = 512;
/** XSAVE's area: the x87's, SSE's and AVX's. */
const FP_BYTES = 832;
/** (intrinsics.ts's CONTEXT_BYTES.) */
export const CONTEXT_BYTES = FP + FP_BYTES;

const RSP = 4;
const R10 = 10;
const R11 = 11;
/** What flags are a program's, and those that are always set. */
const PROGRAMS = 0x40dd5;
const ALWAYS = 0x202;
const INVALID_OPCODE = 6;
/** What a call is made with, as the CPU says it. */
const SYSENTER = 1;

// A page table's entry (its lower word; the upper one's sign: not to be run).
const PRESENT = 1;
const WRITABLE = 2;
const READ = 1;
const WRITE = 2;
const PAGE = 4096;

export type Machine = ReturnType<typeof createMachine>;

export function createMachine(
  /** Where programs' memory and page tables are. */
  memory: Memory,
  /** Where a context is. */
  context: (address: number) => { bytes: Uint8Array; offset: number },
  now: () => number,
  /** Whether somebody waits for the kernel. */
  waited: () => boolean,
) {
  const { bytes } = memory;
  const words = new Int32Array(
    bytes.buffer,
    bytes.byteOffset,
    bytes.length >> 2,
  );
  const first = memory.phys / PAGE;
  /** The top table of what it runs in, as a word of the memory; -1: none. */
  let root = -1;

  /** The table, as a word of the memory, that an entry leads to; -1 if it doesn't. */
  const next = (table: number, index: number): number => {
    const lo = words[table + 2 * index];
    if ((lo & PRESENT) === 0) return -1;
    return frameOf(lo, words[table + 2 * index + 1]) * (PAGE / 4);
  };
  const frameOf = (lo: number, hi: number): number =>
    (hi & 0xfffff) * 0x100000 + (lo >>> 12) - first;
  function translate(page: number, access: number): number {
    let t = next(root, Math.floor(page / 2 ** 27) & 511);
    if (t >= 0) t = next(t, Math.floor(page / 2 ** 18) & 511);
    if (t >= 0) t = next(t, (page >>> 9) & 511);
    if (t < 0) return -1;
    const at = t + 2 * (page & 511);
    const lo = words[at];
    const hi = words[at + 1];
    if ((lo & PRESENT) === 0) return -1;
    if (access === WRITE ? (lo & WRITABLE) === 0 : access !== READ && hi < 0)
      return -1;
    return frameOf(lo, hi) * PAGE;
  }

  const cpu = createX86({
    memory: bytes.buffer,
    byteOffset: bytes.byteOffset,
    byteLength: bytes.length,
    translate,
    name: "x86-64.js on TypeScriptOS",
  });
  const { registers } = cpu;

  // The context whose registers it has, as that was left: who changes it in
  // the meantime changes it there.
  let last: Views | null = null;
  const fpLeft = new Int32Array(FP_BYTES / 4);
  type Views = {
    words: Int32Array;
    segments: Uint16Array;
    fp: Uint8Array;
    fpWords: Int32Array;
  };
  const views = new Map<number, Views>();
  function viewsOf(address: number): Views {
    let v = views.get(address);
    if (v === undefined) {
      const { bytes: b, offset } = context(address);
      const at = b.byteOffset + offset;
      v = {
        words: new Int32Array(b.buffer, at, FP / 4),
        segments: new Uint16Array(b.buffer, at + SEGMENTS, 6),
        fp: new Uint8Array(b.buffer, at + FP, FP_BYTES),
        fpWords: new Int32Array(b.buffer, at + FP, FP_BYTES / 4),
      };
      views.set(address, v);
    }
    return v;
  }
  const u64 = (w: Int32Array, at: number): number =>
    (w[at >> 2] >>> 0) + (w[(at >> 2) + 1] >>> 0) * 4294967296;
  const put = (w: Int32Array, at: number, v: number): void => {
    w[at >> 2] = v % 4294967296;
    w[(at >> 2) + 1] = Math.floor(v / 4294967296);
  };

  function enter(v: Views): void {
    const { words: w } = v;
    for (let i = 0; i < RIP / 4 + 2; i++) registers[i] = w[i];
    cpu.flags = w[FLAGS / 4];
    cpu.fsBase = u64(w, BASES);
    cpu.gsBase = u64(w, BASES + 8);
    let same = last === v;
    for (let i = 0; same && i < fpLeft.length; i++)
      same = fpLeft[i] === v.fpWords[i];
    if (!same) cpu.restoreFp(v.fp);
  }
  function leave(v: Views): void {
    const { words: w } = v;
    for (let i = 0; i < RIP / 4 + 2; i++) w[i] = registers[i];
    w[FLAGS / 4] = (cpu.flags & PROGRAMS) | ALWAYS;
    w[FLAGS / 4 + 1] = 0;
    put(w, BASES, cpu.fsBase);
    put(w, BASES + 8, cpu.gsBase);
    if ((v.segments[4] & ~3) === 0) put(w, TP, cpu.fsBase);
    cpu.saveFp(v.fp);
    fpLeft.set(v.fpWords);
    last = v;
  }

  return {
    forget(address: number): void {
      if (root === (address - memory.lo - memory.hi * 2 ** 32) / 4) root = -1;
    },
    flush: (address: number): void => cpu.flush(Math.floor(address / PAGE)),
    flushAll: (): void => cpu.flushAll(),
    code(address: number): void {
      cpu.wrote(address - memory.lo - memory.hi * 2 ** 32);
    },
    /** As jsos_user_run (platform/user.h). */
    run(address: number, table: number, until: number): number {
      const top = (table - memory.lo - memory.hi * 2 ** 32) / 4;
      if (top !== root) {
        root = top;
        cpu.flushAll();
      }
      const v = viewsOf(address);
      enter(v);
      let why: number = cpu.run(() => now() >= until || waited());
      leave(v);
      const { words: w } = v;
      w[CODE / 4] = cpu.code;
      w[ERROR / 4] = cpu.error;
      put(w, ADDRESS, cpu.address);
      if (why === Exit.Call) {
        if (cpu.code === SYSENTER) {
          // Where the program says it goes on (platform/x86_64/user_entry.S).
          for (const k of [0, 1]) w[2 * RSP + k] = w[2 * R10 + k];
          put(w, RIP, u64(w, 8 * R11) - 2);
        } else {
          // (syscall isn't one of this system's.)
          why = Exit.Exception;
          w[CODE / 4] = INVALID_OPCODE;
        }
      }
      return why;
    },
  };
}
