// CDC ACM, the Abstract Control Model (CDC PSTN 1.2): modems, and boards
// and gadgets that speak USB themselves and show as a serial port. Its
// function is two interfaces: the communications interface (class 02h,
// subclass 02h), with an interrupt endpoint for notifications, which takes
// the class requests; and the data interface (class 0Ah), with a bulk
// endpoint each way, which the driver takes along with the first. Which one
// that is, the communications interface's functional descriptors say: the
// Union one's subordinates (CDC 1.2 5.2.3.2), else the Call Management
// one's bDataInterface (PSTN 1.2 5.3.1), which many a composite device has
// wrong; without them, it's itself or an interface next to it. It's the
// first of these that has the bulk endpoints, and no driver yet. They may
// be in an alternate setting of it.
//
// The requests are SET_LINE_CODING (PSTN 1.2 6.3.10),
// SET_CONTROL_LINE_STATE (6.3.12) and SEND_BREAK (6.3.13, if its ACM
// descriptor says it has it), and SET_COMM_FEATURE, to say the data is
// multiplexed where call management goes over the data interface (6.3.1).
// SerialState notifications (6.5.4) say what changes on the lines. The line
// matters only to a device that drives a real one: where its ACM descriptor
// doesn't say it has the line's and the modem lines' requests, a stall of
// one is taken as one that doesn't care. No request sets RTS/CTS flow
// control (which is left out of the line it says it set), nor does CTS come
// in: it's always on, as the flow control there is is the bus's.
//
// Some devices are known by their IDs (ACM_QUIRKS, and the acm.quirks= boot
// option: "1004:6000:cmoverdata,..."), and some vendors' interfaces are
// ACM's too. How a neighbour is taken for the data interface, the quirks
// and the vendors' interfaces are derived from FreeBSD's (BSD-2-Clause:
// kernel/src/usb/NOTICES.md).
import { print } from "jsos:intrinsics";
import { claim, unbind } from "@/hw/device";
import type { Driver, DriverInstance, Match } from "@/hw/device";
import type { LineSettings } from "@/serial";
import type { UsbDevice } from "@/usb/core";
import type { Interface } from "@/usb/descriptors";
import { UsbError, XFER_INTERRUPT } from "@/usb/hcd";
import { quirksOf } from "@/usb/quirks";
import {
  BREAK_ON,
  CLASS_INTERFACE_OUT,
  SEND_BREAK,
  SET_CONTROL_LINE_STATE,
  SET_LINE_CODING,
  STATUS_BYTES,
  UsbSerial,
  controlLines,
  endpointOf,
  hasBulkPair,
  lineCoding,
  uartState,
  type Chip,
  type LineReport,
} from "@/usb/usbserial";

/** What's off about a CDC ACM device. */
export type AcmQuirk =
  /** It multiplexes call management over the data interface as it is: it isn't told to. */
  | "cmoverdata"
  /** Its Call Management descriptor names the wrong data interface: it's ignored. */
  | "nocm";

export const ACM_QUIRK_NAMES: readonly AcmQuirk[] = ["cmoverdata", "nocm"];

export const ACM_QUIRKS: Readonly<Record<string, readonly AcmQuirk[]>> = {
  "0870:0001:0100": ["cmoverdata"], // Metricom Ricochet GS
  "0474:0701:0000": ["cmoverdata"], // Sanyo SCP-4900
  "22b8:2822:0001": ["cmoverdata"], // Motorola T720c
  "0734:4905:0100": ["cmoverdata"], // Eicon Diva 852
  "0681:0034:0000": ["cmoverdata"], // Siemens ES75
  "1004:6000": ["cmoverdata"], // Qualcomm CDMA MSM
  "05c6:3196": ["cmoverdata"], // Qualcomm CDMA MSM
  "106c:3711": ["cmoverdata"], // Curitel UM150
  "106c:3714": ["cmoverdata"], // Curitel UM175
  "1fe7:0100": ["cmoverdata"], // Vertex VW110L
  "13ad:f019": ["nocm"], // Baltech smart card reader
};

const CLASS_CDC = 0x02;
const SUBCLASS_ACM = 0x02;
const CLASS_CDC_DATA = 0x0a;
const CLASS_VENDOR = 0xff;
// Functional descriptors (CDC 1.2 5.2.3): CS_INTERFACE, by subtype.
const CS_INTERFACE = 0x24;
const CALL_MANAGEMENT = 0x01;
const ABSTRACT_CONTROL = 0x02;
const UNION = 0x06;
/** bmCapabilities: Call Management's, ACM's. */
const CM_HANDLES = 0x01;
const CM_OVER_DATA = 0x02;
const ACM_COMM_FEATURE = 0x01;
const ACM_LINE = 0x02;
const ACM_BREAK = 0x04;
// Requests and notifications (PSTN 1.2 6.3, 6.5).
const SET_COMM_FEATURE = 0x02;
const ABSTRACT_STATE = 0x01;
const DATA_MULTIPLEXED = 0x0002;
const SERIAL_STATE = 0x20;

