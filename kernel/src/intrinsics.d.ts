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
  /**
   * Draws ToString(text) on one line, shaped (with bidi reordering) in a
   * TrueType font, with the top of the line box at y. `size` is in pixels
   * per em (default 16); `font` is family * 4 + bold + 2 * italic, families
   * 0 sans, 1 monospace, 2 serif (default 0). With bg, the line box is
   * filled first; without it the background shows through. Returns the x
   * where the pen ended up (can be fractional).
   */
  export function fbText(x: number, y: number, text: unknown, fg: number, bg?: number, size?: number, font?: number): number;
  /** How far fbText would advance the pen over `text`. */
  export function fbTextWidth(text: unknown, size?: number, font?: number): number;
  /** The height of a line of text at `size`, in whole pixels. */
  export function fbLineHeight(size?: number, font?: number): number;
  /** 1 if ToString(text) is a right-to-left paragraph (by its first strong character), else 0. */
  export function fbTextDirection(text: unknown): number;
  /**
   * Draws a line of a paragraph from pieces in different styles: `parts` is
   * [text, fg, bg, font, ...] in logical order (bg undefined for none). They
   * are shaped and reordered by the bidi algorithm in a paragraph of
   * direction `rtl` (undefined: the line's own); a right-to-left line is
   * aligned to the right of `width`. The line box is that of `font`.
   */
  export function fbTextLine(
    x: number,
    y: number,
    width: number,
    parts: unknown[],
    size: number,
    font: number,
    rtl?: boolean,
  ): void;
  /** Limits C's drawing (text, icons, shapes) to [x0, x1) x [y0, y1) of the target, in its coordinates: fb.ts keeps the clip. */
  export function fbClip(x0: number, y0: number, x1: number, y1: number): void;
  /** The back buffer: width * height 0xAARRGGBB pixels over the memory C draws into, or undefined without a framebuffer. */
  export function fbBackBuffer(): Uint32Array | undefined;
  /** Marks [x0, x1) x [y0, y1) of the back buffer drawn, for fbPresent. */
  export function fbTouch(x0: number, y0: number, x1: number, y1: number): void;
  /** Copies what was drawn since the last present to the screen. */
  export function fbPresent(): void;
  /** Saves the back buffer (and what is waiting to be presented) for fbCompare. */
  export function fbSnapshot(): void;
  /** Where the back buffer differs from the snapshot by more than `tolerance` in a channel (bounding box and pixel count), or undefined; puts the snapshot back. */
  export function fbCompare(tolerance?: number): { x: number; y: number; w: number; h: number; pixels: number } | undefined;
  /** C draws into a w x h surface as if its top left were at (x, y) on the screen; with no arguments, into the back buffer. */
  export function fbTarget(pixels?: Uint32Array, w?: number, h?: number, x?: number, y?: number): void;
  /** Blends a w x h surface over the target with its top left at (x, y), clipped. */
  export function fbCompose(pixels: Uint32Array, w: number, h: number, x: number, y: number): void;
  /**
   * Draws icon `id` (fb.c's ICON_FILES) centered in the size x size square at
   * (x, y): its 32x32 image from 32 pixels up, else its 16x16 one, scaled up by
   * a whole factor; with `select`, dithered with that color (selected).
   */
  export function fbIcon(id: number, x: number, y: number, size: number, select?: number): void;
  // Flexbox layout (kernel/platform/layout.cpp, Yoga): use it through src/layout.ts.
  export function layoutNew(text: boolean): number;
  export function layoutFree(node: number): void;
  export function layoutInsert(parent: number, child: number, index: number): void;
  export function layoutRemove(parent: number, child: number): void;
  export function layoutDirty(node: number): void;
  export function layoutStyle(node: number, prop: number, value: number, unit: number): void;
  export function layoutCalculate(
    root: number,
    width: number,
    height: number,
    measure: (node: number, width: number, widthMode: number, height: number, heightMode: number) => [number, number],
  ): void;
  export function layoutResult(node: number): [number, number, number, number] | undefined;
  /** Shows the mouse pointer with its tip at (x, y), drawn over the screen; with no arguments, hides it. */
  export function fbCursor(x?: number, y?: number): void;
  /** Fills a rectangle shading from `top` to `bottom` color, row by row, with antialiased corners of radius `r`. */
  export function fbGradient(x: number, y: number, w: number, h: number, top: number, bottom: number, r?: number): void;
  /**
   * A rectangle with antialiased corners of radius `r`, filled with `fill`
   * (if given) inside a `line` outline `t` pixels thick (if t > 0).
   */
  export function fbRoundRect(
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    fill: number | undefined,
    t: number,
    line: number,
  ): void;
  /**
   * The soft shadow of a rectangle with corners of radius `r`, cast `dy`
   * pixels down: `alpha` (0-255) of black, fading out over `depth` pixels
   * around it. Skips what the rectangle covers (the box drawn on top hides it).
   */
  export function fbShadow(
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    depth: number,
    dy: number,
    alpha: number,
  ): void;

  // The machine (kernel/platform/machine.c).

  /** Milliseconds since boot, from the TSC (fractional). */
  export function timeNow(): number;
  /** Milliseconds since 1970 by the real-time clock (UTC unless QEMU runs with -rtc base=localtime). */
  export function wallClock(): number;
  /** The string QEMU was given as `-fw_cfg name=opt/jsos/<name>,string=...`, if any. */
  export function bootOption(name: string): string | undefined;
    export function machineInfo(): { cpu: string; memory: number; tscHz: number };
  export function gcStats(): { heap: number; live: number; inUse: number; collections: number };

  // Raw hardware (kernel/platform/hw.c), for the drivers in src/hw/. Physical
  // addresses are numbers; 64-bit registers come in 32-bit halves.

  /** `in` from an I/O port; width is 8, 16 or 32 (bits). */
  export function portRead(port: number, width: 8 | 16 | 32): number;
  /** `out` to an I/O port. */
  export function portWrite(port: number, width: 8 | 16 | 32, value: number): void;
  /** The low 32 bits of an MSR, or the high ones if `high`. */
  export function msrRead(msr: number, high: boolean): number;
  export function msrWrite(msr: number, low: number, high: number): void;
  /** Register `reg` (0 eax, 1 ebx, 2 ecx, 3 edx) of CPUID leaf/subleaf. */
  export function cpuid(leaf: number, subleaf: number, reg: 0 | 1 | 2 | 3): number;
  /**
   * Makes physical memory [addr, addr + length) accessible to physRead and
   * physWrite (device registers want `uncached`). Already mapped pages keep
   * their mapping.
   */
  export function mapPhys(addr: number, length: number, uncached: boolean): void;
  /** 8, 16 or 32 bits of physical memory (mapped with mapPhys). */
  export function physRead(addr: number, width: 8 | 16 | 32): number;
  export function physWrite(addr: number, width: 8 | 16 | 32, value: number): void;
  /** The ACPI RSDP's physical address (0 if the firmware has none). */
  export function acpiRsdp(): number;
  /** Stops the CPU for good. */
  export function halt(): never;
  /** VMware's backdoor hypercall (QEMU's vmport): [eax, ebx, ecx, edx] after it. */
  export function vmwareBackdoor(command: number, arg: number): [number, number, number, number];

  // Interrupts (kernel/platform/irq.c records them, src/hw/irq.ts dispatches).

  /** The local APIC's registers are at physical `lapic` (mapped): interrupts send their EOI there. */
  export function irqController(lapic: number): void;
  /** `vector` is a level-triggered line, `pin` of the IOAPIC at physical `ioapic`: mask it on arrival (0 forgets). */
  export function irqLevel(vector: number, ioapic: number, pin: number): void;
  /** Interrupts on (sti) or off (cli). */
  export function irqEnable(on: boolean): void;
  /** The lowest vector that arrived and hasn't been taken, or -1. */
  export function irqTake(): number;
  /** Halts until an interrupt or `until` (timeNow() ms; Infinity: none), arming the LAPIC timer for it. */
  export function irqWait(until: number): void;
}
