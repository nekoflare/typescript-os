// Port I/O, MSRs and physical memory for the drivers in src/hw/, over the
// raw intrinsics in platform/hw.c. Values are unsigned (>>> 0) numbers;
// 64-bit ones are exact below 2^53, which addresses always are.
//
// Port I/O, MSRs and CPUID are x86's: on another architecture they throw,
// and their intrinsics aren't referenced (src/arch.d.ts), so the drivers
// built on them still compile there. What runs them is behind
// __JSOS_ARCH__ checks itself (main.ts, input.ts, power.ts).
import {
  cpuid,
  mapPhys,
  msrRead,
  msrWrite,
  physRead,
  physWrite,
  portRead,
  portWrite,
} from "jsos:intrinsics";

function x86Only(what: string): never {
  throw new Error(`${what} is x86-64's (this kernel is ${__JSOS_ARCH__}'s)`);
}

export const inb = (port: number): number =>
  __JSOS_ARCH__ === "x86_64" ? portRead(port, 8) : x86Only("port I/O");
export const inw = (port: number): number =>
  __JSOS_ARCH__ === "x86_64" ? portRead(port, 16) : x86Only("port I/O");
export const inl = (port: number): number =>
  __JSOS_ARCH__ === "x86_64" ? portRead(port, 32) : x86Only("port I/O");
export const outb = (port: number, v: number): void =>
  __JSOS_ARCH__ === "x86_64" ? portWrite(port, 8, v) : x86Only("port I/O");
export const outw = (port: number, v: number): void =>
  __JSOS_ARCH__ === "x86_64" ? portWrite(port, 16, v) : x86Only("port I/O");
export const outl = (port: number, v: number): void =>
  __JSOS_ARCH__ === "x86_64" ? portWrite(port, 32, v) : x86Only("port I/O");

const TWO_32 = 4294967296;

/** An MSR as a number (exact below 2^53). */
export function rdmsr(msr: number): number {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("rdmsr");
  return msrRead(msr, true) * TWO_32 + msrRead(msr, false);
}
export function wrmsr(msr: number, value: number): void {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("wrmsr");
  msrWrite(msr, value % TWO_32, Math.floor(value / TWO_32));
}

/** CPUID leaf (and subleaf) as [eax, ebx, ecx, edx]. */
export function cpuidRegs(
  leaf: number,
  subleaf = 0,
): [number, number, number, number] {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("CPUID");
  return [
    cpuid(leaf, subleaf, 0),
    cpuid(leaf, subleaf, 1),
    cpuid(leaf, subleaf, 2),
    cpuid(leaf, subleaf, 3),
  ];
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
