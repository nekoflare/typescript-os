// USB hubs (USB 2.0 chapter 11, USB 3.2 chapter 10), as a class driver
// on the core like any other: it talks to the hub with control requests
// and its status change endpoint, and gives the core the hub's ports
// (HubPorts) to walk, as a controller gives its root hub's. Whatever is
// under the hub is the core's (core.ts usbAddHub): enumerated through the
// same code, named down the ports ("1-6.1"), removed with the hub.
//
// Starting: the hub descriptor (ports, characteristics, how long power
// takes), whether it's self-powered (how much current its ports have),
// SET_HUB_DEPTH on a SuperSpeed hub (its place in the route string), the
// alternate setting with a transaction translator per port on a high speed
// hub that has one, the controller told it's a hub (HcDevice.setHub), every
// port powered, then the core scans the ports. From then on the status
// change endpoint says which ports changed (a bitmap, bit 0 the hub
// itself): the driver reads their status, clears the change bits, and
// tells the core. A port that drew too much current is powered again once
// that's over; one whose device failed is lit amber, where there are lights.
//
// A SuperSpeed hub comes as two: a USB 2 hub on a USB 2 port and a USB 3
// one on the USB 3 port, each with its own ports, whose status is laid out
// differently: a link state instead of suspend, power one bit up, a warm
// reset (BH_PORT_RESET) for a link that's stuck. QEMU has only a full speed
// hub (usb-hub); tests/usbtest.mjs has high speed and SuperSpeed ones.
//
// A high speed hub's transaction translators are cleared as the core asks
// (a low or full speed device's transfer failed: CLEAR_TT_BUFFER), one
// request at a time, a second one for the same TT before the first went
// out resetting it whole (RESET_TT). A bus-powered hub can't be on a
// bus-powered hub's port (there isn't the current for it), nor any hub
// further down than devices can be reached. Parts are derived from
// FreeBSD's (BSD-2-Clause: ./NOTICES.md).
import { print, timeNow } from "jsos:intrinsics";
import type { Driver, DriverInstance } from "@/hw/device";
import { hex } from "@/hw/io";
import { sleep } from "@/hw/wait";
import {
  MAX_HUB_DEPTH,
  RECIPIENT_DEVICE,
  REQ_CLEAR_FEATURE,
  REQ_GET_DESCRIPTOR,
  REQ_GET_STATUS,
  REQ_SET_FEATURE,
  TYPE_CLASS,
  TYPE_STANDARD,
  Repowers,
  usbAddHub,
} from "./core";
import type { HubHandle, HubPorts, UsbDevice } from "./core";
import type { Interface } from "./descriptors";
import { UsbError, XFER_CONTROL, XFER_INTERRUPT } from "./hcd";
import type { PortState, UsbSpeed } from "./hcd";

const RECIPIENT_OTHER = 3; // a hub's port
const DESC_HUB = 0x29;
const DESC_SS_HUB = 0x2a;
const REQ_SET_HUB_DEPTH = 12;
const REQ_CLEAR_TT_BUFFER = 8;
const REQ_RESET_TT = 9;
// CLEAR_TT_BUFFER's wValue (USB 2.0 Table 11-18): the endpoint's type, and its direction.
const TT_TYPE_SHIFT = 11;
const TT_IN = 1 << 15;
/** The hub class's protocol for a high speed hub with a TT per port, in its device descriptor and alternate setting. */
const PROTOCOL_MULTI_TT = 2;

