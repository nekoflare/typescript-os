// EFLAGS' status bits, of what they came of (state.ts's FLAG_KIND). Operands
// of 1 and 2 bytes are kept in the upper bits of a word, so that carries,
// overflows and signs are a word's.
import { AF, CF, Cc, OF, PF, SF, ZF } from "./insn.js";
import { KIND_SIZE, Kind } from "./state.js";

/** PF, of a result's low byte. */
export const parity = (r: number): number =>
  ((0x9669 >> ((r ^ (r >> 4)) & 15)) & 1) << 2;

export function pack(
  kind: number,
  al: number,
  ah: number,
  bl: number,
  bh: number,
  rl: number,
  rh: number,
): number {
  const base = kind & ((1 << KIND_SIZE) - 1);
  if (base === Kind.Packed) return al;
  const size = kind >> KIND_SIZE;
  const shift = size === 0 ? 24 : size === 1 ? 16 : 0;
  // The words the signs are in.
  const a = size === 3 ? ah : al;
  const b = size === 3 ? bh : bl;
  const r = size === 3 ? rh : rl;
  const f =
    parity(rl >>> shift) |
    ((size === 3 ? rl | rh : rl) === 0 ? ZF : 0) |
    (r < 0 ? SF : 0);
  switch (base) {
    case Kind.Add:
      return (
        f |
        (((a & b) | ((a | b) & ~r)) >>> 31) |
        (((al ^ bl ^ rl) >>> shift) & AF) |
        ((~(a ^ b) & (a ^ r)) < 0 ? OF : 0)
      );
    case Kind.Sub:
    case Kind.Sbb:
      return (
        f |
        (((~a & b) | ((~a | b) & r)) >>> 31) |
        (((al ^ bl ^ rl) >>> shift) & AF) |
        (((a ^ b) & (a ^ r)) < 0 ? OF : 0)
      );
    case Kind.Inc:
      return (
        f | (bl & CF) | (((al ^ rl) >>> shift) & AF) | ((~a & r) < 0 ? OF : 0)
      );
    case Kind.Shift:
      return f | bl;
    case Kind.Dec:
      return (
        f | (bl & CF) | (((al ^ rl) >>> shift) & AF) | ((a & ~r) < 0 ? OF : 0)
      );
  }
  return f;
}

/** Whether a condition holds. */
export function holds(cc: number, f: number): boolean {
  let v = false;
  switch (cc >> 1) {
    case Cc.O >> 1:
      v = (f & OF) !== 0;
      break;
    case Cc.B >> 1:
      v = (f & CF) !== 0;
      break;
    case Cc.E >> 1:
      v = (f & ZF) !== 0;
      break;
    case Cc.BE >> 1:
      v = (f & (CF | ZF)) !== 0;
      break;
    case Cc.S >> 1:
      v = (f & SF) !== 0;
      break;
    case Cc.P >> 1:
      v = (f & PF) !== 0;
      break;
    case Cc.L >> 1:
      v = ((f >> 4) & 128) !== (f & 128);
      break;
    case Cc.LE >> 1:
      v = (f & ZF) !== 0 || ((f >> 4) & 128) !== (f & 128);
      break;
  }
  return (cc & 1) !== 0 ? !v : v;
}
