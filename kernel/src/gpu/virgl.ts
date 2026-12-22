// A GPU that's drawn with by virgl's commands (virgl_protocol.h, with shaders
// as TGSI's text), as whoever draws with it has it: a context of its own on
// it, the resources it made, and memory that both can reach, through which
// what's in a resource goes there and back. A virtio GPU is one
// (hw/display/virtio-gpu.ts), whose commands the host's virglrenderer
// carries out; the tests' is that alone (tests/virgl/vtest.ts).
//
// What it's told is done in order. Nothing is answered but what's waited for
// (download, finished): a command that couldn't be done breaks the context,
// and those promises then.
import type { ResourceDesc, Transfer } from "@/posix/renderer";

/** Memory the GPU's side reads and writes, too: what's in a resource that has it goes there and back, and where in it is a Transfer's offset. */
export type GpuMemory = { readonly bytes: Uint8Array };

export interface Virgl {
  /** union virgl_caps (virgl_hw.h), its second version: what it can. */
  readonly capabilities: Uint8Array;
  /** `bytes` of memory, not zeroed; a page's multiple at least. Throws a RangeError if there isn't that much. */
  memory(bytes: number): GpuMemory;
  /** It's of no more use here: resources that had it were destroyed. */
  free(memory: GpuMemory): void;
  /** Makes a resource, and says its number, by which commands name it. */
  create(desc: ResourceDesc, memory?: GpuMemory): number;
  destroy(resource: number): void;
  /** Has the context carry out commands. */
  submit(commands: Uint32Array): void;
  /** From its memory to the resource, before what it's told after that; the memory may be written again when `finished` says so. */
  upload(resource: number, t: Transfer): void;
  /** And back, once what it was told before that is drawn: it's there when the promise is kept. */
  download(resource: number, t: Transfer): Promise<void>;
  /** Kept when what it was told so far is done. */
  finished(): Promise<void>;
  /** Lets go of the context, its resources and its memory. */
  close(): void;
}
