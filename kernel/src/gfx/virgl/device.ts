// What the HAL draws with (../gpu.ts) on a GPU that's told by virgl's
// commands: natively virtio's, which the host's virglrenderer draws for
// (@/gpu/virgl). Shaders are compiled from WGSL to TGSI (wgsl.ts).
//
// It keeps what's set on the GPU's side, from frame to frame, and says only
// what's another. What makes things and writes to them goes into a stream of
// its own, which is done before what's been encoded, as with WebGPU's queue.
// Pipelines are made when they're first drawn with, as compiling a shader
// takes its time.
//
// The host writes to buffers without waiting for what's drawn from them. So
// nothing is written to that a frame still uses: a frame has been read back
// (or shown) before the next, and by that all that came before is known to
// be done.
//
// The compositor's (`staged`) writes to parts of many textures while a frame
// is drawn: what's written to them goes through memory that's all of theirs,
// used again once a frame that came after is done (Staging).
import type { GpuMemory, Virgl } from "@/gpu/virgl";
import type { Rect } from "../context";
import { GPUBufferUsage, GPUTextureUsage } from "../gpu";
import type * as gpu from "../gpu";
import { Capabilities, FORMATS, SCREEN_FORMAT } from "./capabilities";
import type { Format } from "./capabilities";
import {
  BIND,
  BUFFER,
  CLEAR_COLOR0,
  CLEAR_DEPTH,
  Commands,
  OBJECT,
  STAGES,
  TEXTURE_2D,
} from "./commands";
import type { ObjectKind, Stage } from "./commands";
import { compileShader, parseWgsl } from "./wgsl";
import type { CompiledShader, WgslModule } from "./wgsl";

/** Textures at least this big, in bytes, are written by way of memory of their own; the others in commands. */
const BIG = 64 * 1024;
/** Less than this is written in commands, staged or not. */
const SMALL = 4 * 1024;
/** Staging buffers have at least this much, and so many are kept that aren't in use. */
const STAGE = 4 * 1024 * 1024;
const STAGES_KEPT = 2;

const VERTEX_FORMATS: Record<gpu.GPUVertexFormat, number> = {
  float32x2: 29,
  float32x3: 30,
  float32x4: 31,
};
const FACTORS: Record<gpu.GPUBlendFactor, number> = {
  one: 0x01,
  "src-alpha": 0x03,
  "one-minus-src-alpha": 0x13,
};
const COMPARE: Record<gpu.GPUCompareFunction, number> = {
  greater: 4,
  always: 7,
};
const TOPOLOGY = { "triangle-list": 4, "triangle-strip": 5 } as const;

// A rasterizer's bits.
const DEPTH_CLIP = 1 << 1;
const CLIP_HALFZ = 1 << 2;
const FLATSHADE_FIRST = 1 << 4;
const CULL_BACK = 2 << 8;
const SCISSOR = 1 << 14;
const FRONT_CCW = 1 << 15;
const MULTISAMPLE = 1 << 25;
const HALF_PIXEL_CENTER = 1 << 29;

// A sampler's.
const CLAMP_TO_EDGE = 2 | (2 << 3) | (2 << 6);
const LINEAR_MIN = 1 << 9;
const NO_MIPMAPS = 2 << 11;
const LINEAR_MAG = 1 << 13;

/** struct virgl_host_query_state: whether it's done, its size, and the result, of 64 bits. */
const RESULT = 16;
const DONE = 1;

const bytesOf = (a: ArrayBufferView): Uint8Array =>
  new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

/** `n` rows of `row` bytes, from every `pitch` bytes to every `stride`. */
function copyRows(
  to: Uint8Array,
  at: number,
  stride: number,
  from: Uint8Array,
  pitch: number,
  row: number,
  n: number,
): void {
  if (stride === row && pitch === row)
    return to.set(from.subarray(0, row * n), at);
  for (let y = 0; y < n; y++)
    to.set(from.subarray(y * pitch, y * pitch + row), at + y * stride);
}

class Buffer implements gpu.GPUBuffer {
  /** The last batch that's drawn from it. */
  batch = 0;
  constructor(
    private readonly device: VirglDevice,
    readonly size: number,
    readonly resource: number,
  ) {}
  destroy(): void {
    this.device.drop(this.resource);
  }
}

