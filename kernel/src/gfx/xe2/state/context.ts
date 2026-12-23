// What every batch begins and ends with, and what's between its passes: where
// states are, what's always the same, and what caches have to write back or
// forget. As Mesa's iris has it (iris_state.c: iris_init_render_context,
// init_state_base_address, iris_emit_raw_pipe_control), for verx10 200. A
// batch counts on nothing that one before it said.
import type { Limits } from "./limits";
import { pack } from "./pack";
import type { Words } from "./pack";
import * as P from "./packets";
import { MOCS } from "./surfaces";

/** Where a batch's things are, each at a multiple of 4 KiB. */
export type Places = {
  /** Shaders are at offsets from here: 4 GiB at most. */
  readonly code: number;
  /** Viewports, blending, samplers and so on, and how many bytes there may be. */
  readonly dynamic: number;
  readonly dynamicSize: number;
  /** Binding tables (the first 2 MiB) and surfaces' states. */
  readonly surfaces: number;
  readonly surfacesSize: number;
  /** A page of the GPU's own, that it writes to for nobody to read. */
  readonly odds: number;
};
const G4 = 2 ** 32;
const PAGE = 4096;

/** All that was drawn is in memory, and nothing's running any more; then the caches that only read forget what they had. */
function begin(b: Words, p: Places): void {
  // (Render targets are written back before the bases change: Wa_18039438632.)
  b.emit(P.PIPE_CONTROL, {
    CommandStreamerStallEnable: true,
    RenderTargetCacheFlushEnable: true,
    DepthCacheFlushEnable: true,
    HDCPipelineFlushEnable: true,
    UntypedDataPortCacheFlushEnable: true,
    PostSyncOperation: "Write Immediate Data",
    Address: p.odds,
  });
  b.emit(P.STATE_BASE_ADDRESS, {
    GeneralStateMOCS: MOCS,
    StatelessDataPortAccessMOCS: MOCS,
    DynamicStateMOCS: MOCS,
    IndirectObjectMOCS: MOCS,
    InstructionMOCS: MOCS,
    SurfaceStateMOCS: MOCS,
    BindlessSurfaceStateMOCS: MOCS,
    BindlessSamplerStateMOCS: MOCS,
    L1CacheControl: "WB",
    GeneralStateBaseAddressModifyEnable: true,
    GeneralStateBufferSizeModifyEnable: true,
    GeneralStateBufferSize: G4 / PAGE - 1,
    IndirectObjectBaseAddressModifyEnable: true,
    IndirectObjectBufferSizeModifyEnable: true,
    IndirectObjectBufferSize: G4 / PAGE - 1,
    InstructionBaseAddressModifyEnable: true,
    InstructionBaseAddress: p.code,
    InstructionBuffersizeModifyEnable: true,
    InstructionBufferSize: G4 / PAGE - 1,
    DynamicStateBaseAddressModifyEnable: true,
    DynamicStateBaseAddress: p.dynamic,
    DynamicStateBufferSizeModifyEnable: true,
    DynamicStateBufferSize: p.dynamicSize / PAGE,
    SurfaceStateBaseAddressModifyEnable: true,
    SurfaceStateBaseAddress: p.surfaces,
    // (Scratch memory's state is found from either.)
    BindlessSurfaceStateBaseAddressModifyEnable: true,
    BindlessSurfaceStateBaseAddress: p.surfaces,
    BindlessSurfaceStateSize: p.surfacesSize / 64 - 1,
    BindlessSamplerStateBaseAddressModifyEnable: true,
  });
  // (Binding tables' pointers count from here, not from the surfaces' base;
  // what's in the tables does from that.)
  b.emit(P._3DSTATE_BINDING_TABLE_POOL_ALLOC, {
    MOCS,
    BindingTablePoolBaseAddress: p.surfaces,
    BindingTablePoolBufferSize: p.surfacesSize / PAGE,
  });
  b.emit(P.PIPE_CONTROL, {
    CommandStreamerStallEnable: true,
    TextureCacheInvalidationEnable: true,
    ConstantCacheInvalidationEnable: true,
    StateCacheInvalidationEnable: true,
    InstructionCacheInvalidateEnable: true,
    VFCacheInvalidationEnable: true,
    // (What vertices and indices are cached in besides.)
    L3ReadOnlyCacheInvalidationEnable: true,
    PostSyncOperation: "Write Immediate Data",
    Address: p.odds,
  });
}

