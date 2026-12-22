// virgl's formats (enum virgl_formats, which are numbers), and what WebGPU has
// for them: textures', and vertices'. One that's not here isn't offered, and
// Mesa takes another, or converts.
import type { AttributeKind } from "./tgsi";

export type Format = {
  /** WebGPU's. */
  texture: GPUTextureFormat;
  /** Bytes a pixel. */
  bytes: number;
  /** What each component is when it's sampled (tgsi.ts's TextureKind). */
  swizzle: readonly number[];
  /** Whether it can be drawn into. */
  render: boolean;
  /** It has no alpha, though WebGPU's has: that stays one. */
  opaque: boolean;
  sample: "f32" | "i32" | "u32" | "depth";
  /** Whether sampling can be smooth. */
  filters: boolean;
  blends: boolean;
  /** Its depth or stencil can't be copied as programs have it. */
  sealed: boolean;
};

const XYZW = [0, 1, 2, 3] as const;
const XYZ1 = [0, 1, 2, 5] as const;

const make = (
  texture: GPUTextureFormat,
  bytes: number,
  more: Partial<Format> = {},
): Format => ({
  texture,
  bytes,
  swizzle: XYZW,
  render: true,
  opaque: false,
  sample: /uint$/.test(texture) ? "u32" : /sint$/.test(texture) ? "i32" : "f32",
  filters: !/int$|32float$/.test(texture),
  blends: !/int$|32float$/.test(texture),
  sealed: false,
  ...more,
});
const opaque: Partial<Format> = { swizzle: XYZ1, opaque: true };
const depth = (
  texture: GPUTextureFormat,
  bytes: number,
  sealed: boolean,
): Format =>
  make(texture, bytes, {
    sample: "depth",
    filters: false,
    blends: false,
    // (Depth is given in x, y and z.)
    swizzle: XYZW,
    sealed,
  });

/** What there is, on a device with `features`. */
export function textureFormats(
  features: ReadonlySet<string>,
): Map<number, Format> {
  const smooth = features.has("float32-filterable");
  const blends = features.has("float32-blendable");
  const f32 = { filters: smooth, blends };
  const all: [number, Format][] = [
    [1, make("bgra8unorm", 4)],
    [2, make("bgra8unorm", 4, opaque)],
    [8, make("rgb10a2unorm", 4)],
    [9, make("r8unorm", 1, { swizzle: [0, 0, 0, 5], render: false })],
    [10, make("r8unorm", 1, { swizzle: [4, 4, 4, 0], render: false })],
    [12, make("rg8unorm", 2, { swizzle: [0, 0, 0, 1], render: false })],
    [16, depth("depth16unorm", 2, false)],
    [18, depth("depth32float", 4, false)],
    [19, depth("depth24plus-stencil8", 4, true)],
    [21, depth("depth24plus", 4, true)],
    [28, make("r32float", 4, f32)],
    [29, make("rg32float", 8, f32)],
    [31, make("rgba32float", 16, f32)],
    [64, make("r8unorm", 1)],
    [65, make("rg8unorm", 2)],
    [67, make("rgba8unorm", 4)],
    [74, make("r8snorm", 1, { render: false })],
    [75, make("rg8snorm", 2, { render: false })],
    [77, make("rgba8snorm", 4, { render: false })],
    [91, make("r16float", 2)],
    [92, make("rg16float", 4)],
    [94, make("rgba16float", 8)],
    [100, make("bgra8unorm-srgb", 4)],
    [101, make("bgra8unorm-srgb", 4, opaque)],
    [104, make("rgba8unorm-srgb", 4)],
    [
      124,
      make("rg11b10ufloat", 4, {
        render: features.has("rg11b10ufloat-renderable"),
      }),
    ],
    [125, make("rgb9e5ufloat", 4, { render: false })],
    [134, make("rgba8unorm", 4, opaque)],
    [177, make("r8uint", 1)],
    [178, make("rg8uint", 2)],
    [180, make("rgba8uint", 4)],
    [181, make("r8sint", 1)],
    [182, make("rg8sint", 2)],
    [184, make("rgba8sint", 4)],
    [185, make("r16uint", 2)],
    [186, make("rg16uint", 4)],
    [188, make("rgba16uint", 8)],
    [189, make("r16sint", 2)],
    [190, make("rg16sint", 4)],
    [192, make("rgba16sint", 8)],
    [193, make("r32uint", 4)],
    [194, make("rg32uint", 8)],
    [196, make("rgba32uint", 16)],
    [197, make("r32sint", 4)],
    [198, make("rg32sint", 8)],
    [200, make("rgba32sint", 16)],
    [230, make("rgba8unorm-srgb", 4, opaque)],
  ];
  if (features.has("depth32float-stencil8"))
    all.push([126, depth("depth32float-stencil8", 8, true)]);
  return new Map(all);
}

/** The other of a format and its sRGB one, as which it may be looked at. */
export function sibling(f: GPUTextureFormat): GPUTextureFormat | null {
  if (f === "bgra8unorm" || f === "rgba8unorm") return `${f}-srgb`;
  if (f === "bgra8unorm-srgb") return "bgra8unorm";
  if (f === "rgba8unorm-srgb") return "rgba8unorm";
  return null;
}

