// What the USB core (core.ts) needs from a host controller driver, and
// nothing more: xhci.ts, ehci.ts, ohci.ts and uhci.ts implement it. The
// core enumerates devices and talks to them through these; it never sees a
// controller's rings, queue heads, contexts or DMA memory. Data crosses as
// plain bytes: the controller copies them to and from memory its device
// can reach.
//
// Where controllers differ the interface leaves the step to them:
// - addressing: xHCI's Address Device command sends SET_ADDRESS itself and
//   picks the address; an EHCI driver would send SET_ADDRESS on its
//   default pipe and pick one. Either way it's HcDevice.setAddress().
// - endpoints: xHCI wants a Configure Endpoint command before a
//   configuration's endpoints can be used, EHCI a queue head each; both
//   are HcDevice.configure(), which the core calls before
//   SET_CONFIGURATION.
// - root hub ports: their registers are the controller's, so it resets
//   them and says what's on them, and calls onPortChange when that changes.
//   Ports of hubs (hub.ts) are the hub driver's: the controller only
//   learns that a device is a hub (HcDevice.setHub) and how a device
//   behind one is reached (UsbRoute).
// - suspending: a port's, the controller's for a root port and the hub
//   driver's for a hub's; HostController.suspendPort and resumePort.
// - streams (USB 3 bulk endpoints, for UAS): HcDevice.setStreams, then
//   transfers say which stream they're on.
// - transfers: any number may be queued on an endpoint (a stream), and
//   they complete in order; isochronous ones are packets in frames that
//   HostController.frameNumber counts.

/** SuperSpeedPlus: Gen 2 (10 Gb/s), "super++" Gen 2x2 (20 Gb/s). */
export type UsbSpeed = "low" | "full" | "high" | "super" | "super+" | "super++";

/** Whether a speed is SuperSpeed's (USB 3). */
export const isSuperSpeed = (s: UsbSpeed | null): boolean =>
  s === "super" || s === "super+" || s === "super++";

/**
 * How a device is reached: its root port (from 1), then the port of each
 * hub on the way down (xHCI's route string), and for a low or full speed
 * device behind a high speed hub, the transaction translator that splits
 * its transactions: that hub, and the hub port the device is below.
 */
export type UsbRoute = {
  rootPort: number;
  hubPorts: number[];
  tt: { hub: HcDevice; port: number; multi: boolean } | null;
};

/** What a controller needs to know of a hub to reach the devices behind it. */
export type HubInfo = {
  ports: number;
  /** A transaction translator per port (in use), rather than one for the hub. */
  multiTT: boolean;
  /** wHubCharacteristics' TT think time (0-3: 8-32 full speed bit times). */
  thinkTime: number;
};

/** A root hub port, as the controller sees it now. */
export type PortState = {
  connected: boolean;
  enabled: boolean;
  speed: UsbSpeed | null;
  /** In U3 (suspended), or resuming from it. */
  suspended: boolean;
  /** Its power is off because too much current was drawn. */
  overCurrent: boolean;
  /** The connection changed since this was last asked (a bounce, or a quick replug): the change is taken. */
  changed: boolean;
};

/** A control transfer's setup packet. */
export type Setup = {
  requestType: number;
  request: number;
  value: number;
  index: number;
  length: number;
};

/** Endpoint transfer types, as bmAttributes' low bits. */
export const XFER_CONTROL = 0;
export const XFER_ISOCHRONOUS = 1;
export const XFER_BULK = 2;
export const XFER_INTERRUPT = 3;

