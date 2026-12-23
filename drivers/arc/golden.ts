// The engines' first contexts ("golden"): what a context's registers are
// before anybody changed them, with the workarounds of a context in them.
// Recorded once for each kind of engine (xe/xe_gt.c:210 to 456): a context
// runs a batch that sets them, a second one makes the hardware save it.
import { LRI_ENGINE, loadRegisters, REG, STATE_AT, STATUS_AT } from "./context";
import { COMPUTE, COPY, hex, RENDER, topologyOf } from "./engines";
import { steeringOf } from "./gt";
import type { Gpu } from "./queue";
import { HALF_SLICE_CHICKEN7, XEHP_FUSE4 } from "./regs";
import { MI_BATCH_BUFFER_END } from "./ring";
import { ArcError } from "./types";

const PAGE = 4096;
/** The engines read so much on past a batch's end: it has to be there, and mapped (xe/xe_bb.c:17). */
export const PREFETCH = 1024;

/** The render engine's registers of a context, all masked (xe/xe_wa.c's lrc_was for 20.01): offset, bits that are set. */
const MASKED: readonly (readonly [number, number])[] = [
  [0x5588, 1 << 10], // WM_CHICKEN3: 14020756599
  [0x6204, 1 << 6], // CHICKEN_RASTER_1: 15016589081
  [0x6208, 1 << 5], // CHICKEN_RASTER_2: 14021567978
  [0x62a8, (1 << 9) | (1 << 6)], // VFLSKPD: 14021490052
  [0x7010, 1 << 14], // XEHP_COMMON_SLICE_CHICKEN1: 18033852989
  [0x7044, (1 << 5) | (1 << 10)], // XEHP_PSS_CHICKEN: 14019877138, 14019988906
  [0x7300, 1 << 12], // XEHP_COMMON_SLICE_CHICKEN4: 22021007897
  [0x83a8, 1 << 13], // VF_SCRATCHPAD: 14019386621
];
/** CS_CHICKEN1's, from an engine's base: compute isn't interrupted within a thread where the fuses say it can't be (xe/xe_hw_engine.c:357). */
const CS_CHICKEN1 = 0x580;
const THREAD_GROUPS = (0x6 << 16) | 0x2;

/** FF_MODE, which isn't masked: 14021490052's two bits, and the tuning "vs hit max value" (xe/xe_tuning.c:170). */
const FF_MODE = 0x6210;
const FF_CLEAR = 0x03f18000;
const FF_SET = 0x03f18000;

/** Every state command of the render engine's, and its words (xe/xe_lrc.c:2390): what a context has to have said once, or it goes on with the one's before it (14019789679). */
const STATES: readonly (readonly [number, number])[] = [
  [0x7815, 11], // CONSTANT_VS, HS, DS, GS
  [0x7819, 11],
  [0x781a, 11],
  [0x7816, 11],
  [0x7809, 69], // VERTEX_ELEMENTS
  [0x7855, 5], // VF_COMPONENT_PACKING
  [0x784a, 2], // VF_SGVS, _2
  [0x7856, 3],
  [0x7810, 9], // VS
  [0x7826, 2], // BINDING_TABLE_POINTERS_VS
  [0x782b, 2], // SAMPLER_STATE_POINTERS_VS
  [0x7858, 3], // URB_ALLOC_VS
  [0x781e, 5], // STREAMOUT
  [0x7860, 8], // SO_BUFFER_INDEX_0 to 3
  [0x7861, 8],
  [0x7862, 8],
  [0x7863, 8],
  [0x7812, 4], // CLIP
  [0x786c, 6], // PRIMITIVE_REPLICATION
  [0x7881, 2], // CLIP_MESH
  [0x7813, 4], // SF
  [0x780f, 2], // SCISSOR_STATE_POINTERS
  [0x7821, 2], // VIEWPORT_STATE_POINTERS_SF_CLIP
  [0x7850, 5], // RASTER
  [0x786e, 4], // TBIMR_TILE_PASS_INFO
  [0x7852, 6], // WM_HZ_OP
  [0x780d, 2], // MULTISAMPLE
  [0x781b, 9], // HS
  [0x7827, 2], // BINDING_TABLE_POINTERS_HS
  [0x782c, 2], // SAMPLER_STATE_POINTERS_HS
  [0x7859, 3], // URB_ALLOC_HS
  [0x787c, 3], // TASK_CONTROL
  [0x787d, 7], // TASK_SHADER
  [0x787e, 10], // TASK_SHADER_DATA
  [0x7880, 3], // URB_ALLOC_TASK
  [0x781c, 5], // TE
  [0x7879, 2], // TASK_REDISTRIB
  [0x781d, 11], // DS
  [0x7828, 2], // BINDING_TABLE_POINTERS_DS
  [0x782d, 2], // SAMPLER_STATE_POINTERS_DS
  [0x785a, 3], // URB_ALLOC_DS
  [0x7811, 10], // GS
  [0x7829, 2], // BINDING_TABLE_POINTERS_GS
  [0x782e, 2], // SAMPLER_STATE_POINTERS_GS
  [0x785b, 3], // URB_ALLOC_GS
  [0x7877, 3], // MESH_CONTROL
  [0x787b, 10], // MESH_SHADER_DATA
  [0x787f, 3], // URB_ALLOC_MESH
  [0x787a, 8], // MESH_SHADER
  [0x7800, 4], // DRAWING_RECTANGLE_FAST
];

