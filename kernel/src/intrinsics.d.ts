// Types for the intrinsics jsosc provides (compiler/src/codegen.rs, INTRINSICS).
declare module "jsos:intrinsics" {
  /** Writes ToString(value) and a newline to the console (COM1 in the kernel). */
  export function print(value: unknown): void;
  /** Forces a garbage collection. */
  export function gc(): void;

  // Kernel internals (kernel/platform/fb.c, font.c): use them through src/fb.ts.
  // Drawing goes to a back buffer; colors are 0xRRGGBB.

  /** Framebuffer width in logical pixels (the screen's divided by fbScale), 0 if there is no framebuffer. */
  export function fbWidth(): number;
  /** Framebuffer height in logical pixels, 0 if there is no framebuffer. */
  export function fbHeight(): number;
  /** The screen's own width in pixels, 0 if there is no framebuffer. */
  export function fbScreenWidth(): number;
  /** The screen's own height in pixels, 0 if there is no framebuffer. */
  export function fbScreenHeight(): number;
  /** Sets the UI scale (screen pixels a logical one, in percent, 100 to 400; the back buffer is cleared and resized, fb.ts's refreshScreen picks it up); returns the scale now. */
  export function fbScale(percent?: number): number;
  /** For font number `font` at `size`: out[0] its face (-1: no fonts), [1] the size it's drawn at, [2] the baseline from a line's top, [3] the line height, [4] 1 for a pixel face. */
  export function fontInfo(font: number, size: number, out: Float64Array): void;
  /** 1 if the strings, as one paragraph, read right to left. */
  export function fontDirection(texts: string[]): number;
  /** Shapes [text, face, size, ...] in visual order: out[0] the width, then glyph, face, size, part, x, dx, dy, advance per glyph; the glyph count, or minus the length out needs. */
  export function fontShape(
    parts: (string | number)[],
    rtl: number,
    out: Float64Array,
  ): number;
  /** A glyph's coverage at `size`, shifted right sub/4 px; box gets its offset from the pen and size (x, y, w, h); null without pixels. */
  export function fontRasterize(
    face: number,
    glyph: number,
    size: number,
    sub: number,
    box: Int32Array,
  ): Uint8Array | null;
  /** The back buffer: width * height 0xAARRGGBB pixels over the memory fbPresent copies from, or undefined without a framebuffer. */
  export function fbBackBuffer(): Uint32Array | undefined;
  /** What waits to be presented, [x0, y0, x1, y1] (empty when x0 >= x1), shared with C: fb.ts grows it as it draws on the back buffer. */
  export function fbDirty(): Int32Array;
  /** Icon file `id` (fb.c's ICON_FILES) as a view of its bytes in .rodata (never write it), or undefined. */
  export function fbIconFile(id: number): Uint8Array | undefined;
  /** Doom's shareware IWAD (kernel/platform/wad.c), a view of its bytes in .rodata (never write it). */
  export function doomWad(): Uint8Array;
  /** Image file `id` (kernel/platform/images.c, src/image.ts's IMAGE_FILES then ART_FILES) as a view of its bytes in .rodata (never write it), or undefined. */
  export function imageFile(id: number): Uint8Array | undefined;
  export function soundFile(id: number): Uint8Array | undefined;
  /** Copies what was drawn since the last present to the screen. */
  export function fbPresent(): void;
  /** A display driver's XRGB8888 framebuffer (rows `pitch` bytes apart, at physical `phys`, in RAM) as the screen: false if there is one already. fb.ts's refreshScreen picks it up. */
  export function fbAttach(
    phys: number,
    width: number,
    height: number,
    pitch: number,
  ): boolean;
  /** The screen is now this one, replacing any (a display driver's new mode): `bpp` 32 (XRGB8888), 24 (RGB888), 16 (RGB565), 15 (XRGB1555), 8 (a byte a pixel) or 4 (VGA planes, the width a multiple of 8), the last two in fbPalette's colors; rows `pitch` bytes apart. The back buffer is cleared and resized; fb.ts's refreshScreen picks it up. */
  export function fbSetMode(
    phys: number,
    width: number,
    height: number,
    pitch: number,
    bpp: number,
  ): boolean;
  /** The fixed palette an indexed screen of `bpp` bits (8 or 4) is drawn in: 256 or 16 0xRRGGBB colors, for the driver's DAC (don't write to it); undefined for other depths. */
  export function fbPalette(bpp: number): Uint32Array | undefined;
  /** The screen's physical address, 0 without one. */
  export function fbAddress(): number;
  // Flexbox layout (kernel/platform/layout.cpp, Yoga): use it through src/layout.ts.
  export function layoutNew(text: boolean): number;
  export function layoutFree(node: number): void;
  export function layoutInsert(
    parent: number,
    child: number,
    index: number,
  ): void;
  export function layoutRemove(parent: number, child: number): void;
  export function layoutDirty(node: number): void;
  export function layoutStyle(
    node: number,
    prop: number,
    value: number,
    unit: number,
  ): void;
  export function layoutCalculate(
    root: number,
    width: number,
    height: number,
    measure: (
      node: number,
      width: number,
      widthMode: number,
      height: number,
      heightMode: number,
    ) => [number, number],
  ): void;
  export function layoutResult(
    node: number,
  ): [number, number, number, number] | undefined;
  /** Shows the mouse pointer with its tip at (x, y), drawn over the screen; with no arguments, hides it. */
  export function fbCursor(x?: number, y?: number): void;
  /**
   * The pointer becomes a w x h image (at most 32 x 32, copied) with its hot
   * spot at (hx, hy): premultiplied pixels blend over the screen, and pixels
   * with no alpha but some color are XORed onto it. With no arguments, the arrow.
   */
  export function fbCursorImage(
    pixels?: Uint32Array,
    w?: number,
    h?: number,
    hx?: number,
    hy?: number,
  ): void;