// wPortStatus, both kinds.
const PORT_CONNECTION = 1 << 0;
const PORT_ENABLE = 1 << 1;
const PORT_OVER_CURRENT = 1 << 3;
const PORT_RESET = 1 << 4;
// USB 2 hubs.
const PORT_SUSPEND = 1 << 2;
const PORT_POWER = 1 << 8;
const PORT_LOW_SPEED = 1 << 9;
const PORT_HIGH_SPEED = 1 << 10;
// SuperSpeed hubs.
const SS_LINK_SHIFT = 5;
const SS_LINK_MASK = 0xf << SS_LINK_SHIFT;
const SS_PORT_POWER = 1 << 9;
const LINK_U0 = 0;
const LINK_U3 = 3;
const LINK_DISABLED = 4;
const LINK_RX_DETECT = 5;
const LINK_INACTIVE = 6;
const LINK_POLLING = 7;
const LINK_COMPLIANCE = 10;
const LINK_RESUME = 15;
// wPortChange bit n is cleared with feature CHANGE_FEATURES[n]: C_PORT_CONNECTION,
// C_PORT_ENABLE, C_PORT_SUSPEND, C_PORT_OVER_CURRENT, C_PORT_RESET, then
// SuperSpeed's C_BH_PORT_RESET, C_PORT_LINK_STATE, C_PORT_CONFIG_ERROR.
const CHANGE_FEATURES = [16, 17, 18, 19, 20, 29, 25, 26];
const C_PORT_CONNECTION = 1 << 0;
const C_PORT_OVER_CURRENT = 1 << 3;
const C_PORT_RESET = 1 << 4;
const C_BH_PORT_RESET = 1 << 5;
// Features.
const FEATURE_PORT_ENABLE = 1;
const FEATURE_PORT_SUSPEND = 2;
const FEATURE_PORT_RESET = 4;
const FEATURE_PORT_LINK_STATE = 5;
const FEATURE_PORT_POWER = 8;
const FEATURE_PORT_INDICATOR = 22;
const FEATURE_BH_PORT_RESET = 28;
const FEATURE_C_HUB_LOCAL_POWER = 0;
const FEATURE_C_HUB_OVER_CURRENT = 1;
// wHubCharacteristics.
const CHAR_INDICATORS = 1 << 7;
// Port indicator selectors.
const INDICATOR_AUTO = 0;
const INDICATOR_AMBER = 1;

/** How long a port reset may take before it's given up on (ms). */
const RESET_TIMEOUT = 500;
/** USB 3.2 Table 7-12: tPollingLFPSTimeout, 360 ms, which 7.5 lets run 50% over: how long a link may train. */
const POLLING_MAX = 540;
/** USB 2.0 Connect Timing ECN Table 7-14: TSVLD_CON_PWD, how long a device may take to connect once its port has power, and TDCNN. */
const CONNECT_MAX = 1000 + 2;
/** A margin after bPwrOn2PwrGood, for hubs that say too little (ms). */
const EXTRA_POWER_UP = 20;
/** Pause after the status change endpoint fails, before it's read again. */
const STATUS_RETRY = 100;

class UsbHub implements HubPorts {
  ports = 0;
  private handle: HubHandle | null = null;
  private stopped = false;
  readonly superSpeed: boolean;
  private characteristics = 0;
  private powerGood = 100;
  selfPowered = false;
  /** wHubDelay (ns). */
  delay = 0;
  /** Its ports have no power: too much current was drawn from them all. */
  private overCurrent = false;
  /** A TT per port (else one for the hub). */
  private multiTT = false;
  /** Port -> what's to be sent to its TT, in the order they asked, and who waits for it. */
  private readonly ttWaiting = new Map<
    number,
    { reset: boolean; value: number; done: (() => void)[] }
  >();
  private ttBusy = false;
  /** When ports that lost their power to over-currents get it back. */
  private repowers: Repowers | null = null;
  /** How many connect changes each port had, and how many the core was told of (PortState.changed). */
  private connectChanges: number[] = [];
  private connectSeen: number[] = [];
  /** The hub's status change endpoint. */
  private endpoint = 0;

  constructor(
    readonly usb: UsbDevice,
    public iface: Interface,
  ) {
    this.superSpeed = usb.superSpeed;
  }

  /** "8 ports, USB 1.1". */
  describe(): string {
    const extras = [this.selfPowered ? "self-powered" : "bus-powered"];
    if (this.usb.multiTT) extras.push("a TT per port");
    return `${this.ports} port${this.ports === 1 ? "" : "s"}, ${this.portProtocol()}, ${extras.join(", ")}`;
  }

