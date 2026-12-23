declare module "tsos:driver" {
  /** The number of the interface this kernel has: the driver's own, or later. */
  export const kernelInterface: number;

  // ---- the driver
  /** Once, at the top level, which may touch no hardware. */
  export function defineDriver(d: Driver): void;
  export interface Driver {
    /** [a-z0-9-], at most 32: the files' name too. */
    name: string;
    title: string;
    manufacturer: string;
    class: "Net" | "Media" | "System";
    matches: readonly PciMatch[];
    /** Null, or a throw, before it has waited for anything that wasn't there yet
     *  (an await of something that's settled already is no wait): it doesn't take
     *  the device, and the next driver that matches is asked. Later, a throw or null
     *  is a failure: the device stays its own, stopped, with that for its problem.
     *  A driver that runs for 10 seconds without waiting is ended, and has no
     *  device any more. */
    start: (dev: Device) => Running | null | Promise<Running>;
  }
  export interface PciMatch {
    vendor?: number; device?: number;
    classCode?: number; subclass?: number; progIf?: number;
    name?: string;
  }
  export interface Running {
    /** A few words, for Devices and lsdev. Called often: cheap, no hardware. */
    status?: () => string;
    /** Quiets the hardware. What `dev` gave is taken back after it: registers
     *  throw from then on. */
    stop?: () => void;
  }

  // ---- the device
  export interface Device {
    readonly path: string;
    readonly vendor: number; readonly device: number; readonly revision: number;
    readonly subsystemVendor: number; readonly subsystemDevice: number;
    readonly classCode: number; readonly subclass: number; readonly progIf: number;
    /** True once it's stopped: loops end on it. */
    readonly gone: boolean;
    readonly config: Registers;
    /** BAR n, memory or I/O ports alike; turns its decoding on. Throws if
     *  there's none. */
    readonly bar: (n: number) => Registers;
    /** Lets it reach memory (DMA, MSI). */
    readonly busMaster: () => void;
    readonly dma: (bytes: number, o?: DmaOptions) => Dma;
    /** Once. The handler runs from the event loop, never inside the interrupt;
     *  a shared line's may have nothing to do. INTx is off for good once the
     *  handler threw, or when the device goes on raising it whatever it does. */
    readonly interrupts: (handler: (vector: number) => void, o?: InterruptOptions) => Interrupts;
    /** What's wrong with it after the start; null: nothing any more. */
    readonly problem: (why: string | null) => void;
  }
  /** Little-endian. Outside of it, or not aligned, is a RangeError. What's read
   *  isn't negative; of what's written, the low bits count. */
  export interface Registers {
    readonly size: number;
    readonly read8: (at: number) => number;
    readonly read16: (at: number) => number;
    readonly read32: (at: number) => number;
    readonly write8: (at: number, v: number) => void;
    readonly write16: (at: number, v: number) => void;
    readonly write32: (at: number, v: number) => void;
  }
  export interface DmaOptions {
    /** A power of two, at most 4096 (64). */
    align?: number;
    /** The address bits the device has, 24 to 64 (32). */
    addressBits?: number;
  }
  /** Zeroed and contiguous. A page or less doesn't cross a page's boundary. */
  export interface Dma {
    /** The device's, below 2^53. */
    readonly address: number;
    /** A part of `bytes.buffer`, which has other pieces too: another view of this
     *  one is made with `bytes.byteOffset` and `bytes.length`. */
    readonly bytes: Uint8Array;
    /** The same memory, whole words of it. */
    readonly words: Uint32Array;
  }
  export interface InterruptOptions {
    /** At most so many vectors (1). There may be fewer; 32 is the most one gets. */
    max?: number;
    kinds?: readonly ("msix" | "msi" | "intx")[];
  }
  export interface Interrupts {
    readonly kind: "msix" | "msi" | "intx";
    readonly count: number;
    /** "MSI-X (2 vectors)" */
    readonly description: string;
  }
  /** Before a doorbell, and between looks at memory the device writes. */
  export function barrier(): void;

  // ---- time, the log
  /** Milliseconds since the system started, with a fraction. */
  export function now(): number;
  export function sleep(ms: number): Promise<void>;
  /** Calls `f` once, `ms` from now, unless it's cancelled. Timers (and sleeps) end
   *  in the order they're due. A throw of `f` is written to the log. */
  export function timer(ms: number, f: () => void): Timer;
  export interface Timer { readonly cancel: () => void }
  /** A line of the system's log, after the driver's name. */
  export function log(text: string): void;

  // ---- network cards (PCI's and USB's)
  export function addNetwork(dev: Device | UsbInterface, card: NetworkCard): Network;
  export interface NetworkCard {
    description: string;
    /** 6 bytes. */
    mac: Uint8Array;
    /** 1500 */
    mtu?: number;
    /** A frame of 60 to `mtu` + 14 bytes, without FCS, the driver's only during
     *  the call. False: there's no room, and it's dropped. Not called while there's
     *  no link. */
    send: (frame: Uint8Array) => boolean;
    /** All the groups wanted now, 6 bytes each. Without it, the driver takes every
     *  multicast frame. */
    multicast?: (groups: readonly Uint8Array[]) => void;
  }
  export interface Network {
    /** "eth0" */
    readonly name: string;
    /** Without FCS. It's copied: a piece of the ring will do. */
    readonly received: (frame: Uint8Array) => void;
    /** Null: no link, as it is until this is called. */
    readonly link: (l: { mbps: number; fullDuplex: boolean } | null) => void;
    /** Frames the card had no room for. */
    readonly dropped: (frames: number) => void;
  }

  // ---- sound
  export function addSound(dev: Device, out: SoundOutput): Sound;
  export interface SoundOutput {
    description: string;
    /** Frames a second, best first: 1000 to 384000. */
    rates: readonly number[];
    /** The most it plays, 1 to 8. */
    channels: number;
    /** The address bits it has for the ring, 24 to 64 (32). */
    addressBits?: number;
    /** Plays the ring over and over, calling elapsed() every period. A throw: it can't. */
    start: (s: SoundStream) => void;
    /** The frame of the ring it's reading. At once. */
    position: () => number;
    stop: () => void;
    /** 0 to 1 (0 dB), where it has amplifiers. */
    setVolume?: (volume: number, muted: boolean) => void;
  }
  export interface SoundStream {
    /** One of `rates`, and at most `channels`. */
    readonly rate: number; readonly channels: number;
    /** The ring's: 2 to 32 periods, at most 1 MiB. */
    readonly frames: number;
    /** A period's frames, whose bytes (2 a sample) are a multiple of 128. */
    readonly period: number;
    /** Silence, page aligned: signed 16-bit samples, interleaved. */
    readonly ring: Dma;
  }
  export interface Sound {
    readonly name: string;
    readonly elapsed: () => void;
  }

  // ---- USB
  /** What defineDriver is for PCI devices, for USB's: a file has one of the two. */
  export function defineUsbDriver(d: UsbDriver): void;
  export interface UsbDriver {
    name: string;
    title: string;
    manufacturer: string;
    class: "Net" | "Ports" | "System";
    matches: readonly UsbMatch[];
    /** As Driver's; once for each interface of a device that matches. What's asked
     *  of a device takes a wait: whose it is has to be seen by what's here at once. */
    start: (dev: UsbInterface) => Running | null | Promise<Running>;
  }
  /** The device's IDs, the interface's class. */
  export interface UsbMatch {
    vendor?: number; product?: number;
    class?: number; subclass?: number; protocol?: number;
    name?: string;
  }
  /** An interface of a USB device that's in its configuration already. What's
   *  asked of it fails with a UsbError; once it's unplugged, all of it does. */
  export interface UsbInterface {
    readonly path: string;
    readonly vendor: number; readonly product: number;
    /** bcdDevice: 0x0400 is 4.00. */
    readonly release: number;
    /** "" where it has none. */
    readonly manufacturerName: string;
    readonly productName: string;
    readonly serialNumber: string;
    readonly speed: "low" | "full" | "high" | "super";
    /** Its number, and its class. */
    readonly number: number;
    readonly class: number; readonly subclass: number; readonly protocol: number;
    readonly endpoints: readonly UsbEndpoint[];
    /** The interface's descriptors, whole, its own first: for those of its class. */
    readonly descriptors: Uint8Array;
    /** True once it's unplugged, or stopped: loops end on it. */
    readonly gone: boolean;
    /** At most `length` bytes, at most 65535. */
    readonly controlIn: (setup: UsbSetup, length: number) => Promise<Uint8Array>;
    readonly controlOut: (setup: UsbSetup, bytes?: Uint8Array) => Promise<void>;
    /** Settles once the device has sent something: at most `length` bytes, at
     *  most 1 MiB; fewer when it sent fewer. */
    readonly read: (e: UsbEndpoint, length: number) => Promise<Uint8Array>;
    /** Settles once the device has it all. Those of an endpoint go in order. */
    readonly write: (e: UsbEndpoint, bytes: Uint8Array) => Promise<void>;
    /** Calls off what's under way there, which fails as "cancelled". */
    readonly cancel: (e: UsbEndpoint) => Promise<void>;
    /** After a "stall" or an "error" there, before anything else. */
    readonly clearHalt: (e: UsbEndpoint) => Promise<void>;
    readonly problem: (why: string | null) => void;
  }
  export interface UsbEndpoint {
    /** With 0x80 where it's in. */
    readonly address: number;
    readonly direction: "in" | "out";
    readonly type: "bulk" | "interrupt" | "isochronous";
    /** The most a packet has. */
    readonly packetSize: number;
  }
  /** Standard requests may only ask (GET_STATUS and the like): what changes the
   *  device's address, configuration and interfaces is the system's. */
  export interface UsbSetup {
    type: "standard" | "class" | "vendor";
    to: "device" | "interface" | "endpoint";
    request: number;
    /** 0 */
    value?: number;
    /** 0; for an interface its number, as the device wants it. */
    index?: number;
  }
  export interface UsbError extends Error {
    readonly status: "stall" | "timeout" | "cancelled" | "gone" | "error";
  }

  // ---- serial ports
  export function addSerial(dev: UsbInterface, port: SerialHardware): Serial;
  export interface SerialHardware {
    description: string;
    /** Somebody opens it: sets the line, DTR and RTS, and from then on what comes
     *  is received(). A RangeError for a line it can't have; the line as it's
     *  set, where that's another. */
    open: (line: SerialLine, dtr: boolean, rts: boolean) => Promise<SerialLine | void>;
    /** Writes still under way have to end. */
    close: () => Promise<void>;
    /** As open: the line stays as it was if this throws. Each of these is called
     *  once the one before it is done; writes are among themselves. */
    setLine: (line: SerialLine) => Promise<SerialLine | void>;
    setModem: (dtr: boolean, rts: boolean) => Promise<void>;
    setBreak: (on: boolean) => Promise<void>;
    /** Settles once the hardware has it all. */
    write: (bytes: Uint8Array) => Promise<void>;
  }
  export interface SerialLine {
    readonly rate: number;
    readonly dataBits: 5 | 6 | 7 | 8;
    readonly parity: "none" | "odd" | "even" | "mark" | "space";
    readonly stopBits: 1 | 1.5 | 2;
    /** RTS/CTS flow control. */
    readonly rtscts: boolean;
  }
  export interface Serial {
    /** "ttyUSB0" */
    readonly name: string;
    /** Settles when there's room for so many bytes, or nobody has it open: before
     *  a read of so many. */
    readonly room: (bytes: number) => Promise<void>;
    /** It's copied. What there's no room for is lost. */
    readonly received: (bytes: Uint8Array) => void;
    /** The lines that come in; those left out are as they were. */
    readonly lines: (l: { cts?: boolean; dsr?: boolean; dcd?: boolean; ri?: boolean }) => void;
    /** What went wrong, or came, on the line besides its data. */
    readonly event: (e: "break" | "framing" | "parity" | "overrun") => void;
  }
}