  // The machine (kernel/platform/machine.c).

  /** Milliseconds since boot, from the TSC (fractional). */
  export function timeNow(): number;
  /** Milliseconds since 1970 by the real-time clock (UTC unless QEMU runs with -rtc base=localtime). */
  export function wallClock(): number;
  /** The string QEMU was given as `-fw_cfg name=opt/jsos/<name>,string=...`, if any. */
  export function bootOption(name: string): string | undefined;
  export function machineInfo(): {
    cpu: string;
    memory: number;
    tscHz: number;
    firmware: "bios" | "uefi" | null;
  };
  export function gcStats(): {
    heap: number;
    live: number;
    /** The most `live` has been. */
    peakLive: number;
    inUse: number;
    /** Collections, minor and full, and the full ones of them. */
    collections: number;
    fullCollections: number;
    /** Total time spent collecting, and the part of it spent sweeping. */
    pauseMs: number;
    sweepMs: number;
    maxPauseMs: number;
    maxSweepMs: number;
    lastPauseMs: number;
  };

  // Raw hardware (kernel/platform/hw.c), for the drivers in src/hw/. Physical
  // addresses are numbers; 64-bit registers come in 32-bit halves.

  /** `in` from an I/O port; width is 8, 16 or 32 (bits). */
  export function portRead(port: number, width: 8 | 16 | 32): number;
  /** `out` to an I/O port. */
  export function portWrite(
    port: number,
    width: 8 | 16 | 32,
    value: number,
  ): void;
  /** The low 32 bits of an MSR, or the high ones if `high`. */
  export function msrRead(msr: number, high: boolean): number;
  export function msrWrite(msr: number, low: number, high: number): void;
  /** Register `reg` (0 eax, 1 ebx, 2 ecx, 3 edx) of CPUID leaf/subleaf. */
  export function cpuid(
    leaf: number,
    subleaf: number,
    reg: 0 | 1 | 2 | 3,
  ): number;
  /**
   * Makes physical memory [addr, addr + length) accessible to physRead and
   * physWrite (device registers want `uncached`). Already mapped pages keep
   * their mapping.
   */
  export function mapPhys(
    addr: number,
    length: number,
    uncached: boolean,
  ): void;
  /** 8, 16 or 32 bits of physical memory (mapped with mapPhys). */
  export function physRead(addr: number, width: 8 | 16 | 32): number;
  export function physWrite(
    addr: number,
    width: 8 | 16 | 32,
    value: number,
  ): void;
  /**
   * `bytes` (rounded up to whole pages) of zeroed, page-aligned, physically
   * contiguous memory for a device to read and write, and its physical
   * address; undefined if there is none (or none below 4 GiB, if
   * `below4G`). Never freed. With `shared`, the bytes are a
   * SharedArrayBuffer, which a message passes to another agent as it is.
   * Use it through src/hw/dma.ts.
   */
  export function dmaAlloc(
    bytes: number,
    below4G: boolean,
    shared: false,
  ): { bytes: Uint8Array; phys: number } | undefined;
  export function dmaAlloc(
    bytes: number,
    below4G: boolean,
    shared: true,
  ): { bytes: SharedArrayBuffer; phys: number } | undefined;
  // Running programs (kernel/platform/user.c).

