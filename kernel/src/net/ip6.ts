// IPv6 (RFC 8200), and what comes with it, over every interface. Packets go
// to and from the same protocols as IPv4's (iface.ts's transports).
//
// What it does:
// - Addresses (RFC 4862): a link-local one as the link comes up, and one in
//   each prefix that routers say hosts may make theirs in (SLAAC), both of
//   the card's MAC (EUI-64). Each is asked for first, and isn't used if
//   somebody has it.
// - Neighbor Discovery (RFC 4861): asks for routers (3 times, 4 s apart) and
//   believes their advertisements: default routers and their preference
//   (RFC 4191), what's on the link, its MTU, the hop limit. Answers for our
//   addresses, and resolves next hops as ARP does for IPv4 (3 solicitations,
//   a second apart; sends wait). A neighbour not heard of for 30 s is asked
//   again, alone, while packets go on to it.
// - Multicast groups are the ones its addresses need: the card is told which,
//   and the routers (MLDv2, RFC 9777: when one is joined or left, and when
//   they ask).
// - ICMPv6 (RFC 4443): answers echo requests; errors go to who sent what
//   they're about. A path's MTU (RFC 8201) is kept as "packet too big" says.
// - Extension headers are skipped where they ask nothing of us; no
//   fragments, either way: nothing over the path's MTU is sent, and
//   fragments are dropped, as is what's for a routing header's next hop.
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import {
  ALL_NODES,
  ALL_ROUTERS,
  ANY6,
  LINK_LOCAL,
  MLD_ROUTERS,
  eui64,
  formatIp,
  isAny,
  isIp6,
  isLinkLocal,
  isLoopback,
  isMapped,
  isMulticast,
  multicastMac,
  samePrefix,
  solicitedNode,
  withZone,
  withoutZone,
  zoneOf,
} from "./addr";
import type { Ip6 } from "./addr";
import { echoFailed, echoReplied } from "./echo";
import {
  NetError,
  configured,
  ifaces,
  netLog,
  offloadOf,
  sendFrame,
  transports,
} from "./iface";
import type {
  Address6,
  ArpEntry,
  Iface,
  IpHeader,
  IpSendOptions,
} from "./iface";
import type { Offload } from "./nic";
import {
  ETH_IPV6,
  ICMP6_ECHO_REPLY,
  ICMP6_ECHO_REQUEST,
  ICMP6_MLD_QUERY,
  ICMP6_MLD_REPORT,
  ICMP6_NEIGHBOR_ADVERTISEMENT,
  ICMP6_NEIGHBOR_SOLICITATION,
  ICMP6_ROUTER_ADVERTISEMENT,
  ICMP6_ROUTER_SOLICITATION,
  ICMP6_TIME_EXCEEDED,
  ICMP6_TOO_BIG,
  ICMP6_UNREACHABLE,
  IP6_HEADER,
  IP6_HOP_BY_HOP,
  IP6_MTU_MIN,
  IP6_OPTIONS,
  IP6_FRAGMENT,
  IP6_NONE,
  IP6_ROUTING,
  IP_ICMP6,
  IP_UDP,
  MLD_IS_EXCLUDE,
  MLD_QUERY,
  MLD_TO_EXCLUDE,
  MLD_TO_INCLUDE,
  NA_OVERRIDE,
  NA_SOLICITED,
  NDOPT_MTU,
  NDOPT_PREFIX,
  NDOPT_SOURCE,
  NDOPT_TARGET,
  ND_NEIGHBOR,
  ND_ROUTER,
  PREFIX_AUTONOMOUS,
  PREFIX_ON_LINK,
  concat,
  icmp,
  ipv6,
  mldQuery,
  mldRecord,
  mldReport,
  ndLinkOption,
  ndNeighbor,
  ndOptions,
  ndPrefix,
  ndRouter,
  pseudoChecksum,
  routerAlert,
} from "./packets";
import { pickSource } from "./select";