// A register read, changed and written by the engine itself, by its
// arithmetic (xe/xe_gt.c:320, xe/instructions/xe_alu_commands.h).
const MI_LOAD_TO_ENGINE = 0x15080001;
const MI_LOAD_FROM_ENGINE = 0x15040001;
const MI_MATH_8 = 0x0d000007;
/** CS_GPR_REG(0, n): the engine's own numbers, 64 bits each. */
const gpr = (n: number): number => 0x600 + n * 8;
/** (r0 & ~r1) | r2, into r0. */
const CLEAR_AND_SET = [
  0x08008000, 0x48008401, 0x10200000, 0x18000031, 0x08008000, 0x08008402,
  0x10300000, 0x18000031,
] as const;
/** CS_MMIO_GROUP_INSTANCE_SELECT: which copy of a steered register the engine reads. */
const STEER = 0xcc;

export type RenderBatch = {
  /** Where a copy of FF_MODE is that's there. */
  group: number;
  instance: number;
  /** The fuses' word on compute's interruption (XEHP_FUSE4, bit 20). */
  threadGroups: boolean;
};

/** The render engine's batch: the masked registers of xe/xe_wa.c's lrc_was for 20.01, FF_MODE read, changed and written, and every state command once, empty (xe/xe_lrc.c:2390, 14019789679). */
export function renderBatch(base: number, o: RenderBatch): Uint32Array {
  const masked = o.threadGroups
    ? [[base + CS_CHICKEN1, 0x2, 0x6] as const, ...MASKED]
    : MASKED;
  const w: number[] = [loadRegisters(masked.length)];
  for (const [at, set, bits = set] of masked) w.push(at, (bits << 16) | set);

  const steer = (to: number): void => {
    w.push(loadRegisters(1), base + STEER, to);
  };
  steer((1 << 30) | (o.group << 23) | (o.instance << 16));
  w.push(MI_LOAD_TO_ENGINE, FF_MODE, gpr(0));
  w.push(loadRegisters(2, LRI_ENGINE), gpr(1), FF_CLEAR, gpr(2), FF_SET);
  w.push(MI_MATH_8, ...CLEAR_AND_SET);
  w.push(MI_LOAD_FROM_ENGINE, gpr(0), FF_MODE);
  w.push(loadRegisters(3, LRI_ENGINE), gpr(0), 0, gpr(1), 0, gpr(2), 0);
  steer(0);

  for (const [command, words] of STATES) {
    w.push(command * 0x10000 + words - 2);
    for (let i = 1; i < words; i++) w.push(0);
  }
  w.push(MI_BATCH_BUFFER_END);
  return Uint32Array.from(w);
}

