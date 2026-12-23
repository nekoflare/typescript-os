// The pointer, drawn by the display (display/intel_cursor.c:652): 64, 128 or
// 256 pixels a side, premultiplied ARGB (what @/display gives isn't).
// CURCNTR, CURPOS, and CURBASE last, always all three: it's CURBASE that
// makes a move happen.
import type { HardwareCursor } from "@/display-adapter";
import { flushL2 } from "../cache";
import {
  CURBASE,
  CURCNTR,
  CURPOS,
  CURSURFLIVE,
  CUR_BUF_CFG,
  CUR_WM,
  CUR_WM_TRANS,
} from "../regs";
import type { Block, Card, Mapped } from "../types";
import { beforeVblank } from "./plane";
import { NO_ROOM, POINTER, bufferConfig } from "./watermarks";
import type { Allocation } from "./watermarks";

/** MCURSOR_MODE_256_ARGB_AX */
const ARGB_256 = 0x23;
const BYTES = POINTER * POINTER * 4;

/** One of its two images, and how much of it isn't clear. */
type Image = {
  readonly block: Block;
  readonly mapped: Mapped;
  readonly pixels: Uint32Array;
  width: number;
  height: number;
};

/** The pointer, and what the display does with it when its mode changes. */
export interface Pointer extends HardwareCursor {
  /** Off, whatever it's told, and without a part of the display's buffer. */
  pause(): void;
  /** As it's been told again, with that part. */
  resume(a: Allocation): void;
}

/** A coordinate of CURPOS: its size, and its sign apart. */
const signed = (v: number): number =>
  v < 0 ? 0x8000 + Math.min(-v, 0x7fff) : Math.min(v, 0x7fff);
export const positionOf = (x: number, y: number): number =>
  signed(y) * 65536 + signed(x);

/** Straight alpha to premultiplied: what the plane blends. */
export function premultiplied(p: number): number {
  const a = p >>> 24;
  if (a === 0) return 0;
  if (a === 255) return p >>> 0;
  const by = (v: number): number => Math.round((v * a) / 255);
  return (
    a * 2 ** 24 +
    by((p >>> 16) & 0xff) * 65536 +
    by((p >>> 8) & 0xff) * 256 +
    by(p & 0xff)
  );
}

/** Its part of the display's buffer (skl_write_cursor_wm, :619): from the next CURBASE on. */
function giveRoom(card: Card, pipe: number, a: Allocation): void {
  const { regs } = card;
  CUR_WM.forEach((l, i) => regs.write(l[pipe]!, a.levels[i] ?? 0));
  regs.write(CUR_WM_TRANS[pipe]!, a.transition);
  regs.write(CUR_BUF_CFG[pipe]!, bufferConfig(a));
}
function arm(
  card: Card,
  pipe: number,
  control: number,
  position: number,
  base: number,
): void {
  const { regs } = card;
  regs.together(() => {
    regs.write(CURCNTR[pipe]!, control);
    regs.write(CURPOS[pipe]!, position);
    regs.write(CURBASE[pipe]!, base);
  });
}

class ArcPointer implements Pointer {
  readonly size = POINTER;
  private readonly images: readonly [Image, Image];
  /** Which was given to the display last; -1: there's been none. */
  private now = -1;
  private hot = { x: 0, y: 0 };
  private at: { x: number; y: number } | null = null;
  private paused = false;
  /** What CURCNTR is. */
  private control = 0;

  constructor(
    private readonly card: Card,
    private readonly pipe: number,
    a: Allocation,
  ) {
    const image = (n: number): Image => {
      const what = `the pointer's image ${n}`;
      const block = card.vram.take(BYTES, 4096, what);
      card.vram.clear(block);
      return {
        block,
        mapped: card.ggtt.map(
          [{ at: block.at, size: block.size, system: false }],
          "display",
          what,
        ),
        pixels: card.vram.words(block),
        width: 0,
        height: 0,
      };
    };
    this.images = [image(1), image(2)];
    giveRoom(card, pipe, a);
    this.show();
  }

  /** The display is given what it's to show. */
  private show(): void {
    const { card, pipe, at, hot } = this;
    if (this.paused) return;
    const on = at !== null && this.now >= 0;
    const control = on ? ARGB_256 : 0;
    const base = on ? this.images[this.now]!.mapped.at : 0;
    // (A move alone may be cut in two by a vblank: it's seen a frame later.)
    if (control !== this.control) beforeVblank(card, pipe);
    arm(
      card,
      pipe,
      control,
      on ? positionOf(at.x - hot.x, at.y - hot.y) : 0,
      base,
    );
    this.control = control;
  }

  image(
    pixels: Uint32Array,
    w: number,
    h: number,
    hx: number,
    hy: number,
  ): void {
    if (!(w > 0 && h > 0 && w <= POINTER && h <= POINTER)) return;
    if (pixels.length < w * h) return;
    const { card, pipe } = this;
    card.regs.quietly(() => {
      // Into the one that isn't on the screen, which may be the one given last.
      const live = Math.floor(card.regs.read(CURSURFLIVE[pipe]!) / 4096) * 4096;
      const next =
        this.now >= 0 && live === this.images[this.now]!.mapped.at
          ? 1 - this.now
          : Math.max(this.now, 0);
      const to = this.images[next]!;
      const wide = Math.max(w, to.width);
      const high = Math.max(h, to.height);
      for (let y = 0; y < high; y++)
        for (let x = 0; x < wide; x++)
          to.pixels[y * POINTER + x] =
            x < w && y < h ? premultiplied(pixels[y * w + x]!) : 0;
      to.width = w;
      to.height = h;
      flushL2(card);
      card.regs.post();
      this.now = next;
      this.hot = { x: hx, y: hy };
      this.show();
    });
  }

  move(x?: number, y?: number): void {
    this.at = x === undefined || y === undefined ? null : { x, y };
    this.card.regs.quietly(() => this.show());
  }

  pause(): void {
    this.paused = true;
    this.control = 0;
    hideCursor(this.card, this.pipe);
  }
  resume(a: Allocation): void {
    this.paused = false;
    giveRoom(this.card, this.pipe, a);
    this.show();
  }
}

/**
 * Step `pointer`: once the plane has made room (`a`, see allocate()) and two
 * vblanks went by. Two images of 256 x 256 in video memory, the one that
 * isn't shown is drawn; then flushL2 and post(), before CURBASE.
 */
export function makeCursor(card: Card, pipe: number, a: Allocation): Pointer {
  return new ArcPointer(card, pipe, a);
}
/** Off, and its part of the display's buffer given back from the next vblank on; without waiting. */
export function hideCursor(card: Card, pipe: number): void {
  giveRoom(card, pipe, NO_ROOM);
  arm(card, pipe, 0, 0, 0);
}
