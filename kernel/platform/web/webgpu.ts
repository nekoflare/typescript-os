// The HAL of @/gfx (src/gfx/device.ts) on the web: the browser's WebGPU, in
// the worker of the agent that draws. A frame is rendered into a texture,
// with four samples a pixel, copied into a buffer, and from there into the
// surface it's for, which the desktop composites as it does everything: its
// pixels (bgra8unorm) are the desktop's. Only what a frame may have changed
// is copied. The texture and its depth stay, for frames drawn onto them.
//
// WebGPU's promises are the browser's, which only move while the agent's
// event loop has returned: given() makes ours of them.
import { COLOR, FLAT_STRIDE, LIGHT } from "../../src/gfx/context";
import type { DeviceContext, Mesh, Texture } from "../../src/gfx/context";
import type {
  AdapterDesc,
  Device,
  Hal,
  PresentResult,
} from "../../src/gfx/device";
import type { RaytracingAccelerationStructure } from "../../src/gfx/rays";
import type { PixelTexture } from "../../src/gfx/triangles";
import type { Surface } from "../../src/fb";
import { parseRenderer, sameVendor } from "./gpu-name";
import type { GpuName } from "./gpu-name";
import { nudge } from "./intrinsics";
import { createRenderer } from "./virgl/renderer";
import { TriangleRays } from "./webgpu-triangles";

const given = <T>(p: PromiseLike<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    p.then(resolve, reject).then(nudge);
  });

const FORMAT = "bgra8unorm";
const DEPTH = "depth32float";
const SAMPLES = 4;
const POWER = ["high-performance", "low-power"] as const;
type Power = (typeof POWER)[number];
const idOf = (p: Power): string => `webgpu:${p}`;

// ---------------------------------------------------------------- adapters

/** What WebGL says of the GPU it's given: its name, which WebGPU doesn't tell. */
type Named = { text: string; gpu: GpuName } | null;
const named = new Map<Power, Named>();
function webglName(power: Power): Named {
  let n = named.get(power);
  if (n === undefined) named.set(power, (n = askWebgl(power)));
  return n;
}
function askWebgl(power: Power): Named {
  try {
    const gl = new OffscreenCanvas(1, 1).getContext("webgl2", {
      powerPreference: power,
    });
    if (gl === null) return null;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const text = String(
      gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? "",
    );
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    // ("WebKit WebGL": it doesn't say.)
    if (text === "" || /^WebKit/.test(text)) return null;
    return { text, gpu: parseRenderer(text) };
  } catch {
    return null;
  }
}

const VENDORS: Record<string, string> = {
  amd: "AMD",
  apple: "Apple",
  arm: "ARM",
  google: "Google",
  "img-tec": "Imagination",
  intel: "Intel",
  microsoft: "Microsoft",
  nvidia: "NVIDIA",
  qualcomm: "Qualcomm",
};

/** Intel's own names of what WebGPU calls the families of its GPUs (Dawn's gpu_info.json has which are which). */
const FAMILIES: Record<string, string> = {
  "gen-12lp": "Xe-LP",
  "gen-12hp": "Alchemist (Xe-HPG)",
  "xe-lpg": "Xe-LPG",
  "xe-2lpg": "Lunar Lake (Xe2-LPG)",
  "xe-2hpg": "Battlemage (Xe2-HPG)",
  "xe-3lpg": "Panther Lake (Xe3-LPG)",
};

