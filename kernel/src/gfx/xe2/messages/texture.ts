// Messages to the sampler. What they give is four registers, a component
// each, or two (`textureSize`); `wanted` has a bit for each component that
// somebody needs: those that aren't needn't come back, but if they don't
// their registers are still in the virtual one.
import { ONE } from "../emit";
import type { Emitter } from "../emit";
import type { Operand, Virtual } from "../machine";
import { GRF, LANES, SFID, imm, packed, to } from "../machine";
import { SAMPLER, gather, gatherHalves, sampling, send } from "./send";

/** How many registers come back: up to the last component that's wanted. (Leaving out one before it takes a header.) */
const back = (wanted: number): number =>
  Math.max(1, 32 - Math.clz32(wanted & 15));
/** 0, as a float or as a whole number. */
const isZero = (o: Operand): boolean =>
  o.file === "imm" && (o.bits === 0 || (o.type === "f" && o.bits << 1 === 0));

/** One, for each lane that runs: with its parameters in one or two pieces. */
function ask(
  e: Emitter,
  what: string,
  desc: number,
  first: Operand,
  rest: Operand,
  lengths: readonly [number, number],
  wanted: number,
): Virtual {
  const made = e.lanes(what, 4);
  send(
    e,
    {
      sfid: SFID.SAMPLER,
      desc,
      lengths: [...lengths, back(wanted)],
      pure: true,
      what,
    },
    made,
    first,
    rest,
  );
  return made;
}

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
  const what = `sample ${slot} by ${sampler}`;
  if (isZero(level)) {
    const desc = sampling(SAMPLER.SAMPLE_LZ, slot, sampler);
    const [a, b] = [gather(e, "u", [u]), gather(e, "v", [v])];
    return ask(e, what, desc, a, b, [1, 1], wanted);
  }
  const desc = sampling(SAMPLER.SAMPLE_L, slot, sampler);
  const [a, b] = [gather(e, "level", [level]), gather(e, "uv", [u, v])];
  return ask(e, what, desc, a, b, [1, 2], wanted);
}

/**
 * Which slice of a texture with four samples has each of them: the first the
 * first, and so on, two bits each. That's what the MCS says of a texel that
 * isn't compressed, and ours never are. Without an MCS the sampler has no use
 * for it; should it look all the same, it's right.
 */
const SLICES = 0xe4;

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
  const what = `fetch ${slot}`;
  if (multisampled) {
    // Coordinates have 16 bits here: -1 is 65535, and beyond the edge, too.
    const desc = sampling(SAMPLER.LD2DMS_W, slot, 0, true);
    const zero = imm("ud", 0);
    const which = gatherHalves(e, "sample", [level]);
    const slices = [imm("ud", SLICES), zero, zero, zero];
    const rest = gatherHalves(e, "slices, x, y", [...slices, x, y]);
    return ask(e, what, desc, which, rest, [1, 6], wanted);
  }
  const a = gather(e, "x", [x]);
  if (isZero(level)) {
    const desc = sampling(SAMPLER.LD_LZ, slot, 0);
    return ask(e, what, desc, a, gather(e, "y", [y]), [1, 1], wanted);
  }
  const desc = sampling(SAMPLER.LD, slot, 0);
  const rest = gather(e, "y, level", [y, level]);
  return ask(e, what, desc, a, rest, [1, 2], wanted);
}

/** Where the height is in what textureSize() gives, as packed() counts: the second register's first. */
export const HEIGHT = GRF / 4;
/** Width and height (ud) of the first level, packed: at 0 and at HEIGHT. */
export function textureSize(e: Emitter, slot: number): Virtual {
  const level = e.packed("level", LANES, GRF);
  e.emit("mov", to(packed(level, "ud")), [imm("ud", 0)], ONE);
  const made = e.packed(`size ${slot}`, 2 * LANES, GRF);
  send(
    e,
    {
      sfid: SFID.SAMPLER,
      desc: sampling(SAMPLER.RESINFO, slot, 0),
      lengths: [1, 0, 2],
      pure: true,
      what: `size ${slot}`,
    },
    made,
    packed(level, "ud"),
    null,
    ONE,
  );
  return made;
}
