// The HAL of @/gfx (device.ts): what a GPU draws of what a DeviceContext
// (context.ts) recorded, whatever GPU that is: it's told by the part of
// WebGPU that gpu.ts has, which on the web is the browser's
// (platform/web/webgpu.ts) and natively is made of virgl's commands
// (virgl/device.ts). A frame is rendered into a texture, with four samples a
// pixel, and what comes of them is put into the surface it's for, which the
// desktop composites as it does everything: its pixels (bgra8unorm) are the
// desktop's. Only what a frame may have changed is copied. The texture and
// its depth stay, for frames drawn onto them.
import type { Surface } from "@/fb";
import { COLOR, FLAT_STRIDE, LIGHT } from "./context";
import type { DeviceContext, Mesh, Texture } from "./context";
import type { AdapterDesc, Device, PresentResult } from "./device";
import { GPUBufferUsage, GPUShaderStage, GPUTextureUsage } from "./gpu";
import type {
  GPUBindGroup,
  GPUBindGroupLayout,
  GPUBuffer,
  GPUColorTargetState,
  GPUDevice,
  GPUQuerySet,
  GPURenderPipeline,
  GPUSampler,
  GPUTexture,
  GPUTextureFormat,
  Readback,
} from "./gpu";
import type { CapsuleRays } from "./hal-rays";
import type { TriangleRays } from "./hal-triangles";
import type { PixelTexture } from "./triangles";

/** The pixels a frame's are. */
export const FORMAT = "bgra8unorm";
const DEPTH = "depth32float";
export const SAMPLES = 4;

/** Bytes between two commands' constants: what every device can be told to begin at. */
const SLOT = 256;

// Flat triangles have the size of the target where a mesh has its color.
const SHADER = `
struct Constants {
  transform: mat4x4f,
  light: vec4f,
  halfway: vec4f,
  color: vec4f,
}
@group(0) @binding(0) var<uniform> c: Constants;

struct Vertex {
  @builtin(position) place: vec4f,
  @location(0) @interpolate(linear) color: vec4f,
}

@vertex fn lit(@location(0) place: vec3f, @location(1) normal: vec3f) -> Vertex {
  let diffuse = max(0.0, dot(normal, c.light.xyz));
  let near = max(0.0, dot(normal, c.halfway.xyz));
  var shine = 0.0;
  if (diffuse > 0.0 && near > 0.0) {
    shine = c.color.w * pow(near, c.halfway.w);
  }
  let shown = c.color.rgb * (c.light.w + diffuse) + shine;
  return Vertex(
    c.transform * vec4f(place, 1.0),
    vec4f(min(shown, vec3f(1.0)), 1.0),
  );
}

@vertex fn plain(@location(0) place: vec2f, @location(1) color: vec4f) -> Vertex {
  let at = place / c.color.xy * 2.0 - 1.0;
  return Vertex(vec4f(at.x, -at.y, 0.0, 1.0), color);
}

@fragment fn shade(v: Vertex) -> @location(0) vec4f {
  return v.color;
}

// A texture's picture, in the box that's where a mesh has its light: x, y,
// width and height. Its colors are BT.601's, as the HEL has them.
@group(1) @binding(0) var smoothly: sampler;
@group(1) @binding(1) var lumas: texture_2d<f32>;
@group(1) @binding(2) var blues: texture_2d<f32>;
@group(1) @binding(3) var reds: texture_2d<f32>;

struct Corner {
  @builtin(position) place: vec4f,
  @location(0) at: vec2f,
}

@vertex fn box(@builtin(vertex_index) i: u32) -> Corner {
  let at = vec2f(f32(i & 1), f32(i >> 1));
  let place = (c.light.xy + at * c.light.zw) / c.color.xy * 2.0 - 1.0;
  return Corner(vec4f(place.x, -place.y, 0.0, 1.0), at);
}

@fragment fn video(k: Corner) -> @location(0) vec4f {
  let y = 298.0 / 256.0 * (textureSample(lumas, smoothly, k.at).r - 16.0 / 255.0);
  let u = textureSample(blues, smoothly, k.at).r - 128.0 / 255.0;
  let v = textureSample(reds, smoothly, k.at).r - 128.0 / 255.0;
  return vec4f(
    y + 409.0 / 256.0 * v,
    y - 100.0 / 256.0 * u - 208.0 / 256.0 * v,
    y + 516.0 / 256.0 * u,
    1.0,
  );
}

// A picture whose pixels are squares.
@group(1) @binding(0) var squares: texture_2d<f32>;

@fragment fn picture(k: Corner) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(squares));
  return textureLoad(squares, min(vec2i(k.at * vec2f(size)), size - 1), 0);
}
`;

