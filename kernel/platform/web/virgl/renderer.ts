// What programs' OpenGL is drawn by on the web: Mesa's virgl driver writes
// commands (virgl_protocol.h), which the DRM driver (src/posix/drm.ts) hands
// on, and they're done here with the browser's WebGPU.
//
// Commands go into one encoder, the batch, until something has to be there:
// what's written to a resource the batch uses, or read back. State is kept
// as it's set, and a draw makes of it a pipeline and groups of bindings,
// both of which are kept for when they're needed again.
//
// Buffers are written by the CPU only, so each has a copy here, which is what
// counts: it's uploaded when a draw needs it, and what WebGPU can't fetch as
// it is (three bytes a color, strides that aren't of four) is made of it.
//
// What can't be drawn is said once, and isn't.
import type {
  Box,
  Memories,
  Memory,
  Renderer,
  ResourceDesc,
  Transfer,
} from "../../../src/posix/renderer";
import { WEBGPU } from "../../../src/posix/renderer";
import {
  convertVertices,
  sibling,
  textureFormats,
  vertexFormat,
  vertexFormats,
} from "./formats";
import type { Format, VertexFormat } from "./formats";
import {
  CONSTANTS,
  DRIVER,
  DRIVER_BYTES,
  SAMPLERS,
  TEXTURES,
  Unsupported,
  fragmentShader,
  parse,
  varyings,
  vertexShader,
} from "./tgsi";
import type { Bindings, Compiled, Shader, TextureKind } from "./tgsi";

// Gallium's numbers.
const BUFFER = 0;
const TEXTURE_1D = 1;
const TEXTURE_3D = 3;
const TEXTURE_CUBE = 4;
const TEXTURE_1D_ARRAY = 6;
const TEXTURE_2D_ARRAY = 7;
const TEXTURE_CUBE_ARRAY = 8;
const VERTEX = 0;
const FRAGMENT = 1;

const COMPARE: GPUCompareFunction[] = [
  "never",
  "less",
  "equal",
  "less-equal",
  "greater",
  "not-equal",
  "greater-equal",
  "always",
];
const STENCIL: GPUStencilOperation[] = [
  "keep",
  "zero",
  "replace",
  "increment-clamp",
  "decrement-clamp",
  "increment-wrap",
  "decrement-wrap",
  "invert",
];
const BLEND: GPUBlendOperation[] = [
  "add",
  "subtract",
  "reverse-subtract",
  "min",
  "max",
];
const FACTORS = new Map<number, GPUBlendFactor>([
  [0x01, "one"],
  [0x02, "src"],
  [0x03, "src-alpha"],
  [0x04, "dst-alpha"],
  [0x05, "dst"],
  [0x06, "src-alpha-saturated"],
  [0x07, "constant"],
  [0x08, "constant"],
  [0x11, "zero"],
  [0x12, "one-minus-src"],
  [0x13, "one-minus-src-alpha"],
  [0x14, "one-minus-dst-alpha"],
  [0x15, "one-minus-dst"],
  [0x17, "one-minus-constant"],
  [0x18, "one-minus-constant"],
]);
const TOPOLOGY: Record<number, GPUPrimitiveTopology> = {
  0: "point-list",
  1: "line-list",
  3: "line-strip",
  4: "triangle-list",
  5: "triangle-strip",
};
/** Bits of those (points, lines, line strips, triangles, triangle strips): Mesa makes the others of them. */
const PRIMITIVES = 0b111011;

const SLOT = 256;
const MIB = 1 << 20;
/** Bytes a buffer has past what a program asked for, so that what a shader declares fits. */
const SPARE = 16;
/** How much one resource may take. */
const RESOURCE_MAX = 1024 * MIB;

type Resource = {
  desc: ResourceDesc;
  /** The number of the last batch that uses it. */
  batch: number;
  buffer: {
    bytes: Uint8Array;
    gpu: GPUBuffer;
    /** What of the copy isn't in the GPU's yet. */
    from: number;
    to: number;
    /** How often it was written, and what was made of it then. */
    version: number;
    made: Map<string, { version: number; gpu: GPUBuffer; count: number }>;
  } | null;
  texture: {
    gpu: GPUTexture;
    format: Format;
    views: Map<string, GPUTextureView>;
  } | null;
};

type Target = {
  resource: Resource;
  format: Format;
  level: number;
  layer: number;
};
type Program = {
  number: number;
  stage: number;
  text: string;
  shader: Shader | null;
};
type Blend = { number: number; targets: number[]; independent: boolean };
type DepthStencil = {
  number: number;
  s0: number;
  front: number;
  back: number;
  alpha: number;
};
type Rasterizer = {
  number: number;
  s0: number;
  clipPlanes: number;
  units: number;
  scale: number;
  clamp: number;
};
type Element = {
  offset: number;
  divisor: number;
  buffer: number;
  format: VertexFormat | null;
};
type Elements = { number: number; list: Element[] };
type View = {
  resource: Resource;
  format: Format;
  kind: TextureKind;
  view: GPUTextureView;
};
type SamplerState = { plain: GPUSampler; compares: GPUSampler; number: number };
type VertexBuffer = { stride: number; offset: number; resource: Resource };

type Stage = {
  program: Program | null;
  views: (View | null)[];
  samplers: (SamplerState | null)[];
  /** The first constant buffer's contents, and the others. */
  constants: Uint32Array;
  buffers: Map<number, { resource: Resource; offset: number; length: number }>;
};
const stage = (): Stage => ({
  program: null,
  views: [],
  samplers: [],
  constants: new Uint32Array(0),
  buffers: new Map(),
});

/** One GL context's (virgl's sub-context). */
class State {
  readonly objects = new Map<number, unknown>();
  readonly stages = [stage(), stage()] as const;
  blend: Blend | null = null;
  depthStencil: DepthStencil | null = null;
  rasterizer: Rasterizer | null = null;
  elements: Elements | null = null;
  vertices: (VertexBuffer | null)[] = [];
  indices: { resource: Resource; size: number; offset: number } | null = null;
  colors: (Target | null)[] = [];
  depth: Target | null = null;
  viewport = new Float32Array(6);
  scissor = [0, 0, 0, 0];
  blendColor = [0, 0, 0, 0];
  stencil = [0, 0];
}

type Layout = { layout: GPUBindGroupLayout; bindings: Bindings; key: string };
type Pipeline = {
  gpu: GPURenderPipeline;
  groups: [Layout, Layout];
  /** Vertex buffers, as the pipeline has them. */
  slots: Slot[];
};
type Slot = {
  buffer: number;
  /** Where in the binding it begins. */
  base: number;
  /** An element that has to be made into something else first. */
  convert: Element | null;
};

/** `arrived` is called when something a program waits for is done: that's between the agent's turns. */
export function createRenderer(
  device: GPUDevice,
  name: string,
  log: (line: string) => void,
  arrived: () => void,
): Renderer {
  return new VirglRenderer(device, name, log, arrived);
}

const float = new Float32Array(1);
const word = new Uint32Array(float.buffer);
const asFloat = (bits: number): number => ((word[0] = bits), float[0]);
const minify = (n: number, level: number): number => Math.max(1, n >> level);

class VirglRenderer implements Renderer {
  readonly driver = WEBGPU;
  readonly capabilities: Uint8Array;
  readonly direct = false;
  private readonly formats: Map<number, Format>;
  private readonly resources = new Map<number, Resource>();
  private readonly contexts = new Map<
    number,
    { states: Map<number, State>; current: State }
  >();
  private numbers = 0;
  private lastResource = 0;
  private readonly said = new Set<string>();
  private lost = false;

  // The batch.
  private encoder: GPUCommandEncoder | null = null;
  private pass: GPURenderPassEncoder | null = null;
  private passFor = "";
  private batch = 1;
  private readonly arena: Arena;
  /** Buffers to be let go of once what uses them is on its way. */
  private spent: GPUBuffer[] = [];

  private readonly pipelines = new Map<string, Pipeline | null>();
  private readonly layouts = new Map<string, Layout>();
  private readonly groups = new Map<string, GPUBindGroup>();
  private readonly modules = new Map<string, GPUShaderModule>();
  private readonly nothing = new Map<string, GPUTextureView>();
  private readonly plain: GPUSampler;
  private readonly comparing: GPUSampler;
  private readonly blitter: Blitter;

  constructor(
    private readonly device: GPUDevice,
    name: string,
    private readonly log: (line: string) => void,
    private readonly arrived: () => void,
  ) {
    this.formats = textureFormats(device.features as ReadonlySet<string>);
    this.capabilities = capabilities(device, name, this.formats);
    this.arena = new Arena(device);
    this.plain = device.createSampler();
    this.comparing = device.createSampler({ compare: "less-equal" });
    this.blitter = new Blitter(device);
    device.lost.then((l) => {
      this.lost = true;
      log(`the GPU is gone: ${l.message}`);
    });
    device.addEventListener("uncapturederror", (e) =>
      this.say((e as GPUUncapturedErrorEvent).error.message),
    );
  }

  /** (Once: programs draw the same again and again.) */
  private say(what: string): void {
    if (this.said.size >= 64 || this.said.has(what)) return;
    this.said.add(what);
    this.log(what);
  }

  // -------------------------------------------------------------- resources

