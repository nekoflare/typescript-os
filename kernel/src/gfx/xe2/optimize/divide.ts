// What the hardware hasn't got: division of integers, and pow; and taking
// bits out, as its bfe gives 0 if it's to take all 32. They're made of what it
// has. The ways are those of Mesa's nir_lower_idiv.c and
// nir_opt_idiv_const.c (see NOTICES.md).
import { blocksOf, Builder, float, i32, u32 } from "../ir";
import type { Block, Program, Value } from "../ir";

/** Has them all be something else; select/ calls it, too, for programs that aren't optimized. True if there were any. */
export function divide(p: Program): boolean {
  let any = false;
  const walk = (block: Block): void => {
    const out: Block = [];
    const b = new Builder(p, out);
    for (const n of block) {
      blocksOf(n).forEach(walk);
      b.line = n.line;
      const v = n.k === "op" ? made(b, n.op, n.args) : null;
      if (v === null || n.k !== "op") out.push(n);
      else {
        out.push({ k: "op", op: "mov", dst: n.dst, args: [v], line: n.line });
        any = true;
      }
    }
    block.splice(0, block.length, ...out);
  };
  walk(p.body);
  return any;
}

function made(b: Builder, op: string, [x, y, z]: Value[]): Value | null {
  switch (op) {
    case "fpow":
      return b.op("fexp2", [b.op("fmul", [b.op("flog2", [x]), y])]);
    case "ubfe":
    case "ibfe": {
      // (From 0 to 31, all of them.)
      const above = less(b, u32(32), z);
      const top = b.op("shl", [x, less(b, above, y)]);
      return b.op(op === "ubfe" ? "shr" : "asr", [top, above]);
    }
    case "udiv":
      return unsigned(b, x, y);
    case "urem":
      return rest(b, x, y, unsigned(b, x, y));
    case "idiv": {
      const both = b.op("ilt", [b.op("xor", [x, y]), i32(0)]);
      const q = b.op("bits", [unsigned(b, size(b, x), size(b, y))], "i32");
      return b.op("select", [both, b.op("ineg", [q]), q]);
    }
    case "irem": {
      const [n, d] = [size(b, x), size(b, y)];
      const r = b.op("bits", [rest(b, n, d, unsigned(b, n, d))], "i32");
      return b.op("select", [b.op("ilt", [x, i32(0)]), b.op("ineg", [r]), r]);
    }
  }
  return null;
}
/** |x| as u32, that of -2^31 included. */
const size = (b: Builder, x: Value): Value =>
  x.k === "const"
    ? u32(Math.abs(x.bits | 0))
    : b.op("bits", [b.op("iabs", [x])], "u32");
const less = (b: Builder, x: Value, y: Value): Value =>
  b.op("iadd", [x, b.op("ineg", [y])]);
const rest = (b: Builder, n: Value, d: Value, q: Value): Value =>
  less(b, n, b.op("imul", [q, d]));

/** n / d, of u32. */
function unsigned(b: Builder, n: Value, d: Value): Value {
  if (d.k === "const" && d.bits !== 0) return byConstant(b, n, d.bits);
  // An estimate of 2^32 / d by floats, made better once; then the quotient is
  // at most two too small.
  const inverse = b.op("finv", [b.op("u2f", [d])]);
  const guess = b.op("f2u", [b.op("fmul", [inverse, float(4294966784)])]);
  const off = b.op("imul", [guess, b.op("ineg", [d])]);
  const by = b.op("iadd", [guess, b.op("umulh", [guess, off])]);
  let q = b.op("umulh", [n, by]);
  let r = rest(b, n, d, q);
  for (let i = 0; i < 2; i++) {
    const more = b.op("uge", [r, d]);
    q = b.op("select", [more, b.op("iadd", [q, u32(1)]), q]);
    if (i === 0) r = b.op("select", [more, less(b, r, d), r]);
  }
  return q;
}

/** 2^power / d: rounded down, and what's left. (Doubles don't have all of its bits otherwise.) */
function inverseOf(d: number, power: number): [number, number] {
  let [q, r] = [0, 1];
  for (let i = 0; i < power; i++) {
    [q, r] = [q * 2, r * 2];
    if (r >= d) [q, r] = [q + 1, r - d];
  }
  return [q, r];
}
/** By the upper half of n times 2^32 / d, rounded up: right for every n if what that's too much is small enough. */
function byConstant(b: Builder, n: Value, d: number): Value {
  const bits = 32 - Math.clz32(d - 1);
  if (d === 2 ** bits || d === 1) return b.op("shr", [n, u32(bits)]);
  for (let shift = 0; shift < bits; shift++) {
    const [q, r] = inverseOf(d, 32 + shift);
    if (d - r > 2 ** shift) continue;
    const high = b.op("umulh", [n, u32(q + 1)]);
    return shift === 0 ? high : b.op("shr", [high, u32(shift)]);
  }
  // It takes 33 bits: the highest is n once more, added without a carry.
  const [q] = inverseOf(d, 32 + bits);
  const high = b.op("umulh", [n, u32(q + 1 - 2 ** 32)]);
  const half = b.op("shr", [less(b, n, high), u32(1)]);
  return b.op("shr", [b.op("iadd", [half, high]), u32(bits - 1)]);
}
