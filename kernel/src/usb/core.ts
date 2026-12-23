// The USB core: what's plugged in, whatever the host controller. Host
// controller drivers (xhci.ts, ehci.ts, ohci.ts, uhci.ts) register through
// usbAddHost with the HostController interface (hcd.ts); the core watches
// their root ports and enumerates what appears, one device at a time per
// controller:
//
//   a connection that stays for 300 ms (debounce) -> reset the port (the
//   controller says the speed) -> a device at the default address ->
//   SET_ADDRESS (the controller's way) -> the first 8 bytes of the device
//   descriptor, for the default pipe's packet size -> the whole device
//   descriptor, the configurations, the BOS descriptor, the strings -> a
//   configuration the port has power for chosen (or the one its quirks
//   say), its endpoints set up, SET_CONFIGURATION.
//
// What fails is tried twice more, from the port's reset (and a low or full
// speed device's transaction translator cleared); then the port is
// disabled and the device left as an unknown one, with its problem, until
// it's unplugged. So is one that keeps getting lost. A SuperSpeed device
// connects again then, to the USB 2.0 port that's its port's pair, and
// works as a USB 2.0 one (USB 3.2 7.5.1); its SuperSpeed port looks for a
// device again once that one's gone. Devices that don't do as they should
// are known by their IDs (quirks.ts): strings that hang them, the
// configuration to use, power they don't have, a mode to switch out of.
// Each device becomes a node in device.ts's tree under its controller
// ("1-5": bus 1, root port 5), with a node per interface under it
// ("1-5:1.0": configuration 1, interface 0). Drivers match interfaces
// ({ usb: { class: 3 } }) and talk to the device through `dev.usb.device`:
// control requests, transfers (any number queued per endpoint, which can be
// called off), isochronous transfers, alternate settings (setInterface), a
// reset that keeps its configuration (reset). A disconnect unbinds and
// removes them. A low or full speed device behind a high speed hub whose
// control or bulk transfer fails has the hub's transaction translator
// buffer cleared (USB 2.0 11.17.5), as it may hold what was in flight; its
// transfers wait for that, as they do for a reset.
//
// Hubs are walked the same way whatever they are: a Hub is a set of ports
// (HubPorts) and what's on them. A controller's root hub gets its ports
// from the HostController; a hub device's come from the hub class driver
// (hub.ts), which calls usbAddHub. Devices behind a hub are named down
// the ports ("1-6.1"), sit under the hub's node, and go when it goes. One
// device is enumerated (or reset) at a time per bus, whichever hub it's
// on: until SET_ADDRESS it answers at address 0, which is the bus's to share.
//
// A device no driver took is suspended after two seconds (its port's link
// in U3, its remote wakeup armed if it has it: a USB 3 one's functions
// suspended), and woken up when something talks to it, its hubs first, or
// when it wakes itself.
//
// Some timings and rules are derived from FreeBSD's (BSD-2-Clause:
// ./NOTICES.md).
import { print, timeNow } from "jsos:intrinsics";
import { Device, addDevice, removeDevice } from "@/hw/device";
import { hex } from "@/hw/io";
import { askDriverAgents, handle, isDriverAgent } from "@/hw/link";
import { sleep } from "@/hw/wait";
import {
  DESC_BOS,
  DESC_CONFIGURATION,
  DESC_DEVICE,
  DESC_STRING,
  bcd,
  className,
  describeEndpoint,
  parseConfiguration,
  parseDevice,
  parseLanguages,
  parseString,
} from "./descriptors";
import type { Configuration, DeviceDescriptor, Interface } from "./descriptors";
import {
  UsbError,
  XFER_BULK,
  XFER_CONTROL,
  XFER_INTERRUPT,
  isSuperSpeed,
} from "./hcd";
import type {
  EndpointInfo,
  HcDevice,
  HostController,
  HubInfo,
  IsoOptions,
  IsoResult,
  PortState,
  Setup,
  TransferOptions,
  UsbRoute,
  UsbSpeed,
  UsbStatus,
} from "./hcd";
import { DEVICE_QUIRKS, DEVICE_QUIRK_NAMES, quirksOf } from "./quirks";
import type { DeviceQuirk } from "./quirks";

// bmRequestType: direction, type, recipient.
export const DIR_IN = 0x80;
export const TYPE_STANDARD = 0x00;
export const TYPE_CLASS = 0x20;
export const TYPE_VENDOR = 0x40;
export const RECIPIENT_DEVICE = 0;
export const RECIPIENT_INTERFACE = 1;
export const RECIPIENT_ENDPOINT = 2;

// Standard requests.
export const REQ_GET_STATUS = 0;
export const REQ_CLEAR_FEATURE = 1;
export const REQ_SET_FEATURE = 3;
export const REQ_SET_ADDRESS = 5;
export const REQ_GET_DESCRIPTOR = 6;
export const REQ_SET_CONFIGURATION = 9;
export const REQ_SET_INTERFACE = 11;
const REQ_SET_ISOCH_DELAY = 49;
const FEATURE_ENDPOINT_HALT = 0;
const FEATURE_DEVICE_REMOTE_WAKEUP = 1;
/** USB 3.2 9.4.1: an interface's (a function's) FUNCTION_SUSPEND, with its options in wIndex's high byte. */
const FEATURE_FUNCTION_SUSPEND = 0;
const FUNCTION_LOW_POWER = 1;
const FUNCTION_REMOTE_WAKE = 2;

const LANG_EN_US = 0x0409;

/** How a USB node in the device tree links to the core: the device, and for an interface's node, the interface (its alternate setting now). */
export type UsbLink = { device: UsbDevice; interface: Interface | null };

/** A hub's ports, as the core walks them: a controller's root hub, or a hub device's (hub.ts). */
export interface HubPorts {
  readonly ports: number;
  portState(port: number): Promise<PortState>;
  /** Resets the port and enables it: the speed of what's there, or null. */
  resetPort(port: number): Promise<UsbSpeed | null>;
  /** Disables it: what's on it is left alone until it's plugged in again; a SuperSpeed port stays as it is until detectPort. */
  disablePort(port: number): Promise<void>;
  /** Whether `port` is a SuperSpeed one, with a USB 2.0 port of its own number (a root port's: some number) that's its pair. */
  superSpeedPort(port: number): boolean;
  /** A SuperSpeed port that was disabled looks for a device again. */
  detectPort?(port: number): Promise<void>;
  suspendPort(port: number): Promise<void>;
  resumePort(port: number): Promise<void>;
  /** The current a device on it may draw (mA). */
  portPower(port: number): number;
  /** "USB 3.0", for lsusb. */
  portProtocol(port: number): string;
  /** Its light, where it has one: amber for a device that failed, or as the hub sees fit. */
  indicate?(port: number, how: "error" | "auto"): Promise<void>;
  /**
   * A high speed hub's transaction translator for `port`: CLEAR_TT_BUFFER
   * with this wValue (USB 2.0 Table 11-18: endpoint, address, type,
   * direction), or RESET_TT; queued, and sent one at a time. Settles when
   * that's done, however it went.
   */
  clearTT?(port: number, value: number): Promise<void>;
  resetTT?(port: number): Promise<void>;
  /** It's self-powered: what's below it may be a bus-powered hub. */
  readonly selfPowered?: boolean;
  /** A SuperSpeed hub's: how long it takes to pass a packet on (wHubDelay, ns). */
  readonly delay?: number;
}

/** USB 2.0 11.1: the 5 tiers of hubs a route string has room for. */
export const MAX_HUB_DEPTH = 5;

/** A hub as the core sees it: its ports and what's on them. */
export class Hub {
  /** Port -> what's on it (index 0 unused). */
  readonly children: (UsbDevice | null)[] = [];
  /** Port -> the node of a device whose enumeration failed. */
  readonly failed: (Device | null)[] = [];
  /** Port -> how many times the device on it was lost (its port disabled) and enumerated again since it was plugged in, each within RESTART_WINDOW of the one before, and when it last was. */
  readonly restarts: { count: number; at: number }[] = [];
  /** SuperSpeed ports that were disabled, for what's on them to connect to their pairs. */
  readonly disabled: boolean[] = [];
  /** Unplugged or unbound: what's queued for it does nothing. */
  gone = false;

  constructor(
    readonly host: UsbHost,
    readonly ports: HubPorts,
    /** The hub device (null: the controller's root hub). */
    readonly device: UsbDevice | null,
    /** Where the devices on it go in the device tree. */
    readonly node: Device,
  ) {
    for (let p = 0; p <= ports.ports; p++) {
      this.children.push(null);
      this.failed.push(null);
      this.restarts.push({ count: 0, at: 0 });
      this.disabled.push(false);
    }
  }

