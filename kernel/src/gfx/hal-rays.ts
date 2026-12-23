// Ray tracing of capsules by the GPU: what a context's DispatchRays recorded,
// for hal.ts, in whose pass it's drawn. rays.ts says what's where, and
// hel-rays.ts does the same with the CPU.
import { GPUBufferUsage, GPUShaderStage } from "./gpu";
import type {
  GPUBindGroup,
  GPUBindGroupLayout,
  GPUBuffer,
  GPUDevice,
  GPURenderPassEncoder,
  GPURenderPipeline,
  GPUTextureFormat,
} from "./gpu";
import type { RaytracingAccelerationStructure } from "./rays";

const SHADER = `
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

/** An acceleration structure's three arrays, with room to grow. */
type Accelerated = {
  version: number;
  buffers: GPUBuffer[];
  group: GPUBindGroup;
};

export class CapsuleRays {
  private readonly pipeline: GPURenderPipeline;
  private readonly layout: GPUBindGroupLayout;
  private readonly scenes = new WeakMap<
    RaytracingAccelerationStructure,
    Accelerated
  >();

  /** For a pass with targets like these, whose first group is of layout `constants`. */
  constructor(
    private readonly device: GPUDevice,
    constants: GPUBindGroupLayout,
    format: GPUTextureFormat,
    depth: GPUTextureFormat,
    samples: number,
  ) {
    const module = device.createShaderModule({ code: SHADER });
    this.layout = device.createBindGroupLayout({
      entries: [0, 1, 2].map((binding) => ({
        binding,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: "read-only-storage" },
      })),
    });
    this.pipeline = device.createRenderPipeline({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [constants, this.layout],
      }),
      multisample: { count: samples },
      vertex: { module, entryPoint: "all" },
      fragment: { module, entryPoint: "rays", targets: [{ format }] },
      primitive: { topology: "triangle-list" },
      depthStencil: {
        format: depth,
        depthWriteEnabled: false,
        depthCompare: "always",
      },
    });
  }

  /** All of the picture, by the constants that are bound. */
  Draw(
    pass: GPURenderPassEncoder,
    scene: RaytracingAccelerationStructure,
  ): void {
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(1, this.sceneOf(scene));
    pass.draw(3);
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
          layout: this.layout,
          entries: buffers.map((buffer, binding) => ({
            binding,
            resource: { buffer },
          })),
        }),
      };
      this.scenes.set(s, a);
    }
    a.version = s.Version;
    arrays.forEach((x, i) => this.device.queue.writeBuffer(a.buffers[i], 0, x));
    return a.group;
  }
}