/** What it matches: ACM with no protocol or AT commands' (CDC 1.2 Table 5), some vendors' own interfaces, some devices whatever they say. */
const MATCHES: Match[] = [
  ...[0, 1, 2, 3, 4, 5, 6].map((protocol) => ({
    usb: { class: CLASS_CDC, subclass: SUBCLASS_ACM, protocol },
  })),
  ...[
    [0x02, 0x01],
    [0x02, 0x02],
    [0x02, 0x10],
    [0x02, 0x12],
    [0x02, 0x61],
    [0x02, 0x62],
    [0x0f, 0xff],
  ].map(([subclass, protocol]) => ({
    usb: { vendor: 0x12d1, class: CLASS_VENDOR, subclass, protocol }, // Huawei
  })),
  { usb: { vendor: 0x0482, product: 0x0203 } }, // Kyocera AH-K3001V
  { usb: { vendor: 0x1199, product: 0x0218 } }, // Sierra MC5720
  { usb: { vendor: 0x106c, product: 0x3701 } }, // Curitel PC5740
  { usb: { vendor: 0x0416, product: 0x5011 } }, // Winbond's CDC
];

/** The interface's first functional descriptor of `subtype`, if it's at least `length` bytes. */
function functional(
  i: Interface,
  subtype: number,
  length: number,
): Uint8Array | null {
  const d = i.extra.find(
    (x) => x.length >= 3 && x[1] === CS_INTERFACE && x[2] === subtype,
  );
  return d !== undefined && d.length >= length ? d : null;
}

/** The numbers of what may be the data interface of communications interface `control`, the likeliest first. */
function dataInterfaces(
  usb: UsbDevice,
  control: Interface,
  quirks: Set<AcmQuirk>,
): number[] {
  const said = [...(functional(control, UNION, 5)?.subarray(4) ?? [])];
  const cm = functional(control, CALL_MANAGEMENT, 5);
  if (cm !== null && !quirks.has("nocm")) said.push(cm[4]);
  said.push(control.number);
  // The one after it, unless only the one before it is a CDC data interface.
  const current = usb.interfaces();
  const at = current.findIndex((i) => i.number === control.number);
  const before = current[at - 1];
  const after = current[at + 1];
  const isData = (i: Interface | undefined): boolean =>
    i !== undefined && i.class === CLASS_CDC_DATA && i.subclass === 0;
  const next =
    after !== undefined && (isData(after) || !isData(before)) ? after : before;
  if (next !== undefined) said.push(next.number);
  return said;
}

/** The longest notification taken (SerialState is 10 bytes). */
const NOTIFICATION_MAX = 64;

class Acm implements Chip {
  readonly name = "CDC ACM";
  /** What came of a notification so far: one may be in several transfers (SerialState's 10 bytes on an endpoint of 8-byte packets), and several in one. */
  private partial: Uint8Array = new Uint8Array(0);
  /** How much is still to come of one that's too long to be kept. */
  private skip = 0;

  constructor(
    private readonly usb: UsbDevice,
    /** The communications interface, which the requests go to. */
    private readonly control: number,
    /** Call Management's and ACM's capabilities. */
    private readonly cmCaps: number,
    private readonly acmCaps: number,
    private readonly quirks: Set<AcmQuirk>,
    /** The data interface's setting to put it in, if it isn't in it. */
    private readonly setting: Interface | null,
    /** The interrupt endpoint's packets: a shorter one ends what's being sent. */
    private readonly packet: number,
  ) {}

  private request(request: number, value: number, data?: Uint8Array) {
    return this.usb.controlOut(
      CLASS_INTERFACE_OUT,
      request,
      value,
      this.control,
      data,
    );
  }

  async start(): Promise<void> {
    if (this.setting !== null)
      await this.usb.setInterface(this.setting.number, this.setting.alternate);
    if (
      !this.quirks.has("cmoverdata") &&
      (this.cmCaps & CM_OVER_DATA) !== 0 &&
      (this.acmCaps & ACM_COMM_FEATURE) !== 0
    )
      await this.request(
        SET_COMM_FEATURE,
        ABSTRACT_STATE,
        Uint8Array.of(DATA_MULTIPLEXED & 0xff, DATA_MULTIPLEXED >> 8),
      ).catch((e: unknown) => {
        if (!(e instanceof UsbError) || e.status === "gone") throw e;
      });
  }

