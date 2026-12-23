// Instructions to words, and back; and as text.
import type { Inst } from "../machine";

/** Four words for each instruction but "do". Fills in where control flow goes (jip and uip). Throws a CompilerError with the line if there's one the hardware doesn't have (refuses()). */
export function encode(insts: readonly Inst[]): Uint32Array {
  void insts;
  throw new Error("xe2: encode isn't written");
}

/**
 * Why there's no such instruction on Xe2, or null if there is: operands'
 * types, regions, immediates and modifiers, as Mesa's validator
 * (gen_validate.cpp) has the rules. Of virtual registers all is said that can
 * be told before their places are known.
 */
export function refuses(i: Inst): string | null {
  void i;
  throw new Error("xe2: encode isn't written");
}

/**
 * Words to instructions, ours and Mesa's, those of 64 bits (compacted)
 * included: then the second list says where each begins, in bytes. Any that
 * isn't known is "illegal".
 */
export function decode(words: Uint32Array): {
  insts: Inst[];
  at: Uint32Array;
} {
  void words;
  throw new Error("xe2: encode isn't written");
}

/** One instruction as text, as Mesa's gentool has it: so that its assembler takes it. Virtual registers are %ID.byte. */
export function shown(i: Inst): string {
  void i;
  throw new Error("xe2: encode isn't written");
}
/** All of them, a line each, with blocks indented, where each is and WGSL's lines; with the words if they're given. */
export function text(insts: readonly Inst[], words?: Uint32Array): string {
  void [insts, words];
  throw new Error("xe2: encode isn't written");
}
