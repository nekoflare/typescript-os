// Port I/O, MSRs and physical memory for the drivers in src/hw/. Values
// are unsigned (>>> 0) numbers; 64-bit ones are exact below 2^53, which
// addresses always are.
//
// Port I/O, MSRs and CPUID are x86's instructions, inline (asm): on another
// architecture they throw, and the asm isn't compiled there, so the drivers
// built on them still compile. What runs them is behind __JSOS_ARCH__
// checks itself (main.ts, input.ts, power.ts). Physical memory is the
// platform's (platform/hw.c), which maps it.
import { asm, mapPhys, physRead, physWrite } from "jsos:intrinsics";

function x86Only(what: string): never {
  throw new Error(`${what} is x86-64's (this kernel is ${__JSOS_ARCH__}'s)`);
}

export function inb(port: number): number {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("port I/O");
  return asm.volatile("inb %w[p], %b[v]", {
    out: { v: ["=a", "u8"] },
    in: { p: ["Nd", "u16", port] },
  }).v;
}
export function inw(port: number): number {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("port I/O");
  return asm.volatile("inw %w[p], %w[v]", {
    out: { v: ["=a", "u16"] },
    in: { p: ["Nd", "u16", port] },
  }).v;
}
export function inl(port: number): number {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("port I/O");
  return asm.volatile("inl %w[p], %k[v]", {
    out: { v: ["=a", "u32"] },
    in: { p: ["Nd", "u16", port] },
  }).v;
}
export function outb(port: number, v: number): void {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("port I/O");
  asm.volatile("outb %b[v], %w[p]", {
    in: { v: ["a", "u8", v], p: ["Nd", "u16", port] },
  });
}
export function outw(port: number, v: number): void {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("port I/O");
  asm.volatile("outw %w[v], %w[p]", {
    in: { v: ["a", "u16", v], p: ["Nd", "u16", port] },
  });
}
export function outl(port: number, v: number): void {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("port I/O");
  asm.volatile("outl %k[v], %w[p]", {
    in: { v: ["a", "u32", v], p: ["Nd", "u16", port] },
  });
}

const TWO_32 = 4294967296;

/** An MSR as a number (exact below 2^53). */
export function rdmsr(msr: number): number {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("rdmsr");
  const { lo, hi } = asm.volatile("rdmsr", {
    out: { lo: ["=a", "u32"], hi: ["=d", "u32"] },
    in: { msr: ["c", "u32", msr] },
  });
  return hi * TWO_32 + lo;
}
export function wrmsr(msr: number, value: number): void {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("wrmsr");
  asm.volatile("wrmsr", {
    in: {
      msr: ["c", "u32", msr],
      lo: ["a", "u32", value % TWO_32],
      hi: ["d", "u32", Math.floor(value / TWO_32)],
    },
    clobber: ["memory"],
  });
}

/** CPUID leaf (and subleaf) as [eax, ebx, ecx, edx]. */
export function cpuidRegs(
  leaf: number,
  subleaf = 0,
): [number, number, number, number] {
  if (__JSOS_ARCH__ !== "x86_64") return x86Only("CPUID");
  const { a, b, c, d } = asm.volatile("cpuid", {
    out: {
      a: ["=a", "u32"],
      b: ["=b", "u32"],
      c: ["=c", "u32"],
      d: ["=d", "u32"],
    },
    in: { leaf: ["a", "u32", leaf], sub: ["c", "u32", subleaf] },
  });
  return [a, b, c, d];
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
