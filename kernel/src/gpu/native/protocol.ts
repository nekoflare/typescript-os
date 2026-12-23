// What a GPU that's drawn with by its own commands (a driver in its agent:
// drivers/arc) and who draws with it (the POSIX kernel, for programs) say to
// each other: address spaces, buffers, queues, and jobs that are batches at
// an address. It's the other kind beside virgl's (../gpu.ts), with which it
// has nothing in common but that clients speak to the driver's agent
// themselves, that they give their own numbers, and that what's done is told
// by these.
//
// Nothing of a batch is looked into: what it can reach is its address space,
// and that has only what its client bound. Video memory a client is given
// was cleared by the GPU.
import type { Done, Range } from "../protocol";
export type { Done, Range };

/** A client's own number for something that will be done: growing, from 1. A job or a bind may wait for some. */
export type Token = number;

/** Kinds of queues, as <drm/xe_drm.h> numbers them. */
export const RENDER = 0;
export const COPY = 1;
export const COMPUTE = 4;
export type Kind = typeof RENDER | typeof COPY | typeof COMPUTE;

export type NativeTopology = {
  /** Cores that draw, that compute: a bit each. */
  geometry: Uint32Array;
  compute: Uint32Array;
  /** EUs of a core, a bit each. */
  eus: number;
  nodes: number;
  banks: number;
};

/** What there is, as programs' drivers ask for it. */
export type NativeFacts = {
  device: number;
  revision: number;
  subsystem: [number, number];
  /** Graphics' GMD_ID. */
  gmdid: number;
  /** "0000:0c:00.0" */
  pci: string;
  /** The timestamps' clock. */
  clockHz: number;
  /** Bytes there are for clients, and of those the CPU can reach. */
  vram: { total: number; visible: number };
  /** Those programs may use, by their logical numbers. */
  engines: { kind: Kind; instance: number }[];
  topology: NativeTopology;
  /** GuC's table of the hardware, as it is, and the version of what's said to it. */
  table: Uint8Array;
  submission: [number, number, number];
};

/** One change of an address space: [va, va + size), 4 KiB pages. */
export type Bind = {
  va: number;
  size: number;
  /** The page attribute table's index: the driver refuses those that programs mustn't have. */
  pat: number;
  write: boolean;
  /** A stretch of a buffer; what reads as 0; or nothing any more. */
  what: { buffer: number; offset: number } | "null" | "none";
};

/** A picture's rows, linear, in two buffers. */
export type CopyRows = {
  offset: number;
  stride: number;
  toOffset: number;
  toStride: number;
  /** Bytes, and rows. */
  width: number;
  height: number;
  /** What the source is read by: 12 for video memory that may be compressed. */
  pat: number;
};

/** A picture in a buffer, from its beginning on, for the screen: XRGB8888, linear, `stride` bytes a row, a multiple of 64. */
export type Picture = { width: number; height: number; stride: number };

/** What a queue is made with. `priority` 0 is the highest, 3 the lowest. */
export type QueueOptions = {
  instance: number;
  priority: number;
  noStateCacheFix: boolean;
};

// What clients say in a batch ("native.do"), each an array that begins with
// one of these. The numbers of spaces, buffers and queues are the client's.
export const MAKE_SPACE = 0; // space, scratch
export const END_SPACE = 1; // space
export const ADOPT = 2; // buffer, addresses and lengths (Float64Array)
export const FREE = 3; // buffer, token
export const MAKE_QUEUE = 4; // queue, space, kind, options
export const END_QUEUE = 5; // queue
export const BIND = 6; // space, binds, waits, token
export const RUN = 7; // queue, batch, waits, token
export const COPY_ROWS = 8; // from, to, rows, waits, token
export const SHOW = 9; // buffer, picture, waits, token
export const HIDE = 10;
export type NativeOp =
  | [typeof MAKE_SPACE, number, boolean]
  | [typeof END_SPACE | typeof END_QUEUE, number]
  | [typeof ADOPT, number, Float64Array]
  | [typeof FREE, number, Token]
  | [typeof MAKE_QUEUE, number, number, Kind, QueueOptions]
  | [typeof BIND, number, readonly Bind[], readonly Token[], Token]
  | [typeof RUN, number, number | null, readonly Token[], Token]
  | [typeof COPY_ROWS, number, number, CopyRows, readonly Token[], Token]
  | [typeof SHOW, number, Picture, readonly Token[], Token]
  | [typeof HIDE];

/** Where a buffer is: in video memory; in pages of the machine's, wherever there are some; or in one stretch of those, which its client has as memory, too. */
export type Where = "vram" | "system" | "shared";
/** What a client is told of a buffer: where its pages are, and `shared` ones' bytes. */
export type NativeMade = { ranges: Range[]; bytes?: SharedArrayBuffer };

/** What a client is given when it opens one. */
export type NativeOpened = { client: number; facts: NativeFacts };