/** `ask`: WebGL is asked for its name, if it wasn't yet, which takes a moment. */
function describe(a: GPUAdapter, power: Power, ask: boolean): AdapterDesc {
  const info = a.info as
    (GPUAdapterInfo & { isFallbackAdapter?: boolean }) | undefined;
  const maker = info?.vendor ?? "";
  const found = ask ? webglName(power) : (named.get(power) ?? null);
  const gl = found !== null && sameVendor(maker, found.text) ? found.gpu : null;
  const vendor =
    maker !== "" ? (VENDORS[maker] ?? maker) : (gl?.vendor ?? null);
  const family = info?.architecture ?? "";
  const architecture = FAMILIES[family] || family || gl?.chip || null;
  const Limits: [string, number][] = [];
  // (Getters of its prototype's: no own keys.)
  for (const k in a.limits) {
    const v = (a.limits as unknown as Record<string, unknown>)[k];
    if (typeof v === "number") Limits.push([k, v]);
  }
  return {
    Id: idOf(power),
    Description:
      info?.description ||
      gl?.name ||
      [vendor, architecture].filter((x) => x !== null).join(" ") ||
      "WebGPU adapter",
    DriverType: "HAL",
    Problem: null,
    Vendor: vendor,
    Architecture: architecture,
    DeviceId: info?.device || gl?.deviceId || null,
    Driver: gl?.driver ?? null,
    Software:
      info?.isFallbackAdapter === true ||
      /swiftshader|llvmpipe/i.test(`${architecture} ${gl?.name}`),
    Format: FORMAT,
    Features: [...a.features].map(String).sort(),
    Limits: Limits.sort((x, y) => (x[0] < y[0] ? -1 : 1)),
  };
}

async function adapters(gpu: GPU | undefined): Promise<AdapterDesc[]> {
  const out: AdapterDesc[] = [];
  for (const power of gpu === undefined ? [] : POWER) {
    const a = await given(gpu!.requestAdapter({ powerPreference: power }));
    if (a === null) continue;
    const d = describe(a, power, true);
    // Most computers have one GPU, whichever is asked for.
    if (
      !out.some(
        (o) =>
          o.Description === d.Description &&
          o.Architecture === d.Architecture &&
          o.DeviceId === d.DeviceId,
      )
    )
      out.push(d);
  }
  if (out.length > 0) return out;
  // No WebGPU: WebGL may still say what the GPU is.
  const gl = webglName("high-performance")?.gpu;
  if (gl === undefined) return [];
  return [
    {
      Id: "webgl",
      Description: gl.name,
      DriverType: "NULL",
      Problem:
        gpu === undefined
          ? "This browser has no WebGPU"
          : "This browser's WebGPU has no adapter",
      Vendor: gl.vendor,
      Architecture: gl.chip,
      DeviceId: gl.deviceId,
      Driver: gl.driver,
      Software: /swiftshader|llvmpipe/i.test(gl.name),
      Format: null,
      Features: [],
      Limits: [],
    },
  ];
}

// ---------------------------------------------------------------- the device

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

// Ray tracing: src/gfx/rays.ts says what's where, and hel-rays.ts does the
// same with the CPU.
struct Rays {
  eye: vec4f, // depth
  right: vec4f, // samples
  up: vec4f, // the floor's height
  ahead: vec4f, // whether there's a floor
  light: vec4f, // ambient
  top: vec4f, // the floor's reflectivity
  horizon: vec4f,
  floors: array<vec4f, 2>,
  grid: vec4f, // a cell's side
  size: vec4f,
  screen: vec4f,
}
@group(0) @binding(0) var<uniform> r: Rays;
@group(1) @binding(0) var<storage, read> capsules: array<vec4f>;
@group(1) @binding(1) var<storage, read> starts: array<u32>;
@group(1) @binding(2) var<storage, read> items: array<u32>;

const FAR = 1e9;
const OFF = 1e-3;

fn capsule(i: u32, o: vec3f, d: vec3f) -> f32 {
  let one = capsules[i * 3];
  let b = capsules[i * 3 + 1].xyz - one.xyz;
  let a = o - one.xyz;
  let rr = one.w * one.w;
  let bb = dot(b, b);
  let bd = dot(b, d);
  let ba = dot(b, a);
  let da = dot(d, a);
  let k = bb - bd * bd;
  var end = 0.0;
  if (k > 1e-5 * bb) {
    let m = bb * da - ba * bd;
    let h = m * m - k * (bb * dot(a, a) - ba * ba - rr * bb);
    if (h < 0.0) { return FAR; }
    let t = (-m - sqrt(h)) / k;
    let y = ba + t * bd;
    if (y > 0.0 && y < bb) { return select(FAR, t, t > OFF); }
    end = select(1.0, 0.0, y <= 0.0);
  } else if (bd < 0.0) {
    end = 1.0;
  }
  let e = a - end * b;
  let m = dot(e, d);
  let h = m * m - (dot(e, e) - rr);
  if (h < 0.0) { return FAR; }
  let t = -m - sqrt(h);
  return select(FAR, t, t > OFF);
}