  portProtocol(): string {
    return this.superSpeed
      ? "USB 3.0"
      : this.usb.speed === "high"
        ? "USB 2.0"
        : "USB 1.1";
  }

  /** Reads the hub descriptor, powers the ports and hands them to the core; settles when they're scanned. */
  async start(): Promise<void> {
    const usb = this.usb;
    if (usb.route.hubPorts.length >= MAX_HUB_DEPTH)
      throw new Error(`hubs nest at most ${MAX_HUB_DEPTH} deep`);
    const d = await usb.controlIn(
      TYPE_CLASS | RECIPIENT_DEVICE,
      REQ_GET_DESCRIPTOR,
      (this.superSpeed ? DESC_SS_HUB : DESC_HUB) << 8,
      0,
      this.superSpeed ? 12 : 71,
    );
    if (d.length < 7 || d[0] < 7)
      throw new Error(`its hub descriptor is ${d.length} bytes`);
    if (d[1] !== (this.superSpeed ? DESC_SS_HUB : DESC_HUB))
      throw new Error(`its hub descriptor's type is ${hex(d[1], 2)}`);
    // (More ports than a bus has addresses for is nonsense.)
    if (!this.superSpeed && d[2] > 127)
      throw new Error(`it says it has ${d[2]} ports`);
    this.ports = this.superSpeed ? Math.min(d[2], 15) : d[2];
    if (this.ports === 0) throw new Error("it says it has no ports");
    for (let p = 0; p <= this.ports; p++) {
      this.connectChanges.push(0);
      this.connectSeen.push(0);
    }
    this.characteristics = d[3] | (d[4] << 8);
    if (this.superSpeed && d.length >= 10) this.delay = d[8] | (d[9] << 8);
    // USB 2.0 11.23.2.1: bPwrOn2PwrGood, and a margin.
    this.powerGood = d[5] * 2 + EXTRA_POWER_UP; // ms
    // Self-powered: its GET_STATUS says (else its configuration); one whose quirk says it isn't, isn't.
    if (usb.quirks.has("buspowered")) this.selfPowered = false;
    else
      try {
        const st = await usb.controlIn(
          TYPE_STANDARD | RECIPIENT_DEVICE,
          REQ_GET_STATUS,
          0,
          0,
          2,
        );
        this.selfPowered = (st[0] & 1) !== 0;
      } catch {
        this.selfPowered = ((usb.configuration?.attributes ?? 0) & 0x40) !== 0;
      }
    // A bus-powered hub has 100 mA a port; another bus-powered hub needs more than that.
    if (!this.selfPowered && usb.hub.ports.selfPowered === false)
      throw new Error("a bus-powered hub can't be on a bus-powered hub");
    // A SuperSpeed hub learns its depth (tier - 1): which nibble of the route string is its.
    if (this.superSpeed)
      await usb.controlOut(
        TYPE_CLASS | RECIPIENT_DEVICE,
        REQ_SET_HUB_DEPTH,
        usb.route.hubPorts.length,
        0,
      );
    // A high speed hub with a TT per port has it in an alternate setting of its own.
    let multiTT = false;
    if (
      usb.speed === "high" &&
      usb.descriptor?.protocol === PROTOCOL_MULTI_TT
    ) {
      const alt = usb.configuration?.interfaces.find(
        (i) =>
          i.number === this.iface.number && i.protocol === PROTOCOL_MULTI_TT,
      );
      if (alt !== undefined) {
        try {
          this.iface = await usb.setInterface(alt.number, alt.alternate);
          multiTT = true;
        } catch (e) {
          print(
            `hub ${usb.name}: its TT per port: ${e instanceof Error ? e.message : String(e)}; one TT`,
          );
        }
      }
    }
    const ep = this.iface.endpoints.find(
      (e) => e.type === XFER_INTERRUPT && (e.address & 0x80) !== 0,
    );
    if (ep === undefined) throw new Error("no status change endpoint");
    this.endpoint = ep.address;
    this.multiTT = multiTT;
    // The TT think time is a high speed hub's (its transaction translator's).
    await usb.setHub({
      ports: this.ports,
      multiTT,
      thinkTime: usb.speed === "high" ? (this.characteristics >> 5) & 3 : 0,
    });
    for (let p = 1; p <= this.ports; p++)
      await this.portFeature(REQ_SET_FEATURE, FEATURE_PORT_POWER, p).catch(
        (e: unknown) =>
          print(
            `hub ${usb.name}: powering port ${p}: ${e instanceof Error ? e.message : String(e)}`,
          ),
      );
    await sleep(this.powerGood);
    const powered = timeNow();
    print(`hub ${usb.name}: ${this.describe()}`);
    const handle = usbAddHub(usb, this);
    this.handle = handle;
    void this.watch().catch((e: unknown) => {
      if (!this.stopped)
        print(
          `hub ${usb.name}: its status change endpoint stopped: ${e instanceof Error ? e.message : String(e)}`,
        );
    });
    await handle.scanned;
    // What may still connect once its port has power (and the status change endpoint says so) is waited for, then looked for again.
    const rest =
      powered + CONNECT_MAX + Math.ceil(2 ** ep.periodLog2 / 8) - timeNow();
    if (rest > 0 && !this.stopped) {
      await sleep(rest);
      if (!this.stopped) await handle.rescan();
    }
  }

