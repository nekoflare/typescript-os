// What a virgl GPU says it can (union virgl_caps, of virgl_hw.h): what of it
// matters for drawing with it, and what of what the HAL needs isn't there.
import type { GPUTextureFormat } from "../gpu";

/** virgl's number of a format, its bytes a pixel, and whether its numbers are integers. */
export type Format = {
  number: number;
  bytes: number;
  integers: boolean;
};
export const FORMATS: Record<GPUTextureFormat, Format> = {
  bgra8unorm: { number: 1, bytes: 4, integers: false },
  depth32float: { number: 18, bytes: 4, integers: false },
  rgba32float: { number: 31, bytes: 16, integers: false },
  r8unorm: { number: 64, bytes: 1, integers: false },
  rgba16float: { number: 94, bytes: 8, integers: false },
  rg16uint: { number: 186, bytes: 4, integers: true },
  rgba32uint: { number: 196, bytes: 16, integers: true },
};

/** What a screen's pixels are: bgra8unorm, whose alpha is nothing (B8G8R8X8). */
export const SCREEN_FORMAT = 2;

// Where things are in it, in bytes; and bits' numbers.
const SAMPLED = 4;
const RENDERED = 68;
const BITS1 = 260;
const INSTANCE_ID = 8;
const START_INSTANCE = 5;
const TIMER_QUERY = 12;
const TEXTURE_MULTISAMPLE = 14;
const TARGETS = 280;
const SAMPLES = 284;
const UNIFORM_BUFFERS = 296;
const VERTEX_ATTRIBUTES = 356;
const UNIFORM_ALIGNMENT = 384;
const STORAGE_ALIGNMENT = 388;
const BITS2 = 392;
const COPY_TRANSFER = 26;
const CLIP_HALFZ = 27;
const STORAGE_FRAGMENT = 432;
const STORAGE_VERTEX = 436;
const TEXTURE_SIZE = 484;
const RENDERER = 696;
const RENDERER_BYTES = 64;
const MULTISAMPLED = 768;
const UNIFORM_SIZE = 1372;

export class Capabilities {
  constructor(private readonly bytes: Uint8Array) {}

  /** (An older host's are shorter: what isn't there is 0.) */
  private number(at: number): number {
    const b = this.bytes;
    if (at + 4 > b.length) return 0;
    const high = b[at + 3] * 2 ** 24;
    return high + ((b[at + 2] << 16) | (b[at + 1] << 8) | b[at]);
  }
  private bit(at: number, n: number): boolean {
    return ((this.number(at + (n >>> 5) * 4) >>> (n & 31)) & 1) !== 0;
  }

  /** What the host's OpenGL calls the GPU; "" if it doesn't say. */
  get renderer(): string {
    let s = "";
    for (let i = RENDERER; i < RENDERER + RENDERER_BYTES; i++) {
      const c = this.bytes[i] ?? 0;
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s.trim();
  }
  /** Whether it says how long it takes. */
  get times(): boolean {
    return this.bit(BITS1, TIMER_QUERY);
  }
  /** Whether commands copy from resources' memory. */
  get copies(): boolean {
    return this.bit(BITS2, COPY_TRANSFER);
  }
  /** Whether what's drawn can be on a screen. */
  get screens(): boolean {
    return this.bit(RENDERED, SCREEN_FORMAT);
  }
  /** By WebGPU's names. */
  get limits(): [string, number][] {
    const all: [string, number][] = [
      ["maxColorAttachments", this.number(TARGETS)],
      [
        "maxStorageBuffersPerShaderStage",
        Math.min(this.number(STORAGE_FRAGMENT), this.number(STORAGE_VERTEX)),
      ],
      ["maxTextureDimension2D", this.number(TEXTURE_SIZE)],
      ["maxUniformBufferBindingSize", this.number(UNIFORM_SIZE)],
      ["maxVertexAttributes", this.number(VERTEX_ATTRIBUTES)],
      ["minStorageBufferOffsetAlignment", this.number(STORAGE_ALIGNMENT)],
      ["minUniformBufferOffsetAlignment", this.number(UNIFORM_ALIGNMENT)],
    ];
    return all.filter(([, n]) => n > 0);
  }

  /** The first thing the HAL's shaders and passes need that it hasn't; null if it has all. */
  get missing(): string | null {
    const formats = (at: number, ...names: GPUTextureFormat[]) =>
      names.find((n) => !this.bit(at, FORMATS[n].number));
    const colors: GPUTextureFormat[] = [
      "bgra8unorm",
      "rg16uint",
      "rgba16float",
      "rgba32float",
      "rgba32uint",
    ];
    const depth: GPUTextureFormat = "depth32float";
    if (this.number(0) < 2) return "virgl's second set of capabilities";
    if (this.number(STORAGE_FRAGMENT) < 5 || this.number(STORAGE_VERTEX) < 1)
      return "shader buffers";
    if (!this.bit(BITS2, CLIP_HALFZ)) return "depth from 0 to 1";
    if (this.number(UNIFORM_BUFFERS) < 2) return "uniform buffers";
    // (What a command's constants begin at, in the HAL: a multiple of 256.)
    if (this.number(UNIFORM_ALIGNMENT) > 256)
      return "uniform buffers' offsets of 256 bytes";
    if (!this.bit(BITS1, INSTANCE_ID) || !this.bit(BITS1, START_INSTANCE))
      return "instances";
    if (this.number(TARGETS) < 2) return "several render targets";
    if (this.number(SAMPLES) < 4 || !this.bit(BITS1, TEXTURE_MULTISAMPLE))
      return "textures with 4 samples a pixel";
    const drawn =
      formats(RENDERED, ...colors) ??
      // (Which there are for depth it doesn't say apart.)
      formats(SAMPLED, "r8unorm", ...colors, depth) ??
      formats(MULTISAMPLED, "bgra8unorm", "rg16uint", depth);
    return drawn === undefined ? null : `textures of ${drawn}`;
  }
}
