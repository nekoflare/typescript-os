// What the HAL and the compositor draw with (../gpu.ts) on an Xe2 GPU, by its
// own commands: batches that the driver's agent runs as they are
// (@/gpu/native/client.ts), in an address space of the device's own. Shaders
// are compiled by compile.ts, when a pipeline is first drawn with.
//
// Everything is linear and uncompressed. Packets' layouts are state/'s.
import type { NativeClient } from "@/gpu/native/client";
import type { Range } from "@/gpu/native/protocol";
import type { GPUDevice, Presenter, Readback } from "../gpu";
import type { Options } from "./compile";

/** What the machine has to do with the GPU's memory: the kernel's way, or a test's. */
export interface Reach {
  /** A buffer's pages (NativeClient.make's ranges) as memory the CPU reads and writes; it stays until unmap(). */
  map(ranges: readonly Range[], size: number): Uint8Array;
  unmap(bytes: Uint8Array): void;
}

export type Xe2 = {
  readonly device: GPUDevice & Readback;
  /** Null: what's drawn can't be shown without being read back (so far). */
  readonly presenter: Presenter | null;
};

/** For the client's whole life: the device closes it when it's destroyed. `options`: the compiler's. */
export function createDevice(
  client: NativeClient,
  reach: Reach,
  options: Partial<Options> = {},
): Promise<Xe2> {
  void [client, reach, options];
  throw new Error("xe2: device isn't written");
}