  /** A request that sets the real line, which a device that doesn't say it has one may refuse (a stall). */
  private async ofLine(request: number, value: number, data?: Uint8Array) {
    try {
      await this.request(request, value, data);
    } catch (e) {
      if (
        !(e instanceof UsbError) ||
        e.status !== "stall" ||
        (this.acmCaps & ACM_LINE) !== 0
      )
        throw e;
    }
  }

  /** (CTS doesn't come: it's always on.) */
  async lines(): Promise<LineReport> {
    return { status: { cts: true }, events: [] };
  }

  async setLine(line: LineSettings): Promise<LineSettings> {
    await this.ofLine(SET_LINE_CODING, 0, lineCoding(line.rate, line));
    return { ...line, rtscts: false };
  }

  async setModem(dtr: boolean, rts: boolean): Promise<void> {
    await this.ofLine(SET_CONTROL_LINE_STATE, controlLines(dtr, rts));
  }

  async setBreak(on: boolean): Promise<void> {
    if ((this.acmCaps & ACM_BREAK) === 0)
      throw new Error("it can't send a break");
    await this.request(SEND_BREAK, on ? BREAK_ON : 0);
  }

  /**
   * Notifications: an 8-byte header each, then for SerialState its UART
   * state (PSTN 1.2 6.5.4). The header says how long it is (wLength, CDC
   * 1.2 6.3), so what's still to come is waited for, unless a short packet
   * ended it; what's longer than any notification taken is passed over.
   */
  notified(bytes: Uint8Array): LineReport | null {
    let b = bytes.subarray(Math.min(this.skip, bytes.length));
    this.skip -= bytes.length - b.length;
    if (this.partial.length > 0) {
      const both = new Uint8Array(this.partial.length + b.length);
      both.set(this.partial);
      both.set(b, this.partial.length);
      b = both;
    }
    let status: LineReport["status"] | null = null;
    const events: LineReport["events"] = [];
    while (b.length >= 8) {
      const length = 8 + (b[6] | (b[7] << 8));
      if (b.length < length) {
        if (length <= NOTIFICATION_MAX) break;
        this.skip = length - b.length;
      } else if (b[1] === SERIAL_STATE && length >= 10) {
        const said = uartState(b[8], true);
        status = said.status;
        events.push(...said.events);
      }
      b = b.subarray(Math.min(length, b.length));
    }
    const ended = bytes.length < this.packet;
    this.partial = ended ? new Uint8Array(0) : b.slice();
    if (ended) this.skip = 0;
    return status === null ? null : { status, events };
  }
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export const acmDriver: Driver = {
  name: "cdc-acm",
  matches: MATCHES,
  about: {
    title: "USB Serial Port (CDC ACM)",
    manufacturer: "(Standard port types)",
    class: "Ports",
  },
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const { device: usb, interface: iface } = link;
    const d = usb.descriptor;
    if (d === null || iface.class === CLASS_CDC_DATA) return null;
    const quirks = quirksOf(
      ACM_QUIRKS,
      ACM_QUIRK_NAMES,
      "acm.quirks",
      d.vendor,
      d.product,
      d.release,
    );
    // Its setting now, or the first with the endpoints.
    const settings = [
      ...usb.interfaces(),
      ...(usb.configuration?.interfaces ?? []),
    ].filter(hasBulkPair);
    const data = dataInterfaces(usb, iface, quirks)
      .filter(
        (n) => n === iface.number || usb.interfaceNode(n)?.driver === null,
      )
      .map((n) => settings.find((i) => i.number === n))
      .find((i) => i !== undefined);
    if (data === undefined) return null;
    const node =
      data.number === iface.number ? null : usb.interfaceNode(data.number);
    const taken: DriverInstance = { status: () => `${dev.name}'s data` };
    if (node !== null && !claim(node, acmDriver, taken)) return null;
    // (Without a Call Management descriptor, call management is over the data interface.)
    const cm = functional(iface, CALL_MANAGEMENT, 5);
    const acm = functional(iface, ABSTRACT_CONTROL, 4);
    const intr = endpointOf(iface, XFER_INTERRUPT, 0x80);
    const serial = new UsbSerial(
      usb,
      dev,
      data,
      new Acm(
        usb,
        iface.number,
        cm === null ? CM_HANDLES | CM_OVER_DATA : cm[3],
        acm === null ? 0 : acm[3],
        quirks,
        usb.interfaces().includes(data) ? null : data,
        Math.min(STATUS_BYTES, intr?.maxPacket ?? STATUS_BYTES),
      ),
      "ttyACM",
      intr,
    );
    const ready = serial.start().catch((e: unknown) => {
      serial.problem = `failed: ${message(e)}`;
      dev.problem = `cdc-acm: ${message(e)}`;
      print(`cdc-acm ${dev.name}: ${dev.problem}`);
    });
    return {
      status: () => serial.status(),
      remove: () => {
        serial.stop();
        if (node?.instance === taken) unbind(node);
      },
      ready,
    };
  },
};
