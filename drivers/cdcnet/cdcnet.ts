// USB network adapters of the Communications class: CDC's Ethernet Control
// Model (CDC ECM 1.2) and Network Control Model (CDC NCM 1.0 Errata 1), and
// what they share with RNDIS's (rndis.ts). A function is two interfaces: a
// control interface, which the driver matches and which has the
// notification endpoint, and a data interface, with a bulk endpoint each
// way, which a union functional descriptor (CDC 1.2 5.2.3.2) or an
// interface association names, and which the driver takes too.
//
// Starting, the data interface is put in a setting with its endpoints (its
// default setting has none, and selecting that resets the function's
// network state: CDC ECM 3.3), after what goes before it:
// - the MAC address is iMACAddress's string (CDC ECM 5.4: 12 hex digits);
//   a function without a usable one gets one made up (locally
//   administered), which it's told where it can be (NCM's SET_NET_ADDRESS),
//   and else filters nothing out (promiscuous);
// - NCM: GET_NTB_PARAMETERS says how big NTBs may be each way and how
//   datagrams are aligned in them; NTB-16 is chosen (every function has
//   it), what comes in capped at 16 KiB (SET_NTB_INPUT_SIZE), the largest
//   datagram read (GET_MAX_DATAGRAM_SIZE).
// Then SET_ETHERNET_PACKET_FILTER asks for what the stack takes: frames to
// its address, broadcasts and multicasts.
//
// Frames go as transfers on the bulk pipes, several queued each way, and
// frames waiting their turn are bounded: ECM's a frame a transfer, ended by
// a short packet (one too long for that is dropped, all of it); NCM's NTBs
// (CDC NCM 3), a header and a table of the datagrams in them, as many as
// queued up while the transfers before were under way. What comes in is
// checked before it's used: an NTB's offsets and lengths lie within it and
// add up to no more than it holds, and no table is read twice; frames are
// an Ethernet frame's size. The link is what NETWORK_CONNECTION and
// CONNECTION_SPEED_CHANGE notifications say (CDC 1.2 6.3), each of which
// may be spread over transfers; a function that says nothing within a
// second is taken to be connected.
//
// Adapters that don't do as they should are known by their IDs (QUIRKS,
// and the usbnet.quirks= boot option: "22b8:600c:nounion+crc"): nounion
// (one interface has the control and the data, and no union descriptor),
// crc (frames carry their Ethernet CRC, both ways), norndis (its RNDIS
// function doesn't work: the RNDIS driver leaves it). Huawei's NCM
// functions under vendor-specific codes are taken as NCM, or as ECM if
// they have no NTB parameters.
//
// The NCM parameters' checks and fallbacks are derived from OpenBSD's
// (ISC: kernel/src/usb/NOTICES.md), the quirks' device names from FreeBSD's
// (BSD-2-Clause: kernel/src/usb/NOTICES.md).
import { print } from "jsos:intrinsics";
import { claim, unbind } from "@/hw/device";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { sleep, timer } from "@/hw/wait";
import { addNic, formatMac, removeNic } from "@/net/nic";
import type { Nic } from "@/net/nic";
import { RECIPIENT_INTERFACE, TYPE_CLASS } from "@/usb/core";
import type { UsbDevice } from "@/usb/core";
import type { Interface } from "@/usb/descriptors";
import { HALTS, UsbError, XFER_BULK, XFER_INTERRUPT } from "@/usb/hcd";
import { quirksOf } from "@/usb/quirks";

export const CLASS_COMM = 0x02;
const CLASS_VENDOR = 0xff;
const SUBCLASS_ECM = 0x06;
const SUBCLASS_MDLM = 0x0a;
const SUBCLASS_NCM = 0x0d;
const VENDOR_HUAWEI = 0x12d1;

/** CDC 1.2 5.2.3: class-specific interface descriptors, and the subtypes of those used here. */
const CS_INTERFACE = 0x24;
export const FD_CALL_MANAGEMENT = 0x01;
export const FD_UNION = 0x06;
const FD_ETHERNET = 0x0f;
const FD_NCM = 0x1a;

// Requests (CDC ECM 6.2, CDC NCM 6.2).
const SET_ETHERNET_PACKET_FILTER = 0x43;
const GET_NTB_PARAMETERS = 0x80;
const SET_NET_ADDRESS = 0x82;
const SET_NTB_FORMAT = 0x84;
const SET_NTB_INPUT_SIZE = 0x86;
const GET_MAX_DATAGRAM_SIZE = 0x87;
/** SET_ETHERNET_PACKET_FILTER's bits (CDC ECM Table 8). */
const FILTER_PROMISCUOUS = 0x01;
const FILTER_ALL_MULTICAST = 0x02;
const FILTER_DIRECTED = 0x04;
const FILTER_BROADCAST = 0x08;
// bmNetworkCapabilities (CDC NCM Table 5-2), and bmNtbFormatsSupported's NTB-32.
const NCM_FILTER = 0x01;
const NCM_NET_ADDRESS = 0x02;
const NCM_MAX_DATAGRAM = 0x08;
const NTB32_SUPPORTED = 0x02;

// Notifications (CDC 1.2 6.3): an 8-byte header, then wLength bytes.
const NOTIFICATION = 0xa1;
const NETWORK_CONNECTION = 0x00;
const CONNECTION_SPEED_CHANGE = 0x2a;
/** The longest notification kept (a longer one is skipped). */
const NOTIFICATION_MAX = 128;

export const ETH_HEADER = 14;
const ETH_CRC = 4;
/** What a frame may be longer by, whether its function counts it or not: an 802.1Q tag. */
const VLAN_TAG = 4;
/** An Ethernet frame without its CRC, as the stack's MTU of 1500 makes it. */
export const ETH_FRAME = 1514;
/** The biggest frame (or ECM segment) taken from a device's descriptors. */
const FRAME_LIMIT = 16384;

