// Messages to the sampler. What they give is four registers, a component
// each, or two (`textureSize`); `wanted` has a bit for each component that
// somebody needs: those that aren't needn't come back, but if they don't
// their registers are still in the virtual one.
import type { Emitter } from "../emit";
import type { Operand, Virtual } from "../machine";

/** `slot`: of the binding table; `sampler`: of the sampler table. Coordinates (f) may be uniform. */
export function sample(
  e: Emitter,
  slot: number,
  sampler: number,
  u: Operand,
  v: Operand,
  level: Operand,
  wanted: number,
): Virtual {
  void [e, slot, sampler, u, v, level, wanted];
  throw new Error("xe2: messages aren't written");
}
/** A texel, by whole coordinates (d); of one of several samples (`level`) if `multisampled`: textures aren't compressed, so there's no MCS to ask for. */
export function fetch(
  e: Emitter,
  slot: number,
  multisampled: boolean,
  x: Operand,
  y: Operand,
  level: Operand,
  wanted: number,
): Virtual {
  void [e, slot, multisampled, x, y, level, wanted];
  throw new Error("xe2: messages aren't written");
}
/** Width and height (ud), packed if that can be. */
export function textureSize(e: Emitter, slot: number): Virtual {
  void [e, slot];
  throw new Error("xe2: messages aren't written");
}
