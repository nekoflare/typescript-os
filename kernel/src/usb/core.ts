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
import { print } from "jsos:intrinsics";
import { Device, addDevice, removeDevice } from "../hw/device";
import { hex } from "../hw/io";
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
import type { HcDevice, HostController, UsbRoute, UsbSpeed } from "./hcd";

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

export class UsbHost {
  /** Root port -> what's on it. */
  readonly ports: (UsbDevice | null)[] = [];
  /** Enumeration and removal, one at a time. */
  queue: Promise<void> = Promise.resolve();

  constructor(
    /** Bus number, from 1. */
    readonly number: number,
    readonly hc: HostController,
    /** The controller's node: devices go under it. */
    readonly node: Device,
  ) {
    for (let p = 0; p <= hc.ports; p++) this.ports.push(null);
  }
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

  constructor(
    readonly host: UsbHost,
    readonly route: UsbRoute,
    readonly speed: UsbSpeed,
    /** The controller's handle on it. */
    readonly hc: HcDevice,
  ) {}

  /** "1-5", "1-5.2" (bus, then ports down from the root). */
  get name(): string {
    return `${this.host.number}-${[this.route.rootPort, ...this.route.hubPorts].join(".")}`;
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

  /** A bulk or interrupt transfer: IN reads up to `data` bytes, OUT writes `data`. */
  async transfer(endpoint: number, data: number | Uint8Array): Promise<Uint8Array> {
    this.check();
    return this.hc.transfer(endpoint, data);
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

  /** Clears a halted (stalled) endpoint, at the controller and the device. */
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
  addDevice(d.host.node, node);
}

async function detach(host: UsbHost, port: number): Promise<void> {
  const d = host.ports[port];
  if (d === null) return;
  host.ports[port] = null;
  d.gone = true;
  if (d.node !== null) removeDevice(d.node);
  print(`usb ${d.name}: disconnected`);
  await d.hc.release();
}

async function connect(host: UsbHost, port: number): Promise<void> {
  const name = `${host.number}-${port}`;
  await sleep(DEBOUNCE);
  if (!host.hc.portState(port).connected) return;
  const speed = await host.hc.resetPort(port);
  if (speed === null) {
    print(`usb ${name}: the port didn't come up after its reset`);
    return;
  }
  await sleep(RESET_RECOVERY);
  const mps0 = packet0(speed);
  const route: UsbRoute = { rootPort: port, hubPorts: [] };
  const d = new UsbDevice(host, route, speed, await host.hc.newDevice(route, speed, mps0));
  try {
    await d.enumerate(mps0);
  } catch (e) {
    d.gone = true;
    await d.hc.release();
    throw e;
  }
  host.ports[port] = d;
  const n = d.interfaces().length;
  print(`usb ${d.name}: ${d.describe()}, ${n} interface${n === 1 ? "" : "s"}`);
  attach(d);
}

/** Brings what the core knows of root port `port` in line with what's there. */
async function checkPort(host: UsbHost, port: number): Promise<void> {
  const st = host.hc.portState(port);
  // A disconnect disables the port: a device whose port isn't enabled is gone (or was replaced).
  if (host.ports[port] !== null && !(st.connected && st.enabled)) await detach(host, port);
  if (st.connected && host.ports[port] === null) {
    try {
      await connect(host, port);
    } catch (e) {
      print(`usb ${host.number}-${port}: enumeration failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

function queuePort(host: UsbHost, port: number): Promise<void> {
  host.queue = host.queue.then(
    () => checkPort(host, port),
    () => checkPort(host, port),
  );
  return host.queue;
}

/**
 * A host controller, running, joins the core (as bus 1, 2, ...): its root
 * ports are enumerated, and watched from then on. Settles when what was
 * plugged in at the start is enumerated (a driver's `ready` waits for it).
 */
export function usbAddHost(hc: HostController, node: Device): Promise<void> {
  const host = new UsbHost(hosts.length + 1, hc, node);
  hosts.push(host);
  hc.onPortChange = (port) => void queuePort(host, port);
  let last: Promise<void> = Promise.resolve();
  for (let p = 1; p <= hc.ports; p++) last = queuePort(host, p);
  return last;
}

/** A controller going away: its devices are removed. */
export async function usbRemoveHost(hc: HostController): Promise<void> {
  const host = hosts.find((h) => h.hc === hc);
  if (host === undefined) return;
  hc.onPortChange = null;
  for (let p = 1; p <= hc.ports; p++) await detach(host, p);
  hosts.splice(hosts.indexOf(host), 1);
}

/** Every device on every bus, by bus then port. */
export function usbDevices(): UsbDevice[] {
  const out: UsbDevice[] = [];
  for (const h of hosts) for (const d of h.ports) if (d !== null) out.push(d);
  return out;
}

// ---------------------------------------------------------------- lsusb

const pad3 = (n: number): string => String(n).padStart(3, "0");

/** lsusb's lines: one a device, or (verbose) its descriptors too. */
export function lsusb(verbose: boolean): string[] {
  const out: string[] = [];
  for (const h of hosts) {
    out.push(`Bus ${pad3(h.number)}: ${h.hc.name}, ${h.hc.ports} ports`);
    for (const d of h.ports) {
      if (d === null) continue;
      out.push(`Bus ${pad3(h.number)} Device ${pad3(d.address)}: ID ${d.ids} ${d.manufacturer} ${d.title}`.replace(/  +/g, " "));
      const dd = d.descriptor;
      if (!verbose || dd === null) continue;
      out.push(`  port ${d.route.rootPort} (${h.hc.portProtocol(d.route.rootPort)}), ${SPEED_NAMES[d.speed]}`);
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
