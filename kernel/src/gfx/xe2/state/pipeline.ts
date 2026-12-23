// What a pipeline is to the GPU: a compiled pair of shaders, how vertices are
// read, how triangles become pixels, and what becomes of those. All of it is
// packed once; a draw needs what's bound besides (../device.ts). As Mesa's
// iris has it (iris_state.c: iris_store_vs_state, iris_store_fs_state,
// iris_upload_dirty_render_state and what it merges), and for the vertex
// shader's system values anv (genX_shader.c: emit_vs_shader).
import type {
  GPUBlendFactor,
  GPUCompareFunction,
  GPURenderPipelineDescriptor,
} from "../../gpu";
import type { CompiledShader } from "../compiled";
import type { Limits, Urb } from "./limits";
import { Words, pack } from "./pack";
import type { Given } from "./pack";
import * as P from "./packets";
import { VERTEX_FORMATS } from "./surfaces";

/** A shader where the GPU has it. */
export type Placed = {
  readonly shader: CompiledShader;
  /** From where shaders begin (Places.code), a multiple of 64. */
  readonly at: number;
  /** Where its scratch memory's state is, from where surfaces' begin: only if it has any. */
  readonly scratch: number;
};
export type Fixed = Pick<
  GPURenderPipelineDescriptor,
  "primitive" | "depthStencil"
> & {
  readonly buffers: NonNullable<
    GPURenderPipelineDescriptor["vertex"]["buffers"]
  >;
  readonly targets: GPURenderPipelineDescriptor["fragment"]["targets"];
  readonly samples: 1 | 4;
  /** Which of its targets are drawn to: all, if that isn't said. */
  readonly writes?: readonly boolean[];
};

const FACTORS: Record<GPUBlendFactor, "ONE" | "SRC_ALPHA" | "INV_SRC_ALPHA"> = {
  one: "ONE",
  "src-alpha": "SRC_ALPHA",
  "one-minus-src-alpha": "INV_SRC_ALPHA",
};
const COMPARE: Record<GPUCompareFunction, "ALWAYS" | "GREATER"> = {
  always: "ALWAYS",
  greater: "GREATER",
};
const TOPOLOGY = {
  "triangle-list": "TRILIST",
  "triangle-strip": "TRISTRIP",
} as const;

const factorsOf = (t: Fixed["targets"][number]) =>
  t.blend === undefined
    ? ({
        SourceBlendFactor: "ONE",
        DestinationBlendFactor: "ZERO",
        SourceAlphaBlendFactor: "ONE",
        DestinationAlphaBlendFactor: "ZERO",
      } as const)
    : {
        SourceBlendFactor: FACTORS[t.blend.color.srcFactor],
        DestinationBlendFactor: FACTORS[t.blend.color.dstFactor],
        SourceAlphaBlendFactor: FACTORS[t.blend.alpha.srcFactor],
        DestinationAlphaBlendFactor: FACTORS[t.blend.alpha.dstFactor],
      };
const alphaApart = (f: Fixed): boolean =>
  f.targets.some(
    ({ blend: b }) =>
      b !== undefined &&
      (b.color.srcFactor !== b.alpha.srcFactor ||
        b.color.dstFactor !== b.alpha.dstFactor),
  );

/** BLEND_STATE and an entry for each target (one at least): of dynamic state, at a multiple of 64. */
export function blendState(f: Fixed): number[] {
  const words = pack(P.BLEND_STATE, {
    IndependentAlphaBlendEnable: alphaApart(f),
  });
  const n = Math.max(1, f.targets.length);
  for (let i = 0; i < n; i++) {
    const t = f.targets[i];
    const off = t === undefined || f.writes?.[i] === false;
    words.push(
      ...pack(P.BLEND_STATE_ENTRY, {
        ColorBufferBlendEnable: t?.blend !== undefined,
        ...factorsOf(t ?? { format: "bgra8unorm" }),
        ColorBlendFunction: "ADD",
        AlphaBlendFunction: "ADD",
        ColorClampRange: "COLORCLAMP_RTFORMAT",
        PreBlendColorClampEnable: true,
        PostBlendColorClampEnable: true,
        WriteDisableRed: off,
        WriteDisableGreen: off,
        WriteDisableBlue: off,
        WriteDisableAlpha: off,
      }),
    );
  }
  return words;
}

