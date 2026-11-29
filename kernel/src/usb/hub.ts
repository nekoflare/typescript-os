// USB hubs (USB 2.0 chapter 11, USB 3.2 chapter 10), as a class driver
// on the core like any other: it talks to the hub with control requests
// and its status change endpoint, and gives the core the hub's ports
// (HubPorts) to walk, as a controller gives its root hub's. Whatever is
// under the hub is the core's (core.ts usbAddHub): enumerated through the
// same code, named down the ports ("1-6.1"), removed with the hub.
//
// Starting: the hub descriptor (ports, characteristics, how long power
// takes), SET_HUB_DEPTH on a SuperSpeed hub (its place in the route
// string), the controller told it's a hub (HcDevice.setHub), every port
// powered, then the core scans the ports. From then on the status change
// endpoint says which ports changed (a bitmap, bit 0 the hub itself): the
// driver reads their status, clears the change bits, and tells the core.
//
// A SuperSpeed hub comes as two: a USB 2 hub on a USB 2 port and a USB 3
// one on the USB 3 port, each with its own ports. QEMU has only a full
// speed hub (usb-hub): high speed hubs' transaction translators and
// SuperSpeed hubs are written to the specification, untried.
import { print } from "jsos:intrinsics";
import { registerDriver } from "../hw/device";
import type { Driver, DriverInstance } from "../hw/device";
import { sleep } from "../hw/wait";
import { RECIPIENT_DEVICE, REQ_CLEAR_FEATURE, REQ_GET_DESCRIPTOR, REQ_GET_STATUS, REQ_SET_FEATURE, TYPE_CLASS, usbAddHub } from "./core";
import type { HubHandle, HubPorts, UsbDevice } from "./core";
import type { Interface } from "./descriptors";
import { XFER_INTERRUPT } from "./hcd";
import type { PortState, UsbSpeed } from "./hcd";

const RECIPIENT_OTHER = 3; // a hub's port
const DESC_HUB = 0x29;
const DESC_SS_HUB = 0x2a;
const REQ_SET_HUB_DEPTH = 12;

// wPortStatus.
const PORT_CONNECTION = 1 << 0;
const PORT_ENABLE = 1 << 1;
const PORT_OVER_CURRENT = 1 << 3;
const PORT_RESET = 1 << 4;
const PORT_LOW_SPEED = 1 << 9; // USB 2 hubs
const PORT_HIGH_SPEED = 1 << 10;
// wPortChange bit n is cleared with feature CHANGE_FEATURES[n]: C_PORT_CONNECTION,
// C_PORT_ENABLE, C_PORT_SUSPEND, C_PORT_OVER_CURRENT, C_PORT_RESET, then
// SuperSpeed's C_BH_PORT_RESET, C_PORT_LINK_STATE, C_PORT_CONFIG_ERROR.
const CHANGE_FEATURES = [16, 17, 18, 19, 20, 29, 25, 26];
const C_PORT_OVER_CURRENT = 1 << 3;
// Features.
const FEATURE_PORT_RESET = 4;
const FEATURE_PORT_POWER = 8;
const FEATURE_C_HUB_LOCAL_POWER = 0;
const FEATURE_C_HUB_OVER_CURRENT = 1;

/** How long a port reset may take before it's given up on (ms). */
const RESET_TIMEOUT = 500;

class UsbHub implements HubPorts {
  ports = 0;
  private handle: HubHandle | null = null;
  private stopped = false;
  readonly superSpeed: boolean;

  constructor(
    readonly usb: UsbDevice,
    readonly iface: Interface,
  ) {
    this.superSpeed = usb.speed === "super" || usb.speed === "super+";
  }

  /** "8 ports, USB 1.1". */
  describe(): string {
    return `${this.ports} port${this.ports === 1 ? "" : "s"}, ${this.portProtocol()}`;
  }

  portProtocol(): string {
    return this.superSpeed ? "USB 3.0" : this.usb.speed === "high" ? "USB 2.0" : "USB 1.1";
  }

  /** Reads the hub descriptor, powers the ports and hands them to the core; settles when they're scanned. */
  async start(): Promise<void> {
    const usb = this.usb;
    const d = await usb.controlIn(TYPE_CLASS | RECIPIENT_DEVICE, REQ_GET_DESCRIPTOR, (this.superSpeed ? DESC_SS_HUB : DESC_HUB) << 8, 0, this.superSpeed ? 12 : 71);
    if (d.length < 7) throw new Error(`its hub descriptor is ${d.length} bytes`);
    this.ports = d[2];
    const characteristics = d[3] | (d[4] << 8);
    const powerGood = d[5] * 2; // ms
    // A SuperSpeed hub learns its depth (tier - 1): which nibble of the route string is its.
    if (this.superSpeed) await usb.controlOut(TYPE_CLASS | RECIPIENT_DEVICE, REQ_SET_HUB_DEPTH, usb.route.hubPorts.length, 0);
    await usb.setHub({ ports: this.ports, multiTT: false, thinkTime: (characteristics >> 5) & 3 });
    for (let p = 1; p <= this.ports; p++) await this.portFeature(REQ_SET_FEATURE, FEATURE_PORT_POWER, p);
    await sleep(Math.max(powerGood, 100));
    print(`hub ${usb.name}: ${this.describe()}`);
    const handle = usbAddHub(usb, this);
    this.handle = handle;
    void this.watch().catch((e: unknown) => {
      if (!this.stopped) print(`hub ${usb.name}: its status change endpoint stopped: ${e instanceof Error ? e.message : String(e)}`);
    });
    await handle.scanned;
  }

