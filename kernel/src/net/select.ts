// Which address to send from, and which of a name's addresses to try first
// (RFC 6724). IPv4 addresses take part as their IPv4-mapped ones.
import {
  commonBits,
  isIp6,
  isLinkLocal,
  isLoopback,
  isMulticast,
  mapped,
  parseIp,
  samePrefix,
} from "./addr";
import type { Address6 } from "./iface";
import type { Ip6, IpAddress } from "./addr";

/** The default policy table (section 2.1), longest prefixes first: a precedence, and a label that sources and destinations should share. */
const POLICY: { prefix: Ip6; length: number; rank: number; label: number }[] = (
  [
    ["::1", 128, 50, 0],
    ["::ffff:0:0", 96, 35, 4],
    ["::", 96, 1, 3],
    ["2001::", 32, 5, 5],
    ["2002::", 16, 30, 2],
    ["3ffe::", 16, 1, 12],
    ["fec0::", 10, 1, 11],
    ["fc00::", 7, 3, 13],
    ["::", 0, 40, 1],
  ] as const
).map(([prefix, length, rank, label]) => ({
  prefix: parseIp(prefix) as Ip6,
  length,
  rank,
  label,
}));

const asIp6 = (ip: IpAddress): Ip6 => (isIp6(ip) ? ip : mapped(ip));
const policyOf = (ip: IpAddress): { rank: number; label: number } =>
  POLICY.find((p) => samePrefix(asIp6(ip), p.prefix, p.length))!;

/** How far an address reaches: a multicast one's scope, or the like (2: the link, 5: the site, 14: everywhere). */
export function scopeOf(ip: IpAddress): number {
  if (isLoopback(ip)) return 2;
  if (!isIp6(ip)) return ip >>> 16 === 0xa9fe ? 2 : 14;
  if (isMulticast(ip)) return ip.charCodeAt(0) & 15;
  if (isLinkLocal(ip)) return 2;
  return (ip.charCodeAt(0) & 0xffc0) === 0xfec0 ? 5 : 14;
}

/** The best of our addresses to send to `dst` from (section 5); null: there's none. */
export function pickSource(
  ours: readonly Address6[],
  dst: Ip6,
  now: number,
): Ip6 | null {
  const reach = scopeOf(dst);
  const { label } = policyOf(dst);
  /** Whether `a` is better than `b`. */
  const better = (a: Address6, b: Address6): boolean => {
    if (a.ip === dst || b.ip === dst) return a.ip === dst;
    const [x, y] = [scopeOf(a.ip), scopeOf(b.ip)];
    // The narrower one, if it reaches there.
    if (x !== y) return x < y ? x >= reach : y < reach;
    const [old, older] = [a.preferred <= now, b.preferred <= now];
    if (old !== older) return older;
    const [same, other] = [a, b].map((s) => policyOf(s.ip).label === label);
    if (same !== other) return same;
    const bits = (s: Address6) => Math.min(s.prefix, commonBits(s.ip, dst));
    return bits(a) > bits(b);
  };
  let best: Address6 | null = null;
  for (const a of ours) if (best === null || better(a, best)) best = a;
  return best?.ip ?? null;
}

/** Destinations with what would be sent from to each (null: there's no way there), the best first (section 6). */
export function orderDestinations(
  list: { dst: IpAddress; src: IpAddress | null }[],
): IpAddress[] {
  const compare = (
    a: { dst: IpAddress; src: IpAddress | null },
    b: { dst: IpAddress; src: IpAddress | null },
  ): number => {
    if (a.src === null || b.src === null)
      return Number(a.src === null) - Number(b.src === null);
    const mismatch = (f: (ip: IpAddress) => number): number =>
      Number(f(a.dst) !== f(a.src!)) - Number(f(b.dst) !== f(b.src!));
    const { rank } = policyOf(a.dst);
    return (
      mismatch(scopeOf) ||
      mismatch((ip) => policyOf(ip).label) ||
      policyOf(b.dst).rank - rank ||
      scopeOf(a.dst) - scopeOf(b.dst) ||
      // (Between IPv4's, the order the name server gave says more.)
      (isIp6(a.dst) && isIp6(b.dst) && isIp6(a.src) && isIp6(b.src)
        ? commonBits(b.dst, b.src) - commonBits(a.dst, a.src)
        : 0)
    );
  };
  return [...list].sort(compare).map((d) => d.dst);
}
