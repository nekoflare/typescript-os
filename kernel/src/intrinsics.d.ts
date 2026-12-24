// Types for the intrinsics jsosc provides (compiler/src/codegen.ts, INTRINSICS).
declare module "jsos:intrinsics" {
  /** Writes ToString(value) and a newline to the console (COM1 in the kernel). */
  export function print(value: unknown): void;
  /** How many bytes were ever printed. */
  export function kernelLogged(): number;
  /** The bytes from..to of all that was printed, as UTF-8, as far as they're kept (the last 256 KiB): it's the first of them that are missing. */
  export function kernelLog(from: number, to: number): Uint8Array;
  /** Forces a garbage collection. */
  export function gc(): void;

  // Kernel internals (kernel/platform/fb.c): use them through src/fb.ts.
  // Drawing goes to a back buffer; colors are 0xRRGGBB.

  /** Framebuffer width in logical pixels (the screen's divided by fbScale), 0 if there is no framebuffer. */
  export function fbWidth(): number;
  /** Framebuffer height in logical pixels, 0 if there is no framebuffer. */
  export function fbHeight(): number;
  /** The screen's own width in pixels, 0 if there is no framebuffer. */
  export function fbScreenWidth(): number;
  /** Fills the screen with a heading and lines (Latin-1), by the panic screen's glyphs: for what has to be said when there's nothing else to say it with. */
  export function fbMessage(heading: string, text: string): void;
  /** The screen's own height in pixels, 0 if there is no framebuffer. */
  export function fbScreenHeight(): number;
  /** Sets the UI scale (screen pixels a logical one, in percent, 100 to 400; the back buffer is cleared and resized, fb.ts's refreshScreen picks it up); returns the scale now. */
  export function fbScale(percent?: number): number;
  /** Font file `id` (kernel/platform/font.c; fontdata.c's, in src/font/fonts.ts's face order) as a view of its bytes in .rodata (never write it), or undefined without fonts. */
  export function fontFile(id: number): Uint8Array | undefined;
  /** The back buffer: width * height 0xAARRGGBB pixels over the memory fbPresent copies from, or undefined without a framebuffer. */
  export function fbBackBuffer(): Uint32Array | undefined;
  /** What waits to be presented, [x0, y0, x1, y1] (empty when x0 >= x1), shared with C: fb.ts grows it as it draws on the back buffer. */
  export function fbDirty(): Int32Array;
  /** What was written to the screen since it was last emptied, [x0, y0, x1, y1] in screen pixels (empty when x0 >= x1), shared with C: fb.ts reads it, for a display that has to be told (virtio-gpu), and empties it. */
  export function fbFlushed(): Int32Array;
  /** Whether the display draws the pointer itself (a cursor plane): fb.c then doesn't, though it keeps where it is and what it looks like. */
  export function fbHardwareCursor(on: boolean): void;
  /**
   * When the kernel panics (after it drew the panic screen), chain `head` of
   * a split virtqueue (`size` entries, its available ring at physical
   * `avail`) is made available and the device notified: `value` written to
   * `notify` (`how`: 0 a 16-bit memory write, 1 32-bit, 2 a 16-bit I/O
   * port). For a display that has to be told (virtio-gpu); at most 4.
   * With no arguments, none any more. False if there's no room.
   */
  export function fbPanicKick(
    avail?: number,
    size?: number,
    head?: number,
    notify?: number,
    how?: number,
    value?: number,
  ): boolean;
  /**
   * What else the panic screen takes, for a display whose driver shows memory
   * of its own (drivers/arc): after it's drawn, `writes` are done in order,
   * each three numbers: [0, address, value] writes 32 bits there,
   * [1, address, mask] waits until those bits are 0, 10 ms at most. The
   * addresses are of mapped registers; at most 32 of them. No arguments:
   * nothing any more. False if they can't be taken.
   */
  export function fbPanicScreen(writes?: Float64Array): boolean;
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
  /** The monitor's EDID as the firmware read it at boot (a view of the kernel's copy: never write it), or undefined. */
  export function fbEdid(): Uint8Array | undefined;
  /** The screen's physical address, 0 without one. */
  export function fbAddress(): number;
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
    /** Bytes of memory there are to be used. */
    memory: number;
    /** The largest piece of it, which all that's allocated is from. */
    largest: number;
    tscHz: number;
    firmware: "bios" | "uefi" | null;
    /** The partition the kernel was read from, as `root=` would name it (fs/disks.ts), or null when the bootloader didn't say. */
    bootPartition: string | null;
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
  // addresses are numbers; 64-bit registers come in 32-bit halves. (What
  // takes an instruction, port I/O, MSRs, CPUID, barriers, is `asm`.)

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
  /** One store of 64 bits, in two unsigned halves, at an address that's a multiple of 8 (a page table entry a device reads, which mustn't be seen half written). */
  export function physWrite64(addr: number, lo: number, hi: number): void;
  /**
   * [addr, addr + bytes) of a device's memory (whole pages), mapped
   * write-combined, as bytes: what's written goes out in lines, and is slow
   * to read. The same again gives the same mapping. Undefined if any of it is
   * RAM, or was mapped another way already: a page's first mapping stays (the
   * bootloader's of its framebuffer is write-combined, too). x86-64's only.
   */
  export function deviceMemory(
    addr: number,
    bytes: number,
  ): Uint8Array | undefined;
  /**
   * The 32 bits of physical memory at `addr` (4-byte aligned, mapped with
   * mapPhys) replaced with `desired` if they're `expected`, atomically (the
   * firmware's ACPI global lock): what they were.
   */
  export function physCompareExchange(
    addr: number,
    expected: number,
    desired: number,
  ): number;
  /**
   * `bytes` (rounded up to whole pages) of zeroed, page-aligned, physically
   * contiguous memory for a device to read and write, and its physical
   * address; undefined if there is none (or none of those that so many
   * `addressBits` reach; true: 32). Never freed. With `shared`, the bytes are a
   * SharedArrayBuffer, which a message passes to another agent as it is.
   * Use it through src/hw/dma.ts.
   */
  export function dmaAlloc(
    bytes: number,
    addressBits: number | boolean,
    shared: false,
  ): { bytes: Uint8Array; phys: number } | undefined;
  export function dmaAlloc(
    bytes: number,
    addressBits: number | boolean,
    shared: true,
  ): { bytes: SharedArrayBuffer; phys: number } | undefined;
  // Running programs (kernel/platform/user.c).