/** Everything of it but where its blending is (3DSTATE_BLEND_STATE_POINTERS). */
export function pipelineCommands(
  vertex: Placed,
  fragment: Placed,
  f: Fixed,
  limits: Limits,
  urb: Urb,
): Uint32Array {
  const [vs, fs] = [vertex.shader, fragment.shader];
  if (vs.vertex === null || fs.fragment === null)
    throw new Error("xe2: a pipeline of the wrong stages");
  const [v, p] = [vs.vertex, fs.fragment];
  const b = new Words(256);

  // The URB: vertices, and nothing for the stages between.
  b.emit(P._3DSTATE_URB_ALLOC_VS, {
    VSURBEntryAllocationSize: urb.size - 1,
    VSURBStartingAddressSlice0: urb.start,
    VSURBStartingAddressSliceN: urb.start,
    VSNumberofURBEntriesSlice0: urb.entries,
    VSNumberofURBEntriesSliceN: urb.entries,
  });
  b.emit(P._3DSTATE_URB_ALLOC_HS, {
    HSURBStartingAddressSlice0: urb.start,
    HSURBStartingAddressSliceN: urb.start,
  });
  b.emit(P._3DSTATE_URB_ALLOC_DS, {
    DSURBStartingAddressSlice0: urb.start,
    DSURBStartingAddressSliceN: urb.start,
  });
  b.emit(P._3DSTATE_URB_ALLOC_GS, {
    GSURBStartingAddressSlice0: urb.start,
    GSURBStartingAddressSliceN: urb.start,
  });

  vertices(b, v, f);
  const inputs = v.attributes.length + (v.system ? 1 : 0);
  b.emit(P._3DSTATE_VS, {
    Enable: true,
    StatisticsEnable: true,
    KernelStartPointer: vertex.at,
    BindingTableEntryCount: vs.surfaces.length,
    ScratchSpaceBuffer: vs.scratch > 0 ? vertex.scratch / 64 : 0,
    // (Of 32 bytes: two elements. One's there even if the shader has none.)
    VertexURBEntryReadLength: Math.ceil(Math.max(1, inputs) / 2),
    DispatchGRFStartRegisterForURBData: vs.start,
    MaximumNumberofThreads: limits.vertexThreads - 1,
  });

  // Triangles. The first vertex is the one flat varyings are of.
  b.emit(P._3DSTATE_CLIP, {
    ClipEnable: true,
    ClipMode: "CLIPMODE_NORMAL",
    APIMode: "APIMODE_D3D",
    StatisticsEnable: true,
    EarlyCullEnable: true,
    GuardbandClipTestEnable: true,
    ViewportXYClipTestEnable: true,
    ForceUserClipDistanceClipTestEnableBitmask: true,
    TriangleFanProvokingVertexSelect: 1,
    NonPerspectiveBarycentricEnable: p.linear,
    ForceZeroRTAIndexEnable: true,
    MinimumPointWidth: 0.125,
    MaximumPointWidth: 255.875,
  });
  b.emit(P._3DSTATE_SF, {
    ViewportTransformEnable: true,
    StatisticsEnable: true,
    DerefBlockSize: urb.few ? "Per Poly Deref Mode" : "Block Deref Size 32",
    LineWidth: 1,
    PointWidth: 1,
    PointWidthSource: "State",
    AALineDistanceMode: "AALINEDISTANCE_TRUE",
    TriangleFanProvokingVertexSelect: 1,
  });
  b.emit(P._3DSTATE_RASTER, {
    // (anv's, for triangles that are filled: whatever samples there are.)
    APIMode: "DX10.1+",
    DXMultisampleRasterizationEnable: true,
    CullMode: f.primitive?.cullMode === "back" ? "BACK" : "NONE",
    FrontWinding:
      (f.primitive?.frontFace ?? "ccw") === "ccw"
        ? "Counter Clockwise"
        : "Clockwise",
    FrontFaceFillMode: "SOLID",
    BackFaceFillMode: "SOLID",
    ScissorRectangleEnable: true,
    ViewportZNearClipTestEnable: true,
    ViewportZFarClipTestEnable: true,
  });
  b.emit(P._3DSTATE_MULTISAMPLE, {
    PixelLocation: "CENTER",
    NumberofMultisamples: Math.log2(f.samples),
  });
  b.emit(P._3DSTATE_SAMPLE_MASK, { SampleMask: 2 ** f.samples - 1 });

  varyings(b, v.outputs, p.inputs);

  // Pixels.
  b.emit(P._3DSTATE_WM, {
    StatisticsEnable: true,
    BarycentricInterpolationMode: (p.perspective ? 1 : 0) | (p.linear ? 8 : 0),
    EarlyDepthStencilControl: "EDSC_NORMAL",
    ForceThreadDispatchEnable: p.kills ? "ForceON" : 0,
    LineAntialiasingRegionWidth: "1.0 pixels",
    LineEndCapAntialiasingRegionWidth: "0.5 pixels",
    PointRasterizationRule: "RASTRULE_UPPER_LEFT",
  });
  b.emit(P._3DSTATE_PS, {
    Kernel0Enable: true,
    Kernel0SIMDWidth: "SIMD16",
    Kernel0PolyPackingPolicy: "POLY_PACK16_FIXED",
    KernelStartPointer0: fragment.at,
    DispatchGRFStartRegisterForConstantSetupData0: fs.start,
    BindingTableEntryCount: fs.surfaces.length,
    ScratchSpaceBuffer: fs.scratch > 0 ? fragment.scratch / 64 : 0,
    MaximumNumberofThreadsPerPSD: limits.pixelThreads - 1,
  });
  b.emit(P._3DSTATE_PS_EXTRA, {
    PixelShaderValid: true,
    PixelShaderKillsPixel: p.kills,
    PixelShaderUsesSourceDepth: p.depth,
    PixelShaderUsesSourceW: p.w,
    oMaskPresenttoRenderTarget: p.sampleMask,
  });
  const first = f.targets[0];
  b.emit(P._3DSTATE_PS_BLEND, {
    HasWriteableRT: f.targets.some((_, i) => f.writes?.[i] !== false),
    ColorBufferBlendEnable: first?.blend !== undefined,
    ...factorsOf(first ?? { format: "bgra8unorm" }),
    IndependentAlphaBlendEnable: alphaApart(f),
  });
  const { depthStencil: d } = f;
  b.emit(P._3DSTATE_WM_DEPTH_STENCIL, {
    // (Always is no test, but what's written is only written with one.)
    DepthTestEnable:
      d !== undefined && (d.depthWriteEnabled || d.depthCompare !== "always"),
    DepthTestFunction: COMPARE[d?.depthCompare ?? "always"],
    DepthBufferWriteEnable: d?.depthWriteEnabled ?? false,
  });
  return b.view().slice();
}

