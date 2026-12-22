// A program's memory: 4 KiB pages, wherever the host has them in one
// buffer. Where the pages of the lower 4 GiB are is kept in flat maps, one
// for each kind of access; whatever they don't have, the host is asked for.
import { ADDRESS, CODE, ERA, ERROR, EXIT, Exit, FRESH } from "./state.js";

export const PAGE = 4096;
/**
 * What the maps never have at either end of the lower 4 GiB: compiled code
 * adds what's less than this to an address without asking whether it wraps.
 */
export const EDGE = 0x10000;
const LOW_PAGES = 1 << 20;

export enum Access {
  Read = 1,
  Write = 2,
  Exec = 4,
}

/** What's thrown when memory can't be reached; the state says what. */
export const FAULT = { fault: true };

/** Where the page numbered so is in the buffer, for that access; -1 if it can't be reached. */
export type Translate = (page: number, access: Access) => number;

export type Memory = ReturnType<typeof createMemory>;

export function createMemory(
  buffer: ArrayBufferLike,
  byteOffset: number,
  byteLength: number,
  translate: Translate,
  S: Int32Array,
  onWrite: (frame: number) => void,
) {
  if (byteOffset % 8 !== 0 || byteLength % PAGE !== 0 || byteLength > 2 ** 31)
    throw new RangeError("memory has to be whole pages, 2 GiB at the most");
  const U8 = new Uint8Array(buffer, byteOffset, byteLength);
  const U16 = new Uint16Array(buffer, byteOffset, byteLength >> 1);
  const I32 = new Int32Array(buffer, byteOffset, byteLength / 4);
  const F64 = new Float64Array(buffer, byteOffset, byteLength / 8);
  const DV = new DataView(buffer, byteOffset, byteLength);

  // Where pages are, or -1; and which of them aren't -1.
  const RM = new Int32Array(LOW_PAGES).fill(-1);
  const WM = new Int32Array(LOW_PAGES).fill(-1);
  const XM = new Int32Array(LOW_PAGES).fill(-1);
  let known: number[] = [];

  /** Frames (pages of the buffer) with code that's known: writing one is heard of, once. */
  const code = new Uint8Array(byteLength / PAGE);
  /** A frame is one of those from now on. */
  function watch(frame: number): void {
    code[frame] = 1;
    for (const p of known) if (WM[p] >>> 12 === frame) WM[p] = -1;
  }
  function written(frame: number): void {
    code[frame] = 0;
    onWrite(frame);
  }

  /** The upper half of the last 8 bytes that were read. */
  const upper = new Int32Array(1);

  function fault(lo: number, hi: number, access: Access): never {
    S[EXIT] = Exit.Fault;
    S[CODE] = access;
    S[ERROR] =
      4 | (access === Access.Write ? 2 : 0) | (access === Access.Exec ? 16 : 0);
    S[ADDRESS] = lo;
    S[ADDRESS + 1] = hi;
    throw FAULT;
  }
  /** Where a byte is. */
  function at(lo: number, hi: number, access: Access): number {
    const map = access === Access.Read ? RM : access === Access.Write ? WM : XM;
    if (hi === 0) {
      const page = lo >>> 12;
      const have = map[page];
      if (have >= 0) return have | (lo & 4095);
      const found = translate(page, access);
      if (found < 0) fault(lo, hi, access);
      if (known.length >= LOW_PAGES) forgetAll();
      known.push(page);
      if (access === Access.Write && code[found >>> 12] !== 0)
        written(found >>> 12);
      if (
        access === Access.Exec ||
        (page >= EDGE / PAGE && page < LOW_PAGES - EDGE / PAGE)
      )
        map[page] = found;
      S[FRESH] = 1;
      return found | (lo & 4095);
    }
    // (47 bits of addresses, and those of the upper half: not a program's.)
    if (hi >>> 0 >= 0x8000) fault(lo, hi, access);
    const found = translate(hi * 0x100000 + (lo >>> 12), access);
    if (found < 0) fault(lo, hi, access);
    if (access === Access.Write && code[found >>> 12] !== 0)
      written(found >>> 12);
    return found | (lo & 4095);
  }
  /** That many bytes can be written there: nothing that's done next fails. */
  function writable(lo: number, hi: number, size: number): void {
    at(lo, hi, Access.Write);
    const last = (lo + size - 1) | 0;
    if ((last ^ lo) >>> 12 !== 0)
      at(last & -PAGE, last >>> 0 < lo >>> 0 ? (hi + 1) | 0 : hi, Access.Write);
  }

  /** Bytes that are on two pages go by way of this. */
  const spare = new Uint8Array(16);
  const spareWords = new Int32Array(spare.buffer);
  function gather(lo: number, hi: number, size: number): void {
    const first = at(lo, hi, Access.Read);
    const n = Math.min(size, PAGE - (lo & 4095));
    const second =
      n < size
        ? at((lo + n) | 0, (lo + n) | 0 ? hi : (hi + 1) | 0, Access.Read)
        : 0;
    for (let i = 0; i < n; i++) spare[i] = U8[first + i];
    for (let i = n; i < size; i++) spare[i] = U8[second + i - n];
  }
  function scatter(lo: number, hi: number, size: number): void {
    const first = at(lo, hi, Access.Write);
    const n = Math.min(size, PAGE - (lo & 4095));
    const second =
      n < size
        ? at((lo + n) | 0, (lo + n) | 0 ? hi : (hi + 1) | 0, Access.Write)
        : 0;
    for (let i = 0; i < n; i++) U8[first + i] = spare[i];
    for (let i = n; i < size; i++) U8[second + i - n] = spare[i];
  }

  function read8(lo: number, hi: number): number {
    const u = RM[lo >>> 12] | (lo & 4095);
    return U8[(u | hi) >= 0 && hi === 0 ? u : at(lo, hi, Access.Read)];
  }
  function read16(lo: number, hi: number): number {
    const u = RM[lo >>> 12] | (lo & 4095);
    if (hi === 0 && (u & 0x80000001) === 0) return U16[u >> 1];
    if ((lo & 4095) < 4095) return DV.getUint16(at(lo, hi, Access.Read), true);
    gather(lo, hi, 2);
    return spare[0] | (spare[1] << 8);
  }
  function read32(lo: number, hi: number): number {
    const u = RM[lo >>> 12] | (lo & 4095);
    if (hi === 0 && (u & 0x80000003) === 0) return I32[u >> 2];
    if ((lo & 4095) <= PAGE - 4)
      return DV.getInt32(at(lo, hi, Access.Read), true);
    gather(lo, hi, 4);
    return spareWords[0];
  }
  /** The lower half; `upper` has the other. */
  function read64(lo: number, hi: number): number {
    const u = RM[lo >>> 12] | (lo & 4095);
    if (hi === 0 && (u & 0x80000007) === 0) {
      upper[0] = I32[(u >> 2) + 1];
      return I32[u >> 2];
    }
    if ((lo & 4095) <= PAGE - 8) {
      const o = at(lo, hi, Access.Read);
      upper[0] = DV.getInt32(o + 4, true);
      return DV.getInt32(o, true);
    }
    gather(lo, hi, 8);
    upper[0] = spareWords[1];
    return spareWords[0];
  }
  /** 16 bytes to the state's words from `to` on. */
  function read128(lo: number, hi: number, to: number): void {
    const u = RM[lo >>> 12] | (lo & 4095);
    if (hi === 0 && (u & 0x80000003) === 0 && (lo & 4095) <= PAGE - 16) {
      const w = u >> 2;
      S[to] = I32[w];
      S[to + 1] = I32[w + 1];
      S[to + 2] = I32[w + 2];
      S[to + 3] = I32[w + 3];
      return;
    }
    if ((lo & 4095) <= PAGE - 16) {
      const o = at(lo, hi, Access.Read);
      for (let i = 0; i < 4; i++) S[to + i] = DV.getInt32(o + 4 * i, true);
      return;
    }
    gather(lo, hi, 16);
    for (let i = 0; i < 4; i++) S[to + i] = spareWords[i];
  }

  function write8(lo: number, hi: number, v: number): void {
    const u = WM[lo >>> 12] | (lo & 4095);
    U8[(u | hi) >= 0 && hi === 0 ? u : at(lo, hi, Access.Write)] = v;
  }
  function write16(lo: number, hi: number, v: number): void {
    const u = WM[lo >>> 12] | (lo & 4095);
    if (hi === 0 && (u & 0x80000001) === 0) U16[u >> 1] = v;
    else if ((lo & 4095) < 4095) DV.setInt16(at(lo, hi, Access.Write), v, true);
    else {
      spare[0] = v;
      spare[1] = v >> 8;
      scatter(lo, hi, 2);
    }
  }
  function write32(lo: number, hi: number, v: number): void {
    const u = WM[lo >>> 12] | (lo & 4095);
    if (hi === 0 && (u & 0x80000003) === 0) I32[u >> 2] = v;
    else if ((lo & 4095) <= PAGE - 4)
      DV.setInt32(at(lo, hi, Access.Write), v, true);
    else {
      spareWords[0] = v;
      scatter(lo, hi, 4);
    }
  }
  function write64(lo: number, hi: number, v: number, vh: number): void {
    const u = WM[lo >>> 12] | (lo & 4095);
    if (hi === 0 && (u & 0x80000007) === 0) {
      I32[u >> 2] = v;
      I32[(u >> 2) + 1] = vh;
    } else if ((lo & 4095) <= PAGE - 8) {
      const o = at(lo, hi, Access.Write);
      DV.setInt32(o, v, true);
      DV.setInt32(o + 4, vh, true);
    } else {
      spareWords[0] = v;
      spareWords[1] = vh;
      scatter(lo, hi, 8);
    }
  }
  /** 16 bytes from the state's words from `from` on. */
  function write128(lo: number, hi: number, from: number): void {
    const u = WM[lo >>> 12] | (lo & 4095);
    if (hi === 0 && (u & 0x80000003) === 0 && (lo & 4095) <= PAGE - 16) {
      const w = u >> 2;
      I32[w] = S[from];
      I32[w + 1] = S[from + 1];
      I32[w + 2] = S[from + 2];
      I32[w + 3] = S[from + 3];
      return;
    }
    if ((lo & 4095) <= PAGE - 16) {
      const o = at(lo, hi, Access.Write);
      for (let i = 0; i < 4; i++) DV.setInt32(o + 4 * i, S[from + i], true);
      return;
    }
    for (let i = 0; i < 4; i++) spareWords[i] = S[from + i];
    scatter(lo, hi, 16);
  }

  /** The page at that number may be somewhere else now. */
  function forget(page: number): void {
    S[ERA]++;
    if (page < LOW_PAGES) RM[page] = WM[page] = XM[page] = -1;
  }
  function forgetAll(): void {
    S[ERA]++;
    for (const p of known) RM[p] = WM[p] = XM[p] = -1;
    known = [];
  }

  return {
    U8,
    U16,
    I32,
    F64,
    DV,
    RM,
    WM,
    XM,
    upper,
    at,
    writable,
    fault,
    read8,
    read16,
    read32,
    read64,
    read128,
    write8,
    write16,
    write32,
    write64,
    write128,
    forget,
    forgetAll,
    watch,
  };
}
