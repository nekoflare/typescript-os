// IP addresses. An IPv4 one is a 32-bit number (packets.ts reads and writes
// them that way). An IPv6 one is a string: a UTF-16 code unit for each of
// its eight 16-bit groups, and a ninth, the zone, for one that means
// something only on its link (fe80::/10, ff02::/16): the number of the
// interface that's on it. Either way addresses compare with ===, are keys
// of Maps, and go in messages between agents as they are. Text is read and
// written through ipaddr.js (npm).
import ipaddr from "ipaddr.js";

declare const ip6: unique symbol;
export type Ip6 = string & { readonly [ip6]: true };
export type IpAddress = number | Ip6;

export const BROADCAST = 0xffffffff;
export const LOOPBACK = 0x7f000001;

const groups = (...g: number[]): Ip6 => String.fromCharCode(...g) as Ip6;

/** What listens at 0 takes what comes to any IPv4 address of ours; at ANY6, any IPv6 one; at ANY, either. */
export const ANY6 = groups(0, 0, 0, 0, 0, 0, 0, 0);
export const ANY = "" as Ip6;
export const LOOPBACK6 = groups(0, 0, 0, 0, 0, 0, 0, 1);
/** Everyone on the link, its routers, and those that keep track of groups (MLDv2). */
export const ALL_NODES = groups(0xff02, 0, 0, 0, 0, 0, 0, 1);
export const ALL_ROUTERS = groups(0xff02, 0, 0, 0, 0, 0, 0, 2);
export const MLD_ROUTERS = groups(0xff02, 0, 0, 0, 0, 0, 0, 0x16);

export const isIp6 = (ip: IpAddress): ip is Ip6 => typeof ip !== "number";
/** Whether it's no address, but any. */
export const isAny = (ip: IpAddress): boolean =>
  ip === 0 || ip === ANY || ip === ANY6;
/** Whether what's bound to `bound` gets what's for `ip`. */
export const covers = (bound: IpAddress, ip: IpAddress): boolean =>
  bound === ip ||
  bound === ANY ||
  (bound === 0 && !isIp6(ip)) ||
  (bound === ANY6 && isIp6(ip));

export const isLoopback = (ip: IpAddress): boolean =>
  isIp6(ip) ? ip === LOOPBACK6 : ip >>> 24 === 127;
export const isMulticast = (ip: IpAddress): boolean =>
  isIp6(ip) ? ip.charCodeAt(0) >>> 8 === 0xff : ip >>> 28 === 14;

// ---------------------------------------------------------------- IPv6

/** fe80::/10. */
export const isLinkLocal = (ip: Ip6): boolean =>
  (ip.charCodeAt(0) & 0xffc0) === 0xfe80;
/** Whether it means something only with a zone: link-local, or a group of the link's (or the interface's). */
const zoned = (ip: Ip6): boolean => {
  const first = ip.charCodeAt(0);
  return (
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xff0f) === 0xff02 ||
    (first & 0xff0f) === 0xff01
  );
};

/** The address in the 16 bytes at `at`; its zone, if it's one that needs it. */
export function ip6Of(b: Uint8Array, at = 0, zone = 0): Ip6 {
  const u = (k: number): number => (b[at + k] << 8) | b[at + k + 1];
  return withZone(
    groups(u(0), u(2), u(4), u(6), u(8), u(10), u(12), u(14)),
    zone,
  );
}

/** Its 16 bytes. */
export function ip6Bytes(ip: Ip6): Uint8Array {
  const out = new Uint8Array(16);
  for (let k = 0; k < 8; k++) {
    const g = ip.charCodeAt(k);
    out[k * 2] = g >>> 8;
    out[k * 2 + 1] = g;
  }
  return out;
}

/** The zone (0: it has none). */
export const zoneOf = (ip: Ip6): number =>
  ip.length > 8 ? ip.charCodeAt(8) : 0;
export const withoutZone = (ip: Ip6): Ip6 =>
  ip.length > 8 ? (ip.slice(0, 8) as Ip6) : ip;
/** The same in that zone, if it's an address that needs one. */
export const withZone = (ip: Ip6, zone: number): Ip6 =>
  zone !== 0 && zoned(ip)
    ? ((ip.slice(0, 8) + String.fromCharCode(zone)) as Ip6)
    : withoutZone(ip);

/** How many of their first bits are the same. */
export function commonBits(a: Ip6, b: Ip6): number {
  for (let k = 0; k < 8; k++) {
    const x = a.charCodeAt(k) ^ b.charCodeAt(k);
    if (x !== 0) return k * 16 + Math.clz32(x) - 16;
  }
  return 128;
}
export const samePrefix = (a: Ip6, b: Ip6, length: number): boolean =>
  commonBits(a, b) >= length;