struct Hit {
  t: f32,
  which: u32,
}

fn trace(o: vec3f, way: vec3f, any_hit: bool) -> Hit {
  var best = Hit(FAR, 0);
  let d = select(way, vec3f(1e-7), abs(way) < vec3f(1e-7));
  let cell = r.grid.w;
  let g = (o - r.grid.xyz) / cell;
  let inv = cell / d;
  let one = -g * inv;
  let two = (r.size.xyz - g) * inv;
  let low = min(one, two);
  let high = max(one, two);
  let enter = max(0.0, max(low.x, max(low.y, low.z)));
  if (enter > min(high.x, min(high.y, high.z))) { return best; }
  let size = vec3i(r.size.xyz);
  var at = clamp(vec3i(floor(g + enter / cell * d)), vec3i(0), size - 1);
  let ahead = d > vec3f(0.0);
  let way_on = select(vec3i(-1), vec3i(1), ahead);
  var next = (vec3f(at) + select(vec3f(0.0), vec3f(1.0), ahead) - g) * inv;
  // (No ray crosses more cells than there are along the grid's three sides.)
  for (var n = size.x + size.y + size.z + 3; n > 0; n--) {
    let k = (at.z * size.y + at.y) * size.x + at.x;
    let end = starts[k + 1];
    for (var i = starts[k]; i < end; i++) {
      let t = capsule(items[i], o, d);
      if (t < best.t) {
        best = Hit(t, items[i]);
        if (any_hit) { return best; }
      }
    }
    let near = min(next.x, min(next.y, next.z));
    if (best.t <= near) { return best; }
    if (next.x == near) {
      at.x += way_on.x;
      next.x += abs(inv.x);
      if (at.x < 0 || at.x >= size.x) { return best; }
    } else if (next.y == near) {
      at.y += way_on.y;
      next.y += abs(inv.y);
      if (at.y < 0 || at.y >= size.y) { return best; }
    } else {
      at.z += way_on.z;
      next.z += abs(inv.z);
      if (at.z < 0 || at.z >= size.z) { return best; }
    }
  }
  return best;
}

fn sees(way: vec3f) -> vec3f {
  var o = r.eye.xyz;
  var d = way;
  let l = r.light.xyz;
  var seen = vec3f(0.0);
  var share = vec3f(1.0);
  for (var bounce = 0; bounce <= i32(r.eye.w); bounce++) {
    let sky = mix(r.horizon.rgb, r.top.rgb, sqrt(max(0.0, d.y)))
      + 1.5 * pow(max(0.0, dot(d, l)), 60.0);
    let hit = trace(o, d, false);
    var t = hit.t;
    var on_floor = false;
    if (r.ahead.w > 0.0 && d.y < 0.0) {
      let f = (r.up.w - o.y) / d.y;
      if (f > OFF && f < t) {
        t = f;
        on_floor = true;
      }
    }
    if (t >= FAR) {
      seen += share * sky;
      break;
    }
    let p = o + t * d;
    var n = vec3f(0.0, 1.0, 0.0);
    var color: vec3f;
    var mirror: f32;
    var haze = 0.0;
    if (on_floor) {
      color = r.floors[(i32(floor(p.x)) + i32(floor(p.z))) & 1].rgb;
      mirror = r.top.w;
      haze = 1.0 - exp(-0.0012 * dot(p.xz, p.xz));
    } else {
      let one = capsules[hit.which * 3];
      let two = capsules[hit.which * 3 + 1];
      let b = two.xyz - one.xyz;
      let a = p - one.xyz;
      n = (a - clamp(dot(a, b) / max(1e-9, dot(b, b)), 0.0, 1.0) * b) / one.w;
      color = capsules[hit.which * 3 + 2].rgb;
      mirror = two.w;
    }
    let cosine = -dot(n, d);
    let f = mirror + (1.0 - mirror) * pow(max(0.0, 1.0 - cosine), 5.0) * 0.6;
    var lit = dot(n, l);
    var shine = 0.0;
    o = p + n * OFF;
    if (lit > 0.0 && trace(o, l, true).t >= FAR) {
      shine = 0.8 * pow(max(0.0, dot(n, normalize(l - d))), 90.0);
    } else {
      lit = 0.0;
    }
    let body = (r.light.w * (0.65 + 0.35 * n.y) + lit) * (1.0 - f);
    seen += share * mix(color * body + shine, sky, haze);
    share *= f * (1.0 - haze) * select(vec3f(1.0), color, mirror >= 0.5);
    if (max(share.r, max(share.g, share.b)) < 0.02) { break; }
    d = normalize(d + 2.0 * cosine * n);
  }
  return min(seen, vec3f(1.0));
}