  create(desc: ResourceDesc): number | null {
    const id = ++this.lastResource;
    return this.make3d(id, desc) ? id : null;
  }
  private make3d(id: number, desc: ResourceDesc): boolean {
    if (this.lost) return false;
    const { target, width, height, depth, layers, lastLevel } = desc;
    if (target === BUFFER) {
      if (width < 1 || width > RESOURCE_MAX) return false;
      if (width + SPARE > this.device.limits.maxBufferSize) return false;
      const size = Math.ceil((width + SPARE) / 4) * 4;
      const gpu = this.device.createBuffer({
        size,
        usage:
          GPUBufferUsage.VERTEX |
          GPUBufferUsage.INDEX |
          GPUBufferUsage.UNIFORM |
          GPUBufferUsage.COPY_DST |
          GPUBufferUsage.COPY_SRC,
      });
      this.resources.set(id, {
        desc,
        batch: 0,
        buffer: {
          bytes: new Uint8Array(size),
          gpu,
          from: size,
          to: 0,
          version: 0,
          made: new Map(),
        },
        texture: null,
      });
      return true;
    }
    const format = this.formats.get(desc.format);
    if (format === undefined || desc.samples > 1) return false;
    const {
      maxTextureDimension2D,
      maxTextureDimension3D,
      maxTextureArrayLayers,
    } = this.device.limits;
    const solid = target === TEXTURE_3D;
    const side = solid ? maxTextureDimension3D : maxTextureDimension2D;
    const count = solid
      ? depth
      : target === TEXTURE_CUBE
        ? 6
        : Math.max(1, layers);
    if (
      width < 1 ||
      height < 1 ||
      count < 1 ||
      width > side ||
      height > side ||
      count > (solid ? side : maxTextureArrayLayers) ||
      width * height * count * format.bytes > RESOURCE_MAX ||
      lastLevel >
        Math.floor(Math.log2(Math.max(width, height, solid ? depth : 1)))
    )
      return false;
    const other = sibling(format.texture);
    const gpu = this.device.createTexture({
      size: [width, height, count],
      mipLevelCount: lastLevel + 1,
      dimension: solid ? "3d" : "2d",
      format: format.texture,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST |
        (format.render && !solid ? GPUTextureUsage.RENDER_ATTACHMENT : 0),
      viewFormats: other === null ? [] : [other],
    });
    this.resources.set(id, {
      desc: { ...desc, layers: count },
      batch: 0,
      buffer: null,
      texture: { gpu, format, views: new Map() },
    });
    return true;
  }

  destroy(id: number): void {
    const r = this.resources.get(id);
    if (r === undefined) return;
    this.resources.delete(id);
    if (r.batch === this.batch) this.flush();
    if (r.buffer !== null) {
      r.buffer.gpu.destroy();
      for (const m of r.buffer.made.values()) m.gpu.destroy();
    }
    r.texture?.gpu.destroy();
    this.groups.clear();
  }

  // (Programs' memory is copied when they say so, wherever it is; and commands
  // name only what their program has: execute's `m` says.)
  back(): boolean {
    return true;
  }
  attach(): void {}
  detach(): void {}

  private resource(id: number): Resource {
    const r = this.resources.get(id);
    if (r === undefined) throw new Unsupported(`there's no resource ${id}`);
    return r;
  }

  /** What's in the batch is on its way, if that has to do with r. */
  private settle(r: Resource): void {
    if (r.batch === this.batch) this.flush();
  }

  /** How a level lies in a program's memory, where it doesn't say. */
  private strides(r: Resource, t: Transfer): { stride: number; layer: number } {
    const bytes = r.texture!.format.bytes;
    const stride = t.stride || minify(r.desc.width, t.level) * bytes;
    return {
      stride,
      layer: t.layerStride || stride * minify(r.desc.height, t.level),
    };
  }
  /** Whether a box is in that level of it. */
  private holds(r: Resource, level: number, b: Box): boolean {
    const { desc } = r;
    const deep =
      desc.target === TEXTURE_3D ? minify(desc.depth, level) : desc.layers;
    return (
      level <= desc.lastLevel &&
      b.x + b.w <= minify(desc.width, level) &&
      b.y + b.h <= minify(desc.height, level) &&
      b.z + b.d <= deep
    );
  }

  upload(id: number, from: Memory, t: Transfer): void {
    const r = this.resource(id);
    const { box } = t;
    if (r.buffer !== null) {
      const n = Math.min(box.w, r.desc.width - box.x);
      if (n <= 0) return;
      const part = r.buffer.bytes.subarray(box.x, box.x + n);
      from.read(part, t.offset);
      return this.written(r, box.x, n);
    }
    const { gpu, format } = r.texture!;
    if (!this.holds(r, t.level, box) || box.w * box.h * box.d === 0) return;
    if (format.sealed)
      return this.say(`${format.texture} can't be written by programs`);
    const { stride, layer } = this.strides(r, t);
    const row = box.w * format.bytes;
    const data = new Uint8Array(row * box.h * box.d);
    for (let z = 0; z < box.d; z++)
      for (let y = 0; y < box.h; y++)
        from.read(
          data.subarray((z * box.h + y) * row, (z * box.h + y + 1) * row),
          t.offset + z * layer + y * stride,
        );
    this.settle(r);
    this.device.queue.writeTexture(
      {
        texture: gpu,
        mipLevel: t.level,
        origin: [box.x, box.y, box.z],
        aspect: format.sample === "depth" ? "depth-only" : "all",
      },
      data,
      { bytesPerRow: row, rowsPerImage: box.h },
      [box.w, box.h, box.d],
    );
  }
  private written(r: Resource, at: number, n: number): void {
    // (What's in the batch is to see what was there before.)
    this.settle(r);
    const b = r.buffer!;
    b.from = Math.min(b.from, at);
    b.to = Math.max(b.to, at + n);
    b.version++;
  }

