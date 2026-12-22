// What the DRM driver (drm.ts) draws with: whoever has the GPU. It takes the
// commands Mesa's virgl driver writes (virgl_protocol.h), and has the
// resources they name; programs' memory of them is the kernel's.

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

export interface Renderer {
  /** union virgl_caps (virgl_hw.h): what it can. */
  readonly capabilities: Uint8Array;
  /** Whether there can be one like that. */
  create(resource: number, desc: ResourceDesc): boolean;
  destroy(resource: number): void;
  /** Somebody's state: contexts of theirs, and the objects in them. */
  open(): number;
  close(context: number): void;
  execute(context: number, commands: Uint32Array, m: Memories): void;
  /** From memory to the resource. */
  upload(resource: number, from: Memory, t: Transfer): void;
  /** `done` when what it was told so far is drawn. */
  finished(done: () => void): void;
  /** And back; `done` when it's there. */
  download(resource: number, to: Memory, t: Transfer, done: () => void): void;
}
