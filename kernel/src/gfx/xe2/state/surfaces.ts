// What a texture or a buffer is to the GPU: how it lies in memory, and the
// states that say so. Textures are linear and uncompressed, but for two kinds
// that the hardware has no linear form of, and which nobody but the GPU ever
// reads: depth is of tiles of 4 KiB, and what has several samples of tiles of
// 64 KiB. (Mesa's isl does the same; states are what isl_surface_state.c and
// isl_emit_depth_stencil.c make for verx10 200.)
import type { GPUTextureFormat, GPUVertexFormat } from "../../gpu";
import { pack } from "./pack";
import type { Given } from "./pack";
import * as P from "./packets";

/**
 * How memory is cached by the page attribute table: what it says for the page
 * (isl_device_setup_mocs: L3 and L4 write back). Every address of a command
 * has one.
 */
export const MOCS = 1 << 1;
/** Bytes of a surface's state, and what it has to be aligned to. */
export const SURFACE_STATE = 64;

type Channel = "RED" | "GREEN" | "BLUE" | "ALPHA" | "ZERO" | "ONE";
type Format = {
  /** Its number (isl.h). */
  readonly number: number;
  /** Bytes of a texel. */
  readonly bytes: number;
  /** What a shader reads: what a format hasn't is 0, 0, 0, 1. */
  readonly channels: readonly [Channel, Channel, Channel, Channel];
  /** Of whole numbers: it can't be blended. */
  readonly integers: boolean;
};
const RGBA = ["RED", "GREEN", "BLUE", "ALPHA"] as const;
const R = ["RED", "ZERO", "ZERO", "ONE"] as const;
export const FORMATS: Record<GPUTextureFormat, Format> = {
  r8unorm: { number: 320, bytes: 1, channels: R, integers: false },
  bgra8unorm: { number: 192, bytes: 4, channels: RGBA, integers: false },
  rg16uint: {
    number: 207,
    bytes: 4,
    channels: ["RED", "GREEN", "ZERO", "ONE"],
    integers: true,
  },
  rgba16float: { number: 132, bytes: 8, channels: RGBA, integers: false },
  rgba32uint: { number: 2, bytes: 16, channels: RGBA, integers: true },
  rgba32float: { number: 0, bytes: 16, channels: RGBA, integers: false },
  // (As a texture. A depth buffer has numbers of its own.)
  depth32float: { number: 216, bytes: 4, channels: R, integers: false },
};
export const VERTEX_FORMATS: Record<
  GPUVertexFormat,
  { number: number; components: number }
> = {
  float32x2: { number: 133, components: 2 },
  float32x3: { number: 64, components: 3 },
  float32x4: { number: 0, components: 4 },
};
/** Bytes, as a buffer that isn't typed has them. */
const RAW = 511;
const R32_UINT = 215;

/** How a texture lies in memory. */
export type Lay = {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly samples: 1 | 4;
  readonly tiling: "LINEAR" | "TILE4" | "TILE64";
  /** Bytes from one row to the next (of tiles: of one of their rows). */
  readonly pitch: number;
  /** Rows from one sample's picture to the next, or from a layer's: SurfaceQPitch's, times 4. */
  readonly layer: number;
  /** All of it, in bytes. */
  readonly size: number;
};
const up = (n: number, to: number): number => Math.ceil(n / to) * to;

export function layOf(
  width: number,
  height: number,
  format: GPUTextureFormat,
  samples: 1 | 4,
): Lay {
  const { bytes } = FORMATS[format];
  const of = { width, height, format, samples };
  if (samples === 4) {
    const depth = format === "depth32float";
    // Each sample has a picture of its own, all four in the same tiles; of
    // depth, a pixel's samples are next to each other in one of twice the
    // size. A tile of 64 KiB is as near to a square as can be.
    const [w, h] = depth ? [width * 2, height * 2] : [width, height];
    const texels = (64 * 1024) / bytes / (depth ? 1 : 4);
    const across = 2 ** Math.ceil(Math.log2(texels) / 2);
    const down = texels / across;
    const tall = up(h, down);
    const pitch = up(w, across) * bytes;
    return {
      ...of,
      tiling: "TILE64",
      pitch,
      layer: tall,
      size: pitch * tall * (depth ? 1 : 4),
    };
  }
  if (format === "depth32float") {
    // Tiles of 128 bytes by 32 rows.
    const pitch = up(width * bytes, 128);
    const tall = up(height, 32);
    return {
      ...of,
      tiling: "TILE4",
      pitch,
      layer: up(height, 4),
      size: pitch * tall,
    };
  }
  // (Lines of the caches begin with rows.)
  const pitch = up(width * bytes, 64);
  return {
    ...of,
    tiling: "LINEAR",
    pitch,
    layer: up(height, 4),
    size: pitch * height,
  };
}