  download(id: number, to: Memory, t: Transfer, done: () => void): void {
    const r = this.resource(id);
    const { box } = t;
    if (r.buffer !== null) {
      const n = Math.min(box.w, r.desc.width - box.x);
      if (n > 0) to.write(r.buffer.bytes.subarray(box.x, box.x + n), t.offset);
      return done();
    }
    const { gpu, format } = r.texture!;
    const none =
      !this.holds(r, t.level, box) || box.w * box.h * box.d === 0 || this.lost;
    if (none || format.sealed) {
      if (!none) this.say(`${format.texture} can't be read by programs`);
      return done();
    }
    const { stride, layer } = this.strides(r, t);
    const row = box.w * format.bytes;
    const pitch = Math.ceil(row / 256) * 256;
    const buffer = this.device.createBuffer({
      size: pitch * box.h * box.d,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    this.commands().copyTextureToBuffer(
      {
        texture: gpu,
        mipLevel: t.level,
        origin: [box.x, box.y, box.z],
        aspect: format.sample === "depth" ? "depth-only" : "all",
      },
      { buffer, bytesPerRow: pitch, rowsPerImage: box.h },
      [box.w, box.h, box.d],
    );
    this.flush();
    buffer.mapAsync(GPUMapMode.READ).then(
      () => {
        const data = new Uint8Array(buffer.getMappedRange());
        // (All at once, where it lies there as it does here.)
        if (stride === pitch && row === pitch && box.d === 1)
          to.write(data, t.offset);
        else
          for (let z = 0; z < box.d; z++)
            for (let y = 0; y < box.h; y++) {
              const at = (z * box.h + y) * pitch;
              to.write(
                data.subarray(at, at + row),
                t.offset + z * layer + y * stride,
              );
            }
        buffer.unmap();
        buffer.destroy();
        this.arrive(done);
      },
      () => this.arrive(done),
    );
  }

  finished(done: () => void): void {
    this.flush();
    this.device.queue.onSubmittedWorkDone().then(
      () => this.arrive(done),
      () => this.arrive(done),
    );
  }
  /** Something the GPU did is there: whoever waits for it goes on. */
  private arrive(done: () => void): void {
    done();
    this.arrived();
  }

  // -------------------------------------------------------------- the batch

  /** The encoder, outside of any pass. */
  private commands(): GPUCommandEncoder {
    this.endPass();
    return (this.encoder ??= this.device.createCommandEncoder());
  }
  private endPass(): void {
    this.pass?.end();
    this.pass = null;
    this.passFor = "";
  }
  private flush(): void {
    this.endPass();
    if (this.encoder !== null) {
      this.arena.upload();
      this.device.queue.submit([this.encoder.finish()]);
      this.encoder = null;
    }
    this.arena.reset();
    this.groups.clear();
    for (const b of this.spent.splice(0)) b.destroy();
    this.batch++;
  }

  // -------------------------------------------------------------- contexts

  open(): number {
    const n = ++this.numbers;
    const first = new State();
    this.contexts.set(n, { states: new Map([[0, first]]), current: first });
    return n;
  }
  close(context: number): void {
    this.contexts.delete(context);
  }

  execute(context: number, w: Uint32Array, m: Memories): void {
    const c = this.contexts.get(context);
    if (c === undefined || this.lost) return;
    for (let at = 0; at < w.length;) {
      const header = w[at];
      const length = header >>> 16;
      if (at + 1 + length > w.length)
        return this.say("commands that end too early");
      try {
        this.command(
          c,
          header & 0xff,
          (header >>> 8) & 0xff,
          w.subarray(at + 1, at + 1 + length),
          m,
        );
      } catch (e) {
        if (!(e instanceof Unsupported)) throw e;
        this.say(e.message);
      }
      at += 1 + length;
    }
    // (Whoever waits for it to be drawn, or shows it, reads it; it's best begun.)
    this.flush();
  }

  private command(
    c: { states: Map<number, State>; current: State },
    op: number,
    kind: number,
    a: Uint32Array,
    m: Memories,
  ): void {
    const s = c.current;
    /** A resource whoever says this has. */
    const mine = (id: number): Resource => {
      if (m.memory(id) === null)
        throw new Unsupported(`resource ${id} is somebody else's`);
      return this.resource(id);
    };
    switch (op) {
      case 0: // NOP
        return;
      case 1:
        return this.make(s, kind, a, mine);
      case 2:
        return this.bind(s, kind, a[0]);
      case 3:
        s.objects.delete(a[0]);
        return;
      case 4: // SET_VIEWPORT_STATE
        if (a[0] === 0 && a.length >= 7)
          s.viewport = new Float32Array(
            new Uint32Array(a.subarray(1, 7)).buffer,
          );
        return;
      case 5: {
        // SET_FRAMEBUFFER_STATE
        const target = (h: number): Target | null =>
          h === 0 ? null : ((s.objects.get(h) as Target | undefined) ?? null);
        s.depth = target(a[1]);
        s.colors = [...a.subarray(2, 2 + Math.min(a[0], 8))].map(target);
        return;
      }
      case 6: // SET_VERTEX_BUFFERS
        s.vertices = [];
        for (let i = 0; i + 2 < a.length; i += 3)
          s.vertices.push(
            a[i + 2] === 0
              ? null
              : { stride: a[i], offset: a[i + 1], resource: mine(a[i + 2]) },
          );
        return;
      case 7:
        return this.clear(s, a);
      case 8:
        return this.draw(s, a);
      case 9: {
        // RESOURCE_INLINE_WRITE
        const data = new Uint8Array(
          a.buffer,
          a.byteOffset + 44,
          a.length * 4 - 44,
        );
        const from: Memory = {
          read: (out, pos) => {
            const part = data.subarray(pos, pos + out.length);
            out.set(part);
            return part.length;
          },
          write: () => 0,
        };
        mine(a[0]);
        return this.upload(a[0], from, {
          level: a[1],
          stride: a[3],
          layerStride: a[4],
          box: boxOf(a, 5),
          offset: 0,
        });
      }
      case 10: {
        // SET_SAMPLER_VIEWS
        const st = s.stages[a[0]];
        if (st === undefined) return;
        for (let i = 2; i < a.length && a[1] + i - 2 < 32; i++)
          st.views[a[1] + i - 2] =
            (s.objects.get(a[i]) as View | undefined) ?? null;
        return;
      }
      case 11: // SET_INDEX_BUFFER
        s.indices =
          a[0] === 0
            ? null
            : { resource: mine(a[0]), size: a[1], offset: a[2] };
        return;
      case 12: {
        // SET_CONSTANT_BUFFER
        const st = s.stages[a[0]];
        if (st !== undefined && a[1] === 0) st.constants = a.slice(2);
        return;
      }
      case 13:
        s.stencil = [a[0] & 0xff, (a[0] >>> 8) & 0xff];
        return;
      case 14:
        s.blendColor = [...a.subarray(0, 4)].map(asFloat);
        return;
      case 15: // SET_SCISSOR_STATE
        if (a[0] === 0)
          s.scissor = [a[1] & 0xffff, a[1] >>> 16, a[2] & 0xffff, a[2] >>> 16];
        return;
      case 16:
        return this.blit(a, mine);
      case 17: // RESOURCE_COPY_REGION
        return this.copy(
          mine(a[0]),
          a[1],
          [a[2], a[3], a[4]],
          mine(a[5]),
          a[6],
          boxOf(a, 7),
        );
      case 18: {
        // BIND_SAMPLER_STATES
        const st = s.stages[a[0]];
        if (st === undefined) return;
        for (let i = 2; i < a.length && a[1] + i - 2 < 32; i++)
          st.samplers[a[1] + i - 2] =
            (s.objects.get(a[i]) as SamplerState | undefined) ?? null;
        return;
      }
      case 27: {
        // SET_UNIFORM_BUFFER
        const st = s.stages[a[0]];
        if (st === undefined) return;
        if (a[4] === 0) st.buffers.delete(a[1]);
        else
          st.buffers.set(a[1], {
            resource: mine(a[4]),
            offset: a[2],
            length: a[3],
          });
        return;
      }
      case 28: // SET_SUB_CTX
        c.current = c.states.get(a[0]) ?? c.current;
        return;
      case 29:
        if (c.states.size < 1024 && !c.states.has(a[0]))
          c.states.set(a[0], new State());
        return;
      case 30: {
        const gone = c.states.get(a[0]);
        if (a[0] === 0 || gone === undefined) return;
        c.states.delete(a[0]);
        if (c.current === gone) c.current = c.states.get(0)!;
        return;
      }
      case 31: // BIND_SHADER
        if (s.stages[a[1]] !== undefined)
          s.stages[a[1]].program =
            (s.objects.get(a[0]) as Program | undefined) ?? null;
        return;
      case 43: {
        // TRANSFER3D
        const id = a[0];
        mine(id);
        const memory = m.memory(id)!;
        const t: Transfer = {
          level: a[1],
          stride: a[3],
          layerStride: a[4],
          box: boxOf(a, 5),
          offset: a[11],
        };
        if (a[12] === 2) this.download(id, memory, t, m.busy(id));
        else this.upload(id, memory, t);
        return;
      }
      // What there's nothing to do for: a stipple, a sample mask, minimum
      // samples, barriers, the end of transfers, tweaks, markers, and
      // shaders that will be used together.
      case 21: // SET_POLYGON_STIPPLE
      case 22: // SET_CLIP_STATE
      case 23:
      case 32: // SET_TESS_STATE
      case 33:
      case 36:
      case 39:
      case 41:
      case 44:
      case 46:
      case 51:
      case 52:
        return;
    }
    throw new Unsupported(`virgl's command ${op} isn't supported`);
  }

  // -------------------------------------------------------------- objects

  private make(
    s: State,
    kind: number,
    a: Uint32Array,
    mine: (id: number) => Resource,
  ): void {
    const handle = a[0];
    const number = ++this.numbers;
    const put = (o: unknown): void => {
      if (s.objects.size >= 65536) throw new Unsupported("too many objects");
      s.objects.set(handle, o);
    };
    switch (kind) {
      case 1:
        return put({
          number,
          independent: (a[1] & 1) !== 0,
          targets: [...a.subarray(3, 11)],
        } satisfies Blend);
      case 2:
        return put({
          number,
          s0: a[1],
          clipPlanes: a[4] >>> 24,
          units: asFloat(a[6]),
          scale: asFloat(a[7]),
          clamp: asFloat(a[8]),
        } satisfies Rasterizer);
      case 3:
        return put({
          number,
          s0: a[1],
          front: a[2],
          back: a[3],
          alpha: asFloat(a[4]),
        } satisfies DepthStencil);
      case 4: {
        // Its text, which may come in several parts.
        const outputs = a[4];
        const more = (a[2] & 0x80000000) !== 0;
        const text = new TextDecoder().decode(
          new Uint8Array(
            a.slice(5 + (outputs > 0 && !more ? 4 + outputs * 2 : 0)).buffer,
          ),
        );
        if (more) {
          const p = s.objects.get(handle) as Program | undefined;
          if (p === undefined) throw new Unsupported("a shader's second part");
          p.text = p.text.slice(0, a[2] & 0x7fffffff) + text;
          p.shader = null;
          return;
        }
        return put({
          number,
          stage: a[1],
          text,
          shader: null,
        } satisfies Program);
      }
      case 5: {
        const list: Element[] = [];
        for (let i = 1; i + 3 < a.length; i += 4)
          list.push({
            offset: a[i],
            divisor: a[i + 1],
            buffer: a[i + 2],
            format: vertexFormat(a[i + 3]),
          });
        return put({ number, list } satisfies Elements);
      }
      case 6:
        return put(this.view(mine(a[1]), a));
      case 7:
        return put(this.sampler(number, a));
      case 8: {
        const resource = mine(a[1]);
        const format = this.formats.get(a[2]);
        if (resource.texture === null || format === undefined)
          throw new Unsupported(`drawing into the format ${a[2]}`);
        return put({
          resource,
          format,
          level: a[3],
          layer: a[4] & 0xffff,
        } satisfies Target);
      }
    }
    throw new Unsupported(`virgl's object ${kind} isn't supported`);
  }

  private bind(s: State, kind: number, handle: number): void {
    const o = handle === 0 ? null : (s.objects.get(handle) ?? null);
    if (kind === 1) s.blend = o as Blend | null;
    else if (kind === 2) s.rasterizer = o as Rasterizer | null;
    else if (kind === 3) s.depthStencil = o as DepthStencil | null;
    else if (kind === 5) s.elements = o as Elements | null;
    else if (kind === 4 && o !== null) {
      const p = o as Program;
      if (s.stages[p.stage] !== undefined) s.stages[p.stage].program = p;
    }
  }

  private view(r: Resource, a: Uint32Array): View {
    const format = this.formats.get(a[2] & 0xffffff);
    if (r.texture === null || format === undefined)
      throw new Unsupported(`sampling the format ${a[2] & 0xffffff}`);
    const target = a[2] >>> 24 || r.desc.target;
    const first = a[3] & 0xffff;
    const last = Math.min(a[3] >>> 16, r.desc.layers - 1);
    const level = a[4] & 0xff;
    const levels = Math.min((a[4] >>> 8) & 0xff, r.desc.lastLevel) - level + 1;
    const dimension = ((): TextureKind["dimension"] => {
      switch (target) {
        case TEXTURE_3D:
          return "3d";
        case TEXTURE_CUBE:
          return "cube";
        case TEXTURE_CUBE_ARRAY:
          return "cube_array";
        case TEXTURE_1D_ARRAY:
        case TEXTURE_2D_ARRAY:
          return "2d_array";
      }
      return "2d";
    })();
    const layered = dimension !== "2d" && dimension !== "3d";
    const swizzle = [0, 3, 6, 9].map((shift) => {
      const k = (a[5] >>> shift) & 7;
      return k < 4 ? format.swizzle[k] : k;
    });
    return {
      resource: r,
      format,
      kind: { dimension, sample: format.sample, swizzle },
      view: this.viewOf(r, format, {
        dimension: dimension.replace("_", "-") as GPUTextureViewDimension,
        baseMipLevel: level,
        mipLevelCount: Math.max(1, levels),
        baseArrayLayer: dimension === "3d" ? 0 : first,
        arrayLayerCount:
          dimension === "3d"
            ? 1
            : dimension === "cube"
              ? 6
              : layered
                ? last - first + 1
                : 1,
        aspect: format.sample === "depth" ? "depth-only" : "all",
      }),
    };
  }
  private viewOf(
    r: Resource,
    format: Format,
    d: GPUTextureViewDescriptor,
  ): GPUTextureView {
    const t = r.texture!;
    const key = `${format.texture} ${Object.values(d).join(" ")}`;
    let v = t.views.get(key);
    if (v === undefined) {
      // (A depth's view is of the texture's own format, whatever it's called.)
      const own = format.sample === "depth";
      v = t.gpu.createView(own ? d : { ...d, format: format.texture });
      t.views.set(key, v);
    }
    return v;
  }

  private sampler(number: number, a: Uint32Array): SamplerState {
    const s0 = a[1];
    const wrap = (shift: number): GPUAddressMode => {
      const k = (s0 >>> shift) & 7;
      if (k === 3 || k === 7)
        this.say("textures' borders are their edges' colors");
      return k === 0 ? "repeat" : k === 4 ? "mirror-repeat" : "clamp-to-edge";
    };
    const linear = (shift: number): GPUFilterMode =>
      (s0 >>> shift) & 1 ? "linear" : "nearest";
    const mip = (s0 >>> 11) & 3;
    const anisotropy = (s0 >>> 20) & 0x1f;
    const smooth = linear(9) === "linear" && linear(13) === "linear";
    const low = Math.max(0, asFloat(a[3]));
    const d: GPUSamplerDescriptor = {
      addressModeU: wrap(0),
      addressModeV: wrap(3),
      addressModeW: wrap(6),
      minFilter: linear(9),
      magFilter: linear(13),
      mipmapFilter: mip === 1 ? "linear" : "nearest",
      // (Without mipmaps it's always the first.)
      lodMinClamp: mip === 2 ? 0 : low,
      lodMaxClamp: mip === 2 ? 0 : Math.max(low, asFloat(a[4])),
      maxAnisotropy:
        smooth && mip === 1 ? Math.max(1, Math.min(16, anisotropy)) : 1,
    };
    return {
      number,
      plain: this.device.createSampler(d),
      compares: this.device.createSampler({
        ...d,
        maxAnisotropy: 1,
        compare: COMPARE[(s0 >>> 16) & 7],
      }),
    };
  }

  // -------------------------------------------------------------- targets

  private attachment(t: Target): GPUTextureView {
    return this.viewOf(t.resource, t.format, {
      dimension: "2d",
      baseMipLevel: t.level,
      mipLevelCount: 1,
      baseArrayLayer: t.layer,
      arrayLayerCount: 1,
      aspect: "all",
    });
  }
  private size(s: State): { w: number; h: number } | null {
    const t = s.colors.find((c) => c !== null) ?? s.depth;
    if (!t) return null;
    const { width, height } = t.resource.desc;
    return { w: minify(width, t.level), h: minify(height, t.level) };
  }

  /** The pass that draws into what's set, begun if it isn't: with what's cleared, a new one. */
  private begin(s: State, a: Uint32Array | null): GPURenderPassEncoder | null {
    const targets = [...s.colors, s.depth];
    for (const t of targets)
      if (
        t !== null &&
        (t.resource.texture!.gpu.usage & GPUTextureUsage.RENDER_ATTACHMENT) ===
          0
      )
        throw new Unsupported(`drawing into ${t.format.texture}`);
    if (this.size(s) === null) return null;
    const key = targets
      .map((t) =>
        t === null
          ? "-"
          : `${this.numberOf(t.resource)}.${t.level}.${t.layer}.${t.format.texture}`,
      )
      .join(" ");
    if (a === null && this.pass !== null && this.passFor === key)
      return this.pass;
    const encoder = this.commands();
    for (const t of targets) if (t !== null) t.resource.batch = this.batch;
    const colors = s.colors.map((t, i) => {
      if (t === null) return null;
      const cleared = a !== null && (a[0] & (4 << i)) !== 0;
      return {
        view: this.attachment(t),
        loadOp: cleared ? "clear" : "load",
        storeOp: "store",
        ...(cleared ? { clearValue: clearColor(t.format, a!, 1) } : {}),
      } satisfies GPURenderPassColorAttachment;
    });
    let depth: GPURenderPassDepthStencilAttachment | undefined;
    if (s.depth !== null) {
      const f = s.depth.format.texture;
      const clearsDepth = a !== null && (a[0] & 1) !== 0;
      const clearsStencil = a !== null && (a[0] & 2) !== 0;
      depth = { view: this.attachment(s.depth) };
      if (f !== "stencil8") {
        depth.depthLoadOp = clearsDepth ? "clear" : "load";
        depth.depthStoreOp = "store";
        if (clearsDepth)
          depth.depthClearValue = Math.min(
            1,
            Math.max(
              0,
              new Float64Array(new Uint32Array([a![5], a![6]]).buffer)[0],
            ),
          );
      }
      if (/stencil/.test(f)) {
        depth.stencilLoadOp = clearsStencil ? "clear" : "load";
        depth.stencilStoreOp = "store";
        if (clearsStencil) depth.stencilClearValue = a![7] & 0xff;
      }
    }
    this.pass = encoder.beginRenderPass({
      colorAttachments: colors,
      ...(depth === undefined ? {} : { depthStencilAttachment: depth }),
    });
    this.passFor = key;
    return this.pass;
  }
  private readonly resourceNumbers = new WeakMap<Resource, number>();
  private numberOf(r: Resource): number {
    let n = this.resourceNumbers.get(r);
    if (n === undefined) this.resourceNumbers.set(r, (n = ++this.numbers));
    return n;
  }

  private clear(s: State, a: Uint32Array): void {
    if (a.length < 8) return;
    this.begin(s, a);
  }

  // -------------------------------------------------------------- drawing

  private draw(s: State, a: Uint32Array): void {
    const [first, count, mode, indexed, instances, bias, firstInstance] = a;
    const topology = TOPOLOGY[mode];
    const raster = s.rasterizer;
    if (count === 0 || instances === 0 || raster === null) return;
    if (topology === undefined)
      throw new Unsupported(`primitives of the kind ${mode}`);
    const triangles = mode === 4 || mode === 5;
    // (Discarded, or both sides culled.)
    if (raster.s0 & 8 || (triangles && ((raster.s0 >>> 8) & 3) === 3)) return;
    const size = this.size(s);
    if (size === null) return;
    const area = this.area(s, raster, size);
    if (area === null) return;

    const pipeline = this.pipeline(s, raster, topology, indexed !== 0);
    if (pipeline === null) return;

    // What the draw takes has to be there first: what was written since the
    // batch used it ends the batch, and what's made for this draw with it.
    if (indexed !== 0 && s.indices !== null) this.current(s.indices.resource);
    for (const slot of pipeline.slots) {
      const r = s.vertices[slot.buffer]?.resource;
      if (r !== undefined && slot.convert === null) this.current(r);
    }
    for (const [k, st] of s.stages.entries())
      for (const n of pipeline.groups[k].bindings.constants.keys()) {
        const r = st.buffers.get(n)?.resource;
        if (r !== undefined) this.current(r);
      }
    let index: {
      gpu: GPUBuffer;
      format: GPUIndexFormat;
      first: number;
    } | null = null;
    if (indexed !== 0) {
      const ib = s.indices;
      if (ib === null) return;
      this.current(ib.resource);
      const bytes = ib.resource.buffer!.bytes;
      const at = ib.offset + first * ib.size;
      if (ib.size !== 1 && ib.offset % ib.size === 0)
        index = {
          gpu: ib.resource.buffer!.gpu,
          format: ib.size === 2 ? "uint16" : "uint32",
          first: ib.offset / ib.size + first,
        };
      else {
        const wide = new Uint32Array(count);
        for (let i = 0; i < count; i++)
          for (let k = 0; k < ib.size; k++)
            wide[i] |= (bytes[at + i * ib.size + k] ?? 0) << (8 * k);
        index = {
          gpu: this.once(new Uint8Array(wide.buffer), GPUBufferUsage.INDEX),
          format: "uint32",
          first: 0,
        };
      }
      if (at + count * ib.size > bytes.length) return;
    }
    const buffers: { gpu: GPUBuffer; offset: number }[] = [];
    for (const slot of pipeline.slots) {
      const vb = s.vertices[slot.buffer];
      if (!vb || vb.resource.buffer === null)
        throw new Unsupported("an attribute without a buffer");
      if (slot.convert === null) {
        this.current(vb.resource);
        buffers.push({
          gpu: vb.resource.buffer.gpu,
          offset: vb.offset + slot.base,
        });
      } else
        buffers.push({
          gpu: this.converted(
            vb,
            slot.convert,
            slot.convert.divisor > 0 ? firstInstance + instances : 0,
          ),
          offset: 0,
        });
    }
    const groups = [VERTEX, FRAGMENT].map((k) =>
      this.group(s, k, pipeline.groups[k], size),
    );

    const pass = this.begin(s, null);
    if (pass === null) return;
    pass.setPipeline(pipeline.gpu);
    groups.forEach((g, k) => pass.setBindGroup(k, g.group, g.offsets));
    buffers.forEach((b, k) => pass.setVertexBuffer(k, b.gpu, b.offset));
    pass.setViewport(0, 0, size.w, size.h, area.near, area.far);
    pass.setScissorRect(area.x, area.y, area.w, area.h);
    pass.setBlendConstant(this.blendConstant(s));
    pass.setStencilReference(s.stencil[0]);
    if (index !== null) {
      pass.setIndexBuffer(index.gpu, index.format);
      pass.drawIndexed(count, instances, index.first, bias | 0, firstInstance);
    } else pass.draw(count, instances, first, firstInstance);
  }

  /** Where it draws: the viewport and the scissors, of the target, and its depths; null: nowhere. */
  private area(
    s: State,
    raster: Rasterizer,
    size: { w: number; h: number },
  ): {
    x: number;
    y: number;
    w: number;
    h: number;
    near: number;
    far: number;
  } | null {
    const [sx, sy, sz, tx, ty, tz] = s.viewport;
    let x0 = Math.max(0, Math.floor(tx - Math.abs(sx)));
    let y0 = Math.max(0, Math.floor(ty - Math.abs(sy)));
    let x1 = Math.min(size.w, Math.ceil(tx + Math.abs(sx)));
    let y1 = Math.min(size.h, Math.ceil(ty + Math.abs(sy)));
    if (raster.s0 & (1 << 14)) {
      x0 = Math.max(x0, s.scissor[0]);
      y0 = Math.max(y0, s.scissor[1]);
      x1 = Math.min(x1, s.scissor[2]);
      y1 = Math.min(y1, s.scissor[3]);
    }
    if (!(x1 > x0 && y1 > y0)) return null;
    const half = (raster.s0 & 4) !== 0;
    const one = half ? tz : tz - sz;
    const other = tz + sz;
    const unit = (v: number): number => Math.min(1, Math.max(0, v));
    return {
      x: x0,
      y: y0,
      w: x1 - x0,
      h: y1 - y0,
      near: unit(Math.min(one, other)),
      far: unit(Math.max(one, other)),
    };
  }

  private blendConstant(s: State): GPUColorDict {
    const [r, g, b, a] = s.blendColor;
    // (WebGPU has the constant's color only: its alpha, for colors, is that then.)
    const t = s.blend?.targets[0] ?? 0;
    const alpha = [(t >>> 4) & 31, (t >>> 9) & 31].some(
      (f) => f === 0x08 || f === 0x18,
    );
    return alpha ? { r: a, g: a, b: a, a } : { r, g, b, a };
  }

  /** A buffer's in the GPU as it is here, and in the batch. */
  private current(r: Resource): void {
    const b = r.buffer;
    if (b === null) throw new Unsupported("a texture used as a buffer");
    if (b.to > b.from) {
      this.settle(r);
      const from = b.from & ~3;
      const to = Math.min(b.bytes.length, Math.ceil(b.to / 4) * 4);
      this.device.queue.writeBuffer(b.gpu, from, b.bytes, from, to - from);
      b.from = b.bytes.length;
      b.to = 0;
    }
    r.batch = this.batch;
  }
  /** A buffer for this batch only. */
  private once(data: Uint8Array, usage: number): GPUBuffer {
    const gpu = this.device.createBuffer({
      size: Math.max(4, Math.ceil(data.length / 4) * 4),
      usage,
      mappedAtCreation: true,
    });
    new Uint8Array(gpu.getMappedRange()).set(data);
    gpu.unmap();
    this.spent.push(gpu);
    return gpu;
  }
  private converted(
    vb: VertexBuffer,
    e: Element,
    instances: number,
  ): GPUBuffer {
    const b = vb.resource.buffer!;
    const f = e.format!;
    const at = vb.offset + e.offset;
    const there =
      vb.stride === 0
        ? 1
        : Math.max(
            0,
            Math.floor((vb.resource.desc.width - at - f.bytes) / vb.stride) + 1,
          );
    const count =
      e.divisor > 0 ? instances : vb.stride === 0 ? 1 : Math.max(1, there);
    const key = `${at} ${vb.stride} ${e.divisor} ${f.type}${f.bits}${f.components}${f.direct}`;
    const had = b.made.get(key);
    if (had !== undefined && had.version === b.version && had.count >= count)
      return had.gpu;
    // (The batch may use what was made before.)
    if (had !== undefined) this.spent.push(had.gpu);
    const data = convertVertices(
      b.bytes,
      at,
      vb.stride,
      count,
      Math.max(1, e.divisor),
      f,
    );
    const gpu = this.device.createBuffer({
      size: data.length,
      usage: GPUBufferUsage.VERTEX,
      mappedAtCreation: true,
    });
    new Uint8Array(gpu.getMappedRange()).set(data);
    gpu.unmap();
    b.made.set(key, { version: b.version, gpu, count });
    return gpu;
  }

  // -------------------------------------------------------------- bindings

  private group(
    s: State,
    k: number,
    l: Layout,
    size: { w: number; h: number },
  ): { group: GPUBindGroup; offsets: number[] } {
    const st = s.stages[k];
    const offsets = [this.arena.put(this.driverData(s, size))];
    const key: (string | number)[] = [l.key, this.arena.number];
    const entries: GPUBindGroupEntry[] = [
      {
        binding: DRIVER,
        resource: { buffer: this.arena.buffer, size: DRIVER_BYTES },
      },
    ];
    for (const [n, count] of l.bindings.constants) {
      const bytes = count * 16;
      const bound = st.buffers.get(n);
      const binding = CONSTANTS + n;
      if (n === 0 && bound === undefined) {
        const data = new Uint8Array(bytes);
        const c = st.constants;
        data.set(
          new Uint8Array(c.buffer, c.byteOffset, Math.min(bytes, c.byteLength)),
        );
        offsets.push(this.arena.put(data));
        // (It may have gone on in another buffer.)
        key.push(this.arena.number);
        entries.push({
          binding,
          resource: { buffer: this.arena.buffer, size: bytes },
        });
        continue;
      }
      if (n === 0) offsets.push(0);
      const b = bound?.resource.buffer;
      if (
        b &&
        bound!.offset % 256 === 0 &&
        bound!.offset + bytes <= b.gpu.size
      ) {
        this.current(bound!.resource);
        key.push(this.numberOf(bound!.resource), bound!.offset);
        entries.push({
          binding,
          resource: { buffer: b.gpu, offset: bound!.offset, size: bytes },
        });
      } else {
        // Shorter than what the shader declares (or nothing): zeros follow.
        const data = new Uint8Array(bytes);
        if (b)
          data.set(
            b.bytes.subarray(
              bound!.offset,
              bound!.offset + Math.min(bytes, bound!.length),
            ),
          );
        const buffer = this.once(data, GPUBufferUsage.UNIFORM);
        key.push(`once ${++this.numbers}`);
        entries.push({ binding, resource: { buffer } });
      }
    }
    // (The first's is of the arena as it is when all has been put there.)
    (entries[0].resource as GPUBufferBinding).buffer = this.arena.bufferOf(
      offsets[0],
    );
    for (const [n, { kind, compares }] of l.bindings.textures) {
      const v = st.views[n] ?? null;
      const sampler = st.samplers[n] ?? null;
      if (v !== null) v.resource.batch = this.batch;
      const of = v?.view ?? this.empty(kind);
      key.push(
        v === null ? "none" : this.viewNumber(v.view),
        sampler === null ? "none" : sampler.number,
      );
      entries.push(
        { binding: TEXTURES + n, resource: of },
        {
          binding: SAMPLERS + n,
          resource: compares
            ? (sampler?.compares ?? this.comparing)
            : (sampler?.plain ?? this.plain),
        },
      );
    }
    const name = key.join(" ");
    let group = this.groups.get(name);
    if (group === undefined) {
      group = this.device.createBindGroup({ layout: l.layout, entries });
      this.groups.set(name, group);
    }
    return { group, offsets: offsets.map((o) => o % MIB) };
  }
  private readonly viewNumbers = new WeakMap<GPUTextureView, number>();
  private viewNumber(v: GPUTextureView): number {
    let n = this.viewNumbers.get(v);
    if (n === undefined) this.viewNumbers.set(v, (n = ++this.numbers));
    return n;
  }

  /** What tgsi.ts's Driver has. */
  private driverData(s: State, size: { w: number; h: number }): Uint8Array {
    const out = new Float32Array(DRIVER_BYTES / 4);
    const [sx, sy, sz, tx, ty] = s.viewport;
    // From the viewport's coordinates to the whole target's, whose first row is at y = 1.
    out[0] = (2 * sx) / size.w;
    out[1] = (-2 * sy) / size.h;
    out[2] = (2 * tx) / size.w - 1;
    out[3] = 1 - (2 * ty) / size.h;
    const half = ((s.rasterizer?.s0 ?? 0) & 4) !== 0;
    const back = sz < 0;
    // To 0 to w, the other way round where the far end is nearer.
    out[4] = (half ? 1 : 0.5) * (back ? -1 : 1);
    out[5] = half ? (back ? 1 : 0) : 0.5;
    out[6] = s.depthStencil?.alpha ?? 0;
    return new Uint8Array(out.buffer);
  }

  /** Something to sample where a program set nothing: it's zero. */
  private empty(kind: TextureKind): GPUTextureView {
    const key = `${kind.dimension} ${kind.sample}`;
    let v = this.nothing.get(key);
    if (v !== undefined) return v;
    const solid = kind.dimension === "3d";
    const layers = kind.dimension.startsWith("cube") ? 6 : 1;
    const format = {
      f32: "rgba8unorm",
      i32: "rgba8sint",
      u32: "rgba8uint",
      depth: "depth16unorm",
    }[kind.sample] as GPUTextureFormat;
    v = this.device
      .createTexture({
        size: [1, 1, layers],
        dimension: solid ? "3d" : "2d",
        format,
        usage: GPUTextureUsage.TEXTURE_BINDING,
      })
      .createView({
        dimension: kind.dimension.replace("_", "-") as GPUTextureViewDimension,
      });
    this.nothing.set(key, v);
    return v;
  }

  // -------------------------------------------------------------- pipelines

  private pipeline(
    s: State,
    raster: Rasterizer,
    topology: GPUPrimitiveTopology,
    indexed: boolean,
  ): Pipeline | null {
    const [vs, fs] = s.stages.map((x) => x.program);
    if (!vs || !fs || s.elements === null) return null;
    const strip = topology.endsWith("strip");
    const views = s.stages.map((st) =>
      st.views
        .map((v) =>
          v
            ? `${v.kind.dimension}${v.kind.sample}${v.kind.swizzle.join("")}${v.format.filters}`
            : "-",
        )
        .join(),
    );
    const key = [
      vs.number,
      vs.text.length,
      fs.number,
      fs.text.length,
      s.blend?.number,
      s.depthStencil?.number,
      raster.number,
      s.elements.number,
      topology,
      strip && indexed ? s.indices?.size : "",
      s.vertices.map((v) => (v ? `${v.stride}/${v.offset % 4}` : "-")).join(),
      s.colors
        .map((c) => (c ? `${c.format.texture}${c.format.opaque}` : "-"))
        .join(),
      s.depth?.format.texture,
      ...views,
    ].join("|");
    const had = this.pipelines.get(key);
    if (had !== undefined) return had;
    // (Until it's known to be possible, it isn't.)
    this.pipelines.set(key, null);
    const p = this.compile(s, vs, fs, raster, topology, indexed);
    this.pipelines.set(key, p);
    return p;
  }

  private compile(
    s: State,
    vs: Program,
    fs: Program,
    raster: Rasterizer,
    topology: GPUPrimitiveTopology,
    indexed: boolean,
  ): Pipeline {
    vs.shader ??= parse(vs.text);
    fs.shader ??= parse(fs.text);
    const flat = (raster.s0 & 1) !== 0;
    const dsa = s.depthStencil;
    const { slots, layouts } = this.slots(s);
    const kinds = (st: Stage): (TextureKind | null)[] =>
      Array.from(st.views, (v) => v?.kind ?? null);
    const vertex = vertexShader(vs.shader, {
      attributes: s.elements!.list.map((e) => e.format?.kind ?? "f"),
      varyings: varyings(fs.shader, flat),
      textures: kinds(s.stages[VERTEX]),
    });
    const fragment = fragmentShader(fs.shader, {
      targets: s.colors.map((c) =>
        c === null ? null : (c.format.sample as "f32" | "i32" | "u32"),
      ),
      flat,
      alphaTest: dsa && dsa.s0 & 0x100 ? (dsa.s0 >>> 9) & 7 : 7,
      textures: kinds(s.stages[FRAGMENT]),
      clipPlanes: raster.clipPlanes,
    });
    const groups: [Layout, Layout] = [
      this.layout(vertex, GPUShaderStage.VERTEX, s.stages[VERTEX]),
      this.layout(fragment, GPUShaderStage.FRAGMENT, s.stages[FRAGMENT]),
    ];
    const strip = topology.endsWith("strip");
    const triangles = topology.startsWith("triangle");
    const cull = (raster.s0 >>> 8) & 3;
    const gpu = this.device.createRenderPipeline({
      layout: this.device.createPipelineLayout({
        bindGroupLayouts: groups.map((g) => g.layout),
      }),
      vertex: { module: this.module(vertex), buffers: layouts },
      fragment: {
        module: this.module(fragment),
        targets: s.colors.map((c, i) => this.colorState(s.blend, c, i)),
      },
      primitive: {
        topology,
        frontFace: raster.s0 & (1 << 15) ? "ccw" : "cw",
        cullMode:
          !triangles || cull === 0 ? "none" : cull === 1 ? "front" : "back",
        ...(strip && indexed
          ? {
              stripIndexFormat:
                s.indices?.size === 2 && s.indices.offset % 2 === 0
                  ? "uint16"
                  : "uint32",
            }
          : {}),
        ...((raster.s0 & 2) === 0 &&
        this.device.features.has("depth-clip-control")
          ? { unclippedDepth: true }
          : {}),
      },
      ...(s.depth === null
        ? {}
        : { depthStencil: this.depthState(s.depth, dsa, raster, triangles) }),
    });
    return { gpu, groups, slots };
  }
  private module(c: Compiled): GPUShaderModule {
    let m = this.modules.get(c.code);
    if (m === undefined)
      this.modules.set(
        c.code,
        (m = this.device.createShaderModule({ code: c.code })),
      );
    return m;
  }

  private layout(c: Compiled, visibility: number, st: Stage): Layout {
    const { constants, textures } = c.bindings;
    const smooth = (n: number): boolean => st.views[n]?.format.filters ?? true;
    const key = [
      visibility,
      [...constants].join(";"),
      [...textures].map(
        ([n, t]) =>
          `${n}${t.kind.dimension}${t.kind.sample}${t.compares}${smooth(n)}`,
      ),
    ].join("|");
    let l = this.layouts.get(key);
    if (l !== undefined) return l;
    const entries: GPUBindGroupLayoutEntry[] = [
      {
        binding: DRIVER,
        visibility,
        buffer: { hasDynamicOffset: true, minBindingSize: DRIVER_BYTES },
      },
    ];
    for (const [n, count] of constants)
      entries.push({
        binding: CONSTANTS + n,
        visibility,
        buffer: { hasDynamicOffset: n === 0, minBindingSize: count * 16 },
      });
    for (const [n, { kind, compares }] of textures)
      entries.push(
        {
          binding: TEXTURES + n,
          visibility,
          texture: {
            sampleType:
              kind.sample === "depth"
                ? "depth"
                : kind.sample === "i32"
                  ? "sint"
                  : kind.sample === "u32"
                    ? "uint"
                    : smooth(n)
                      ? "float"
                      : "unfilterable-float",
            viewDimension: kind.dimension.replace(
              "_",
              "-",
            ) as GPUTextureViewDimension,
          },
        },
        {
          binding: SAMPLERS + n,
          visibility,
          sampler: {
            type: compares
              ? "comparison"
              : kind.sample === "f32" && smooth(n)
                ? "filtering"
                : "non-filtering",
          },
        },
      );
    l = {
      layout: this.device.createBindGroupLayout({ entries }),
      bindings: c.bindings,
      key: `${this.layouts.size}`,
    };
    this.layouts.set(key, l);
    return l;
  }

  /** Vertex buffers as WebGPU has them: attributes that lie together in one, and those it can't fetch apart, made into what it can. */
  private slots(s: State): {
    slots: Slot[];
    layouts: GPUVertexBufferLayout[];
  } {
    const slots: Slot[] = [];
    const layouts: (GPUVertexBufferLayout & {
      attributes: GPUVertexAttribute[];
    })[] = [];
    s.elements!.list.forEach((e, shaderLocation) => {
      const vb = s.vertices[e.buffer];
      const f = e.format;
      if (f === null) throw new Unsupported("a vertex format");
      const stepMode = e.divisor > 0 ? "instance" : "vertex";
      const stride = vb?.stride ?? 0;
      const align = Math.min(4, f.bytes);
      const fits =
        f.direct !== null &&
        e.divisor <= 1 &&
        stride % 4 === 0 &&
        (vb?.offset ?? 0) % 4 === 0 &&
        e.offset % align === 0 &&
        stride <= this.device.limits.maxVertexBufferArrayStride &&
        (stride === 0 || stride >= f.bytes);
      if (!fits) {
        const word = {
          f: "float32x4",
          i: "sint32x4",
          u: "uint32x4",
          s: "sint32x4",
          n: "uint32x4",
          x: "sint32x4",
        }[f.kind] as GPUVertexFormat;
        slots.push({ buffer: e.buffer, base: 0, convert: e });
        layouts.push({
          arrayStride: stride === 0 && e.divisor === 0 ? 0 : 16,
          stepMode,
          attributes: [{ format: word, offset: 0, shaderLocation }],
        });
        return;
      }
      const inside = (offset: number): boolean =>
        offset >= 0 && offset + f.bytes <= (stride === 0 ? 2048 : stride);
      const at = slots.findIndex(
        (x, i) =>
          x.convert === null &&
          x.buffer === e.buffer &&
          layouts[i].stepMode === stepMode &&
          inside(e.offset - x.base),
      );
      if (at >= 0)
        layouts[at].attributes.push({
          format: f.direct!,
          offset: e.offset - slots[at].base,
          shaderLocation,
        });
      else {
        const base = inside(e.offset) ? 0 : e.offset & ~3;
        slots.push({ buffer: e.buffer, base, convert: null });
        layouts.push({
          arrayStride: stride,
          stepMode,
          attributes: [
            { format: f.direct!, offset: e.offset - base, shaderLocation },
          ],
        });
      }
    });
    if (slots.length > this.device.limits.maxVertexBuffers)
      throw new Unsupported(`${slots.length} vertex buffers`);
    return { slots, layouts };
  }

  private colorState(
    blend: Blend | null,
    c: Target | null,
    i: number,
  ): GPUColorTargetState | null {
    if (c === null) return null;
    const t = blend?.targets[blend.independent ? i : 0] ?? 0xf << 27;
    let writeMask = (t >>> 27) & 0xf;
    // (What has no alpha is opaque for good.)
    if (c.format.opaque) writeMask &= 7;
    const out: GPUColorTargetState = { format: c.format.texture, writeMask };
    if ((t & 1) === 0 || !c.format.blends) return out;
    const part = (
      op: number,
      src: number,
      dst: number,
      alpha: boolean,
    ): GPUBlendComponent => {
      const operation = BLEND[op] ?? "add";
      if (operation === "min" || operation === "max")
        return { operation, srcFactor: "one", dstFactor: "one" };
      const factor = (f: number): GPUBlendFactor => {
        let g = FACTORS.get(f);
        if (g === undefined)
          throw new Unsupported(`blending by the factor ${f}`);
        if (c.format.opaque) {
          if (g === "dst-alpha") g = "one";
          else if (g === "one-minus-dst-alpha" || g === "src-alpha-saturated")
            g = "zero";
        }
        // (Of an alpha, a color's factor is the alpha's.)
        if (alpha && g === "src-alpha-saturated") g = "one";
        return g;
      };
      return { operation, srcFactor: factor(src), dstFactor: factor(dst) };
    };
    out.blend = {
      color: part((t >>> 1) & 7, (t >>> 4) & 31, (t >>> 9) & 31, false),
      alpha: part((t >>> 14) & 7, (t >>> 17) & 31, (t >>> 22) & 31, true),
    };
    return out;
  }

  private depthState(
    t: Target,
    dsa: DepthStencil | null,
    raster: Rasterizer,
    triangles: boolean,
  ): GPUDepthStencilState {
    const s0 = dsa?.s0 ?? 0;
    const tests = (s0 & 1) !== 0;
    const out: GPUDepthStencilState = {
      format: t.format.texture,
      depthWriteEnabled: tests && (s0 & 2) !== 0,
      depthCompare: tests ? COMPARE[(s0 >>> 2) & 7] : "always",
    };
    if (/stencil/.test(t.format.texture) && dsa !== null && dsa.front & 1) {
      const face = (w: number): GPUStencilFaceState => ({
        compare: COMPARE[(w >>> 1) & 7],
        failOp: STENCIL[(w >>> 4) & 7],
        passOp: STENCIL[(w >>> 7) & 7],
        depthFailOp: STENCIL[(w >>> 10) & 7],
      });
      out.stencilFront = face(dsa.front);
      out.stencilBack = face(dsa.back & 1 ? dsa.back : dsa.front);
      out.stencilReadMask = (dsa.front >>> 13) & 0xff;
      out.stencilWriteMask = (dsa.front >>> 21) & 0xff;
    }
    if (triangles && raster.s0 & (1 << 20)) {
      out.depthBias = Math.round(raster.units);
      out.depthBiasSlopeScale = raster.scale;
      out.depthBiasClamp = raster.clamp;
    }
    return out;
  }

  // -------------------------------------------------------------- copies

  private copy(
    dst: Resource,
    dstLevel: number,
    to: [number, number, number],
    src: Resource,
    srcLevel: number,
    b: Box,
  ): void {
    if (dst.buffer !== null && src.buffer !== null) {
      const n = Math.min(b.w, src.desc.width - b.x, dst.desc.width - to[0]);
      if (n <= 0) return;
      dst.buffer.bytes.set(src.buffer.bytes.slice(b.x, b.x + n), to[0]);
      return this.written(dst, to[0], n);
    }
    if (dst.texture === null || src.texture === null)
      throw new Unsupported("copying between a buffer and a texture");
    if (
      !this.holds(src, srcLevel, b) ||
      !this.holds(dst, dstLevel, { ...b, x: to[0], y: to[1], z: to[2] })
    )
      return;
    const plain = (f: GPUTextureFormat): string => f.replace("-srgb", "");
    if (plain(dst.texture.gpu.format) !== plain(src.texture.gpu.format))
      throw new Unsupported(
        `copying ${src.texture.gpu.format} to ${dst.texture.gpu.format}`,
      );
    // (Within one, WebGPU copies only from one level or layer to another.)
    if (dst === src && dstLevel === srcLevel && to[2] === b.z) {
      const t = this.device.createTexture({
        size: [b.w, b.h, b.d],
        format: src.texture.gpu.format,
        dimension: src.texture.gpu.dimension,
        usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
      });
      const e = this.commands();
      const size = [b.w, b.h, b.d];
      e.copyTextureToTexture(
        {
          texture: src.texture.gpu,
          mipLevel: srcLevel,
          origin: [b.x, b.y, b.z],
        },
        { texture: t },
        size,
      );
      e.copyTextureToTexture(
        { texture: t },
        { texture: dst.texture.gpu, mipLevel: dstLevel, origin: to },
        size,
      );
    } else
      this.commands().copyTextureToTexture(
        {
          texture: src.texture.gpu,
          mipLevel: srcLevel,
          origin: [b.x, b.y, b.z],
        },
        { texture: dst.texture.gpu, mipLevel: dstLevel, origin: to },
        [b.w, b.h, b.d],
      );
    src.batch = dst.batch = this.batch;
  }

  private blit(a: Uint32Array, mine: (id: number) => Resource): void {
    const s0 = a[0];
    const dst = mine(a[3]);
    const src = mine(a[12]);
    const signed = (i: number): number => a[i] | 0;
    const to = {
      x: signed(6),
      y: signed(7),
      z: a[8],
      w: signed(9),
      h: signed(10),
      d: signed(11),
    };
    const from = {
      x: signed(15),
      y: signed(16),
      z: a[17],
      w: signed(18),
      h: signed(19),
      d: signed(20),
    };
    if (dst.texture === null || src.texture === null)
      throw new Unsupported("a blit of a buffer");
    const scissored = (s0 & (1 << 10)) !== 0;
    const whole =
      to.w === from.w &&
      to.h === from.h &&
      to.d === from.d &&
      to.w > 0 &&
      to.h > 0;
    const df = this.formats.get(a[5]);
    const sf = this.formats.get(a[14]);
    if (df === undefined || sf === undefined)
      throw new Unsupported("a blit of a format");
    if (
      whole &&
      !scissored &&
      dst.texture.gpu.format === src.texture.gpu.format &&
      df.texture === sf.texture &&
      df.opaque === sf.opaque
    )
      return this.copy(dst, a[4], [to.x, to.y, to.z], src, a[13], from);
    if (df.sample !== "f32" || sf.sample !== "f32" || !df.render)
      throw new Unsupported(`a scaled blit of ${sf.texture} to ${df.texture}`);
    if (dst.desc.target === TEXTURE_3D || src.desc.target === TEXTURE_3D)
      throw new Unsupported("a scaled blit of a 3D texture");
    for (let z = 0; z < Math.min(Math.abs(to.d), Math.abs(from.d)); z++) {
      const one = {
        dimension: "2d",
        mipLevelCount: 1,
        arrayLayerCount: 1,
        aspect: "all",
      } as const;
      const source = this.viewOf(src, sf, {
        ...one,
        baseMipLevel: a[13],
        baseArrayLayer: from.z + z,
      });
      const target = this.viewOf(dst, df, {
        ...one,
        baseMipLevel: a[4],
        baseArrayLayer: to.z + z,
      });
      this.blitter.run(this.commands(), {
        source,
        target,
        format: df.texture,
        mask: s0 & 0xf & (df.opaque ? 7 : 15),
        smooth: ((s0 >>> 8) & 3) === 1 && sf.filters,
        filters: sf.filters,
        opaque: sf.opaque,
        size: [minify(dst.desc.width, a[4]), minify(dst.desc.height, a[4])],
        from: [
          from.x / minify(src.desc.width, a[13]),
          from.y / minify(src.desc.height, a[13]),
          from.w / minify(src.desc.width, a[13]),
          from.h / minify(src.desc.height, a[13]),
        ],
        to,
        scissor: scissored
          ? [a[1] & 0xffff, a[1] >>> 16, a[2] & 0xffff, a[2] >>> 16]
          : null,
        once: (data) => this.once(data, GPUBufferUsage.UNIFORM),
      });
    }
    src.batch = dst.batch = this.batch;
  }
}

const boxOf = (a: Uint32Array, i: number): Box => ({
  x: a[i],
  y: a[i + 1],
  z: a[i + 2],
  w: a[i + 3],
  h: a[i + 4],
  d: a[i + 5],
});

/** Four numbers of a command as a target of that format takes them. */
function clearColor(f: Format, a: Uint32Array, at: number): GPUColorDict {
  const v = [...a.subarray(at, at + 4)].map((bits) =>
    f.sample === "u32" ? bits : f.sample === "i32" ? bits | 0 : asFloat(bits),
  );
  return { r: v[0], g: v[1], b: v[2], a: f.opaque ? 1 : v[3] };
}

// ---------------------------------------------------------------- constants

/** Where a batch's constants go: written here, and uploaded together before it's submitted. */
class Arena {
  private readonly chunks: { gpu: GPUBuffer; bytes: Uint8Array }[] = [];
  private chunk = 0;
  private used = 0;
  constructor(private readonly device: GPUDevice) {}

  /** Of the chunk that's being filled. */
  get number(): number {
    return this.chunk;
  }
  get buffer(): GPUBuffer {
    return this.at(this.chunk).gpu;
  }
  bufferOf(offset: number): GPUBuffer {
    return this.at(Math.floor(offset / MIB)).gpu;
  }
  private at(k: number): { gpu: GPUBuffer; bytes: Uint8Array } {
    return (this.chunks[k] ??= {
      gpu: this.device.createBuffer({
        size: MIB,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      }),
      bytes: new Uint8Array(MIB),
    });
  }
  /** Its place: the chunk's, in whole ones, and that in it. */
  put(data: Uint8Array): number {
    if (this.used + data.length > MIB) {
      this.chunk++;
      this.used = 0;
    }
    const { bytes } = this.at(this.chunk);
    const at = this.used;
    bytes.set(data, at);
    this.used += Math.ceil(data.length / SLOT) * SLOT;
    return this.chunk * MIB + at;
  }
  upload(): void {
    for (let k = 0; k <= this.chunk && k < this.chunks.length; k++) {
      const n = k < this.chunk ? MIB : this.used;
      const { gpu, bytes } = this.chunks[k];
      if (n > 0) this.device.queue.writeBuffer(gpu, 0, bytes, 0, n);
    }
  }
  reset(): void {
    this.chunk = 0;
    this.used = 0;
  }
}

// ---------------------------------------------------------------- blits

const BLIT = `
struct Blit { source: vec4f, place: vec4f, opaque: vec4f }
@group(0) @binding(0) var<uniform> b: Blit;
@group(0) @binding(1) var t: texture_2d<f32>;
@group(0) @binding(2) var s: sampler;
struct Out { @builtin(position) place: vec4f, @location(0) at: vec2f }
@vertex fn corner(@builtin(vertex_index) i: u32) -> Out {
  let c = vec2f(f32(i & 1u), f32(i >> 1u));
  return Out(vec4f(b.place.xy + c * b.place.zw, 0, 1), b.source.xy + c * b.source.zw);
}
@fragment fn copy(v: Out) -> @location(0) vec4f {
  let c = textureSampleLevel(t, s, v.at, 0.0);
  return vec4f(c.rgb, max(c.a, b.opaque.x));
}`;

type BlitOptions = {
  source: GPUTextureView;
  target: GPUTextureView;
  format: GPUTextureFormat;
  mask: number;
  smooth: boolean;
  filters: boolean;
  opaque: boolean;
  size: [number, number];
  /** Of the source's level, 0 to 1: where it begins, and how big it is. */
  from: [number, number, number, number];
  to: Box;
  scissor: number[] | null;
  once(data: Uint8Array): GPUBuffer;
};

class Blitter {
  private readonly pipelines = new Map<string, GPURenderPipeline>();
  private readonly samplers: Record<"nearest" | "linear", GPUSampler>;
  private module: GPUShaderModule | null = null;
  constructor(private readonly device: GPUDevice) {
    const of = (f: GPUFilterMode): GPUSampler =>
      device.createSampler({ minFilter: f, magFilter: f });
    this.samplers = { nearest: of("nearest"), linear: of("linear") };
  }

  run(e: GPUCommandEncoder, o: BlitOptions): void {
    const key = `${o.format} ${o.mask} ${o.filters}`;
    let p = this.pipelines.get(key);
    if (p === undefined) {
      const module = (this.module ??= this.device.createShaderModule({
        code: BLIT,
      }));
      const visibility = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
      p = this.device.createRenderPipeline({
        layout: this.device.createPipelineLayout({
          bindGroupLayouts: [
            this.device.createBindGroupLayout({
              entries: [
                { binding: 0, visibility, buffer: {} },
                {
                  binding: 1,
                  visibility,
                  texture: {
                    sampleType: o.filters ? "float" : "unfilterable-float",
                  },
                },
                {
                  binding: 2,
                  visibility,
                  sampler: {
                    type: o.filters ? "filtering" : "non-filtering",
                  },
                },
              ],
            }),
          ],
        }),
        vertex: { module },
        fragment: {
          module,
          targets: [{ format: o.format, writeMask: o.mask }],
        },
        primitive: { topology: "triangle-strip" },
      });
      this.pipelines.set(key, p);
    }
    const [w, h] = o.size;
    const constants = new Float32Array([
      ...o.from,
      (o.to.x / w) * 2 - 1,
      1 - (o.to.y / h) * 2,
      (o.to.w / w) * 2,
      (-o.to.h / h) * 2,
      o.opaque ? 1 : 0,
      0,
      0,
      0,
    ]);
    const pass = e.beginRenderPass({
      colorAttachments: [{ view: o.target, loadOp: "load", storeOp: "store" }],
    });
    pass.setPipeline(p);
    pass.setBindGroup(
      0,
      this.device.createBindGroup({
        layout: p.getBindGroupLayout(0),
        entries: [
          {
            binding: 0,
            resource: { buffer: o.once(new Uint8Array(constants.buffer)) },
          },
          { binding: 1, resource: o.source },
          {
            binding: 2,
            resource: this.samplers[o.smooth ? "linear" : "nearest"],
          },
        ],
      }),
    );
    if (o.scissor !== null) {
      const [x0, y0] = [Math.min(o.scissor[0], w), Math.min(o.scissor[1], h)];
      const [x1, y1] = [Math.min(o.scissor[2], w), Math.min(o.scissor[3], h)];
      pass.setScissorRect(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
    }
    pass.draw(4);
    pass.end();
  }
}

// ---------------------------------------------------------------- what it can

/** struct virgl_caps_v2, as Mesa asks it: what isn't written is zero, which is that it can't. */
function capabilities(
  device: GPUDevice,
  name: string,
  formats: Map<number, Format>,
): Uint8Array {
  const { limits } = device;
  const w: number[] = [];
  const put = (...v: number[]): void => void w.push(...v.map((x) => x >>> 0));
  const floats = (...v: number[]): void => {
    for (const x of v) {
      float[0] = x;
      w.push(word[0]);
    }
  };
  const none = (n: number): void => put(...new Array<number>(n).fill(0));
  const mask = (numbers: Iterable<number>): void => {
    const bits = new Array<number>(16).fill(0);
    for (const n of numbers) bits[n >>> 5] |= 1 << (n & 31);
    put(...bits);
  };
  const those = (f: (x: Format) => boolean): number[] =>
    [...formats].filter(([, x]) => f(x)).map(([n]) => n);
  const attributes = Math.min(16, limits.maxVertexAttributes);
  const constants = Math.min(65536, limits.maxUniformBufferBindingSize);

  // Version 1.
  put(2);
  mask(formats.keys());
  mask(those((x) => x.render && x.sample !== "depth"));
  mask(those((x) => x.sample === "depth"));
  mask(vertexFormats());
  // Blending of each target apart; instances, and attributes of them; fragments'
  // coordinates; cube maps without seams; uniform buffers.
  const set = [0, 1, 7, 8, 9, 10, 15, 18];
  if (device.features.has("depth-clip-control")) set.push(16);
  put(set.reduce((b, k) => b | (1 << k), 0));
  put(130); // GLSL's version
  put(Math.min(256, limits.maxTextureArrayLayers));
  put(0); // transform feedback's buffers
  put(0); // targets blended with two sources
  put(Math.min(8, limits.maxColorAttachments));
  put(0); // samples
  put(PRIMITIVES);
  put(0); // buffer textures' size
  put(Math.min(12, limits.maxUniformBuffersPerShaderStage - 1));
  put(1); // viewports
  put(0); // components gathered

  // Version 2.
  floats(1, 1, 1, 1, 1, 1, 1, 1, 0); // points, lines, and levels' bias
  none(2); // geometry shaders
  put(Math.min(16, limits.maxInterStageShaderVariables));
  put(attributes);
  none(1);
  put(-8, 7, 0, 0); // texels' offsets
  put(0, 256, 0); // alignment of buffers' offsets
  put((1 << 17) | (1 << 18) | (1 << 27)); // transfers among commands, targets of several formats, depth from 0
  none(8);
  put(Math.min(2048, limits.maxVertexBufferArrayStride));
  none(5); // storage buffers and images
  none(2 + 3 + 3); // compute
  put(limits.maxTextureDimension2D);
  put(limits.maxTextureDimension3D);
  put(limits.maxTextureDimension2D);
  none(1 + 6 + 6 + 2);
  put(13); // which of these Mesa may look at
  mask(those((x) => !x.sealed));
  mask(those((x) => x.render && x.sample === "f32"));
  none(2);
  const text = new Uint8Array(64);
  text.set(new TextEncoder().encode(`WebGPU, ${name}`).subarray(0, 63));
  put(...new Uint32Array(text.buffer));
  floats(16); // anisotropy
  put(Math.min(16, limits.maxSampledTexturesPerShaderStage));
  none(16);
  put(...new Array<number>(6).fill(constants));
  none(1 + 32 * 4);
  put(constants);
  none(2 + 6);
  return new Uint8Array(new Uint32Array(w).buffer);
}