/** What a batch begins with, before what was recorded. */
export function prologue(b: Words, p: Places, limits: Limits): void {
  begin(b, p);
  b.emit(P.STATE_SYSTEM_MEM_FENCE_ADDRESS, {
    SystemMemoryFenceAddress: p.odds,
  });
  b.emit(P._3DSTATE_3D_MODE, {
    DX10OGLBorderModeforYCRCB: true,
    DX10OGLBorderModeforYCRCBMask: true,
    EnableOOOreadsinRCPB: true,
    EnableOOOreadsinRCPBMask: true,
    // (Wa_14024015672: rhwo())
    RCCRHWOOptimizationDisable: true,
    RCCRHWOOptimizationDisableMask: true,
  });
  b.emit(P._3DSTATE_DRAWING_RECTANGLE_FAST, {
    ClippedDrawingRectangleXMax: 0xffff,
    ClippedDrawingRectangleYMax: 0xffff,
  });
  // Where samples lie in a pixel: the middle, or the standard's four (with
  // two or eight nothing's drawn).
  b.emit(P._3DSTATE_SAMPLE_PATTERN, {
    _1xSample0XOffset: 0.5,
    _1xSample0YOffset: 0.5,
    _4xSample0XOffset: 0.375,
    _4xSample0YOffset: 0.125,
    _4xSample1XOffset: 0.875,
    _4xSample1YOffset: 0.375,
    _4xSample2XOffset: 0.125,
    _4xSample2YOffset: 0.625,
    _4xSample3XOffset: 0.625,
    _4xSample3YOffset: 0.875,
  });
  b.emit(P._3DSTATE_AA_LINE_PARAMETERS);
  b.emit(P._3DSTATE_WM_CHROMAKEY);
  b.emit(P._3DSTATE_WM_HZ_OP);
  b.emit(P._3DSTATE_POLY_STIPPLE_OFFSET);
  b.emit(P._3DSTATE_MESH_CONTROL);
  b.emit(P._3DSTATE_TASK_CONTROL);
  // Nothing's pushed, but the room for it is kept: a quarter for each stage
  // that isn't the fragment shader's.
  const each = Math.floor(limits.urb.pushKib / 4);
  (
    [
      P._3DSTATE_PUSH_CONSTANT_ALLOC_VS,
      P._3DSTATE_PUSH_CONSTANT_ALLOC_HS,
      P._3DSTATE_PUSH_CONSTANT_ALLOC_DS,
      P._3DSTATE_PUSH_CONSTANT_ALLOC_GS,
    ] as const
  ).forEach((l, i) =>
    b.push(
      pack(l, { ConstantBufferOffset: each * i, ConstantBufferSize: each }),
    ),
  );
  b.emit(P._3DSTATE_CONSTANT_ALL, { ShaderUpdateEnable: 0x1f, MOCS });
  // Nothing's bound yet, and there's never anything of the stages between.
  b.emit(P._3DSTATE_BINDING_TABLE_POINTERS_VS);
  b.emit(P._3DSTATE_BINDING_TABLE_POINTERS_PS);
  b.emit(P._3DSTATE_SAMPLER_STATE_POINTERS_VS);
  b.emit(P._3DSTATE_SAMPLER_STATE_POINTERS_PS);
  b.emit(P._3DSTATE_BINDING_TABLE_POINTERS_HS);
  b.emit(P._3DSTATE_BINDING_TABLE_POINTERS_DS);
  b.emit(P._3DSTATE_BINDING_TABLE_POINTERS_GS);
  b.emit(P._3DSTATE_HS);
  b.emit(P._3DSTATE_TE);
  b.emit(P._3DSTATE_DS);
  b.emit(P._3DSTATE_GS);
  b.emit(P._3DSTATE_STREAMOUT);
  b.emit(P._3DSTATE_PRIMITIVE_REPLICATION);
  b.emit(P._3DSTATE_DEPTH_BOUNDS, { DepthBoundsTestMaxValue: 1 });
  b.emit(P._3DSTATE_VF_STATISTICS);
  b.emit(P._3DSTATE_VF, { GeometryDistributionEnable: true });
  b.emit(P._3DSTATE_VFG, {
    DistributionMode: "RR_STRICT",
    DistributionGranularity: "Batch Level Granularity",
    List3BatchSizeScale: 2,
    List2BatchSizeScale: 1,
    List1BatchSizeScale: 2,
    StripBatchSizeScale: 3,
    PatchBatchSizeScale: 1,
    PatchBatchSizeMultiplier: 31,
  });
}