  /**
   * The transaction translator a low or full speed device on `port` goes
   * through: the high speed hub above it, and the port of that hub it's
   * below; null if there's none.
   */
  translator(port: number): { hub: Hub; port: number } | null {
    let h: Hub = this;
    let p = port;
    while (h.device !== null) {
      const above = h.device;
      if (above.speed === "high" && above.downstream !== null)
        return { hub: above.downstream, port: p };
      p = above.port;
      h = above.hub;
    }
    return null;
  }

  /** "1-5" for root port 5, "1-5.2" for port 2 of the hub on 1-5. */
  portName(port: number): string {
    return this.device === null
      ? `${this.host.number}-${port}`
      : `${this.device.name}.${port}`;
  }

  /** How a device of `speed` on `port` is reached. */
  route(port: number, speed: UsbSpeed): UsbRoute {
    const d = this.device;
    if (d === null) return { rootPort: port, hubPorts: [], tt: null };
    if (d.route.hubPorts.length >= MAX_HUB_DEPTH)
      throw new Error(`hubs nest at most ${MAX_HUB_DEPTH} deep`);
    // Low and full speed devices below a high speed hub go through its transaction translator.
    let tt: UsbRoute["tt"] = null;
    if (speed === "low" || speed === "full") {
      let h: Hub = this;
      let p = port;
      while (h.device !== null) {
        if (h.device.speed === "high") {
          tt = { hub: h.device.hc, port: p, multi: h.device.multiTT };
          break;
        }
        p = h.device.port;
        h = h.device.hub;
      }
    }
    return {
      rootPort: d.route.rootPort,
      hubPorts: [...d.route.hubPorts, port],
      tt,
    };
  }
}

export class UsbHost {
  /** The controller's root hub. */
  readonly root: Hub;
  /** Enumeration, resets and removal, one at a time on the whole bus. */
  queue: Promise<void> = Promise.resolve();

  constructor(
    /** Bus number, from 1. */
    readonly number: number,
    readonly hc: HostController,
    /** The controller's node: root ports' devices go under it. */
    node: Device,
  ) {
    this.root = new Hub(this, rootPorts(hc), null, node);
  }
}

function rootPorts(hc: HostController): HubPorts {
  return {
    ports: hc.ports,
    portState: async (p) => hc.portState(p),
    resetPort: (p) => hc.resetPort(p),
    disablePort: (p) => hc.disablePort(p),
    superSpeedPort: (p) => hc.superSpeedPort?.(p) ?? false,
    detectPort: async (p) => hc.detectPort?.(p),
    suspendPort: (p) => hc.suspendPort(p),
    resumePort: (p) => hc.resumePort(p),
    portPower: (p) => hc.portPower(p),
    portProtocol: (p) => hc.portProtocol(p),
  };
}

const SPEED_NAMES: Record<UsbSpeed, string> = {
  low: "low speed (1.5 Mb/s)",
  full: "full speed (12 Mb/s)",
  high: "high speed (480 Mb/s)",
  super: "SuperSpeed (5 Gb/s)",
  "super+": "SuperSpeedPlus (10 Gb/s)",
  "super++": "SuperSpeedPlus Gen 2x2 (20 Gb/s)",
};

/** How long a device nobody uses stays awake (ms): twice as long after each time it couldn't be suspended, up to 2^IDLE_BACKOFF times. */
const IDLE_MS = 2000;
const IDLE_BACKOFF = 6;

export class UsbDevice {
  address = 0;
  descriptor: DeviceDescriptor | null = null;
  configurations: Configuration[] = [];
  /** What's off about it (quirks.ts's DEVICE_QUIRKS, and the usb.quirks= boot option). */
  quirks = new Set<DeviceQuirk>();
  /** Its BOS descriptor and what follows (USB 3.2 9.6.2), if it has one. */
  bos: Uint8Array | null = null;
  /** The configuration it's in (null: unconfigured). */
  configuration: Configuration | null = null;
  /** Interface number -> the alternate setting it's in. */
  readonly alternates = new Map<number, number>();
  manufacturer = "";
  product = "";
  serial = "";
  /** Its node in the device tree, once enumerated. */
  node: Device | null = null;
  /** Unplugged: its transfers fail. */
  gone = false;
  /** Its port is suspended. */
  suspended = false;
  /** Why no configuration was chosen, if none was. */
  unconfigured = "";
  private language = 0;
  /** Being resumed (by us: its port's change isn't a wakeup of its own). */
  private resuming = false;
  /** Being suspended: what's asked of it now waits, and wakes it up again. */
  private suspending = false;
  /** Suspending and resuming, one after the other. */
  private power: Promise<void> = Promise.resolve();
  /** When it was last talked to (timeNow ms), and how many requests and transfers are under way: for suspending what's idle. */
  private lastUse = 0;
  private inUse = 0;
  /** It's being watched for that (watchIdle). */
  watched = false;
  /** Its remote wakeup is armed (or its functions suspended) for the suspend it's in. */
  private armed = false;
  /** Endpoints whose transfers their driver called off (cancel()), for interruptIn to end. */
  private readonly calledOff = new Set<number>();
  /** The reset under way, if there is one. */
  private resetting: Promise<void> | null = null;
  /** What requests and transfers wait for: a reset, or its transaction translator being cleared. */
  private held: Promise<void> | null = null;
  /** Endpoints whose transaction translator's buffer is being cleared (0: the default pipe). */
  private readonly clearingTT = new Map<number, Promise<void>>();
  /** Endpoints whose halt is being cleared: their transfers wait for it. */
  private readonly clearing = new Map<number, Promise<void>>();
  /** Interface number -> the endpoint descriptors' types (for which transfers clear a TT). */
  private readonly endpointTypes = new Map<number, number>();
  /** It's a hub with a transaction translator per port (hub.ts says). */
  multiTT = false;

  /** If it's a hub (hub.ts registered it): its ports. */
  downstream: Hub | null = null;

  constructor(
    /** The hub it's on, and the port. */
    readonly hub: Hub,
    readonly port: number,
    readonly route: UsbRoute,
    readonly speed: UsbSpeed,
    /** The controller's handle on it. */
    readonly hc: HcDevice,
  ) {
    hc.onSplitLeft = (endpoint) =>
      this.clearTT(endpoint, (endpoint & 0xf) === 0 ? XFER_CONTROL : XFER_BULK);
  }

  get host(): UsbHost {
    return this.hub.host;
  }

  /** "1-5", "1-5.2" (bus, then ports down from the root). */
  get name(): string {
    return this.hub.portName(this.port);
  }

  /** The vendor and product IDs, "0627:0001". */
  get ids(): string {
    const d = this.descriptor;
    return d === null
      ? "????:????"
      : `${hex(d.vendor, 4).slice(2)}:${hex(d.product, 4).slice(2)}`;
  }

  /** What to call it: its product string, else its IDs. */
  get title(): string {
    return this.product || `USB device ${this.ids}`;
  }

  get superSpeed(): boolean {
    return isSuperSpeed(this.speed);
  }

  /** The frame (1 ms) its controller is in, as isochronous transfers count them. */
  frameNumber(): number {
    return this.host.hc.frameNumber();
  }

  /** It's there (else a "gone" UsbError), awake, and nothing's to be waited for. */
  private async ready(): Promise<void> {
    while (this.held !== null) await this.held;
    if (this.gone) throw new UsbError("gone", `${this.name} is unplugged`);
    if (this.suspended || this.suspending) await this.resume();
  }

  /** What's asked of it waits for `p` (which doesn't fail). */
  private hold(p: Promise<void>): void {
    const held = Promise.all([this.held, p]).then(() => {
      if (this.held === held) this.held = null;
    });
    this.held = held;
  }

  /** Does `f`, a request or a transfer, once it's ready for it. */
  private async use<T>(f: () => Promise<T>): Promise<T> {
    this.inUse++;
    try {
      await this.ready();
      return await f();
    } finally {
      this.inUse--;
      this.lastUse = timeNow();
    }
  }

  /** A control transfer from the device: what came back (up to `length` bytes). */
  controlIn(
    requestType: number,
    request: number,
    value: number,
    index: number,
    length: number,
    ms?: number,
  ): Promise<Uint8Array> {
    return this.use(() =>
      this.hc
        .control(
          { requestType: requestType | DIR_IN, request, value, index, length },
          undefined,
          ms,
        )
        .catch((e: unknown) =>
          this.failed(e, length > 0 ? DIR_IN : 0, XFER_CONTROL),
        ),
    );
  }

