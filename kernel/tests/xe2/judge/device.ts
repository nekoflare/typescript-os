// A GPU that draws by the judge: a GPUDevice (src/gfx/gpu.ts) whose shaders
// are worked out from their text, whose rasterizer is a page of arithmetic,
// and whose textures are lists of numbers. It's slow (some thousand pixels a
// second), and there to be right: what the compositor and the HAL draw with
// it is what a picture should look like, and what each of their draws gave
// its shaders is noted, so that others can be given the same (../scenes.ts).
import { check } from "../../../src/gfx/virgl/wgsl-check";
import type { Checked } from "../../../src/gfx/virgl/wgsl-check";
import type {
  GPUBindGroup,
  GPUBindGroupEntry,
  GPUBindGroupLayoutEntry,
  GPUBlendComponent,
  GPUBlendFactor,
  GPUBuffer,
  GPUCommandEncoder,
  GPUDevice,
  GPURenderPassDescriptor,
  GPURenderPassEncoder,
  GPURenderPipeline,
  GPURenderPipelineDescriptor,
  GPUTexture,
  GPUTextureFormat,
  GPUTextureView,
} from "../../../src/gfx/gpu";
import type { Input, Output } from "../../../src/gfx/xe2/ir";
import { key } from "../world";
import type { Given, Picture, Result, World } from "../world";
import { interfaceOf, judge } from "./index";

const floats = new Float32Array(1);
const words = new Uint32Array(floats.buffer);
const toBits = (x: number): number => ((floats[0] = x), words[0]);
const toFloat = (b: number): number => ((words[0] = b), floats[0]);
const ONE = toBits(1);

// ---------------------------------------------------------------- formats

/** To 16 bits and back: the nearest half there is, an even one of two. */
function half(x: number): number {
  if (!Number.isFinite(x) || x === 0) return x;
  const size = Math.abs(x);
  if (size >= 65520) return x < 0 ? -Infinity : Infinity;
  const exponent = Math.max(-14, Math.floor(Math.log2(size)));
  const step = 2 ** (exponent - 10);
  const n = size / step;
  const down = Math.floor(n);
  const up = n - down > 0.5 || (n - down === 0.5 && down % 2 === 1);
  return Math.sign(x) * (down + (up ? 1 : 0)) * step;
}
const unorm = (x: number): number =>
  Math.round(Math.min(Math.max(Number.isNaN(x) ? 0 : x, 0), 1) * 255) / 255;

type Format = {
  scalar: "f32" | "u32";
  /** What of the four it has; the others are 0, and 1 for the last. */
  has: number;
  /** What's kept of a value, as a register has it. */
  keep(bits: number): number;
  /** A texel in memory. */
  bytes: number;
  read(v: DataView, at: number): number[];
};
const f32 = (keep: (x: number) => number) => (bits: number) =>
  toBits(keep(toFloat(bits)));
const none = (): never => {
  throw new Error("that isn't written by anybody");
};
const FORMATS: Record<GPUTextureFormat, Format> = {
  r8unorm: {
    scalar: "f32",
    has: 1,
    keep: f32(unorm),
    bytes: 1,
    read: (v, at) => [toBits(v.getUint8(at) / 255), 0, 0, ONE],
  },
  bgra8unorm: {
    scalar: "f32",
    has: 4,
    keep: f32(unorm),
    bytes: 4,
    read: (v, at) => [2, 1, 0, 3].map((i) => toBits(v.getUint8(at + i) / 255)),
  },
  rg16uint: {
    scalar: "u32",
    has: 2,
    // (Integers that are too much are clamped.)
    keep: (b) => Math.min(b, 0xffff),
    bytes: 4,
    read: none,
  },
  rgba16float: { scalar: "f32", has: 4, keep: f32(half), bytes: 8, read: none },
  rgba32uint: { scalar: "u32", has: 4, keep: (b) => b, bytes: 16, read: none },
  rgba32float: { scalar: "f32", has: 4, keep: (b) => b, bytes: 16, read: none },
  depth32float: { scalar: "f32", has: 1, keep: (b) => b, bytes: 4, read: none },
};

