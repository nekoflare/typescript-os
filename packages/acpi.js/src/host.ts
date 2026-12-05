// What the interpreter needs of the kernel it runs in: a clock, somewhere to
// log, and the hardware that operation regions reach. Everything but now()
// is optional; an address space whose functions are missing has no handler
// (its fields can't be read or written, and _REG isn't run for it).
import type { Region } from "./objects.js";
import type { U64 } from "./u64.js";

/** The width of one access, in bits. */
export type AccessWidth = 8 | 16 | 32;

/** A PCI function: a PCI_Config region's, from the _ADR, _BBN and _SEG above it. */
export type PciAddress = {
  segment: number;
  bus: number;
  device: number;
  fn: number;
};

/** A table, as load() takes it and findTable() gives it. */
export type Table = {
  /** "DSDT", "SSDT", ... */
  signature: string;
  oemId: string;
  oemTableId: string;
  /** Where it is in physical memory: DataTableRegions read it there (through readMemory). */
  address: number;
  /** The whole table, header included. */
  bytes: Uint8Array;
};

/** An address space the host handles itself (EmbeddedControl, SMBus, an OEM's, ...). */
export interface RegionHandler {
  /** `width` bits at `offset` into `region`, little-endian. */
  read(region: Region, offset: number, width: AccessWidth): number;
  write(
    region: Region,
    offset: number,
    width: AccessWidth,
    value: number,
  ): void;
  /**
   * PCC alone, and instead of read() and write(): the region is a buffer
   * (what follows the subspace's shared memory's signature) that fields
   * read and write, and once a write to the command (a field that starts
   * 8 to 11 bytes in) is done, send() is called with it, as uACPI calls its
   * handler. It's to copy the buffer to the shared memory, 4 bytes in, send
   * the command, and once it's done copy what's there back into it. The
   * subspace is the region's offset. PccHandler is one.
   */
  send?(region: Region, buffer: Uint8Array): void;
}

export interface Host {
  /** Milliseconds, monotonic: Sleep, Stall, Timer and the While loop's timeout use it. */
  now(): number;
  /** Load errors, methods that failed while initialising, Notify without a handler, stores to Debug. */
  log?(message: string): void;
  /** Sleep(ms). Without it, now() is spun on. */
  sleep?(ms: number): void;
  /** Stall(us). Without it, now() is spun on. */
  stall?(us: number): void;

  /**
   * SystemMemory and DataTableRegion: called once for each region, before
   * it's first used. `uncached` for SystemMemory (registers, mostly), not
   * for a table.
   */
  mapMemory?(address: number, length: number, uncached: boolean): void;
  readMemory?(address: number, width: AccessWidth): number;
  writeMemory?(address: number, width: AccessWidth, value: number): void;

  /** SystemIO, and SystemCMOS (through ports 0x70 and 0x71). Left out where there are no I/O ports. */
  readIo?(port: number, width: AccessWidth): number;
  writeIo?(port: number, width: AccessWidth, value: number): void;

  /** PCI_Config: `offset` into the function's configuration space. */
  readPciConfig?(
    address: PciAddress,
    offset: number,
    width: AccessWidth,
  ): number;
  writePciConfig?(
    address: PciAddress,
    offset: number,
    width: AccessWidth,
    value: number,
  ): void;

  /** Any other address space, by its number (EmbeddedControl is 3). Also overrides the ones above. */
  regionHandlers?: { [space: number]: RegionHandler };

  /**
   * A table by its signature, OEM ID and OEM table ID ("" matches any), for
   * LoadTable and DataTableRegion; null if there's none. Without it,
   * LoadTable loads nothing and only tables already loaded are found.
   */
  findTable?(
    signature: string,
    oemId: string,
    oemTableId: string,
  ): Table | null;

  /**
   * A table AML loads with Load (from a buffer or a region): what's to be
   * loaded (it, or another in its place), or null to refuse it. Without it,
   * every table is loaded.
   */
  installTable?(table: Table): Table | null;

  /**
   * The firmware's global lock (FACS), taken when AML first acquires \_GL
   * (or a field that says Lock is used), given back when it lets go of it
   * (signalling the firmware if it's waiting). Without them \_GL is only
   * counted. Acquire's timeout is given (Infinity for ever, and for
   * fields and the EC, where the host chooses how long it waits): false
   * if the firmware didn't let go of it by then (Acquire says it timed
   * out; a field's access fails), else it's held.
   */
  acquireGlobalLock?(timeoutMs: number): boolean | void;
  releaseGlobalLock?(): void;

  /** Fatal (type, code, argument): the firmware says something's badly wrong. Without it, it's logged; AML carries on. */
  fatal?(type: number, code: number, arg: U64): void;
}
