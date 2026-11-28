// Port I/O, MSRs and physical memory for the drivers in src/hw/, over the
// raw intrinsics in platform/hw.c. Values are unsigned (>>> 0) numbers;
// 64-bit ones are exact below 2^53, which addresses always are.
import { cpuid, mapPhys, msrRead, msrWrite, physRead, physWrite, portRead, portWrite } from "jsos:intrinsics";

export const inb = (port: number): number => portRead(port, 8);
export const inw = (port: number): number => portRead(port, 16);
export const inl = (port: number): number => portRead(port, 32);
export const outb = (port: number, v: number): void => portWrite(port, 8, v);
export const outw = (port: number, v: number): void => portWrite(port, 16, v);
export const outl = (port: number, v: number): void => portWrite(port, 32, v);

const TWO_32 = 4294967296;

/** An MSR as a number (exact below 2^53). */
export function rdmsr(msr: number): number {
  return msrRead(msr, true) * TWO_32 + msrRead(msr, false);
}
export function wrmsr(msr: number, value: number): void {
  msrWrite(msr, value % TWO_32, Math.floor(value / TWO_32));
}

/** CPUID leaf (and subleaf) as [eax, ebx, ecx, edx]. */
export function cpuidRegs(leaf: number, subleaf = 0): [number, number, number, number] {
  return [cpuid(leaf, subleaf, 0), cpuid(leaf, subleaf, 1), cpuid(leaf, subleaf, 2), cpuid(leaf, subleaf, 3)];
}

/** Maps a device register at physical `addr` (uncached), for physRead/physWrite. */
export function mapPhysRegister(addr: number, length: number): void {
  mapPhys(addr, length, true);
}

/** Whether bit `n` (0-31) of `v` is set. */
export const bit = (v: number, n: number): boolean => ((v >>> n) & 1) === 1;

/** `n` hex digits of `v`, with 0x. */
export function hex(v: number, n = 0): string {
  let s = v.toString(16);
  while (s.length < n) s = "0" + s;
  return "0x" + s;
}

/**
 * A window onto physical memory (a table, a device's registers), mapped when
 * made: reads and writes take offsets from `base`, little-endian.
 */
export class Phys {
  constructor(
    readonly base: number,
    readonly length: number,
    uncached = false,
  ) {
    mapPhys(base, length, uncached);
  }
  u8(off: number): number {
    return physRead(this.base + off, 8);
  }
  u16(off: number): number {
    return physRead(this.base + off, 16);
  }
  u32(off: number): number {
    return physRead(this.base + off, 32);
  }
  /** Two 32-bit reads, low half first. */
  u64(off: number): number {
    const lo = this.u32(off);
    return this.u32(off + 4) * TWO_32 + lo;
  }
  w8(off: number, v: number): void {
    physWrite(this.base + off, 8, v);
  }
  w16(off: number, v: number): void {
    physWrite(this.base + off, 16, v);
  }
  w32(off: number, v: number): void {
    physWrite(this.base + off, 32, v);
  }
  /** `n` bytes as Latin-1 text (signatures, OEM IDs), trailing spaces and NULs dropped. */
  ascii(off: number, n: number): string {
    let s = "";
    for (let i = 0; i < n; i++) s += String.fromCharCode(this.u8(off + i));
    let end = s.length;
    while (end > 0 && (s[end - 1] === " " || s[end - 1] === "\0")) end--;
    return s.slice(0, end);
  }
  /** The bytes [off, off + n) summed, mod 256 (ACPI checksums make it 0). */
  sum(off: number, n: number): number {
    let s = 0;
    for (let i = 0; i < n; i++) s = (s + this.u8(off + i)) & 0xff;
    return s;
  }
}