/** A texture; and all of it to draw into (a surface) or from (a sampler view), each made when it's needed. */
class Texture implements gpu.GPUTexture, gpu.GPUTextureView {
  readonly label = "";
  surface = 0;
  view = 0;
  /** The last batch before which it was written by way of its memory. */
  batch = 0;
  constructor(
    private readonly device: VirglDevice,
    readonly width: number,
    readonly height: number,
    readonly format: gpu.GPUTextureFormat,
    readonly samples: number,
    readonly resource: number,
    readonly memory: GpuMemory | null,
    /** virgl's number of its format. */
    readonly number = FORMATS[format].number,
  ) {}
  get of(): Format {
    return FORMATS[this.format];
  }
  createView(): Texture {
    return this;
  }
  destroy(): void {
    if (this.surface !== 0) this.device.forget(OBJECT.SURFACE, this.surface);
    if (this.view !== 0) this.device.forget(OBJECT.SAMPLER_VIEW, this.view);
    this.device.drop(this.resource, this.memory);
  }
}

class Sampler implements gpu.GPUSampler {
  readonly label = "";
  constructor(readonly object: number) {}
}

/** Its shaders, each compiled when it's needed. */
class Module implements gpu.GPUShaderModule {
  readonly label = "";
  private parsed: WgslModule | null = null;
  private readonly shaders = new Map<string, Shader>();
  constructor(
    private readonly device: VirglDevice,
    private readonly code: string,
  ) {}
  shader(entryPoint: string): Shader {
    let s = this.shaders.get(entryPoint);
    if (s === undefined) {
      this.parsed ??= parseWgsl(this.code);
      s = new Shader(this.device, compileShader(this.parsed, entryPoint));
      this.shaders.set(entryPoint, s);
    }
    return s;
  }
}

class Shader {
  readonly object: number;
  readonly stage: Stage;
  readonly bindings: CompiledShader["bindings"];
  /** Textures that no sampler of the shader's is for. */
  readonly plain: number[] = [];
  constructor(device: VirglDevice, c: CompiledShader) {
    this.stage = STAGES[c.stage];
    this.bindings = c.bindings;
    const sampled = c.bindings.flatMap((b) =>
      b.kind === "sampler" ? b.textures : [],
    );
    for (const b of c.bindings)
      if (b.kind === "texture" && !sampled.includes(b.slot))
        this.plain.push(b.slot);
    this.object = device.number();
    device.now.shader(this.object, this.stage, c.text, c.tokens);
  }
}

class Layout implements gpu.GPUBindGroupLayout {
  readonly label = "";
  /** Bindings whose offsets are said when they're bound, in order. */
  readonly dynamic: number[];
  constructor(entries: gpu.GPUBindGroupLayoutEntry[]) {
    this.dynamic = entries
      .filter((e) => e.buffer?.hasDynamicOffset === true)
      .map((e) => e.binding)
      .sort((a, b) => a - b);
  }
}
/** (What's where is known from the shaders.) */
const AUTO = new Layout([]);

type Resource =
  { buffer: Buffer; offset: number; size: number } | Texture | Sampler;
class Group implements gpu.GPUBindGroup {
  readonly label = "";
  readonly entries = new Map<number, Resource>();
  constructor(
    readonly layout: Layout,
    entries: gpu.GPUBindGroupEntry[],
  ) {
    for (const { binding, resource } of entries)
      if ("buffer" in resource) {
        const { buffer, offset = 0 } = resource;
        const size = resource.size ?? buffer.size - offset;
        this.entries.set(binding, { buffer: buffer as Buffer, offset, size });
      } else this.entries.set(binding, resource as Texture | Sampler);
  }
}

class Pipeline implements gpu.GPURenderPipeline {
  readonly mode: number;
  /** Each vertex buffer's bytes a vertex. */
  readonly strides: number[];
  private made: {
    shaders: [Shader, Shader];
    blend: number;
    depthStencil: number;
    rasterizer: number;
    elements: number;
  } | null = null;
  constructor(
    private readonly device: VirglDevice,
    private readonly d: gpu.GPURenderPipelineDescriptor,
  ) {
    this.mode = TOPOLOGY[d.primitive?.topology ?? "triangle-list"];
    this.strides = (d.vertex.buffers ?? []).map((b) => b.arrayStride);
  }
  getBindGroupLayout(index: number): Layout {
    const { layout } = this.d;
    return layout === "auto" ? AUTO : (layout as Layouts).groups[index];
  }