/** Before another pass: what the ones before it drew can be read, and drawn onto. */
export function betweenPasses(b: Words, odds: number): void {
  // (Caches that are written back are only certain to be once something that's
  // written after them is; the next command forgets at once.)
  b.emit(P.PIPE_CONTROL, {
    CommandStreamerStallEnable: true,
    RenderTargetCacheFlushEnable: true,
    DepthCacheFlushEnable: true,
    // (Which goes with other targets at the same places of binding tables.)
    StallAtPixelScoreboard: true,
    PostSyncOperation: "Write Immediate Data",
    Address: odds,
  });
  b.emit(P.PIPE_CONTROL, { TextureCacheInvalidationEnable: true });
}

/**
 * Wa_14024015672: a way of the render cache's to do less is only right with
 * several samples. What was drawn has to be out of that cache before.
 */
export function rhwo(b: Words, on: boolean): void {
  b.emit(P._3DSTATE_3D_MODE, {
    RCCRHWOOptimizationDisable: !on,
    RCCRHWOOptimizationDisableMask: true,
  });
}

/** Everything that was drawn is in memory, where others than this engine see it. */
export function epilogue(b: Words, odds: number): void {
  b.emit(P.PIPE_CONTROL, {
    CommandStreamerStallEnable: true,
    RenderTargetCacheFlushEnable: true,
    DepthCacheFlushEnable: true,
    HDCPipelineFlushEnable: true,
    UntypedDataPortCacheFlushEnable: true,
    ForceDeviceCoherency: true,
    PostSyncOperation: "Write Immediate Data",
    Address: odds,
  });
  b.emit(P.MI_BATCH_BUFFER_END);
  // (Commands end at a multiple of 8 bytes.)
  b.align(8);
}

/** The render engine's clock, RCS_TIMESTAMP, as an offset from its own registers. */
const TIMESTAMP = 0x358;
/** The time at `address` (64 bits): now, that is before what comes is drawn. */
export function timeBefore(b: Words, address: number): void {
  // (After all that came before: a pass is timed, not what's still going on.)
  b.emit(P.PIPE_CONTROL, { CommandStreamerStallEnable: true });
  for (const half of [0, 4])
    b.emit(P.MI_STORE_REGISTER_MEM, {
      AddCSMMIOStartOffset: 1,
      RegisterAddress: TIMESTAMP + half,
      MemoryAddress: address + half,
    });
}
/** The time at `address`: once everything is drawn. */
export function timeAfter(b: Words, address: number): void {
  b.emit(P.PIPE_CONTROL, {
    CommandStreamerStallEnable: true,
    PostSyncOperation: "Write Timestamp",
    Address: address,
  });
}