  /** A control transfer to the device, with `data` if there's any. */
  async controlOut(
    requestType: number,
    request: number,
    value: number,
    index: number,
    data?: Uint8Array,
    ms?: number,
  ): Promise<void> {
    await this.use(() =>
      this.hc
        .control(
          {
            requestType: requestType & ~DIR_IN,
            request,
            value,
            index,
            length: data === undefined ? 0 : data.length,
          },
          data,
          ms,
        )
        .catch((e: unknown) => this.failed(e, 0, XFER_CONTROL)),
    );
  }

  /**
   * A control or bulk transfer that failed as one does when its packets are
   * lost: a low or full speed device's transaction translator may hold what
   * was in flight, and is cleared. `endpoint` is its number, with DIR_IN for
   * the direction the data went. Rethrows.
   */
  private failed(e: unknown, endpoint: number, type: number): never {
    if (
      e instanceof UsbError &&
      TT_ERRORS.has(e.status) &&
      (type === XFER_CONTROL || type === XFER_BULK) &&
      !this.gone
    )
      void this.clearTT(endpoint, type);
    throw e;
  }

  /**
   * Has the hub's transaction translator let go of what it holds of a
   * control or bulk endpoint (USB 2.0 11.17.5), before anything else is sent
   * to the device (which may be gone, as long as the hub isn't). Settles when
   * that's done.
   */
  private async clearTT(endpoint: number, type: number): Promise<void> {
    if (this.route.tt === null) return;
    const key = type === XFER_CONTROL ? 0 : endpoint;
    const under = this.clearingTT.get(key);
    if (under !== undefined) return under;
    const t = this.hub.translator(this.port);
    if (t === null || t.hub.gone) return;
    const cleared = t.hub.ports.clearTT?.(
      t.port,
      (endpoint & 0xf) |
        ((this.address & 0x7f) << 4) |
        ((type & 3) << 11) |
        ((endpoint & DIR_IN) !== 0 ? 1 << 15 : 0),
    );
    if (cleared === undefined) return;
    const done = cleared.then(() => void this.clearingTT.delete(key));
    this.clearingTT.set(key, done);
    this.hold(done);
    await done;
  }

  /** GET_DESCRIPTOR: descriptor `type` number `index`, up to `length` bytes; wIndex is a string's language, or an interface for class descriptors. */
  getDescriptor(
    type: number,
    index: number,
    length: number,
    wIndex = 0,
    recipient = RECIPIENT_DEVICE,
  ): Promise<Uint8Array> {
    return this.controlIn(
      TYPE_STANDARD | recipient,
      REQ_GET_DESCRIPTOR,
      (type << 8) | index,
      wIndex,
      length,
    );
  }

  /** String descriptor `index` in its language (US English, if it says none), "" for 0, or if it fails: strings are optional. */
  async string(index: number): Promise<string> {
    if (index === 0 || this.quirks.has("nostrings")) return "";
    const language = this.language || LANG_EN_US;
    try {
      return (
        parseString(
          await this.getDescriptor(DESC_STRING, index, 255, language),
          this.quirks.has("swapunicode"),
        ) ?? ""
      ).trim();
    } catch (e) {
      if (e instanceof UsbError && e.status !== "gone" && !this.gone) return "";
      throw e;
    }
  }

  /** The endpoints of the interfaces' current alternate settings. */
  private endpoints(): EndpointInfo[] {
    return this.interfaces().flatMap((i) => i.endpoints);
  }

  /**
   * Sets up the configuration's endpoints (each interface in alternate
   * setting 0, or the first it lists if it has none) with the controller,
   * then SET_CONFIGURATION (null: unconfigured, value 0). Those of the one
   * it was in go first: the request starts the device's toggles at DATA0
   * (USB 2.0 9.1.1.5), and the controller would leave an endpoint that both
   * have as it was, its toggle too.
   */
  async setConfiguration(config: Configuration | null): Promise<void> {
    await this.ready();
    this.alternates.clear();
    this.endpointTypes.clear();
    this.configuration = null;
    if (config !== null) {
      for (const i of config.interfaces)
        if (!this.alternates.has(i.number) || i.alternate === 0)
          this.alternates.set(i.number, i.alternate);
      for (const i of config.interfaces)
        for (const e of i.endpoints) this.endpointTypes.set(e.address, e.type);
    }
    await this.hc.configure([]);
    if (config !== null)
      await this.hc.configure(
        config.interfaces
          .filter((i) => i.alternate === this.alternates.get(i.number))
          .flatMap((i) => i.endpoints),
      );
    await this.controlOut(
      TYPE_STANDARD | RECIPIENT_DEVICE,
      REQ_SET_CONFIGURATION,
      config === null ? 0 : config.value,
      0,
    );
    this.configuration = config;
  }

  /**
   * Puts interface `number` in alternate setting `alternate`: the
   * controller's endpoints first (the interface's old ones dropped, then its
   * new ones added: one both settings have starts at DATA0, as it does on
   * the device), then SET_INTERFACE. Its node's link says the setting
   * from then on. What the interface's endpoints had in flight fails.
   */
  async setInterface(number: number, alternate: number): Promise<Interface> {
    await this.ready();
    const cfg = this.configuration;
    const iface =
      cfg === null
        ? undefined
        : cfg.interfaces.find(
            (i) => i.number === number && i.alternate === alternate,
          );
    if (iface === undefined)
      throw new UsbError(
        "error",
        `${this.name} has no interface ${number} alternate setting ${alternate}`,
      );
    const was = this.alternates.get(number) ?? 0;
    this.alternates.set(number, alternate);
    try {
      await this.hc.configure(
        this.interfaces()
          .filter((i) => i.number !== number)
          .flatMap((i) => i.endpoints),
      );
      await this.hc.configure(this.endpoints());
      await this.controlOut(
        TYPE_STANDARD | RECIPIENT_INTERFACE,
        REQ_SET_INTERFACE,
        alternate,
        number,
      );
    } catch (e) {
      // (An interface with one setting may stall the request for it: that's it in it, USB 2.0 9.4.10.)
      if (!(
        e instanceof UsbError &&
        e.status === "stall" &&
        this.singleSetting(number)
      )) {
        this.alternates.set(number, was);
        await this.hc.configure(this.endpoints()).catch(() => {});
        // The old setting's endpoints, added again, start at DATA0 on the
        // controller, while the device's toggles weren't touched (it kept
        // that setting, after a stall at least): CLEAR_FEATURE(ENDPOINT_HALT)
        // starts them at DATA0 too (USB 2.0 9.4.5).
        const old = cfg?.interfaces.find(
          (i) => i.number === number && i.alternate === was,
        );
        for (const ep of old?.endpoints ?? [])
          await this.clearHalt(ep.address).catch(() => {});
        throw e;
      }
    }
    const node = this.interfaceNode(number);
    if (node !== null && node.usb !== null)
      node.usb = { device: this, interface: iface };
    return iface;
  }

  /** Whether interface `number` has one setting only. */
  private singleSetting(number: number): boolean {
    const all = this.configuration?.interfaces ?? [];
    return all.filter((i) => i.number === number).length === 1;
  }

  /** Interface `number`'s node in the device tree. */
  interfaceNode(number: number): Device | null {
    const cfg = this.configuration;
    if (this.node === null || cfg === null) return null;
    return (
      this.node.children.find(
        (c) => c.name === `${this.name}:${cfg.value}.${number}`,
      ) ?? null
    );
  }

  /**
   * Another configuration, once it's enumerated: its interfaces' drivers
   * let go and their nodes go, the configuration is set, and the new
   * interfaces' nodes come (their drivers bound).
   */
  async chooseConfiguration(value: number): Promise<void> {
    const config =
      value === 0
        ? null
        : (this.configurations.find((c) => c.value === value) ?? null);
    if (value !== 0 && config === null)
      throw new UsbError("error", `${this.name} has no configuration ${value}`);
    const power = this.hub.ports.portPower(this.port);
    if (config !== null && config.maxPowerMa > power)
      throw new UsbError("error", `${this.name}: ${needs(config, power)}`);
    const node = this.node;
    if (node !== null)
      for (const c of [...node.children])
        if (c.usb !== null && c.usb.interface !== null) removeDevice(c);
    await this.setConfiguration(config);
    this.unconfigured = config === null ? "unconfigured" : "";
    if (node !== null) for (const c of interfaceNodes(this)) addDevice(node, c);
  }

