// What the USB core (core.ts) needs from a host controller driver, and
// nothing more: xhci.ts implements it, and an EHCI, OHCI or UHCI driver
// would too. The core enumerates devices and talks to them through these;
// it never sees a controller's rings, queue heads, contexts or DMA
// memory. Data crosses as plain bytes: the controller copies them to and
// from memory its device can reach.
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

export type UsbSpeed = "low" | "full" | "high" | "super" | "super+";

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
export type PortState = { connected: boolean; enabled: boolean; speed: UsbSpeed | null };

/** A control transfer's setup packet. */
export type Setup = { requestType: number; request: number; value: number; index: number; length: number };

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
  /** SuperSpeed: bMaxBurst from the endpoint companion (0 otherwise). */
  maxBurst: number;
};

/** Why a transfer failed, whatever the controller. */
export type UsbStatus = "stall" | "babble" | "transaction" | "data buffer" | "timeout" | "gone" | "error";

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
  /** Resets port `port` and enables it: the speed of what's on it, or null if nothing is (or it didn't come up). */
  resetPort(port: number): Promise<UsbSpeed | null>;
  /** The core's: called when a root port's state changes (a connect, a disconnect). */
  onPortChange: ((port: number) => void) | null;
  /**
   * A device that was just reset, answering at the default address, its
   * default control pipe usable with `maxPacket0`-byte packets.
   */
  newDevice(route: UsbRoute, speed: UsbSpeed, maxPacket0: number): Promise<HcDevice>;
}

/** A device, as its controller handles it. */
export interface HcDevice {
  /** Gives it an address (SET_ADDRESS, the controller's own way); the address. */
  setAddress(): Promise<number>;
  /** The default control pipe's packet size, once the device descriptor says it. */
  setMaxPacket0(bytes: number): Promise<void>;
  /**
   * A control transfer on the default pipe. IN (requestType bit 7): up to
   * setup.length bytes come back. OUT: `data` (setup.length bytes of it) goes,
   * and nothing comes back. Throws a UsbError.
   */
  control(setup: Setup, data?: Uint8Array): Promise<Uint8Array>;
  /** It's a hub: before devices behind it are addressed (xHCI's slot context says so; EHCI needs nothing). */
  setHub(info: HubInfo): Promise<void>;
  /** Makes these endpoints usable (dropping the ones it had): before SET_CONFIGURATION or SET_INTERFACE. */
  configure(endpoints: EndpointInfo[]): Promise<void>;
  /**
   * A bulk or interrupt transfer on a configured endpoint: IN reads up to
   * `data` bytes (a number) and gives what came, OUT writes `data` (bytes).
   * At most 64 KiB. Throws a UsbError; after a stall the endpoint is halted
   * until resetEndpoint. One that isn't done after `ms` milliseconds (if
   * that's given) is called off: "timeout".
   */
  transfer(endpoint: number, data: number | Uint8Array, ms?: number): Promise<Uint8Array>;
  /** The controller's side of clearing an endpoint, halted or not: its toggle or sequence starts anew (the core sends CLEAR_FEATURE(ENDPOINT_HALT) too). */
  resetEndpoint(endpoint: number): Promise<void>;
  /** It's gone, or nobody wants it: frees what the controller had for it. Transfers in flight fail with "gone". */
  release(): Promise<void>;
}
