// IPv4 addresses: 32-bit numbers in the stack (packets.ts reads and writes
// them that way), text and prefixes through ipaddr.js (npm).
import ipaddr from "ipaddr.js";

export const BROADCAST = 0xffffffff;
export const LOOPBACK = 0x7f000001;

export const isLoopback = (ip: number): boolean => ip >>> 24 === 127;
export const isMulticast = (ip: number): boolean => ip >>> 28 === 14;

/** "10.0.2.15", from 0x0a00020f. */
export function formatIp(ip: number): string {
  return new ipaddr.IPv4([
    (ip >>> 24) & 255,
    (ip >>> 16) & 255,
    (ip >>> 8) & 255,
    ip & 255,
  ]).toString();
}

/** 0x0a00020f, from "10.0.2.15" (four-part dotted decimal only); null if it isn't one. */
export function parseIp(s: string): number | null {
  if (!ipaddr.IPv4.isValidFourPartDecimal(s)) return null;
  const o = ipaddr.IPv4.parse(s).octets;
  return ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
}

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