  get state(): NonNullable<Pipeline["made"]> {
    return (this.made ??= this.make());
  }
  private make(): NonNullable<Pipeline["made"]> {
    const { device, d } = this;
    const { vertex, fragment, primitive, depthStencil, multisample } = d;
    const shaders: [Shader, Shader] = [
      (vertex.module as Module).shader(vertex.entryPoint),
      (fragment.module as Module).shader(fragment.entryPoint),
    ];
    const { blend } = fragment.targets[0];
    let target = 0xf << 27;
    if (blend !== undefined) {
      const { color, alpha } = blend;
      target |= 1 | (FACTORS[color.srcFactor] << 4);
      target |= FACTORS[color.dstFactor] << 9;
      target |= FACTORS[alpha.srcFactor] << 17;
      target |= FACTORS[alpha.dstFactor] << 22;
    }
    let depth = 0;
    if (depthStencil !== undefined) {
      const { depthWriteEnabled, depthCompare } = depthStencil;
      if (depthWriteEnabled || depthCompare !== "always")
        depth = 1 | (depthWriteEnabled ? 2 : 0) | (COMPARE[depthCompare] << 2);
    }
    let raster =
      DEPTH_CLIP | CLIP_HALFZ | FLATSHADE_FIRST | SCISSOR | HALF_PIXEL_CENTER;
    if (primitive?.cullMode === "back") raster |= CULL_BACK;
    if ((primitive?.frontFace ?? "ccw") === "ccw") raster |= FRONT_CCW;
    if ((multisample?.count ?? 1) > 1) raster |= MULTISAMPLE;
    const elements: number[] = [];
    (vertex.buffers ?? []).forEach((b, i) => {
      for (const { shaderLocation, offset, format } of b.attributes)
        elements.splice(
          shaderLocation * 4,
          0,
          offset,
          0,
          i,
          VERTEX_FORMATS[format],
        );
    });
    return {
      shaders,
      blend: device.state(OBJECT.BLEND, [target]),
      depthStencil: device.state(OBJECT.DSA, [depth]),
      rasterizer: device.state(OBJECT.RASTERIZER, [raster]),
      elements: device.state(OBJECT.VERTEX_ELEMENTS, elements),
    };
  }
}
class Layouts implements gpu.GPUPipelineLayout {
  readonly label = "";
  constructor(readonly groups: Layout[]) {}
}

/** One query, of the time from its beginning to its end. */
class Queries implements gpu.GPUQuerySet {
  readonly count = 2;
  readonly memory: GpuMemory;
  readonly resource: number;
  readonly query: number;
  constructor(private readonly device: VirglDevice) {
    this.memory = device.virgl.memory(RESULT);
    this.resource = device.buffer(RESULT, BIND.CUSTOM, this.memory);
    this.query = device.number();
    device.now.timeQuery(this.query, this.resource);
  }
  destroy(): void {
    this.device.forget(OBJECT.QUERY, this.query);
    this.device.drop(this.resource, this.memory);
  }
}

/** What's bound for a stage, by slot. */
class Bound {
  shader = 0;
  readonly uniforms: (BoundBuffer | null)[] = [];
  readonly storage: (BoundBuffer | null)[] = [];
  readonly views: number[] = [];
  readonly samplers: number[] = [];
}
type BoundBuffer = { buffer: Buffer; offset: number; size: number };

/** What's set on the GPU's side; and what a pass was told, which is only said when it draws. */
class Pass implements gpu.GPURenderPassEncoder {
  private readonly stages = [new Bound(), new Bound()] as const;
  private blend = 0;
  private depthStencil = 0;
  private rasterizer = 0;
  private elements = 0;
  private framebuffer: number[] = [];
  private width = 0;
  private height = 0;
  private scissor: number[] = [];
  private vertices: Buffer | null = null;
  private stride = 0;
  private indices: Buffer | null = null;

  private descriptor: gpu.GPURenderPassDescriptor | null = null;
  private pipeline: Pipeline | null = null;
  private groups: { group: Group; offsets: number[] }[] = [];
  private buffer: Buffer | null = null;

  constructor(
    private readonly device: VirglDevice,
    private readonly c: Commands,
  ) {}

