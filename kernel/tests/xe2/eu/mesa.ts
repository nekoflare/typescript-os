// Mesa's code for our shaders (../yardstick/, ../YARDSTICK.md) as a compiled
// shader of ours: the same facts, by other names.
import type { CompiledShader, SurfaceUse } from "../../../src/gfx/xe2/compiled";

type Slot = {
  index: number;
  group: number;
  binding: number;
  kind: "uniform" | "storage" | "texture" | "sampler" | "constants";
};
/** One stage of NAME.jay.json or NAME.brw.json: what's used of it. */
export type Stage = {
  render_targets: number;
  binding_table: Slot[];
  samplers: Slot[];
  push_sizes: number[];
  total_scratch: number;
  dispatch_grf_start_reg: number;
  dispatch_grf_start_reg_16: number;
  [name: string]: unknown;
};
/** Where Mesa's constant arrays are looked for: no shader of ours has a group like it. */
export const CONSTANTS = { group: 1000, binding: 0 };

/** Bits' numbers, of a number that may have more than 32. */
function bitsOf(x: number): number[] {
  const out: number[] = [];
  for (let i = 0; x >= 1; i++, x = Math.floor(x / 2))
    if (x % 2 === 1) out.push(i);
  return out;
}
/** Mesa's numbers of a vertex's first attribute, and of a first varying. */
const ATTRIBUTE = 15;
const VARYING = 32;

export function mesaShader(
  stage: "vertex" | "fragment",
  entryPoint: string,
  s: Stage,
  code: Uint8Array,
): CompiledShader {
  const n = (name: string): number => s[name] as number;
  const refuse = (what: string): never => {
    throw new Error(`Mesa's ${entryPoint}: ${what}`);
  };
  if (s.push_sizes.some((x) => x !== 0))
    refuse("it has constants pushed (the yardstick's --pull is without)");
  const surfaces: SurfaceUse[] = [];
  for (let index = 0; index < s.render_targets; index++)
    surfaces.push({ kind: "target", index });
  for (const { index, group, binding, kind } of s.binding_table)
    surfaces[index] = {
      kind: kind === "constants" ? "uniform" : (kind as "texture"),
      group,
      binding,
    };
  const vertex = stage === "vertex";
  if (!vertex) {
    const known = 0b001001;
    if ((n("barycentric_interp_modes") & ~known) !== 0)
      refuse("coordinates of centroids or samples");
    for (const name of [
      "uses_pos_offset",
      "uses_depth_w_coefficients",
      "uses_pc_bary_coefficients",
      "uses_npc_bary_coefficients",
      "uses_sample_offsets",
      "uses_sample_mask",
      "persample_dispatch",
      "computed_depth_mode",
    ])
      if (n(name) !== 0) refuse(name);
  }
  const slots = vertex ? (s.vue_slots as string[]) : [];
  if (
    vertex &&
    (slots[0] !== "VARYING_SLOT_PSIZ" || slots[1] !== "VARYING_SLOT_POS")
  )
    refuse(`slots ${slots.join(", ")}`);
  if (vertex && n("uses_drawid") !== 0) refuse("the draw's number");
  // (A shader that takes derivatives, `uses_vmask`, runs for uncovered pixels
  // next to covered ones as well: units.ts has no need of them.)
  const words = new Uint32Array(Uint8Array.from(code).buffer);
  return {
    stage,
    entryPoint,
    code: words,
    surfaces,
    samplers: s.samplers.map(({ group, binding }) => ({ group, binding })),
    scratch: s.total_scratch,
    start: vertex ? s.dispatch_grf_start_reg : s.dispatch_grf_start_reg_16,
    vertex: !vertex
      ? null
      : {
          attributes: bitsOf(n("inputs_read")).map((b) => b - ATTRIBUTE),
          system: [
            "uses_vertexid",
            "uses_instanceid",
            "uses_firstvertex",
            "uses_baseinstance",
          ].some((name) => n(name) !== 0),
          outputs: slots.slice(2).map((x) => Number(/VAR(\d+)$/.exec(x)![1])),
          entrySlots: Math.ceil(slots.length / 4) * 4,
        },
    fragment: vertex
      ? null
      : {
          perspective: (n("barycentric_interp_modes") & 1) !== 0,
          linear: (n("barycentric_interp_modes") & 8) !== 0,
          depth: n("uses_src_depth") !== 0,
          w: n("uses_src_w") !== 0,
          inputs: bitsOf(n("inputs")).map((b, i) => ({
            location: b - VARYING,
            flat: (n("flat_inputs") & (1 << i)) !== 0,
          })),
          kills: n("uses_kill") !== 0,
          sampleMask: n("uses_omask") !== 0,
          targets: s.render_targets,
        },
    lines: new Uint16Array(words.length / 2),
    statistics: { registers: 0, spilled: 0 },
    text: null,
  };
}