  private portFeature(
    request: number,
    feature: number,
    port: number,
    selector = 0,
  ): Promise<void> {
    return this.usb.controlOut(
      TYPE_CLASS | RECIPIENT_OTHER,
      request,
      feature,
      port | (selector << 8),
    );
  }

  /** GET_STATUS of port `port`: [wPortStatus, wPortChange]. */
  private async status(port: number): Promise<[number, number]> {
    const b = await this.usb.controlIn(
      TYPE_CLASS | RECIPIENT_OTHER,
      REQ_GET_STATUS,
      0,
      port,
      4,
    );
    if (b.length < 4)
      throw new Error(`port ${port}'s status came as ${b.length} bytes`);
    return [b[0] | (b[1] << 8), b[2] | (b[3] << 8)];
  }

  /** Clears the change bits in `change`, and sees to what they mean. */
  private async acknowledge(
    port: number,
    status: number,
    change: number,
  ): Promise<void> {
    if (change & C_PORT_CONNECTION) this.connectChanges[port]++;
    for (let bit = 0; bit < CHANGE_FEATURES.length; bit++) {
      // (Bit 2 is C_PORT_SUSPEND on a USB 2 hub, nothing on a SuperSpeed one.)
      if ((change & (1 << bit)) === 0 || (bit === 2 && this.superSpeed))
        continue;
      await this.portFeature(REQ_CLEAR_FEATURE, CHANGE_FEATURES[bit], port);
    }
    if (change & C_PORT_OVER_CURRENT) {
      const now = (status & PORT_OVER_CURRENT) !== 0;
      print(
        `hub ${this.usb.name}: port ${port}: ${now ? "over-current" : "over-current gone"}`,
      );
      if (!now && !this.powered(status))
        void this.repower(port, this.repowerDelay(port));
    }
  }

  private powered(status: number): boolean {
    return (status & (this.superSpeed ? SS_PORT_POWER : PORT_POWER)) !== 0;
  }

  /** How long port `port` (0: all) waits for its power after an over-current. */
  private repowerDelay(port: number): number {
    this.repowers ??= new Repowers(`hub ${this.usb.name}`);
    return this.repowers.delay(port);
  }

  /** A port that lost its power to an over-current gets it back after `wait` ms (and what's on it is found again); `key` is what the wait was counted for (0: all the ports). */
  private async repower(port: number, wait: number, key = port): Promise<void> {
    if (wait > 0) await sleep(wait);
    if (this.stopped) return;
    try {
      await this.portFeature(REQ_SET_FEATURE, FEATURE_PORT_POWER, port);
      this.repowers?.powered(key);
      await sleep(this.powerGood);
      this.handle?.changed(port);
    } catch (e) {
      if (!this.stopped)
        print(
          `hub ${this.usb.name}: port ${port}: powering it again: ${e instanceof Error ? e.message : String(e)}`,
        );
    }
  }