/** Transfers kept queued each way, ECM's and NCM's. */
const ECM_DEPTH = 8;
const NCM_DEPTH = 2;
/** Frames waiting for a transfer, at most. */
const BACKLOG = 64;
/** A transfer out that takes longer is called off (the device stopped taking them). */
const TX_MS = 5000;
/** Failed transfers in a row on a pipe before it's given up on. */
const MAX_ERRORS = 50;
/** Before a pipe that failed is used again (ms). */
const RETRY_MS = 20;
/** Before reading again when there was no memory for a read's buffer: this long, longer each time, up to the most (ms). */
const SHORTAGE_MS = 100;
const SHORTAGE_MAX_MS = 1000;
/** How long a function's first NETWORK_CONNECTION is waited for before it's taken to be connected (ms). */
const LINK_WAIT_MS = 1000;

// NCM (CDC NCM 3, 6.2.1).
const NTB_PARAMETERS = 28;
/** What's asked for of NTBs coming in, and taken of those going out, at most. */
const NTB_SIZE = 16384;
const NTB16_MAX = 65535;
const NTB_MIN = 64;
/** Datagrams in an NTB going out, at most. */
const NTB_DATAGRAMS = 32;
/** Datagram tables followed in an NTB coming in, at most (they're chained). */
const NTB_TABLES = 8;

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

const view = (b: Uint8Array): DataView =>
  new DataView(b.buffer, b.byteOffset, b.length);

const alignUp = (n: number, to: number): number => Math.ceil(n / to) * to;

const powerOfTwo = (n: number): boolean => n > 0 && (n & (n - 1)) === 0;

// ---------------------------------------------------------------- quirks

/** What's off about a network adapter (the usbnet.quirks= boot option adds to the table). */
export type NetQuirk =
  /** One interface has its control and its data, without a union descriptor. */
  | "nounion"
  /** Its frames carry their Ethernet CRC, both ways. */
  | "crc"
  /** Its RNDIS function doesn't work (it has an ECM one besides). */
  | "norndis";

const NET_QUIRK_NAMES: readonly NetQuirk[] = ["nounion", "crc", "norndis"];

const QUIRKS: Readonly<Record<string, readonly NetQuirk[]>> = {
  "0402:5632": ["nounion"], // Acer Labs M5632
  "0bb2:6098": ["nounion"], // Ambit NTL 250
  "049f:505a": ["nounion"], // Compaq iPAQ Linux
  "0e7e:1001": ["nounion"], // G.Mate YP3X00
  "22b8:600c": ["nounion", "crc"], // Motorola USBLAN
  "22b8:6027": ["nounion", "crc"], // Motorola USBLAN2
  "067b:2501": ["nounion"], // Prolific PL2501
  "04dd:8004": ["crc"], // Sharp SL-5500
  "04dd:8005": ["nounion", "crc"], // Sharp SL-A300
  "04dd:8006": ["nounion", "crc"], // Sharp SL-5600
  "04dd:8007": ["nounion", "crc"], // Sharp SL-C700
  "04dd:9031": ["nounion", "crc"], // Sharp SL-C750
  "0430:a4a2": ["norndis"], // Fujitsu virtual Ethernet
};

/** What's off about `usb`, as a network adapter. */
export function netQuirks(usb: UsbDevice): Set<NetQuirk> {
  const d = usb.descriptor;
  if (d === null) return new Set();
  return quirksOf(
    QUIRKS,
    NET_QUIRK_NAMES,
    "usbnet.quirks",
    d.vendor,
    d.product,
    d.release,
  );
}

/** The adapters the table knows of, as matches: their interfaces may be of any class. */
function quirkMatches(): { usb: { vendor: number; product: number } }[] {
  return Object.entries(QUIRKS)
    .filter(([, q]) => q.includes("nounion") || q.includes("crc"))
    .map(([id]) => ({
      usb: {
        vendor: parseInt(id.slice(0, 4), 16),
        product: parseInt(id.slice(5, 9), 16),
      },
    }));
}

// ---------------------------------------------------------------- descriptors

/** The descriptors in `raw`, one after another, up to one that's malformed. */
function* descriptorsIn(raw: Uint8Array): Generator<Uint8Array> {
  for (let off = 0; off + 2 <= raw.length;) {
    const len = raw[off];
    if (len < 2 || off + len > raw.length) return;
    yield raw.subarray(off, off + len);
    off += len;
  }
}

/** The first CDC functional descriptor of `subtype` at least `length` bytes long in `raw`. */
function functionalIn(
  raw: Uint8Array,
  subtype: number,
  length: number,
): Uint8Array | null {
  for (const d of descriptorsIn(raw))
    if (d[1] === CS_INTERFACE && d.length >= length && d[2] === subtype)
      return d;
  return null;
}

/** An interface's functional descriptor of `subtype` (CDC 1.2 5.2.3), wherever among its descriptors it is. */
export function functional(
  iface: Interface,
  subtype: number,
  length: number,
): Uint8Array | null {
  return functionalIn(iface.descriptors, subtype, length);
}

/** An interface's settings, in the configuration `usb` is in. */
function settingsOf(usb: UsbDevice, number: number): Interface[] {
  return usb.configuration?.interfaces.filter((i) => i.number === number) ?? [];
}

/** A setting's bulk endpoints, IN and OUT, if it has both (CDC ECM 3.3, CDC NCM 5.3). */
function bulkPair(
  iface: Interface,
): { in: number; out: number; packet: number } | null {
  const bulk = (dir: number) =>
    iface.endpoints.find(
      (e) => e.type === XFER_BULK && (e.address & 0x80) === dir,
    );
  const i = bulk(0x80);
  const o = bulk(0);
  return i === undefined || o === undefined
    ? null
    : { in: i.address, out: o.address, packet: i.maxPacket };
}

/** The first setting of interface `number` that has both bulk endpoints. */
export function dataSetting(usb: UsbDevice, number: number): Interface | null {
  return settingsOf(usb, number).find((s) => bulkPair(s) !== null) ?? null;
}

/** A setting's interrupt IN endpoint, for notifications. */
function notificationsOf(
  iface: Interface,
): { endpoint: number; size: number } | null {
  const e = iface.endpoints.find(
    (x) => x.type === XFER_INTERRUPT && (x.address & 0x80) !== 0,
  );
  return e === undefined
    ? null
    : { endpoint: e.address, size: Math.max(8, Math.min(e.maxPacket, 64)) };
}