/** How often something is asked for before it's given up, and the wait between (ms). */
const TRIES = 3;
const RETRANSMIT = 1000;
const ROUTER_INTERVAL = 4000;
/** How long a neighbour that answered is believed to be there (ms). */
const REACHABLE = 30_000;
/** What an interface keeps at most, whatever it's told. */
const NEIGHBOURS = 512;
const ROUTERS = 16;
const PREFIXES = 16;
const ADDRESSES = 16;
/** Path MTUs kept, and how long (ms). */
const PATHS = 256;
const PATH_LIFETIME = 10 * 60 * 1000;
/** What a router may cut an address's life to, unsaid by anyone we can trust (RFC 4862 5.5.3: 2 hours). */
const LIFE_MIN = 2 * 60 * 60 * 1000;
/** How often what has had its time is looked for. */
const SWEEP = 60_000;
/** Neighbor Discovery's packets come with this hop limit: no router has passed them on. */
const HERE = 255;

/** The time so many seconds from now (all ones: never). */
const after = (seconds: number): number =>
  seconds === 0xffffffff ? Infinity : timeNow() + seconds * 1000;

// ---------------------------------------------------------------- packets out

/** A packet in a frame to `mac`. */
function out(
  i: Iface,
  mac: Uint8Array,
  src: Ip6,
  dst: Ip6,
  nextHeader: number,
  hopLimit: number,
  payload: Uint8Array,
  offload?: Offload,
): void {
  i.stats.ipOut++;
  const header = ipv6.toBuffer({
    versionClassFlow: 0x60000000,
    payloadLength: payload.length,
    nextHeader,
    hopLimit,
    src,
    dst,
  });
  sendFrame(i, mac, ETH_IPV6, concat(header, payload), offload);
}

/** An ICMPv6 message with its checksum. */
function icmp6(src: Ip6, dst: Ip6, ...parts: Uint8Array[]): Uint8Array {
  const m = concat(...parts);
  const c = pseudoChecksum(src, dst, IP_ICMP6, m);
  m[2] = c >>> 8;
  m[3] = c;
  return m;
}

/** One of Neighbor Discovery's, to a group or to a neighbour whose MAC is known. */
function discover(
  i: Iface,
  src: Ip6,
  dst: Ip6,
  mac: Uint8Array,
  ...parts: Uint8Array[]
): void {
  i.stats.icmpOut++;
  out(i, mac, src, dst, IP_ICMP6, HERE, icmp6(src, dst, ...parts));
}

const usable = (i: Iface): boolean => i.nic.link;
/** Its link-local address, or :: while there's none that can be used. */
const linkLocal = (i: Iface): Ip6 =>
  i.ip6.find((a) => isLinkLocal(a.ip))?.ip ?? ANY6;

/**
 * Where packets to `dst` go: the interface, and the neighbour to give them
 * to, which is `dst` if it's on the link, else a router. Null: no route.
 */
export function route6(
  dst: Ip6,
  only?: Iface,
): { iface: Iface; next: Ip6 } | null {
  if (isLoopback(dst) || isAny(dst) || isMapped(dst)) return null;
  const now = timeNow();
  const among = (only !== undefined ? [only] : ifaces).filter(
    (i) => usable(i) && i.ip6.length > 0,
  );
  const zone = zoneOf(dst);
  if (isLinkLocal(dst) || isMulticast(dst)) {
    // (Without a zone it might be on any: the first is as good as another.)
    const i = among.find((x) => zone === 0 || x.index === zone);
    return i === undefined ? null : { iface: i, next: withZone(dst, i.index) };
  }
  for (const i of among)
    for (const [prefix, p] of i.link6.prefixes)
      if (p.until > now && samePrefix(prefix, dst, p.length))
        return { iface: i, next: dst };
  let best: { iface: Iface; next: Ip6; preference: number } | null = null;
  for (const i of among) {
    // Nothing would come back to an address that's only the link's.
    if (!i.ip6.some((a) => !isLinkLocal(a.ip))) continue;
    for (const [next, r] of i.link6.routers)
      if (r.until > now && (best === null || r.preference > best.preference))
        best = { iface: i, next, preference: r.preference };
  }
  return best;
}

/** The address packets to `dst` go from, on that interface. */
export const source6 = (i: Iface, dst: Ip6): Ip6 | null =>
  pickSource(i.ip6, dst, timeNow());

const paths = new Map<Ip6, { mtu: number; until: number }>();

/** The biggest packet that gets to `dst`, as far as is known. */
export function pathMtu(i: Iface, dst: Ip6): number {
  const p = paths.get(dst);
  return p !== undefined && p.until > timeNow()
    ? Math.min(p.mtu, i.link6.mtu)
    : i.link6.mtu;
}

