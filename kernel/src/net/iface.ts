// Interfaces: a NIC (nic.ts) as the network stack sees it, and what IPv4
// (stack.ts) and IPv6 (ip6.ts) both need of the stack: the interfaces there
// are and who watches them, the log, frames going out, and the protocols
// above IP (transports: UDP, TCP), which get their packets from either.
import { print, timeNow } from "jsos:intrinsics";
import { isIp6, zoneNames } from "./addr";
import type { Ip6, IpAddress } from "./addr";
import type { Nic, Offload } from "./nic";
import { ETH_HEADER, concat, ethernet } from "./packets";

/** A cached MAC, or one being asked for: `pending` settles with it, `wake` ends the wait for the reply early. */
export type ArpEntry = {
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

/** An IPv6 address of ours. Its times are timeNow()'s, Infinity for ever. */
export type Address6 = {
  /** With its zone, if it's link-local. */
  ip: Ip6;
  prefix: number;
  /** Nobody else has it (until that's known, nothing is sent from it or taken for it). */
  ready: boolean;
  /** Until then new connections are made from it, and until then it's ours. */
  preferred: number;
  valid: number;
};

/** What IPv6 knows of an interface's link (ip6.ts keeps it). */
export class Link6 {
  readonly addresses: Address6[] = [];
  /** Prefixes whose addresses are on the link, until when. */
  readonly prefixes = new Map<Ip6, { length: number; until: number }>();
  /** Default routers, how long for, and how much they're to be preferred (RFC 4191: -1, 0, 1). */
  readonly routers = new Map<Ip6, { until: number; preference: number }>();
  /** Neighbours' MACs, as the ARP cache has IPv4's. */
  readonly neighbours = new Map<Ip6, ArpEntry>();
  /** The multicast groups it's in, and for how many reasons. */
  readonly groups = new Map<Ip6, number>();
  /** What routers say: the link's MTU, packets' hop limit. */
  mtu: number;
  hopLimit = 64;
  /** It bumps when the link goes up or down, which ends what was begun before. */
  run = 0;
  constructor(mtu: number) {
    this.mtu = mtu;
  }
}

let lastIndex = 1;

/** A NIC as the stack sees it. */
export class Iface {
  /** Its number, which is its own as long as the system runs: link-local addresses' zone (1 is the loopback interface's, which only programs have). */
  readonly index = ++lastIndex;
  /** Our address (0: none yet), its prefix length, the default gateway (0: none), DNS servers. */
  ip = 0;
  prefix = 0;
  gateway = 0;
  dns: number[] = [];
  /** How it got its address, for ifconfig: "DHCP from 10.0.2.2, lease 86400 s", "DHCP: discovering". */
  how = "";
  readonly arp = new Map<number, ArpEntry>();
  readonly link6: Link6;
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
  constructor(readonly nic: Nic) {
    this.link6 = new Link6(nic.mtu);
    zoneNames.set(nic.name, this.index);
  }
  get name(): string {
    return this.nic.name;
  }
  /** Its IPv6 addresses that can be used. */
  get ip6(): Address6[] {
    const now = timeNow();
    return this.link6.addresses.filter((a) => a.ready && a.valid > now);
  }
  /** Whether `ip` is its address. */
  has(ip: IpAddress): boolean {
    if (isIp6(ip)) return this.ip6.some((a) => a.ip === ip);
    return ip !== 0 && ip === this.ip;
  }
}

/** The interfaces there are, in the order they came (stack.ts adds and removes them). */
export const ifaces: Iface[] = [];
export type IfaceWatcher = {
  added?: (i: Iface) => void;
  removed?: (i: Iface) => void;
  link?: (i: Iface, up: boolean) => void;
  configured?: (i: Iface) => void;
};
export const ifaceWatchers: IfaceWatcher[] = [];

export function allIfaces(): readonly Iface[] {
  return ifaces;
}

/** Told about every interface (those there are first), its link going up and down, its addresses changing, and its going away. */
export function watchIfaces(w: IfaceWatcher): void {
  ifaceWatchers.push(w);
  for (const i of ifaces) {
    w.added?.(i);
    if (i.nic.link) w.link?.(i, true);
  }
}

/** Its addresses have changed. */
export function configured(i: Iface): void {
  for (const w of ifaceWatchers) w.configured?.(i);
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

/** A failure to send or a reply that says so: what happened and who said it. */
export class NetError extends Error {
  constructor(
    message: string,
    /** Who said so (our address when it was us: no ARP reply, no route). */
    readonly from: IpAddress = 0,
  ) {
    super(message);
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

// ---------------------------------------------------------------- what goes out

export function sendFrame(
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

/**
 * `checksumAt`: where the payload's TCP or UDP checksum field is, holding
 * the pseudo-header's sum (pseudoSum): the rest is worked out as the frame
 * goes, by the card if it can. `tso`: the payload is a TCP segment for the
 * card to cut into ones of `mss` bytes of data after `headerLength` bytes
 * of TCP header (only for cards that do TSO; it may be over the MTU).
 */
export type IpSendOptions = {
  iface?: Iface;
  src?: IpAddress;
  ttl?: number;
  checksumAt?: number;
  tso?: { mss: number; headerLength: number };
};

/** What's asked of the card for a packet whose IP header has `ipHeader` bytes. */
export function offloadOf(
  opts: IpSendOptions,
  ipHeader: number,
  udp: boolean,
  ip6: boolean,
): Offload | undefined {
  if (opts.checksumAt === undefined) return undefined;
  const { tso } = opts;
  return {
    csumStart: ETH_HEADER + ipHeader,
    csumOffset: opts.checksumAt,
    udp,
    tso:
      tso === undefined
        ? undefined
        : {
            mss: tso.mss,
            headerLength: ETH_HEADER + ipHeader + tso.headerLength,
            ip6,
          },
  };
}

// ---------------------------------------------------------------- the protocols above IP

/** What a transport protocol is told of a packet's IP header, whichever IP it is. */
export type IpHeader = {
  src: IpAddress;
  dst: IpAddress;
  protocol: number;
  ttl: number;
};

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
    from: IpAddress,
  ) => void;
  /** IPv6: a packet it sent was too big for the way there. Whether it was one it had sent, by what it knows. */
  tooBig?: (orig: IpHeader, head: Uint8Array, mtu: number) => boolean;
};
export const transports = new Map<number, IpProtocol>();
