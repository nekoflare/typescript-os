// What copies texels between textures, which are in tiles, and memory that the
// CPU reads and writes, which is linear: the blitter's XY_BLOCK_COPY_BLT, of a
// queue of the device's own. (The driver's copies, MEM_COPY, know rows of
// bytes only.) As Mesa has it for verx10 200: blorp_xy_block_copy_blt,
// iris_init_copy_context, and what iris_emit_raw_pipe_control makes of a flush
// there.
import type { Words } from "./pack";
import * as P from "./packets";
import { FORMATS, MOCS } from "./surfaces";
import type { Lay } from "./surfaces";

export type Picture = {
  readonly lay: Lay;
  readonly address: number;
  /** (It copies from and to either; it's told so that it knows how fast that is.) */
  readonly where: "vram" | "system";
};
export type Corner = readonly [x: number, y: number];

/** By the bytes of a texel. */
const DEPTHS: Record<number, "8_BIT" | "32_BIT" | "64_BIT" | "128_BIT"> = {
  1: "8_BIT",
  4: "32_BIT",
  8: "64_BIT",
  16: "128_BIT",
};
const TILINGS = { LINEAR: "LINEAR", TILE4: "4", TILE64: "64" } as const;
/** Its MOCS is an index alone, without the bit that says it's encrypted. */
const MOCS_INDEX = MOCS >> 1;

/** `width` by `height` texels from `from`'s corner on, as they are, to `to`'s. */
export function copyTexels(
  b: Words,
  from: Picture,
  [x, y]: Corner,
  to: Picture,
  [left, top]: Corner,
  width: number,
  height: number,
): void {
  const [a, z] = [from.lay, to.lay];
  const { bytes } = FORMATS[z.format];
  if (FORMATS[a.format].bytes !== bytes || a.samples !== 1 || z.samples !== 1)
    throw new Error(`xe2: no copy is from ${a.format} to ${z.format}`);
  for (const [l, u, v] of [
    [a, x, y],
    [z, left, top],
  ] as const)
    if (
      ![u, v, width, height].every(Number.isInteger) ||
      !(u >= 0 && v >= 0 && width >= 1 && height >= 1) ||
      !(u + width <= l.width && v + height <= l.height)
    )
      throw new Error("xe2: a copy beyond a texture's end");
  b.emit(P.XY_BLOCK_COPY_BLT, {
    ColorDepth: DEPTHS[bytes],
    DestinationPitch: pitchOf(z),
    DestinationMOCSindex: MOCS_INDEX,
    DestinationTiling: TILINGS[z.tiling],
    DestinationX1: left,
    DestinationY1: top,
    DestinationX2: left + width,
    DestinationY2: top + height,
    DestinationBaseAddress: to.address,
    DestinationTargetMemory: to.where === "vram" ? "LOCAL" : "SYSTEM",
    DestinationSurfaceType: "2D",
    DestinationSurfaceWidth: z.width - 1,
    DestinationSurfaceHeight: z.height - 1,
    DestinationSurfaceQPitch: z.layer / 4,
    DestinationHorizontalAlign: "HALIGN_128",
    DestinationVerticalAlign: "VALIGN_4",
    DestinationMipTailStartLOD: 1,
    SourceX1: x,
    SourceY1: y,
    SourcePitch: pitchOf(a),
    SourceMOCSindex: MOCS_INDEX,
    SourceTiling: TILINGS[a.tiling],
    SourceBaseAddress: from.address,
    SourceTargetMemory: from.where === "vram" ? "LOCAL" : "SYSTEM",
    SourceSurfaceType: "2D",
    SourceSurfaceWidth: a.width - 1,
    SourceSurfaceHeight: a.height - 1,
    SourceSurfaceQPitch: a.layer / 4,
    SourceHorizontalAlign: "HALIGN_128",
    SourceVerticalAlign: "VALIGN_4",
    SourceMipTailStartLOD: 1,
  });
}
/** In bytes, or where there are tiles in words. */
const pitchOf = (l: Lay): number =>
  (l.tiling === "LINEAR" ? l.pitch : l.pitch / 4) - 1;

/** What a batch of them begins with: Mesa's drivers tell the copy engine, too, where memory's fences are. */
export function beginCopies(b: Words, odds: number): void {
  b.emit(P.STATE_SYSTEM_MEM_FENCE_ADDRESS, { SystemMemoryFenceAddress: odds });
}
/** What was copied before is in memory before anything else is copied. */
export function betweenCopies(b: Words, odds: number): void {
  b.emit(P.MI_FLUSH_DW, {
    PostSyncOperation: "Write Immediate Data",
    Address: odds,
  });
}
/** Everything that was copied is in memory. */
export function endCopies(b: Words, odds: number): void {
  betweenCopies(b, odds);
  b.emit(P.MI_BATCH_BUFFER_END);
  // (Commands end at a multiple of 8 bytes.)
  b.align(8);
}
