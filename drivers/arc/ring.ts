// What goes into a ring for a job (xe/xe_ring_ops.c): begun, the batch,
// flushes, finished, an interrupt. Only words: nothing here touches the card.
// The commands' encodings are xe/instructions/'s.
import { COMPUTE, COPY } from "./engines";
import type { Engine } from "./engines";

export type Job = {
  /** The batch's address, or null: an empty job, which is done when those before it are. */
  readonly batch: number | null;
  /** The address is the GGTT's, not the context's space's: the driver's own batches only. */
  readonly ggtt: boolean;
  /** Something was bound since its last one: the TLB is emptied before. */
  readonly flushTlb: boolean;
};
/** The most words a job takes. */
export const JOB_WORDS = 74;

/** What a job writes of itself, in the page of its context's numbers (context.ts): bytes from its beginning. */
export const FINISHED_AT = 0;
export const BEGUN_AT = 8;
/** The context's own clock as the job began (Linux keeps it in the status page: xe/xe_lrc.c:747). */
export const CLOCK_AT = 16;

// MI commands (xe/instructions/xe_mi_commands.h), with their lengths.
export const MI_NOOP = 0;
export const MI_USER_INTERRUPT = 0x01000000;
export const MI_ARB_CHECK = 0x02800000;
export const MI_ARB_OFF = 0x04000000;
export const MI_ARB_ON = 0x04000001;
export const MI_BATCH_BUFFER_END = 0x05000000;
/** The ring's reader doesn't read on past what changes how it reads. */
const PREPARSER_OFF = MI_ARB_CHECK | 0x101;
const PREPARSER_ON = MI_ARB_CHECK | 0x100;
/** A word to a GGTT address. */
export const MI_STORE_WORD_GGTT = 0x10400002;
/** A register of the engine's own, by its offset from the base, to a GGTT address. */
const MI_STORE_REGISTER_GGTT = 0x12480002;
/** Waits until what was written before is, then writes a word to a GGTT address (bit 2 of it says so). */
const MI_FLUSH_STORE = 0x13004002;
const FLUSH_TO_GGTT = 0x4;
const FLUSH_TLB = 0x40000;
/** A batch at an address of the GGTT's; with bit 8, of the context's own space, where it may do what programs may. */
const MI_BATCH_GGTT = 0x18800001;
const MI_BATCH_SPACE = 0x100;

// PIPE_CONTROL's (xe/instructions/xe_gpu_commands.h): six words, of which the
// first two say what's flushed.
export const PIPE_CONTROL = 0x7a000004;
const PC0_L3_READ_ONLY_INVALIDATE = 1 << 10;
const PC0_HDC_FLUSH = 1 << 9;
const PC0_UNTYPED_FLUSH = 1 << 11;
const PC_COMMAND_INVALIDATE = 1 << 29;
const PC_TILE_FLUSH = 1 << 28;
const PC_AMFS_FLUSH = 1 << 25;
const PC_GGTT = 1 << 24;
const PC_STORE_INDEX = 1 << 21;
export const PC_CS_STALL = 1 << 20;
const PC_SNAPSHOT_RESET = 1 << 19;
const PC_TLB_INVALIDATE = 1 << 18;
const PC_PSD_SYNC = 1 << 17;
export const PC_QW_WRITE = 1 << 14;
const PC_DEPTH_STALL = 1 << 13;
const PC_TARGET_FLUSH = 1 << 12;
const PC_INSTRUCTION_INVALIDATE = 1 << 11;
const PC_TEXTURE_INVALIDATE = 1 << 10;
const PC_FLUSH_ENABLE = 1 << 7;
const PC_DC_FLUSH = 1 << 5;
const PC_VF_INVALIDATE = 1 << 4;
const PC_CONST_INVALIDATE = 1 << 3;
const PC_STATE_INVALIDATE = 1 << 2;
const PC_SCOREBOARD_STALL = 1 << 1;
const PC_DEPTH_FLUSH = 1 << 0;
/** What a compute engine, which has no 3D pipeline, mustn't be told (PIPE_CONTROL_3D_ENGINE_FLAGS). */
const PC_3D =
  PC_TARGET_FLUSH |
  PC_DEPTH_FLUSH |
  PC_TILE_FLUSH |
  PC_DEPTH_STALL |
  PC_SCOREBOARD_STALL |
  PC_PSD_SYNC |
  PC_AMFS_FLUSH |
  PC_VF_INVALIDATE |
  PC_SNAPSHOT_RESET;