  private portFeature(request: number, feature: number, port: number): Promise<void> {
    return this.usb.controlOut(TYPE_CLASS | RECIPIENT_OTHER, request, feature, port);
  }

  /** GET_STATUS of port `port`: [wPortStatus, wPortChange]. */
  private async status(port: number): Promise<[number, number]> {
    const b = await this.usb.controlIn(TYPE_CLASS | RECIPIENT_OTHER, REQ_GET_STATUS, 0, port, 4);
    if (b.length < 4) throw new Error(`port ${port}'s status came as ${b.length} bytes`);
    return [b[0] | (b[1] << 8), b[2] | (b[3] << 8)];
  }

  /** Clears the change bits in `change`. */
  private async acknowledge(port: number, change: number): Promise<void> {
    if (change & C_PORT_OVER_CURRENT) print(`hub ${this.usb.name}: port ${port}: over-current`);
    for (let bit = 0; bit < CHANGE_FEATURES.length; bit++) {
      if (change & (1 << bit)) await this.portFeature(REQ_CLEAR_FEATURE, CHANGE_FEATURES[bit], port);
    }
  }

  private speed(status: number): UsbSpeed {
    if (this.superSpeed) return "super";
    return status & PORT_LOW_SPEED ? "low" : status & PORT_HIGH_SPEED ? "high" : "full";
  }

  async portState(port: number): Promise<PortState> {
    const [st, change] = await this.status(port);
    await this.acknowledge(port, change);
    const connected = (st & PORT_CONNECTION) !== 0;
    return { connected, enabled: (st & PORT_ENABLE) !== 0, speed: connected ? this.speed(st) : null };
  }

  async resetPort(port: number): Promise<UsbSpeed | null> {
    await this.portFeature(REQ_SET_FEATURE, FEATURE_PORT_RESET, port);
    for (let waited = 0; waited < RESET_TIMEOUT; waited += 10) {
      await sleep(10);
      const [st, change] = await this.status(port);
      if ((st & PORT_CONNECTION) === 0) return null;
      if ((st & PORT_RESET) === 0 && (st & PORT_ENABLE) !== 0) {
        await this.acknowledge(port, change);
        return this.speed(st);
      }
    }
    return null;
  }

  /** The status change endpoint: which ports changed, as they do. */
  private async watch(): Promise<void> {
    const ep = this.iface.endpoints.find((e) => e.type === XFER_INTERRUPT && (e.address & 0x80) !== 0);
    if (ep === undefined) throw new Error("no status change endpoint");
    const length = Math.max(1, Math.ceil((this.ports + 1) / 8));
    for await (const bitmap of this.usb.interruptIn(ep.address, length)) {
      if (this.stopped) break;
      if (bitmap[0] & 1) await this.hubChange();
      for (let p = 1; p <= this.ports; p++) {
        if (((bitmap[p >> 3] ?? 0) & (1 << (p & 7))) === 0) continue;
        const [, change] = await this.status(p);
        await this.acknowledge(p, change);
        if (this.handle !== null) this.handle.changed(p);
      }
    }
  }

  /** The hub's own status changed: local power or over-current. */
  private async hubChange(): Promise<void> {
    const b = await this.usb.controlIn(TYPE_CLASS | RECIPIENT_DEVICE, REQ_GET_STATUS, 0, 0, 4);
    const change = (b[2] ?? 0) | ((b[3] ?? 0) << 8);
    if (change & 1) await this.usb.controlOut(TYPE_CLASS | RECIPIENT_DEVICE, REQ_CLEAR_FEATURE, FEATURE_C_HUB_LOCAL_POWER, 0);
    if (change & 2) {
      print(`hub ${this.usb.name}: over-current`);
      await this.usb.controlOut(TYPE_CLASS | RECIPIENT_DEVICE, REQ_CLEAR_FEATURE, FEATURE_C_HUB_OVER_CURRENT, 0);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.handle !== null) this.handle.remove();
  }
}

const hubDriver: Driver = {
  name: "hub",
  matches: [{ usb: { class: 9 } }],
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const hub = new UsbHub(link.device, link.interface);
    let state = "starting";
    const ready = hub.start().then(
      () => {
        state = hub.describe();
      },
      (e: unknown) => {
        dev.problem = `hub: ${e instanceof Error ? e.message : String(e)}`;
        state = "failed";
        print(`hub ${link.device.name}: ${dev.problem}`);
      },
    );
    return { status: () => state, remove: () => hub.stop(), ready };
  },
};

export function registerHub(): void {
  registerDriver(hubDriver);
}
