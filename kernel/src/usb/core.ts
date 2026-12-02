// The USB core: what's plugged in, whatever the host controller. Host
// controller drivers (xhci.ts) register through usbAddHost with the
// HostController interface (hcd.ts); the core watches their root ports
// and enumerates what appears, one device at a time per controller:
//
//   a connection that stays for 100 ms (debounce) -> reset the port (the
//   controller says the speed) -> a device at the default address ->
//   SET_ADDRESS (the controller's way) -> the first 8 bytes of the device
//   descriptor, for the default pipe's packet size -> the whole device
//   descriptor, the strings, the configurations -> a configuration the
//   port has power for chosen, its endpoints set up, SET_CONFIGURATION.
//
// What fails is tried twice more, from the port's reset; then the port is
// disabled and the device left as an unknown one, with its problem, until
// it's unplugged. Each device becomes a node in device.ts's tree under its
// controller ("1-5": bus 1, root port 5), with a node per interface under
// it ("1-5:1.0": configuration 1, interface 0). Drivers match interfaces
// ({ usb: { class: 3 } }) and talk to the device through `dev.usb.device`:
// control requests, transfers (one at a time per endpoint, which can be
// called off), alternate settings (setInterface), a reset that keeps its
// configuration (reset). A disconnect unbinds and removes them.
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
// in U3), and woken up when something talks to it, or when it wakes itself.
import { print, timeNow } from "jsos:intrinsics";
import { Device, addDevice, removeDevice } from "@/hw/device";
import { hex } from "@/hw/io";
import { askDriverAgents, handle, isDriverAgent } from "@/hw/link";
import { sleep } from "@/hw/wait";
import {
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
import { UsbError } from "./hcd";
import type {
  EndpointInfo,
  HcDevice,
  HostController,
  HubInfo,
  PortState,
  TransferOptions,
  UsbRoute,
  UsbSpeed,
} from "./hcd";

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
const FEATURE_ENDPOINT_HALT = 0;
const FEATURE_DEVICE_REMOTE_WAKEUP = 1;

const LANG_EN_US = 0x0409;

/** How a USB node in the device tree links to the core: the device, and for an interface's node, the interface (its alternate setting now). */
export type UsbLink = { device: UsbDevice; interface: Interface | null };

/** A hub's ports, as the core walks them: a controller's root hub, or a hub device's (hub.ts). */
export interface HubPorts {
  readonly ports: number;
  portState(port: number): Promise<PortState>;
  /** Resets the port and enables it: the speed of what's there, or null. */
  resetPort(port: number): Promise<UsbSpeed | null>;
  /** Disables it: what's on it is left alone until it's plugged in again. */
  disablePort(port: number): Promise<void>;
  suspendPort(port: number): Promise<void>;
  resumePort(port: number): Promise<void>;
  /** The current a device on it may draw (mA). */
  portPower(port: number): number;
  /** "USB 3.0", for lsusb. */
  portProtocol(port: number): string;
  /** Its light, where it has one: amber for a device that failed, or as the hub sees fit. */
  indicate?(port: number, how: "error" | "auto"): Promise<void>;
}

/** USB 2.0 11.1: the 5 tiers of hubs a route string has room for. */
const MAX_HUB_DEPTH = 5;

/** A hub as the core sees it: its ports and what's on them. */
export class Hub {
  /** Port -> what's on it (index 0 unused). */
  readonly children: (UsbDevice | null)[] = [];
  /** Port -> the node of a device whose enumeration failed. */
  readonly failed: (Device | null)[] = [];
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
    }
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
};

/** How long a device nobody uses stays awake (ms). */
const IDLE_MS = 2000;

