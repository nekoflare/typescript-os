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

/** A GeneralPurposeIO field's pins, as readGpio() and writeGpio() are given them (uACPI's uacpi_region_gpio_rw_data). */
export type GpioAccess = {
  region: Region;
  /**
   * The field's Connection: a resource template with the GpioIo (or
   * GpioInt) descriptor whose pins the field's are (decodeConnections
   * reads it); null if the field has none.
   */
  connection: Uint8Array | null;
  /** The field's first pin: an index into the descriptor's pin list. */
  pinOffset: number;
  /** How many pins: the field's bits, the first pin's the lowest. */
  pins: number;
};

/**
 * A message of SMBus, GenericSerialBus, IPMI, PRM or FFixedHW, as
 * transfer() is given it: AML stores a buffer to a field, the handler
 * sends it and puts the reply in its place, and the Store gives the reply
 * back (as uACPI does: its write-then-read fields).
 */
export type Transfer = {
  region: Region;
  /**
   * A Store to the field, or a read of it (SMBus, GenericSerialBus and
   * FFixedHW alone: IPMI's and PRM's fields can't be read).
   */
  write: boolean;
  /** The region's offset plus the field's (in bytes): SMBus's and GenericSerialBus's command, IPMI's network function and command, FFixedHW's. */
  command: number;
  /**
   * What was stored (zero-filled for a read), in and out: the handler
   * leaves the reply in it. Its size is the space's: PRM's 26 bytes (a
   * status, an EFI status, a command and a handler's GUID, as Linux's
   * prmt.c reads it), IPMI's 66, FFixedHW's 256, and SMBus's and
   * GenericSerialBus's 2 (a status and a length) plus the attribute's
   * data: 0 for AttribQuick, 1 for AttribSendReceive and AttribByte, 2 for
   * AttribWord and AttribProcessCall, the access length for AttribBytes,
   * and 255 for the block and raw ones.
   */
  buffer: Uint8Array;
  /** The field's access attribute (ATTRIB_*), or 0. */
  attribute: number;
  /** The field's access length (AttribBytes and the raw ones), or 0. */
  accessLength: number;
  /** The field's Connection (GenericSerialBus's: an I2cSerialBusV2 and the like), or null. */
  connection: Uint8Array | null;
};

/** An address space the host handles itself (EmbeddedControl, SMBus, an OEM's, ...). */
export interface RegionHandler {
  /**
   * `width` bits at `offset` into `region`, little-endian. Without it (and
   * write()), the space's fields can't be read or written but by the
   * functions below.
   */
  read?(region: Region, offset: number, width: AccessWidth): number;
  write?(
    region: Region,
    offset: number,
    width: AccessWidth,
    value: number,
  ): void;
  /**
   * GeneralPurposeIO alone, instead of read() and write(): a field is its
   * Connection's pins, read and written all at once.
   */
  readGpio?(access: GpioAccess): U64;
  writeGpio?(access: GpioAccess, value: U64): void;
  /**
   * SMBus, GenericSerialBus, IPMI, PRM and FFixedHW, instead of read() and
   * write(): a field is a message to send (see Transfer).
   */
  transfer?(t: Transfer): void;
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