/** What a controller needs to know of an endpoint to set it up (from its descriptors). */
export type EndpointInfo = {
  /** bEndpointAddress: the number, with 0x80 for IN. */
  address: number;
  /** XFER_*. */
  type: number;
  /** wMaxPacketSize's size (bits 10:0). */
  maxPacket: number;
  /** High-speed additional transactions per microframe (wMaxPacketSize bits 12:11). */
  extraTransactions: number;
  /** bInterval as the descriptor says it (its meaning depends on the speed and type). */
  interval: number;
  /** SuperSpeed: bMaxBurst from the endpoint companion, at most 15 (0 otherwise). */
  maxBurst: number;
  /** SuperSpeed bulk: the streams it has, as the companion's exponent (2^n, at most 2^16; 0: none). */
  maxStreams: number;
  /** SuperSpeed isochronous: bursts per service interval (the companion's Mult + 1); high speed periodic: transactions per microframe (extraTransactions + 1); 1 otherwise. */
  mult: number;
  /** Periodic endpoints: the most it moves in a service interval (the companion's, else what packets, bursts and Mult come to); 0 otherwise. */
  bytesPerInterval: number;
  /**
   * The service interval as 2^periodLog2 x 125 us (interrupt and
   * isochronous endpoints, whatever the speed); for high speed bulk and
   * control endpoints, the NAK rate bInterval says (xHCI's), else 0.
   */
  periodLog2: number;
};

/** How a bulk or interrupt transfer goes. */
export type TransferOptions = {
  /** Called off ("timeout") after this many milliseconds. */
  ms?: number;
  /** The stream it's on (from 1), on an endpoint with streams. */
  stream?: number;
  /** A short packet fails it ("short") instead of ending it. */
  shortNotOk?: boolean;
  /** OUT: a transfer that's a whole number of packets ends with a zero-length one. */
  zeroPacket?: boolean;
};

/** How an isochronous transfer goes. */
export type IsoOptions = {
  /** The frame its first packet goes in, as frameNumber counts (default: as soon as possible, after what's queued). */
  startFrame?: number;
  /** Called off ("timeout") after this many milliseconds. */
  ms?: number;
};

/** An isochronous packet's outcome: "ok", or why not; IN: the bytes that came. */
export type IsoPacket = { status: UsbStatus | "ok"; data: Uint8Array };

/** An isochronous transfer's outcome: the frame it started in, and a packet each. */
export type IsoResult = { startFrame: number; packets: IsoPacket[] };

/** Why a transfer failed, whatever the controller. */
export type UsbStatus =
  | "stall"
  | "babble"
  | "transaction"
  | "data buffer"
  | "timeout"
  | "cancelled"
  | "gone"
  /** A short packet, where shortNotOk said it mustn't be. */
  | "short"
  /** The controller had no bandwidth for a periodic endpoint. */
  | "bandwidth"
  /** An isochronous interval went by unserviced. */
  | "missed"
  /** The device sent more than there was room for (or the controller fell behind). */
  | "overrun"
  | "error";

/** Why a transfer failed where that leaves its endpoint halted: until it's cleared, whatever's next on it fails. */
export const HALTS: ReadonlySet<UsbStatus> = new Set<UsbStatus>([
  "stall",
  "babble",
  "transaction",
  "data buffer",
  "overrun",
  "error",
]);

/** The most a bulk or interrupt transfer may move. */
export const MAX_TRANSFER = 1 << 20;

/** How long a control transfer may take unless it's said otherwise (ms), as Linux's. */
export const CONTROL_MS = 5000;

export class UsbError extends Error {
  constructor(
    readonly status: UsbStatus,
    message: string,
  ) {
    super(message);
  }
}

/** A host controller: its root hub, and the devices on it. */
export interface HostController {
  /** "xhci 00:03.0", for messages. */
  readonly name: string;
  /** How many root hub ports (numbered from 1). */
  readonly ports: number;
  portState(port: number): PortState;
  /** "USB 3.0": what the port speaks, for people. */
  portProtocol(port: number): string;
  /** Resets port `port` and enables it: the speed of what's on it, or null if nothing is (or it didn't come up). A USB 3 port whose link is stuck gets a warm reset. */
  resetPort(port: number): Promise<UsbSpeed | null>;
  /** Disables the port: what's on it is ignored until it's plugged in again. A SuperSpeed port stays disabled until detectPort, whatever's plugged in. */
  disablePort(port: number): Promise<void>;
  /** Whether it's a SuperSpeed port (none, if there's no such function). */
  superSpeedPort?(port: number): boolean;
  /** A SuperSpeed port that was disabled looks for a device again. */
  detectPort?(port: number): Promise<void>;
  /** Puts the port's link in U3 (suspend), and takes it out again. */
  suspendPort(port: number): Promise<void>;
  resumePort(port: number): Promise<void>;
  /** The current a device on the port may draw (mA). */
  portPower(port: number): number;
  /** The core's: called when a root port's state changes (a connect, a disconnect). */
  onPortChange: ((port: number) => void) | null;
  /** The frame (1 ms) it's in, counted on in 32 bits: what isochronous transfers are scheduled by. */
  frameNumber(): number;
  /**
   * A device that was just reset, answering at the default address, its
   * default control pipe usable with `maxPacket0`-byte packets.
   */
  newDevice(
    route: UsbRoute,
    speed: UsbSpeed,
    maxPacket0: number,
  ): Promise<HcDevice>;
}