/** Where vertices' elements are in their buffers, and the last one, which has none: numbers the hardware counts. */
function vertices(
  b: Words,
  v: NonNullable<CompiledShader["vertex"]>,
  f: Fixed,
): void {
  const all = f.buffers.flatMap((buffer, i) =>
    buffer.attributes.map((a) => ({ ...a, buffer: i })),
  );
  const elements: Given<typeof P.VERTEX_ELEMENT_STATE>[] = v.attributes.map(
    (location) => {
      const a = all.find((x) => x.shaderLocation === location);
      if (a === undefined)
        throw new Error(`xe2: no buffer has attribute ${location}`);
      const { number, components } = VERTEX_FORMATS[a.format];
      return {
        Valid: true,
        VertexBufferIndex: a.buffer,
        SourceElementFormat: number,
        SourceElementOffset: a.offset,
        Component0Control: "STORE_SRC",
        Component1Control: "STORE_SRC",
        Component2Control: components > 2 ? "STORE_SRC" : "STORE_0",
        Component3Control: components > 3 ? "STORE_SRC" : "STORE_1_FP",
      };
    },
  );
  const slot = elements.length;
  // (There has to be one.)
  if (v.system || slot === 0)
    elements.push({
      Valid: true,
      SourceElementFormat: VERTEX_FORMATS.float32x4.number,
      Component0Control: "STORE_0",
      Component1Control: "STORE_0",
      Component2Control: "STORE_0",
      Component3Control: "STORE_0",
    });
  b.emitWith(P._3DSTATE_VERTEX_ELEMENTS, P.VERTEX_ELEMENT_STATE, elements);
  elements.forEach((_, VertexElementIndex) =>
    b.emit(P._3DSTATE_VF_INSTANCING, { VertexElementIndex }),
  );
  b.emit(
    P._3DSTATE_VF_SGVS,
    v.system
      ? {
          VertexIDEnable: true,
          VertexIDComponentNumber: "COMP_2",
          VertexIDElementOffset: slot,
          InstanceIDEnable: true,
          InstanceIDComponentNumber: "COMP_3",
          InstanceIDElementOffset: slot,
        }
      : {},
  );
  b.emit(
    P._3DSTATE_VF_SGVS_2,
    v.system
      ? {
          XP0Enable: 1,
          XP0SourceSelect: "XP0_PARAMETER",
          XP0ComponentNumber: "COMP_0",
          XP0ElementOffset: slot,
          XP1Enable: 1,
          XP1SourceSelect: "Starting Instance Location",
          XP1ComponentNumber: "COMP_1",
          XP1ElementOffset: slot,
        }
      : {},
  );
  b.emit(P._3DSTATE_VF_TOPOLOGY, {
    PrimitiveTopologyType: TOPOLOGY[f.primitive?.topology ?? "triangle-list"],
  });
}