  private linkState(status: number): number {
    return (status & SS_LINK_MASK) >>> SS_LINK_SHIFT;
  }

  private speed(status: number): UsbSpeed {
    if (this.superSpeed) return "super";
    return status & PORT_LOW_SPEED
      ? "low"
      : status & PORT_HIGH_SPEED
        ? "high"
        : "full";
  }

  private suspendedIn(status: number): boolean {
    if (this.superSpeed) {
      const l = this.linkState(status);
      return l === LINK_U3 || l === LINK_RESUME;
    }
    return (status & PORT_SUSPEND) !== 0;
  }

  async portState(port: number): Promise<PortState> {
    const [st, change] = await this.status(port);
    await this.acknowledge(port, st, change);
    const connected = (st & PORT_CONNECTION) !== 0;
    const changed = this.connectChanges[port] !== this.connectSeen[port];
    this.connectSeen[port] = this.connectChanges[port];
    return {
      connected,
      enabled: (st & PORT_ENABLE) !== 0,
      speed: connected ? this.speed(st) : null,
      suspended: (st & PORT_ENABLE) !== 0 && this.suspendedIn(st),
      overCurrent: this.overCurrent || (st & PORT_OVER_CURRENT) !== 0,
      changed,
    };
  }

  async resetPort(port: number): Promise<UsbSpeed | null> {
    let [st] = await this.status(port);
    if ((st & PORT_CONNECTION) === 0) return null;
    // A SuperSpeed link still training (Polling) is given the time it may take.
    for (
      let waited = 0;
      this.superSpeed &&
      this.linkState(st) === LINK_POLLING &&
      waited < POLLING_MAX;
      waited += 25
    ) {
      await sleep(25);
      [st] = await this.status(port);
      if ((st & PORT_CONNECTION) === 0) return null;
    }
    // A SuperSpeed link that's stuck gets a warm reset; one that doesn't come up after a hot reset, too.
    const stuck = (s: number): boolean =>
      this.superSpeed &&
      (this.linkState(s) === LINK_INACTIVE ||
        this.linkState(s) === LINK_COMPLIANCE);
    let warm = stuck(st);
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.portFeature(
        REQ_SET_FEATURE,
        warm ? FEATURE_BH_PORT_RESET : FEATURE_PORT_RESET,
        port,
      );
      for (let waited = 0; waited < RESET_TIMEOUT; waited += 10) {
        await sleep(10);
        const [now, change] = await this.status(port);
        st = now;
        if ((now & PORT_CONNECTION) === 0) return null;
        const done =
          (now & PORT_RESET) === 0 &&
          (!warm ||
            (change & C_BH_PORT_RESET) !== 0 ||
            (change & C_PORT_RESET) !== 0);
        if (done && (now & PORT_ENABLE) !== 0) {
          await this.acknowledge(
            port,
            now,
            change & (C_PORT_RESET | C_BH_PORT_RESET | (1 << 1)),
          );
          return this.speed(now);
        }
      }
      if (!this.superSpeed || warm) break;
      print(
        `hub ${this.usb.name}: port ${port}: ${stuck(st) ? "link stuck" : "no link"} after a reset: a warm reset`,
      );
      warm = true;
    }
    return null;
  }

  superSpeedPort(): boolean {
    return this.superSpeed;
  }

  /** (A SuperSpeed hub's port has no PORT_ENABLE: its link is put in eSS.Disabled, USB 3.2 7.5.1.) */
  async disablePort(port: number): Promise<void> {
    if (this.superSpeed)
      await this.portFeature(
        REQ_SET_FEATURE,
        FEATURE_PORT_LINK_STATE,
        port,
        LINK_DISABLED,
      );
    else await this.portFeature(REQ_CLEAR_FEATURE, FEATURE_PORT_ENABLE, port);
  }

  detectPort(port: number): Promise<void> {
    return this.portFeature(
      REQ_SET_FEATURE,
      FEATURE_PORT_LINK_STATE,
      port,
      LINK_RX_DETECT,
    );
  }

  /** Waits for the port's status to be as `ok` says: whether it came to that within `ms`. */
  private async waitStatus(
    port: number,
    ms: number,
    ok: (status: number) => boolean,
  ): Promise<boolean> {
    for (let waited = 0; waited <= ms; waited += 5) {
      const [st] = await this.status(port);
      if (ok(st)) return true;
      await sleep(5);
    }
    return false;
  }

  async suspendPort(port: number): Promise<void> {
    if (this.superSpeed)
      await this.portFeature(
        REQ_SET_FEATURE,
        FEATURE_PORT_LINK_STATE,
        port,
        LINK_U3,
      );
    else await this.portFeature(REQ_SET_FEATURE, FEATURE_PORT_SUSPEND, port);
    if (!(await this.waitStatus(port, 50, (s) => this.suspendedIn(s))))
      throw new UsbError(
        "error",
        `port ${port} of hub ${this.usb.name} didn't suspend`,
      );
  }

  async resumePort(port: number): Promise<void> {
    // A USB 2 hub drives resume signalling itself for 20 ms, then the port runs again.
    if (this.superSpeed)
      await this.portFeature(
        REQ_SET_FEATURE,
        FEATURE_PORT_LINK_STATE,
        port,
        LINK_U0,
      );
    else await this.portFeature(REQ_CLEAR_FEATURE, FEATURE_PORT_SUSPEND, port);
    if (!(await this.waitStatus(port, 100, (s) => !this.suspendedIn(s))))
      throw new UsbError(
        "error",
        `port ${port} of hub ${this.usb.name} didn't resume`,
      );
    await sleep(10); // TRSMRCY
  }

  portPower(): number {
    if (this.selfPowered) return this.superSpeed ? 900 : 500;
    return this.superSpeed ? 150 : 100;
  }

  async indicate(port: number, how: "error" | "auto"): Promise<void> {
    if (
      this.superSpeed ||
      (this.characteristics & CHAR_INDICATORS) === 0 ||
      this.stopped
    )
      return;
    await this.portFeature(
      REQ_SET_FEATURE,
      FEATURE_PORT_INDICATOR,
      port,
      how === "error" ? INDICATOR_AMBER : INDICATOR_AUTO,
    );
  }

  /**
   * Queues a request for port `port`'s transaction translator; a second
   * one before the first went out resets the whole TT instead. Settles when
   * it's been sent, whatever the hub said to it.
   */
  private queueTT(port: number, reset: boolean, value: number): Promise<void> {
    if (this.stopped || port < 1 || port > this.ports) return Promise.resolve();
    return new Promise((resolve) => {
      const w = this.ttWaiting.get(port);
      this.ttWaiting.set(
        port,
        w === undefined
          ? { reset, value, done: [resolve] }
          : { reset: true, value: 0, done: [...w.done, resolve] },
      );
      void this.nextTT();
    });
  }

  /** Sends the TT requests waiting, one at a time (a hub with one TT wants 1 for it in wIndex). */
  private async nextTT(): Promise<void> {
    if (this.ttBusy) return;
    this.ttBusy = true;
    try {
      // (What's asked meanwhile is sent too: a Map's iteration takes it in.)
      for (const [p, w] of this.ttWaiting) {
        this.ttWaiting.delete(p);
        // (A control endpoint's transactions go both ways, and each way has a buffer: bit 15.)
        const both =
          !w.reset && ((w.value >> TT_TYPE_SHIFT) & 3) === XFER_CONTROL;
        for (const value of both ? [w.value, w.value ^ TT_IN] : [w.value]) {
          if (this.stopped) break;
          await this.usb
            .controlOut(
              TYPE_CLASS | RECIPIENT_OTHER,
              w.reset ? REQ_RESET_TT : REQ_CLEAR_TT_BUFFER,
              value,
              this.multiTT ? p : 1,
            )
            .catch((e: unknown) => {
              if (!this.stopped)
                print(
                  `hub ${this.usb.name}: port ${p}: ${w.reset ? "RESET_TT" : "CLEAR_TT_BUFFER"}: ${e instanceof Error ? e.message : String(e)}`,
                );
            });
        }
        for (const f of w.done) f();
      }
    } finally {
      this.ttBusy = false;
    }
  }

  clearTT(port: number, value: number): Promise<void> {
    return this.queueTT(port, false, value);
  }

  resetTT(port: number): Promise<void> {
    return this.queueTT(port, true, 0);
  }

  /** The status change endpoint: which ports changed, as they do (read again after a pause whatever goes wrong). */
  private async watch(): Promise<void> {
    const length = Math.max(1, Math.ceil((this.ports + 1) / 8));
    // What a request failed for (0: the hub itself), with the changes it was
    // about (-1: not known). Those that aren't cleared are reported again; one
    // that was cleared before the failure isn't, so the core looks at the port
    // all the same, but once for the same changes, as it's said once.
    const failing = new Map<number, number>();
    const failed = async (p: number, change: number, e: unknown) => {
      if (this.stopped || this.usb.gone) return;
      const before = failing.get(p);
      failing.set(p, change);
      if (before === undefined)
        print(
          `hub ${this.usb.name}: ${p === 0 ? "its status" : `port ${p}'s status`}: ${e instanceof Error ? e.message : String(e)}; trying on`,
        );
      if (p > 0 && before !== change) this.handle?.changed(p);
      await sleep(STATUS_RETRY);
    };
    for await (const bitmap of this.usb.interruptIn(this.endpoint, length, {
      errors: Infinity,
      pause: STATUS_RETRY,
    })) {
      if (this.stopped) break;
      if (bitmap[0] & 1)
        try {
          await this.hubChange();
          failing.delete(0);
        } catch (e) {
          await failed(0, -1, e);
        }
      for (let p = 1; p <= this.ports; p++) {
        if (((bitmap[p >> 3] ?? 0) & (1 << (p & 7))) === 0) continue;
        let st = 0;
        let change = -1;
        try {
          [st, change] = await this.status(p);
          await this.acknowledge(p, st, change);
          failing.delete(p);
          this.handle?.changed(p);
        } catch (e) {
          await failed(p, change, e);
        }
      }
    }
  }

  /** The hub's own status changed: local power or over-current (its ports are without power until that's over, USB 2.0 11.12.5, and then powered again). */
  private async hubChange(): Promise<void> {
    const b = await this.usb.controlIn(
      TYPE_CLASS | RECIPIENT_DEVICE,
      REQ_GET_STATUS,
      0,
      0,
      4,
    );
    const status = (b[0] ?? 0) | ((b[1] ?? 0) << 8);
    const change = (b[2] ?? 0) | ((b[3] ?? 0) << 8);
    if (change & 1)
      await this.usb.controlOut(
        TYPE_CLASS | RECIPIENT_DEVICE,
        REQ_CLEAR_FEATURE,
        FEATURE_C_HUB_LOCAL_POWER,
        0,
      );
    if (change & 2) {
      const now = (status & 2) !== 0;
      this.overCurrent = now;
      print(
        `hub ${this.usb.name}: ${now ? "over-current" : "over-current gone"}`,
      );
      await this.usb.controlOut(
        TYPE_CLASS | RECIPIENT_DEVICE,
        REQ_CLEAR_FEATURE,
        FEATURE_C_HUB_OVER_CURRENT,
        0,
      );
      const wait = now ? 0 : this.repowerDelay(0);
      for (let p = 1; p <= this.ports; p++)
        if (now) this.handle?.changed(p);
        else void this.repower(p, wait, 0);
    }
  }

  stop(): void {
    this.stopped = true;
    void this.usb.cancel(this.endpoint);
    if (this.handle !== null) this.handle.remove();
  }
}

export const hubDriver: Driver = {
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