  /** A bulk or interrupt transfer: IN reads up to `data` bytes, OUT writes `data`; any number may be queued on an endpoint. */
  transfer(
    endpoint: number,
    data: number | Uint8Array,
    options?: TransferOptions,
  ): Promise<Uint8Array> {
    return this.use(async () => {
      await this.clearing.get(endpoint);
      return this.hc
        .transfer(endpoint, data, options)
        .catch((e: unknown) =>
          this.failed(
            e,
            endpoint,
            this.endpointTypes.get(endpoint) ?? XFER_INTERRUPT,
          ),
        );
    });
  }

  /** An isochronous transfer: a packet a service interval (hcd.ts HcDevice.isochronous). */
  isochronous(
    endpoint: number,
    packets: number[] | Uint8Array[],
    options?: IsoOptions,
  ): Promise<IsoResult> {
    return this.use(() => this.hc.isochronous(endpoint, packets, options));
  }

  /** Calls off the transfer in flight on an endpoint (a stream of it): it fails with "cancelled". */
  async cancel(endpoint: number, stream?: number): Promise<void> {
    if (this.gone) return;
    if (stream === undefined) this.calledOff.add(endpoint);
    await this.hc.cancel(endpoint, stream);
  }

  /** Gives bulk endpoints `count` streams each (0: none again): how many they have. */
  async setStreams(endpoints: number[], count: number): Promise<number> {
    await this.ready();
    return this.hc.setStreams(endpoints, count);
  }

  /**
   * An interrupt (or bulk) IN endpoint as an async iterator: each transfer
   * of up to `length` bytes, one after another while it's iterated. A stall
   * is cleared and the endpoint read again; transaction errors (a flaky
   * cable) are retried after a pause, up to `errors` in a row (10, or as
   * `options` says; Infinity: for as long as it takes, a pause of `pause` ms
   * each). It ends when the device goes, when its driver calls the
   * transfer off (cancel(), as a driver that lets go does), or when the loop
   * does (break: return()); a transfer called off otherwise (the device
   * was reset) is read again, once the reset is done.
   *
   *   for await (const report of usb.interruptIn(0x81, 8)) handle(report);
   */
  async *interruptIn(
    endpoint: number,
    length: number,
    options: { errors?: number; pause?: number } = {},
  ): AsyncGenerator<Uint8Array, void, undefined> {
    const most = options.errors ?? 10;
    let errors = 0;
    this.calledOff.delete(endpoint);
    for (;;) {
      if (this.calledOff.delete(endpoint)) return;
      let data: Uint8Array;
      try {
        data = await this.transfer(endpoint, length);
      } catch (e) {
        if (this.gone || (e instanceof UsbError && e.status === "gone")) return;
        if (e instanceof UsbError && e.status === "cancelled") {
          if (this.calledOff.delete(endpoint)) return;
          await this.resetting?.catch(() => {});
          continue;
        }
        // (What isn't a UsbError, no memory for a buffer say, is retried as one.)
        if (++errors > most) throw e;
        const what = e instanceof Error ? e.message : String(e);
        if (errors === 10 && most === Infinity)
          print(
            `usb ${this.name}: endpoint ${hex(endpoint)} keeps failing (${what}); trying on`,
          );
        const pause = options.pause ?? 10 * Math.min(errors, 10);
        if (!(e instanceof UsbError && e.status === "stall"))
          await sleep(pause);
        try {
          await this.clearHalt(endpoint);
        } catch {
          // (It's still halted then, which the next transfer says at once.)
          if (this.gone) return;
          await sleep(pause);
        }
        continue;
      }
      errors = 0;
      yield data;
    }
  }

  /** Tells the controller it's a hub (hub.ts, before usbAddHub). */
  async setHub(info: HubInfo): Promise<void> {
    await this.ready();
    this.multiTT = info.multiTT;
    await this.hc.setHub(info);
  }

  /**
   * Clears an endpoint (a stall or another error halts it), at the device,
   * then at the controller, whose toggle only starts over if the device's
   * did; one that fails may be tried again. What's queued on it meanwhile
   * waits.
   */
  clearHalt(endpoint: number): Promise<void> {
    const run = async (): Promise<void> => {
      await this.controlOut(
        TYPE_STANDARD | RECIPIENT_ENDPOINT,
        REQ_CLEAR_FEATURE,
        FEATURE_ENDPOINT_HALT,
        endpoint,
      );
      await this.hc.resetEndpoint(endpoint);
    };
    const done = (this.clearing.get(endpoint) ?? Promise.resolve()).then(run);
    const over = (): void => {
      if (this.clearing.get(endpoint) === gate) this.clearing.delete(endpoint);
    };
    const gate = done.then(over, over);
    this.clearing.set(endpoint, gate);
    return done;
  }

  /** The nodes of its interfaces that have a driver, but interface `but`'s. */
  private others(but: number): Device[] {
    return (this.node?.children ?? []).filter(
      (c) => c.driver !== null && c.usb?.interface?.number !== but,
    );
  }

  /** Whether the drivers of its interfaces but `by` can go on after a reset. */
  resettable(by: number): boolean {
    return this.others(by).every((c) => c.instance?.reset !== undefined);
  }

  /**
   * Its port reset, as the last thing that may make it answer again: it's
   * addressed anew, has to be the same device (its device descriptor and
   * serial), and is put back in its configuration and alternate settings.
   * What was in flight fails; what's asked of it meanwhile waits. Drivers
   * of its interfaces but `by`, whose driver asks for this, set theirs up
   * again (DriverInstance.reset). A device that didn't come back as it was,
   * or that a driver can't go on with, is taken away and enumerated anew.
   * Waits for the bus (other enumerations).
   */
  reset(by: number): Promise<void> {
    const done = exclusive(this.host, async () => {
      if (this.gone) throw new UsbError("gone", `${this.name} is unplugged`);
      print(`usb ${this.name}: resetting it`);
      let release: () => void = () => {};
      this.hold(new Promise<void>((resolve) => (release = resolve)));
      try {
        // (Its endpoints first: nothing's in flight as its port is reset.)
        await this.hc.configure([]);
        await this.hc.cancel(0);
        await clearTranslator(this.hub, this.port, this.speed, this.address);
        const speed = await this.hub.ports.resetPort(this.port);
        if (speed !== this.speed)
          throw new Error(
            speed === null
              ? "the port didn't come up"
              : `it came back at ${speed} speed`,
          );
        await takeResetChange(this.hub, this.port);
        await sleep(RESET_RECOVERY);
        this.suspended = false;
        this.armed = false;
        await this.hc.resetDevice();
        this.address = await this.hc.setAddress();
        await sleep(SET_ADDRESS_SETTLE);
        const d = parseDevice(
          await this.hc.control({
            requestType: DIR_IN,
            request: REQ_GET_DESCRIPTOR,
            value: DESC_DEVICE << 8,
            index: 0,
            length: 18,
          }),
        );
        await this.sayIsochDelay((s) => this.hc.control(s));
        const was = this.descriptor;
        if (
          was === null ||
          d.vendor !== was.vendor ||
          d.product !== was.product ||
          d.release !== was.release ||
          d.configurations !== was.configurations
        )
          throw new Error("it's another device now");
        if (this.serial !== "") {
          const serial = parseString(
            await this.hc.control({
              requestType: DIR_IN,
              request: REQ_GET_DESCRIPTOR,
              value: (DESC_STRING << 8) | was.serialIndex,
              index: this.language,
              length: 255,
            }),
            this.quirks.has("swapunicode"),
          );
          if (serial?.trim() !== this.serial)
            throw new Error("its serial number changed");
        }
        const cfg = this.configuration;
        if (cfg === null) return;
        await this.hc.configure(this.endpoints());
        await this.hc.control({
          requestType: 0,
          request: REQ_SET_CONFIGURATION,
          value: cfg.value,
          index: 0,
          length: 0,
        });
        for (const [n, alt] of this.alternates)
          if (alt !== 0)
            await this.hc
              .control({
                requestType: RECIPIENT_INTERFACE,
                request: REQ_SET_INTERFACE,
                value: alt,
                index: n,
                length: 0,
              })
              .catch((e: unknown) => {
                if (!(
                  e instanceof UsbError &&
                  e.status === "stall" &&
                  this.singleSetting(n)
                ))
                  throw e;
              });
        for (const c of this.others(by))
          if (c.instance?.reset === undefined)
            throw new Error(`${c.name}'s driver can't go on with it`);
      } catch (e) {
        print(
          `usb ${this.name}: after its reset: ${e instanceof Error ? e.message : String(e)}; enumerating it again`,
        );
        await detach(this.hub, this.port);
        void queuePort(this.hub, this.port);
        throw new UsbError(
          "gone",
          `${this.name} was taken away after its reset`,
        );
      } finally {
        release();
      }
      for (const c of this.others(by)) c.instance?.reset?.();
    });
    this.resetting = done;
    const clear = (): void => {
      if (this.resetting === done) this.resetting = null;
    };
    done.then(clear, clear);
    return done;
  }

