// Reading bits and Exp-Golomb codes (7.2, 9.1). (Other files
// have copies of the small ones, where jsosc inlines them.)
//
// `data` is `Context.rbsp`, `bits` `Context.bits` (`Bits`). Reading beyond
// the end gives zeros, and the position goes on: whoever reads in a loop
// looks at it.
import { Bits } from "./context.js";

/** One bit. */
export function readBit(data: Uint8Array, bits: Int32Array): number {
  const pos = bits[Bits.POS] | 0;
  bits[Bits.POS] = pos + 1;
  return (data[pos >> 3] >> (7 - (pos & 7))) & 1;
}

/** The 32 bits from `pos` on, as an int32. (Written out where there's `bits` to index as well: jsosc is slow with functions that index one array and hand on another.) */
function word(data: Uint8Array, pos: number): number {
  const at = pos >> 3;
  const shift = pos & 7;
  return (
    (((data[at] << 24) |
      (data[at + 1] << 16) |
      (data[at + 2] << 8) |
      data[at + 3]) <<
      shift) |
    (data[at + 4] >> (8 - shift))
  );
}

/** `n` bits, 0 to 32, as an unsigned number. */
export function readBits(
  data: Uint8Array,
  bits: Int32Array,
  n: number,
): number {
  if (n === 0) return 0;
  const value = peekBits(data, bits, n);
  bits[Bits.POS] = bits[Bits.POS] + n;
  return value;
}

/** The next `n` bits, 1 to 32, without reading them. */
export function peekBits(
  data: Uint8Array,
  bits: Int32Array,
  n: number,
): number {
  const pos = bits[Bits.POS] | 0;
  const at = pos >> 3;
  const shift = pos & 7;
  const next =
    (((data[at] << 24) |
      (data[at + 1] << 16) |
      (data[at + 2] << 8) |
      data[at + 3]) <<
      shift) |
    (data[at + 4] >> (8 - shift));
  return next >>> (32 - n);
}

/** ue(v), 0 to 2^32 - 2; -1 for more than 31 leading zeros, which no value has (damaged, or beyond the end). */
export function readUe(data: Uint8Array, bits: Int32Array): number {
  const pos = bits[Bits.POS] | 0;
  const at = pos >> 3;
  const shift = pos & 7;
  const next =
    (((data[at] << 24) |
      (data[at + 1] << 16) |
      (data[at + 2] << 8) |
      data[at + 3]) <<
      shift) |
    (data[at + 4] >> (8 - shift));
  const zeros = Math.clz32(next) | 0;
  if (zeros < 16) {
    bits[Bits.POS] = pos + 2 * zeros + 1;
    return (next >>> (31 - 2 * zeros)) - 1;
  }
  bits[Bits.POS] = pos + 32;
  if (zeros === 32) return -1;
  // The 1, and as many bits after it as there were zeros before it.
  bits[Bits.POS] = pos + 2 * zeros + 1;
  return (word(data, pos + zeros) >>> (31 - zeros)) - 1;
}

/** se(v). NaN never: what `readUe` can't read gives -2^31, which is out of every range. */
export function readSe(data: Uint8Array, bits: Int32Array): number {
  const k = readUe(data, bits);
  if (k < 0) return -2147483648;
  return k % 2 !== 0 ? (k + 1) / 2 : 0 - k / 2;
}

/** more_rbsp_data( ): whether the position is before the rbsp_stop_one_bit. */
export function moreData(bits: Int32Array): boolean {
  return bits[Bits.POS] < bits[Bits.END];
}
