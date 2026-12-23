// Instructions to words, and back; and as text.
//
//   layout.ts    where what is in an instruction's bits, and its number there
//   words.ts     one instruction to its words, and back
//   compact.ts   Mesa's instructions of 8 bytes, which are only read
//   flow.ts      where control flow goes
//   refuses.ts   what the hardware doesn't have
//   messages.ts  what a message's descriptor says
//   text.ts      instructions for people, and for Mesa's assembler
import { CompilerError } from "../ir";
import type { Inst } from "../machine";
import { uncompact } from "./compact";
import { F, get } from "./layout";
import { findTargets } from "./flow";
import { refuses } from "./refuses";
import { shown } from "./text";
import { blank, fromWords, toWords } from "./words";

export { refuses } from "./refuses";
export { shown, text } from "./text";

/** Words of an instruction. */
const WORDS = 4;

/** Four words for each instruction but "do". Fills in where control flow goes (jip and uip). Throws a CompilerError with the line if there's one the hardware doesn't have (refuses()). */
export function encode(insts: readonly Inst[]): Uint32Array {
  findTargets(insts);
  const real = insts.filter((i) => i.op !== "do");
  const words = new Uint32Array(real.length * WORDS);
  real.forEach((i, at) => {
    const why = refuses(i);
    if (why !== null)
      throw new CompilerError(i.line, "encode", `${shown(i)}: ${why}`);
    toWords(i, words.subarray(at * WORDS, (at + 1) * WORDS));
  });
  return words;
}

/**
 * Words to instructions, ours and Mesa's, those of 64 bits (compacted)
 * included: then the second list says where each begins, in bytes. Any that
 * isn't known is "illegal", and has no operands. There's no "do": a while's
 * jip says where its loop begins. One value for all lanes is <0;1,0>, and
 * lanes next to each other <1;1,0>, but in Mesa's as often <8;8,1>. A
 * length that only a register says (Send.descFrom) is 0.
 */
export function decode(words: Uint32Array): {
  insts: Inst[];
  at: Uint32Array;
} {
  const insts: Inst[] = [];
  const at: number[] = [];
  for (let n = 0; n < words.length;) {
    const short = get(words.subarray(n, n + 1), F.COMPACTED) === 1;
    const end = n + (short ? WORDS / 2 : WORDS);
    // (Half an instruction at the end is none.)
    const its = end > words.length ? null : words.subarray(n, end);
    const whole = short && its !== null ? uncompact(its) : its;
    at.push(n * 4);
    insts.push((whole === null ? null : fromWords(whole)) ?? blank("illegal"));
    n = end;
  }
  return { insts, at: Uint32Array.from(at) };
}