/** The address of an interface with that MAC in a /64: its EUI-64 (RFC 4291's appendix A). */
export const eui64 = (prefix: Ip6, mac: Uint8Array): Ip6 =>
  (prefix.slice(0, 4) +
    groups(
      ((mac[0] ^ 2) << 8) | mac[1],
      (mac[2] << 8) | 0xff,
      0xfe00 | mac[3],
      (mac[4] << 8) | mac[5],
    )) as Ip6;
export const LINK_LOCAL = groups(0xfe80, 0, 0, 0, 0, 0, 0, 0);

/** The group in which an address's neighbour solicitations go (RFC 4291 2.7.1). */
export const solicitedNode = (ip: Ip6): Ip6 =>
  groups(
    0xff02,
    0,
    0,
    0,
    0,
    1,
    0xff00 | (ip.charCodeAt(6) & 0xff),
    ip.charCodeAt(7),
  );
/** The Ethernet address of a group (RFC 2464). */
export function multicastMac(ip: Ip6): Uint8Array {
  const b = ip6Bytes(ip);
  return Uint8Array.of(0x33, 0x33, b[12], b[13], b[14], b[15]);
}

/** ::ffff:a.b.c.d, as sockets of IPv6's have IPv4 addresses. */
export const mapped = (ip: number): Ip6 =>
  groups(0, 0, 0, 0, 0, 0xffff, ip >>> 16, ip & 0xffff);
/** The IPv4 address that's in one of those; any other as it is. */
export function unmapped(ip: Ip6): IpAddress {
  if (!isMapped(ip)) return ip;
  return ((ip.charCodeAt(6) << 16) | ip.charCodeAt(7)) >>> 0;
}
export const isMapped = (ip: Ip6): boolean => samePrefix(ip, mapped(0), 96);

// ---------------------------------------------------------------- text

/** Interfaces' numbers by their names, for zones (iface.ts says them). */
export const zoneNames = new Map<string, number>();

/** "10.0.2.15", from 0x0a00020f; "fe80::1%2" (RFC 5952's form, the zone as a number). */
export function formatIp(ip: IpAddress): string {
  if (isIp6(ip)) {
    const parts = Array.from({ length: 8 }, (_, k) => ip.charCodeAt(k) || 0);
    const zone = zoneOf(ip);
    return (
      new ipaddr.IPv6(parts).toRFC5952String() + (zone !== 0 ? `%${zone}` : "")
    );
  }
  return new ipaddr.IPv4([
    (ip >>> 24) & 255,
    (ip >>> 16) & 255,
    (ip >>> 8) & 255,
    ip & 255,
  ]).toString();
}

/** "10.0.2.15:80", "[fec0::2]:80". */
export const formatEndpoint = (ip: IpAddress, port: number | string): string =>
  isIp6(ip) ? `[${formatIp(ip)}]:${port}` : `${formatIp(ip)}:${port}`;

/** 0x0a00020f, from "10.0.2.15" (four-part dotted decimal only); null if it isn't one. */
export function parseIp4(s: string): number | null {
  if (!ipaddr.IPv4.isValidFourPartDecimal(s)) return null;
  const o = ipaddr.IPv4.parse(s).octets;
  return ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
}

/** An address of either kind (IPv6's with a zone, by number or name, where it has one: "fe80::1%eth0"); null if it isn't one. */
export function parseIp(s: string): IpAddress | null {
  if (!s.includes(":")) return parseIp4(s);
  const [text, name, ...more] = s.split("%");
  if (more.length > 0 || !ipaddr.IPv6.isValid(text)) return null;
  const ip = groups(...ipaddr.IPv6.parse(text).parts);
  if (name === undefined) return ip;
  const zone = /^[0-9]{1,5}$/.test(name)
    ? Number(name)
    : (zoneNames.get(name) ?? 0);
  return zone > 0 && zone < 65536 ? withZone(ip, zone) : null;
}

// ---------------------------------------------------------------- IPv4's subnets

/** The netmask of a prefix length: 24 -> 0xffffff00. */
export function maskOf(prefix: number): number {
  return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
}

/** The prefix length of a netmask (null: its ones aren't contiguous). */
export function prefixOf(mask: number): number | null {
  const ip = ipaddr.IPv4.parse(formatIp(mask));
  return ip.prefixLengthFromSubnetMask();
}

/** Whether `a` and `b` are in the same /prefix. */
export function sameSubnet(a: number, b: number, prefix: number): boolean {
  const m = maskOf(prefix);
  return (a & m) >>> 0 === (b & m) >>> 0;
}

/** The subnet's broadcast address. */
export function subnetBroadcast(ip: number, prefix: number): number {
  return (ip | ~maskOf(prefix)) >>> 0;
}
