// What the HAL (hal.ts) draws with: the part of WebGPU it uses, by WebGPU's
// names and with its meaning. On the web it's the browser's own
// (platform/web/webgpu.ts); natively it's made of virgl's commands
// (virgl/device.ts), which do no more than what's here: what's added has to
// be added there. A frame's pixels aren't got back by WebGPU's ways, but
// each platform's (Readback).
import type { Rect } from "./context";

// WebGPU's flags, as its specification has them.
export const GPUBufferUsage = {
  MAP_READ: 0x1,
  COPY_SRC: 0x4,
  COPY_DST: 0x8,
  INDEX: 0x10,
  VERTEX: 0x20,
  UNIFORM: 0x40,
  STORAGE: 0x80,
  QUERY_RESOLVE: 0x200,
} as const;
export const GPUTextureUsage = {
  COPY_SRC: 0x1,
  COPY_DST: 0x2,
  TEXTURE_BINDING: 0x4,
  RENDER_ATTACHMENT: 0x10,
} as const;
export const GPUShaderStage = { VERTEX: 0x1, FRAGMENT: 0x2 } as const;
export const GPUMapMode = { READ: 0x1 } as const;

export type GPUTextureFormat =
  | "r8unorm"
  | "bgra8unorm"
  | "rg16uint"
  | "rgba16float"
  | "rgba32uint"
  | "rgba32float"
  | "depth32float";
export type GPUVertexFormat = "float32x2" | "float32x3" | "float32x4";
export type GPUCompareFunction = "always" | "greater";
export type GPUBlendFactor = "one" | "src-alpha" | "one-minus-src-alpha";

export interface GPUBuffer {
  readonly size: number;
  destroy(): void;
}
export interface GPUTextureView {
  /** (Nothing here looks at a part of a texture, or as another format.) */
  readonly label: string;
}
export interface GPUTexture {
  readonly width: number;
  readonly height: number;
  readonly format: string;
  createView(): GPUTextureView;
  destroy(): void;
}
export interface GPUSampler {
  readonly label: string;
}
export interface GPUShaderModule {
  readonly label: string;
}
export interface GPUBindGroupLayout {
  readonly label: string;
}
export interface GPUPipelineLayout {
  readonly label: string;
}
export interface GPUBindGroup {
  readonly label: string;
}
export interface GPURenderPipeline {
  getBindGroupLayout(index: number): GPUBindGroupLayout;
}
/** Two times: a pass writes the first as it begins, and it or a later one the second as it ends. */
export interface GPUQuerySet {
  readonly count: number;
  destroy(): void;
}

export type GPUTextureBindingLayout = {
  sampleType?: "float" | "unfilterable-float" | "uint";
  multisampled?: boolean;
};
export type GPUBindGroupLayoutEntry = {
  binding: number;
  visibility: number;
  buffer?: {
    type?: "uniform" | "read-only-storage";
    hasDynamicOffset?: boolean;
  };
  sampler?: { type?: "filtering" };
  texture?: GPUTextureBindingLayout;
};
export type GPUBufferBinding = {
  buffer: GPUBuffer;
  offset?: number;
  size?: number;
};
export type GPUBindGroupEntry = {
  binding: number;
  resource: GPUBufferBinding | GPUTextureView | GPUSampler;
};

export type GPUBlendComponent = {
  srcFactor: GPUBlendFactor;
  dstFactor: GPUBlendFactor;
};
export type GPUColorTargetState = {
  format: GPUTextureFormat;
  /** (It's added.) */
  blend?: { color: GPUBlendComponent; alpha: GPUBlendComponent };
};
export type GPUVertexBufferLayout = {
  arrayStride: number;
  attributes: {
    shaderLocation: number;
    offset: number;
    format: GPUVertexFormat;
  }[];
};
export type GPURenderPipelineDescriptor = {
  layout: GPUPipelineLayout | "auto";
  vertex: {
    module: GPUShaderModule;
    entryPoint: string;
    buffers?: GPUVertexBufferLayout[];
  };
  fragment: {
    module: GPUShaderModule;
    entryPoint: string;
    targets: GPUColorTargetState[];
  };
  primitive?: {
    topology?: "triangle-list" | "triangle-strip";
    frontFace?: "ccw" | "cw";
    cullMode?: "none" | "back";
  };
  depthStencil?: {
    format: GPUTextureFormat;
    depthWriteEnabled: boolean;
    depthCompare: GPUCompareFunction;
  };
  multisample?: { count: number };
};

export type GPURenderPassTimestampWrites = {
  querySet: GPUQuerySet;
  beginningOfPassWriteIndex?: number;
  endOfPassWriteIndex?: number;
};
export type GPURenderPassDescriptor = {
  colorAttachments: {
    view: GPUTextureView;
    resolveTarget?: GPUTextureView;
    clearValue?: number[];
    loadOp: "clear" | "load";
    storeOp: "store" | "discard";
  }[];
  depthStencilAttachment?: {
    view: GPUTextureView;
    depthClearValue?: number;
    depthLoadOp: "clear" | "load";
    depthStoreOp: "store" | "discard";
  };
  timestampWrites?: GPURenderPassTimestampWrites;
};