// ---------------------------------------------------------------- vertices

export type VertexFormat = {
  components: number;
  /** Bits of one of them. */
  bits: 8 | 16 | 32;
  type: "UNORM" | "SNORM" | "UINT" | "SINT" | "USCALED" | "SSCALED" | "FLOAT";
  /** WebGPU's, if it has it; else it's made into four floats (or integers) first. */
  direct: GPUVertexFormat | null;
  kind: AttributeKind;
  bytes: number;
};

const vertices = new Map<number, VertexFormat>();
function family(
  first: number,
  bits: 8 | 16 | 32,
  type: VertexFormat["type"],
): void {
  const word = {
    UNORM: "unorm",
    SNORM: "snorm",
    UINT: "uint",
    SINT: "sint",
    USCALED: "uint",
    SSCALED: "sint",
    FLOAT: "float",
  }[type];
  for (let n = 1; n <= 4; n++) {
    // (WebGPU has numbers of 32 bits only as they are, and smaller ones in twos and fours.)
    const there = bits === 32 ? !/NORM/.test(type) : n === 2 || n === 4;
    vertices.set(first + n - 1, {
      components: n,
      bits,
      type,
      direct: there
        ? (`${word}${bits}${n === 1 ? "" : `x${n}`}` as GPUVertexFormat)
        : null,
      kind: ({ UINT: "u", SINT: "i", USCALED: "n", SSCALED: "s" }[
        type as string
      ] ?? "f") as AttributeKind,
      bytes: (n * bits) / 8,
    });
  }
}
family(28, 32, "FLOAT");
family(32, 32, "UNORM");
family(36, 32, "USCALED");
family(40, 32, "SNORM");
family(44, 32, "SSCALED");
family(48, 16, "UNORM");
family(52, 16, "USCALED");
family(56, 16, "SNORM");
family(60, 16, "SSCALED");
family(64, 8, "UNORM");
family(69, 8, "USCALED");
family(74, 8, "SNORM");
family(82, 8, "SSCALED");
family(91, 16, "FLOAT");
family(177, 8, "UINT");
family(181, 8, "SINT");
family(185, 16, "UINT");
family(189, 16, "SINT");
family(193, 32, "UINT");
family(197, 32, "SINT");
vertices.set(1, {
  components: 4,
  bits: 8,
  type: "UNORM",
  direct: "unorm8x4-bgra",
  kind: "f",
  bytes: 4,
});
vertices.set(8, {
  components: 4,
  bits: 32,
  type: "UNORM",
  direct: "unorm10-10-10-2",
  kind: "f",
  bytes: 4,
});

export const vertexFormat = (n: number): VertexFormat | null =>
  vertices.get(n) ?? null;
export const vertexFormats = (): Iterable<number> => vertices.keys();

function half(h: number): number {
  const e = (h >> 10) & 31;
  const m = h & 1023;
  const v =
    e === 0
      ? m * 2 ** -24
      : e === 31
        ? m === 0
          ? Infinity
          : NaN
        : (1 + m / 1024) * 2 ** (e - 15);
  return h & 0x8000 ? -v : v;
}

/** `count` vertices' of a buffer as four numbers of 32 bits each, which is how WebGPU's told of what it doesn't have. What's past the buffer's end is zero. */
export function convertVertices(
  from: Uint8Array,
  offset: number,
  stride: number,
  count: number,
  divisor: number,
  f: VertexFormat,
): Uint8Array {
  const d = new DataView(from.buffer, from.byteOffset, from.length);
  const out = new ArrayBuffer(count * 16);
  const floats = new Float32Array(out);
  const integers = new Int32Array(out);
  const size = f.bits / 8;
  const signed = /^S/.test(f.type);
  const most = signed ? 2 ** (f.bits - 1) - 1 : 2 ** f.bits - 1;
  const packed = f.direct === "unorm10-10-10-2";
  for (let i = 0; i < count; i++) {
    const at = offset + stride * Math.floor(i / divisor);
    if (at + f.bytes > from.length) continue;
    for (let k = 0; k < 4; k++) {
      let v = k === 3 ? 1 : 0;
      if (packed) {
        const word = d.getUint32(at, true);
        v = k < 3 ? ((word >>> (10 * k)) & 1023) / 1023 : (word >>> 30) / 3;
      } else if (k < f.components) {
        const p =
          at + (f.direct === "unorm8x4-bgra" && k < 3 ? 2 - k : k) * size;
        if (f.type === "FLOAT")
          v =
            f.bits === 32 ? d.getFloat32(p, true) : half(d.getUint16(p, true));
        else {
          v =
            f.bits === 8
              ? signed
                ? d.getInt8(p)
                : d.getUint8(p)
              : f.bits === 16
                ? signed
                  ? d.getInt16(p, true)
                  : d.getUint16(p, true)
                : signed
                  ? d.getInt32(p, true)
                  : d.getUint32(p, true);
          if (/NORM/.test(f.type)) v = Math.max(-1, v / most);
        }
      }
      if (f.kind === "f") floats[i * 4 + k] = v;
      else integers[i * 4 + k] = v;
    }
  }
  return new Uint8Array(out);
}
