// What Xe2 gets wrong by itself, and has to be kept from. Of the faults that
// Mesa's compilers go round on this chip (their numbers are Intel's), one can
// happen to our code; the others are of messages and types that we don't have
// (ray tracing, mesh shaders, 16-bit floats in the math unit).
import { instruction } from "./emit";
import { imm, nothing } from "./machine";
import type { Code, Inst, Operand } from "./machine";
import { pipeOf } from "./waits";

const PRODUCTS = new Set(["mul", "mac"]);
const HALVES = new Set(["mach", "macl"]);

/** Its values are next to each other. (A lone value for all lanes isn't that, nor is every second word.) */
const isFlat = (o: Operand): boolean =>
  o.width === 1
    ? o.vstride === 1
    : o.hstride === 1 && (o.width === 0 || o.vstride === o.width);
/** Mesa has it so of the one before: flat only if it begins where the result does. */
const isFlatAs = (o: Operand, dst: Operand | null): boolean =>
  isFlat(o) && o.byte === (dst?.byte ?? 0);

/**
 * Wa_18035690555: the multiplier keeps its second factor from one instruction
 * to the next, and takes it for the same if it's of the same register, though
 * it's read otherwise. So between
 *
 * - two products (or two of mach and macl), of which the first has one value
 *   of a register for all lanes, and the second that whole register;
 * - anything else that has two sources, and a mach or macl with the same second
 *
 * something else has to be. They're next to each other in memory, and of one
 * pipe: that's how Mesa's brw_workaround_emit_dummy_mov_mulmac() has it. The
 * registers have to be real ones, and syncs, which come later, don't count.
 */
export function avoidFaults(code: Code): void {
  const out: Inst[] = [];
  let last: Inst | null = null;
  for (const i of code.insts) {
    if (last !== null && isMistaken(last, i))
      out.push(
        instruction("mov", nothing(), [imm("ud", 0)], {
          ...{ exec: 8, noMask: true, line: i.line },
        }),
      );
    out.push(i);
    // (A "do" is nothing in memory.)
    if (i.op !== "do") last = i;
  }
  code.insts = out;
}

function isMistaken(last: Inst, i: Inst): boolean {
  const [a, b] = [last.src[1], i.src[1]];
  if (a?.file !== "grf" || b?.file !== "grf" || !isFlat(b)) return false;
  if (last.send !== null || i.send !== null || pipeOf(last) !== pipeOf(i))
    return false;
  if (registerOf(a) !== registerOf(b)) return false;
  if (PRODUCTS.has(last.op) && PRODUCTS.has(i.op))
    return !isFlatAs(a, last.dst);
  if (!HALVES.has(i.op)) return false;
  return HALVES.has(last.op) ? !isFlatAs(a, last.dst) : !PRODUCTS.has(last.op);
}
const registerOf = (o: Operand): number => o.nr + (o.byte >> 6);
