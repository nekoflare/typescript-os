// A GPU that's drawn with by virgl's commands (virgl_protocol.h, with shaders
// as TGSI's text), as whoever draws with it has it: a context of its own on
// it, the resources it made, and memory that both can reach, through which
// what's in a resource goes there and back. A virtio GPU is one
// (drivers/virtio-gpu/virtio-gpu.ts), whose commands the host's virglrenderer
// carries out; the tests' is that alone (tests/virgl/vtest.ts).
//
// What it's told is done in order. Nothing is answered but what's waited for
// (download, finished): a command that couldn't be done breaks the context,
// and those promises then.
//
// The desktop's may show what's in one of its resources on the screen (show),
// instead of what's in the framebuffer: nothing of it is read back.
import type { Rect } from "@/gfx/context";
import type { ResourceDesc, Transfer } from "@/posix/renderer";
import type { Size } from "./protocol";

/** Memory the GPU's side reads and writes, too: what's in a resource that has it goes there and back, and where in it is a Transfer's offset. */
export type GpuMemory = { readonly bytes: Uint8Array };

export interface Virgl {
  /** union virgl_caps (virgl_hw.h), its second version: what it can. */
  readonly capabilities: Uint8Array;
  /** Whether commands can copy from a resource's memory, too (COPY_TRANSFER3D), and not only a transfer. */
  readonly copies: boolean;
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
  /** Shows a resource as big as the screen, once what it was told before is drawn; `box` of it is another than what's shown. Not everybody's: null. */
  readonly show: ((resource: number, size: Size, box: Rect) => void) | null;
  /** The framebuffer is shown again. */
  hide(): void;
  /** Kept when what it was told so far is done. */
  finished(): Promise<void>;
  /** Lets go of the context, its resources and its memory. */
  close(): void;
}
