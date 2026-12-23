// USB descriptors (USB 2.0 chapter 9, USB 3.2 chapter 9): the device
// descriptor, a configuration with its interfaces, endpoints and interface
// associations, string descriptors; and names for the classes, for people.
// Class-specific descriptors (HID's, for one) stay as bytes on the interface
// or endpoint they follow, for the class driver, and each alternate setting
// keeps its descriptors as they came besides.
//
// Endpoints are taken as a host can use them: packet sizes the speed
// allows, SuperSpeed companions' bursts and streams within bounds, each
// periodic endpoint's service interval worked out for its speed, endpoint 0
// and repeated endpoints dropped. The packet size rules are derived from
// FreeBSD's (BSD-2-Clause: ./NOTICES.md).
import {
  XFER_BULK,
  XFER_CONTROL,
  XFER_INTERRUPT,
  XFER_ISOCHRONOUS,
  isSuperSpeed,
} from "./hcd";
import type { EndpointInfo, UsbSpeed } from "./hcd";

export const DESC_DEVICE = 1;
export const DESC_CONFIGURATION = 2;
export const DESC_STRING = 3;
export const DESC_INTERFACE = 4;
export const DESC_ENDPOINT = 5;
export const DESC_INTERFACE_ASSOCIATION = 0x0b;
export const DESC_BOS = 0x0f;
export const DESC_SS_ENDPOINT_COMPANION = 0x30;
export const DESC_SSP_ISO_ENDPOINT_COMPANION = 0x31;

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
  /** Every descriptor of the alternate setting, its own first, as they came (up to the next interface's). */
  descriptors: Uint8Array;
};

/** An interface association (USB 2.0 IAD ECN): interfaces that make one function. */
export type Association = {
  first: number;
  count: number;
  class: number;
  subclass: number;
  protocol: number;
  nameIndex: number;
};

export type Configuration = {
  /** Its index (GET_DESCRIPTOR's), which isn't its value. */
  index: number;
  value: number;
  nameIndex: number;
  attributes: number;
  /** bMaxPower in milliamps (2 mA units, 8 mA at SuperSpeed). */
  maxPowerMa: number;
  /** Every interface and alternate setting, in order. */
  interfaces: Interface[];
  associations: Association[];
};

const u16 = (b: Uint8Array, off: number): number => b[off] | (b[off + 1] << 8);

