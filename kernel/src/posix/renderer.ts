// What the DRM driver (drm.ts) draws with: whoever has the GPU. It takes the
// commands Mesa's virgl driver writes (virgl_protocol.h), and has the
// resources they name; programs' memory of them is the kernel's. On the web
// it's platform/web/virgl/renderer.ts, by WebGPU; natively gpu.ts here, for a
// GPU that takes them as they are.
import type { Range } from "@/gpu/protocol";

/** A program's memory of a resource: pages it may have mapped. */
export type Memory = {
  read(out: Uint8Array, pos: number): number;
  write(data: Uint8Array, pos: number): number;
};
export type Box = {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  d: number;
};
/** Which part of a resource goes where in its memory; strides of 0 are a whole level's. */
export type Transfer = {
  level: number;
  box: Box;
  offset: number;
  stride: number;
  layerStride: number;
};
/** Gallium's: a target (enum pipe_texture_target), one of virgl's formats, and what it's for (VIRGL_BIND_*). */
export type ResourceDesc = {
  target: number;
  format: number;
  bind: number;
  width: number;
  height: number;
  depth: number;
  layers: number;
  lastLevel: number;
  samples: number;
};
/** What commands need of the kernel. */
export type Memories = {
  /** A resource's memory; null if whose commands they are has no such resource. */
  memory(resource: number): Memory | null;
  /** Something's on its way to it: what's returned is called when it's there. */
  busy(resource: number): () => void;
};

/** All of a resource's memory, for a GPU that gets at it itself. */
export type Backing = Memory & {
  /** Where it is, all its pages made; null if there's no room for them. They're there until `release`. */
  ranges(): Range[] | null;
  /** Its resource is gone, for the GPU too. */
  release(): void;
};

/** Who a card's driver is, as DRM has it. */
export type DriverDesc = {
  name: string;
  version: readonly [number, number, number];
  description: string;
  /** Where the card is ("pci:0000:00:01.0"), or empty. */
  unique: string;
  /** Whether there's enough of OpenGL that programs get it unasked, and not the CPU's. */
  complete: boolean;
};
/** The web's, which a GPU has there even if nobody draws with it. */
export const WEBGPU: DriverDesc = {
  name: "webgpu",
  version: [0, 0, 1],
  description: "WebGPU, the browser's",
  // (Where it is on a bus the browser doesn't say.)
  unique: "",
  complete: false,
};

export interface Renderer {
  readonly driver: DriverDesc;
  /** union virgl_caps (virgl_hw.h): what it can. */
  readonly capabilities: Uint8Array;
  /** Whether it gets at programs' memory itself, some time after it was told to: buffers are busy until it's `finished`. */
  readonly direct: boolean;
  /** Makes a resource: its number, by which commands name it, or null if there can't be one like that. */
  create(desc: ResourceDesc, memory: Backing): number | null;
  destroy(resource: number): void;
  /** A program will use a resource's memory: whether there's room for it. */
  back(resource: number): boolean;
  /** Somebody's state: contexts of theirs, and the objects in them. */
  open(): number;
  close(context: number): void;
  /** What a context's commands may name; a buffer that was shared may be in many. */
  attach(context: number, resource: number): void;
  detach(context: number, resource: number): void;
  execute(context: number, commands: Uint32Array, m: Memories): void;
  /** From memory to the resource. */
  upload(resource: number, from: Memory, t: Transfer): void;
  /** `done` when what it was told so far is drawn. */
  finished(done: () => void): void;
  /** And back; `done` when it's there. */
  download(resource: number, to: Memory, t: Transfer, done: () => void): void;
}