type Target = {
  width: number;
  height: number;
  samples: GPUTexture;
  shown: GPUTexture;
  depth: GPUTexture;
};
type Planes = {
  version: number;
  textures: GPUTexture[];
  group: GPUBindGroup;
};
type Picture = { version: number; texture: GPUTexture; group: GPUBindGroup };
type Buffers = { vertices: GPUBuffer; indices: GPUBuffer; count: number };

export class HalDevice implements Device {
  private readonly litPipeline: GPURenderPipeline;
  private readonly flatPipeline: GPURenderPipeline;
  private readonly layout: GPUBindGroupLayout;
  private readonly stretchPipeline: GPURenderPipeline;
  private readonly planesLayout: GPUBindGroupLayout;
  private readonly sampler: GPUSampler;
  private readonly picturePipeline: GPURenderPipeline;
  private readonly pictures = new WeakMap<PixelTexture, Picture>();
  /** Ray tracing, made (and loaded: raytrc64.dll) when there's any to draw: most apps have none. */
  private capsules: CapsuleRays | null = null;
  private triangles: TriangleRays | null = null;
  private readonly meshes = new WeakMap<Mesh, Buffers>();
  private readonly planes = new WeakMap<Texture, Planes>();
  /** The surface the frame before was for. */
  private last: Uint32Array | null = null;
  private readonly queries: GPUQuerySet | null = null;
  private target: Target | null = null;
  private constants: { buffer: GPUBuffer; group: GPUBindGroup } | null = null;
  private flat: GPUBuffer | null = null;
  private broken: string | null = null;
  /** Pipelines that a frame was drawn with already, or could be. */
  private readonly ready = new Set<GPURenderPipeline>();

