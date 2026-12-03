//! NaN-boxed value constants. Keep in sync with kernel/runtime/src/value.h.

pub const TAG_SPECIAL: u64 = 0xFFF9 << 48;

pub const UNDEFINED: u64 = TAG_SPECIAL;
pub const NULL: u64 = TAG_SPECIAL | 1;
pub const FALSE: u64 = TAG_SPECIAL | 2;
pub const TRUE: u64 = TAG_SPECIAL | 3;
/// Marks an uninitialised `let`/`const` slot. Never a JS value.
pub const HOLE: u64 = TAG_SPECIAL | 4;
/// Tags a pointer to a cell (low 48 bits of the address).
pub const TAG_CELL: u64 = 0xFFFC << 48;
const CANON_NAN: u64 = 0x7FF8_0000_0000_0000;

pub fn number_bits(n: f64) -> u64 {
    if n.is_nan() { CANON_NAN } else { n.to_bits() }
}

/// Render a 64-bit pattern as an LLVM `i64` immediate.
pub fn imm(bits: u64) -> String {
    (bits as i64).to_string()
}

/// Cell header (kernel/runtime/src/gc.h): `{ u16 kind, u16 flags, u32 count }`.
pub const CELL_STR8: u16 = 3;
pub const CELL_STR16: u16 = 4;
/// A BigInt (kernel/runtime/src/bigint.h): `{ u32 neg, u32 len, [len x u32] limbs }`.
pub const CELL_BIGINT: u16 = 8;
/// A cell in the program image rather than the GC heap.
pub const CELL_STATIC: u16 = 1;