  /** Another pass begins. */
  begin(d: gpu.GPURenderPassDescriptor): this {
    const { device, c } = this;
    this.descriptor = d;
    this.pipeline = this.buffer = null;
    this.groups = [];
    if (d.timestampWrites?.beginningOfPassWriteIndex === 0)
      c.beginQuery((d.timestampWrites.querySet as Queries).query);
    const colors = d.colorAttachments.map((a) => a.view as Texture);
    const depth = d.depthStencilAttachment;
    const surfaces = colors.map((t) => device.surfaceOf(t));
    const under =
      depth === undefined ? 0 : device.surfaceOf(depth.view as Texture);
    const all = [under, ...surfaces];
    if (
      all.length !== this.framebuffer.length ||
      all.some((s, i) => s !== this.framebuffer[i])
    ) {
      this.framebuffer = all;
      c.framebuffer(surfaces, under);
    }
    const { width, height } = colors[0];
    if (this.width !== width || this.height !== height) {
      // (Which depths there are is the rasterizer's to say, before that.)
      if (this.rasterizer === 0)
        this.rasterize(device.state(OBJECT.RASTERIZER, [CLIP_HALFZ]));
      this.width = width;
      this.height = height;
      c.viewport(width, height);
    }
    this.setScissorRect(0, 0, width, height);
    this.clear(d, colors);
    return this;
  }
  /** Those that are cleared alike at once. */
  private clear(d: gpu.GPURenderPassDescriptor, colors: Texture[]): void {
    const depth = d.depthStencilAttachment;
    let which = depth?.depthLoadOp === "clear" ? CLEAR_DEPTH : 0;
    let color: number[] = [0, 0, 0, 0];
    let integers = false;
    const clear = (): void => {
      if (which !== 0)
        this.c.clear(which, color, integers, depth?.depthClearValue ?? 0);
      which = 0;
    };
    d.colorAttachments.forEach((a, i) => {
      if (a.loadOp !== "clear") return;
      const value = a.clearValue ?? [0, 0, 0, 0];
      const whole = colors[i].of.integers;
      // (Nothing is nothing, whatever the numbers are.)
      if (
        which >= CLEAR_COLOR0 &&
        (value.some((v, k) => v !== color[k]) ||
          (whole !== integers && value.some((v) => v !== 0)))
      )
        clear();
      color = value;
      integers = whole;
      which |= CLEAR_COLOR0 << i;
    });
    clear();
  }

  setPipeline(pipeline: gpu.GPURenderPipeline): void {
    this.pipeline = pipeline as Pipeline;
  }
  setBindGroup(
    index: number,
    group: gpu.GPUBindGroup,
    offsets: number[] = [],
  ): void {
    this.groups[index] = { group: group as Group, offsets };
  }
  setVertexBuffer(slot: number, buffer: gpu.GPUBuffer): void {
    if (slot !== 0) throw new Error("only one vertex buffer");
    this.buffer = buffer as Buffer;
  }
  setIndexBuffer(buffer: gpu.GPUBuffer): void {
    const b = buffer as Buffer;
    b.batch = this.device.batch;
    if (this.indices === b) return;
    this.indices = b;
    this.c.indexBuffer(b.resource);
  }
  setScissorRect(x: number, y: number, width: number, height: number): void {
    const s = [x, y, width, height];
    if (s.every((v, i) => v === this.scissor[i])) return;
    this.scissor = s;
    this.c.scissor(x, y, width, height);
  }

  draw(count: number, instances = 1, first = 0, firstInstance = 0): void {
    const mode = this.apply();
    this.c.draw(mode, count, first, false, instances, firstInstance);
  }
  drawIndexed(count: number): void {
    this.c.draw(this.apply(), count, 0, true, 1, 0);
  }

  end(): void {
    const { colorAttachments, timestampWrites } = this.descriptor!;
    for (const { view, resolveTarget } of colorAttachments) {
      if (resolveTarget === undefined) continue;
      const from = view as Texture;
      const to = resolveTarget as Texture;
      const { number } = from.of;
      this.c.resolve(to.resource, from.resource, number, to.width, to.height);
    }
    if (timestampWrites?.endOfPassWriteIndex === 1)
      this.c.endQuery((timestampWrites.querySet as Queries).query);
  }

  /** A destroyed buffer isn't bound any more: another may have its number. */
  gone(resource: number): void {
    const is = (b: BoundBuffer | Buffer | null | undefined): boolean =>
      b != null && ("buffer" in b ? b.buffer : b).resource === resource;
    if (is(this.vertices)) this.vertices = null;
    if (is(this.indices)) this.indices = null;
    for (const s of this.stages)
      for (const slots of [s.uniforms, s.storage])
        slots.forEach((b, i) => {
          if (is(b)) slots[i] = null;
        });
  }

