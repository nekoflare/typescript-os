// Memory that devices read and write themselves (bus mastering): rings,
// contexts, transfer buffers. It comes from the platform allocator in whole
// pages, physically contiguous (platform/hw.c: dmaAlloc), and is never
// freed: drivers allocate what they need when they start and reuse it.
//
// It's ordinary cached memory (x86's DMA is coherent), but compiled code
// reads typed arrays inline, so the C compiler may keep a value it read in a
// register or move a store past a register write. dmaBarrier() goes between writing
// a structure and telling the device (a doorbell), and in loops that wait
// for the device to write one.
//
//   const ring = dmaChunk(256 * 16, 64);   // 64-byte aligned
//   ring.w32(0, lo); ...; dmaBarrier(); doorbell.w32(0, 0);
//   regs.w64(CRCR, ring.phys + 1);
import { asm, dmaAlloc } from "jsos:intrinsics";

const PAGE = 4096;
const TWO_32 = 4294967296;

/** Physically contiguous memory for a device: its bytes, as bytes and 32-bit words, and where it is. */
export class DmaBuffer {
  readonly u8: Uint8Array;
  readonly u32: Uint32Array;
  constructor(
    bytes: Uint8Array,
    /** Its physical address, for the device. */
    readonly phys: number,
  ) {
    this.u8 = bytes;
    this.u32 = new Uint32Array(
      bytes.buffer,
      bytes.byteOffset,
      bytes.length >>> 2,
    );
  }

  get size(): number {
    return this.u8.length;
  }

  /** [off, off + length) of it, as a buffer of its own (off a multiple of 4). */
  slice(off: number, length: number): DmaBuffer {
    if (off < 0 || (off & 3) !== 0 || off + length > this.u8.length)
      throw new RangeError(`DMA slice ${off}+${length} of ${this.u8.length}`);
    return new DmaBuffer(
      new Uint8Array(this.u8.buffer, this.u8.byteOffset + off, length),
      this.phys + off,
    );
  }

  /** 32-bit words at byte offsets (multiples of 4), little-endian. */
  r32(off: number): number {
    return this.u32[off >>> 2];
  }
  w32(off: number, v: number): void {
    this.u32[off >>> 2] = v;
  }
  /** Two words, low first (exact below 2^53). */
  r64(off: number): number {
    return this.u32[(off >>> 2) + 1] * TWO_32 + this.u32[off >>> 2];
  }
  w64(off: number, v: number): void {
    this.u32[off >>> 2] = v % TWO_32;
    this.u32[(off >>> 2) + 1] = Math.floor(v / TWO_32);
  }
  /** Zeroes it. */
  clear(): void {
    this.u8.fill(0);
  }
}

/**
 * `bytes` (rounded up to whole pages) of zeroed memory, page aligned. Below
 * 4 GiB for devices with 32-bit addresses (or below what another number of
 * `addressBits` reaches). `shared`: over a
 * SharedArrayBuffer, which a message passes to another agent as it is (a
 * driver's agent's ring for the layer above it, in agent 0). Throws if
 * there's none.
 */
export function dmaPages(
  bytes: number,
  addressBits: boolean | number = false,
  shared = false,
): DmaBuffer {
  const fail = (): Error => {
    const bits = addressBits === true ? 32 : addressBits;
    const where =
      bits === 32
        ? " below 4 GiB"
        : bits !== false && bits < 64
          ? ` that ${bits} bits reach`
          : "";
    return new Error(`out of DMA memory (${bytes} bytes${where})`);
  };
  if (shared) {
    const m = dmaAlloc(bytes, addressBits, true);
    if (m === undefined) throw fail();
    return new DmaBuffer(new Uint8Array(m.bytes), m.phys);
  }
  const m = dmaAlloc(bytes, addressBits, false);
  if (m === undefined) throw fail();
  return new DmaBuffer(m.bytes, m.phys);
}

// Small pieces come out of a page at a time.
let page: DmaBuffer | null = null;
let used = 0;
let pageBelow4G = false;

/**
 * `bytes` of zeroed memory aligned to `align` (a power of two, at most a
 * page), for the small structures devices want: one of a page or less
 * doesn't cross a page boundary (so no 64 KiB one either, which xHCI and
 * EHCI forbid); a bigger one gets pages of its own.
 */
export function dmaChunk(
  bytes: number,
  align = 64,
  below4G = false,
): DmaBuffer {
  if (bytes > PAGE) return dmaPages(bytes, below4G);
  let off = (used + align - 1) & ~(align - 1);
  // Below 4 GiB pieces may come from any page that is; others from any.
  if (page === null || off + bytes > PAGE || (below4G && !pageBelow4G)) {
    page = dmaPages(PAGE, below4G);
    pageBelow4G = below4G || page.phys + PAGE <= TWO_32;
    off = 0;
  }
  used = off + bytes;
  return page.slice(off, bytes);
}

/**
 * A full memory barrier that compiled code doesn't move loads or stores
 * across: before ringing a device's doorbell, and in loops waiting on what
 * it writes. What was written to DMA memory before it is written (seen by
 * the device, and so by its registers) before what comes after, and what
 * is read after it is read again from memory.
 */
export function dmaBarrier(): void {
  if (__JSOS_ARCH__ === "x86_64")
    asm.volatile("mfence", { clobber: ["memory"] });
  else if (__JSOS_ARCH__ === "aarch64")
    asm.volatile("dsb sy", { clobber: ["memory"] });
  else if (__JSOS_ARCH__ === "loongarch64")
    asm.volatile("dbar 0", { clobber: ["memory"] });
  else asm.volatile("fence iorw, iorw", { clobber: ["memory"] });
}