  /** `bytes` of zeroed, page-aligned, contiguous memory, its address (two unsigned halves) and its physical one; never freed. Undefined if there isn't that much. */
  export function rawMemory(
    bytes: number,
  ): { bytes: Uint8Array; lo: number; hi: number; phys: number } | undefined;
  /** A view of what another agent's rawMemory gave it. */
  export function rawMemoryAt(
    lo: number,
    hi: number,
    bytes: number,
  ): { bytes: Uint8Array; lo: number; hi: number; phys: number };
  /** Programs can be run from now on: the bytes a thread's context takes (platform/user.h), or 0 if the CPU can't run them. */
  export function userBegin(): number;
  /** The page at that address (of rawMemory's) is the top table of an address space: its lower half is cleared, the kernel's is the kernel's. */
  export function userRoot(lo: number, hi: number): void;
  /** It isn't any more. */
  export function userForget(lo: number, hi: number): void;
  /** What the CPU knows of where an address of the address space that ran last is goes; of all of it. */
  export function userFlush(address: number): void;
  export function userFlushAll(): void;
  /** The page at that address was written, and may be run by programs. */
  export function userCode(lo: number, hi: number): void;
  /** Runs the thread whose context (platform/user.h) is at that address in the address space whose top table is at the other, until something stops it or `until` (timeNow() ms): why. */
  export function userRun(
    lo: number,
    hi: number,
    rootLo: number,
    rootHi: number,
    until: number,
  ): number;
  /** A full memory barrier, which compiled code doesn't move loads or stores across: see src/hw/dma.ts. */
  export function dmaBarrier(): void;
  /** The ACPI RSDP's physical address (0 if the firmware has none). */
  export function acpiRsdp(): number;
  /** Runs queued promise jobs and microtasks until there are none (runtime/src/promise.c). A queueMicrotask callback's throw comes out; the rest stay queued. */
  export function runMicrotasks(): void;
  /** The reasons of rejected promises that still have no handler, oldest first; forgets them. */
  export function takeUnhandledRejections(): unknown[];
  /** The flattened device tree blob's physical address (0 if there is none). */
  export function fdtAddress(): number;
  /** Stops the CPU for good. */
  export function halt(): never;
  /** VMware's backdoor hypercall (QEMU's vmport): [eax, ebx, ecx, edx] after it. */
  export function vmwareBackdoor(
    command: number,
    arg: number,
  ): [number, number, number, number];

  // Interrupts (kernel/platform/irq.c records them, src/hw/irq/irq.ts dispatches).

