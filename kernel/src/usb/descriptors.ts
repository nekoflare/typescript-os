// USB descriptors (USB 2.0 chapter 9, USB 3.2 chapter 9): the device
// descriptor, a configuration with its interfaces and endpoints, string
// descriptors; and names for the classes, for people. Class-specific
// descriptors (HID's, for one) stay as bytes on the interface or endpoint
// they follow, for the class driver.
import {
  XFER_BULK,
  XFER_CONTROL,
  XFER_INTERRUPT,
  XFER_ISOCHRONOUS,
} from "./hcd";
import type { EndpointInfo } from "./hcd";

export const DESC_DEVICE = 1;
export const DESC_CONFIGURATION = 2;
export const DESC_STRING = 3;
export const DESC_INTERFACE = 4;
export const DESC_ENDPOINT = 5;
export const DESC_SS_ENDPOINT_COMPANION = 0x30;

export type DeviceDescriptor = {
  usb: number; // bcdUSB
  class: number;
  subclass: number;
  protocol: number;
  maxPacket0: number; // bMaxPacketSize0 as it is (SuperSpeed: an exponent)
  vendor: number;
  product: number;
  release: number; // bcdDevice
  manufacturerIndex: number;
  productIndex: number;
  serialIndex: number;
  configurations: number;
};

export type Endpoint = EndpointInfo & {
  /** Class-specific descriptors after it. */
  extra: Uint8Array[];
};

export type Interface = {
  number: number;
  alternate: number;
  class: number;
  subclass: number;
  protocol: number;
  nameIndex: number;
  endpoints: Endpoint[];
  /** Class-specific descriptors (HID's 0x21, ...) after it, before its endpoints. */
  extra: Uint8Array[];
};

export type Configuration = {
  value: number;
  nameIndex: number;
  attributes: number;
  /** bMaxPower in milliamps (2 mA units, 8 mA at SuperSpeed). */
  maxPowerMa: number;
  /** Every interface and alternate setting, in order. */
  interfaces: Interface[];
};

const u16 = (b: Uint8Array, off: number): number => b[off] | (b[off + 1] << 8);

export function parseDevice(b: Uint8Array): DeviceDescriptor {
  if (b.length < 18 || b[1] !== DESC_DEVICE)
    throw new Error(
      `not a device descriptor (${b.length} bytes, type ${b[1]})`,
    );
  return {
    usb: u16(b, 2),
    class: b[4],
    subclass: b[5],
    protocol: b[6],
    maxPacket0: b[7],
    vendor: u16(b, 8),
    product: u16(b, 10),
    release: u16(b, 12),
    manufacturerIndex: b[14],
    productIndex: b[15],
    serialIndex: b[16],
    configurations: b[17],
  };
}

/** A configuration descriptor and everything after it (wTotalLength bytes). */
export function parseConfiguration(
  b: Uint8Array,
  superSpeed: boolean,
): Configuration {
  if (b.length < 9 || b[1] !== DESC_CONFIGURATION)
    throw new Error("not a configuration descriptor");
  const config: Configuration = {
    value: b[5],
    nameIndex: b[6],
    attributes: b[7],
    maxPowerMa: b[8] * (superSpeed ? 8 : 2),
    interfaces: [],
  };
  let iface: Interface | null = null;
  let ep: Endpoint | null = null;
  for (let off = b[0]; off + 2 <= b.length;) {
    const len = b[off];
    const type = b[off + 1];
    if (len < 2 || off + len > b.length) break; // malformed: keep what came before
    const d = b.subarray(off, off + len);
    if (type === DESC_INTERFACE && len >= 9) {
      iface = {
        number: d[2],
        alternate: d[3],
        class: d[5],
        subclass: d[6],
        protocol: d[7],
        nameIndex: d[8],
        endpoints: [],
        extra: [],
      };
      config.interfaces.push(iface);
      ep = null;
    } else if (type === DESC_ENDPOINT && len >= 7 && iface !== null) {
      const mps = u16(d, 4);
      ep = {
        address: d[2],
        type: d[3] & 3,
        maxPacket: mps & 0x7ff,
        extraTransactions: (mps >> 11) & 3,
        interval: d[6],
        maxBurst: 0,
        maxStreams: 0,
        extra: [],
      };
      iface.endpoints.push(ep);
    } else if (type === DESC_SS_ENDPOINT_COMPANION && len >= 6 && ep !== null) {
      ep.maxBurst = d[2];
      if (ep.type === XFER_BULK) ep.maxStreams = d[3] & 0x1f;
    } else if (ep !== null) {
      ep.extra.push(d.slice());
    } else if (iface !== null) {
      iface.extra.push(d.slice());
    }
    off += len;
  }
  return config;
}

/** A string descriptor's text (UTF-16LE). */
export function parseString(b: Uint8Array): string {
  let s = "";
  for (let off = 2; off + 1 < Math.min(b.length, b[0]); off += 2)
    s += String.fromCharCode(u16(b, off));
  return s;
}

/** The language IDs string descriptor 0 lists. */
export function parseLanguages(b: Uint8Array): number[] {
  const out: number[] = [];
  for (let off = 2; off + 1 < Math.min(b.length, b[0]); off += 2)
    out.push(u16(b, off));
  return out;
}

const CLASSES: Record<number, string> = {
  0x01: "Audio",
  0x02: "Communications",
  0x03: "Human Interface Device",
  0x05: "Physical",
  0x06: "Image",
  0x07: "Printer",
  0x08: "Mass Storage",
  0x09: "Hub",
  0x0a: "CDC Data",
  0x0b: "Smart Card",
  0x0d: "Content Security",
  0x0e: "Video",
  0x0f: "Personal Healthcare",
  0x10: "Audio/Video",
  0x11: "Billboard",
  0xdc: "Diagnostic",
  0xe0: "Wireless",
  0xef: "Miscellaneous",
  0xfe: "Application Specific",
  0xff: "Vendor Specific",
};

/** "Human Interface Device (boot keyboard)", "Mass Storage", "class 0x42". */
export function className(
  cls: number,
  subclass: number,
  protocol: number,
): string {
  const name = CLASSES[cls] ?? `class 0x${cls.toString(16)}`;
  if (cls === 0x03 && subclass === 1)
    return `${name} (boot ${protocol === 1 ? "keyboard" : protocol === 2 ? "mouse" : `protocol ${protocol}`})`;
  if (cls === 0x09)
    return `${name}${protocol === 0 ? " (full speed)" : protocol === 1 ? " (single TT)" : protocol === 2 ? " (multiple TTs)" : protocol === 3 ? " (SuperSpeed)" : ""}`;
  return name;
}

const TYPES = ["control", "isochronous", "bulk", "interrupt"];

/** "EP 1 IN interrupt, 8 bytes, interval 10". */
export function describeEndpoint(e: EndpointInfo): string {
  const t = TYPES[e.type];
  const every =
    e.type === XFER_INTERRUPT || e.type === XFER_ISOCHRONOUS
      ? `, interval ${e.interval}`
      : "";
  const dir =
    e.type === XFER_CONTROL ? "" : (e.address & 0x80) !== 0 ? " IN" : " OUT";
  const streams = e.maxStreams ? `, ${2 ** e.maxStreams} streams` : "";
  return `EP ${e.address & 0xf}${dir} ${t}, ${e.maxPacket} bytes${e.extraTransactions ? ` x${e.extraTransactions + 1}` : ""}${every}${streams}`;
}

/** "2.00" for a BCD version. */
export function bcd(v: number): string {
  return `${(v >> 8).toString(16)}.${(v & 0xff).toString(16).padStart(2, "0")}`;
}
