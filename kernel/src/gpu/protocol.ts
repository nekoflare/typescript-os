// What a GPU's driver's agent (gpu.ts) and those who draw with it (client.ts)
// say to each other, and how. It's apart from both as it's all that code
// shared with the web needs of them: nothing of the hardware's is imported.
import type { Rect } from "@/gfx/context";
import type { ResourceDesc, Transfer } from "@/posix/renderer";

/** A stretch of memory, by its physical address. */
export type Range = { phys: number; length: number };
/** `error` is what the device said if it couldn't do it. */
export type Done = (error: string | null) => void;
export type Size = { width: number; height: number };

/** How a GPU is drawn with: by virgl's commands (gpu.ts), or by its own, which are an Intel Arc's (native/, for programs' xe drivers). */
export type GpuKind = "virgl" | "xe";
/** A GPU as agent 0 says it: how it's drawn with, the agent that has it, its number there, its device's place in the tree, and on PCI ("0000:00:01.0"; null: it isn't), and whether it has the screen, so that what it draws can be shown there. */
export type GpuInfo = {
  kind: GpuKind;
  agent: number;
  gpu: number;
  path: string;
  pci: string | null;
  screen: boolean;
};

// What clients say in a batch ("gpu.do"), each an array that begins with one
// of these.
export const OPEN_CONTEXT = 0; // context
export const CLOSE_CONTEXT = 1; // context
export const ATTACH = 2; // context, resource
export const DETACH = 3; // context, resource
export const CREATE = 4; // resource, ResourceDesc
export const BACK = 5; // resource, addresses and lengths (Float64Array)
export const DESTROY = 6; // resource, token
export const SUBMIT = 7; // context, address, length, token
export const TRANSFER = 8; // context, resource, Transfer, to the host, token
export const FREE = 9; // address
export const SHOW = 10; // resource, size, box, token
export const HIDE = 11;
export type Op =
  | [typeof OPEN_CONTEXT | typeof CLOSE_CONTEXT, number]
  | [typeof ATTACH | typeof DETACH, number, number]
  | [typeof CREATE, number, ResourceDesc]
  | [typeof BACK, number, Float64Array]
  | [typeof DESTROY, number, number]
  | [typeof SUBMIT, number, number, number, number]
  | [typeof TRANSFER, number, number, Transfer, boolean, number]
  | [typeof FREE, number]
  | [typeof SHOW, number, Size, Rect, number]
  | [typeof HIDE];

/** What a client is given when it opens a GPU. */
export type Opened = {
  client: number;
  /** Its contexts' and resources' numbers are from this on, OWN of them. */
  first: number;
  capabilities: Map<number, Uint8Array>;
  ranges: number;
};
/** How many numbers a client has of its own, for contexts and for resources. */
export const OWN = 1 << 20;
