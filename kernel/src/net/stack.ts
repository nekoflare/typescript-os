// The network stack: Ethernet, ARP, IPv4, ICMP and UDP over every NIC
// (nic.ts) whatever its driver. One stack for all of them: each NIC gets an
// interface here (its address, prefix, gateway and DNS servers, which DHCP
// fills in, dhcp.ts, and its ARP cache), and packets go out of the one
// whose subnet has the destination, else the first with a gateway.
//
// What it does:
// - Ethernet: frames for our MAC or broadcast; IPv4 and ARP.
// - ARP: answers requests for our address, learns from what it sees of its
//   own subnet (so many entries), and resolves next hops (3 requests, a
//   second apart), queuing nothing: sends wait on the resolution.
// - IPv4: checks headers and checksums, takes packets for our address and
//   the broadcasts, and (while an interface has none) DHCP's replies to
//   anyone; none from addresses that can't send (broadcast, multicast,
//   loopback, our own), no fragments (dropped) and no options sent.
// - ICMP: answers echo requests; echo replies, unreachables and time
//   exceeded go to ping().
// - UDP: ports bound with udpBind; checksums checked when there are.
// - Other protocols (TCP: tcp.ts) register with ipProtocol and get their
//   packets and the ICMP errors about the packets they sent.
//
// Headers are restructure Structs (packets.ts).
import { print, timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import {
  BROADCAST,
  formatIp,
  isLoopback,
  isMulticast,
  sameSubnet,
  subnetBroadcast,
} from "./addr";
import { formatMac, onNic } from "./nic";
import type { Nic, Offload } from "./nic";
import {
  ARP_REPLY,
  ARP_REQUEST,
  ETH_ARP,
  ETH_HEADER,
  ETH_IPV4,
  ICMP_ECHO_REPLY,
  ICMP_ECHO_REQUEST,
  ICMP_TIME_EXCEEDED,
  ICMP_UNREACHABLE,
  IP_HEADER,
  IP_ICMP,
  IP_MF,
  IP_OFFSET,
  IP_UDP,
  arp,
  checksum,
  concat,
  decodeWhole,
  ethernet,
  icmp,
  icmpEcho,
  ipv4,
  pseudoChecksum,
  pseudoSum,
  udp,
} from "./packets";

const BROADCAST_MAC = new Uint8Array([255, 255, 255, 255, 255, 255]);
const ZERO_MAC = new Uint8Array(6);
const ARP_TRIES = 3;
const ARP_TIMEOUT = 1000;
/** How long a resolved ARP entry is believed (ms). */
const ARP_LIFETIME = 5 * 60 * 1000;
/** Entries an interface's cache has at most. */
const ARP_ENTRIES = 512;
/** Where DHCP's replies come to. */
const DHCP_CLIENT = 68;

/** A cached MAC, or one being asked for: `pending` settles with it, `wake` ends the wait for the reply early. */
type ArpEntry = {
  mac: Uint8Array | null;
  at: number;
  pending: Promise<Uint8Array> | null;
  wake: (() => void) | null;
};

export type NetStats = {
  ipIn: number;
  ipOut: number;
  ipDropped: number;
  icmpIn: number;
  icmpOut: number;
  udpIn: number;
  udpOut: number;
  udpNoPort: number;
};

/** A NIC as the stack sees it. */
export class Iface {
  /** Our address (0: none yet), its prefix length, the default gateway (0: none), DNS servers. */
  ip = 0;
  prefix = 0;
  gateway = 0;
  dns: number[] = [];
  /** How it got its address, for ifconfig: "DHCP from 10.0.2.2, lease 86400 s", "DHCP: discovering". */
  how = "";
  readonly arp = new Map<number, ArpEntry>();
  readonly stats: NetStats = {
    ipIn: 0,
    ipOut: 0,
    ipDropped: 0,
    icmpIn: 0,
    icmpOut: 0,
    udpIn: 0,
    udpOut: 0,
    udpNoPort: 0,
  };
  constructor(readonly nic: Nic) {}
  get name(): string {
    return this.nic.name;
  }
}

const ifaces: Iface[] = [];
type IfaceWatcher = {
  added?: (i: Iface) => void;
  removed?: (i: Iface) => void;
  link?: (i: Iface, up: boolean) => void;
  configured?: (i: Iface) => void;
};
const ifaceWatchers: IfaceWatcher[] = [];

export function allIfaces(): readonly Iface[] {
  return ifaces;
}

/** Told about every interface (those there are first), its link going up and down, its address changing, and its going away. */
export function watchIfaces(w: IfaceWatcher): void {
  ifaceWatchers.push(w);
  for (const i of ifaces) {
    w.added?.(i);
    if (i.nic.link) w.link?.(i, true);
  }
}

/** So many of something per second. */
export class Rate {
  private n = 0;
  private from = 0;
  constructor(private readonly perSecond: number) {}
  /** Whether there may be one more now. */
  allow(): boolean {
    const now = timeNow();
    if (now - this.from >= 1000) {
      this.from = now;
      this.n = 0;
    }
    return ++this.n <= this.perSecond;
  }
}

// ---------------------------------------------------------------- log

// Until the boot has settled, lines are kept per interface and printed in
// order of interface (flushNetLog): drivers start concurrently, and the
// boot log is compared line by line.
let held: { name: string; text: string }[] | null = [];

/** Prints "net eth0: ..." (held back while the boot settles). */
export function netLog(name: string, text: string): void {
  if (held !== null) held.push({ name, text });
  else print(`${name}: ${text}`);
}

/** Prints what was held back, an interface at a time, and from now on prints as it comes. */
export function flushNetLog(): void {
  if (held === null) return;
  const lines = held;
  held = null;
  const names = [...new Set(lines.map((l) => l.name))].sort();
  for (const n of names)
    for (const l of lines) if (l.name === n) print(`${l.name}: ${l.text}`);
}

// ---------------------------------------------------------------- Ethernet

function sendFrame(
  i: Iface,
  dst: Uint8Array,
  type: number,
  payload: Uint8Array,
  offload?: Offload,
): boolean {
  return i.nic.send(
    concat(ethernet.toBuffer({ dst, src: i.nic.mac, type }), payload),
    offload,
  );
}

function sameMac(a: Uint8Array, b: Uint8Array): boolean {
  for (let k = 0; k < 6; k++) if (a[k] !== b[k]) return false;
  return true;
}

/** Lines about packets that can't be read. */
const complaints = new Rate(2);

function input(i: Iface, frame: Uint8Array, verified: boolean): void {
  if (frame.length < ETH_HEADER) return;
  const eth = ethernet.fromBuffer(frame);
  const broadcast = sameMac(eth.dst, BROADCAST_MAC);
  if (!broadcast && !sameMac(eth.dst, i.nic.mac)) return;
  const payload = frame.subarray(ETH_HEADER);
  try {
    if (eth.type === ETH_ARP) arpInput(i, payload);
    else if (eth.type === ETH_IPV4) ipInput(i, payload, broadcast, verified);
  } catch (e) {
    // A malformed packet is dropped, not a crash.
    i.stats.ipDropped++;
    if (complaints.allow())
      print(
        `${i.name}: dropped a packet: ${e instanceof Error ? e.message : String(e)}`,
      );
  }
}

// ---------------------------------------------------------------- ARP

function arpSend(
  i: Iface,
  op: number,
  tha: Uint8Array,
  tpa: number,
  dst: Uint8Array,
): void {
  const body = arp.toBuffer({
    htype: 1,
    ptype: ETH_IPV4,
    hlen: 6,
    plen: 4,
    op,
    sha: i.nic.mac,
    spa: i.ip,
    tha,
    tpa,
  });
  sendFrame(i, dst, ETH_ARP, body);
}

function arpInput(i: Iface, payload: Uint8Array): void {
  if (payload.length < 28) return;
  const a = arp.fromBuffer(payload);
  if (a.htype !== 1 || a.ptype !== ETH_IPV4 || a.hlen !== 6 || a.plen !== 4)
    return;
  // RFC 826: update an entry we have; add one if it was meant for us.
  // (Only of those on the link, with an address of their own. RFC 5227's
  // probes, from 0.0.0.0, get their answer.)
  if ((a.sha[0] & 1) !== 0 || i.ip === 0) return;
  const forUs = a.tpa === i.ip;
  const e = i.arp.get(a.spa);
  if (
    (sameSubnet(i.ip, a.spa, i.prefix) || a.spa === i.gateway) &&
    a.spa !== i.ip &&
    !isBroadcast(i, a.spa) &&
    (e !== undefined || (forUs && arpRoom(i)))
  ) {
    i.arp.set(a.spa, { mac: a.sha, at: timeNow(), pending: null, wake: null });
    if (e !== undefined && e.wake !== null) e.wake();
  } else if (a.spa !== 0) return;
  if (a.op === ARP_REQUEST && forUs) arpSend(i, ARP_REPLY, a.sha, a.spa, a.sha);
}

/** Whether the cache has room for one more entry, if need be where the oldest was. */
function arpRoom(i: Iface): boolean {
  if (i.arp.size < ARP_ENTRIES) return true;
  for (const [ip, e] of i.arp)
    if (e.mac !== null && ip !== i.gateway) {
      i.arp.delete(ip);
      return true;
    }
  return false;
}

/** Whether `ip` is everyone on the interface's link. */
function isBroadcast(i: Iface, ip: number): boolean {
  return (
    ip === BROADCAST ||
    (i.prefix > 0 && i.prefix < 31 && ip === subnetBroadcast(i.ip, i.prefix))
  );
}

/** The MAC of `ip`, on the link of `i`: from the cache, or asked for. */
export function resolveMac(i: Iface, ip: number): Promise<Uint8Array> {
  if (isBroadcast(i, ip)) return Promise.resolve(BROADCAST_MAC);
  const e = i.arp.get(ip);
  if (e !== undefined && e.mac !== null && timeNow() - e.at < ARP_LIFETIME)
    return Promise.resolve(e.mac);
  if (e !== undefined && e.pending !== null) return e.pending;
  if (e === undefined && !arpRoom(i) && ip !== i.gateway)
    return Promise.reject(new NetError("Destination Host Unreachable", i.ip));
  const entry: ArpEntry = { mac: null, at: 0, pending: null, wake: null };
  entry.pending = (async () => {
    for (let t = 0; t < ARP_TRIES; t++) {
      arpSend(i, ARP_REQUEST, ZERO_MAC, ip, BROADCAST_MAC);
      await Promise.race([
        sleep(ARP_TIMEOUT),
        new Promise<void>((wake) => (entry.wake = wake)),
      ]);
      const now = i.arp.get(ip);
      if (now !== undefined && now.mac !== null) return now.mac;
    }
    if (i.arp.get(ip) === entry) i.arp.delete(ip);
    throw new NetError("Destination Host Unreachable", i.ip);
  })();
  i.arp.set(ip, entry);
  return entry.pending;
}

// ---------------------------------------------------------------- IPv4

/** A failure to send or a reply that says so: what happened and who said it. */
export class NetError extends Error {
  constructor(
    message: string,
    /** Who said so (our address when it was us: no ARP reply, no route). */
    readonly from = 0,
  ) {
    super(message);
  }
}

// Packets' identification: nothing that tells one receiver what others get.
const ids = new Uint16Array(256);
let idsUsed = ids.length;
function packetId(): number {
  if (idsUsed === ids.length) {
    crypto.getRandomValues(ids);
    idsUsed = 0;
  }
  return ids[idsUsed++];
}

/** The interface for `dst`: the one whose subnet has it, else the first with a gateway. Null: no route. */
export function route(dst: number): Iface | null {
  if (isLoopback(dst)) return null;
  for (const i of ifaces)
    if (i.ip !== 0 && i.nic.link && sameSubnet(i.ip, dst, i.prefix)) return i;
  for (const i of ifaces)
    if (i.ip !== 0 && i.nic.link && i.gateway !== 0) return i;
  return null;
}

/**
 * `checksumAt`: where the payload's TCP or UDP checksum field is, holding
 * the pseudo-header's sum (pseudoSum): the rest is worked out as the frame
 * goes, by the card if it can. `tso`: the payload is a TCP segment for the
 * card to cut into ones of `mss` bytes of data after `headerLength` bytes
 * of TCP header (only for cards that do TSO; it may be over the MTU).
 */
export type IpSendOptions = {
  iface?: Iface;
  src?: number;
  ttl?: number;
  checksumAt?: number;
  tso?: { mss: number; headerLength: number };
};

/**
 * Sends an IPv4 packet with `payload` to `dst`, through `opts.iface` (or
 * the route) to `dst` itself if it's on the link, else to the gateway.
 * Rejects with a NetError if there's no route or the next hop doesn't
 * answer ARP.
 */
export async function ipSend(
  dst: number,
  protocol: number,
  payload: Uint8Array,
  opts: IpSendOptions = {},
): Promise<void> {
  const i = opts.iface ?? route(dst);
  if (i === undefined || i === null)
    throw new NetError("Network is unreachable");
  const onLink =
    dst === BROADCAST || (i.ip !== 0 && sameSubnet(i.ip, dst, i.prefix));
  if (!onLink && i.gateway === 0)
    throw new NetError("Network is unreachable", i.ip);
  const mac = await resolveMac(i, onLink ? dst : i.gateway);
  const max = opts.tso !== undefined ? 0xffff : i.nic.mtu;
  if (IP_HEADER + payload.length > max)
    throw new NetError(`Message too long (MTU ${i.nic.mtu})`, i.ip);
  const header = {
    versionIhl: 0x45,
    tos: 0,
    totalLength: IP_HEADER + payload.length,
    id: packetId(),
    flagsFragment: 0,
    ttl: opts.ttl ?? 64,
    protocol,
    checksum: 0,
    src: opts.src ?? i.ip,
    dst,
  };
  header.checksum = checksum(ipv4.toBuffer(header));
  i.stats.ipOut++;
  const offload =
    opts.checksumAt === undefined
      ? undefined
      : {
          csumStart: ETH_HEADER + IP_HEADER,
          csumOffset: opts.checksumAt,
          udp: protocol === IP_UDP,
          tso:
            opts.tso === undefined
              ? undefined
              : {
                  mss: opts.tso.mss,
                  headerLength: ETH_HEADER + IP_HEADER + opts.tso.headerLength,
                },
        };
  sendFrame(i, mac, ETH_IPV4, concat(ipv4.toBuffer(header), payload), offload);
}

/** Whether nobody can have sent a packet from `src`. */
function impossibleSource(i: Iface, src: number): boolean {
  return (
    src >>> 24 === 0 ||
    src >>> 28 >= 14 ||
    isLoopback(src) ||
    (i.ip !== 0 && (src === i.ip || isBroadcast(i, src)))
  );
}

/** `verified`: the card checked the TCP or UDP checksum. */
function ipInput(
  i: Iface,
  packet: Uint8Array,
  broadcast: boolean,
  verified: boolean,
): void {
  i.stats.ipIn++;
  if (packet.length < IP_HEADER) return void i.stats.ipDropped++;
  const h = ipv4.fromBuffer(packet);
  const ihl = (h.versionIhl & 15) * 4;
  if (
    h.versionIhl >>> 4 !== 4 ||
    ihl < IP_HEADER ||
    h.totalLength < ihl ||
    h.totalLength > packet.length
  )
    return void i.stats.ipDropped++;
  if (checksum(packet.subarray(0, ihl)) !== 0) return void i.stats.ipDropped++;
  // No reassembly.
  if (h.flagsFragment & (IP_MF | IP_OFFSET)) return void i.stats.ipDropped++;
  const payload = packet.subarray(ihl, h.totalLength);
  // (What's for one address comes in a frame for one: RFC 1122 3.3.6.)
  const ours =
    i.ip === 0
      ? h.protocol === IP_UDP &&
        payload.length >= 8 &&
        ((payload[2] << 8) | payload[3]) === DHCP_CLIENT
      : h.dst === i.ip
        ? !broadcast
        : isBroadcast(i, h.dst);
  if (
    !ours ||
    impossibleSource(i, h.src) ||
    isMulticast(h.dst) ||
    isLoopback(h.dst)
  )
    return void i.stats.ipDropped++;
  if (h.protocol === IP_ICMP) icmpInput(i, h, payload);
  else if (h.protocol === IP_UDP) udpInput(i, h, payload, verified);
  else protocols.get(h.protocol)?.input(i, h, payload, verified);
}

export type IpHeader = ReturnType<typeof ipv4.fromBuffer>;

/** A transport protocol above IP: its packets, and ICMP errors about the ones it sent (the original header and the first bytes of its payload). */
export type IpProtocol = {
  /** `verified`: the card checked its checksum. */
  input: (
    i: Iface,
    h: IpHeader,
    payload: Uint8Array,
    verified: boolean,
  ) => void;
  error?: (
    orig: IpHeader,
    head: Uint8Array,
    message: string,
    from: number,
  ) => void;
};
const protocols = new Map<number, IpProtocol>();

/** Takes the packets of IP protocol `protocol` (6: TCP). */
export function ipProtocol(protocol: number, p: IpProtocol): void {
  if (protocol === IP_ICMP || protocol === IP_UDP || protocols.has(protocol))
    throw new Error(`IP protocol ${protocol} is taken`);
  protocols.set(protocol, p);
}

// ---------------------------------------------------------------- ICMP

type PingWaiter = {
  dst: number;
  resolve: (r: PingResult) => void;
  sent: number;
};
const pings = new Map<number, PingWaiter>();

export type PingResult =
  | { kind: "reply"; from: number; ttl: number; bytes: number; ms: number }
  | { kind: "error"; from: number; message: string }
  | { kind: "timeout" };

const UNREACHABLE = [
  "Destination Net Unreachable",
  "Destination Host Unreachable",
  "Destination Protocol Unreachable",
  "Destination Port Unreachable",
  "Frag needed and DF set",
  "Source Route Failed",
];

function icmpInput(i: Iface, h: IpHeader, payload: Uint8Array): void {
  if (payload.length < 8 || checksum(payload) !== 0)
    return void i.stats.ipDropped++;
  i.stats.icmpIn++;
  const m = icmp.fromBuffer(payload);
  if (m.type === ICMP_ECHO_REQUEST && m.code === 0) {
    // Not to broadcasts (smurf), and only once we have an address.
    if (i.ip === 0 || h.dst !== i.ip) return;
    const req = decodeWhole(icmpEcho, payload);
    const reply = {
      type: ICMP_ECHO_REPLY,
      code: 0,
      checksum: 0,
      id: req.id,
      seq: req.seq,
      data: req.data,
    };
    reply.checksum = checksum(icmpEcho.toBuffer(reply));
    i.stats.icmpOut++;
    ipSend(h.src, IP_ICMP, icmpEcho.toBuffer(reply), { iface: i }).catch(
      () => {},
    );
    return;
  }
  if (m.type === ICMP_ECHO_REPLY) {
    const rep = decodeWhole(icmpEcho, payload);
    const key = (rep.id << 16) | rep.seq;
    const w = pings.get(key);
    if (w === undefined || (w.dst !== h.src && !isBroadcast(i, w.dst))) return;
    pings.delete(key);
    w.resolve({
      kind: "reply",
      from: h.src,
      ttl: h.ttl,
      bytes: payload.length,
      ms: timeNow() - w.sent,
    });
    return;
  }
  if (m.type === ICMP_UNREACHABLE || m.type === ICMP_TIME_EXCEEDED) {
    // The original packet's header and first 8 bytes follow: an echo request of ours?
    const orig = payload.subarray(8);
    if (orig.length < IP_HEADER + 8) return;
    const oh = ipv4.fromBuffer(orig);
    if (i.ip === 0 || oh.src !== i.ip) return;
    const message =
      m.type === ICMP_TIME_EXCEEDED
        ? "Time to live exceeded"
        : (UNREACHABLE[m.code] ?? `Destination Unreachable (code ${m.code})`);
    if (oh.protocol !== IP_ICMP) {
      const ihl = (oh.versionIhl & 15) * 4;
      if (oh.protocol === IP_UDP)
        udpError(oh, orig.subarray(ihl), message, h.src);
      else
        protocols
          .get(oh.protocol)
          ?.error?.(oh, orig.subarray(ihl), message, h.src);
      return;
    }
    const oe = decodeWhole(
      icmpEcho,
      orig.subarray((oh.versionIhl & 15) * 4, (oh.versionIhl & 15) * 4 + 8),
    );
    const key = (oe.id << 16) | oe.seq;
    const w = pings.get(key);
    if (w === undefined || w.dst !== oh.dst) return;
    pings.delete(key);
    w.resolve({ kind: "error", from: h.src, message });
  }
}

/**
 * Sends an ICMP echo request to `dst` with `size` bytes of data and waits
 * up to `timeout` ms for the reply. Never rejects: a failure to send (no
 * route, no ARP reply) is an "error" result.
 */
export async function ping(
  dst: number,
  id: number,
  seq: number,
  size = 56,
  timeout = 1000,
): Promise<PingResult> {
  const data = new Uint8Array(size);
  for (let k = 0; k < size; k++) data[k] = (k + 0x10) & 0xff;
  const msg = {
    type: ICMP_ECHO_REQUEST,
    code: 0,
    checksum: 0,
    id: id & 0xffff,
    seq: seq & 0xffff,
    data,
  };
  msg.checksum = checksum(icmpEcho.toBuffer(msg));
  const key = ((id & 0xffff) << 16) | (seq & 0xffff);
  let resolve!: (r: PingResult) => void;
  const result = new Promise<PingResult>((res) => (resolve = res));
  const sent = timeNow();
  pings.set(key, { dst, resolve, sent });
  try {
    await ipSend(dst, IP_ICMP, icmpEcho.toBuffer(msg));
    const i = route(dst);
    if (i !== null) i.stats.icmpOut++;
  } catch (e) {
    pings.delete(key);
    return {
      kind: "error",
      from: e instanceof NetError ? e.from : 0,
      message: e instanceof Error ? e.message : String(e),
    };
  }
  const left = Math.max(0, timeout - (timeNow() - sent));
  void sleep(left).then(() => {
    if (pings.get(key)?.resolve === resolve) {
      pings.delete(key);
      resolve({ kind: "timeout" });
    }
  });
  return result;
}

// ---------------------------------------------------------------- UDP

/** Where a datagram came from, and the interface it came in on. */
export type UdpSource = {
  iface: Iface;
  src: number;
  srcPort: number;
  dst: number;
};
/** An ICMP error about a datagram sent from a port: to whom it went and what was said. */
export type UdpError = {
  dst: number;
  dstPort: number;
  message: string;
  from: number;
};
type UdpPort = {
  handler: (data: Uint8Array, from: UdpSource) => void;
  error?: (e: UdpError) => void;
};
const ports = new Map<number, UdpPort>();

/** Takes datagrams to `port` (from any interface), and the ICMP errors about those it sent. Throws if it's taken. */
export function udpBind(
  port: number,
  handler: (data: Uint8Array, from: UdpSource) => void,
  error?: (e: UdpError) => void,
): void {
  if (ports.has(port)) throw new Error(`UDP port ${port} is in use`);
  ports.set(port, { handler, error });
}

export function udpBound(port: number): boolean {
  return ports.has(port);
}

function udpError(
  oh: IpHeader,
  head: Uint8Array,
  message: string,
  from: number,
): void {
  if (head.length < 8) return;
  const d = udp.fromBuffer(head.subarray(0, 8));
  ports
    .get(d.srcPort)
    ?.error?.({ dst: oh.dst, dstPort: d.dstPort, message, from });
}

export function udpUnbind(port: number): void {
  ports.delete(port);
}

/** Sends a datagram (opts as ipSend's: an interface and source address for one that has none yet). */
export function udpSend(
  dst: number,
  srcPort: number,
  dstPort: number,
  data: Uint8Array,
  opts: IpSendOptions = {},
): Promise<void> {
  const i = opts.iface ?? route(dst);
  const src = opts.src ?? (i !== null ? i.ip : 0);
  const length = 8 + data.length;
  // The checksum is the card's (or nic.ts's) to finish.
  const d = {
    srcPort,
    dstPort,
    length,
    checksum: pseudoSum(src, dst, IP_UDP, length),
    data,
  };
  if (i !== null) i.stats.udpOut++;
  return ipSend(dst, IP_UDP, udp.toBuffer(d), {
    ...opts,
    src,
    checksumAt: 6,
  });
}

function udpInput(
  i: Iface,
  h: IpHeader,
  payload: Uint8Array,
  verified: boolean,
): void {
  if (payload.length < 8) return void i.stats.ipDropped++;
  const d = udp.fromBuffer(payload);
  if (d.length < 8 || d.length > payload.length)
    return void i.stats.ipDropped++;
  const segment = payload.subarray(0, d.length);
  if (
    !verified &&
    d.checksum !== 0 &&
    pseudoChecksum(h.src, h.dst, IP_UDP, segment) !== 0
  )
    return void i.stats.ipDropped++;
  i.stats.udpIn++;
  const port = ports.get(d.dstPort);
  if (port === undefined) return void i.stats.udpNoPort++;
  port.handler(d.data, {
    iface: i,
    src: h.src,
    srcPort: d.srcPort,
    dst: h.dst,
  });
}

// ---------------------------------------------------------------- interfaces

/** Gives the interface an address (DHCP's), or takes it away (ip 0). */
export function configure(
  i: Iface,
  ip: number,
  prefix: number,
  gateway: number,
  dns: number[],
): void {
  i.ip = ip;
  i.prefix = prefix;
  i.gateway = gateway;
  i.dns = dns;
  if (ip === 0) i.arp.clear();
  for (const w of ifaceWatchers) w.configured?.(i);
}

/** Starts the stack: every NIC there is and will be gets an interface. */
export function startNet(): void {
  onNic(
    (nic) => {
      const i = new Iface(nic);
      ifaces.push(i);
      nic.onFrame = (f, verified) => input(i, f, verified);
      nic.onLink = (up) => {
        netLog(
          i.name,
          up ? `link up${nic.speed ? `, ${nic.speed}` : ""}` : "link down",
        );
        if (!up) i.arp.clear();
        for (const w of ifaceWatchers) w.link?.(i, up);
      };
      netLog(i.name, `${nic.describe()}, ${formatMac(nic.mac)}`);
      for (const w of ifaceWatchers) w.added?.(i);
      // A gratuitous ARP: our address, asked for by ourselves.
      nic.onAnnounce = () => {
        if (i.ip === 0) return;
        arpSend(i, ARP_REQUEST, ZERO_MAC, i.ip, BROADCAST_MAC);
        netLog(i.name, `announced ${formatIp(i.ip)}`);
      };
      if (nic.link) nic.onLink(true);
    },
    (nic) => {
      const k = ifaces.findIndex((i) => i.nic === nic);
      if (k < 0) return;
      const [i] = ifaces.splice(k, 1);
      netLog(i.name, "removed");
      for (const w of ifaceWatchers) w.removed?.(i);
    },
  );
}

/** "inet 10.0.2.15/24 ..." lines for ifconfig. */
export function describeIface(i: Iface): string[] {
  const s = i.nic.stats;
  return [
    `${i.name}: ${i.nic.describe()} (${i.nic.device.path()}), link ${i.nic.link ? `up, ${i.nic.speed}` : "down"}`,
    `    ether ${formatMac(i.nic.mac)}  mtu ${i.nic.mtu}`,
    i.ip !== 0
      ? `    inet ${formatIp(i.ip)}/${i.prefix}  broadcast ${formatIp(subnetBroadcast(i.ip, i.prefix))}${i.gateway ? `  gateway ${formatIp(i.gateway)}` : ""}`
      : "    inet (none)",
    ...(i.dns.length ? [`    dns ${i.dns.map(formatIp).join(" ")}`] : []),
    ...(i.how ? [`    ${i.how}`] : []),
    `    RX packets ${s.rxPackets}  bytes ${s.rxBytes}  dropped ${s.rxDropped}`,
    `    TX packets ${s.txPackets}  bytes ${s.txBytes}  dropped ${s.txDropped}`,
  ];
}