/** Sends a packet with `payload` to `dst`, as stack.ts's ipSend. */
export async function send6(
  dst: Ip6,
  protocol: number,
  payload: Uint8Array,
  opts: IpSendOptions,
): Promise<void> {
  const way = route6(dst, opts.iface);
  if (way === null) throw new NetError("Network is unreachable");
  const i = way.iface;
  dst = withZone(dst, i.index);
  const src = opts.src ?? source6(i, dst);
  if (src === null || !isIp6(src))
    throw new NetError("Cannot assign requested address");
  const mac = await resolve6(i, way.next);
  const mtu = pathMtu(i, dst);
  if (IP6_HEADER + payload.length > (opts.tso !== undefined ? 0xffff : mtu))
    throw new NetError(`Message too long (MTU ${mtu})`, src);
  out(
    i,
    mac,
    src,
    dst,
    protocol,
    opts.ttl ?? i.link6.hopLimit,
    payload,
    offloadOf(opts, IP6_HEADER, protocol === IP_UDP, true),
  );
}

/** An echo request with that body (its first 8 bytes are ICMP's), its checksum put in. */
export function sendEcho6(dst: Ip6, message: Uint8Array): Promise<void> {
  const way = route6(dst);
  const src = way === null ? null : source6(way.iface, dst);
  if (way === null || src === null)
    return Promise.reject(new NetError("Network is unreachable"));
  way.iface.stats.icmpOut++;
  return send6(dst, IP_ICMP6, icmp6(src, dst, message), {
    iface: way.iface,
    src,
  });
}

// ---------------------------------------------------------------- neighbours

/** Whether there's room for one more neighbour, if need be where the oldest was. */
function neighbourRoom(i: Iface): boolean {
  const { neighbours, routers } = i.link6;
  if (neighbours.size < NEIGHBOURS) return true;
  for (const [ip, e] of neighbours)
    if (e.pending === null && !routers.has(ip)) {
      neighbours.delete(ip);
      return true;
    }
  return false;
}

/** Asks for a neighbour's MAC: everyone, or it alone, if it's only to say that it's there. */
function solicit(i: Iface, target: Ip6, mac: Uint8Array | null): void {
  const src = pickSource(i.ip6, target, timeNow()) ?? ANY6;
  const dst = mac === null ? solicitedNode(target) : target;
  discover(
    i,
    src,
    dst,
    mac ?? multicastMac(dst),
    ndNeighbor.toBuffer({
      type: ICMP6_NEIGHBOR_SOLICITATION,
      code: 0,
      checksum: 0,
      flags: 0,
      target,
    }),
    ndLinkOption(NDOPT_SOURCE, i.nic.mac),
  );
}

/** Asks until it answers; rejects, and forgets it, if it doesn't. */
async function ask(i: Iface, ip: Ip6, e: ArpEntry): Promise<Uint8Array> {
  const { neighbours, run } = i.link6;
  const known = e.mac;
  const asked = timeNow();
  for (let t = 0; t < TRIES && i.link6.run === run; t++) {
    solicit(i, ip, known);
    await Promise.race([
      sleep(RETRANSMIT),
      new Promise<void>((wake) => (e.wake = wake)),
    ]);
    if (e.mac !== null && (known === null || e.at >= asked)) return e.mac;
  }
  if (neighbours.get(ip) === e) neighbours.delete(ip);
  throw new NetError("Destination Host Unreachable", source6(i, ip) ?? 0);
}

/** The MAC of `ip`, on the link of `i`: a group's own, one that's known, or asked for. */
export function resolve6(i: Iface, ip: Ip6): Promise<Uint8Array> {
  if (isMulticast(ip)) return Promise.resolve(multicastMac(ip));
  const { neighbours } = i.link6;
  let e = neighbours.get(ip);
  if (e === undefined) {
    if (!neighbourRoom(i))
      return Promise.reject(new NetError("Destination Host Unreachable"));
    e = { mac: null, at: 0, pending: null, wake: null };
    neighbours.set(ip, e);
  }
  const entry = e;
  const stale = entry.mac === null || timeNow() - entry.at >= REACHABLE;
  if (stale && entry.pending === null) {
    const pending = ask(i, ip, entry).finally(() => {
      entry.pending = null;
      entry.wake = null;
    });
    // (With a MAC to go on with, nobody waits for it.)
    pending.catch(() => {});
    entry.pending = pending;
  }
  return entry.mac !== null ? Promise.resolve(entry.mac) : entry.pending!;
}