  /** The local APIC's registers are at physical `lapic` (mapped): interrupts send their EOI there. */
  export function irqController(lapic: number): void;
  /** `vector` is a level-triggered line, `pin` of the IOAPIC at physical `ioapic`: mask it on arrival (0 forgets). */
  export function irqLevel(vector: number, ioapic: number, pin: number): void;
  // aarch64's GIC (kernel/platform/aarch64/gic.c): INTIDs are the vectors.
  /** [version (2 or 3), INTIDs the distributor has, the controller's phandle (0 if none)], or undefined without a GIC. */
  export function gicInfo(): [number, number, number] | undefined;
  /** An SPI's trigger set (PPIs keep theirs), then enabled. Taken interrupts are disabled until gicEnable. */
  export function gicLine(intid: number, edge: boolean): void;
  export function gicEnable(intid: number, on: boolean): void;
  /** Makes it pending, as its device would (the self-test). */
  export function gicPend(intid: number): void;
  // loongarch64's EIOINTC (kernel/platform/loongarch64/eiointc.c): its vectors are the vectors.
  /** [vectors, the controller's phandle (0 if none)], or undefined without an EIOINTC. */
  export function eiointcInfo(): [number, number] | undefined;
  /** Enables a vector; a level-triggered line's is disabled as it's taken, until irqDone. */
  export function eiointcLine(vector: number, level: boolean): void;
  export function eiointcEnable(vector: number, on: boolean): void;
  /** aarch64: a PSCI function through the device tree's conduit (hvc or smc): its x0, or -1 without PSCI. */
  export function psciCall(
    fn: number,
    a1: number,
    a2: number,
    a3: number,
  ): number;
  /** Interrupts on (sti) or off (cli). */
  export function irqEnable(on: boolean): void;
  /** The lowest of the current agent's vectors that arrived and haven't been taken, or -1. */
  export function irqTake(): number;
  /** `vector`'s interrupts are agent `agent`'s from now on (its driver's): irqTake gives them to it, and they wake it. */
  export function irqOwner(vector: number, agent: number): void;
  /** `vector`'s handlers ran: a line the entry held off (an IOAPIC's level-triggered pin, a GIC interrupt) may interrupt again. */
  export function irqDone(vector: number): void;
  /** Gives the CPU to other agents (or halts) until an interrupt or `until` (timeNow() ms; Infinity: none). */
  export function irqWait(until: number): void;
  /** A new agent (a JS world of its own, preemptively scheduled) running module `id`, a worker's entry, with a worker's priority (0), a service's (1: above workers') or a driver's (2: above services'), an app's (kept out of the memory the system keeps for itself, as what it starts is) or not: its number, -1 if there's no such module, -2 if there's no memory for it. */
  export function agentSpawn(
    id: string,
    priority: 0 | 1 | 2,
    app: boolean,
  ): number;
  /** Whether agent `n` is still running (its module, then its event loop). */
  export function agentAlive(n: number): boolean;
  /** Ends agent `n` and frees all it had (the current one: never returns); false if there's no such agent. */
  export function agentKill(n: number): boolean;
  /** The current agent's number: 0 for the main program. */
  export function agentId(): number;
  /** The number of the agent that started this one: -1 for the main program. */
  export function agentParent(): number;
  /** What the current agent runs once its module and the jobs it queued are done: its event loop. */
  export function agentLoop(fn: () => void): void;
  /** Queues a copy of `bytes` for agent `n` (kind 0: data, 1: an error's text); false if there's no such agent. */
  export function agentPost(
    n: number,
    kind: number,
    bytes: Uint8Array,
  ): boolean;
  /** The current agent's oldest message, or null. */
  export function agentReceive(): {
    from: number;
    kind: number;
    data: Uint8Array;
  } | null;
  /** Whether there's one. */
  export function agentMail(): boolean;
  /** Gives the CPU up until a message arrives or `until` (timeNow() ms; Infinity: none). */
  export function agentWait(until: number): void;
  /** Whether every other agent waits for a message, with none queued and no deadline. */
  export function agentsQuiet(): boolean;
  /** The numbers of the other agents that aren't quiet (running, waiting for a deadline, or with messages queued). */
  export function agentsBusy(): number[];
  /** Whether the scripted boot's virtual clock is in use (workers' timers then follow it). */
  export function clockVirtual(): boolean;
  /** Where the virtual clock is, in ms. */
  export function clockNow(): number;
  /** Moves the virtual clock (agent 0), waking agents whose next timer is due. */
  export function clockSet(ms: number): void;
  /** When the current agent's next timer is due on the virtual clock (Infinity: none). */
  export function agentNextTimer(ms: number): void;
  /** The earliest next timer of the other agents on the virtual clock (Infinity: none). */
  export function agentsNextTimer(): number;
  /** A reference to a SharedArrayBuffer's memory, for another agent's sharedAdopt (each handle once). */
  export function sharedHandle(sab: SharedArrayBuffer): number;
  /** A SharedArrayBuffer over the memory a sharedHandle names, taking its reference over. */
  export function sharedAdopt(handle: number): SharedArrayBuffer;
  /** Samples where the CPU is, `hz` times a second, on the LAPIC timer (make perf only: nothing else may use the timer). */
  export function profileStart(hz: number): void;
  /** Stops sampling and prints the counts ("profile: rip count", hex) for tools/profile.py. */
  export function profileDump(): void;
}

// jpeg-js's types mention node's Buffer; the kernel never makes one (it decodes with `useTArray`).
declare type Buffer = Uint8Array;