@vertex fn all(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32(i & 1) * 4.0 - 1.0, f32(i >> 1) * 4.0 - 1.0, 0.0, 1.0);
}

@fragment fn rays(@builtin(position) place: vec4f) -> @location(0) vec4f {
  // Four to a pixel, no two in a row or a column.
  var spots = array<vec2f, 4>(
    vec2f(-0.125, -0.375), vec2f(0.375, -0.125),
    vec2f(0.125, 0.375), vec2f(-0.375, 0.125),
  );
  let samples = i32(r.right.w);
  var sum = vec3f(0.0);
  for (var i = 0; i < samples; i++) {
    let spot = select(vec2f(0.0), spots[i], samples > 1);
    let at = (place.xy + spot) / r.screen.xy * 2.0 - 1.0;
    sum += sees(normalize(r.ahead.xyz + at.x * r.right.xyz - at.y * r.up.xyz));
  }
  return vec4f(sum / f32(samples), 1.0);
}
`;

type Target = {
  width: number;
  height: number;
  pitch: number;
  samples: GPUTexture;
  shown: GPUTexture;
  depth: GPUTexture;
  back: GPUBuffer;
};
type Planes = {
  version: number;
  textures: GPUTexture[];
  group: GPUBindGroup;
};
/** An acceleration structure's three arrays, with room to grow. */
type Accelerated = {
  version: number;
  buffers: GPUBuffer[];
  group: GPUBindGroup;
};
type Picture = { version: number; texture: GPUTexture; group: GPUBindGroup };
type Buffers = { vertices: GPUBuffer; indices: GPUBuffer; count: number };

class WebGpuDevice implements Device {
  private readonly litPipeline: GPURenderPipeline;
  private readonly flatPipeline: GPURenderPipeline;
  private readonly layout: GPUBindGroupLayout;
  private readonly stretchPipeline: GPURenderPipeline;
  private readonly planesLayout: GPUBindGroupLayout;
  private readonly sampler: GPUSampler;
  private readonly picturePipeline: GPURenderPipeline;
  private readonly pictures = new WeakMap<PixelTexture, Picture>();
  /** Made when there's one to draw: most apps have none. */
  private triangles: TriangleRays | null = null;
  private readonly raysPipeline: GPURenderPipeline;
  private readonly sceneLayout: GPUBindGroupLayout;
  private readonly scenes = new WeakMap<
    RaytracingAccelerationStructure,
    Accelerated
  >();
  private readonly meshes = new WeakMap<Mesh, Buffers>();
  private readonly planes = new WeakMap<Texture, Planes>();
  /** The surface the frame before was for. */
  private last: Uint32Array | null = null;
  private readonly queries: GPUQuerySet | null = null;
  private readonly times: GPUBuffer | null = null;
  private target: Target | null = null;
  private constants: { buffer: GPUBuffer; group: GPUBindGroup } | null = null;
  private flat: GPUBuffer | null = null;
  private broken: string | null = null;

  constructor(
    readonly Adapter: AdapterDesc,
    private readonly device: GPUDevice,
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
    this.sceneLayout = device.createBindGroupLayout({
      entries: [0, 1, 2].map((binding) => ({
        binding,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: "read-only-storage" },
      })),
    });
    this.raysPipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [this.layout, this.sceneLayout],
      }),
      multisample: { count: SAMPLES },
      vertex: { module, entryPoint: "all" },
      fragment: { module, entryPoint: "rays", targets: [{ format: FORMAT }] },
      primitive: { topology: "triangle-list" },
      depthStencil: {
        format: DEPTH,
        depthWriteEnabled: false,
        depthCompare: "always",
      },
    });
    if (device.features.has("timestamp-query")) {
      this.queries = device.createQuerySet({ type: "timestamp", count: 2 });
      this.times = device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
    }
  }

  Release(): void {
    this.broken ??= "released";
    this.device.destroy();
  }

  private sized(width: number, height: number): Target {
    const t = this.target;
    if (t !== null && t.width === width && t.height === height) return t;
    for (const x of t === null ? [] : [t.samples, t.shown, t.depth, t.back])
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
    // (Rows begin at multiples of 256 bytes in a buffer.)
    const pitch = Math.ceil((width * 4) / 256) * 256;
    return (this.target = {
      width,
      height,
      pitch,
      samples: texture(FORMAT, SAMPLES),
      shown: texture(FORMAT, 1, GPUTextureUsage.COPY_SRC),
      depth: texture(DEPTH, SAMPLES),
      // The pixels, and when the GPU began and ended.
      back: this.device.createBuffer({
        size: pitch * height + 16,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }),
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
      queue.writeBuffer(b.vertices, 0, VertexBuffer as BufferSource);
      queue.writeBuffer(b.indices, 0, IndexBuffer as BufferSource);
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
          t.Bits as BufferSource,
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
        t.Bits as BufferSource,
        { bytesPerRow: t.Width * 4 },
        size,
      );
    }
    return p.group;
  }

  /** An acceleration structure, on the GPU as it's now. */
  private sceneOf(s: RaytracingAccelerationStructure): GPUBindGroup {
    let a = this.scenes.get(s);
    if (a !== undefined && a.version === s.Version) return a.group;
    const arrays = [s.Primitives, s.Starts, s.Items];
    if (
      a === undefined ||
      arrays.some((x, i) => x.byteLength > a!.buffers[i].size)
    ) {
      for (const b of a?.buffers ?? []) b.destroy();
      const buffers = arrays.map((x) =>
        this.device.createBuffer({
          size: Math.max(1024, x.byteLength * 2),
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        }),
      );
      a = {
        version: s.Version,
        buffers,
        group: this.device.createBindGroup({
          layout: this.sceneLayout,
          entries: buffers.map((buffer, binding) => ({
            binding,
            resource: { buffer },
          })),
        }),
      };
      this.scenes.set(s, a);
    }
    a.version = s.Version;
    arrays.forEach((x, i) =>
      this.device.queue.writeBuffer(a.buffers[i], 0, x as BufferSource),
    );
    return a.group;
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
    this.device.queue.writeBuffer(
      this.constants.buffer,
      0,
      slots as BufferSource,
    );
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
    this.device.queue.writeBuffer(this.flat, 0, all as BufferSource);
    return this.flat;
  }

  async Present(
    context: DeviceContext,
    surface: Surface,
  ): Promise<PresentResult> {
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
        this.triangles ??= new TriangleRays(
          this.device,
          FORMAT,
          DEPTH,
          SAMPLES,
        );
        const w = when(!begun, false);
        if (this.triangles.Trace(encoder, c, traced++, width, height, w))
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
        pass.setPipeline(this.raysPipeline);
        pass.setBindGroup(1, this.sceneOf(c.Scene));
        pass.draw(3);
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
    encoder.copyTextureToBuffer(
      { texture: t.shown, origin: [dirty.x0, dirty.y0] },
      { buffer: t.back, bytesPerRow: t.pitch },
      [dirty.x1 - dirty.x0, dirty.y1 - dirty.y0],
    );
    const end = t.pitch * height;
    if (this.queries !== null && this.times !== null) {
      encoder.resolveQuerySet(this.queries, 0, 2, this.times, 0);
      encoder.copyBufferToBuffer(this.times, 0, t.back, end, 16);
    }
    this.device.queue.submit([encoder.finish()]);
    await given(t.back.mapAsync(GPUMapMode.READ));
    this.check();
    const from = new Uint32Array(t.back.getMappedRange());
    const across = dirty.x1 - dirty.x0;
    for (let y = dirty.y0; y < dirty.y1; y++) {
      const at = ((y - dirty.y0) * t.pitch) / 4;
      surface.pixels.set(from.subarray(at, at + across), y * width + dirty.x0);
    }
    let GpuTime: number | null = null;
    if (this.queries !== null) {
      // Nanoseconds, 64 bits each.
      const [lo0, hi0, lo1, hi1] = from.subarray(end / 4);
      const ns = (hi1 - hi0) * 2 ** 32 + (lo1 - lo0);
      // (Some GPUs' clocks go back now and then.)
      if (ns >= 0) GpuTime = ns / 1e6;
    }
    t.back.unmap();
    return { GpuTime };
  }

  private check(): void {
    if (this.broken !== null) throw new Error(`WebGPU: ${this.broken}`);
  }
}

/** What programs' OpenGL is drawn with, where it's there (virgl/renderer.ts), and as much of these as there is. */
const RENDERER_FEATURES: GPUFeatureName[] = [
  "depth-clip-control",
  "depth32float-stencil8",
  "float32-blendable",
  "float32-filterable",
  "rg11b10ufloat-renderable",
];
const RENDERER_LIMITS = [
  "maxBufferSize",
  "maxInterStageShaderVariables",
  "maxTextureArrayLayers",
  "maxTextureDimension2D",
  "maxUniformBuffersPerShaderStage",
  "maxVertexAttributes",
  "maxVertexBuffers",
] as const;

/** The HAL, for the platform to give (agent.ts). */
export function createHal(gpu: GPU | undefined): Hal {
  return {
    EnumAdapters: () => adapters(gpu),
    async CreateDevice(id) {
      const power =
        id === undefined ? POWER[0] : POWER.find((p) => idOf(p) === id);
      if (gpu === undefined || power === undefined)
        throw new Error(`WebGPU: no adapter ${id}`);
      // (An adapter makes one device: it's asked for again each time.)
      const a = await given(gpu.requestAdapter({ powerPreference: power }));
      if (a === null) throw new Error(`WebGPU: no adapter ${id}`);
      const desc = describe(a, power, false);
      const device = await given(
        a.requestDevice({
          requiredFeatures: a.features.has("timestamp-query")
            ? ["timestamp-query"]
            : [],
        }),
      );
      return new WebGpuDevice(desc, device);
    },
    async CreateRenderer(id, log, arrived) {
      const power = POWER.find((p) => idOf(p) === id);
      if (gpu === undefined || power === undefined)
        throw new Error(`WebGPU: no adapter ${id}`);
      const a = await given(gpu.requestAdapter({ powerPreference: power }));
      if (a === null) throw new Error(`WebGPU: no adapter ${id}`);
      const { Description } = describe(a, power, false);
      const limits: Record<string, number> = {};
      for (const name of RENDERER_LIMITS) limits[name] = a.limits[name];
      const device = await given(
        a.requestDevice({
          requiredFeatures: RENDERER_FEATURES.filter((f) => a.features.has(f)),
          requiredLimits: limits,
        }),
      );
      return createRenderer(device, Description, log, () => {
        arrived();
        nudge();
      });
    },
  };
}
