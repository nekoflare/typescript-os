// The USB core: what's plugged in, whatever the host controller. Host
// controller drivers (xhci.ts) register through usbAddHost with the
// HostController interface (hcd.ts); the core watches their root ports
// and enumerates what appears, one device at a time per controller:
//
//   reset the port (the controller says the speed) -> a device at the
//   default address -> SET_ADDRESS (the controller's way) -> the first 8
//   bytes of the device descriptor, for the default pipe's packet size ->
//   the whole device descriptor, the strings, the configurations ->
//   the first configuration's endpoints set up, SET_CONFIGURATION.
//
// Each device becomes a node in device.ts's tree under its controller
// ("1-5": bus 1, root port 5), with a node per interface under it
// ("1-5:1.0": configuration 1, interface 0). Drivers match interfaces
// ({ usb: { class: 3 } }) and talk to the device through `dev.usb.device`.
// A disconnect unbinds and removes them.
//
// Hubs are walked the same way whatever they are: a Hub is a set of ports
// (HubPorts) and what's on them. A controller's root hub gets its ports
// from the HostController; a hub device's come from the hub class driver
// (hub.ts), which calls usbAddHub. Devices behind a hub are named down
// the ports ("1-6.1"), sit under the hub's node, and go when it goes. One
// device is enumerated at a time per bus, whichever hub it's on: until
// SET_ADDRESS it answers at address 0, which is the bus's to share.
import { print } from "jsos:intrinsics";
import { Device, addDevice, removeDevice } from "../hw/device";
import { hex } from "../hw/io";
import { askDriverAgents, handle, isDriverAgent } from "../hw/link";
import { sleep } from "../hw/wait";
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
import type { HcDevice, HostController, HubInfo, PortState, UsbRoute, UsbSpeed } from "./hcd";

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

const LANG_EN_US = 0x0409;

/** How a USB node in the device tree links to the core: the device, and for an interface's node, the interface. */
export type UsbLink = { device: UsbDevice; interface: Interface | null };

/** A hub's ports, as the core walks them: a controller's root hub, or a hub device's (hub.ts). */
export interface HubPorts {
  readonly ports: number;
  portState(port: number): Promise<PortState>;
  /** Resets the port and enables it: the speed of what's there, or null. */
  resetPort(port: number): Promise<UsbSpeed | null>;
  /** "USB 3.0", for lsusb. */
  portProtocol(port: number): string;
}

/** USB 2.0 11.1: the 5 tiers of hubs a route string has room for. */
const MAX_HUB_DEPTH = 5;

/** A hub as the core sees it: its ports and what's on them. */
export class Hub {
  /** Port -> what's on it (index 0 unused). */
  readonly children: (UsbDevice | null)[] = [];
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
    for (let p = 0; p <= ports.ports; p++) this.children.push(null);
  }

  /** "1-5" for root port 5, "1-5.2" for port 2 of the hub on 1-5. */
  portName(port: number): string {
    return this.device === null ? `${this.host.number}-${port}` : `${this.device.name}.${port}`;
  }

  /** How a device of `speed` on `port` is reached. */
  route(port: number, speed: UsbSpeed): UsbRoute {
    const d = this.device;
    if (d === null) return { rootPort: port, hubPorts: [], tt: null };
    if (d.route.hubPorts.length >= MAX_HUB_DEPTH) throw new Error(`hubs nest at most ${MAX_HUB_DEPTH} deep`);
    // Low and full speed devices below a high speed hub go through its transaction translator.
    let tt: UsbRoute["tt"] = null;
    if (speed === "low" || speed === "full") {
      let h: Hub = this;
      let p = port;
      while (h.device !== null) {
        if (h.device.speed === "high") {
          tt = { hub: h.device.hc, port: p, multi: false };
          break;
        }
        p = h.device.port;
        h = h.device.hub;
      }
    }
    return { rootPort: d.route.rootPort, hubPorts: [...d.route.hubPorts, port], tt };
  }
}

export class UsbHost {
  /** The controller's root hub. */
  readonly root: Hub;
  /** Enumeration and removal, one at a time on the whole bus. */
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

export class UsbDevice {
  address = 0;
  descriptor: DeviceDescriptor | null = null;
  configurations: Configuration[] = [];
  /** The configuration it's in (null: unconfigured). */
  configuration: Configuration | null = null;
  manufacturer = "";
  product = "";
  serial = "";
  /** Its node in the device tree, once enumerated. */
  node: Device | null = null;
  /** Unplugged: its transfers fail. */
  gone = false;
  private language = 0;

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
    return d === null ? "????:????" : `${hex(d.vendor, 4).slice(2)}:${hex(d.product, 4).slice(2)}`;
  }

