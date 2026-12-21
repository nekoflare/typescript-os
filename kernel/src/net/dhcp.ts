// The DHCP client (RFC 2131): every interface whose link is up gets an
// address. INIT: DISCOVER, broadcast, until an OFFER (retried after 1, 2,
// 4, ... up to 32 s); REQUESTING: REQUEST that offer (broadcast, with the
// server's identifier) until an ACK or a NAK; BOUND: the address, prefix,
// gateway and DNS servers go to the interface. At T1 (half the lease) it
// RENEWs, unicast to the server; at T2 (7/8) REBINDs, broadcast; when the
// lease runs out the address goes and it starts over. A NAK, the link going
// down or the interface going away start over too.
//
// Messages are packets.ts's `dhcp` Struct; they go and come through the
// stack's UDP (ports 68 and 67).
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import {
  BROADCAST,
  formatIp,
  isIp6,
  isLoopback,
  isMulticast,
  prefixOf,
} from "./addr";
import {
  BOOTREQUEST,
  DHCPACK,
  DHCPDISCOVER,
  DHCPNAK,
  DHCPOFFER,
  DHCPREQUEST,
  DHCP_BROADCAST,
  DHCP_CLIENT_PORT,
  DHCP_MAGIC,
  DHCP_SERVER_PORT,
  OPT_CLIENT_ID,
  OPT_DNS,
  OPT_HOSTNAME,
  OPT_LEASE_TIME,
  OPT_MESSAGE_TYPE,
  OPT_PARAMETERS,
  OPT_REBINDING_TIME,
  OPT_RENEWAL_TIME,
  OPT_REQUESTED_IP,
  OPT_ROUTER,
  OPT_SERVER_ID,
  OPT_SUBNET_MASK,
  concat,
  dhcp,
  optAddress,
  optByte,
  optBytes,
  optSeconds,
} from "./packets";
import type { DhcpOptions } from "./packets";
import { configure, netLog, udpBind, udpSend, watchIfaces } from "./stack";
import type { Iface, UdpSource } from "./stack";

let hostname = "tsos";
/** What servers are told the system is called. */
export function setHostnameOption(name: string): void {
  hostname = name;
}
/** The shortest lease believed (s): what asks for another every moment isn't a server. */
const LEASE_MIN = 60;
const DNS_SERVERS = 8;
/** After a reply that made no sense. */
const AGAIN = 5000;

type Message = ReturnType<typeof dhcp.fromBuffer>;

/** A client per interface; `run` bumps when it starts over, which ends the old loop. */
type Client = {
  iface: Iface;
  run: number;
  /** The transaction waiting for a reply: its xid and who takes the reply. */
  xid: number;
  take: ((m: Message, type: number) => void) | null;
  /** Settles once the first try has bound or given up (boot waits on this). */
  first: Promise<void>;
  settle: () => void;
};

const clients = new Map<Iface, Client>();

function options(
  type: number,
  extra: [number, Uint8Array][],
  mac: Uint8Array,
): DhcpOptions {
  const o: DhcpOptions = new Map();
  o.set(OPT_MESSAGE_TYPE, optByte.toBuffer(type));
  o.set(OPT_CLIENT_ID, concat(new Uint8Array([1]), mac));
  for (const [code, v] of extra) o.set(code, v);
  o.set(OPT_HOSTNAME, new TextEncoder().encode(hostname));
  o.set(
    OPT_PARAMETERS,
    optBytes.toBuffer([
      OPT_SUBNET_MASK,
      OPT_ROUTER,
      OPT_DNS,
      OPT_LEASE_TIME,
      OPT_RENEWAL_TIME,
      OPT_REBINDING_TIME,
    ]),
  );
  return o;
}

function message(
  c: Client,
  type: number,
  ciaddr: number,
  extra: [number, Uint8Array][],
  broadcast: boolean,
  started: number,
): Uint8Array {
  const mac = c.iface.nic.mac;
  const chaddr = new Uint8Array(16);
  chaddr.set(mac);
  return dhcp.toBuffer({
    op: BOOTREQUEST,
    htype: 1,
    hlen: 6,
    hops: 0,
    xid: c.xid,
    secs: Math.min(0xffff, Math.floor((timeNow() - started) / 1000)),
    flags: broadcast ? DHCP_BROADCAST : 0,
    ciaddr,
    yiaddr: 0,
    siaddr: 0,
    giaddr: 0,
    chaddr,
    sname: new Uint8Array(64),
    file: new Uint8Array(128),
    magic: DHCP_MAGIC,
    options: options(type, extra, mac),
  });
}

function newXid(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0];
}

/**
 * Sends `packet` (to `dst`, from `src`) and waits for a reply of one of
 * `types` to this transaction, resending after 1, 2, 4, ... s (at most
 * `cap` s), until `deadline` (timeNow()). Null: none came, or the client
 * started over meanwhile.
 */