/** Which of a vertex's slots each of the fragment shader's inputs is. */
function varyings(
  b: Words,
  outputs: readonly number[],
  inputs: NonNullable<CompiledShader["fragment"]>["inputs"],
): void {
  if (inputs.length > 16) throw new Error("xe2: more than 16 varyings");
  // (Before the first are the header and the position.)
  const slots = inputs.map(({ location }) => {
    const i = outputs.indexOf(location);
    if (i < 0) throw new Error(`xe2: no vertex has varying ${location}`);
    return 2 + i;
  });
  // They're read in twos.
  const from = slots.length === 0 ? 0 : Math.floor(Math.min(...slots) / 2);
  const last = slots.length === 0 ? -1 : Math.max(...slots);
  const sbe: { [name: string]: number | boolean } = {
    AttributeSwizzleEnable: true,
    NumberofSFOutputAttributes: inputs.length,
    ForceVertexURBEntryReadOffset: true,
    ForceVertexURBEntryReadLength: true,
    VertexURBEntryReadOffset: from,
    VertexURBEntryReadLength:
      last < 0 ? 0 : Math.ceil((last + 1 - from * 2) / 2),
    ConstantInterpolationEnable: inputs.reduce(
      (all, { flat }, i) => all + (flat ? 2 ** i : 0),
      0,
    ),
  };
  for (let i = 0; i < 32; i++) sbe[`AttributeActiveComponentFormat${i}`] = 3;
  b.emit(P._3DSTATE_SBE, sbe);
  const swizzle: { [name: string]: number } = {};
  slots.forEach((slot, i) => {
    swizzle[`Attribute${i}SourceAttribute`] = slot - from * 2;
  });
  b.emit(P._3DSTATE_SBE_SWIZ, swizzle);
}

/** Pixels of a target, for clip space that's WebGPU's: y goes up, z from 0 to 1. */
export function viewportState(width: number, height: number): number[] {
  // How far beyond the edges the rasterizer can count, 16384 pixels from the
  // middle, in clip space (intel_calculate_guardband_size).
  const [x, y] = [16384 / (width / 2), 16384 / (height / 2)];
  return pack(P.SF_CLIP_VIEWPORT, {
    ViewportMatrixElementm00: width / 2,
    ViewportMatrixElementm11: -height / 2,
    ViewportMatrixElementm22: 1,
    ViewportMatrixElementm30: width / 2,
    ViewportMatrixElementm31: height / 2,
    ViewportMatrixElementm32: 0,
    XMinClipGuardband: -x,
    XMaxClipGuardband: x,
    YMinClipGuardband: -y,
    YMaxClipGuardband: y,
    XMinViewPort: 0,
    XMaxViewPort: width - 1,
    YMinViewPort: 0,
    YMaxViewPort: height - 1,
  });
}
/** Pixels that may be drawn: x, y, and how many. */
export function scissorState(
  x: number,
  y: number,
  width: number,
  height: number,
): number[] {
  // (Both ends are in it. None at all is one that ends before it begins.)
  const none = width <= 0 || height <= 0;
  return pack(P.SCISSOR_RECT, {
    ScissorRectangleXMin: none ? 1 : x,
    ScissorRectangleYMin: none ? 1 : y,
    ScissorRectangleXMax: none ? 0 : x + width - 1,
    ScissorRectangleYMax: none ? 0 : y + height - 1,
  });
}