/** Where in the status page the invalidation before a batch writes, which nobody reads (LRC_PPHWSP_FLUSH_INVAL_SCRATCH_ADDR). */
const SCRATCH = 0xd0;

/** The lower and upper halves of an address. */
export const lower = (at: number): number => at % 4294967296;
export const upper = (at: number): number => Math.floor(at / 4294967296);
/** The upper half of an address of 48 bits as programs' drivers give it: bit 47 goes on to the top (Mesa's intel_canonical_address). iris' batches are all up there, and Linux hands on what it's given. */
const signed = (at: number): number =>
  at < 2 ** 47 ? upper(at) : upper(at) + 0xffff0000;

/** A job's words: `numbers` is the GGTT address of the context's sequence numbers, `n` this one's. An even number of them. */
export function jobWords(
  e: Engine,
  j: Job,
  numbers: number,
  n: number,
): number[] {
  const copy = e.gucClass === COPY;
  const not3D = e.gucClass === COMPUTE ? ~PC_3D : ~0;
  const begun = numbers + BEGUN_AT;
  // The context's clock as it begins (RING_CTX_TIMESTAMP): how long it ran
  // is that and what's in the context's image when it's off the engine.
  const w = [MI_STORE_REGISTER_GGTT, 0x3a8, numbers + CLOCK_AT, 0];
  if (copy) {
    if (j.flushTlb)
      w.push(
        PREPARSER_OFF,
        MI_FLUSH_STORE | FLUSH_TLB,
        begun | FLUSH_TO_GGTT,
        0,
        n,
        PREPARSER_ON,
      );
    else w.push(MI_STORE_WORD_GGTT, begun, 0, n);
  } else {
    let what =
      PC_COMMAND_INVALIDATE |
      PC_INSTRUCTION_INVALIDATE |
      PC_TEXTURE_INVALIDATE |
      PC_VF_INVALIDATE |
      PC_CONST_INVALIDATE |
      PC_STATE_INVALIDATE |
      PC_QW_WRITE |
      PC_STORE_INDEX |
      PC_CS_STALL;
    if (j.flushTlb) what |= PC_TLB_INVALIDATE;
    what &= not3D;
    const first = (what & PC_VF_INVALIDATE) !== 0;
    w.push(
      PREPARSER_OFF,
      PIPE_CONTROL | (first ? PC0_L3_READ_ONLY_INVALIDATE : 0),
      what,
      SCRATCH,
      0,
      0,
      0,
      PREPARSER_ON,
      MI_STORE_WORD_GGTT,
      begun,
      0,
      n,
    );
  }
  if (j.batch !== null)
    w.push(
      MI_BATCH_GGTT | (j.ggtt ? 0 : MI_BATCH_SPACE),
      lower(j.batch),
      signed(j.batch),
    );
  // Nothing takes the engine from it until it has said that it's done.
  w.push(MI_ARB_OFF);
  if (copy)
    w.push(MI_FLUSH_STORE, (numbers + FINISHED_AT) | FLUSH_TO_GGTT, 0, n);
  else
    w.push(
      PIPE_CONTROL | PC0_HDC_FLUSH | PC0_UNTYPED_FLUSH,
      (PC_TILE_FLUSH |
        PC_TARGET_FLUSH |
        PC_DEPTH_FLUSH |
        PC_DC_FLUSH |
        PC_FLUSH_ENABLE |
        PC_CS_STALL) &
        not3D,
      0,
      0,
      0,
      0,
      PIPE_CONTROL,
      PC_GGTT | PC_QW_WRITE | PC_FLUSH_ENABLE | PC_CS_STALL,
      numbers + FINISHED_AT,
      0,
      n,
      0,
    );
  w.push(MI_USER_INTERRUPT, MI_ARB_ON, MI_ARB_CHECK);
  if (w.length % 2 !== 0) w.push(MI_NOOP);
  return w.map((x) => x >>> 0);
}