export interface GPURenderPassEncoder {
  setPipeline(pipeline: GPURenderPipeline): void;
  setBindGroup(
    index: number,
    group: GPUBindGroup,
    dynamicOffsets?: number[],
  ): void;
  setVertexBuffer(slot: number, buffer: GPUBuffer): void;
  setIndexBuffer(buffer: GPUBuffer, format: "uint32"): void;
  setScissorRect(x: number, y: number, width: number, height: number): void;
  draw(
    vertexCount: number,
    instanceCount?: number,
    firstVertex?: number,
    firstInstance?: number,
  ): void;
  drawIndexed(indexCount: number): void;
  end(): void;
}
export interface GPUCommandEncoder {
  beginRenderPass(descriptor: GPURenderPassDescriptor): GPURenderPassEncoder;
}

export interface GPUQueue {
  writeBuffer(buffer: GPUBuffer, offset: number, data: ArrayBufferView): void;
  /** (A box of it, from `origin` on: its top left if that isn't given.) */
  writeTexture(
    destination: { texture: GPUTexture; origin?: [number, number] },
    data: ArrayBufferView,
    layout: { offset?: number; bytesPerRow: number },
    size: number[],
  ): void;
}

export interface GPUDevice {
  readonly features: { has(name: "timestamp-query"): boolean };
  /** Kept when the device is of no more use. */
  readonly lost: PromiseLike<{ reason: string; message: string }>;
  /** What was asked of it and couldn't be done. */
  onuncapturederror: ((e: { error: { message: string } }) => void) | null;
  readonly queue: GPUQueue;
  createBuffer(descriptor: { size: number; usage: number }): GPUBuffer;
  createTexture(descriptor: {
    size: number[];
    format: GPUTextureFormat;
    sampleCount?: number;
    usage: number;
  }): GPUTexture;
  createSampler(descriptor: {
    magFilter?: "linear" | "nearest";
    minFilter?: "linear" | "nearest";
  }): GPUSampler;
  createShaderModule(descriptor: { code: string }): GPUShaderModule;
  createBindGroupLayout(descriptor: {
    entries: GPUBindGroupLayoutEntry[];
  }): GPUBindGroupLayout;
  createPipelineLayout(descriptor: {
    bindGroupLayouts: GPUBindGroupLayout[];
  }): GPUPipelineLayout;
  createBindGroup(descriptor: {
    layout: GPUBindGroupLayout;
    entries: GPUBindGroupEntry[];
  }): GPUBindGroup;
  createRenderPipeline(
    descriptor: GPURenderPipelineDescriptor,
  ): GPURenderPipeline;
  /**
   * Has pipelines ready to be drawn with, one after the other, and the agent
   * goes on with whatever else there is in between. Only of a device whose
   * shaders are compiled in the agent: else that's done all at once when one
   * is first drawn with, which can take a while. It may be broken as the
   * device is lost, or a shader can't be compiled.
   */
  compiled?(pipelines: readonly GPURenderPipeline[]): Promise<void>;
  createQuerySet(descriptor: { type: "timestamp"; count: 2 }): GPUQuerySet;
  createCommandEncoder(): GPUCommandEncoder;
  destroy(): void;
}

/** How what was drawn gets to the screen without coming back: the compositor's way (@/compositor). */
export interface Presenter {
  /** A picture that can be shown, rendered into. */
  CreateScreen(width: number, height: number): GPUTexture;
  /**
   * Has the GPU do what was encoded, and then shows `texture`, of which
   * `box` is another than what was shown before. The promise is kept when
   * that's drawn, with how long the GPU took by `times` (ms; null if it
   * doesn't say); it's broken if the GPU was lost.
   */
  Show(
    encoder: GPUCommandEncoder,
    texture: GPUTexture,
    box: Rect,
    times: GPUQuerySet | null,
  ): Promise<number | null>;
  /** The screen's memory is shown again. */
  Hide(): void;
}

/** How what was drawn gets to the app: the shortest way there is on a platform. */
export interface Readback {
  /**
   * Has the GPU do what was encoded, and then puts the pixels of a box of
   * `texture` (bgra8unorm, a COPY_SRC) in `pixels`, which has a picture of
   * the texture's size, where they are in it. The promise is kept when
   * they're there, with how long the GPU took by `times` (ms; null if it
   * doesn't say).
   */
  Submit(
    encoder: GPUCommandEncoder,
    texture: GPUTexture,
    box: Rect,
    pixels: Uint32Array,
    times: GPUQuerySet | null,
  ): Promise<number | null>;
}