async function exchange(
  c: Client,
  run: number,
  packet: () => Uint8Array,
  dst: number,
  src: number,
  types: number[],
  deadline: number,
  cap = 32,
  server = 0,
): Promise<{ m: Message; type: number } | null> {
  let got: { m: Message; type: number } | null = null;
  c.take = (m, type) => {
    if (types.indexOf(type) < 0 || got !== null) return;
    // (The one asked, if it says who it is.)
    const id = m.options.get(OPT_SERVER_ID);
    if (server !== 0 && id !== undefined && addressesIn(id)[0] !== server)
      return;
    got = { m, type };
  };
  try {
    for (
      let wait = 1000;
      timeNow() < deadline;
      wait = Math.min(wait * 2, cap * 1000)
    ) {
      if (c.run !== run) return null;
      udpSend(dst, DHCP_CLIENT_PORT, DHCP_SERVER_PORT, packet(), {
        iface: c.iface,
        src,
      }).catch(() => {});
      const until = Math.min(deadline, timeNow() + wait);
      while (timeNow() < until && got === null && c.run === run)
        await sleep(20);
      if (got !== null) return got;
    }
    return null;
  } finally {
    c.take = null;
  }
}

type Lease = {
  ip: number;
  prefix: number;
  gateway: number;
  dns: number[];
  server: number;
  lease: number;
  t1: number;
  t2: number;
};

/** The addresses in an option. */
function addressesIn(b: Uint8Array): number[] {
  const out: number[] = [];
  for (let k = 0; k + 4 <= b.length; k += 4)
    out.push(optAddress.fromBuffer(b.subarray(k, k + 4)));
  return out;
}

/** Whether a host can have the address. */
const unicast = (ip: number): boolean =>
  ip >>> 24 !== 0 && !isLoopback(ip) && !isMulticast(ip) && ip >>> 28 !== 15;

/** The lease a reply gives; null if it can't be one. */
function leaseOf(m: Message, from: number): Lease | null {
  const o = m.options;
  const get = (code: number) => o.get(code);
  const mask = get(OPT_SUBNET_MASK);
  const routers = get(OPT_ROUTER);
  const dns = get(OPT_DNS);
  const server = get(OPT_SERVER_ID);
  const leaseTime = get(OPT_LEASE_TIME);
  const seconds = (b: Uint8Array | undefined, otherwise: number): number =>
    b !== undefined && b.length >= 4 ? optSeconds.fromBuffer(b) : otherwise;
  const lease = Math.max(LEASE_MIN, seconds(leaseTime, 0xffffffff));
  const t2 = Math.min(
    seconds(get(OPT_REBINDING_TIME), Infinity),
    Math.floor((lease * 7) / 8),
  );
  const t1 = Math.min(
    seconds(get(OPT_RENEWAL_TIME), Infinity),
    Math.floor(lease / 2),
    t2,
  );
  // No mask: the class's (RFC 2131 says the client should ask; everyone sends one).
  const ip = m.yiaddr;
  const prefix =
    mask !== undefined && mask.length >= 4
      ? (prefixOf(optAddress.fromBuffer(mask)) ?? 24)
      : ip >>> 31 === 0
        ? 8
        : ip >>> 30 === 2
          ? 16
          : 24;
  if (!unicast(ip) || prefix === 0) return null;
  const router = routers !== undefined ? (addressesIn(routers)[0] ?? 0) : 0;
  const id = server !== undefined ? (addressesIn(server)[0] ?? from) : from;
  return {
    ip,
    prefix,
    gateway: router !== ip && unicast(router) ? router : 0,
    dns:
      dns !== undefined
        ? addressesIn(dns).filter(unicast).slice(0, DNS_SERVERS)
        : [],
    server: unicast(id) ? id : from,
    lease,
    t1: Math.max(LEASE_MIN / 2, t1),
    t2: Math.max(LEASE_MIN / 2, t2),
  };
}

function bind(c: Client, l: Lease, renewed: boolean): void {
  const i = c.iface;
  const changed =
    i.ip !== l.ip || i.prefix !== l.prefix || i.gateway !== l.gateway;
  configure(i, l.ip, l.prefix, l.gateway, l.dns);
  const lease =
    l.lease === 0xffffffff ? "infinite lease" : `lease ${l.lease} s`;
  i.how = `DHCP from ${formatIp(l.server)}, ${lease}`;
  if (!renewed || changed) {
    const gw = l.gateway !== 0 ? `, gateway ${formatIp(l.gateway)}` : "";
    const dns = l.dns.length ? `, DNS ${l.dns.map(formatIp).join(" ")}` : "";
    netLog(
      i.name,
      `DHCP: ${formatIp(l.ip)}/${l.prefix}${gw}${dns}, ${lease} (from ${formatIp(l.server)})`,
    );
  }
}