/** A copy engine has nothing to be set; a compute engine only what its fuses say. */
export function plainBatch(base: number, threadGroups: boolean): Uint32Array {
  return Uint32Array.from([
    ...(threadGroups
      ? [loadRegisters(1), base + CS_CHICKEN1, THREAD_GROUPS]
      : []),
    MI_BATCH_BUFFER_END,
  ]);
}

/**
 * Step `goldens`, by GuC's class: a status page and the registers, as they
 * were saved (what GuC wants, too: xe/xe_guc_ads.c:1045). Throws if one
 * wasn't. Every context after begins with these, and GuC gets them
 * (giveGoldens).
 */
export async function recordGoldens(g: Gpu): Promise<Map<number, Uint8Array>> {
  const { card } = g;
  const { vram, ggtt, regs, log } = card;
  const topology = topologyOf(card);
  const threadGroups = (regs.read(XEHP_FUSE4) & (1 << 20)) !== 0;
  // (FF_MODE's copies are where this one's are: xe/xe_gt_mcr.c has both in one table.)
  const to = steeringOf(topology, HALF_SLICE_CHICKEN7);
  if (to === null) throw new ArcError("no core to read FF_MODE of");

  // The batch, and one that's empty, each with room to read on after it.
  const block = vram.take(3 * PAGE, PAGE, "first batches");
  vram.clear(block);
  const mapped = ggtt.map(
    [{ at: block.at, size: block.size, system: false }],
    "cached",
    "first batches",
  );
  const words = vram.words(block);
  const emptyAt = 2 * PAGE;
  words[emptyAt / 4] = MI_BATCH_BUFFER_END;

  const images = new Map<number, Uint8Array>();
  for (const gucClass of [RENDER, COPY, COMPUTE]) {
    // (The first of each: Linux takes bcs0, too.)
    const e = g.engines.find((x) => x.gucClass === gucClass);
    if (e === undefined) continue;
    const batch =
      gucClass === RENDER
        ? renderBatch(e.regs.base, { ...to, threadGroups })
        : plainBatch(e.regs.base, threadGroups && gucClass === COMPUTE);
    if (batch.length * 4 + PREFETCH > emptyAt)
      throw new ArcError(`a first batch of ${batch.length} words`);
    words.fill(0, 0, emptyAt / 4);
    words.set(batch);
    regs.post();

    const first = await g.open(e, null, { priority: 0, user: false });
    await first.submit({ batch: mapped.at, ggtt: true, flushTlb: false });
    // The engine saves it when it takes up another.
    const other = await g.open(e, null, { priority: 0, user: false });
    await other.submit({
      batch: mapped.at + emptyAt,
      ggtt: true,
      flushTlb: false,
    });

    const all = vram.bytes(first.context.block);
    const image = all.slice(STATUS_AT, STATE_AT + e.state);
    const state = new Uint32Array(image.buffer, PAGE);
    // It was saved if its head is where its ring ended; and it's a context's
    // if it begins as one does.
    const head = state[REG.head] & 0x1ffffc;
    const used = state.reduce((n, w) => n + (w !== 0 ? 1 : 0), 0);
    log.say(
      `${e.name}: ${batch.length} words; saved ${used} words that aren't 0, ` +
        `head ${hex(head)} of ${hex(first.context.tail)}, control ${hex(state[REG.control])}, clock ${state[REG.timestamp]}`,
    );
    if (head !== first.context.tail)
      throw new ArcError(`${e.name} didn't save its first context`);
    // (MI_LOAD_REGISTER_IMM, of whatever bits.)
    if (state[1] >>> 23 !== 0x22)
      throw new ArcError(
        `${e.name} saved something else: it begins with ${hex(state[1])}`,
      );
    images.set(gucClass, image);
    await first.end();
    await other.end();
  }
  await ggtt.unmap(mapped);
  vram.give(block);
  g.goldens = images;
  return images;
}