/** A device, as its controller handles it. */
export interface HcDevice {
  /**
   * The core's: called when a control or bulk endpoint of a low or full
   * speed device was taken off the schedule within a split transaction,
   * which its transaction translator still has (EHCI's: it walks away from
   * them). `endpoint` is its number, with bit 7 for IN. Settles once the
   * translator let go of it: the endpoint goes on then.
   */
  onSplitLeft?: ((endpoint: number) => Promise<void>) | null;
  /** Gives it an address (SET_ADDRESS, the controller's own way); the address. */
  setAddress(): Promise<number>;
  /** After its port was reset: back at the default address, its endpoints but the default pipe gone; setAddress follows. */
  resetDevice(): Promise<void>;
  /** The default control pipe's packet size, once the device descriptor says it. */
  setMaxPacket0(bytes: number): Promise<void>;
  /**
   * A control transfer on the default pipe. IN (requestType bit 7): up to
   * setup.length bytes come back. OUT: `data` (setup.length bytes of it) goes,
   * and nothing comes back. Throws a UsbError; "timeout" after `ms`
   * milliseconds (5 s if not given).
   */
  control(setup: Setup, data?: Uint8Array, ms?: number): Promise<Uint8Array>;
  /** It's a hub: before devices behind it are addressed (xHCI's slot context says so; EHCI needs nothing). */
  setHub(info: HubInfo): Promise<void>;
  /**
   * Makes these endpoints, and no others, usable: before SET_CONFIGURATION
   * or SET_INTERFACE. Endpoints that are there already as they were are
   * left alone (an interface's transfers go on while another's alternate
   * setting changes); the rest are dropped or added.
   */
  configure(endpoints: EndpointInfo[]): Promise<void>;
  /**
   * Gives configured bulk endpoints `count` streams each (USB 3, UAS), or
   * none again (0): how many each has (fewer if that's all the device or
   * the controller has; 0 where it can't).
   */
  setStreams(endpoints: number[], count: number): Promise<number>;
  /**
   * A bulk or interrupt transfer on a configured endpoint: IN reads up to
   * `data` bytes (a number) and gives what came, OUT writes `data` (bytes).
   * At most MAX_TRANSFER. Throws a UsbError; after a stall the endpoint is
   * halted until resetEndpoint, and what was queued after fails too. Any
   * number may be queued on an endpoint (a stream): they complete in order.
   */
  transfer(
    endpoint: number,
    data: number | Uint8Array,
    options?: TransferOptions,
  ): Promise<Uint8Array>;
  /**
   * An isochronous transfer on a configured endpoint: a packet each
   * service interval, each up to the endpoint's bytesPerInterval: IN
   * reads up to so many bytes a packet (numbers), OUT writes the packets
   * (bytes). Packets fail on their own (the result says); the transfer
   * only throws if it couldn't be queued or was called off.
   */
  isochronous(
    endpoint: number,
    packets: number[] | Uint8Array[],
    options?: IsoOptions,
  ): Promise<IsoResult>;
  /** Calls off what's in flight on the endpoint (and stream, if it's given): it fails with "cancelled". 0 is the default pipe. */
  cancel(endpoint: number, stream?: number): Promise<void>;
  /** Its port is about to be suspended: for a controller that wants its endpoints stopped first. */
  suspend?(): Promise<void>;
  /** The controller's side of clearing an endpoint, halted or not: its toggle or sequence starts anew (the core sends CLEAR_FEATURE(ENDPOINT_HALT) too). */
  resetEndpoint(endpoint: number): Promise<void>;
  /** It's gone, or nobody wants it: frees what the controller had for it. Transfers in flight fail with "gone". */
  release(): Promise<void>;
}