  private rasterize(state: number): void {
    if (this.rasterizer === state) return;
    this.rasterizer = state;
    this.c.bind(OBJECT.RASTERIZER, state);
  }

  /** Says what's another than for the last draw. */
  private apply(): number {
    const { c, device } = this;
    const p = this.pipeline!;
    const s = p.state;
    this.rasterize(s.rasterizer);
    if (this.blend !== s.blend) c.bind(OBJECT.BLEND, (this.blend = s.blend));
    if (this.depthStencil !== s.depthStencil)
      c.bind(OBJECT.DSA, (this.depthStencil = s.depthStencil));
    if (this.elements !== s.elements)
      c.bind(OBJECT.VERTEX_ELEMENTS, (this.elements = s.elements));
    if (p.strides.length > 0) {
      const b = this.buffer!;
      b.batch = device.batch;
      if (this.vertices !== b || this.stride !== p.strides[0]) {
        this.vertices = b;
        this.stride = p.strides[0];
        c.vertexBuffers([this.stride, 0, b.resource]);
      }
    }
    for (const shader of s.shaders) this.applyShader(shader);
    return p.mode;
  }

  private applyShader(shader: Shader): void {
    const { c, device } = this;
    const { stage } = shader;
    const bound = this.stages[stage];
    if (bound.shader !== shader.object)
      c.bindShader(stage, (bound.shader = shader.object));
    const sampler = (slot: number, state: number): void => {
      if (bound.samplers[slot] === state) return;
      bound.samplers[slot] = state;
      c.samplerStateAt(stage, slot, state);
    };
    for (const b of shader.bindings) {
      const { group, offsets } = this.groups[b.group];
      const r = group.entries.get(b.binding)!;
      if (b.kind === "texture") {
        const view = device.viewOf(r as Texture);
        if (bound.views[b.slot] === view) continue;
        bound.views[b.slot] = view;
        c.samplerViewAt(stage, b.slot, view);
      } else if (b.kind === "sampler")
        for (const slot of b.textures) sampler(slot, (r as Sampler).object);
      else {
        const { buffer, offset, size } = r as BoundBuffer;
        buffer.batch = device.batch;
        const nth = group.layout.dynamic.indexOf(b.binding);
        const from = offset + (nth < 0 ? 0 : (offsets[nth] ?? 0));
        const slots = b.kind === "uniform" ? bound.uniforms : bound.storage;
        const had = slots[b.slot];
        if (
          had != null &&
          had.buffer === buffer &&
          had.offset === from &&
          had.size === size
        )
          continue;
        slots[b.slot] = { buffer, offset: from, size };
        if (b.kind === "uniform")
          c.uniformBuffer(stage, b.slot, buffer.resource, from, size);
        else c.shaderBuffer(stage, b.slot, buffer.resource, from, size);
      }
    }
    for (const slot of shader.plain) sampler(slot, device.nearest);
  }
}

type StagingBuffer = {
  resource: number;
  memory: GpuMemory;
  used: number;
  /** The last batch before which it was copied from. */
  batch: number;
};

/** Buffers of memory from which commands copy to textures: filled one after another, and again once what copied from them is done. */
class Staging {
  private all: StagingBuffer[] = [];
  constructor(private readonly device: VirglDevice) {}

  /** Room for so many bytes; null if there's no memory. */
  take(bytes: number): { stage: StagingBuffer; offset: number } | null {
    const { device } = this;
    let s = this.all.find((x) => x.memory.bytes.length - x.used >= bytes);
    if (s === undefined) {
      this.reclaim();
      s = this.all.find((x) => x.memory.bytes.length - x.used >= bytes);
    }
    if (s === undefined) {
      let memory: GpuMemory;
      try {
        memory = device.virgl.memory(Math.max(STAGE, bytes));
      } catch {
        return null;
      }
      const { length } = memory.bytes;
      const resource = device.buffer(length, BIND.STAGING, memory);
      s = { resource, memory, used: 0, batch: 0 };
      this.all.push(s);
    }
    const offset = s.used;
    s.used += Math.ceil(bytes / 64) * 64;
    s.batch = device.batch;
    return { stage: s, offset };
  }
  /** Those that nothing copies from any more are empty; the most of them are let go of. */
  reclaim(): void {
    let idle = 0;
    this.all = this.all.filter((s) => {
      if (s.batch > this.device.drawn) return true;
      s.used = 0;
      if (idle++ < STAGES_KEPT) return true;
      this.device.drop(s.resource, s.memory);
      return false;
    });
  }
}