  constructor(
    readonly Adapter: AdapterDesc,
    private readonly device: GPUDevice,
    private readonly readback: Readback,
  ) {
    device.lost.then((l) => {
      this.broken ??= `the device was lost: ${l.message || l.reason}`;
    });
    device.onuncapturederror = (e) => {
      this.broken ??= e.error.message;
    };
    const module = device.createShaderModule({ code: SHADER });
    this.layout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform", hasDynamicOffset: true },
        },
      ],
    });
    const common = {
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
      multisample: { count: SAMPLES },
    };
    this.litPipeline = device.createRenderPipeline({
      ...common,
      vertex: {
        module,
        entryPoint: "lit",
        buffers: [
          {
            arrayStride: 24,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x3" },
              { shaderLocation: 1, offset: 12, format: "float32x3" },
            ],
          },
        ],
      },
      fragment: { module, entryPoint: "shade", targets: [{ format: FORMAT }] },
      primitive: {
        topology: "triangle-list",
        frontFace: "ccw",
        cullMode: "back",
      },
      // Reversed: 1 is near, 0 is as far as it goes.
      depthStencil: {
        format: DEPTH,
        depthWriteEnabled: true,
        depthCompare: "greater",
      },
    });
    const blended: GPUColorTargetState = {
      format: FORMAT,
      blend: {
        color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
        alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
      },
    };
    this.flatPipeline = device.createRenderPipeline({
      ...common,
      vertex: {
        module,
        entryPoint: "plain",
        buffers: [
          {
            arrayStride: FLAT_STRIDE * 4,
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x2" },
              { shaderLocation: 1, offset: 8, format: "float32x4" },
            ],
          },
        ],
      },
      fragment: { module, entryPoint: "shade", targets: [blended] },
      primitive: { topology: "triangle-list" },
      depthStencil: {
        format: DEPTH,
        depthWriteEnabled: false,
        depthCompare: "always",
      },
    });
    this.sampler = device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
    });
    this.planesLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        ...[1, 2, 3].map((binding) => ({
          binding,
          visibility: GPUShaderStage.FRAGMENT,
          texture: {},
        })),
      ],
    });
    this.stretchPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [this.layout, this.planesLayout],
      }),
      multisample: { count: SAMPLES },
      vertex: { module, entryPoint: "box" },
      fragment: { module, entryPoint: "video", targets: [{ format: FORMAT }] },
      primitive: { topology: "triangle-strip" },
      depthStencil: {
        format: DEPTH,
        depthWriteEnabled: false,
        depthCompare: "always",
      },
    });
    this.picturePipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [
          this.layout,
          device.createBindGroupLayout({
            entries: [
              { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            ],
          }),
        ],
      }),
      multisample: { count: SAMPLES },
      vertex: { module, entryPoint: "box" },
      fragment: { module, entryPoint: "picture", targets: [blended] },
      primitive: { topology: "triangle-strip" },
      depthStencil: {
        format: DEPTH,
        depthWriteEnabled: false,
        depthCompare: "always",
      },
    });
    if (device.features.has("timestamp-query"))
      this.queries = device.createQuerySet({ type: "timestamp", count: 2 });
  }

  Release(): void {
    this.broken ??= "released";
    this.device.destroy();
  }

  private sized(width: number, height: number): Target {
    const t = this.target;
    if (t !== null && t.width === width && t.height === height) return t;
    for (const x of t === null ? [] : [t.samples, t.shown, t.depth])
      x.destroy();
    const texture = (
      format: GPUTextureFormat,
      sampleCount: number,
      usage = 0,
    ): GPUTexture =>
      this.device.createTexture({
        size: [width, height],
        format,
        sampleCount,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | usage,
      });
    return (this.target = {
      width,
      height,
      samples: texture(FORMAT, SAMPLES),
      shown: texture(FORMAT, 1, GPUTextureUsage.COPY_SRC),
      depth: texture(DEPTH, SAMPLES),
    });
  }

  private buffersOf(mesh: Mesh): Buffers {
    let b = this.meshes.get(mesh);
    if (b === undefined) {
      const { VertexBuffer, IndexBuffer } = mesh;
      b = {
        vertices: this.device.createBuffer({
          size: VertexBuffer.byteLength,
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        }),
        indices: this.device.createBuffer({
          size: IndexBuffer.byteLength,
          usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
        }),
        count: IndexBuffer.length,
      };
      const { queue } = this.device;
      queue.writeBuffer(b.vertices, 0, VertexBuffer);
      queue.writeBuffer(b.indices, 0, IndexBuffer);
      this.meshes.set(mesh, b);
    }
    return b;
  }

  /** A texture's planes, on the GPU as they are now. */
  private planesOf(t: Texture): GPUBindGroup {
    const sizes = [
      [t.Width, t.Height],
      [(t.Width + 1) >> 1, (t.Height + 1) >> 1],
      [(t.Width + 1) >> 1, (t.Height + 1) >> 1],
    ];
    let p = this.planes.get(t);
    if (p === undefined) {
      const textures = sizes.map((size) =>
        this.device.createTexture({
          size,
          format: "r8unorm",
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        }),
      );
      p = {
        version: NaN,
        textures,
        group: this.device.createBindGroup({
          layout: this.planesLayout,
          entries: [
            { binding: 0, resource: this.sampler },
            ...textures.map((x, i) => ({
              binding: i + 1,
              resource: x.createView(),
            })),
          ],
        }),
      };
      this.planes.set(t, p);
    }
    if (p.version !== t.Version) {
      p.version = t.Version;
      p.textures.forEach((texture, i) =>
        this.device.queue.writeTexture(
          { texture },
          t.Bits,
          { offset: t.Offset[i], bytesPerRow: t.Pitch[i] },
          sizes[i],
        ),
      );
    }
    return p.group;
  }

  /** A picture of pixels, on the GPU as it is now. */
  private pictureOf(t: PixelTexture): GPUBindGroup {
    const size = [t.Width, t.Height];
    let p = this.pictures.get(t);
    if (p === undefined) {
      const texture = this.device.createTexture({
        size,
        // (0xAARRGGBB is that, in bytes.)
        format: "bgra8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      const group = this.device.createBindGroup({
        layout: this.picturePipeline.getBindGroupLayout(1),
        entries: [{ binding: 0, resource: texture.createView() }],
      });
      p = { version: NaN, texture, group };
      this.pictures.set(t, p);
    }
    if (p.version !== t.Version) {
      p.version = t.Version;
      this.device.queue.writeTexture(
        { texture: p.texture },
        t.Bits,
        { bytesPerRow: t.Width * 4 },
        size,
      );
    }
    return p.group;
  }

  /** Every command's constants, a slot each, for the shaders to have. */
  private bind(slots: Float32Array): GPUBindGroup {
    if (
      this.constants === null ||
      this.constants.buffer.size < slots.byteLength
    ) {
      this.constants?.buffer.destroy();
      const buffer = this.device.createBuffer({
        size: slots.byteLength * 2,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const group = this.device.createBindGroup({
        layout: this.layout,
        entries: [{ binding: 0, resource: { buffer, size: SLOT } }],
      });
      this.constants = { buffer, group };
    }
    this.device.queue.writeBuffer(this.constants.buffer, 0, slots);
    return this.constants.group;
  }

  /** Every flat triangle's vertices, one command's after another's. */
  private vertices(all: Float32Array): GPUBuffer {
    if (this.flat === null || this.flat.size < all.byteLength) {
      this.flat?.destroy();
      this.flat = this.device.createBuffer({
        size: Math.max(4096, all.byteLength * 2),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
    }
    this.device.queue.writeBuffer(this.flat, 0, all);
    return this.flat;
  }

  async Present(
    context: DeviceContext,
    surface: Surface,
  ): Promise<PresentResult> {
    for (const { Type } of context.Commands)
      if (Type === "RAYS")
        this.capsules ??= new (await import("./hal-rays")).CapsuleRays(
          this.device,
          this.layout,
          FORMAT,
          DEPTH,
          SAMPLES,
        );
      else if (Type === "TRIANGLES")
        this.triangles ??= new (await import("./hal-triangles")).TriangleRays(
          this.device,
          FORMAT,
          DEPTH,
          SAMPLES,
        );
    const compiled = this.compiled(context.Commands);
    if (compiled !== null) await compiled;
    this.check();
    const { width, height } = surface;
    const t = this.sized(width, height);
    const clear = context.Cleared || this.last !== surface.pixels;
    this.last = surface.pixels;
    const dirty = clear
      ? { x0: 0, y0: 0, x1: width, y1: height }
      : context.DirtyRect;
    const commands = context.Commands;
    const slots = new Float32Array((Math.max(1, commands.length) * SLOT) / 4);
    let flats = 0;
    commands.forEach((c, i) => {
      const at = (i * SLOT) / 4;
      if (c.Type === "INDEXED" || c.Type === "RAYS") slots.set(c.Constants, at);
      else {
        slots.set([width, height], at + COLOR);
        if (c.Type === "FLAT") flats += c.Vertices.length;
        else if (c.Type === "STRETCH") {
          const { x0, y0, x1, y1 } = c.Dest;
          slots.set([x0, y0, x1 - x0, y1 - y0], at + LIGHT);
        }
      }
    });
    const group = this.bind(slots);
    const all = new Float32Array(flats);
    flats = 0;
    for (const c of commands)
      if (c.Type === "FLAT") {
        all.set(c.Vertices, flats);
        flats += c.Vertices.length;
      }
    const flat = this.vertices(all);

    const encoder = this.device.createCommandEncoder();
    const color = context.ClearColor;
    const when = (first: boolean, last: boolean) =>
      this.queries === null || !(first || last)
        ? undefined
        : {
            querySet: this.queries,
            beginningOfPassWriteIndex: first ? 0 : undefined,
            endOfPassWriteIndex: last ? 1 : undefined,
          };
    // Triangles' rays have passes of their own, before the picture's.
    let traced = 0;
    let begun = false;
    for (const c of commands)
      if (c.Type === "TRIANGLES") {
        const w = when(!begun, false);
        if (this.triangles?.Trace(encoder, c, traced++, width, height, w))
          begun = true;
      }
    traced = 0;
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: t.samples.createView(),
          resolveTarget: t.shown.createView(),
          clearValue: [
            ((color >> 16) & 0xff) / 255,
            ((color >> 8) & 0xff) / 255,
            (color & 0xff) / 255,
            1,
          ],
          loadOp: clear ? "clear" : "load",
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: t.depth.createView(),
        depthClearValue: 0,
        depthLoadOp: clear ? "clear" : "load",
        depthStoreOp: "store",
      },
      timestampWrites: when(!begun, true),
    });
    let first = 0;
    commands.forEach((c, i) => {
      pass.setBindGroup(0, group, [i * SLOT]);
      if (c.Type === "INDEXED") {
        const b = this.buffersOf(c.Mesh);
        pass.setPipeline(this.litPipeline);
        pass.setVertexBuffer(0, b.vertices);
        pass.setIndexBuffer(b.indices, "uint32");
        pass.drawIndexed(b.count);
      } else if (c.Type === "RAYS") {
        this.capsules?.Draw(pass, c.Scene);
      } else if (c.Type === "STRETCH") {
        if (c.Texture.Format === "I420") {
          pass.setPipeline(this.stretchPipeline);
          pass.setBindGroup(1, this.planesOf(c.Texture));
        } else {
          pass.setPipeline(this.picturePipeline);
          pass.setBindGroup(1, this.pictureOf(c.Texture));
        }
        pass.draw(4);
      } else if (c.Type === "TRIANGLES") {
        this.triangles?.Draw(pass, traced++, width, height);
      } else {
        const n = c.Vertices.length / FLAT_STRIDE;
        pass.setPipeline(this.flatPipeline);
        pass.setVertexBuffer(0, flat);
        pass.draw(n, 1, first);
        first += n;
      }
    });
    pass.end();
    const GpuTime = await this.readback.Submit(
      encoder,
      t.shown,
      dirty,
      surface.pixels,
      this.queries,
    );
    this.check();
    return { GpuTime };
  }

  /** What there is to wait for before those are drawn: shaders that were never drawn with, if the device compiles them here. */
  private compiled(commands: DeviceContext["Commands"]): Promise<void> | null {
    const { device, ready, triangles, capsules } = this;
    if (device.compiled === undefined) return null;
    const wanted = new Set<GPURenderPipeline>();
    const want = (p: GPURenderPipeline): void => {
      if (!ready.has(p)) wanted.add(p);
    };
    for (const c of commands)
      if (c.Type === "INDEXED") want(this.litPipeline);
      else if (c.Type === "FLAT") want(this.flatPipeline);
      else if (c.Type === "RAYS") want(capsules!.pipeline);
      else if (c.Type === "TRIANGLES") triangles!.PipelinesOf(c).forEach(want);
      else if (c.Texture.Format === "I420") want(this.stretchPipeline);
      else want(this.picturePipeline);
    if (wanted.size === 0) return null;
    return device.compiled([...wanted]).then(() => {
      for (const p of wanted) ready.add(p);
    });
  }

  private check(): void {
    if (this.broken !== null)
      throw new Error(`${this.Adapter.Id}: ${this.broken}`);
  }
}
