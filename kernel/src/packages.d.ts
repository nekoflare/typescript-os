// The npm packages in the kernel, put in by the build (kernel/Makefile,
// tools/packages.mjs, from esbuild's metafile and package-lock.json).

type NpmPackage = {
  name: string;
  version: string;
  license: string;
  description: string;
  author: string;
  homepage: string;
  /** Packages (or "jsos-kernel") that depend on it. */
  dependents: string[];
};

type BundledPackage = NpmPackage & {
  /** Bytes of the bundle that are this package's code. */
  bytes: number;
  /** How many of its files went in. */
  files: number;
};

declare const __JSOS_PACKAGES__: {
  /** Compiled into the kernel, biggest first. */
  bundled: BundledPackage[];
  /** What builds the kernel (devDependencies and theirs). */
  build: NpmPackage[];
  /** Bytes of the bundle that are the kernel's own code. */
  ownBytes: number;
  totalBytes: number;
};

// js-chess-engine 1.x ships no types; this is the part the Chess app uses.
declare module "js-chess-engine/lib/js-chess-engine.mjs" {
  export class Game {
    constructor(configuration?: object | string);
    /** Legal moves, by square ("E2": ["E3", "E4"]), for the side to move. */
    moves(): Record<string, string[]>;
    move(from: string, to: string): Record<string, string>;
    /** Plays the engine's move at `level` (0-4) and returns it. */
    aiMove(level?: number): Record<string, string>;
    exportJson(): {
      turn: "white" | "black";
      isFinished: boolean;
      check: boolean;
      checkMate: boolean;
      pieces: Record<string, string>;
    };
  }
}

// omggif ships no types; this is the part the GIF decoder uses.
declare module "omggif" {
  export class GifReader {
    constructor(buf: Uint8Array);
    width: number;
    height: number;
    numFrames(): number;
    /** delay is in 1/100 s; disposal 0-3. */
    frameInfo(n: number): { x: number; y: number; width: number; height: number; delay: number; disposal: number; transparent_index: number | null };
    /** Draws the frame's non-transparent pixels onto a width x height RGBA buffer. */
    decodeAndBlitFrameRGBA(n: number, pixels: Uint8Array): void;
  }
}

// jsvpx ships no types; this is the part the VP8 decoder uses (media/vp8.ts).
declare module "jsvpx" {
  /** A decoded frame: I420 planes in one buffer, which the decoder reuses for later frames. */
  export type VpxImage = {
    /** Display size. */
    d_w: number;
    d_h: number;
    img_data: Uint8Array;
    /** Where the Y, U and V planes start in img_data, and their strides. */
    planes_off: Int32Array;
    stride: Int32Array;
  };
  export default class JsVpx {
    /** Decodes one VP8 frame; the frame to show, or undefined (an invisible frame). */
    decode(frame: Uint8Array | ArrayBuffer): VpxImage | undefined;
  }
}