export class VirglDevice implements gpu.GPUDevice, gpu.Readback, gpu.Presenter {
  readonly features: { has(name: "timestamp-query"): boolean };
  readonly lost: Promise<{ reason: string; message: string }>;
  onuncapturederror: gpu.GPUDevice["onuncapturederror"] = null;
  /** What's done at once: making things and writing to them. */
  readonly now: Commands;
  /** What's being encoded. */
  private readonly later: Commands;
  /** What's encoded between two Submits is a batch: the one that's coming, and the last that's known to be drawn. */
  batch = 1;
  drawn = 0;
  private lose: (why: { reason: string; message: string }) => void = () => {};
  private last = 0;
  private readonly states = new Map<string, number>();
  private readonly pass: Pass;
  /** For textures that are read as they are, without a sampler. */
  readonly nearest: number;
  private readonly staging: Staging | null;

  constructor(
    readonly virgl: Virgl,
    staged = false,
  ) {
    const { times } = new Capabilities(virgl.capabilities);
    this.staging = staged && virgl.copies ? new Staging(this) : null;
    this.features = { has: () => times };
    this.lost = new Promise((resolve) => (this.lose = resolve));
    const send = (commands: Uint32Array): void => virgl.submit(commands);
    this.now = new Commands(send);
    this.later = new Commands((commands) => {
      // (What it's drawn with is there before.)
      this.now.flush();
      send(commands);
    });
    this.pass = new Pass(this, this.later);
    this.nearest = this.number();
    this.now.samplerState(this.nearest, CLAMP_TO_EDGE | NO_MIPMAPS);
  }

  // ---------------------------------------------------------------- objects

  /** Another object's, which no other ever had. */
  number(): number {
    return ++this.last;
  }
  /** Pipelines' states are made once each. */
  state(kind: ObjectKind, words: number[]): number {
    const key = `${kind}:${words.join()}`;
    let n = this.states.get(key);
    if (n !== undefined) return n;
    this.states.set(key, (n = this.number()));
    if (kind === OBJECT.BLEND) this.now.blend(n, words[0]);
    else if (kind === OBJECT.DSA) this.now.depthStencil(n, words[0]);
    else if (kind === OBJECT.RASTERIZER) this.now.rasterizer(n, words[0]);
    else this.now.vertexElements(n, words);
    return n;
  }
  surfaceOf(t: Texture): number {
    if (t.surface === 0) {
      t.surface = this.number();
      this.now.surface(t.surface, t.resource, t.number);
    }
    return t.surface;
  }
  viewOf(t: Texture): number {
    if (t.view === 0) {
      t.view = this.number();
      this.now.samplerView(t.view, t.resource, t.number);
    }
    return t.view;
  }
  forget(kind: ObjectKind, object: number): void {
    this.now.destroy(kind, object);
  }
  buffer(width: number, bind: number, memory?: GpuMemory): number {
    const one = { height: 1, depth: 1, layers: 1, lastLevel: 0, samples: 0 };
    // (Of bytes: r8unorm.)
    const format = FORMATS.r8unorm.number;
    return this.virgl.create(
      { target: BUFFER, format, bind, width, ...one },
      memory,
    );
  }
  drop(resource: number, memory: GpuMemory | null = null): void {
    this.now.flush();
    this.pass.gone(resource);
    this.virgl.destroy(resource);
    if (memory !== null) this.virgl.free(memory);
  }