async function runClient(c: Client): Promise<void> {
  const run = ++c.run;
  const i = c.iface;
  for (let attempt = 0; c.run === run; attempt++) {
    // INIT -> SELECTING.
    c.xid = newXid();
    const started = timeNow();
    i.how = "DHCP: discovering";
    // The first try at boot gives up after 4 s, so the boot goes on; later ones keep at it.
    const offer = await exchange(
      c,
      run,
      () => message(c, DHCPDISCOVER, 0, [], true, started),
      BROADCAST,
      0,
      [DHCPOFFER],
      attempt === 0 ? started + 4000 : Infinity,
    );
    if (c.run !== run) return;
    if (offer === null) {
      if (attempt === 0) {
        netLog(i.name, "DHCP: no offers yet");
        c.settle();
      }
      continue;
    }
    const offered = leaseOf(offer.m, 0);
    if (offered === null) {
      await sleep(AGAIN);
      continue;
    }
    // REQUESTING.
    i.how = `DHCP: requesting ${formatIp(offered.ip)}`;
    const ack = await exchange(
      c,
      run,
      () =>
        message(
          c,
          DHCPREQUEST,
          0,
          [
            [OPT_REQUESTED_IP, optAddress.toBuffer(offered.ip)],
            [OPT_SERVER_ID, optAddress.toBuffer(offered.server)],
          ],
          true,
          started,
        ),
      BROADCAST,
      0,
      [DHCPACK, DHCPNAK],
      timeNow() + 30000,
      8,
      offered.server,
    );
    if (c.run !== run) return;
    if (ack === null || ack.type === DHCPNAK) {
      if (ack !== null)
        netLog(
          i.name,
          `DHCP: ${formatIp(offered.server)} said no to ${formatIp(offered.ip)}`,
        );
      continue;
    }
    const first = leaseOf(ack.m, offered.server);
    if (first === null) {
      await sleep(AGAIN);
      continue;
    }
    let lease: Lease = first;
    bind(c, lease, false);
    c.settle();
    // BOUND -> RENEWING -> REBINDING, a lease at a time.
    for (;;) {
      const boundAt = timeNow();
      if (lease.lease === 0xffffffff) return;
      const t1 = boundAt + lease.t1 * 1000,
        t2 = boundAt + lease.t2 * 1000,
        end = boundAt + lease.lease * 1000;
      while (timeNow() < t1 && c.run === run)
        await sleep(Math.min(1000, t1 - timeNow()));
      if (c.run !== run) return;
      c.xid = newXid();
      const req = () => message(c, DHCPREQUEST, lease.ip, [], false, boundAt);
      let reply = await exchange(
        c,
        run,
        req,
        lease.server,
        lease.ip,
        [DHCPACK, DHCPNAK],
        t2,
        60,
        lease.server,
      );
      if (reply === null && c.run === run)
        reply = await exchange(
          c,
          run,
          req,
          BROADCAST,
          lease.ip,
          [DHCPACK, DHCPNAK],
          end,
          60,
        );
      if (c.run !== run) return;
      const renewed: Lease | null =
        reply === null || reply.type === DHCPNAK
          ? null
          : leaseOf(reply.m, lease.server);
      if (renewed === null) {
        netLog(
          i.name,
          `DHCP: lost ${formatIp(lease.ip)}${reply === null ? " (the lease ran out)" : ` (${formatIp(lease.server)} said no)`}`,
        );
        configure(i, 0, 0, 0, []);
        break;
      }
      lease = renewed;
      bind(c, lease, true);
    }
  }
}

function start(i: Iface): void {
  let c = clients.get(i);
  if (c === undefined) {
    let settle = (): void => {};
    const first = new Promise<void>((res) => (settle = res));
    c = { iface: i, run: 0, xid: 0, take: null, first, settle };
    clients.set(i, c);
  }
  void runClient(c);
}

function stop(i: Iface): void {
  const c = clients.get(i);
  if (c === undefined) return;
  c.run++;
  c.take = null;
  c.settle();
  configure(i, 0, 0, 0, []);
  i.how = "";
}

function received(data: Uint8Array, from: UdpSource): void {
  const c = clients.get(from.iface);
  if (c === undefined || c.take === null || data.length < 240) return;
  if (isIp6(from.src)) return;
  const m = dhcp.fromBuffer(data);
  if (m.op !== 2 || m.xid !== c.xid || m.magic !== DHCP_MAGIC) return;
  const mac = c.iface.nic.mac;
  for (let k = 0; k < 6; k++) if (m.chaddr[k] !== mac[k]) return;
  const t = m.options.get(OPT_MESSAGE_TYPE);
  if (t === undefined || t.length !== 1) return;
  c.take(m, t[0]);
}

/** Starts DHCP on every interface (as its link comes up). */
export function startDhcp(): void {
  udpBind(DHCP_CLIENT_PORT, received);
  watchIfaces({
    link: (i, up) => (up ? start(i) : stop(i)),
    removed: (i) => {
      stop(i);
      clients.delete(i);
    },
  });
}

/** Settles when every interface with a link has its first address, or its first try gave up. */
export function dhcpSettled(): Promise<void> {
  return Promise.all([...clients.values()].map((c) => c.first)).then(() => {});
}
