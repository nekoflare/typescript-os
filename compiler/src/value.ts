// NaN-boxed values, as compiled code spells them. Keep in sync with
// kernel/runtime/src/value.h.

export const TAG_SPECIAL = 0xfff9n << 48n;
export const UNDEFINED = TAG_SPECIAL;
export const NULL = TAG_SPECIAL | 1n;
export const FALSE = TAG_SPECIAL | 2n;
export const TRUE = TAG_SPECIAL | 3n;
/** Marks an uninitialised `let`/`const` slot. Never a JS value. */
export const HOLE = TAG_SPECIAL | 4n;
/** Tags a pointer to a cell (low 48 bits of the address). */
export const TAG_CELL = 0xfffcn << 48n;
const CANON_NAN = 0x7ff8000000000000n;

const view = new DataView(new ArrayBuffer(8));

/** The bits of number `n` boxed. */
export function numberBits(n: number): bigint {
  if (Number.isNaN(n)) return CANON_NAN;
  view.setFloat64(0, n);
  return view.getBigUint64(0);
}

/** A 64-bit pattern as a C constant of type jsval. */
export function bits(b: bigint): string {
  switch (b) {
    case UNDEFINED:
      return "JS_UNDEFINED";
    case NULL:
      return "JS_NULL";
    case FALSE:
      return "JS_FALSE";
    case TRUE:
      return "JS_TRUE";
    case HOLE:
      return "JS_HOLE";
  }
  return `0x${b.toString(16).toUpperCase()}ull`;
}

/** Number `n`, boxed, as a C constant. */
export function num(n: number): string {
  return bits(numberBits(n));
}

/** Double `n` as a C constant of type double, exactly. */
export function f64(n: number): string {
  if (Number.isNaN(n)) return "__builtin_nan(\"\")";
  if (n === Infinity) return "__builtin_inf()";
  if (n === -Infinity) return "(-__builtin_inf())";
  if (Object.is(n, -0)) return "(-0.0)";
  if (Number.isInteger(n) && Math.abs(n) < 2 ** 53) return `${n}.0`;
  // A hexadecimal float, which C reads exactly.
  view.setFloat64(0, n);
  const b = view.getBigUint64(0);
  const neg = b >> 63n ? "-" : "";
  const exp = Number((b >> 52n) & 0x7ffn);
  const mant = b & ((1n << 52n) - 1n);
  const m = mant.toString(16).padStart(13, "0");
  return exp === 0 ? `${neg}0x0.${m}p-1022` : `${neg}0x1.${m}p${exp - 1023}`;
}

/** Cell headers (kernel/runtime/src/gc.h). */
export const CELL_STR8 = 3;
export const CELL_STR16 = 4;
/** A BigInt (kernel/runtime/src/bigint.h): `{ u32 neg, u32 len, [len x u32] limbs }`. */
export const CELL_BIGINT = 8;
/** A cell in the program image rather than the GC heap. */
export const CELL_STATIC = 1;