/** Whether a MAC address is a station's: unicast, and not all zeros. */
export const usableMac = (mac: Uint8Array): boolean =>
  mac.length === 6 && (mac[0] & 1) === 0 && mac.some((b) => b !== 0);

/** iMACAddress's text as an address (12 hex digits, the first byte's high nibble first: CDC ECM 5.4), if it's a usable one. */
export function parseMac(s: string): Uint8Array | null {
  if (!/^[0-9a-fA-F]{12}$/.test(s)) return null;
  const mac = new Uint8Array(6);
  for (let i = 0; i < 6; i++) mac[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return usableMac(mac) ? mac : null;
}

/** A MAC address of our own: locally administered, unicast. */
function madeUpMac(): Uint8Array {
  const mac = new Uint8Array(6);
  crypto.getRandomValues(mac);
  mac[0] = (mac[0] & 0xfc) | 0x02;
  return mac;
}

/** "100 Mb/s", for a link's speed (bits a second); "" if it's not known. */
function speedOf(down: number, up: number): string {
  const rate = (bps: number): string =>
    bps >= 1e9 && bps % 1e8 === 0
      ? `${bps / 1e9} Gb/s`
      : bps >= 1e6
        ? `${Math.round(bps / 1e6)} Mb/s`
        : `${Math.round(bps / 1e3)} kb/s`;
  if (down === 0 && up === 0) return "";
  if (down === up || up === 0) return rate(down);
  if (down === 0) return rate(up);
  return `${rate(down)} down, ${rate(up)} up`;
}

// ---------------------------------------------------------------- the CRC

let crcTable: Uint32Array | null = null;

/** IEEE 802.3's CRC-32 of `b` (reflected, preset to all ones, complemented). */
function crc32(b: Uint8Array, length = b.length): number {
  let t = crcTable;
  if (t === null) {
    t = crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < length; i++) c = t[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------- NTBs

/** NTB-16's and NTB-32's layouts (CDC NCM 3.2, 3.3): their signatures, their headers' and datagram tables' sizes, and how wide their fields are. */
type NtbFormat = {
  name: string;
  /** The header's signature and length. */
  nth: number;
  nthLength: number;
  /** A datagram table's signatures (without CRCs, with), its header's length, an entry's. */
  ndp: number;
  ndpCrc: number;
  ndpHeader: number;
  entry: number;
  /** Its fields are 32 bits wide. */
  wide: boolean;
};

const NTB16: NtbFormat = {
  name: "NTB-16",
  nth: 0x484d434e, // "NCMH"
  nthLength: 12,
  ndp: 0x304d434e, // "NCM0"
  ndpCrc: 0x314d434e, // "NCM1"
  ndpHeader: 8,
  entry: 4,
  wide: false,
};

const NTB32: NtbFormat = {
  name: "NTB-32",
  nth: 0x686d636e, // "ncmh"
  nthLength: 16,
  ndp: 0x306d636e, // "ncm0"
  ndpCrc: 0x316d636e, // "ncm1"
  ndpHeader: 16,
  entry: 8,
  wide: true,
};

/** How NTBs going out are made: their format, how big they may be, and how datagrams are aligned in them (CDC NCM Table 6-3). */
type NtbOut = {
  format: NtbFormat;
  /** What's made at most, and what the function takes at most (an NTB of just that size ends without a short packet). */
  size: number;
  max: number;
  /** Each datagram's payload (after its Ethernet header) at an offset that's `remainder` modulo `divisor`. */
  divisor: number;
  remainder: number;
  /** The datagram table's alignment. */
  align: number;
  /** Datagrams in one, at most. */
  datagrams: number;
};

/**
 * The frames in an NTB (CDC NCM 3), either format, each a copy: those of
 * every datagram table chained from the header, up to each table's first
 * null entry. What isn't within the block, a datagram shorter than an
 * Ethernet header or longer than `largest` (both without a CRC, which is
 * dropped), is left out; so is the rest once the datagrams add up to more
 * than the block holds (they overlap).
 */
export function parseNtb(b: Uint8Array, largest: number): Uint8Array[] {
  if (b.length < 4) return [];
  const v = view(b);
  const sig = v.getUint32(0, true);
  const f = sig === NTB16.nth ? NTB16 : sig === NTB32.nth ? NTB32 : null;
  if (f === null || b.length < f.nthLength) return [];
  const field = (at: number): number =>
    f.wide ? v.getUint32(at, true) : v.getUint16(at, true);
  // wBlockLength 0: a short packet ended it.
  let block = field(8);
  if (block === 0) block = b.length;
  if (block > b.length || block < f.nthLength) return [];
  const frames: Uint8Array[] = [];
  let taken = 0;
  let ndp = field(f.wide ? 12 : 10);
  const seen: number[] = [];
  while (seen.length < NTB_TABLES && ndp !== 0 && !seen.includes(ndp)) {
    seen.push(ndp);
    if (ndp < f.nthLength || ndp % 4 !== 0 || ndp + f.ndpHeader > block) break;
    const s = v.getUint32(ndp, true);
    const crc = s === f.ndp ? 0 : s === f.ndpCrc ? ETH_CRC : -1;
    if (crc < 0) break;
    // At least one entry and the null one.
    const length = v.getUint16(ndp + 4, true);
    if (length < f.ndpHeader + 2 * f.entry || length > block - ndp) break;
    for (
      let at = ndp + f.ndpHeader;
      at + f.entry <= ndp + length;
      at += f.entry
    ) {
      const index = field(at);
      const len = field(at + f.entry / 2);
      // The first null entry ends the table (CDC NCM 3.7).
      if (index === 0 || len === 0) break;
      if (index < f.nthLength || index > block || len > block - index) continue;
      if (len < ETH_HEADER + crc || len - crc > largest) continue;
      taken += len;
      if (taken > block) return frames;
      frames.push(b.slice(index, index + len - crc));
    }
    ndp = f.wide ? v.getUint32(ndp + 8, true) : v.getUint16(ndp + 6, true);
  }
  return frames;
}

/** Where a datagram after `off` goes: its payload's offset `remainder` modulo `divisor` (CDC NCM 3.3.4). */
function datagramAt(off: number, o: NtbOut): number {
  return (
    off +
    ((o.remainder - ((off + ETH_HEADER) % o.divisor) + o.divisor) % o.divisor)
  );
}

/**
 * An NTB (CDC NCM 3) of the frames at the front of `queue`, as many as fit
 * and `o` allows, which are taken off it: the header, the datagrams where
 * their alignment puts them, then their table, ended by a null entry. Null
 * (nothing taken) if even the first doesn't fit.
 */
export function packNtb(
  queue: Uint8Array[],
  o: NtbOut,
  sequence: number,
): Uint8Array | null {
  const f = o.format;
  const at: number[] = [];
  let end = f.nthLength;
  while (at.length < queue.length && at.length < o.datagrams) {
    const start = datagramAt(end, o);
    const next = start + queue[at.length].length;
    // The table after it: an entry each, and the null one.
    if (
      alignUp(next, o.align) + f.ndpHeader + f.entry * (at.length + 2) >
      o.size
    )
      break;
    at.push(start);
    end = next;
  }
  if (at.length === 0) return null;
  const ndp = alignUp(end, o.align);
  const ndpLength = f.ndpHeader + f.entry * (at.length + 1);
  const b = new Uint8Array(ndp + ndpLength);
  const v = view(b);
  const field = (off: number, value: number): void => {
    if (f.wide) v.setUint32(off, value, true);
    else v.setUint16(off, value, true);
  };
  const frames = queue.splice(0, at.length);
  v.setUint32(0, f.nth, true);
  v.setUint16(4, f.nthLength, true);
  v.setUint16(6, sequence & 0xffff, true);
  field(8, b.length);
  field(f.wide ? 12 : 10, ndp);
  v.setUint32(ndp, f.ndp, true);
  v.setUint16(ndp + 4, ndpLength, true);
  for (let i = 0; i < frames.length; i++) {
    b.set(frames[i], at[i]);
    const e = ndp + f.ndpHeader + i * f.entry;
    field(e, at[i]);
    field(e + f.entry / 2, frames[i].length);
  }
  return b;
}

/**
 * GET_NTB_PARAMETERS' answer (CDC NCM Table 6-3), as NTBs going out are
 * made with it: alignments that aren't powers of two of at least 4 (or
 * leave no room) are taken as 4, a remainder past its divisor as 0, more
 * than 32 datagrams (or no limit) as 32. Null if NTBs either way are too
 * small, or one going out has no room for a frame. For NTB-16.
 */
function ntbParameters(
  b: Uint8Array,
): { out: NtbOut; inMax: number; formats: number } | null {
  if (b.length < NTB_PARAMETERS) return null;
  const v = view(b);
  const inMax = v.getUint32(4, true);
  const outMax = v.getUint32(16, true);
  if (inMax < NTB_MIN || outMax < NTB_MIN) return null;
  const size = Math.min(outMax, NTB_SIZE, NTB16_MAX);
  let divisor = v.getUint16(20, true);
  let remainder = v.getUint16(22, true);
  let align = v.getUint16(24, true);
  let datagrams = v.getUint16(26, true);
  if (!powerOfTwo(align) || align < 4 || align >= size) align = 4;
  if (!powerOfTwo(divisor) || divisor < 4 || divisor >= size) divisor = 4;
  if (remainder >= divisor) remainder = 0;
  if (datagrams === 0 || datagrams > NTB_DATAGRAMS) datagrams = NTB_DATAGRAMS;
  const out: NtbOut = {
    format: NTB16,
    size,
    max: outMax,
    divisor,
    remainder,
    align,
    datagrams,
  };
  return roomFor(out) < 60
    ? null
    : { out, inMax, formats: v.getUint16(2, true) };
}

/** The biggest frame an NTB going out has room for, whatever the alignment. */
function roomFor(o: NtbOut): number {
  const f = o.format;
  return (
    o.size -
    (f.nthLength + (o.divisor - 1) + (o.align - 1) + f.ndpHeader + 2 * f.entry)
  );
}

// ---------------------------------------------------------------- notifications

/**
 * Notifications as they come (CDC 1.2 6.3): an 8-byte header, then wLength
 * bytes. One may be spread over transfers, and a transfer may have several;
 * a short transfer ends what's partial. One longer than NOTIFICATION_MAX is
 * skipped.
 */
class Notifications {
  private held = new Uint8Array(0);
  /** What's left of one being skipped. */
  private skip = 0;

  constructor(private readonly take: (n: Uint8Array) => void) {}

  /** A transfer from the endpoint; `short`: less came than was asked for. */
  input(data: Uint8Array, short: boolean): void {
    let d = data;
    if (this.skip > 0) {
      const n = Math.min(this.skip, d.length);
      this.skip -= n;
      d = d.subarray(n);
    }
    let buf = d;
    if (this.held.length > 0) {
      buf = new Uint8Array(this.held.length + d.length);
      buf.set(this.held);
      buf.set(d, this.held.length);
    }
    while (buf.length >= 8) {
      const total = 8 + (buf[6] | (buf[7] << 8));
      if (total > NOTIFICATION_MAX) {
        this.skip = Math.max(0, total - buf.length);
        buf = buf.subarray(Math.min(total, buf.length));
        continue;
      }
      if (buf.length < total) break;
      this.take(buf.subarray(0, total));
      buf = buf.subarray(total);
    }
    this.held = short ? new Uint8Array(0) : buf.slice();
    if (short) this.skip = 0;
  }
}

// ---------------------------------------------------------------- the function

type Got = { data: Uint8Array } | { error: unknown };

const settle = (p: Promise<Uint8Array>): Promise<Got> =>
  p.then(
    (data) => ({ data }),
    (error: unknown) => ({ error }),
  );

/**
 * A USB network function, whatever its protocol: its interfaces, the bulk
 * pipes (transfers queued each way), the notifications, and the Nic. What
 * a protocol has of its own (starting the function, what frames go in and
 * come out in, what notifications say) is a subclass's.
 */
export abstract class UsbNet {
  nic: Nic | null = null;
  problem: string | null = null;
  stopped = false;
  /** What it takes of the data interface's node, which isn't probed (null: it's the control interface's). */
  readonly dataInstance: DriverInstance;
  protected mac: Uint8Array = new Uint8Array(6);
  /** The biggest frame (no CRC) that goes out, and that's taken in. */
  protected txLimit = ETH_FRAME;
  protected rxLimit = ETH_FRAME + VLAN_TAG;
  /** Transfers queued in and out, at most, and how big each one in is. */
  protected rxDepth = ECM_DEPTH;
  protected txDepth = ECM_DEPTH;
  protected rxSize = ETH_FRAME;
  /** The bulk pipes, once the data interface's setting with them is chosen. */
  protected pipes: { in: number; out: number; packet: number } | null = null;
  /** The notification endpoint, and how much is asked of it a transfer. */
  protected notify: { endpoint: number; size: number } | null;
  /** The link, and its speeds each way (bits a second, 0: not known). */
  protected up = false;
  private downlink = 0;
  private uplink = 0;
  private readonly backlog: Uint8Array[] = [];
  private sending = 0;
  private clearing = false;

  constructor(
    /** The driver's name, for messages. */
    protected readonly driver: string,
    protected readonly dev: Device,
    protected readonly usb: UsbDevice,
    protected readonly control: Interface,
    /** The data interface (its setting now), and its node if it isn't `dev`. */
    protected data: Interface,
    readonly dataNode: Device | null,
    /** "CDC ECM", "CDC NCM", "RNDIS". */
    protected kind: string,
  ) {
    this.notify = notificationsOf(control);
    this.dataInstance = {
      status: () => `data interface of ${dev.name}`,
      remove: () => this.stop(),
    };
  }

  /** The function started (what its protocol asks for), its Nic added, and frames and notifications taken from then on. */
  async start(): Promise<void> {
    await this.setUp();
    if (this.stopped) return;
    const nic = addNic(this.dev, {
      mac: this.mac,
      mtu: Math.min(1500, this.txLimit - ETH_HEADER),
      transmit: (frame) => this.transmit(frame),
      describe: () => `${this.usb.title} (USB, ${this.kind})`,
    });
    // (While addNic waits for agent 0, agent 0 may have the device removed.)
    if (this.stopped) {
      removeNic(nic);
      return;
    }
    this.nic = nic;
    nic.setLink(this.up, speedOf(this.downlink, this.uplink));
    print(
      `${this.driver} ${this.dev.name}: ${nic.name}, ${this.kind}, ${formatMac(this.mac)}`,
    );
    void this.receive().catch((e: unknown) => this.pipeFailed("receiving", e));
    if (this.notify !== null)
      void this.listen().catch((e: unknown) =>
        this.pipeFailed("its notifications", e),
      );
    this.running();
  }

  /** What the protocol does to start the function: the data interface's setting chosen (useData), the MAC address and limits known. */
  protected abstract setUp(): Promise<void>;
  /** After the Nic is added: what goes on besides frames (ECM's wait for the link, RNDIS's keepalives). */
  protected running(): void {}
  /** A transfer that came in: its frames go to deliver(). */
  protected abstract unwrap(data: Uint8Array): void;
  /** The next transfer out, of frames taken off the front of `queue`: null if the first can't go (it's dropped). */
  protected abstract wrap(
    queue: Uint8Array[],
  ): { data: Uint8Array; zeroPacket: boolean } | null;
  /** A transfer from the notification endpoint; `short`: less came than was asked. */
  protected abstract notified(data: Uint8Array, short: boolean): void;
  /** Stopping: what the protocol lets go of besides. */
  protected halted(): void {}
  /** ", 3 malformed packets": what status() says besides. */
  protected details(): string {
    return "";
  }

  /** A class request to the control interface, IN or OUT. */
  protected classIn(
    request: number,
    value: number,
    length: number,
  ): Promise<Uint8Array> {
    return this.usb.controlIn(
      TYPE_CLASS | RECIPIENT_INTERFACE,
      request,
      value,
      this.control.number,
      length,
    );
  }

  protected classOut(
    request: number,
    value: number,
    data?: Uint8Array,
  ): Promise<void> {
    return this.usb.controlOut(
      TYPE_CLASS | RECIPIENT_INTERFACE,
      request,
      value,
      this.control.number,
      data,
    );
  }

  /** Whether a request the function may refuse went through: false if it failed, unless it's gone (that's thrown). */
  protected async tried(request: Promise<unknown>): Promise<boolean> {
    try {
      await request;
      return true;
    } catch (e) {
      if (e instanceof UsbError && e.status !== "gone" && !this.usb.gone)
        return false;
      throw e;
    }
  }

  /** Puts the data interface in `setting` (if it isn't in it), whose bulk pipes are used from then on. */
  protected async useData(setting: Interface): Promise<void> {
    if (this.usb.alternates.get(setting.number) !== setting.alternate)
      this.data = await this.usb.setInterface(
        setting.number,
        setting.alternate,
      );
    else this.data = setting;
    this.pipes = bulkPair(this.data);
    if (this.pipes === null)
      throw new Error("its data interface has no bulk endpoints");
  }

  /** The link went up or down, at these speeds (bits a second, each way) if they're known. */
  protected setLink(up: boolean, downlink?: number, uplink?: number): void {
    this.up = up;
    if (downlink !== undefined) this.downlink = downlink;
    if (uplink !== undefined) this.uplink = uplink;
    this.nic?.setLink(up, speedOf(this.downlink, this.uplink));
  }

  /** A frame that came in, if it's an Ethernet frame of a size that's taken. */
  protected deliver(frame: Uint8Array): void {
    const nic = this.nic;
    if (nic === null) return;
    if (frame.length < ETH_HEADER || frame.length > this.rxLimit)
      nic.droppedByCard(1);
    else nic.received(frame);
  }

  /** A frame from the stack (no FCS): queued, unless too many are. */
  private transmit(frame: Uint8Array): boolean {
    if (this.stopped || this.backlog.length >= BACKLOG) return false;
    this.backlog.push(frame);
    this.pump();
    return true;
  }

  /** Transfers out of what's queued, while there's room for them. */
  private pump(): void {
    const pipes = this.pipes;
    if (pipes === null) return;
    while (
      !this.stopped &&
      !this.clearing &&
      this.sending < this.txDepth &&
      this.backlog.length > 0
    ) {
      const t = this.wrap(this.backlog);
      if (t === null) {
        this.backlog.shift();
        continue;
      }
      this.sending++;
      void this.usb
        .transfer(pipes.out, t.data, { zeroPacket: t.zeroPacket, ms: TX_MS })
        .then(
          () => {
            this.sending--;
            this.pump();
          },
          (e: unknown) => {
            this.sending--;
            this.sendFailed(e, pipes.out);
          },
        );
    }
  }

  /** A transfer out failed: its frames are lost; if it halted the pipe, that's cleared before anything else goes. */
  private sendFailed(e: unknown, endpoint: number): void {
    if (this.stopped) return;
    if (!(e instanceof UsbError && HALTS.has(e.status))) {
      this.pump();
      return;
    }
    if (this.clearing) return;
    this.clearing = true;
    void this.usb
      .clearHalt(endpoint)
      .catch(() => {})
      .then(() => {
        this.clearing = false;
        this.pump();
      });
  }

  /**
   * The bulk IN pipe, rxDepth transfers queued on it all along, each
   * unwrapped as it comes (in order). A failure fails what was queued
   * after it, and is cleared, after a pause if it's no stall; after
   * MAX_ERRORS in a row the pipe is given up on. What isn't the pipe's (no
   * memory for a buffer) passes: it's tried again for as long as it takes.
   */
  private async receive(): Promise<void> {
    const pipes = this.pipes;
    if (pipes === null) return;
    let errors = 0;
    let shortages = 0;
    while (!this.stopped) {
      const queue: Promise<Got>[] = [];
      while (queue.length < this.rxDepth)
        queue.push(settle(this.usb.transfer(pipes.in, this.rxSize)));
      let failure: unknown = null;
      while (failure === null) {
        const got = await queue.shift()!;
        if (this.stopped) break;
        if ("error" in got) failure = got.error;
        else {
          errors = shortages = 0;
          queue.push(settle(this.usb.transfer(pipes.in, this.rxSize)));
          this.unwrap(got.data);
        }
      }
      // What was queued after it fails too; what came before that is taken.
      for (const p of queue) {
        const got = await p;
        if ("data" in got && !this.stopped) this.unwrap(got.data);
      }
      if (
        this.stopped ||
        this.usb.gone ||
        (failure instanceof UsbError &&
          (failure.status === "gone" || failure.status === "cancelled"))
      )
        return;
      if (!(failure instanceof UsbError)) {
        if (++shortages === 1)
          print(
            `${this.driver} ${this.dev.name}: receiving: ${message(failure)}; trying on`,
          );
        await sleep(Math.min(SHORTAGE_MS * shortages, SHORTAGE_MAX_MS));
        continue;
      }
      if (++errors > MAX_ERRORS)
        throw new Error(`${failure.message}, ${MAX_ERRORS} times in a row`);
      try {
        if (failure.status !== "stall") await sleep(RETRY_MS);
        await this.usb.clearHalt(pipes.in);
      } catch {
        if (this.stopped || this.usb.gone) return;
      }
    }
  }

  /** The notification endpoint, read for as long as it's there. */
  private async listen(): Promise<void> {
    const n = this.notify;
    if (n === null) return;
    for await (const d of this.usb.interruptIn(n.endpoint, n.size, {
      errors: MAX_ERRORS,
    })) {
      if (this.stopped) return;
      this.notified(d, d.length < n.size);
    }
  }

  private pipeFailed(what: string, e: unknown): void {
    if (this.stopped) return;
    print(`${this.driver} ${this.dev.name}: ${what}: ${message(e)}; given up`);
  }

  /** Starting failed: why is its problem, and it stops. */
  fail(e: unknown): void {
    if (this.stopped) return;
    this.problem = `${this.driver}: ${message(e)}`;
    this.dev.problem = this.problem;
    print(`${this.driver} ${this.dev.name}: ${message(e)}`);
    this.stop();
  }

  /** It goes (unplugged, unbound, failed): the Nic first, what's under way called off, the data interface back in its default setting and let go of. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.nic !== null) removeNic(this.nic);
    this.nic = null;
    this.backlog.length = 0;
    this.halted();
    const pipes = this.pipes;
    for (const ep of [pipes?.in, pipes?.out, this.notify?.endpoint])
      if (ep !== undefined) void this.usb.cancel(ep).catch(() => {});
    const n = this.data.number;
    if (
      !this.usb.gone &&
      n !== this.control.number &&
      (this.usb.alternates.get(n) ?? 0) !== 0 &&
      settingsOf(this.usb, n).some((s) => s.alternate === 0)
    )
      void this.usb.setInterface(n, 0).catch(() => {});
    const d = this.dataNode;
    if (d !== null && d.instance === this.dataInstance) unbind(d);
  }

  status(): string {
    if (this.problem !== null) return this.problem;
    const nic = this.nic;
    if (nic === null) return this.stopped ? "stopped" : "starting";
    return `${nic.name}, ${this.kind}, link ${nic.link ? nic.speed || "up" : "down"}${this.details()}`;
  }
}

/**
 * The instance of a driver that has `net`: the data interface taken first
 * (null, and nothing started, if another driver has it), then started.
 */
export function bindNet(driver: Driver, net: UsbNet): DriverInstance | null {
  const dataNode = net.dataNode;
  if (dataNode !== null && !claim(dataNode, driver, net.dataInstance))
    return null;
  const ready = net.start().catch((e: unknown) => net.fail(e));
  return { status: () => net.status(), remove: () => net.stop(), ready };
}

// ---------------------------------------------------------------- ECM and NCM

/** Huawei's NCM functions under vendor-specific codes: subclass and protocol. */
const HUAWEI_NCM: readonly [number, number][] = [
  [0x02, 0x16],
  [0x02, 0x46],
  [0x02, 0x76],
  [0x03, 0x16],
];

type CdcKind = "CDC ECM" | "CDC NCM";

class CdcNet extends UsbNet {
  /** NCM's NTBs going out (null: ECM's frames). */
  private ntb: NtbOut | null = null;
  private sequence = 0;
  /** NCM's bmNetworkCapabilities. */
  private caps = 0;
  /** The device knows the MAC address (else it's asked for every frame). */
  private known = true;
  /** ECM: what comes is the rest of a frame too long for a transfer. */
  private skipping = false;
  /** A NETWORK_CONNECTION came. */
  private heard = false;
  private linkWait: { cancel(): void } | null = null;
  private readonly notifications = new Notifications((n) =>
    this.notification(n),
  );

  constructor(
    dev: Device,
    usb: UsbDevice,
    control: Interface,
    data: Interface,
    dataNode: Device | null,
    /** The data interface's setting with the bulk endpoints. */
    private readonly setting: Interface,
    kind: CdcKind,
    /** Huawei's, under vendor codes: ECM if it has no NTB parameters. */
    private readonly vendor: boolean,
    private readonly crc: boolean,
  ) {
    super("cdc-net", dev, usb, control, data, dataNode, kind);
  }

  protected async setUp(): Promise<void> {
    const usb = this.usb;
    // Ethernet Networking (CDC ECM 5.4), which some have elsewhere in the configuration, and NCM's (CDC NCM 5.2.1).
    const eth = ethernetOf(usb, this.control);
    this.caps = functional(this.control, FD_NCM, 6)?.[5] ?? 0;
    if (eth !== null) {
      const segment = eth[8] | (eth[9] << 8);
      if (segment >= ETH_HEADER) {
        this.txLimit = Math.min(segment, FRAME_LIMIT);
        this.rxLimit = this.txLimit + VLAN_TAG;
      }
    }
    // The default setting first, where its network state starts anew (CDC ECM 3.3) and NCM's parameters are set (CDC NCM 7.2).
    const n = this.data.number;
    if (
      n !== this.control.number &&
      (usb.alternates.get(n) ?? 0) !== 0 &&
      settingsOf(usb, n).some((s) => s.alternate === 0)
    )
      this.data = await usb.setInterface(n, 0);
    const mac = eth === null ? null : parseMac(await usb.string(eth[3]));
    this.mac = mac ?? madeUpMac();
    this.known = mac !== null;
    if (this.kind === "CDC NCM") await this.ntbSetUp();
    if (!this.known && this.ntb !== null && this.caps & NCM_NET_ADDRESS)
      this.known = await this.tried(
        this.classOut(SET_NET_ADDRESS, 0, this.mac),
      );
    if (mac === null)
      print(
        `cdc-net ${this.dev.name}: no usable MAC address; ${formatMac(this.mac)} made up${this.known ? "" : ", promiscuous"}`,
      );
    await this.useData(this.setting);
    if (this.ntb === null) {
      // A frame a transfer, and its CRC on some, with the short packet that ends it: a transfer that's full is part of a frame too long.
      const packet = Math.max(1, this.pipes?.packet ?? 1);
      const longest = this.rxLimit + (this.crc ? ETH_CRC : 0);
      this.rxSize = (Math.floor(longest / packet) + 1) * packet;
    }
    // What the stack takes: frames to its address, broadcasts and multicasts (CDC ECM 6.2.4; it sorts those itself); everything, if it doesn't know the address. Refused is as good.
    if (this.ntb === null || this.caps & NCM_FILTER)
      await this.tried(
        this.classOut(
          SET_ETHERNET_PACKET_FILTER,
          FILTER_DIRECTED |
            FILTER_BROADCAST |
            FILTER_ALL_MULTICAST |
            (this.known ? 0 : FILTER_PROMISCUOUS),
        ),
      );
  }

  /** NCM's parameters (CDC NCM 6.2), in the data interface's default setting; a Huawei function without them is ECM. */
  private async ntbSetUp(): Promise<void> {
    let b: Uint8Array | null = null;
    try {
      b = await this.classIn(GET_NTB_PARAMETERS, 0, NTB_PARAMETERS);
    } catch (e) {
      if (!(e instanceof UsbError) || e.status === "gone" || this.usb.gone)
        throw e;
    }
    if (b === null || b.length < NTB_PARAMETERS) {
      if (!this.vendor) throw new Error("it has no NTB parameters");
      this.kind = "CDC ECM";
      return;
    }
    const p = ntbParameters(b);
    if (p === null) throw new Error("its NTBs are too small for a frame");
    this.ntb = p.out;
    this.txLimit = Math.min(this.txLimit, roomFor(p.out));
    // NTB-16, which a function that has NTB-32 too is told (CDC NCM 6.2.5): refused, it's in NTB-16 anyway.
    if (p.formats & NTB32_SUPPORTED)
      await this.tried(this.classOut(SET_NTB_FORMAT, 0));
    // NTBs coming in: 16 KiB at most (the 4-byte form, CDC NCM 6.2.7); refused, what it sends, within NTB-16's.
    this.rxSize = p.inMax;
    if (p.inMax > NTB_SIZE) {
      const size = new Uint8Array(4);
      view(size).setUint32(0, NTB_SIZE, true);
      this.rxSize = (await this.tried(
        this.classOut(SET_NTB_INPUT_SIZE, 0, size),
      ))
        ? NTB_SIZE
        : Math.min(p.inMax, NTB16_MAX);
    }
    // The biggest datagram (CDC NCM 6.2.8).
    if (this.caps & NCM_MAX_DATAGRAM) {
      let d: Uint8Array | null = null;
      try {
        d = await this.classIn(GET_MAX_DATAGRAM_SIZE, 0, 2);
      } catch (e) {
        if (!(e instanceof UsbError) || e.status === "gone" || this.usb.gone)
          throw e;
      }
      const size = d !== null && d.length >= 2 ? d[0] | (d[1] << 8) : 0;
      if (size >= ETH_HEADER && size <= FRAME_LIMIT) {
        this.rxLimit = size + VLAN_TAG;
        this.txLimit = Math.min(size, roomFor(p.out));
      }
    }
    this.rxDepth = this.txDepth = NCM_DEPTH;
  }

  protected running(): void {
    if (this.notify === null) {
      this.setLink(true);
      return;
    }
    const t = timer(LINK_WAIT_MS);
    this.linkWait = t;
    void t.done.then(() => {
      this.linkWait = null;
      if (!this.stopped && !this.heard) this.setLink(true);
    });
  }

  protected halted(): void {
    this.linkWait?.cancel();
  }

  protected unwrap(data: Uint8Array): void {
    if (this.ntb !== null) {
      for (const f of parseNtb(data, this.rxLimit)) this.deliver(f);
      return;
    }
    // ECM: a frame a transfer (CDC ECM 3.3.1); one too long goes on in the next, up to one that isn't full.
    const full = data.length >= this.rxSize;
    if (full || this.skipping) {
      if (full && !this.skipping) this.nic?.droppedByCard(1);
      this.skipping = full;
      return;
    }
    if (data.length === 0) return;
    if (!this.crc) this.deliver(data);
    else if (data.length >= ETH_HEADER + ETH_CRC)
      this.deliver(data.slice(0, data.length - ETH_CRC));
  }

  protected wrap(
    queue: Uint8Array[],
  ): { data: Uint8Array; zeroPacket: boolean } | null {
    const o = this.ntb;
    if (o !== null) {
      const b = packNtb(queue, o, this.sequence);
      if (b === null) return null;
      this.sequence = (this.sequence + 1) & 0xffff;
      // Only an NTB of just the biggest the function takes may end without a short packet (CDC NCM 3.2.1).
      return { data: b, zeroPacket: b.length !== o.max };
    }
    const frame = queue.shift()!;
    if (!this.crc) return { data: frame, zeroPacket: true };
    const b = new Uint8Array(frame.length + ETH_CRC);
    b.set(frame);
    view(b).setUint32(frame.length, crc32(frame), true);
    return { data: b, zeroPacket: true };
  }

  protected notified(data: Uint8Array, short: boolean): void {
    this.notifications.input(data, short);
  }

  /** A notification (CDC 1.2 6.3.1, 6.3.3); the others are left. */
  private notification(n: Uint8Array): void {
    if (n[0] !== NOTIFICATION) return;
    if (n[1] === NETWORK_CONNECTION) {
      this.heard = true;
      this.setLink((n[2] | (n[3] << 8)) !== 0);
    } else if (n[1] === CONNECTION_SPEED_CHANGE && n.length >= 16) {
      // DLBitRate (what comes in), then ULBitRate.
      const v = view(n);
      this.setLink(this.up, v.getUint32(8, true), v.getUint32(12, true));
    }
  }

  protected details(): string {
    return (
      (this.ntb !== null ? `, ${this.ntb.format.name}` : "") +
      (this.crc ? ", CRCs" : "") +
      (this.known ? "" : ", promiscuous")
    );
  }
}

/** A control interface's Ethernet Networking functional descriptor, or the first in the configuration. */
function ethernetOf(usb: UsbDevice, control: Interface): Uint8Array | null {
  const own = functional(control, FD_ETHERNET, 13);
  if (own !== null) return own;
  for (const i of usb.configuration?.interfaces ?? []) {
    const d = functional(i, FD_ETHERNET, 13);
    if (d !== null) return d;
  }
  return null;
}

/** What a control interface is by its codes: ECM (MDLM's, with an Ethernet descriptor), NCM, or Huawei's NCM. */
function kindOf(
  usb: UsbDevice,
  i: Interface,
): { kind: CdcKind; vendor: boolean } | null {
  if (i.class === CLASS_COMM) {
    if (i.subclass === SUBCLASS_ECM) return { kind: "CDC ECM", vendor: false };
    if (i.subclass === SUBCLASS_NCM) return { kind: "CDC NCM", vendor: false };
    if (i.subclass === SUBCLASS_MDLM && functional(i, FD_ETHERNET, 13) !== null)
      return { kind: "CDC ECM", vendor: false };
    return null;
  }
  if (
    i.class === CLASS_VENDOR &&
    usb.descriptor?.vendor === VENDOR_HUAWEI &&
    HUAWEI_NCM.some(([s, p]) => i.subclass === s && i.protocol === p)
  )
    return { kind: "CDC NCM", vendor: true };
  return null;
}

/**
 * The number of the data interface of the function `control` heads: the
 * union descriptor's first subordinate interface (CDC 1.2 5.2.3.2), else
 * the next one, where an interface association has both (CDC NCM 7.4).
 */
function dataInterfaceOf(usb: UsbDevice, control: Interface): number | null {
  const u = functional(control, FD_UNION, 5);
  if (u !== null) return u[4];
  const a = usb.configuration?.associations.find(
    (x) => x.first === control.number && x.count >= 2,
  );
  return a !== undefined && control.number < 0xff ? control.number + 1 : null;
}

export const cdcNetDriver: Driver = {
  name: "cdc-net",
  matches: [
    { usb: { class: CLASS_COMM, subclass: SUBCLASS_ECM } },
    { usb: { class: CLASS_COMM, subclass: SUBCLASS_NCM } },
    { usb: { class: CLASS_COMM, subclass: SUBCLASS_MDLM } },
    ...HUAWEI_NCM.map(([subclass, protocol]) => ({
      usb: { vendor: VENDOR_HUAWEI, class: CLASS_VENDOR, subclass, protocol },
    })),
    ...quirkMatches(),
  ],
  about: {
    title: "USB Ethernet Adapter (CDC ECM, NCM)",
    manufacturer: "(Standard USB network adapters)",
    class: "Net",
  },
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const { device: usb, interface: control } = link;
    const quirks = netQuirks(usb);
    // The table's adapters are ECM whatever their codes.
    const k =
      kindOf(usb, control) ??
      (quirks.has("nounion") || quirks.has("crc")
        ? { kind: "CDC ECM" as const, vendor: false }
        : null);
    if (k === null) return null;
    const number = quirks.has("nounion")
      ? control.number
      : dataInterfaceOf(usb, control);
    if (number === null) return null;
    const own = number === control.number;
    const setting =
      own && bulkPair(control) !== null ? control : dataSetting(usb, number);
    const data = own
      ? control
      : usb.interfaces().find((i) => i.number === number);
    const dataNode = own ? null : usb.interfaceNode(number);
    if (setting === null || data === undefined || (!own && dataNode === null))
      return null;
    return bindNet(
      cdcNetDriver,
      new CdcNet(
        dev,
        usb,
        control,
        data,
        dataNode,
        setting,
        k.kind,
        k.vendor,
        quirks.has("crc"),
      ),
    );
  },
};