  /**
   * The interfaces that head its functions (USB 3.2 9.4.1): the first of
   * each interface association, and each interface in none.
   */
  private functionHeads(): number[] {
    const cfg = this.configuration;
    if (cfg === null) return [];
    const numbers = [...new Set(cfg.interfaces.map((i) => i.number))];
    return numbers.filter(
      (n) =>
        !cfg.associations.some((a) => n > a.first && n < a.first + a.count),
    );
  }

  /**
   * Arms its remote wakeup (on) or disarms it (off), as it has it: a USB 2
   * device's DEVICE_REMOTE_WAKEUP, a USB 3 device's functions suspended
   * with remote wake enabled (and taken out of that again). What it
   * refuses is only printed.
   */
  private async wakeup(on: boolean): Promise<void> {
    const cfg = this.configuration;
    if (cfg === null || (cfg.attributes & 0x20) === 0) return;
    const send = (
      request: number,
      value: number,
      index: number,
      recipient: number,
    ): Promise<unknown> =>
      this.hc
        .control({ requestType: recipient, request, value, index, length: 0 })
        .catch((e: unknown) =>
          print(
            `usb ${this.name}: ${on ? "arming" : "disarming"} its remote wakeup: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
    if (this.superSpeed) {
      for (const n of this.functionHeads())
        await send(
          REQ_SET_FEATURE,
          FEATURE_FUNCTION_SUSPEND,
          (on ? (FUNCTION_LOW_POWER | FUNCTION_REMOTE_WAKE) << 8 : 0) | n,
          RECIPIENT_INTERFACE,
        );
    } else
      await send(
        on ? REQ_SET_FEATURE : REQ_CLEAR_FEATURE,
        FEATURE_DEVICE_REMOTE_WAKEUP,
        0,
        RECIPIENT_DEVICE,
      );
    this.armed = on;
  }

  /** Its port's link in U3: it draws next to no power until it's resumed. (It stays awake if it's talked to meanwhile.) */
  suspend(): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.gone || this.suspended) return;
      this.suspending = true;
      try {
        // (Woken by what it does itself, if it can: a keyboard's key.)
        await this.wakeup(true);
        await this.hc.suspend?.();
        if (this.inUse === 0) {
          await this.hub.ports.suspendPort(this.port);
          this.suspended = true;
          // USB 2.0 7.1.7.6: it's suspended once its bus has been idle for 10 ms (and EHCI wants those before a resume).
          await sleep(SUSPEND_SETTLE);
        }
      } finally {
        if (!this.suspended && this.armed && !this.gone)
          await this.wakeup(false);
        this.suspending = false;
      }
    };
    this.power = this.power.then(run, run);
    return this.power;
  }

  /** Out of suspend (it's talked to, or the hub says it woke): the hubs above it first. */
  resume(): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.gone || !this.suspended) return;
      const above = this.hub.device;
      if (above !== null && above.suspended) await above.resume();
      this.resuming = true;
      try {
        await sleep(RESUME_DELAY);
        await this.hub.ports.resumePort(this.port);
        await sleep(RESUME_RECOVERY);
      } finally {
        this.resuming = false;
      }
      this.suspended = false;
      this.lastUse = timeNow();
      if (this.armed) await this.wakeup(false);
      watchIdle(this);
    };
    this.power = this.power.then(run, run);
    return this.power;
  }

  /** It woke itself (remote wakeup): its port is in U0 again. */
  woke(): void {
    if (!this.suspended || this.resuming) return;
    this.suspended = false;
    this.lastUse = timeNow();
    print(`usb ${this.name}: woke up`);
    const run = async (): Promise<void> => {
      await sleep(RESUME_RECOVERY);
      if (this.armed && !this.gone) await this.wakeup(false);
    };
    this.power = this.power.then(run, run);
    watchIdle(this);
  }

  /** Whether it's been left alone for `ms`. */
  idleFor(ms: number): boolean {
    return this.inUse === 0 && timeNow() - this.lastUse >= ms;
  }

  /**
   * Tells a SuperSpeed device how long what the host sends takes to reach
   * it, for isochronous timestamps (USB 3.2 9.4.11): each hub's delay on
   * the way, and each link's. One that refuses is used all the same.
   */
  private async sayIsochDelay(
    send: (setup: Setup) => Promise<unknown>,
  ): Promise<void> {
    if (!this.superSpeed) return;
    let delay = LINK_DELAY;
    for (let h = this.hub; h.device !== null; h = h.device.hub)
      delay += (h.ports.delay ?? 0) + LINK_DELAY;
    try {
      await send({
        requestType: TYPE_STANDARD | RECIPIENT_DEVICE,
        request: REQ_SET_ISOCH_DELAY,
        value: Math.min(delay, 0xffff),
        index: 0,
        length: 0,
      });
    } catch (e) {
      if (!(e instanceof UsbError) || e.status === "gone") throw e;
    }
  }

  /** Reads its descriptors and strings, and chooses a configuration. */
  async enumerate(maxPacket0: number): Promise<void> {
    this.address = await this.hc.setAddress();
    await sleep(SET_ADDRESS_SETTLE);
    // Eight bytes are always safe whatever the packet size: they say it.
    const head = await this.getDescriptor(DESC_DEVICE, 0, 8);
    if (head.length < 8 || head[1] !== DESC_DEVICE)
      throw new Error(
        `the device descriptor's first 8 bytes came as ${head.length}, type ${head[1] ?? "none"}`,
      );
    const mps = packet0Of(this.speed, head[7]);
    if (mps !== maxPacket0) await this.hc.setMaxPacket0(mps);
    const d = parseDevice(await this.getDescriptor(DESC_DEVICE, 0, 18));
    this.descriptor = d;
    this.quirks = quirksOf(
      DEVICE_QUIRKS,
      DEVICE_QUIRK_NAMES,
      "usb.quirks",
      d.vendor,
      d.product,
      d.release,
    );
    if (this.quirks.size > 0)
      print(`usb ${this.name}: ${this.ids}: ${[...this.quirks].join(", ")}`);
    await this.sayIsochDelay((s) =>
      this.controlOut(s.requestType, s.request, s.value, s.index),
    );
    // Its configurations (the first MAX_CONFIGS); one that's malformed is left out.
    for (let i = 0; i < Math.min(d.configurations, MAX_CONFIGS); i++) {
      const first = await this.getDescriptor(DESC_CONFIGURATION, i, 9);
      if (first.length < 9 || first[1] !== DESC_CONFIGURATION)
        throw new Error(
          `configuration ${i} came as ${first.length} bytes, type ${first[1] ?? "none"}`,
        );
      const total = Math.max(9, first[2] | (first[3] << 8));
      try {
        const c = parseConfiguration(
          await this.getDescriptor(DESC_CONFIGURATION, i, total),
          this.speed,
        );
        c.index = i;
        this.configurations.push(c);
      } catch (e) {
        if (e instanceof UsbError) throw e;
        print(
          `usb ${this.name}: configuration ${i}: ${e instanceof Error ? e.message : String(e)}; left out`,
        );
      }
    }
    // USB 2.01 and later have a BOS descriptor (what's missing or wrong of it doesn't matter).
    if (d.usb >= 0x0201) {
      try {
        const first = await this.getDescriptor(DESC_BOS, 0, 5);
        const total =
          first.length >= 5 && first[1] === DESC_BOS
            ? first[2] | (first[3] << 8)
            : 0;
        if (total >= 5) this.bos = await this.getDescriptor(DESC_BOS, 0, total);
      } catch (e) {
        if (!(e instanceof UsbError) || e.status === "gone") throw e;
      }
    }
    // Language IDs, then the strings in US English or the first language there is.
    if (!this.quirks.has("nostrings")) {
      try {
        const langs = parseLanguages(
          await this.getDescriptor(DESC_STRING, 0, 255),
        );
        this.language =
          langs.indexOf(LANG_EN_US) >= 0 ? LANG_EN_US : (langs[0] ?? 0);
      } catch (e) {
        if (!(e instanceof UsbError) || e.status === "gone") throw e;
      }
    }
    // (One that lists no language, or can't, is only asked for a string that's needed.)
    if (this.language !== 0) {
      this.manufacturer = await this.string(d.manufacturerIndex);
      this.product = await this.string(d.productIndex);
      this.serial = await this.string(d.serialIndex);
    }
    const chosen = chooseConfiguration(this);
    if (typeof chosen === "string") this.unconfigured = chosen;
    else await this.setConfiguration(chosen);
    if (this.quirks.has("labelprinter") && this.configuration !== null)
      await this.labelPrinter();
  }

  /**
   * A label printer that starts as storage (Dymo's LabelManager PnP):
   * told so through its HID interface (bytes 1b 5a 01), it leaves that
   * mode and comes back as the printer. It's left unconfigured meanwhile.
   */
  private async labelPrinter(): Promise<void> {
    const i = this.interfaces().find((x) => x.number === 0);
    const out = i?.endpoints.find(
      (e) =>
        (e.address & 0x80) === 0 &&
        (e.type === XFER_INTERRUPT || e.type === XFER_BULK),
    );
    if (
      i === undefined ||
      out === undefined ||
      i.class !== 3 ||
      i.subclass !== 0
    )
      return;
    try {
      await this.hc.transfer(out.address, Uint8Array.of(0x1b, 0x5a, 0x01), {
        ms: 1000,
      });
      print(`usb ${this.name}: switched out of its storage mode`);
      await this.setConfiguration(null);
      this.unconfigured = "switched to its other mode";
    } catch (e) {
      print(
        `usb ${this.name}: switching it out of its storage mode: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /** "QEMU USB Keyboard (QEMU, 0627:0001), high speed, address 1". */
  describe(): string {
    const by = this.manufacturer ? `${this.manufacturer}, ` : "";
    return `${this.title} (${by}${this.ids}), ${this.speed} speed, address ${this.address}`;
  }

  /** The interfaces of the configuration it's in, in their alternate settings now. */
  interfaces(): Interface[] {
    const cfg = this.configuration;
    if (cfg === null) return [];
    return cfg.interfaces.filter(
      (i) => i.alternate === (this.alternates.get(i.number) ?? 0),
    );
  }
}

/** Why a device isn't put in configuration `c`: its port has too little power. */
const needs = (c: Configuration, power: number): string =>
  `it needs ${c.maxPowerMa} mA, and its port has ${power} mA`;

/**
 * The configuration to put a device in (USB 2.0 9.4.7, as Linux chooses):
 * the one its quirks say if they do; else of those the port has the power
 * for, the first whose interfaces aren't all vendor-specific if there's
 * one, else the first; or why there's none.
 */
function chooseConfiguration(d: UsbDevice): Configuration | string | null {
  if (d.configurations.length === 0)
    return "none of its configurations could be read";
  // (bMaxPower is what it draws from the bus whatever its power source: a
  // self-powered configuration says so too, USB 2.0 9.6.3.)
  const power = d.hub.ports.portPower(d.port);
  const index = d.quirks.has("firstconfig")
    ? 0
    : d.quirks.has("secondconfig")
      ? 1
      : -1;
  const forced = d.configurations.find((c) => c.index === index);
  if (forced !== undefined)
    return forced.maxPowerMa <= power ? forced : needs(forced, power);
  const fits = d.configurations.filter((c) => c.maxPowerMa <= power);
  if (fits.length === 0)
    return needs(
      d.configurations.reduce((a, c) => (c.maxPowerMa < a.maxPowerMa ? c : a)),
      power,
    );
  return (
    fits.find((c) => c.interfaces.some((i) => i.class !== 0xff)) ?? fits[0]
  );
}

// ---------------------------------------------------------------- hosts and ports

const hosts: UsbHost[] = [];

// USB 2.0 7.1.7.3 and 7.1.7.5 ask for at least 100 ms of debounce (TATTDB),
// 10 ms of reset recovery (TRSTRCY) and 2 ms after SET_ADDRESS (9.2.6.3):
// these are longer, as some devices need more.
/** How long a connection must last before it's enumerated, checked how often, and given up on after. */
const DEBOUNCE_STABLE = 300;
const DEBOUNCE_STEP = 25;
const DEBOUNCE_TIMEOUT = 1500;
/** After a port reset, before talking to the device. */
const RESET_RECOVERY = 20;
/** After SET_ADDRESS, before the device is spoken to at its address. */
const SET_ADDRESS_SETTLE = 10;
/** USB 3.2 Table 8-35's tTPTransmissionDelay, a link's (ns). */
const LINK_DELAY = 40;
/** How many times a device that's lost (its port disabled) is enumerated again before it's left, each time within RESTART_WINDOW ms of the one before. */
const MAX_RESTARTS = 5;
const RESTART_WINDOW = 10 * 60000;
/** Before resuming a port, and after (USB 2.0 7.1.7.7: 20 ms of resume signalling, then TRSMRCY's 10 ms; the port waited for those). */
const RESUME_DELAY = 20;
const RESUME_RECOVERY = 30;
/** After a device's link is suspended (USB 2.0 7.1.7.6). */
const SUSPEND_SETTLE = 10;
/** Over-currents: how many times a port gets its power back at once within REPOWER_WINDOW ms, and the longest it waits after that. */
const REPOWERS = 3;
const REPOWER_WINDOW = 60000;
const REPOWER_MAX = 5 * 60000;

/**
 * When a port (of a hub, or a controller's root ports) that lost its power
 * to an over-current gets it back: at once the first REPOWERS times within
 * a minute of having it, then after longer and longer, so that a short
 * that's still there doesn't cycle the port's power without end.
 */
export class Repowers {
  private readonly ports = new Map<number, { count: number; at: number }>();
  constructor(private readonly name: string) {}

  /** How long port `port` (0: all of them) waits before its power is switched on again (ms). */
  delay(port: number): number {
    const now = timeNow();
    const r = this.ports.get(port) ?? { count: 0, at: -Infinity };
    if (now - r.at >= REPOWER_WINDOW) r.count = 0;
    r.count++;
    r.at = now;
    this.ports.set(port, r);
    if (r.count <= REPOWERS) return 0;
    const wait = Math.min(REPOWER_MAX, 1000 * 2 ** (r.count - REPOWERS));
    print(
      `${this.name}: ${port === 0 ? "its ports" : `port ${port}`}: over-current again: power back in ${wait / 1000} s`,
    );
    return wait;
  }

  /** Port `port`'s power is on again (from now on, a minute without an over-current starts the count again). */
  powered(port: number): void {
    const r = this.ports.get(port);
    if (r !== undefined) r.at = timeNow();
  }
}

/** How long a controller's frame number may stand still while something waits for frames to go by (ms). */
const FRAMES_MS = 100;

/**
 * Whether a controller's frame number, looked at over and over, still
 * counts: one that stands still has stopped without a word (it lost its
 * power, or was reset), and what waits for a frame would wait for good.
 */
export class FrameWatch {
  private last = -1;
  private since = 0;

  /** It's in frame `frame` now: whether it has been for FRAMES_MS. */
  stopped(frame: number): boolean {
    if (frame !== this.last) {
      this.last = frame;
      this.since = timeNow();
    }
    return timeNow() - this.since >= FRAMES_MS;
  }
}

/** Enumerations a device gets before it's given up on. */
const ATTEMPTS = 3;
/** Configurations of a device that are read. */
const MAX_CONFIGS = 8;
/** The errors after which a transaction translator is cleared. */
const TT_ERRORS = new Set<UsbStatus>([
  "timeout",
  "transaction",
  "babble",
  "overrun",
]);

/** The default pipe's packet size at a speed, before the device descriptor says it. */
function packet0(speed: UsbSpeed): number {
  return isSuperSpeed(speed) ? 512 : speed === "high" ? 64 : 8;
}

/**
 * The default pipe's packet size as bMaxPacketSize0 says it (USB 2.0
 * 5.5.3, USB 3.2 9.6.1): fixed at low, high and SuperSpeed whatever it
 * says, at full speed 8, 16, 32 or 64 (rounded down; 0 as 64).
 */
function packet0Of(speed: UsbSpeed, b: number): number {
  if (speed !== "full") return packet0(speed);
  return b === 0 || b >= 64 ? 64 : b >= 32 ? 32 : b >= 16 ? 16 : 8;
}

/** The nodes of a device's interfaces, for the configuration it's in. */
function interfaceNodes(d: UsbDevice): Device[] {
  const cfg = d.configuration;
  return d.interfaces().map((i) => {
    const child = new Device(
      "usb",
      `${d.name}:${cfg === null ? 0 : cfg.value}.${i.number}`,
      className(i.class, i.subclass, i.protocol),
    );
    child.usb = { device: d, interface: i };
    return child;
  });
}

/** Puts a device's nodes (it, then an interface each) in the device tree, where drivers find them. */
function attach(d: UsbDevice): void {
  const node = new Device("usb", d.name, d.title);
  node.usb = { device: d, interface: null };
  if (d.unconfigured) node.problem = `not configured: ${d.unconfigured}`;
  for (const c of interfaceNodes(d)) node.add(c);
  d.node = node;
  addDevice(d.hub.node, node);
  watchIdle(d);
}

/** Whether a driver has any of a device's interfaces. */
function bound(d: UsbDevice): boolean {
  return (
    d.node !== null &&
    d.node.children.some(
      (c) => c.usb !== null && c.usb.interface !== null && c.driver !== null,
    )
  );
}

/** Suspends `d` once it's been idle for IDLE_MS with no driver (longer each time that fails). */
function watchIdle(d: UsbDevice): void {
  if (d.watched) return;
  d.watched = true;
  void (async () => {
    for (let failures = 0; ;) {
      const idle = IDLE_MS * 2 ** Math.min(failures, IDLE_BACKOFF);
      await sleep(idle);
      if (d.gone || d.suspended || bound(d) || d.downstream !== null) break;
      if (!d.idleFor(idle)) continue;
      try {
        await d.suspend();
        if (d.suspended) break;
      } catch (e) {
        if (d.gone) break;
        failures++;
        print(
          `usb ${d.name}: suspending it: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    d.watched = false;
  })();
}

/** What's on `port` is gone: what's behind it if it's a hub first, then it. */
async function detach(hub: Hub, port: number): Promise<void> {
  const f = hub.failed[port];
  if (f !== null) {
    hub.failed[port] = null;
    removeDevice(f);
  }
  const d = hub.children[port];
  if (d === null) return;
  hub.children[port] = null;
  if (d.downstream !== null) await detachAll(d.downstream);
  d.gone = true;
  if (d.node !== null) removeDevice(d.node);
  print(`usb ${d.name}: disconnected`);
  // (What the controller makes of it doesn't keep the rest of a hub's tree from going.)
  await d.hc
    .release()
    .catch((e: unknown) =>
      print(
        `usb ${d.name}: releasing it: ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
}

async function detachAll(hub: Hub): Promise<void> {
  hub.gone = true;
  for (let p = 1; p < hub.children.length; p++) await detach(hub, p);
}

/** Whether the port's connection stays for DEBOUNCE_STABLE ms (USB 2.0 7.1.7.3, as Linux's hub_port_debounce). */
async function debounce(hub: Hub, port: number): Promise<boolean> {
  let last: boolean | null = null;
  let stable = 0;
  for (let t = 0; t < DEBOUNCE_TIMEOUT; t += DEBOUNCE_STEP) {
    if (hub.gone) return false;
    const st = await hub.ports.portState(port);
    if (st.changed || st.connected !== last) {
      last = st.connected;
      stable = 0;
    } else if ((stable += DEBOUNCE_STEP) >= DEBOUNCE_STABLE)
      return st.connected;
    await sleep(DEBOUNCE_STEP);
  }
  print(`usb ${hub.portName(port)}: its connection kept bouncing`);
  return false;
}

/**
 * A SuperSpeed port was reset, which may have had its link connect anew (a
 * warm reset): that change is taken, before the device is talked to, so that
 * one seen later is another device's (checkPort).
 */
async function takeResetChange(hub: Hub, port: number): Promise<void> {
  if (hub.ports.superSpeedPort(port)) await hub.ports.portState(port);
}

/** One go at enumerating what's on `port`: the device, or a throw. */
async function enumerateOnce(
  hub: Hub,
  port: number,
): Promise<UsbDevice | null> {
  const speed = await hub.ports.resetPort(port);
  // (Its controller was started again meanwhile, say: the port is another bus's.)
  if (hub.gone) return null;
  if (speed === null) {
    if (!(await hub.ports.portState(port)).connected) return null;
    throw new Error("the port didn't come up after its reset");
  }
  await takeResetChange(hub, port);
  await sleep(RESET_RECOVERY);
  if (hub.gone) return null;
  const mps0 = packet0(speed);
  const route = hub.route(port, speed);
  const d = new UsbDevice(
    hub,
    port,
    route,
    speed,
    await hub.host.hc.newDevice(route, speed, mps0),
  );
  try {
    await d.enumerate(mps0);
  } catch (e) {
    d.gone = true;
    await d.hc.release().catch(() => {});
    await clearTranslator(hub, port, speed, d.address);
    throw e;
  }
  return d;
}

/**
 * A low or full speed device behind a high speed hub failed to enumerate,
 * or is about to be reset: the hub's transaction translator may hold what
 * was in flight. The whole TT is reset when the device is the only low or
 * full speed one on that hub, else its default pipe's buffer is cleared.
 */
async function clearTranslator(
  hub: Hub,
  port: number,
  speed: UsbSpeed,
  address: number,
): Promise<void> {
  if (speed !== "low" && speed !== "full") return;
  const t = hub.translator(port);
  if (t === null) return;
  const slow =
    hub === t.hub
      ? t.hub.children.filter(
          (c, p) =>
            c !== null &&
            p !== port &&
            (c.speed === "low" || c.speed === "full"),
        ).length
      : 1;
  if (hub === t.hub && slow === 0) await t.hub.ports.resetTT?.(t.port);
  else await t.hub.ports.clearTT?.(t.port, (address & 0x7f) << 4);
}

/**
 * What's on `port` is given up on: its port is disabled (and lit amber)
 * until it's unplugged, and it shows as an unknown device, with its
 * problem. On a SuperSpeed port it's gone then, to connect to the USB 2.0
 * port that's its pair.
 */
async function giveUp(hub: Hub, port: number, problem: string): Promise<void> {
  await hub.ports.disablePort(port).catch(() => {});
  if (hub.ports.superSpeedPort(port)) hub.disabled[port] = true;
  await hub.ports.indicate?.(port, "error").catch(() => {});
  const node = new Device("usb", hub.portName(port), "Unknown USB device");
  node.problem = problem;
  hub.failed[port] = node;
  addDevice(hub.node, node);
}

/**
 * A USB 2.0 port lost its device, which may have been on it because its
 * SuperSpeed pair was given up on: that looks for devices again. A hub's
 * is the port of that number of the SuperSpeed hub at the same place;
 * which root port is whose isn't known, so it's any of them.
 */
async function lookAgain(hub: Hub, port: number): Promise<void> {
  const again = async (h: Hub, p: number): Promise<void> => {
    if (h.disabled[p] !== true) return;
    h.disabled[p] = false;
    await h.ports.detectPort?.(p).catch(() => {});
  };
  const d = hub.device;
  if (d === null) {
    for (let p = 1; p < hub.disabled.length; p++) await again(hub, p);
    return;
  }
  const path = d.route.hubPorts.join(".");
  for (const o of usbDevices())
    if (
      o.host === hub.host &&
      o.superSpeed &&
      o.downstream !== null &&
      o.route.hubPorts.join(".") === path
    )
      await again(o.downstream, port);
}

async function connect(hub: Hub, port: number): Promise<void> {
  const name = hub.portName(port);
  if (!(await debounce(hub, port))) return;
  let error = "";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (hub.gone) return;
    try {
      const d = await enumerateOnce(hub, port);
      if (d === null) return;
      if (hub.gone) {
        d.gone = true;
        await d.hc.release().catch(() => {});
        return;
      }
      hub.children[port] = d;
      const n = d.interfaces().length;
      print(
        `usb ${d.name}: ${d.describe()}, ${n} interface${n === 1 ? "" : "s"}${d.unconfigured ? ` (not configured: ${d.unconfigured})` : ""}`,
      );
      attach(d);
      return;
    } catch (e) {
      if (hub.gone) return;
      error = e instanceof Error ? e.message : String(e);
      if (attempt < ATTEMPTS) {
        print(`usb ${name}: enumeration failed (${error}); trying again`);
        await sleep(100 * attempt);
      }
    }
  }
  // (Its controller may have been started again: the port is another hub's now.)
  if (hub.gone) return;
  print(`usb ${name}: enumeration failed: ${error}; port disabled`);
  await giveUp(hub, port, `its enumeration failed: ${error}`);
}

/** Brings what the core knows of a hub's port in line with what's there. */
async function checkPort(hub: Hub, port: number): Promise<void> {
  if (hub.gone) return;
  const st = await hub.ports.portState(port);
  const d = hub.children[port];
  // A disconnect disables the port: a device whose port isn't enabled is gone (or was replaced).
  // A SuperSpeed port enables itself again: what connected there since is a device nobody has talked to yet.
  const left =
    (d !== null &&
      (!(st.connected && st.enabled) ||
        (st.changed && hub.ports.superSpeedPort(port)))) ||
    (hub.failed[port] !== null && (!st.connected || st.changed));
  if (left) {
    await detach(hub, port);
    if (hub.failed[port] === null)
      await hub.ports.indicate?.(port, "auto").catch(() => {});
    // Still there, its port disabled under it (an error on the bus): enumerated again, but not forever.
    if (d !== null && st.connected && !st.changed) {
      const r = hub.restarts[port];
      if (timeNow() - r.at > RESTART_WINDOW) r.count = 0;
      r.at = timeNow();
      if (++r.count > MAX_RESTARTS) {
        print(
          `usb ${hub.portName(port)}: lost ${MAX_RESTARTS} times; left alone until it's plugged in again`,
        );
        await giveUp(hub, port, `it was lost ${MAX_RESTARTS} times`);
        return;
      }
    }
  }
  if (!st.connected || st.changed) hub.restarts[port].count = 0;
  if (!st.connected && (left || st.changed) && !hub.ports.superSpeedPort(port))
    await lookAgain(hub, port);
  if (d !== null && !d.gone && d.suspended && !st.suspended && st.enabled)
    d.woke();
  // (A port that was without power isn't disabled any more.)
  if (st.connected || st.overCurrent) hub.disabled[port] = false;
  if (st.overCurrent) return; // (it has no power: its hub gives it back once that's over)
  if (
    st.connected &&
    hub.children[port] === null &&
    hub.failed[port] === null
  ) {
    try {
      await connect(hub, port);
    } catch (e) {
      print(
        `usb ${hub.portName(port)}: enumeration failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

/** Runs `task` after everything queued on the bus; its failure is printed. */
function enqueue(host: UsbHost, task: () => Promise<void>): Promise<void> {
  return exclusive(host, task).catch((e: unknown) => {
    print(`usb: ${e instanceof Error ? e.message : String(e)}`);
  });
}

/** Runs `task` after everything queued on the bus: what it gives, or its throw. */
function exclusive<T>(host: UsbHost, task: () => Promise<T>): Promise<T> {
  const run = host.queue.then(task, task);
  host.queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const queuePort = (hub: Hub, port: number): Promise<void> =>
  enqueue(hub.host, () => checkPort(hub, port));

/** Every port of `hub` checked, in order: settles when they all are. */
function scan(hub: Hub): Promise<void> {
  let last: Promise<void> = Promise.resolve();
  for (let p = 1; p <= hub.ports.ports; p++) last = queuePort(hub, p);
  return last;
}

/**
 * A host controller, running, joins the core (as bus 1, 2, ...: the first
 * number free): its root ports are enumerated, and watched from then on.
 * Settles when what was plugged in at the start is enumerated (a driver's
 * `ready` waits for it).
 */
export function usbAddHost(hc: HostController, node: Device): Promise<void> {
  let n = 1;
  while (hosts.some((h) => h.number === n)) n++;
  const host = new UsbHost(n, hc, node);
  hosts.push(host);
  hosts.sort((a, b) => a.number - b.number);
  hc.onPortChange = (port) => void queuePort(host.root, port);
  return scan(host.root);
}

/**
 * A controller that forgot its devices (it was reset, or is going away):
 * they're taken away at once, without asking it anything.
 */
export function usbDropHost(hc: HostController): void {
  const host = hosts.find((h) => h.hc === hc);
  if (host === undefined) return;
  hc.onPortChange = null;
  const drop = (hub: Hub): void => {
    hub.gone = true;
    for (let p = 1; p < hub.children.length; p++) {
      const f = hub.failed[p];
      if (f !== null) removeDevice(f);
      hub.failed[p] = null;
      const d = hub.children[p];
      if (d === null) continue;
      hub.children[p] = null;
      if (d.downstream !== null) drop(d.downstream);
      d.gone = true;
      if (d.node !== null) removeDevice(d.node);
    }
  };
  drop(host.root);
  hosts.splice(hosts.indexOf(host), 1);
}

/** What a hub driver holds: how to say a port changed, when the first scan is done, how to let go. */
export type HubHandle = {
  /** Port `port` changed (its change bits are the driver's to clear). */
  changed(port: number): void;
  /** Settles when what was on its ports at the start is enumerated. */
  scanned: Promise<void>;
  /** Every port looked at again: settles when they all are. */
  rescan(): Promise<void>;
  /** The driver lets go (unbound): what's behind it is removed. */
  remove(): void;
};

/** Hub device `d` (configured, its driver bound) joins the core: its ports are walked like a root hub's. */
export function usbAddHub(d: UsbDevice, ports: HubPorts): HubHandle {
  if (d.node === null) throw new Error(`${d.name} isn't enumerated`);
  const hub = new Hub(d.host, ports, d, d.node);
  d.downstream = hub;
  return {
    changed: (port) => {
      if (port >= 1 && port <= ports.ports) void queuePort(hub, port);
    },
    scanned: scan(hub),
    rescan: () => scan(hub),
    remove: () => {
      hub.gone = true;
      void enqueue(hub.host, () => detachAll(hub)).then(() => {
        if (d.downstream === hub) d.downstream = null;
      });
    },
  };
}

/** Every device on every bus, a hub's devices after it, by port. */
export function usbDevices(): UsbDevice[] {
  const out: UsbDevice[] = [];
  const walk = (h: Hub): void => {
    for (const d of h.children) {
      if (d === null) continue;
      out.push(d);
      if (d.downstream !== null) walk(d.downstream);
    }
  };
  for (const h of hosts) walk(h.root);
  return out;
}

// ---------------------------------------------------------------- lsusb

const pad3 = (n: number): string => String(n).padStart(3, "0");

/** How long lsusb waits for each driver's agent. */
const LSUSB_MS = 500;

/** lsusb's lines: one a device, or (verbose) its descriptors too; agent 0 asks the agents controllers' drivers run in. */
export function lsusb(verbose: boolean): string[] {
  if (!isDriverAgent())
    return (
      askDriverAgents("usb.lsusb", [verbose], LSUSB_MS) as string[][]
    ).flat();
  return localLsusb(verbose);
}

handle("usb.lsusb", (_from, verbose: boolean) => localLsusb(verbose));

function localLsusb(verbose: boolean): string[] {
  const out: string[] = [];
  for (const h of hosts) {
    out.push(`Bus ${pad3(h.number)}: ${h.hc.name}, ${h.hc.ports} ports`);
    for (const d of usbDevices()) {
      if (d.host !== h) continue;
      out.push(
        `Bus ${pad3(h.number)} Device ${pad3(d.address)}: ID ${d.ids} ${d.manufacturer} ${d.title}${d.suspended ? " (suspended)" : ""}`.replace(
          /  +/g,
          " ",
        ),
      );
      const dd = d.descriptor;
      if (!verbose || dd === null) continue;
      const where =
        d.hub.device === null
          ? `root port ${d.port}`
          : `port ${d.port} of hub ${d.hub.device.name}`;
      out.push(
        `  ${where} (${d.hub.ports.portProtocol(d.port)}), ${SPEED_NAMES[d.speed]}`,
      );
      if (d.downstream !== null)
        out.push(
          `  hub: ${d.downstream.ports.ports} ports${d.multiTT ? ", a transaction translator each" : ""}`,
        );
      out.push(
        `  USB ${bcd(dd.usb)}, device ${bcd(dd.release)}, ${dd.class === 0 ? "classes per interface" : `class ${className(dd.class, dd.subclass, dd.protocol)}`}`,
      );
      if (d.serial) out.push(`  serial ${d.serial}`);
      if (d.unconfigured) out.push(`  not configured: ${d.unconfigured}`);
      for (const c of d.configurations) {
        const self =
          (c.attributes & 0x40) !== 0 ? "self-powered" : `${c.maxPowerMa} mA`;
        out.push(
          `  configuration ${c.value}${c === d.configuration ? " (current)" : ""}: ${self}${(c.attributes & 0x20) !== 0 ? ", remote wakeup" : ""}`,
        );
        for (const i of c.interfaces) {
          const current =
            c === d.configuration &&
            i.alternate !== 0 &&
            d.alternates.get(i.number) === i.alternate
              ? " (current)"
              : "";
          out.push(
            `    interface ${i.number}${i.alternate ? ` alt ${i.alternate}${current}` : ""}: ${className(i.class, i.subclass, i.protocol)}${i.extra.length ? `, ${i.extra.length} class descriptor${i.extra.length === 1 ? "" : "s"}` : ""}`,
          );
          for (const e of i.endpoints) out.push(`      ${describeEndpoint(e)}`);
        }
      }
    }
  }
  return out;
}