/** A texture as a shader reads it, or as a target it draws to. */
export function textureState(
  t: Lay,
  address: number,
  as: "texture" | "target",
): number[] {
  const f = FORMATS[t.format];
  const [red, green, blue, alpha] = as === "target" ? RGBA : f.channels;
  return pack(P.RENDER_SURFACE_STATE, {
    SurfaceType: "SURFTYPE_2D",
    SurfaceArray: true,
    SurfaceFormat: f.number,
    TileMode: t.tiling,
    SurfaceVerticalAlignment: "VALIGN_4",
    SurfaceHorizontalAlignment: "HALIGN_128",
    Width: t.width - 1,
    Height: t.height - 1,
    SurfacePitch: t.pitch - 1,
    SurfaceQPitch: t.layer / 4,
    MipTailStartLOD: 1,
    NumberofMultisamples:
      t.samples === 4 ? "MULTISAMPLECOUNT_4" : "MULTISAMPLECOUNT_1",
    MultisampledSurfaceStorageFormat: "MSFMT_MSS",
    L1CacheControl: "WB",
    ShaderChannelSelectRed: red,
    ShaderChannelSelectGreen: green,
    ShaderChannelSelectBlue: blue,
    ShaderChannelSelectAlpha: alpha,
    SurfaceBaseAddress: address,
    MOCS,
  });
}

/** Elements of a buffer: their number is spread over what a texture's size is. */
const elements = (
  n: number,
): Pick<
  Given<typeof P.RENDER_SURFACE_STATE>,
  "Width" | "Height" | "Depth"
> => ({
  Width: (n - 1) % 128,
  Height: Math.floor((n - 1) / 128) % 2 ** 14,
  Depth: Math.floor((n - 1) / 2 ** 21) % 2 ** 11,
});
/**
 * A buffer, or a part of one: bytes, and what's read beyond them is 0. `dummy`
 * is a page that's there and nobody's, which buffers have to name though they
 * have no use for it (Wa_14019708328).
 */
export const bufferState = (
  address: number,
  size: number,
  dummy: number,
): number[] =>
  pack(P.RENDER_SURFACE_STATE, {
    SurfaceType: "SURFTYPE_BUFFER",
    SurfaceFormat: RAW,
    SurfacePitch: 0,
    SurfaceVerticalAlignment: "VALIGN_4",
    SurfaceHorizontalAlignment: "HALIGN_128",
    // (Whole words: isl would add how many bytes of the last aren't its.)
    ...elements(up(size, 4)),
    L1CacheControl: "WB",
    SurfaceBaseAddress: address,
    AuxiliarySurfaceBaseAddress: dummy,
    MOCS,
  });
/** Threads' memory: `each` bytes (a multiple of 64) for each of `threads`. */
export const scratchState = (
  address: number,
  each: number,
  threads: number,
  dummy: number,
): number[] =>
  pack(P.RENDER_SURFACE_STATE, {
    SurfaceType: "SURFTYPE_SCRATCH",
    SurfaceFormat: RAW,
    SurfacePitch: each - 1,
    SurfaceVerticalAlignment: "VALIGN_4",
    SurfaceHorizontalAlignment: "HALIGN_128",
    ...elements(threads),
    L1CacheControl: "WB",
    SurfaceBaseAddress: address,
    AuxiliarySurfaceBaseAddress: dummy,
    MOCS,
  });
/** Where a target would be, but there's none. */
export const nullState = (width: number, height: number): number[] =>
  pack(P.RENDER_SURFACE_STATE, {
    SurfaceType: "SURFTYPE_NULL",
    SurfaceFormat: R32_UINT,
    TileMode: "TILE4",
    Width: width - 1,
    Height: height - 1,
    MOCS,
  });

/** What's between texels, and what's beyond the edges: the last ones go on. There's one level. */
export function samplerState(min: boolean, mag: boolean): number[] {
  const filter = (linear: boolean) => (linear ? "LINEAR" : "NEAREST");
  return pack(P.SAMPLER_STATE, {
    MinModeFilter: filter(min),
    MagModeFilter: filter(mag),
    MipModeFilter: "NONE",
    LODPreClampMode: "OGL",
    TCXAddressControlMode: "CLAMP",
    TCYAddressControlMode: "CLAMP",
    TCZAddressControlMode: "CLAMP",
    MaximumAnisotropy: "RATIO 2:1",
    UAddressMinFilterRoundingEnable: min,
    VAddressMinFilterRoundingEnable: min,
    RAddressMinFilterRoundingEnable: min,
    UAddressMagFilterRoundingEnable: mag,
    VAddressMagFilterRoundingEnable: mag,
    RAddressMagFilterRoundingEnable: mag,
  });
}

/** The three commands that say where depth goes; stencil and what would speed depth up aren't there. */
export function depthCommands(t: Lay | null, address: number): number[] {
  const none = { SurfaceType: "SURFTYPE_NULL", MOCS } as const;
  return [
    ...pack(
      P._3DSTATE_DEPTH_BUFFER,
      t === null
        ? { ...none, SurfaceFormat: "D32_FLOAT" }
        : {
            SurfaceType: "SURFTYPE_2D",
            SurfaceFormat: "D32_FLOAT",
            DepthWriteEnable: true,
            TiledMode: t.tiling === "TILE4" ? "TILE4" : "TILE64",
            MipTailStartLOD: 1,
            // (How it would be compressed.)
            RenderCompressionFormat: "CMF_R32",
            Width: t.width - 1,
            Height: t.height - 1,
            SurfacePitch: t.pitch - 1,
            SurfaceQPitch: t.layer / 4,
            SurfaceBaseAddress: address,
            MOCS,
          },
    ),
    ...pack(P._3DSTATE_STENCIL_BUFFER, none),
    ...pack(P._3DSTATE_HIER_DEPTH_BUFFER, { MOCS }),
  ];
}