/** A neighbour said its MAC, in something that was for us: it's to be asked whether that's so. */
function learn(i: Iface, ip: Ip6, mac: Uint8Array | null): void {
  if (mac === null || isAny(ip)) return;
  const { neighbours } = i.link6;
  const e = neighbours.get(ip);
  if (e === undefined) {
    if (neighbourRoom(i))
      neighbours.set(ip, { mac, at: -Infinity, pending: null, wake: null });
  } else if (e.mac === null || !sameBytes(e.mac, mac)) {
    e.mac = mac;
    e.at = -Infinity;
    e.wake?.();
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.every((v, k) => v === b[k]);

/** The Ethernet address in an option of that type (null: there's none, or it's a group's). */
function linkOption(
  options: { type: number; data: Uint8Array }[],
  type: number,
): Uint8Array | null {
  const o = options.find((x) => x.type === type);
  return o === undefined || o.data.length !== 8 || (o.data[2] & 1) !== 0
    ? null
    : o.data.slice(2, 8);
}

function advertise(
  i: Iface,
  target: Ip6,
  dst: Ip6,
  mac: Uint8Array,
  flags: number,
): void {
  discover(
    i,
    target,
    dst,
    mac,
    ndNeighbor.toBuffer({
      type: ICMP6_NEIGHBOR_ADVERTISEMENT,
      code: 0,
      checksum: 0,
      flags,
      target,
    }),
    ndLinkOption(NDOPT_TARGET, i.nic.mac),
  );
}

/** Tells the link where our addresses are (nic.onAnnounce). */
export function announce6(i: Iface): void {
  for (const a of i.ip6)
    advertise(i, a.ip, ALL_NODES, multicastMac(ALL_NODES), NA_OVERRIDE);
}

function neighborSolicited(i: Iface, h: IpHeader, m: Uint8Array): void {
  const options = ndOptions(m.subarray(ND_NEIGHBOR));
  if (m.length < ND_NEIGHBOR || options === null) return;
  const src = h.src as Ip6;
  const target = withZone(ndNeighbor.fromBuffer(m).target, i.index);
  const ours = i.link6.addresses.find((a) => a.ip === target);
  if (ours === undefined) return;
  if (isAny(src)) {
    // Somebody wants the address: it's ours already, or neither's.
    if (!ours.ready) duplicate(i, ours);
    else advertise(i, target, ALL_NODES, multicastMac(ALL_NODES), NA_OVERRIDE);
    return;
  }
  if (!ours.ready) return;
  learn(i, src, linkOption(options, NDOPT_SOURCE));
  void resolve6(i, src).then(
    (mac) => advertise(i, target, src, mac, NA_SOLICITED | NA_OVERRIDE),
    () => {},
  );
}

function neighborAdvertised(i: Iface, h: IpHeader, m: Uint8Array): void {
  const options = ndOptions(m.subarray(ND_NEIGHBOR));
  if (m.length < ND_NEIGHBOR || options === null) return;
  const n = ndNeighbor.fromBuffer(m);
  const target = withZone(n.target, i.index);
  const ours = i.link6.addresses.find((a) => a.ip === target);
  if (ours !== undefined) {
    if (!ours.ready) duplicate(i, ours);
    return;
  }
  const e = i.link6.neighbours.get(target);
  const mac = linkOption(options, NDOPT_TARGET) ?? e?.mac ?? null;
  if (e === undefined || mac === null) return;
  const solicited = (n.flags & NA_SOLICITED) !== 0 && !isMulticast(h.dst);
  if (e.mac !== null && !sameBytes(e.mac, mac)) {
    // Another MAC than we know: only if it says it's to be believed over it.
    if ((n.flags & NA_OVERRIDE) === 0) {
      e.at = -Infinity;
      return;
    }
    if (!solicited) e.at = -Infinity;
  }
  e.mac = mac;
  if (solicited) e.at = timeNow();
  e.wake?.();
}

// ---------------------------------------------------------------- groups

/** What we say of our groups, by record type, to the routers that keep track. */
function reportGroups(i: Iface, type: number, groups: Ip6[]): void {
  // (Everyone is in all-nodes: RFC 9777 6.)
  const told = groups.filter((g) => g !== withZone(ALL_NODES, i.index));
  if (told.length === 0 || !usable(i)) return;
  const src = linkLocal(i);
  const report = icmp6(
    src,
    MLD_ROUTERS,
    mldReport.toBuffer({
      type: ICMP6_MLD_REPORT,
      code: 0,
      checksum: 0,
      reserved: 0,
      count: told.length,
    }),
    ...told.map((group) =>
      mldRecord.toBuffer({ type, auxiliary: 0, sources: 0, group }),
    ),
  );
  i.stats.icmpOut++;
  out(
    i,
    multicastMac(MLD_ROUTERS),
    src,
    MLD_ROUTERS,
    IP6_HOP_BY_HOP,
    1,
    concat(routerAlert(IP_ICMP6), report),
  );
}

function tellCard(i: Iface): void {
  i.nic.multicast([...i.link6.groups.keys()].map(multicastMac));
}

function join(i: Iface, group: Ip6): void {
  const { groups } = i.link6;
  group = withZone(group, i.index);
  const n = groups.get(group) ?? 0;
  groups.set(group, n + 1);
  if (n > 0) return;
  tellCard(i);
  reportGroups(i, MLD_TO_EXCLUDE, [group]);
}

function leave(i: Iface, group: Ip6): void {
  const { groups } = i.link6;
  group = withZone(group, i.index);
  const n = groups.get(group) ?? 0;
  if (n > 1) return void groups.set(group, n - 1);
  if (!groups.delete(group)) return;
  tellCard(i);
  reportGroups(i, MLD_TO_INCLUDE, [group]);
}

/** Interfaces that are about to answer a query. */
const answering = new Set<Iface>();

function groupsQueried(i: Iface, h: IpHeader, m: Uint8Array): void {
  if (m.length < MLD_QUERY || !isIp6(h.src) || !isLinkLocal(h.src)) return;
  if (answering.has(i)) return;
  const { run } = i.link6;
  const { maxResponse } = mldQuery.fromBuffer(m.subarray(0, MLD_QUERY));
  answering.add(i);
  // Some time within what it says, so that not everyone answers at once.
  void sleep(Math.random() * Math.min(maxResponse, 10_000)).then(() => {
    answering.delete(i);
    if (i.link6.run === run)
      reportGroups(i, MLD_IS_EXCLUDE, [...i.link6.groups.keys()]);
  });
}

// ---------------------------------------------------------------- addresses

/** Makes an address ours, once nobody has said it's theirs (RFC 4862 5.4). */
function addAddress(
  i: Iface,
  ip: Ip6,
  prefix: number,
  preferred: number,
  valid: number,
): void {
  const { run, addresses } = i.link6;
  const a: Address6 = { ip, prefix, ready: false, preferred, valid };
  addresses.push(a);
  const group = solicitedNode(ip);
  join(i, group);
  discover(
    i,
    ANY6,
    group,
    multicastMac(group),
    ndNeighbor.toBuffer({
      type: ICMP6_NEIGHBOR_SOLICITATION,
      code: 0,
      checksum: 0,
      flags: 0,
      target: ip,
    }),
  );
  void sleep(RETRANSMIT).then(() => {
    if (i.link6.run !== run || !addresses.includes(a)) return;
    a.ready = true;
    configured(i);
  });
}

function dropAddress(i: Iface, a: Address6): void {
  const { addresses } = i.link6;
  const k = addresses.indexOf(a);
  if (k < 0) return;
  addresses.splice(k, 1);
  leave(i, solicitedNode(a.ip));
}

/** Somebody has an address we were about to use. */
function duplicate(i: Iface, a: Address6): void {
  netLog(i.name, `IPv6: ${formatIp(withoutZone(a.ip))} is somebody else's`);
  // Without a link-local one there's no IPv6 (RFC 4862 5.4.5): another card has our MAC.
  if (isLinkLocal(a.ip)) stop6(i);
  else dropAddress(i, a);
}

/** The link is up: IPv6 starts on it. */
export function start6(i: Iface): void {
  if (!usable(i)) return;
  stop6(i);
  const { link6 } = i;
  const { run } = link6;
  join(i, ALL_NODES);
  addAddress(
    i,
    withZone(eui64(LINK_LOCAL, i.nic.mac), i.index),
    64,
    Infinity,
    Infinity,
  );
  void (async () => {
    for (let t = 0; t < TRIES && link6.routers.size === 0; t++) {
      const src = linkLocal(i);
      const mac = isAny(src) ? [] : [ndLinkOption(NDOPT_SOURCE, i.nic.mac)];
      discover(
        i,
        src,
        ALL_ROUTERS,
        multicastMac(ALL_ROUTERS),
        icmp.toBuffer({
          type: ICMP6_ROUTER_SOLICITATION,
          code: 0,
          checksum: 0,
          rest: 0,
        }),
        ...mac,
      );
      // (Some routers don't answer who has no address, QEMU's among them:
      // they're asked again as soon as we have one.)
      await sleep(isAny(src) ? RETRANSMIT : ROUTER_INTERVAL);
      if (link6.run !== run) return;
    }
    for (;;) {
      await sleep(SWEEP);
      if (link6.run !== run) return;
      sweep(i);
    }
  })();
}

/** Settles once every interface with a link has a router, and the addresses of its prefixes: never, where there's no router. */
export async function settled6(): Promise<void> {
  while (
    !ifaces.every(
      ({ nic, link6 }) =>
        !nic.link ||
        (link6.routers.size > 0 && link6.addresses.every((a) => a.ready)),
    )
  )
    await sleep(50);
}

/** The link is down, or the interface gone: nothing we knew of it holds. */
export function stop6(i: Iface): void {
  const { link6 } = i;
  link6.run++;
  link6.addresses.length = 0;
  link6.prefixes.clear();
  link6.routers.clear();
  for (const e of link6.neighbours.values()) e.wake?.();
  link6.neighbours.clear();
  link6.groups.clear();
  link6.mtu = i.nic.mtu;
  link6.hopLimit = 64;
}

/** Forgets what has had its time. */
function sweep(i: Iface): void {
  const now = timeNow();
  const { addresses, prefixes, routers } = i.link6;
  const old = addresses.filter((a) => a.valid <= now);
  for (const a of old) dropAddress(i, a);
  for (const m of [prefixes, routers] as Map<Ip6, { until: number }>[])
    for (const [ip, { until }] of m) if (until <= now) m.delete(ip);
  if (old.length > 0) configured(i);
}

// ---------------------------------------------------------------- routers

function routerAdvertised(i: Iface, h: IpHeader, m: Uint8Array): void {
  const options = ndOptions(m.subarray(ND_ROUTER));
  if (m.length < ND_ROUTER || options === null) return;
  const router = h.src as Ip6;
  if (!isLinkLocal(router)) return;
  const { link6 } = i;
  const r = ndRouter.fromBuffer(m);
  learn(i, router, linkOption(options, NDOPT_SOURCE));
  if (r.lifetime === 0) link6.routers.delete(router);
  else if (link6.routers.has(router) || link6.routers.size < ROUTERS) {
    const bits = (r.flags >>> 3) & 3;
    link6.routers.set(router, {
      until: after(r.lifetime),
      preference: bits === 1 ? 1 : bits === 3 ? -1 : 0,
    });
  }
  if (r.hopLimit !== 0) link6.hopLimit = r.hopLimit;
  const made: string[] = [];
  for (const o of options) {
    if (o.type === NDOPT_MTU && o.data.length === 8) {
      const mtu = icmp.fromBuffer(o.data).rest;
      if (mtu >= IP6_MTU_MIN && mtu <= i.nic.mtu) link6.mtu = mtu;
    }
    if (o.type !== NDOPT_PREFIX || o.data.length !== 32) continue;
    const p = ndPrefix.fromBuffer(o.data);
    if (
      isLinkLocal(p.prefix) ||
      isMulticast(p.prefix) ||
      p.prefixLength > 128 ||
      p.prefixLength === 0
    )
      continue;
    if (p.flags & PREFIX_ON_LINK) {
      if (p.valid === 0) link6.prefixes.delete(p.prefix);
      else if (link6.prefixes.has(p.prefix) || link6.prefixes.size < PREFIXES)
        link6.prefixes.set(p.prefix, {
          length: p.prefixLength,
          until: after(p.valid),
        });
    }
    if (
      (p.flags & PREFIX_AUTONOMOUS) === 0 ||
      p.preferred > p.valid ||
      p.prefixLength !== 64
    )
      continue;
    const ip = eui64(p.prefix, i.nic.mac);
    const there = link6.addresses.find((a) => a.ip === ip);
    const valid = after(p.valid);
    if (there !== undefined) {
      there.preferred = after(p.preferred);
      const least = timeNow() + LIFE_MIN;
      if (valid > least || valid > there.valid) there.valid = valid;
      else if (there.valid > least) there.valid = least;
    } else if (p.valid > 0 && link6.addresses.length < ADDRESSES) {
      addAddress(i, ip, 64, after(p.preferred), valid);
      made.push(`${formatIp(ip)}/64`);
    }
  }
  if (made.length > 0)
    netLog(
      i.name,
      `IPv6: ${made.join(" ")}${r.lifetime > 0 ? `, gateway ${formatIp(withoutZone(router))}` : ""}`,
    );
  configured(i);
}

// ---------------------------------------------------------------- packets in

/** Whether a header's options are all ones that may be skipped (RFC 8200 4.2). */
function skippable(options: Uint8Array): boolean {
  for (let k = 0; k < options.length;) {
    const type = options[k];
    if (type === 0) {
      k++;
      continue;
    }
    const next = k + 2 + (options[k + 1] ?? 0);
    if (next > options.length || type >>> 6 !== 0) return false;
    k = next;
  }
  return true;
}

/** What's after the extension headers, and where in the packet it starts; null if there's nothing for us. */
function afterExtensions(
  packet: Uint8Array,
  nextHeader: number,
): { protocol: number; at: number } | null {
  let protocol = nextHeader;
  let at = IP6_HEADER;
  for (;;) {
    if (
      protocol !== IP6_HOP_BY_HOP &&
      protocol !== IP6_ROUTING &&
      protocol !== IP6_OPTIONS &&
      protocol !== IP6_FRAGMENT
    )
      return protocol === IP6_NONE ? null : { protocol, at };
    // (Hop-by-hop options come first, or not at all.)
    if (protocol === IP6_HOP_BY_HOP && at !== IP6_HEADER) return null;
    if (at + 8 > packet.length) return null;
    const length =
      protocol === IP6_FRAGMENT ? 8 : 8 + (packet[at + 1] ?? 0) * 8;
    if (at + length > packet.length) return null;
    if (protocol === IP6_ROUTING) {
      if (packet[at + 3] !== 0) return null;
    } else if (protocol === IP6_FRAGMENT) {
      // One that's the whole packet is no fragment (RFC 6946).
      if ((((packet[at + 2] << 8) | packet[at + 3]) & 0xfff9) !== 0)
        return null;
    } else if (!skippable(packet.subarray(at + 2, at + length))) return null;
    protocol = packet[at];
    at += length;
  }
}

/** `verified`: the card checked the TCP or UDP checksum. */
export function input6(i: Iface, packet: Uint8Array, verified: boolean): void {
  if (!usable(i)) return;
  i.stats.ipIn++;
  if (packet.length < IP6_HEADER || packet[0] >>> 4 !== 6)
    return void i.stats.ipDropped++;
  const h = ipv6.fromBuffer(packet);
  const end = IP6_HEADER + h.payloadLength;
  const src = withZone(h.src, i.index);
  const dst = withZone(h.dst, i.index);
  if (
    end > packet.length ||
    isMulticast(src) ||
    isLoopback(src) ||
    isMapped(src) ||
    // (One that isn't ours yet is whoever's says so from it.)
    i.link6.addresses.some((a) => a.ready && a.ip === src) ||
    !(isMulticast(dst) ? i.link6.groups.has(dst) : i.has(dst))
  )
    return void i.stats.ipDropped++;
  const inner = afterExtensions(packet.subarray(0, end), h.nextHeader);
  if (inner === null) return void i.stats.ipDropped++;
  const { protocol } = inner;
  const payload = packet.subarray(inner.at, end);
  const header = { src, dst, protocol, ttl: h.hopLimit };
  if (protocol === IP_ICMP6) return icmp6Input(i, header, payload);
  // (Only Neighbor Discovery has a use for what has no sender.)
  if (isAny(src)) return void i.stats.ipDropped++;
  transports.get(protocol)?.input(i, header, payload, verified);
}

const UNREACHABLE = [
  "Destination Net Unreachable",
  "Communication Administratively Prohibited",
  "Destination Host Unreachable",
  "Destination Host Unreachable",
  "Destination Port Unreachable",
  "Communication Administratively Prohibited",
  "Destination Net Unreachable",
];

function icmp6Input(i: Iface, h: IpHeader, m: Uint8Array): void {
  if (m.length < 8 || pseudoChecksum(h.src, h.dst, IP_ICMP6, m) !== 0)
    return void i.stats.ipDropped++;
  i.stats.icmpIn++;
  const { type, code, rest } = icmp.fromBuffer(m);
  if (
    type >= ICMP6_ROUTER_SOLICITATION &&
    type <= ICMP6_NEIGHBOR_ADVERTISEMENT
  ) {
    if (h.ttl !== HERE || code !== 0) return;
    if (type === ICMP6_ROUTER_ADVERTISEMENT) routerAdvertised(i, h, m);
    else if (type === ICMP6_NEIGHBOR_SOLICITATION) neighborSolicited(i, h, m);
    else if (type === ICMP6_NEIGHBOR_ADVERTISEMENT) neighborAdvertised(i, h, m);
    return;
  }
  const src = h.src as Ip6;
  const dst = h.dst as Ip6;
  switch (type) {
    case ICMP6_MLD_QUERY:
      return groupsQueried(i, h, m);
    case ICMP6_ECHO_REQUEST: {
      if (isAny(src) || isMulticast(dst)) return;
      const reply = m.slice();
      reply[0] = ICMP6_ECHO_REPLY;
      reply[2] = reply[3] = 0;
      i.stats.icmpOut++;
      send6(src, IP_ICMP6, icmp6(dst, src, reply), {
        iface: i,
        src: dst,
      }).catch(() => {});
      return;
    }
    case ICMP6_ECHO_REPLY:
      return echoReplied(rest >>> 16, rest & 0xffff, src, h.ttl, m.length);
    case ICMP6_UNREACHABLE:
      return refused(
        i,
        src,
        m,
        UNREACHABLE[code] ?? `Destination Unreachable (code ${code})`,
      );
    case ICMP6_TIME_EXCEEDED:
      return refused(i, src, m, "Time to live exceeded");
    case ICMP6_TOO_BIG:
      return tooBig(i, src, m, Math.max(rest, IP6_MTU_MIN));
  }
}

/** The packet an error is about, as much as it has of it; null if it isn't one we can have sent. */
function original(
  i: Iface,
  m: Uint8Array,
): { h: IpHeader; head: Uint8Array } | null {
  const orig = m.subarray(8);
  if (orig.length < IP6_HEADER + 8) return null;
  const o = ipv6.fromBuffer(orig);
  const src = withZone(o.src, i.index);
  if (!i.has(src)) return null;
  return {
    h: {
      src,
      dst: withZone(o.dst, i.index),
      protocol: o.nextHeader,
      ttl: o.hopLimit,
    },
    head: orig.subarray(IP6_HEADER),
  };
}

/** An error about a packet of ours: who sent it is told. */
function refused(i: Iface, from: Ip6, m: Uint8Array, message: string): void {
  const o = original(i, m);
  if (o === null) return;
  if (o.h.protocol !== IP_ICMP6)
    return transports.get(o.h.protocol)?.error?.(o.h, o.head, message, from);
  const { type, rest } = icmp.fromBuffer(o.head);
  if (type === ICMP6_ECHO_REQUEST)
    echoFailed(rest >>> 16, rest & 0xffff, o.h.dst, from, message);
}

function tooBig(i: Iface, from: Ip6, m: Uint8Array, mtu: number): void {
  const o = original(i, m);
  if (o === null || mtu >= i.link6.mtu) return;
  const dst = o.h.dst as Ip6;
  const { type, rest } = icmp.fromBuffer(o.head);
  // Believed only of what we did send, so that not anyone can make us send less.
  const ours =
    o.h.protocol === IP_ICMP6
      ? type === ICMP6_ECHO_REQUEST
      : (transports.get(o.h.protocol)?.tooBig?.(o.h, o.head, mtu) ?? false);
  if (!ours) return;
  paths.delete(dst);
  if (paths.size >= PATHS)
    for (const oldest of paths.keys()) {
      paths.delete(oldest);
      break;
    }
  paths.set(dst, { mtu, until: timeNow() + PATH_LIFETIME });
  if (o.h.protocol === IP_ICMP6)
    echoFailed(
      rest >>> 16,
      rest & 0xffff,
      dst,
      from,
      `Packet too big (MTU ${mtu})`,
    );
}