  /** What to call it: its product string, else its IDs. */
  get title(): string {
    return this.product || `USB device ${this.ids}`;
  }

  private check(): void {
    if (this.gone) throw new UsbError("gone", `${this.name} is unplugged`);
  }

  /** A control transfer from the device: what came back (up to `length` bytes). */
  async controlIn(requestType: number, request: number, value: number, index: number, length: number): Promise<Uint8Array> {
    this.check();
    return this.hc.control({ requestType: requestType | DIR_IN, request, value, index, length });
  }

  /** A control transfer to the device, with `data` if there's any. */
  async controlOut(requestType: number, request: number, value: number, index: number, data?: Uint8Array): Promise<void> {
    this.check();
    await this.hc.control({ requestType: requestType & ~DIR_IN, request, value, index, length: data === undefined ? 0 : data.length }, data);
  }

  /** GET_DESCRIPTOR: descriptor `type` number `index`, up to `length` bytes; wIndex is a string's language, or an interface for class descriptors. */
  getDescriptor(type: number, index: number, length: number, wIndex = 0, recipient = RECIPIENT_DEVICE): Promise<Uint8Array> {
    return this.controlIn(TYPE_STANDARD | recipient, REQ_GET_DESCRIPTOR, (type << 8) | index, wIndex, length);
  }

  /** String descriptor `index` in its language ("" for 0, or if it fails: strings are optional). */
  async string(index: number): Promise<string> {
    if (index === 0 || this.language === 0) return "";
    try {
      return parseString(await this.getDescriptor(DESC_STRING, index, 255, this.language)).trim();
    } catch (e) {
      if (e instanceof UsbError && e.status === "stall") return "";
      throw e;
    }
  }

  /** Sets up the configuration's endpoints (alternate settings 0) with the controller, then SET_CONFIGURATION. */
  async setConfiguration(config: Configuration): Promise<void> {
    this.check();
    await this.hc.configure(config.interfaces.filter((i) => i.alternate === 0).flatMap((i) => i.endpoints));
    await this.controlOut(TYPE_STANDARD | RECIPIENT_DEVICE, REQ_SET_CONFIGURATION, config.value, 0);
    this.configuration = config;
  }

  /** A bulk or interrupt transfer: IN reads up to `data` bytes, OUT writes `data`; called off after `ms` milliseconds, if that's given. */
  async transfer(endpoint: number, data: number | Uint8Array, ms?: number): Promise<Uint8Array> {
    this.check();
    return this.hc.transfer(endpoint, data, ms);
  }

