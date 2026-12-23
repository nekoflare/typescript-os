// What the parts of the driver give each other. Addresses, sizes and offsets
// are doubles (exact below 2^53); page table entries, whose upper bits don't
// go together with an address in one, are halves, and stay so everywhere.
// No BigInt, and no << on an address.
import type { Device } from "@/hw/device";
import type { Reg } from "./regs";
import type { Ggtt } from "./ggtt";
import type { Vram } from "./vram";

/** How far it goes (the boot option `arc`): only reads; the display too; the engines too. */
export type Level = "look" | "display" | "gpu";
export const LEVELS: readonly Level[] = ["look", "display", "gpu"];

/** 64 bits: two unsigned 32-bit numbers. */
export type Halves = { readonly lo: number; readonly hi: number };

/** A stretch of video memory that somebody has, by its address there (which is its offset in BAR 2, too). */
export type Block = {
  readonly at: number;
  readonly size: number;
  readonly what: string;
};
/** A stretch of memory to be mapped: of video memory, or (`system`) of the machine's, by its physical address. */
export type Piece = {
  readonly at: number;
  readonly size: number;
  readonly system: boolean;
};
/** A stretch of the GGTT's addresses. */
export type Mapped = { readonly at: number; readonly size: number };

/** A register didn't read as it should, or what's asked can't be: the step ends there, and says so. */
export class ArcError extends Error {
  constructor(
    message: string,
    /** The card isn't there any more (it reads as all ones): nothing of it is touched from then on. */
    readonly gone = false,
  ) {
    super(message);
  }
}

/**
 * The card's registers (registers.ts): the only way to them. It refuses,
 * with an ArcError and before anything reaches the card, a write that the
 * register's definition (regs/reg.ts) doesn't allow at this level, and one of a
 * GT register, or a read, while its forcewake domain isn't held. Within a
 * step it logs every write, before it's made, and what's read.
 */
export interface Registers {
  readonly level: Level;
  read(r: Reg): number;
  /** A `wide` one: the upper half, the lower, the upper again, until that's the same. */
  read64(r: Reg): Halves;
  /** A steered one's copy there; read() gives that of the first there is (gt.ts steeringOf). */
  readAt(r: Reg, group: number, instance: number): number;
  /** All 32 bits. A steered one's every copy. Not a masked one. */
  write(r: Reg, value: number): void;
  /** What's read, without `clear` and with `set`, written if that's another: what it was. */
  modify(r: Reg, clear: number, set: number): number;
  /** A masked one: `value` in the bits `bits` (of the lower 16), nothing else changed. */
  masked(r: Reg, bits: number, value: number): void;
  /** 0 to a register that ignores it (a `drain` one). */
  drain(r: Reg): void;
  /** A fence, then drain(VF_CAP_REG): what was written to video memory is there for the card to read. Before every doorbell. */
  post(): void;
  /** Polls until (r & mask) = value: what it was then. Throws after `ms`. Others of this agent run meanwhile. */
  wait(r: Reg, mask: number, value: number, ms: number): Promise<number>;
  /** The same without letting anything else run, 5000 µs at the most. */
  spin(r: Reg, mask: number, value: number, us: number): number;
  /**
   * `f` with this CPU's interrupts off, so that nothing comes between its
   * writes (a plane's, a pointer's): for their timing only, as other CPUs
   * run on. It doesn't wait, allocate, log or throw.
   */
  together(f: () => void): void;
  /** `f` without its reads and writes in the log (the pointer's moves, polling). Its errors are. */
  quietly<T>(f: () => T): T;
  /** gt.ts: domains that are awake; whoever holds none reads no GT register. */
  readonly held: Set<"gt" | "render">;
  /** Set once the card's gone; everything throws from then on. */
  readonly gone: boolean;
}

/** The log (log.ts). Its lines say what's done before it is. */
export interface Log {
  /**
   * A step begins: "arc: 05 proof". Returns once that and all before is on
   * the disk (driverlog.ts). If that takes 30 s, a step that writes anything
   * to the card isn't begun (an ArcError), unless arc.nolog=on.
   */
  step(name: string): Promise<void>;
  /** A line of the step's: "arc:   ...". Never waits. */
  say(line: string): void;
  /** It's done: "arc: 05 ok: ...". */
  ok(result?: string): void;
  /** It isn't: "arc: 05 STOP: ...", or with a level's name for the number, where its first step isn't begun. */
  stop(why: string, instead?: string): void;
  /** All steps are done, or as far as they go: what came of it, for whoever photographs the screen. */
  over(result: string): void;
}

/** The picture the firmware left, as the display's registers and the GGTT have it, proven to be the bootloader's. */
export type BootPicture = {
  /** 0 to 3. */
  readonly pipe: number;
  /** Its GGTT address, and its place in video memory. */
  readonly surface: number;
  readonly vram: number;
  readonly size: number;
  readonly width: number;
  readonly height: number;
  /** Bytes. */
  readonly stride: number;
  /** Its entries' bits that aren't the address (11:0, and 63:52): what works before the driver has a PAT of its own. */
  readonly flags: Halves;
};

/** What plain reads say of the card. */
export type Facts = {
  readonly revision: number;
  /** PCI's subsystem: vendor and device. */
  readonly subsystem: readonly [number, number];
  /** The GMD_IDs, as they're read. */
  readonly graphics: number;
  readonly media: number;
  readonly displayIp: number;
  /** Bytes there are; where the GGTT's entries and stolen memory begin; WOPCM's size. */
  readonly vram: number;
  readonly gsm: number;
  readonly dsm: number;
  readonly wopcm: number;
  readonly bar0: number;
  readonly bar2: { readonly address: number; readonly size: number };
  readonly boot: BootPicture;
};

/** What the fuses say there is (gt.ts readTopology). */
export type Topology = {
  /** The cores that draw, and those that compute, a bit each: three words. */
  readonly geometry: Uint32Array;
  readonly compute: Uint32Array;
  /** The EUs of a core, a bit each. */
  readonly eus: number;
  /** The L3 nodes there are (16 bits), and the banks in each (4 bits). */
  readonly nodes: number;
  readonly banks: number;
  /** The compute engines there are (4 bits). */
  readonly ccs: number;
  /** The timestamps' clock. */
  readonly clockHz: number;
  /** Cores to a group, for steering, once GuC's table has said it: 4 until then. */
  readonly coresAGroup?: number;
};

/** The card, for all parts that do something with it. */
export type Card = {
  readonly dev: Device;
  readonly log: Log;
  readonly regs: Registers;
  readonly facts: Facts;
  readonly vram: Vram;
  readonly ggtt: Ggtt;
  /** From the step `fuses` on. */
  topology: Topology | null;
};

/** What the skeleton's bodies do. (It goes with the last of them.) */
export function notWritten(what: string): never {
  throw new Error(`arc: ${what}: not written`);
}
