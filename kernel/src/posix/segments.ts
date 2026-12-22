// x86-64's segments, for programs that run 32-bit code besides their own
// (Windows' programs, as Wine runs them): a process's LDT, and FS's and GS's
// bases, which sysarch sets and gets (abi.ts's SYSARCH). What's written into
// an LDT is checked here: code or data of ring 3's, nothing else (no gates,
// no system segments). What a thread is to run with is checked by the
// machine as it's loaded (platform/x86_64/user.c).
import { I386_LDT_ARGS, LDT_ENTRIES, SYSARCH } from "./abi";
import { int, ulong } from "./calls";
import type { Cpu } from "./cpu";
import * as E from "./errno";
import { fail } from "./errno";
import { OutOfMemory } from "./pool";
import type { HostMemory } from "./pool";
import type { Kernel, Process, Thread } from "./process";

/** LDTs there can be at once, each 64 KiB of the kernel's (a part kept for root's processes). */
const LDT_MAX = 64;
const LDT_BYTES = LDT_ENTRIES * 8;
/** Where a program's addresses end. */
const USER_END = 2 ** 47;

/** Processes' LDTs: memory that's used again, as there's no giving it back. */
export class Ldts {
  private readonly free: HostMemory[] = [];
  private used = 0;
  constructor(private readonly kernel: Kernel) {}
  /** One with nothing in it. */
  take(): HostMemory {
    if (this.used >= this.kernel.room(LDT_MAX)) fail(E.ENOMEM);
    let m = this.free.pop();
    if (m === undefined) {
      try {
        m = this.kernel.host.memory(LDT_BYTES);
      } catch (e) {
        if (e instanceof OutOfMemory) fail(E.ENOMEM);
        throw e;
      }
    } else m.bytes.fill(0);
    this.used++;
    return m;
  }
  give(m: HostMemory): void {
    this.used--;
    this.free.push(m);
  }
}

/** A thread uses its process's LDT. */
export function useLdt(p: Process, cpu: Cpu): void {
  if (p.ldt === null) cpu.setLdt(0, 0);
  else cpu.setLdt(p.ldt.lo, p.ldt.hi);
}

/** A process that ends, or is another program now, has none. */
export function dropLdt(p: Process): void {
  if (p.ldt === null) return;
  p.kernel.ldts.give(p.ldt);
  p.ldt = null;
}

/** A fork's child has a copy of its parent's, which `cpu` uses. */
export function forkLdt(from: Process, to: Process, cpu: Cpu): void {
  if (from.ldt !== null) {
    to.ldt = to.kernel.ldts.take();
    to.ldt.bytes.set(from.ldt.bytes);
  }
  useLdt(to, cpu);
}

/** What I386_GET_LDT and I386_SET_LDT are given. */
function ldtArgs(
  t: Thread,
  at: number,
): { start: number; num: number; descs: number } {
  const b = t.readBytes(at, I386_LDT_ARGS.size);
  return {
    start: I386_LDT_ARGS.get(b, "start"),
    num: I386_LDT_ARGS.get(b, "num"),
    descs: I386_LDT_ARGS.get(b, "descs"),
  };
}

/** Descriptors from `start` on, so many as there are of them: how many. */
function getLdt(t: Thread, at: number): number {
  const { start, num, descs } = ldtArgs(t, at);
  if (start >= LDT_ENTRIES) fail(E.EINVAL);
  const n = Math.min(num, LDT_ENTRIES - start);
  const ldt = t.proc.ldt;
  t.writeBytes(
    descs,
    ldt === null
      ? new Uint8Array(8 * n)
      : ldt.bytes.subarray(8 * start, 8 * (start + n)),
  );
  return n;
}

/**
 * Descriptors from `start` on (descs null: empty ones, and with start and
 * num 0 all of them): `start`. Each is empty (0) or a segment of ring 3's,
 * code that isn't conforming or data, present or not; the CPU doesn't write
 * them (they're accessed already).
 */
function setLdt(t: Thread, at: number): number {
  const p = t.proc;
  const { start, descs, num: given } = ldtArgs(t, at);
  const num = descs === 0 && start === 0 && given === 0 ? LDT_ENTRIES : given;
  if (start >= LDT_ENTRIES || num > LDT_ENTRIES - start) fail(E.EINVAL);
  if (descs === 0) {
    p.ldt?.bytes.fill(0, 8 * start, 8 * (start + num));
    return start;
  }
  const b = t.readBytes(descs, 8 * num);
  const d = new DataView(b.buffer);
  for (let i = 0; i < num; i++) {
    const hi = d.getUint32(8 * i + 4, true);
    if (hi === 0 && d.getUint32(8 * i, true) === 0) continue;
    if (!(hi & (1 << 12))) fail(E.EINVAL);
    if (((hi >>> 13) & 3) !== 3 || ((hi >>> 8) & 0xc) === 0xc) fail(E.EACCES);
    d.setUint32(8 * i + 4, hi | (1 << 8), true);
  }
  if (p.ldt === null) {
    p.ldt = p.kernel.ldts.take();
    for (const other of p.threads) useLdt(p, other.cpu);
  }
  p.ldt.bytes.set(b, 8 * start);
  return start;
}

/** An address of the program's that FS's or GS's base is to be. */
function base(t: Thread, at: number): number {
  const v = t.readU64(at);
  return v < USER_END ? v : fail(E.EINVAL);
}

/** sysarch(op, void *): x86-64's. */
export function sysarch(t: Thread, cpu: Cpu): number {
  if (__JSOS_USER_ARCH__ !== "x86_64") fail(E.EINVAL);
  const at = ulong(cpu, 1);
  switch (int(cpu, 0)) {
    case SYSARCH.I386_GET_LDT:
      return getLdt(t, at);
    case SYSARCH.I386_SET_LDT:
      return setLdt(t, at);
    case SYSARCH.AMD64_GET_FSBASE:
      t.writeBytes(at, cpu.bases.slice(0, 8));
      return 0;
    case SYSARCH.AMD64_SET_FSBASE:
      cpu.tp = base(t, at);
      return 0;
    case SYSARCH.AMD64_GET_GSBASE:
      t.writeBytes(at, cpu.bases.slice(8, 16));
      return 0;
    case SYSARCH.AMD64_SET_GSBASE:
      cpu.gsBase = base(t, at);
      return 0;
  }
  return fail(E.EINVAL);
}