export function parseDevice(b: Uint8Array): DeviceDescriptor {
  if (b.length < 18 || b[1] !== DESC_DEVICE)
    throw new Error(
      `not a device descriptor (${b.length} bytes, type ${b[1]})`,
    );
  if (b[17] === 0)
    throw new Error("its device descriptor has no configurations");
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

/** Endpoints an alternate setting may have, as an xHCI slot has room for (endpoint 0 aside). */
const MAX_ENDPOINTS = 30;

/**
 * The packet size an endpoint is used with: a bulk or control size rounds
 * down to one the speed allows, an interrupt or isochronous one is capped
 * at the speed's largest, and 0 reads as the largest, but an isochronous
 * 0: that marks the zero-bandwidth settings of USB 2.0 5.6.3, which take
 * no transfers.
 */
function packetSize(type: number, speed: UsbSpeed, mps: number): number {
  if (type === XFER_INTERRUPT) {
    const max = speed === "low" ? 8 : speed === "full" ? 64 : 1024;
    return mps === 0 || mps > max ? max : mps;
  }
  if (type === XFER_ISOCHRONOUS)
    return Math.min(mps, speed === "low" ? 0 : speed === "full" ? 1023 : 1024);
  if (speed === "full")
    return mps === 0 || mps >= 64 ? 64 : mps >= 32 ? 32 : mps >= 16 ? 16 : 8;
  if (type === XFER_BULK)
    return speed === "low" ? 8 : speed === "high" ? 512 : 1024;
  return speed === "low" ? 8 : isSuperSpeed(speed) ? 512 : 64;
}

const log2 = (n: number): number => 31 - Math.clz32(n);

/**
 * An endpoint's fields as a host uses them (USB 2.0 9.6.6, USB 3.2
 * 9.6.7-9.6.8): `raw` its descriptor, then its SuperSpeed companion and
 * SuperSpeedPlus isochronous companion if it has them.
 */
function endpointOf(
  raw: Uint8Array,
  companion: Uint8Array | null,
  sspCompanion: Uint8Array | null,
  speed: UsbSpeed,
): Endpoint {
  const wmps = u16(raw, 4);
  const type = raw[3] & 3;
  const maxPacket = packetSize(type, speed, wmps & 0x7ff);
  const periodic = type === XFER_INTERRUPT || type === XFER_ISOCHRONOUS;
  const ep: Endpoint = {
    address: raw[2],
    type,
    maxPacket,
    extraTransactions: (wmps >> 11) & 3,
    interval: raw[6],
    maxBurst: 0,
    maxStreams: 0,
    mult: 1,
    bytesPerInterval: 0,
    periodLog2: 0,
    extra: [],
  };
  if (isSuperSpeed(speed)) {
    if (companion !== null) {
      ep.maxBurst = Math.min(companion[2], 15);
      const attrs = companion[3];
      if (type === XFER_BULK) ep.maxStreams = Math.min(attrs & 0x1f, 16);
      else if (type === XFER_ISOCHRONOUS && (attrs & 0x80) === 0)
        ep.mult = (attrs & 3) + 1;
    }
    if (periodic)
      ep.bytesPerInterval =
        sspCompanion !== null
          ? sspCompanion[4] |
            (sspCompanion[5] << 8) |
            (sspCompanion[6] << 16) |
            (sspCompanion[7] * 16777216)
          : companion !== null
            ? u16(companion, 4)
            : maxPacket * (ep.maxBurst + 1) * ep.mult;
  } else if (speed === "high" && periodic) {
    ep.mult = Math.min(((wmps >> 11) & 3) + 1, 3);
    ep.bytesPerInterval = maxPacket * ep.mult;
  } else if (periodic) ep.bytesPerInterval = maxPacket;
  let b = raw[6];
  if (!periodic) {
    // High speed bulk and control OUT: the NAK rate (xHCI's only).
    if (speed === "high" && b !== 0) ep.periodLog2 = Math.min(log2(b), 15);
    return ep;
  }
  if (b === 0) b = 1;
  if (speed === "low" || speed === "full")
    // Interrupt: bInterval frames, rounded down to a power of two (xHCI 1.2 6.2.3.6); isochronous: 2^(bInterval-1) frames.
    ep.periodLog2 =
      type === XFER_INTERRUPT ? log2(b * 8) : Math.min(b, 16) - 1 + 3;
  // USB 2.0 Table 9-13 allows 1 to 16 here: more, as hubs' FFh (11.23.1), was most likely written for full speed, in frames.
  else if (speed === "high" && type === XFER_INTERRUPT && b > 16)
    ep.periodLog2 = log2(b * 8);
  else ep.periodLog2 = Math.min(b, 16) - 1;
  ep.periodLog2 = Math.min(ep.periodLog2, 15);
  return ep;
}

/**
 * A configuration descriptor and everything after it (wTotalLength bytes),
 * for a device at `speed`. What's malformed past the header ends it: what
 * came before is kept. An interface's setting listed twice is the first (what
 * follows the other goes with it), an endpoint two interfaces list the first
 * one's: two drivers on the same endpoints would take each other's data.
 */
export function parseConfiguration(
  b: Uint8Array,
  speed: UsbSpeed,
): Configuration {
  if (b.length < 9 || b[1] !== DESC_CONFIGURATION)
    throw new Error("not a configuration descriptor");
  const config: Configuration = {
    index: 0,
    value: b[5],
    nameIndex: b[6],
    attributes: b[7],
    maxPowerMa: b[8] * (isSuperSpeed(speed) ? 8 : 2),
    interfaces: [],
    associations: [],
  };
  // The descriptors, as they came.
  const all: Uint8Array[] = [];
  for (let off = b[0]; off + 2 <= b.length;) {
    const len = b[off];
    if (len < 2 || off + len > b.length) break;
    all.push(b.subarray(off, off + len));
    off += len;
  }
  let iface: Interface | null = null;
  let ifaceStart = 0;
  let ep: Endpoint | null = null;
  const seen = new Set<number>();
  /** The settings there were (number << 8 | alternate), and each endpoint's interface. */
  const settings = new Set<number>();
  const owners = new Map<number, number>();
  const close = (end: number): void => {
    if (iface !== null) iface.descriptors = b.slice(ifaceStart, end);
  };
  let at = b[0];
  for (let k = 0; k < all.length; k++) {
    const d = all[k];
    const type = d[1];
    if (type === DESC_INTERFACE && d.length >= 9) {
      close(at);
      iface = null;
      ep = null;
      const setting = (d[2] << 8) | d[3];
      if (settings.has(setting)) {
        at += d.length;
        continue;
      }
      settings.add(setting);
      iface = {
        number: d[2],
        alternate: d[3],
        class: d[5],
        subclass: d[6],
        protocol: d[7],
        nameIndex: d[8],
        endpoints: [],
        extra: [],
        descriptors: new Uint8Array(0),
      };
      ifaceStart = at;
      config.interfaces.push(iface);
      seen.clear();
    } else if (type === DESC_INTERFACE_ASSOCIATION && d.length >= 8) {
      config.associations.push({
        first: d[2],
        count: d[3],
        class: d[4],
        subclass: d[5],
        protocol: d[6],
        nameIndex: d[7],
      });
    } else if (type === DESC_ENDPOINT && d.length >= 7 && iface !== null) {
      ep = null;
      // Endpoint 0 isn't one an interface has, nor is an endpoint it has already, or another has.
      const addr = d[2] & 0x8f;
      if (
        (addr & 0xf) !== 0 &&
        !seen.has(addr) &&
        (owners.get(addr) ?? iface.number) === iface.number &&
        iface.endpoints.length < MAX_ENDPOINTS
      ) {
        const c = all[k + 1];
        const companion =
          c !== undefined &&
          c[1] === DESC_SS_ENDPOINT_COMPANION &&
          c.length >= 6
            ? c
            : null;
        const p = companion === null ? undefined : all[k + 2];
        const ssp =
          p !== undefined &&
          p[1] === DESC_SSP_ISO_ENDPOINT_COMPANION &&
          p.length >= 8
            ? p
            : null;
        ep = endpointOf(d, companion, ssp, speed);
        seen.add(addr);
        owners.set(addr, iface.number);
        iface.endpoints.push(ep);
      }
    } else if (
      type === DESC_SS_ENDPOINT_COMPANION ||
      type === DESC_SSP_ISO_ENDPOINT_COMPANION
    ) {
      // (Taken with the endpoint before it.)
    } else if (ep !== null) {
      ep.extra.push(d.slice());
    } else if (iface !== null) {
      iface.extra.push(d.slice());
    }
    at += d.length;
  }
  close(at);
  return config;
}

/**
 * A string descriptor's text (USB 2.0 9.6.7: UTF-16LE): up to a NUL, with
 * control characters (which could drive the terminal it's printed on) as
 * "?", a lone surrogate as U+FFFD, and the trailing spaces that pad it
 * gone; `swap` for a device whose units come byte-swapped. Null if it
 * isn't a string descriptor.
 */
export function parseString(b: Uint8Array, swap = false): string | null {
  if (b.length < 2 || b[0] < 2 || b[1] !== DESC_STRING) return null;
  const units = (Math.min(b[0], b.length) - 2) >> 1;
  let s = "";
  for (let i = 0; i < units; i++) {
    let c = u16(b, 2 + 2 * i);
    if (swap) c = ((c & 0xff) << 8) | (c >> 8);
    if (c >= 0xd800 && c < 0xdc00 && i + 1 < units) {
      let lo = u16(b, 4 + 2 * i);
      if (swap) lo = ((lo & 0xff) << 8) | (lo >> 8);
      if (lo >= 0xdc00 && lo < 0xe000) {
        s += String.fromCharCode(c, lo);
        i++;
        continue;
      }
    }
    if (c >= 0xd800 && c < 0xe000) c = 0xfffd;
    if (c === 0) break;
    if (c < 0x20 || (c >= 0x7f && c < 0xa0)) c = 0x3f;
    s += String.fromCharCode(c);
  }
  return s.replace(/ +$/, "");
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
