// Types for the intrinsics jsosc provides (compiler/src/codegen.rs, INTRINSICS).
declare module "jsos:intrinsics" {
  /** Writes ToString(value) and a newline to the console (COM1 in the kernel). */
  export function print(value: unknown): void;
  /** Forces a garbage collection. */
  export function gc(): void;

  // Kernel internals (kernel/platform/fb.c, font.c): use them through src/fb.ts.
  // Drawing goes to a back buffer; colors are 0xRRGGBB.

  /** Framebuffer width in pixels, 0 if there is no framebuffer. */
  export function fbWidth(): number;
  /** Framebuffer height in pixels, 0 if there is no framebuffer. */
  export function fbHeight(): number;
  /** Fills a rectangle (clipped to the screen). */
  export function fbFill(x: number, y: number, w: number, h: number, color: number): void;
  /**
   * Draws ToString(text) on one line in the kernel's TrueType font (DejaVu
   * Sans, `size` pixels per em, default 16), with the top of the line box at
   * y. With bg, the line box is filled first; without it the background
   * shows through. Returns the x where the pen ended up (can be fractional).
   */
  export function fbText(x: number, y: number, text: unknown, fg: number, bg?: number, size?: number): number;
  /** How far fbText would advance the pen over `text`. */
  export function fbTextWidth(text: unknown, size?: number): number;
  /** The height of a line of text at `size`, in whole pixels. */
  export function fbLineHeight(size?: number): number;
  /**
   * Limits later drawing to a rectangle (within the screen); with no
   * arguments, drawing may touch the whole screen again.
   */
  export function fbClip(x?: number, y?: number, w?: number, h?: number): void;
  /** Copies what was drawn since the last present to the screen. */
  export function fbPresent(): void;
}