  createBuffer({ size, usage }: { size: number; usage: number }): Buffer {
    const bind =
      usage & GPUBufferUsage.UNIFORM
        ? BIND.CONSTANT_BUFFER
        : usage & GPUBufferUsage.STORAGE
          ? BIND.SHADER_BUFFER
          : usage & GPUBufferUsage.INDEX
            ? BIND.INDEX_BUFFER
            : BIND.VERTEX_BUFFER;
    return new Buffer(this, size, this.buffer(size, bind));
  }
  createTexture(d: Parameters<gpu.GPUDevice["createTexture"]>[0]): Texture {
    const [width, height] = d.size;
    const { number: format, bytes: pixel } = FORMATS[d.format];
    const samples = d.sampleCount ?? 1;
    let bind = 0;
    if (d.usage & GPUTextureUsage.TEXTURE_BINDING) bind |= BIND.SAMPLER_VIEW;
    if (d.usage & GPUTextureUsage.RENDER_ATTACHMENT)
      bind |=
        d.format === "depth32float" ? BIND.DEPTH_STENCIL : BIND.RENDER_TARGET;
    const bytes = width * height * pixel;
    let memory: GpuMemory | null = null;
    if (d.usage & GPUTextureUsage.COPY_SRC) memory = this.virgl.memory(bytes);
    else if (
      d.usage & GPUTextureUsage.COPY_DST &&
      bytes >= BIG &&
      this.staging === null
    )
      try {
        memory = this.virgl.memory(bytes);
      } catch {
        // It's written in commands, then.
      }
    const resource = this.virgl.create(
      {
        target: TEXTURE_2D,
        format,
        bind,
        width,
        height,
        depth: 1,
        layers: 1,
        lastLevel: 0,
        samples: samples > 1 ? samples : 0,
      },
      memory ?? undefined,
    );
    return new Texture(
      this,
      width,
      height,
      d.format,
      samples,
      resource,
      memory,
    );
  }
  createSampler(d: Parameters<gpu.GPUDevice["createSampler"]>[0]): Sampler {
    let bits = CLAMP_TO_EDGE | NO_MIPMAPS;
    if (d.minFilter === "linear") bits |= LINEAR_MIN;
    if (d.magFilter === "linear") bits |= LINEAR_MAG;
    const n = this.number();
    this.now.samplerState(n, bits);
    return new Sampler(n);
  }
  createShaderModule({ code }: { code: string }): Module {
    return new Module(this, code);
  }
  createBindGroupLayout(d: { entries: gpu.GPUBindGroupLayoutEntry[] }): Layout {
    return new Layout(d.entries);
  }
  createPipelineLayout(d: {
    bindGroupLayouts: gpu.GPUBindGroupLayout[];
  }): Layouts {
    return new Layouts(d.bindGroupLayouts as Layout[]);
  }
  createBindGroup(d: {
    layout: gpu.GPUBindGroupLayout;
    entries: gpu.GPUBindGroupEntry[];
  }): Group {
    return new Group(d.layout as Layout, d.entries);
  }
  createRenderPipeline(d: gpu.GPURenderPipelineDescriptor): Pipeline {
    return new Pipeline(this, d);
  }
  createQuerySet(): Queries {
    return new Queries(this);
  }

  // ---------------------------------------------------------------- writing

  readonly queue: gpu.GPUQueue = {
    writeBuffer: (buffer, offset, data) => {
      const b = buffer as Buffer;
      if (b.batch > this.drawn && b.batch < this.batch)
        throw new Error("a buffer is written to while it's drawn from");
      this.now.writeBuffer(b.resource, offset, bytesOf(data));
    },
    writeTexture: (
      { texture, origin: [left, top] = [0, 0] },
      data,
      { offset = 0, bytesPerRow },
      size,
    ) => {
      const t = texture as Texture;
      const [width, height] = size;
      if (width < 1 || height < 1) return;
      const pixel = t.of.bytes;
      const from = bytesOf(data).subarray(offset);
      if (
        this.staging !== null &&
        width * height * pixel >= SMALL &&
        this.stage(t, left, top, from, bytesPerRow, width * pixel, height)
      )
        return;
      // (Its memory may still be read.)
      if (t.memory === null || t.batch > this.drawn)
        return this.now.writeTexture(
          t.resource,
          left,
          top,
          from,
          bytesPerRow,
          pixel,
          width,
          height,
        );
      // (Its memory is a picture of all of it.)
      const { bytes } = t.memory;
      const row = width * pixel;
      const stride = t.width * pixel;
      const at = top * stride + left * pixel;
      copyRows(bytes, at, stride, from, bytesPerRow, row, height);
      this.now.flush();
      t.batch = this.batch;
      this.virgl.upload(t.resource, {
        level: 0,
        box: { x: left, y: top, z: 0, w: width, h: height, d: 1 },
        offset: at,
        stride,
        layerStride: 0,
      });
    },
  };