  /** `bytes` of page-aligned, contiguous memory, with whatever was in it, its address (two unsigned halves) and its physical one; never freed. Undefined if there isn't that much. */
  export function rawMemory(
    bytes: number,
  ): { bytes: Uint8Array; lo: number; hi: number; phys: number } | undefined;
  /** A view of what another agent's rawMemory gave it (on the web, that's by the buffer it is: `shared`). */
  export function rawMemoryAt(
    lo: number,
    hi: number,
    bytes: number,
    shared?: SharedArrayBuffer,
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
  /** The ACPI RSDP's physical address (0 if the firmware has none). */
  export function acpiRsdp(): number;
  /** Runs queued promise jobs and microtasks until there are none (runtime/src/promise.c). A queueMicrotask callback's throw comes out; the rest stay queued. */
  export function runMicrotasks(): void;
  /** The reasons of rejected promises that still have no handler, oldest first; forgets them. */
  export function takeUnhandledRejections(): unknown[];
  /** Who says what `import(specifier)` means where the build doesn't (it resolves a literal that names a module of the kernel's): `hook` gives the ID of a module that's there by then, the kernel's or a library's (runtime/src/library.h), or a promise of one. Of a module the build does know, in a library that isn't loaded, `specifier` is that's file, and `module` its ID. What it throws, or rejects with, is the `cause` of the TypeError ("Cannot find module ...") that import() rejects with, as it does without a hook. One for each agent; undefined takes it away. */
  export function setImportHook(
    hook:
      | ((
          specifier: string,
          module?: string,
        ) => string | undefined | PromiseLike<string | undefined>)
      | undefined,
  ): void;
  /** The flattened device tree blob's physical address (0 if there is none). */
  export function fdtAddress(): number;

  // Interrupts (kernel/platform/irq.c records them, src/hw/irq/irq.ts dispatches).

  /** The local APIC's registers are at physical `lapic` (mapped): interrupts send their EOI there. */
  export function irqController(lapic: number): void;
  /** `vector` is a level-triggered line, `pin` of the IOAPIC at physical `ioapic`: mask it on arrival (0 forgets). */
  export function irqLevel(vector: number, ioapic: number, pin: number): void;
  // Libraries (kernel/platform/x86_64/library.c), for src/loader/loader.ts,
  // in agent 0, on x86-64. Addresses are signed: the kernel's are negative.
  /** The kernel's compiled code's version, and the room for libraries there is before any is loaded (loader/elf.ts's Kernel). */
  export function libraryArea(): {
    abi: string;
    at: number;
    room: number;
    tlsEnd: number;
    tlsRoom: number;
    tlsAlign: number;
  };
  /** What the kernel has by that name for libraries: an address, or an offset from the thread pointer (tls). */
  export function libraryImport(
    name: string,
  ): { value: number; tls: boolean } | null;
  /** The cell that every agent has for a string literal with that text, or null. */
  export function libraryString(text: string): number | null;
  /** Maps whole pages of memory (rawMemory's), written already, at `address`: code (0), read-only data (1) or data (2). What's code or read-only can't be reached where it was written any more. */
  export function libraryMap(
    address: number,
    phys: number,
    bytes: number,
    kind: 0 | 1 | 2,
  ): void;
  /** A library that's in its place now is every agent's to use: where its modules and its namespaces are (from, to), its thread-local variables' image, that's size, theirs, their offset, and how many bytes of them are inline caches (struct jsos_library). False: there are too many, or one of its modules is there already. */
  export function libraryRegister(name: string, where: Float64Array): boolean;

  // Drivers from outside this repository (kernel/platform/x86_64/sdk.c), for
  // src/loader/sdk.ts and src/hw/sdk/agent.ts, on x86-64.
  /** What the driver SDK's binary interface has by that name (packages/driver-sdk/abi.txt): an address, or an offset from the thread pointer (tls). */
  export function sdkSymbol(
    name: string,
  ): { value: number; tls: boolean } | undefined;
  /** In agent 0: a driver's file that's in its place now is every agent's to run. `where`: its thread-local variables' image, that's size, theirs, and their offset; `record`: the address of its section .tsos_driver. False: there are too many. */
  export function sdkRegister(
    file: string,
    where: Float64Array,
    record: number,
  ): boolean;
  /** Evaluates that file in this agent, with `module` for its tsos:driver. Throws what it throws. */
  export function sdkRun(file: string, module: object): void;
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

  /**
   * An operand's C type: integers (from numbers, truncated, modulo 2^n; to
   * numbers, exact below 2^53), floats, and pointers (a number, or an
   * ArrayBuffer's, a SharedArrayBuffer's or a view's data; to a number).
   */
  export type AsmType =
    | "u8"
    | "u16"
    | "u32"
    | "u64"
    | "i8"
    | "i16"
    | "i32"
    | "i64"
    | "f32"
    | "f64"
    | "ptr";
  /** An output: [constraint (`=...`), type]. */
  export type AsmOut = readonly [constraint: string, type: AsmType];
  /** An input (`in`), or an operand read and written (`inout`, `+...`): [constraint, type, value]. */
  export type AsmIn = readonly [
    constraint: string,
    type: AsmType,
    value: number | ArrayBufferLike | ArrayBufferView,
  ];
  export interface AsmOperands<
    O extends Record<string, AsmOut>,
    IO extends Record<string, AsmIn>,
  > {
    out?: O;
    in?: Record<string, AsmIn>;
    inout?: IO;
    clobber?: readonly string[];
  }
  /** The outputs, by name. */
  export type AsmResult<O, IO> = { [K in keyof O | keyof IO]: number };
  /**
   * Inline assembly, as GNU C's extended asm (compiler/src/asm.ts): the
   * template's `%[name]`s are the operands (modifiers as GNU's: `%b[v]`),
   * constraints and clobbers are GNU's, and the call gives the outputs by
   * name. Everything but the inputs' values is a literal.
   *
   *   const { lo, hi } = asm.volatile("rdmsr", {
   *     out: { lo: ["=a", "u32"], hi: ["=d", "u32"] },
   *     in: { msr: ["c", "u32", msr] },
   *   });
   */
  export const asm: {
    <
      O extends Record<string, AsmOut> = {},
      IO extends Record<string, AsmIn> = {},
    >(
      template: string,
      operands?: AsmOperands<O, IO>,
    ): AsmResult<O, IO>;
    /** `asm volatile`: never removed, nor moved across other volatile asm. */
    volatile<
      O extends Record<string, AsmOut> = {},
      IO extends Record<string, AsmIn> = {},
    >(
      template: string,
      operands?: AsmOperands<O, IO>,
    ): AsmResult<O, IO>;
    /** `asm goto`: the label (`%l[name]`) it went to, or undefined if it fell through. */
    goto<const L extends string>(
      template: string,
      operands: {
        in?: Record<string, AsmIn>;
        clobber?: readonly string[];
        labels: readonly L[];
      },
    ): L | undefined;
    /** File-scope asm, as a statement at a module's top level. */
    global(template: string): void;
  };
}

// jpeg-js's types mention node's Buffer; the kernel never makes one (it decodes with `useTArray`).
declare type Buffer = Uint8Array;