export class UsbDevice {
  address = 0;
  descriptor: DeviceDescriptor | null = null;
  configurations: Configuration[] = [];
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
  /** Suspending and resuming, one after the other. */
  private power: Promise<void> = Promise.resolve();
  /** When it was last talked to (timeNow ms), for suspending what's idle. */
  private lastUse = 0;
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
  ) {}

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
    return this.speed === "super" || this.speed === "super+";
  }

  /** It's there (else a "gone" UsbError), and awake. */
  private async ready(): Promise<void> {
    if (this.gone) throw new UsbError("gone", `${this.name} is unplugged`);
    this.lastUse = timeNow();
    if (this.suspended) await this.resume();
  }

  /** A control transfer from the device: what came back (up to `length` bytes). */
  async controlIn(
    requestType: number,
    request: number,
    value: number,
    index: number,
    length: number,
    ms?: number,
  ): Promise<Uint8Array> {
    await this.ready();
    return this.hc.control(
      { requestType: requestType | DIR_IN, request, value, index, length },
      undefined,
      ms,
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
    await this.ready();
    await this.hc.control(
      {
        requestType: requestType & ~DIR_IN,
        request,
        value,
        index,
        length: data === undefined ? 0 : data.length,
      },
      data,
      ms,
    );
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

  /** String descriptor `index` in its language ("" for 0, or if it fails: strings are optional). */
  async string(index: number): Promise<string> {
    if (index === 0 || this.language === 0) return "";
    try {
      return parseString(
        await this.getDescriptor(DESC_STRING, index, 255, this.language),
      ).trim();
    } catch (e) {
      if (
        e instanceof UsbError &&
        (e.status === "stall" || e.status === "timeout")
      )
        return "";
      throw e;
    }
  }

  /** The endpoints of the interfaces' current alternate settings. */
  private endpoints(): EndpointInfo[] {
    return this.interfaces().flatMap((i) => i.endpoints);
  }

  /** Sets up the configuration's endpoints (alternate settings 0) with the controller, then SET_CONFIGURATION (null: unconfigured, value 0). */
  async setConfiguration(config: Configuration | null): Promise<void> {
    await this.ready();
    this.alternates.clear();
    this.configuration = null;
    if (config !== null)
      for (const i of config.interfaces)
        if (!this.alternates.has(i.number)) this.alternates.set(i.number, 0);
    await this.hc.configure(
      config === null
        ? []
        : config.interfaces
            .filter((i) => i.alternate === 0)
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
   * controller's endpoints first (the interface's old ones dropped, its
   * new ones added), then SET_INTERFACE. Its node's link says the setting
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
      await this.hc.configure(this.endpoints());
      await this.controlOut(
        TYPE_STANDARD | RECIPIENT_INTERFACE,
        REQ_SET_INTERFACE,
        alternate,
        number,
      );
    } catch (e) {
      // (A device with one setting may stall the request for it: that's it in it.)
      if (!(e instanceof UsbError && e.status === "stall" && alternate === 0)) {
        this.alternates.set(number, was);
        await this.hc.configure(this.endpoints()).catch(() => {});
        throw e;
      }
    }
    const node = this.interfaceNode(number);
    if (node !== null && node.usb !== null)
      node.usb = { device: this, interface: iface };
    return iface;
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
    const node = this.node;
    if (node !== null)
      for (const c of [...node.children])
        if (c.usb !== null && c.usb.interface !== null) removeDevice(c);
    await this.setConfiguration(config);
    this.unconfigured = config === null ? "unconfigured" : "";
    if (node !== null) for (const c of interfaceNodes(this)) addDevice(node, c);
  }

  /** A bulk or interrupt transfer: IN reads up to `data` bytes, OUT writes `data`. */
  async transfer(
    endpoint: number,
    data: number | Uint8Array,
    options?: TransferOptions,
  ): Promise<Uint8Array> {
    await this.ready();
    return this.hc.transfer(endpoint, data, options);
  }

  /** Calls off the transfer in flight on an endpoint (a stream of it): it fails with "cancelled". */
  async cancel(endpoint: number, stream?: number): Promise<void> {
    if (this.gone) return;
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
   * cable) are retried after a pause, up to 10 in a row. It ends when the
   * device goes, when the transfer is called off (cancel(), as a driver
   * that lets go does), or when the loop does (break: return()).
   *
   *   for await (const report of usb.interruptIn(0x81, 8)) handle(report);
   */
  async *interruptIn(
    endpoint: number,
    length: number,
  ): AsyncGenerator<Uint8Array, void, undefined> {
    let errors = 0;
    for (;;) {
      let data: Uint8Array;
      try {
        data = await this.transfer(endpoint, length);
      } catch (e) {
        if (
          !(e instanceof UsbError) ||
          e.status === "gone" ||
          e.status === "cancelled" ||
          this.gone
        )
          return;
        if (++errors > 10) throw e;
        if (e.status === "stall") await this.clearHalt(endpoint);
        else {
          await sleep(10 * errors);
          await this.hc.resetEndpoint(endpoint);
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

  /** Clears an endpoint (a stall halts it), at the controller and the device. */
  async clearHalt(endpoint: number): Promise<void> {
    await this.ready();
    await this.hc.resetEndpoint(endpoint);
    await this.controlOut(
      TYPE_STANDARD | RECIPIENT_ENDPOINT,
      REQ_CLEAR_FEATURE,
      FEATURE_ENDPOINT_HALT,
      endpoint,
    );
  }

  /**
   * Its port reset, as the last thing that may make it answer again: it's
   * addressed anew, has to be the same device (its device descriptor and
   * serial), and is put back in its configuration and alternate settings.
   * What was in flight fails. One that can't be is taken away and
   * enumerated anew. Waits for the bus (other enumerations).
   */
  reset(): Promise<void> {
    return exclusive(this.host, async () => {
      if (this.gone) throw new UsbError("gone", `${this.name} is unplugged`);
      print(`usb ${this.name}: resetting it`);
      try {
        const speed = await this.hub.ports.resetPort(this.port);
        if (speed !== this.speed)
          throw new Error(
            speed === null
              ? "the port didn't come up"
              : `it came back at ${speed} speed`,
          );
        await sleep(RESET_RECOVERY);
        this.suspended = false;
        await this.hc.resetDevice();
        this.address = await this.hc.setAddress();
        await sleep(2);
        const d = parseDevice(
          await this.hc.control({
            requestType: DIR_IN,
            request: REQ_GET_DESCRIPTOR,
            value: DESC_DEVICE << 8,
            index: 0,
            length: 18,
          }),
        );
        const was = this.descriptor;
        if (
          was === null ||
          d.vendor !== was.vendor ||
          d.product !== was.product ||
          d.release !== was.release ||
          d.configurations !== was.configurations
        )
          throw new Error("it's another device now");
        if (
          this.serial !== "" &&
          (await this.string(this.descriptor?.serialIndex ?? 0)) !== this.serial
        )
          throw new Error("its serial number changed");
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
            await this.hc.control({
              requestType: RECIPIENT_INTERFACE,
              request: REQ_SET_INTERFACE,
              value: alt,
              index: n,
              length: 0,
            });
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
      }
    });
  }

  /** Its port's link in U3: it draws next to no power until it's resumed. */
  suspend(): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.gone || this.suspended) return;
      // (Woken by what it does itself, if it can: a keyboard's key.)
      const cfg = this.configuration;
      if (cfg !== null && (cfg.attributes & 0x20) !== 0) {
        await this.hc
          .control({
            requestType: 0,
            request: REQ_SET_FEATURE,
            value: FEATURE_DEVICE_REMOTE_WAKEUP,
            index: 0,
            length: 0,
          })
          .catch(() => {});
      }
      await this.hub.ports.suspendPort(this.port);
      this.suspended = true;
    };
    this.power = this.power.then(run, run);
    return this.power;
  }

  /** Out of suspend (it's talked to, or the hub says it woke). */
  resume(): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.gone || !this.suspended) return;
      this.resuming = true;
      try {
        await this.hub.ports.resumePort(this.port);
      } finally {
        this.resuming = false;
      }
      this.suspended = false;
      this.lastUse = timeNow();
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
    watchIdle(this);
  }

  /** Whether it's been left alone for `ms`. */
  idleFor(ms: number): boolean {
    return timeNow() - this.lastUse >= ms;
  }

  /** Reads its descriptors and strings, and chooses a configuration. */
  async enumerate(maxPacket0: number): Promise<void> {
    this.address = await this.hc.setAddress();
    await sleep(2); // SET_ADDRESS recovery
    // Eight bytes are always safe whatever the packet size: they say it.
    const head = await this.getDescriptor(DESC_DEVICE, 0, 8);
    if (head.length < 8)
      throw new Error(
        `the device descriptor's first 8 bytes came as ${head.length}`,
      );
    const mps = this.superSpeed ? 1 << head[7] : head[7];
    if (mps !== maxPacket0) await this.hc.setMaxPacket0(mps);
    const d = parseDevice(await this.getDescriptor(DESC_DEVICE, 0, 18));
    this.descriptor = d;
    // Language IDs, then the strings in US English or the first language there is.
    try {
      const langs = parseLanguages(
        await this.getDescriptor(DESC_STRING, 0, 255),
      );
      this.language =
        langs.indexOf(LANG_EN_US) >= 0 ? LANG_EN_US : (langs[0] ?? 0);
    } catch (e) {
      if (!(
        e instanceof UsbError &&
        (e.status === "stall" || e.status === "timeout")
      ))
        throw e;
    }
    this.manufacturer = await this.string(d.manufacturerIndex);
    this.product = await this.string(d.productIndex);
    this.serial = await this.string(d.serialIndex);
    for (let i = 0; i < d.configurations; i++) {
      const first = await this.getDescriptor(DESC_CONFIGURATION, i, 9);
      const total = first[2] | (first[3] << 8);
      this.configurations.push(
        parseConfiguration(
          await this.getDescriptor(DESC_CONFIGURATION, i, total),
          this.superSpeed,
        ),
      );
    }
    const chosen = chooseConfiguration(this);
    if (typeof chosen === "string") this.unconfigured = chosen;
    else await this.setConfiguration(chosen);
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

/**
 * The configuration to put a device in (USB 2.0 9.4.7, as Linux chooses):
 * of those the port has the power for, the first whose interfaces aren't
 * all vendor-specific if there's one, else the first; or why there's none.
 */
function chooseConfiguration(d: UsbDevice): Configuration | string | null {
  if (d.configurations.length === 0) return null;
  const power = d.hub.ports.portPower(d.port);
  const fits = d.configurations.filter(
    (c) => (c.attributes & 0x40) !== 0 || c.maxPowerMa <= power,
  );
  if (fits.length === 0) {
    const least = Math.min(...d.configurations.map((c) => c.maxPowerMa));
    return `it needs ${least} mA, and its port has ${power} mA`;
  }
  return (
    fits.find((c) => c.interfaces.some((i) => i.class !== 0xff)) ?? fits[0]
  );
}

// ---------------------------------------------------------------- hosts and ports

const hosts: UsbHost[] = [];

/** How long a connection must last before it's enumerated (USB 2.0 7.1.7.3: 100 ms), checked how often, and given up on after. */
const DEBOUNCE_STABLE = 100;
const DEBOUNCE_STEP = 25;
const DEBOUNCE_TIMEOUT = 1500;
/** After a port reset, before talking to the device (TRSTRCY: 10 ms). */
const RESET_RECOVERY = 10;
/** Enumerations a device gets before it's given up on. */
const ATTEMPTS = 3;

function packet0(speed: UsbSpeed): number {
  return speed === "super" || speed === "super+"
    ? 512
    : speed === "high"
      ? 64
      : 8;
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

/** Suspends `d` once it's been idle for IDLE_MS with no driver. */
function watchIdle(d: UsbDevice): void {
  void (async () => {
    await sleep(IDLE_MS);
    while (!d.gone && !d.suspended && !bound(d) && d.downstream === null) {
      if (d.idleFor(IDLE_MS)) {
        await d
          .suspend()
          .catch((e: unknown) =>
            print(
              `usb ${d.name}: suspending it: ${e instanceof Error ? e.message : String(e)}`,
            ),
          );
        return;
      }
      await sleep(IDLE_MS);
    }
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
  await d.hc.release();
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

/** One go at enumerating what's on `port`: the device, or a throw. */
async function enumerateOnce(
  hub: Hub,
  port: number,
): Promise<UsbDevice | null> {
  const speed = await hub.ports.resetPort(port);
  if (speed === null) {
    if (!(await hub.ports.portState(port)).connected) return null;
    throw new Error("the port didn't come up after its reset");
  }
  await sleep(RESET_RECOVERY);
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
    throw e;
  }
  return d;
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
      hub.children[port] = d;
      const n = d.interfaces().length;
      print(
        `usb ${d.name}: ${d.describe()}, ${n} interface${n === 1 ? "" : "s"}${d.unconfigured ? ` (not configured: ${d.unconfigured})` : ""}`,
      );
      attach(d);
      return;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      if (attempt < ATTEMPTS) {
        print(`usb ${name}: enumeration failed (${error}); trying again`);
        await sleep(100 * attempt);
      }
    }
  }
  // Given up on: its port is disabled (and lit amber) until it's unplugged; it shows as an unknown device.
  print(`usb ${name}: enumeration failed: ${error}; port disabled`);
  await hub.ports.disablePort(port).catch(() => {});
  await hub.ports.indicate?.(port, "error").catch(() => {});
  const node = new Device("usb", name, "Unknown USB device");
  node.problem = `its enumeration failed: ${error}`;
  hub.failed[port] = node;
  addDevice(hub.node, node);
}

/** Brings what the core knows of a hub's port in line with what's there. */
async function checkPort(hub: Hub, port: number): Promise<void> {
  if (hub.gone) return;
  const st = await hub.ports.portState(port);
  const d = hub.children[port];
  // A disconnect disables the port: a device whose port isn't enabled is gone (or was replaced).
  if (
    (d !== null && !(st.connected && st.enabled)) ||
    (hub.failed[port] !== null && (!st.connected || st.changed))
  ) {
    await detach(hub, port);
    if (hub.failed[port] === null)
      await hub.ports.indicate?.(port, "auto").catch(() => {});
  }
  if (d !== null && !d.gone && d.suspended && !st.suspended && st.enabled)
    d.woke();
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
