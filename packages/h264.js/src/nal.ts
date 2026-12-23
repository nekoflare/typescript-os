// NAL units: finding them, and what's in them (7.3.1, 7.4.1, Annex B), and
// the avcC box that MP4 files describe a stream with (ISO/IEC 14496-15).
import { H264Error } from "./errors.js";

/** nal_unit_type. */
export const enum Nal {
  SLICE = 1,
  PARTITION_A = 2,
  PARTITION_B = 3,
  PARTITION_C = 4,
  IDR = 5,
  SEI = 6,
  SPS = 7,
  PPS = 8,
  DELIMITER = 9,
  END_OF_SEQUENCE = 10,
  END_OF_STREAM = 11,
}

/** What avcC says: the NAL units of its parameter sets, and how long the lengths before the stream's units are (1, 2 or 4 bytes). */
export interface AvcConfig {
  lengthSize: number;
  units: Uint8Array[];
}

export function parseAvcC(box: Uint8Array): AvcConfig {
  if (box.length < 7) throw new H264Error("damaged", "avcC is too short");
  if (box[0] !== 1)
    throw new H264Error("unsupported", `avcC version ${box[0]}`);
  const units: Uint8Array[] = [];
  let at = 5;
  // The SPSs, then the PPSs: how many, and each after its length. (What
  // High profiles have after that, the SPSs say too.)
  for (let kind = 0; kind < 2; kind++) {
    if (at >= box.length)
      throw new H264Error("damaged", "avcC ends before its parameter sets");
    const count = kind === 0 ? box[at] & 31 : box[at];
    at++;
    for (let i = 0; i < count; i++) {
      const end =
        at + 2 > box.length
          ? Infinity
          : at + 2 + ((box[at] << 8) | box[at + 1]);
      if (end > box.length)
        throw new H264Error("damaged", "avcC ends in a parameter set");
      if (end > at + 2) units.push(box.subarray(at + 2, end));
      at = end;
    }
  }
  return { lengthSize: (box[4] & 3) + 1, units };
}

/** Where the next 00 00 01 from `from` on starts, before `end`; `end` if there's none. */
function findStartCode(data: Uint8Array, from: number, end: number): number {
  let i = (from + 2) | 0;
  while (i < end) {
    const b = data[i];
    if (b > 1) i += 3;
    else if (b === 0) i++;
    else if (data[i - 1] === 0 && data[i - 2] === 0) return i - 2;
    else i += 3;
  }
  return end;
}

/**
 * The next NAL unit of `data` from byte `from` on: where it starts (its
 * header byte) and ends into `found[0]` and `[1]`. In Annex B
 * (`lengthSize` 0) after its start code, trailing zeros not included; else
 * after its length. False if there's no more. A length beyond the end is
 * cut to it, and an empty unit skipped. The next search starts at `found[1]`.
 */
export function nextUnit(
  data: Uint8Array,
  from: number,
  lengthSize: number,
  found: Int32Array,
): boolean {
  const size = data.length;
  let at = from;
  if (lengthSize === 0) {
    for (;;) {
      const start = findStartCode(data, at, size) + 3;
      if (start >= size) return false;
      const next = findStartCode(data, start, size);
      let end = next;
      while (end > start && data[end - 1] === 0) end--;
      if (end > start) {
        found[0] = start;
        found[1] = end;
        return true;
      }
      at = next;
    }
  }
  while (at + lengthSize < size) {
    let length = 0;
    for (let i = 0; i < lengthSize; i++) length = length * 256 + data[at + i];
    at += lengthSize;
    if (length !== 0) {
      found[0] = at;
      found[1] = Math.min(size, at + length);
      return true;
    }
  }
  return false;
}

/**
 * Copy a NAL unit (`data` from `start` to `end`) to `into` without its
 * emulation_prevention_three_bytes, and put 64 zeros after it; `into` has
 * at least `end - start + 64` bytes. How many bytes it became.
 */
export function unescape(
  data: Uint8Array,
  start: number,
  end: number,
  into: Uint8Array,
): number {
  let n = 0;
  let zeros = 0;
  for (let i = start | 0; i < end; i++) {
    const b = data[i];
    if (b === 3 && zeros >= 2) {
      zeros = 0;
      continue;
    }
    into[n] = b;
    n++;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  into.fill(0, n, n + 64);
  return n;
}

/** Where the rbsp_stop_one_bit of `length` bytes of `rbsp` is, in bits (cabac_zero_words after it don't matter); 8 (nothing after the header) if there's none. */
export function stopBit(rbsp: Uint8Array, length: number): number {
  let last = length - 1;
  while (last > 0 && rbsp[last] === 0) last--;
  if (last <= 0) return 8;
  const b = rbsp[last];
  // The lowest bit that's set.
  return last * 8 + Math.clz32(b & -b) - 24;
}

/**
 * Where the access unit that starts at `from` in an Annex B stream ends:
 * the start of the next one's first NAL unit's start code, or the data's
 * end (7.4.1.2.3; first_mb_in_slice 0 is enough to tell pictures here).
 * For giving `Decoder.decode` a raw stream piece by piece. (A stream whose
 * slices come in any order, as Baseline's may, is to be given whole.)
 */
export function accessUnitEnd(data: Uint8Array, from: number): number {
  const size = data.length;
  let picture = false;
  let at = findStartCode(data, from, size);
  while (at + 3 < size) {
    const type = data[at + 3] & 31;
    const slice =
      type === Nal.SLICE || type === Nal.PARTITION_A || type === Nal.IDR;
    // first_mb_in_slice, ue(v), is 0 if its first bit is 1.
    const first = slice && (data[at + 4] & 0x80) !== 0;
    if (
      picture &&
      (first || (type >= Nal.SEI && type <= Nal.DELIMITER) || isPrefix(type))
    ) {
      // The zero_byte before the start code is the next unit's.
      while (at > from && data[at - 1] === 0) at--;
      return at;
    }
    if (slice) picture = true;
    at = findStartCode(data, at + 3, size);
  }
  return size;
}

/** nal_unit_type 14 to 18: they come before a picture's slices, too. */
function isPrefix(type: number): boolean {
  return type >= 14 && type <= 18;
}
