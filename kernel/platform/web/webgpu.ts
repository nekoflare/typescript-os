// The HAL of @/gfx (src/gfx/hal.ts) on the web: which adapters the browser's
// WebGPU has, in the worker of the agent that draws, and how a frame gets
// from there to the app: copied into a buffer, which is mapped.
//
// WebGPU's promises are the browser's, which only move while the agent's
// event loop has returned: given() makes ours of them.
import type { Rect } from "../../src/gfx/context";
import type { AdapterDesc, Hal } from "../../src/gfx/device";
import type * as gfx from "../../src/gfx/gpu";
import { parseRenderer, sameVendor } from "../../src/gfx/gpu-name";
import type { GpuName } from "../../src/gfx/gpu-name";
import { FORMAT, HalDevice } from "../../src/gfx/hal";
import { nudge } from "./intrinsics";
import { createRenderer } from "./virgl/renderer";

const given = <T>(p: PromiseLike<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    p.then(resolve, reject).then(nudge);
  });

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

// ---------------------------------------------------------------- the pixels

class BufferReadback implements gfx.Readback {
  /** The pixels, and when the GPU began and ended. */
  private back: GPUBuffer | null = null;
  private times: GPUBuffer | null = null;

  constructor(private readonly device: GPUDevice) {}

  async Submit(
    encoded: gfx.GPUCommandEncoder,
    texture: gfx.GPUTexture,
    box: Rect,
    pixels: Uint32Array,
    queries: gfx.GPUQuerySet | null,
  ): Promise<number | null> {
    const encoder = encoded as unknown as GPUCommandEncoder;
    const { width, height } = texture;
    // (Rows begin at multiples of 256 bytes in a buffer.)
    const pitch = Math.ceil((width * 4) / 256) * 256;
    const end = pitch * height;
    if (this.back?.size !== end + 16) {
      this.back?.destroy();
      this.back = this.device.createBuffer({
        size: end + 16,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
    }
    const { back } = this;
    encoder.copyTextureToBuffer(
      {
        texture: texture as unknown as GPUTexture,
        origin: [box.x0, box.y0],
      },
      { buffer: back, bytesPerRow: pitch },
      [box.x1 - box.x0, box.y1 - box.y0],
    );
    if (queries !== null) {
      this.times ??= this.device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
      });
      encoder.resolveQuerySet(
        queries as unknown as GPUQuerySet,
        0,
        2,
        this.times,
        0,
      );
      encoder.copyBufferToBuffer(this.times, 0, back, end, 16);
    }
    this.device.queue.submit([encoder.finish()]);
    await given(back.mapAsync(GPUMapMode.READ));
    const from = new Uint32Array(back.getMappedRange());
    const across = box.x1 - box.x0;
    for (let y = box.y0; y < box.y1; y++) {
      const at = ((y - box.y0) * pitch) / 4;
      pixels.set(from.subarray(at, at + across), y * width + box.x0);
    }
    let took: number | null = null;
    if (queries !== null) {
      // Nanoseconds, 64 bits each.
      const [lo0, hi0, lo1, hi1] = from.subarray(end / 4);
      const ns = (hi1 - hi0) * 2 ** 32 + (lo1 - lo0);
      // (Some GPUs' clocks go back now and then.)
      if (ns >= 0) took = ns / 1e6;
    }
    back.unmap();
    return took;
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
      return new HalDevice(
        desc,
        device as unknown as gfx.GPUDevice,
        new BufferReadback(device),
      );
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