  /** Writes rows of `row` bytes to a texture by way of staging memory; false if there's none. */
  private stage(
    t: Texture,
    x: number,
    top: number,
    from: Uint8Array,
    pitch: number,
    row: number,
    height: number,
  ): boolean {
    const most = Math.max(1, Math.floor(STAGE / row));
    const w = row / t.of.bytes;
    // (Written again from the top without it, if there's none for the rest.)
    for (let y = 0; y < height; y += most) {
      const h = Math.min(most, height - y);
      const s = this.staging!.take(h * row);
      if (s === null) return false;
      const { memory, resource } = s.stage;
      const rows = from.subarray(y * pitch);
      copyRows(memory.bytes, s.offset, row, rows, pitch, row, h);
      const box = { x, y: top + y, z: 0, w, h, d: 1 };
      this.now.copy(t.resource, box, resource, s.offset, row);
    }
    return true;
  }

  // ---------------------------------------------------------------- drawing

  /** One at a time: what's set is as the last left it. */
  createCommandEncoder(): gpu.GPUCommandEncoder {
    return { beginRenderPass: (d) => this.pass.begin(d) };
  }

  async Submit(
    _encoder: gpu.GPUCommandEncoder,
    texture: gpu.GPUTexture,
    box: Rect,
    pixels: Uint32Array,
    times: gpu.GPUQuerySet | null,
  ): Promise<number | null> {
    this.now.flushWith(this.later);
    const t = texture as Texture;
    const { x0, y0 } = box;
    const [w, h] = [box.x1 - x0, box.y1 - y0];
    const there =
      w > 0 && h > 0
        ? this.virgl.download(t.resource, {
            level: 0,
            box: { x: x0, y: y0, z: 0, w, h, d: 1 },
            offset: (y0 * t.width + x0) * 4,
            stride: t.width * 4,
            layerStride: 0,
          })
        : this.virgl.finished();
    const time = await this.finish(there, times);
    const { bytes } = t.memory!;
    const from = new Uint32Array(bytes.buffer, bytes.byteOffset);
    if (w === t.width) pixels.set(from.subarray(y0 * w, box.y1 * w), y0 * w);
    else
      for (let y = y0; y < box.y1; y++) {
        const at = y * t.width + x0;
        pixels.set(from.subarray(at, at + w), at);
      }
    return time;
  }

  /** A batch was sent: it's drawn when `there` is kept. How long that took, if `times` asked. */
  private async finish(
    there: Promise<void>,
    times: gpu.GPUQuerySet | null,
  ): Promise<number | null> {
    const batch = this.batch++;
    const queries = times as Queries | null;
    const wanted = [there];
    if (queries !== null) {
      // It's read when all's drawn: so the time is known, too.
      queries.memory.bytes.fill(0, 0, RESULT);
      this.now.queryResult(queries.query);
      this.now.flush();
      wanted.push(
        this.virgl.download(queries.resource, {
          level: 0,
          box: { x: 0, y: 0, z: 0, w: RESULT, h: 1, d: 1 },
          offset: 0,
          stride: 0,
          layerStride: 0,
        }),
      );
    }
    try {
      await Promise.all(wanted);
    } catch (e) {
      this.lose({ reason: "unknown", message: (e as Error).message });
      throw e;
    }
    this.drawn = batch;
    this.staging?.reclaim();
    if (queries === null) return null;
    const q = queries.memory.bytes;
    const [state, , low, high] = new Uint32Array(q.buffer, q.byteOffset, 4);
    return state === DONE ? (high * 2 ** 32 + low) / 1e6 : null;
  }

  CreateScreen(width: number, height: number): Texture {
    const as = "bgra8unorm";
    const number = SCREEN_FORMAT;
    const resource = this.virgl.create({
      target: TEXTURE_2D,
      format: number,
      bind: BIND.RENDER_TARGET | BIND.SCANOUT,
      width,
      height,
      depth: 1,
      layers: 1,
      lastLevel: 0,
      samples: 0,
    });
    return new Texture(this, width, height, as, 1, resource, null, number);
  }
  Show(
    _encoder: gpu.GPUCommandEncoder,
    texture: gpu.GPUTexture,
    box: Rect,
    times: gpu.GPUQuerySet | null,
  ): Promise<number | null> {
    this.now.flushWith(this.later);
    const { resource, width, height } = texture as Texture;
    this.virgl.show!(resource, { width, height }, box);
    return this.finish(this.virgl.finished(), times);
  }
  Hide(): void {
    if (this.virgl.show !== null) this.virgl.hide();
  }

  destroy(): void {
    this.lose({ reason: "destroyed", message: "" });
    this.virgl.close();
  }
}