// ---------------------------------------------------------------- what there is

class Buffer implements GPUBuffer {
  readonly words: Uint32Array;
  private copy: Uint32Array | null = null;
  constructor(readonly size: number) {
    this.words = new Uint32Array(Math.ceil(size / 4));
  }
  write(offset: number, data: ArrayBufferView): void {
    new Uint8Array(this.words.buffer).set(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      offset,
    );
    this.copy = null;
  }
  /** What's in it now, for good. */
  now(): Uint32Array {
    return (this.copy ??= this.words.slice());
  }
  destroy(): void {}
}
class Image implements GPUTexture {
  readonly width: number;
  readonly height: number;
  readonly how: Format;
  readonly picture: Picture;
  private copy: Picture | null = null;
  constructor(
    [width, height]: number[],
    readonly format: GPUTextureFormat,
    samples: number,
  ) {
    this.width = width;
    this.height = height;
    this.how = FORMATS[format];
    const texels = new Uint32Array(width * height * samples * 4);
    const { scalar } = this.how;
    this.picture = { width, height, samples, scalar, texels };
  }
  /** It's about to be another. */
  changes(): Uint32Array {
    this.copy = null;
    return this.picture.texels;
  }
  now(): Picture {
    return (this.copy ??= {
      ...this.picture,
      texels: this.picture.texels.slice(),
    });
  }
  /** A texel becomes what there is of four values. */
  set(at: number, four: number[]): void {
    const { texels } = this.picture;
    for (let i = 0; i < 4; i++)
      texels[at + i] =
        i < this.how.has
          ? this.how.keep(four[i])
          : i < 3
            ? 0
            : this.how.scalar === "f32"
              ? ONE
              : 1;
  }
  createView(): GPUTextureView {
    return new View(this);
  }
  destroy(): void {}
}
class View implements GPUTextureView {
  readonly label = "";
  constructor(readonly of: Image) {}
}
export type Module = { code: string; checked: Checked; label: string };
type Pipeline = GPURenderPipeline & {
  of: GPURenderPipelineDescriptor;
  vertex: Module;
  fragment: Module;
};
type Group = { entries: GPUBindGroupEntry[]; label: string };
type Sampler = { linear: boolean; label: string };

// ---------------------------------------------------------------- what's noted

/** A pixel that a triangle covers, and what its shader was given. */
export type Fragment = {
  x: number;
  y: number;
  given: Given;
  /** Whether anything came of it: it wasn't hidden, clipped or discarded. */
  alive: boolean;
};
/** One draw: what its shaders saw. */
export type Drawn = {
  source: string;
  vertex: string;
  fragment: string;
  samples: 1 | 4;
  world: World;
  /** Every invocation of the vertex shader, once for each vertex and instance. */
  vertices: Given[];
  /** Triangles that cover something. */
  triangles: Fragment[][];
};

/** By what a shader asks for: a value that nobody has is 0, and a fourth one 1. */
function answers(by: Map<string, number>): Given {
  const name = (x: Input): string =>
    `${x.kind} ${"location" in x ? x.location : ""} ${"comp" in x ? x.comp : ""}`;
  return (x) => {
    const bits = by.get(name(x));
    if (bits !== undefined) return bits;
    return x.kind === "attribute" && x.comp === 3 ? ONE : 0;
  };
}
const named = (
  kind: string,
  comp: number | "" = "",
  location: number | "" = "",
) => `${kind} ${location} ${comp}`;

type Corner = { at: number[]; outputs: Output[]; values: number[] };

/** Where in a pixel the samples of four are, from its middle. */
export const SPOTS = [
  [-0.125, -0.375],
  [0.375, -0.125],
  [-0.375, 0.125],
  [0.125, 0.375],
];

const factor = (f: GPUBlendFactor, alpha: number): number =>
  f === "one" ? 1 : f === "src-alpha" ? alpha : 1 - alpha;

type State = {
  pipeline: Pipeline | null;
  groups: { group: Group; offsets: number[] }[];
  vertices: Buffer | null;
  indices: Buffer | null;
  scissor: number[] | null;
};