  /**
   * An interrupt (or bulk) IN endpoint as an async iterator: each transfer
   * of up to `length` bytes, one after another while it's iterated. A stall
   * is cleared and the endpoint read again; transaction errors (a flaky
   * cable) are retried after a pause, up to 10 in a row. It ends when the
   * device goes, or when the loop does (break: return()).
   *
   *   for await (const report of usb.interruptIn(0x81, 8)) handle(report);
   */
  async *interruptIn(endpoint: number, length: number): AsyncGenerator<Uint8Array, void, undefined> {
    let errors = 0;
    for (;;) {
      let data: Uint8Array;
      try {
        data = await this.transfer(endpoint, length);
      } catch (e) {
        if (!(e instanceof UsbError) || e.status === "gone" || this.gone) return;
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
    this.check();
    await this.hc.setHub(info);
  }

  /** Clears an endpoint (a stall halts it), at the controller and the device. */
  async clearHalt(endpoint: number): Promise<void> {
    this.check();
    await this.hc.resetEndpoint(endpoint);
    await this.controlOut(TYPE_STANDARD | RECIPIENT_ENDPOINT, REQ_CLEAR_FEATURE, FEATURE_ENDPOINT_HALT, endpoint);
  }

  /** Reads its descriptors and strings, and puts it in its first configuration. */
  async enumerate(maxPacket0: number): Promise<void> {
    this.address = await this.hc.setAddress();
    await sleep(2); // SET_ADDRESS recovery
    // Eight bytes are always safe whatever the packet size: they say it.
    const head = await this.getDescriptor(DESC_DEVICE, 0, 8);
    if (head.length < 8) throw new Error(`the device descriptor's first 8 bytes came as ${head.length}`);
    const superSpeed = this.speed === "super" || this.speed === "super+";
    const mps = superSpeed ? 1 << head[7] : head[7];
    if (mps !== maxPacket0) await this.hc.setMaxPacket0(mps);
    const d = parseDevice(await this.getDescriptor(DESC_DEVICE, 0, 18));
    this.descriptor = d;
    // Language IDs, then the strings in US English or the first language there is.
    try {
      const langs = parseLanguages(await this.getDescriptor(DESC_STRING, 0, 255));
      this.language = langs.indexOf(LANG_EN_US) >= 0 ? LANG_EN_US : (langs[0] ?? 0);
    } catch (e) {
      if (!(e instanceof UsbError && e.status === "stall")) throw e;
    }
    this.manufacturer = await this.string(d.manufacturerIndex);
    this.product = await this.string(d.productIndex);
    this.serial = await this.string(d.serialIndex);
    for (let i = 0; i < d.configurations; i++) {
      const first = await this.getDescriptor(DESC_CONFIGURATION, i, 9);
      const total = first[2] | (first[3] << 8);
      this.configurations.push(parseConfiguration(await this.getDescriptor(DESC_CONFIGURATION, i, total), superSpeed));
    }
    if (this.configurations.length > 0) await this.setConfiguration(this.configurations[0]);
  }

  /** "QEMU USB Keyboard (QEMU, 0627:0001), high speed, address 1". */
  describe(): string {
    const by = this.manufacturer ? `${this.manufacturer}, ` : "";
    return `${this.title} (${by}${this.ids}), ${this.speed} speed, address ${this.address}`;
  }

  /** The interfaces of the configuration it's in, alternate settings 0. */
  interfaces(): Interface[] {
    return this.configuration === null ? [] : this.configuration.interfaces.filter((i) => i.alternate === 0);
  }
}

// ---------------------------------------------------------------- hosts and ports

const hosts: UsbHost[] = [];

/** How long a connection must last before it's enumerated (USB 2.0 7.1.7.3: 100 ms). */
const DEBOUNCE = 100;
/** After a port reset, before talking to the device (TRSTRCY: 10 ms). */
const RESET_RECOVERY = 10;

function packet0(speed: UsbSpeed): number {
  return speed === "super" || speed === "super+" ? 512 : speed === "high" ? 64 : 8;
}

/** Puts a device's nodes (it, then an interface each) in the device tree, where drivers find them. */
function attach(d: UsbDevice): void {
  const node = new Device("usb", d.name, d.title);
  node.usb = { device: d, interface: null };
  const cfg = d.configuration;
  for (const i of d.interfaces()) {
    const child = new Device("usb", `${d.name}:${cfg === null ? 0 : cfg.value}.${i.number}`, className(i.class, i.subclass, i.protocol));
    child.usb = { device: d, interface: i };
    node.add(child);
  }
  d.node = node;
  addDevice(d.hub.node, node);
}

/** What's on `port` is gone: what's behind it if it's a hub first, then it. */
async function detach(hub: Hub, port: number): Promise<void> {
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

async function connect(hub: Hub, port: number): Promise<void> {
  const name = hub.portName(port);
  await sleep(DEBOUNCE);
  if (hub.gone || !(await hub.ports.portState(port)).connected) return;
  const speed = await hub.ports.resetPort(port);
  if (speed === null) {
    print(`usb ${name}: the port didn't come up after its reset`);
    return;
  }
  await sleep(RESET_RECOVERY);
  const mps0 = packet0(speed);
  const route = hub.route(port, speed);
  const d = new UsbDevice(hub, port, route, speed, await hub.host.hc.newDevice(route, speed, mps0));
  try {
    await d.enumerate(mps0);
  } catch (e) {
    d.gone = true;
    await d.hc.release();
    throw e;
  }
  hub.children[port] = d;
  const n = d.interfaces().length;
  print(`usb ${d.name}: ${d.describe()}, ${n} interface${n === 1 ? "" : "s"}`);
  attach(d);
}

/** Brings what the core knows of a hub's port in line with what's there. */
async function checkPort(hub: Hub, port: number): Promise<void> {
  if (hub.gone) return;
  const st = await hub.ports.portState(port);
  // A disconnect disables the port: a device whose port isn't enabled is gone (or was replaced).
  if (hub.children[port] !== null && !(st.connected && st.enabled)) await detach(hub, port);
  if (st.connected && hub.children[port] === null) {
    try {
      await connect(hub, port);
    } catch (e) {
      print(`usb ${hub.portName(port)}: enumeration failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** Runs `task` after everything queued on the bus. */
function enqueue(host: UsbHost, task: () => Promise<void>): Promise<void> {
  const run = (): Promise<void> =>
    task().catch((e: unknown) => {
      print(`usb: ${e instanceof Error ? e.message : String(e)}`);
    });
  host.queue = host.queue.then(run, run);
  return host.queue;
}

const queuePort = (hub: Hub, port: number): Promise<void> => enqueue(hub.host, () => checkPort(hub, port));

/** Every port of `hub` checked, in order: settles when they all are. */
function scan(hub: Hub): Promise<void> {
  let last: Promise<void> = Promise.resolve();
  for (let p = 1; p <= hub.ports.ports; p++) last = queuePort(hub, p);
  return last;
}

/**
 * A host controller, running, joins the core (as bus 1, 2, ...): its root
 * ports are enumerated, and watched from then on. Settles when what was
 * plugged in at the start is enumerated (a driver's `ready` waits for it).
 */
export function usbAddHost(hc: HostController, node: Device): Promise<void> {
  const host = new UsbHost(hosts.length + 1, hc, node);
  hosts.push(host);
  hc.onPortChange = (port) => void queuePort(host.root, port);
  return scan(host.root);
}

/** A controller going away: its devices are removed. */
export async function usbRemoveHost(hc: HostController): Promise<void> {
  const host = hosts.find((h) => h.hc === hc);
  if (host === undefined) return;
  hc.onPortChange = null;
  await enqueue(host, () => detachAll(host.root));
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
    remove: () => void enqueue(hub.host, () => detachAll(hub)),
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
  if (!isDriverAgent()) return (askDriverAgents("usb.lsusb", [verbose], LSUSB_MS) as string[][]).flat();
  return localLsusb(verbose);
}

handle("usb.lsusb", (_from, verbose: boolean) => localLsusb(verbose));

function localLsusb(verbose: boolean): string[] {
  const out: string[] = [];
  for (const h of hosts) {
    out.push(`Bus ${pad3(h.number)}: ${h.hc.name}, ${h.hc.ports} ports`);
    for (const d of usbDevices()) {
      if (d.host !== h) continue;
      out.push(`Bus ${pad3(h.number)} Device ${pad3(d.address)}: ID ${d.ids} ${d.manufacturer} ${d.title}`.replace(/  +/g, " "));
      const dd = d.descriptor;
      if (!verbose || dd === null) continue;
      const where = d.hub.device === null ? `root port ${d.port}` : `port ${d.port} of hub ${d.hub.device.name}`;
      out.push(`  ${where} (${d.hub.ports.portProtocol(d.port)}), ${SPEED_NAMES[d.speed]}`);
      if (d.downstream !== null) out.push(`  hub: ${d.downstream.ports.ports} ports`);
      out.push(`  USB ${bcd(dd.usb)}, device ${bcd(dd.release)}, ${dd.class === 0 ? "classes per interface" : `class ${className(dd.class, dd.subclass, dd.protocol)}`}`);
      if (d.serial) out.push(`  serial ${d.serial}`);
      for (const c of d.configurations) {
        const self = (c.attributes & 0x40) !== 0 ? "self-powered" : `${c.maxPowerMa} mA`;
        out.push(`  configuration ${c.value}${c === d.configuration ? " (current)" : ""}: ${self}${(c.attributes & 0x20) !== 0 ? ", remote wakeup" : ""}`);
        for (const i of c.interfaces) {
          out.push(`    interface ${i.number}${i.alternate ? ` alt ${i.alternate}` : ""}: ${className(i.class, i.subclass, i.protocol)}${i.extra.length ? `, ${i.extra.length} class descriptor${i.extra.length === 1 ? "" : "s"}` : ""}`);
          for (const e of i.endpoints) out.push(`      ${describeEndpoint(e)}`);
        }
      }
    }
  }
  return out;
}
