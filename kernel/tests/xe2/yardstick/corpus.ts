// Every pipeline the desktop draws with, and its shaders: what the
// compositor (src/compositor/gpu.ts), @/gfx's HAL (src/gfx/hal.ts) and its
// triangles' rays (hal-triangles.ts) ask a GPUDevice for, noted by one that
// does nothing else. So nothing is copied here that could be another there.
import { GpuCompositor } from "../../../src/compositor/gpu";
import type {
  GPUBindGroupLayoutEntry,
  GPUDevice,
  GPURenderPipelineDescriptor,
} from "../../../src/gfx/gpu";
import { HalDevice } from "../../../src/gfx/hal";
import { TriangleRays } from "../../../src/gfx/hal-triangles";

export type Pipeline = {
  /** compositor-frosted, hal-shade-lit, triangles4-direct and so on. */
  name: string;
  /** The module's: SHADERS' of the compositor, and so on. */
  module: string;
  source: string;
  vertex: string;
  fragment: string;
  samples: number;
  /** Its bind groups' layouts ("auto": of the shader's own making). */
  layout: GPUBindGroupLayoutEntry[][] | "auto";
  descriptor: Pick<
    GPURenderPipelineDescriptor,
    "primitive" | "depthStencil"
  > & {
    buffers: NonNullable<GPURenderPipelineDescriptor["vertex"]["buffers"]>;
    targets: GPURenderPipelineDescriptor["fragment"]["targets"];
  };
};

/** A device that has everything done to it, and notes pipelines. */
function noting(module: string, list: Pipeline[]): GPUDevice {
  const thing = (more: object = {}) => ({
    label: "",
    size: 1 << 30,
    destroy() {},
    createView: () => ({ label: "" }),
    ...more,
  });
  const device = {
    features: { has: () => false },
    lost: new Promise(() => {}),
    onuncapturederror: null,
    queue: { writeBuffer() {}, writeTexture() {} },
    createShaderModule: ({ code }: { code: string }) => ({ code }),
    createBindGroupLayout: ({ entries }: { entries: unknown }) => ({ entries }),
    createPipelineLayout: (d: {
      bindGroupLayouts: { entries: unknown }[];
    }) => ({
      groups: d.bindGroupLayouts.map((g) => g.entries),
    }),
    createRenderPipeline(d: GPURenderPipelineDescriptor) {
      const [v, f] = [d.vertex, d.fragment];
      const same = list.filter(
        (p) => p.module === module && p.fragment === f.entryPoint,
      );
      if (same.length === 1) same[0].name += `-${same[0].vertex}`;
      list.push({
        name: `${module}-${f.entryPoint}${same.length > 0 ? `-${v.entryPoint}` : ""}`,
        module,
        source: (v.module as unknown as { code: string }).code,
        vertex: v.entryPoint,
        fragment: f.entryPoint,
        samples: d.multisample?.count ?? 1,
        layout:
          d.layout === "auto"
            ? "auto"
            : (d.layout as unknown as { groups: GPUBindGroupLayoutEntry[][] })
                .groups,
        descriptor: {
          buffers: v.buffers ?? [],
          targets: f.targets,
          primitive: d.primitive,
          depthStencil: d.depthStencil,
        },
      });
      return { getBindGroupLayout: () => ({ label: "" }) };
    },
  };
  return new Proxy(device, {
    get: (d, name) => (name in d ? d[name as keyof typeof d] : () => thing()),
    set: () => true,
  }) as unknown as GPUDevice;
}

export function pipelines(): Pipeline[] {
  const list: Pipeline[] = [];
  new GpuCompositor(noting("compositor", list), {} as never, {
    size: () => ({ width: 1920, height: 1080 }),
    lost: (why) => {
      throw new Error(why);
    },
  });
  new HalDevice({} as never, noting("hal", list), {} as never);
  const triangles = (module: string) =>
    new TriangleRays(
      noting(module, list),
      "bgra8unorm",
      "depth32float",
      4,
    ) as unknown as { pipelinesFor(samples: 1 | 4): unknown };
  triangles("show");
  // (`show` is each one's: it's only wanted once.)
  for (const samples of [1, 4] as const) {
    const all: Pipeline[] = [];
    const rays = new TriangleRays(
      noting(`triangles${samples}`, all),
      "bgra8unorm",
      "depth32float",
      4,
    ) as unknown as { pipelinesFor(samples: 1 | 4): unknown };
    rays.pipelinesFor(samples);
    list.push(...all.filter((p) => p.fragment !== "show"));
  }
  return list;
}