export class JudgeDevice implements GPUDevice {
  readonly features = { has: () => false };
  readonly lost = new Promise<never>(() => {});
  onuncapturederror = null;
  /** All draws so far. */
  readonly drawn: Drawn[] = [];
  private waiting: (() => void)[] = [];

  readonly queue = {
    writeBuffer: (b: GPUBuffer, offset: number, data: ArrayBufferView) =>
      (b as Buffer).write(offset, data),
    writeTexture: (
      {
        texture,
        origin = [0, 0],
      }: { texture: GPUTexture; origin?: [number, number] },
      data: ArrayBufferView,
      { offset = 0, bytesPerRow }: { offset?: number; bytesPerRow: number },
      [width, height]: number[],
    ) => {
      const t = texture as Image;
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const texels = t.changes();
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++)
          texels.set(
            t.how.read(view, offset + y * bytesPerRow + x * t.how.bytes),
            ((origin[1] + y) * t.width + origin[0] + x) * 4,
          );
    },
  };

  createBuffer({ size }: { size: number }): GPUBuffer {
    return new Buffer(size);
  }
  createTexture(d: {
    size: number[];
    format: GPUTextureFormat;
    sampleCount?: number;
  }): GPUTexture {
    return new Image(d.size, d.format, d.sampleCount ?? 1);
  }
  createSampler({ magFilter }: { magFilter?: string }): Sampler {
    return { linear: magFilter === "linear", label: "" };
  }
  createShaderModule({ code }: { code: string }): Module {
    return { code, checked: check(code), label: "" };
  }
  createBindGroupLayout(d: { entries: GPUBindGroupLayoutEntry[] }) {
    return { label: "", ...d };
  }
  createPipelineLayout() {
    return { label: "" };
  }
  createBindGroup({ entries }: { entries: GPUBindGroupEntry[] }): GPUBindGroup {
    return { entries, label: "" } as Group;
  }
  createRenderPipeline(of: GPURenderPipelineDescriptor): GPURenderPipeline {
    return {
      of,
      vertex: of.vertex.module as unknown as Module,
      fragment: of.fragment.module as unknown as Module,
      getBindGroupLayout: () => ({ label: "" }),
    } as Pipeline;
  }
  createQuerySet(): never {
    throw new Error("the judge's GPU has no clock");
  }
  destroy(): void {}

  createCommandEncoder(): GPUCommandEncoder {
    return { beginRenderPass: (d) => this.pass(d) };
  }
  /** Does all that was encoded: now, as what's written to buffers before a submission is there for all of it. */
  submit(): void {
    const all = this.waiting;
    this.waiting = [];
    for (const f of all) f();
  }

  /** A picture's pixels, 0xAARRGGBB. */
  pixels(t: GPUTexture): Uint32Array {
    const { texels, width, height } = (t as Image).picture;
    return Uint32Array.from({ length: width * height }, (_, i) => {
      const [r, g, b, a] = [0, 1, 2, 3].map((c) =>
        Math.round(toFloat(texels[i * 4 + c]) * 255),
      );
      return ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;
    });
  }

  private pass(d: GPURenderPassDescriptor): GPURenderPassEncoder {
    const state: State = {
      pipeline: null,
      groups: [],
      vertices: null,
      indices: null,
      scissor: null,
    };
    const image = (v: GPUTextureView): Image => (v as View).of;
    this.waiting.push(() => {
      for (const a of d.colorAttachments) {
        if (a.loadOp !== "clear") continue;
        const t = image(a.view);
        const four = (a.clearValue ?? [0, 0, 0, 0]).map((x) =>
          t.how.scalar === "f32" ? toBits(x) : x,
        );
        for (let at = 0; at < t.changes().length; at += 4) t.set(at, four);
      }
      const z = d.depthStencilAttachment;
      if (z?.depthLoadOp === "clear")
        image(z.view)
          .changes()
          .fill(toBits(z.depthClearValue ?? 0));
    });
    const draw = (
      count: number,
      instances: number,
      first: number,
      base: number,
      indexed: boolean,
    ): void => {
      const now = { ...state, groups: state.groups.slice() };
      this.waiting.push(() => {
        const targets = d.colorAttachments.map((a) => image(a.view));
        const z = d.depthStencilAttachment;
        this.draw(
          now,
          targets,
          z === undefined ? null : image(z.view),
          count,
          instances,
          first,
          base,
          indexed,
        );
      });
    };
    return {
      setPipeline: (p) => (state.pipeline = p as Pipeline),
      setBindGroup: (i, g, offsets = []) =>
        (state.groups[i] = { group: g as unknown as Group, offsets }),
      setVertexBuffer: (_, b) => (state.vertices = b as Buffer),
      setIndexBuffer: (b) => (state.indices = b as Buffer),
      setScissorRect: (...r) => (state.scissor = r),
      draw: (n, instances = 1, first = 0, base = 0) =>
        draw(n, instances, first, base, false),
      drawIndexed: (n) => draw(n, 1, 0, 0, true),
      end: () =>
        this.waiting.push(() => {
          for (const a of d.colorAttachments)
            if (a.resolveTarget !== undefined)
              resolve(image(a.view), image(a.resolveTarget));
        }),
    };
  }

  /** What a shader comes to for each of these: vertices, or a triangle's pixels. By its text, here; who does it another way draws all of it that way. */
  protected shade(
    { checked }: Module,
    entryPoint: string,
    world: World,
    given: readonly Given[],
    samples: 1 | 4,
  ): Result[] {
    return given.map(
      (g) => judge(checked, entryPoint, world, g, { samples }).result,
    );
  }

  /** What's bound, as shaders see it: as it is now, whatever's drawn or written later. */
  private world({ groups }: State): World {
    const w: World = {
      buffers: new Map(),
      textures: new Map(),
      samplers: new Map(),
    };
    groups.forEach((g, group) => {
      const offsets = g.offsets.slice();
      for (const { binding, resource } of g.group.entries) {
        const at = key({ group, binding });
        if (resource instanceof View) w.textures.set(at, resource.of.now());
        else if ("linear" in resource) w.samplers.set(at, resource as Sampler);
        else if ("buffer" in resource) {
          const all = (resource.buffer as Buffer).now();
          // (The only buffers with dynamic offsets are groups' first.)
          const from = ((resource.offset ?? 0) + (offsets.shift() ?? 0)) / 4;
          const size = resource.size ?? all.length * 4 - from * 4;
          w.buffers.set(at, all.subarray(from, from + size / 4));
        }
      }
    });
    return w;
  }

  private draw(
    s: State,
    targets: Image[],
    depth: Image | null,
    count: number,
    instances: number,
    first: number,
    base: number,
    indexed: boolean,
  ): void {
    const { of, vertex, fragment } = s.pipeline!;
    const world = this.world(s);
    const samples = (of.multisample?.count ?? 1) > 1 ? 4 : 1;
    const note: Drawn = {
      source: vertex.code,
      vertex: of.vertex.entryPoint,
      fragment: of.fragment.entryPoint,
      samples,
      world,
      vertices: [],
      triangles: [],
    };
    this.drawn.push(note);
    const strip = of.primitive?.topology === "triangle-strip";
    for (let instance = 0; instance < instances; instance++) {
      const indices = Array.from({ length: count }, (_, n) =>
        indexed ? s.indices!.words[n] : n + first,
      );
      const once = [...new Set(indices)];
      const given = once.map((i) => this.attributes(s, i, instance + base));
      note.vertices.push(...given);
      const { outputs } = interfaceOf(vertex.checked, note.vertex);
      const done = new Map<number, Corner>();
      this.shade(vertex, note.vertex, world, given, 1).forEach((r, i) => {
        const { outputs: values } = r;
        const at = values.slice(0, 4).map(toFloat);
        done.set(once[i], { at, outputs, values });
      });
      const corner = (n: number): Corner => done.get(indices[n])!;
      for (let i = 0; i + 2 < count; i += strip ? 1 : 3) {
        // (Every other one of a strip goes the other way round.)
        const [a, b, c] =
          strip && i % 2 === 1 ? [i, i + 2, i + 1] : [i, i + 1, i + 2];
        this.triangle(
          note,
          s,
          fragment,
          [corner(a), corner(b), corner(c)],
          targets,
          depth,
        );
      }
    }
  }

  private attributes(s: State, index: number, instance: number): Given {
    const by = new Map<string, number>();
    by.set(named("vertex_index"), index);
    by.set(named("instance_index"), instance);
    for (const b of s.pipeline!.of.vertex.buffers ?? [])
      for (const { shaderLocation, offset, format } of b.attributes) {
        const n = Number(format.slice(-1));
        for (let comp = 0; comp < n; comp++)
          by.set(
            named("attribute", comp, shaderLocation),
            s.vertices!.words[(index * b.arrayStride + offset) / 4 + comp],
          );
      }
    return answers(by);
  }

  /**
   * A triangle, by its corners' x, y and w (Olano and Greer's way), so that
   * none has to be cut where it goes behind the eye: what's there of it is
   * where 1 / w is more than 0.
   */
  private triangle(
    note: Drawn,
    s: State,
    module: Module,
    corners: Corner[],
    targets: Image[],
    depth: Image | null,
  ): void {
    const { of } = s.pipeline!;
    const { width, height } = targets[0];
    const [x0, y0, w, h] = s.scissor ?? [0, 0, width, height];
    // From the top left, in pixels.
    const [a, b, c] = corners.map(({ at: [x, y, , w] }) => [
      ((x + w) / 2) * width,
      ((w - y) / 2) * height,
      w,
    ]);
    const cross = (p: number[], q: number[]): number[] => [
      p[1] * q[2] - p[2] * q[1],
      p[2] * q[0] - p[0] * q[2],
      p[0] * q[1] - p[1] * q[0],
    ];
    const edges = [cross(b, c), cross(c, a), cross(a, b)];
    const det = a[0] * edges[0][0] + a[1] * edges[0][1] + a[2] * edges[0][2];
    if (!(Math.abs(det) > 0)) return;
    // (Down is up here: what goes counterclockwise is below 0.)
    if (of.primitive?.cullMode === "back" && det > 0) return;
    for (const e of edges) for (let i = 0; i < 3; i++) e[i] /= det;
    /** Each corner's part, over w; null if it's outside. */
    const parts = (px: number, py: number): number[] | null => {
      const out = [0, 0, 0];
      for (let i = 0; i < 3; i++) {
        const [p, q, r] = edges[i];
        out[i] = p * px + q * py + r;
        // (What two have in common is one's alone.)
        if (out[i] < 0 || (out[i] === 0 && !(p > 0 || (p === 0 && q > 0))))
          return null;
      }
      return out;
    };
    const mixed = (k: number[], of: (c: Corner) => number): number =>
      k[0] * of(corners[0]) + k[1] * of(corners[1]) + k[2] * of(corners[2]);
    const spots = note.samples === 1 ? [[0, 0]] : SPOTS;
    const { inputs, outputs } = interfaceOf(module.checked, note.fragment);
    // (With one sample it's no output, but says whether it's alive.)
    const mask =
      note.samples === 1
        ? -1
        : outputs.findIndex((o) => o.kind === "sample_mask");
    const list: Fragment[] = [];
    /** Those that aren't hidden: which samples, and how deep they are. */
    const seen: { f: Fragment; there: number; deep: number[] }[] = [];
    // Only where it can be.
    let [left, top, right, bottom] = [x0, y0, x0 + w, y0 + h];
    if (a[2] > 0 && b[2] > 0 && c[2] > 0) {
      const xs = [a, b, c].map((p) => p[0] / p[2]);
      const ys = [a, b, c].map((p) => p[1] / p[2]);
      left = Math.max(left, Math.floor(Math.min(...xs)));
      right = Math.min(right, Math.ceil(Math.max(...xs)));
      top = Math.max(top, Math.floor(Math.min(...ys)));
      bottom = Math.min(bottom, Math.ceil(Math.max(...ys)));
    }
    for (let y = top; y < bottom; y++)
      for (let x = left; x < right; x++) {
        let there = 0;
        const deep: number[] = [];
        spots.forEach(([dx, dy], i) => {
          const k = parts(x + 0.5 + dx, y + 0.5 + dy);
          if (k === null) return;
          const total = k[0] + k[1] + k[2];
          if (!(total > 0)) return;
          const z = mixed(k, (c) => c.at[2]);
          if (z < 0 || z > 1) return;
          deep[i] = Math.fround(z);
          there |= 1 << i;
        });
        if (there === 0) continue;
        // (With several samples the middle may be outside: it's drawn on past the edge.)
        const k = edges.map(([p, q, r]) => p * (x + 0.5) + q * (y + 0.5) + r);
        const total = k[0] + k[1] + k[2];
        const by = new Map<string, number>([
          [named("position", 0), toBits(x + 0.5)],
          [named("position", 1), toBits(y + 0.5)],
          [named("position", 2), toBits(mixed(k, (c) => c.at[2]))],
          [named("position", 3), toBits(total)],
        ]);
        for (const i of inputs) {
          if (i.kind !== "varying") continue;
          const { how, location, comp } = i;
          const n = corners[0].outputs.findIndex(
            (o) =>
              o.kind === "varying" &&
              o.location === location &&
              o.comp === comp,
          );
          const of = (c: Corner): number => toFloat(c.values[n]);
          let bits = corners[0].values[n];
          if (how === "perspective") bits = toBits(mixed(k, of) / total);
          else if (how === "linear")
            bits = toBits(mixed(k, (c) => of(c) * c.at[3]));
          by.set(named("varying", comp, location), bits);
        }
        const f: Fragment = { x, y, given: answers(by), alive: false };
        list.push(f);
        const z = of.depthStencil;
        const at = (y * width + x) * spots.length * 4;
        if (z?.depthCompare === "greater")
          for (let i = 0; i < spots.length; i++)
            if (!(deep[i] > toFloat(depth!.picture.texels[at + i * 4])))
              there &= ~(1 << i);
        if (there !== 0) seen.push({ f, there, deep });
      }
    this.shade(
      module,
      note.fragment,
      note.world,
      seen.map(({ f }) => f.given),
      note.samples,
    ).forEach((result, n) => {
      const { f, deep } = seen[n];
      if (!result.alive) return;
      const there = seen[n].there & (mask < 0 ? 15 : result.outputs[mask]);
      if (there === 0) return;
      f.alive = true;
      const at = (f.y * width + f.x) * spots.length * 4;
      for (let i = 0; i < spots.length; i++) {
        if ((there & (1 << i)) === 0) continue;
        if (of.depthStencil?.depthWriteEnabled)
          depth!.changes()[at + i * 4] = toBits(deep[i]);
        targets.forEach((t, location) => {
          const four = [0, 0, 0, ONE];
          outputs.forEach((o, j) => {
            if (o.kind === "color" && o.location === location)
              four[o.comp] = result.outputs[j];
          });
          t.changes();
          const { blend } = of.fragment.targets[location];
          t.set(
            at + i * 4,
            blend === undefined
              ? four
              : blended(four, t.picture.texels, at + i * 4, blend),
          );
        });
      }
    });
    if (list.length > 0) note.triangles.push(list);
  }
}

function blended(
  from: number[],
  texels: Uint32Array,
  at: number,
  { color, alpha }: { color: GPUBlendComponent; alpha: GPUBlendComponent },
): number[] {
  const a = toFloat(from[3]);
  return from.map((x, i) => {
    const { srcFactor, dstFactor } = i < 3 ? color : alpha;
    return toBits(
      toFloat(x) * factor(srcFactor, a) +
        toFloat(texels[at + i]) * factor(dstFactor, a),
    );
  });
}

/** Four samples become their mean. */
function resolve(from: Image, to: Image): void {
  const { texels, samples } = from.picture;
  const out = to.changes();
  for (let at = 0; at < out.length; at += 4) {
    const four = [0, 1, 2, 3].map((i) => {
      let sum = 0;
      for (let s = 0; s < samples; s++)
        sum += toFloat(texels[at * samples + s * 4 + i]);
      return toBits(sum / samples);
    });
    to.set(at, four);
  }
}
