// AF_INET and AF_INET6: TCP and UDP sockets. What's for this machine
// (127.0.0.0/8, ::1, its own addresses) never leaves the kernel: two TCP
// sockets are joined as AF_UNIX's are, and datagrams put in their socket's
// inbox. The rest goes through the network (network.ts).
//
// Addresses are net/addr.ts's. An AF_INET6 socket is for both kinds unless
// IPV6_V6ONLY says otherwise: in here an IPv4 address is one whatever the
// socket's family, and only programs see it as an IPv4-mapped one.
import {
  IFF,
  INTERFACE,
  INTERFACE_ADDRESS,
  IP,
  IPPROTO,
  IPV6,
  IPV6_MORE,
  MSG,
  SO,
  TCP,
} from "./abi";
import * as E from "./errno";
import { SysError, fail } from "./errno";
import {
  ANY,
  ANY6,
  BROADCAST,
  LOOPBACK,
  LOOPBACK6,
  covers,
  ip6Bytes,
  ip6Of,
  isAny,
  isIp6,
  isLinkLocal,
  isLoopback,
  isMulticast,
  mapped,
  subnetBroadcast,
  unmapped,
  withZone,
  zoneOf,
} from "@/net/addr";
import type { IpAddress } from "@/net/addr";
import { Network } from "./network";
import type { Remote } from "./network";
import type { Kernel, Thread } from "./process";
import type { NetIface } from "./protocol";
import {
  AF_INET,
  AF_INET6,
  AF_UNSPEC,
  SOCK_DGRAM,
  SOCK_RAW,
  SOCK_STREAM,
  Socket,
} from "./sockets";
import type { Received } from "./sockets";
import { POLLHUP, POLLOUT } from "./vfs";
import type { OpenFile } from "./vfs";

const { IPPROTO_IP, IPPROTO_IPV6, IPPROTO_TCP, IPPROTO_UDP } = IPPROTO;
const { IP_TOS, IP_TTL } = IP;
const { IPV6_UNICAST_HOPS, IPV6_V6ONLY } = IPV6;
const { IPV6_TCLASS } = IPV6_MORE;
/** Ports for sockets that don't say which: below those the desktop's programs use. */
const EPHEMERAL_FIRST = 32768;
const EPHEMERAL_LAST = 49151;
const { MSG_OOB } = MSG;
/** The longest datagram there can be, and an IP and UDP header: IPv4's, and IPv6's. */
const MAX_DATAGRAM = 65507;
const UDP_HEADERS = 28;
const MAX_DATAGRAM6 = 65527;
const UDP_HEADERS6 = 48;

const portIn = (b: Uint8Array): number => (b[2] << 8) | b[3];
const familyIn = (b: Uint8Array): number =>
  b.length < 2 ? fail(E.EINVAL) : b[0] | (b[1] << 8);
/** The address in a sockaddr_in, or a sockaddr_in6 (an IPv4-mapped one is the IPv4 address). */
function ipIn(b: Uint8Array): IpAddress {
  if (familyIn(b) !== AF_INET6)
    return ((b[4] << 24) | (b[5] << 16) | (b[6] << 8) | b[7]) >>> 0;
  const zone = (b[24] | (b[25] << 8) | (b[26] << 16) | (b[27] << 24)) >>> 0;
  if (zone > 0xffff) fail(E.ENXIO);
  return unmapped(ip6Of(b, 8, zone));
}
/** A sockaddr_in, or a sockaddr_in6, in which an IPv4 address is a mapped one. */
function sockaddr(family: number, ip: IpAddress, port: number): Uint8Array {
  const b = new Uint8Array(SOCKADDR_SIZE[family]);
  b.set([family, 0, port >>> 8, port]);
  if (family === AF_INET) {
    const v4 = ip as number;
    b.set([v4 >>> 24, v4 >>> 16, v4 >>> 8, v4], 4);
    return b;
  }
  // (Any address of either kind is told as ::.)
  const v6 = isIp6(ip) ? ip : mapped(ip);
  if (v6 !== ANY) b.set(ip6Bytes(v6), 8);
  const zone = v6 === ANY ? 0 : zoneOf(v6);
  b.set([zone, zone >>> 8], 24);
  return b;
}
const SOCKADDR_SIZE: Record<number, number> = { [AF_INET]: 16, [AF_INET6]: 28 };

/** The sockets that have a port, by port. */
class Ports<S extends InetSocket> {
  private readonly bound = new Map<number, Set<S>>();
  constructor(private readonly kernel: Kernel) {}
  on(port: number): Iterable<S> {
    return this.bound.get(port) ?? [];
  }
  all(): S[] {
    return [...this.bound.values()].flatMap((s) => [...s]);
  }
  add(s: S): void {
    const set = this.bound.get(s.localPort);
    if (set === undefined) this.bound.set(s.localPort, new Set([s]));
    else set.add(s);
  }
  remove(s: S): void {
    const set = this.bound.get(s.localPort);
    if (set === undefined) return;
    set.delete(s);
    if (set.size === 0) this.bound.delete(s.localPort);
  }
  /** A port nobody has; 0 if there's none. */
  free(): number {
    const n = EPHEMERAL_LAST - EPHEMERAL_FIRST + 1;
    const random = new Uint8Array(2);
    this.kernel.host.random(random);
    const from = ((random[0] << 8) | random[1]) % n;
    for (let i = 0; i < n; i++) {
      const port = EPHEMERAL_FIRST + ((from + i) % n);
      if (!this.bound.has(port)) return port;
    }
    return 0;
  }
}

/** Options as they're kept: a level's and a name's. */
const keyOf = (level: number, name: number): number =>
  (level + 1) * 65536 + name;
const TTL = keyOf(IPPROTO_IP, IP_TTL);
const HOPS = keyOf(IPPROTO_IPV6, IPV6_UNICAST_HOPS);
const TCLASS = keyOf(IPPROTO_IPV6, IPV6_TCLASS);
const V6ONLY = keyOf(IPPROTO_IPV6, IPV6_V6ONLY);

export abstract class InetSocket extends Socket {
  /** Where it's bound to (any address: nowhere yet) and connected to (0: nowhere). */
  localIp: IpAddress;
  localPort = 0;
  remoteIp: IpAddress = 0;
  remotePort = 0;
  /** bind() said the address, the port. */
  protected ipFixed = false;
  protected portFixed = false;

  constructor(
    protected readonly inet: Inet,
    family: number,
    kind: number,
    protocol: number,
    flags: number,
    /** Whose it is: who made it. */
    readonly uid: number,
  ) {
    super(inet.kernel, family, kind, protocol, flags);
    this.localIp = this.any;
  }
  /** What stands for all the addresses it can have. */
  protected get any(): IpAddress {
    return this.family === AF_INET ? 0 : this.v6only ? ANY6 : ANY;
  }
  private get v6only(): boolean {
    return this.options.get(V6ONLY) === 1;
  }
  /** The address a program gave to connect or send to (any: this machine). */
  protected destination(address: Uint8Array): IpAddress {
    if (address.length < SOCKADDR_SIZE[this.family]) fail(E.EINVAL);
    const ip = this.zoned(ipIn(address));
    if (!isIp6(ip) && this.v6only) fail(E.ENETUNREACH);
    return !isAny(ip) ? ip : isIp6(ip) ? LOOPBACK6 : LOOPBACK;
  }
  /** A link-local address has to say of which interface, unless there's only one. */
  private zoned(ip: IpAddress): IpAddress {
    if (!isIp6(ip) || !isLinkLocal(ip) || zoneOf(ip) !== 0) return ip;
    const links = this.inet.net?.ifaces.filter((i) => i.ip6.length > 0) ?? [];
    return links.length === 1 ? withZone(ip, links[0].index) : fail(E.EINVAL);
  }
  protected abstract get ports(): Ports<InetSocket>;
  /** Whether two sockets can't both have a port they're about to share. */
  protected abstract conflicts(other: InetSocket): boolean;

  localAddress(): Uint8Array {
    return sockaddr(this.family, this.localIp, this.localPort);
  }
  remoteAddress(accepting: boolean): Uint8Array {
    if (!accepting && (this.remotePort === 0 || !this.connected))
      fail(E.ENOTCONN);
    return sockaddr(this.family, this.remoteIp, this.remotePort);
  }
  get reuse(): boolean {
    return this.options.get(SO.SO_REUSEADDR) === 1;
  }
  get reusePort(): boolean {
    return this.options.get(SO.SO_REUSEPORT) === 1;
  }
  /** Whether what's sent to one's address is sent to the other's. */
  protected overlaps(other: InetSocket): boolean {
    return (
      covers(this.localIp, other.localIp) || covers(other.localIp, this.localIp)
    );
  }

  bind(t: Thread, address: Uint8Array): void {
    if (t.call.binding === true) return this.finishBind(t);
    const family = familyIn(address);
    if (address.length < SOCKADDR_SIZE[this.family]) fail(E.EINVAL);
    if (
      family !== this.family &&
      (this.family !== AF_INET || family !== AF_UNSPEC || ipIn(address) !== 0)
    )
      fail(E.EAFNOSUPPORT);
    let ip = this.zoned(ipIn(address));
    const port = portIn(address);
    if (this.v6only && !isIp6(ip)) fail(E.EINVAL);
    if (ip === ANY6) ip = this.any;
    if (
      !isAny(ip) &&
      !isLoopback(ip) &&
      !this.inet.isLocal(ip) &&
      !this.inet.isBroadcast(ip) &&
      !isMulticast(ip)
    )
      fail(E.EADDRNOTAVAIL);
    if (port > 0 && port < 1024 && t.proc.euid !== 0) fail(E.EACCES);
    if (this.localPort !== 0 || this.connected) fail(E.EINVAL);
    this.localIp = ip;
    this.localPort = port === 0 ? this.ports.free() : port;
    for (const s of this.ports.on(this.localPort))
      if (this.overlaps(s) && this.conflicts(s)) {
        this.localIp = this.any;
        this.localPort = 0;
        fail(E.EADDRINUSE);
      }
    if (this.localPort === 0) fail(E.EADDRINUSE);
    this.ipFixed = !isAny(ip);
    this.portFixed = port !== 0;
    this.ports.add(this);
    this.bound();
    this.finishBind(t);
  }
  /** It has a port now. */
  protected bound(): void {}
  protected finishBind(_t: Thread): void {}
  /** Gives it a port if it has none. */
  protected autobind(): void {
    if (this.localPort !== 0) return;
    this.localPort = this.ports.free();
    if (this.localPort === 0) fail(E.EAGAIN);
    this.ports.add(this);
    this.bound();
  }
  protected unbind(): void {
    if (this.localPort === 0) return;
    this.ports.remove(this);
    this.unbound();
    this.localPort = 0;
  }
  protected unbound(): void {}

  /** The address of its own that it was bound to; null: any will do. */
  protected get fixed(): IpAddress | null {
    return isAny(this.localIp) || this.inet.isBroadcast(this.localIp)
      ? null
      : this.localIp;
  }
  /** The address it sends to `ip` from. Throws where there's no way there. */
  protected source(ip: IpAddress): IpAddress {
    const { fixed } = this;
    // (An address of one kind has no way to one of the other.)
    if (!isAny(this.localIp) && isIp6(this.localIp) !== isIp6(ip))
      fail(E.ENETUNREACH);
    if (this.inet.isLocal(ip))
      return fixed ?? (!isLoopback(ip) ? ip : isIp6(ip) ? LOOPBACK6 : LOOPBACK);
    const way = this.inet.net?.route(ip) ?? null;
    if (way === null) return fail(E.ENETUNREACH);
    if (isLoopback(this.localIp)) fail(E.EINVAL);
    return fixed ?? way.src;
  }

  /** (IP's options are kept apart from TCP's by the level.) */
  private optionKey(level: number, name: number): number {
    const known =
      level === IPPROTO_IP
        ? name === IP_TOS || name === IP_TTL
        : level === IPPROTO_IPV6
          ? this.family === AF_INET6 &&
            [IPV6_UNICAST_HOPS, IPV6_V6ONLY, IPV6_TCLASS].includes(name as 4)
          : level === this.protocol && this.protocolOptions.includes(name);
    return known ? keyOf(level, name) : fail(E.ENOPROTOOPT);
  }
  protected override setProtocolOption(
    level: number,
    name: number,
    v: number,
  ): void {
    const key = this.optionKey(level, name);
    if (key === TTL && v !== -1 && (v < 1 || v > 255)) fail(E.EINVAL);
    if ((key === HOPS || key === TCLASS) && (v < -1 || v > 255)) fail(E.EINVAL);
    if (key === V6ONLY) {
      // (What it's bound to follows from it.)
      if (this.localPort !== 0) fail(E.EINVAL);
      this.options.set(key, v === 0 ? 0 : 1);
      this.localIp = this.any;
      return;
    }
    this.options.set(key, v);
  }
  protected override protocolOption(level: number, name: number): number[] {
    const key = this.optionKey(level, name);
    if (key === TTL || key === HOPS) return [this.hops(key) ?? 64];
    return [Math.max(0, this.options.get(key) ?? 0)];
  }
  protected abstract readonly protocolOptions: number[];
  /** The hop limit that was asked for (null: none was). */
  protected hops(key: number): number | null {
    const v = this.options.get(key);
    return v === undefined || v === -1 ? null : v;
  }
  protected override closed(): void {
    super.closed();
    this.unbind();
  }
}

// ------------------------------------------------------------ TCP

const enum Phase {
  Unconnected,
  Connecting,
  Connected,
}

export class TcpSocket extends InetSocket {
  /** What connect() has said. */
  private phase = Phase.Unconnected;
  /** It's on its way to being connected. */
  private connecting = false;
  /** Those that connect to this one once there's room. */
  private readonly waiting: TcpSocket[] = [];
  /** A connection to accept() that came from the network. */
  private external = false;
  protected readonly protocolOptions: number[] = Object.values(TCP);

  constructor(inet: Inet, family: number, flags: number, uid: number) {
    super(inet, family, SOCK_STREAM, IPPROTO_TCP, flags, uid);
  }
  protected get ports(): Ports<InetSocket> {
    return this.inet.tcp as Ports<InetSocket>;
  }
  protected conflicts(other: InetSocket): boolean {
    return !(this.reuse && other.reuse && other.listening < 0);
  }
  listen(t: Thread, backlog: number): void {
    if (this.connected || this.connecting) fail(E.EINVAL);
    const n = backlog < 0 || backlog > 4096 ? 4096 : backlog;
    const net = isLoopback(this.localIp) ? null : this.inet.net;
    if (t.call.listening === undefined) {
      this.autobind();
      for (const s of this.ports.on(this.localPort))
        if (s !== this && s.listening >= 0 && this.overlaps(s))
          fail(E.EADDRINUSE);
      net?.listen(this, this.localIp, this.localPort, n);
      t.call.listening = true;
    }
    if (net !== null) {
      const errno = net.listenResult(this);
      if (errno === null) t.block([net.answered]);
      if (errno !== 0) {
        net.unlisten(this);
        fail(errno);
      }
    }
    this.listening = n;
    this.shutRead = this.shutWrite = false;
  }
  private get full(): boolean {
    return this.backlog.length > this.listening;
  }
  /** A connection that came for this socket, from there. (Throws where there can be no more sockets.) */
  arrival(
    localIp: IpAddress,
    remoteIp: IpAddress,
    remotePort: number,
    external: boolean,
  ): TcpSocket {
    const s = new TcpSocket(this.inet, this.family, 0, this.uid);
    for (const [k, v] of this.options) s.options.set(k, v);
    s.localIp = localIp;
    s.localPort = this.localPort;
    s.ipFixed = s.portFixed = true;
    s.remoteIp = remoteIp;
    s.remotePort = remotePort;
    s.phase = Phase.Connected;
    s.external = external;
    s.ports.add(s);
    return s;
  }
  queue(s: TcpSocket): void {
    this.backlog.push(s);
    this.changed.wake();
  }
  override accept(t: Thread): Socket {
    const s = super.accept(t) as TcpSocket;
    if (s.external) this.inet.net?.accepted(this);
    return s;
  }
  protected override accepted(): void {
    while (!this.full) {
      const c = this.waiting.shift();
      if (c === undefined) return;
      try {
        c.joinListener(this);
      } catch (e) {
        if (!(e instanceof SysError)) throw e;
        c.fails(E.ECONNREFUSED);
      }
    }
  }
  /** It connects no more. */
  private stopConnecting(): void {
    this.connecting = false;
    for (const l of this.inet.tcp.on(this.remotePort)) {
      const i = l.waiting.indexOf(this);
      if (i >= 0) l.waiting.splice(i, 1);
    }
  }
  private joinListener(l: TcpSocket): void {
    const s = l.arrival(this.remoteIp, this.localIp, this.localPort, false);
    Socket.join(this, s);
    this.connecting = false;
    this.changed.wake();
    l.queue(s);
  }

  connect(t: Thread, address: Uint8Array): void {
    if (t.call.connecting === undefined) {
      const family = familyIn(address);
      if (family === AF_UNSPEC) return this.disconnect();
      if (this.phase === Phase.Connected) fail(E.EISCONN);
      if (this.phase === Phase.Unconnected) {
        if (this.listening >= 0 || this.connected) fail(E.EISCONN);
        if (family !== this.family) fail(E.EAFNOSUPPORT);
        this.begin(this.destination(address), portIn(address));
        this.phase = Phase.Connecting;
        t.call.connecting = E.EINPROGRESS;
      } else t.call.connecting = E.EALREADY;
    }
    if (this.connecting) this.waitToConnect(t, t.call.connecting as number);
    if (this.connected) {
      this.phase = Phase.Connected;
      return;
    }
    const e = this.takeError() || E.ECONNABORTED;
    this.disconnect();
    fail(e);
  }
  private begin(ip: IpAddress, port: number): void {
    if (isMulticast(ip) || this.inet.isBroadcast(ip)) fail(E.ENETUNREACH);
    const from = this.source(ip);
    const { fixed } = this;
    this.autobind();
    this.shutRead = this.shutWrite = false;
    this.error = 0;
    this.inbox.drop();
    this.localIp = from;
    this.remoteIp = ip;
    this.remotePort = port;
    if (!this.inet.isLocal(ip)) {
      this.connecting = true;
      this.peer = this.inet.net!.connect(this, ip, port, fixed, this.localPort);
      return;
    }
    const l = this.inet.listener(ip, port);
    if (l === null) this.fails(E.ECONNREFUSED);
    else if (l.full) {
      this.connecting = true;
      l.waiting.push(this);
    } else this.joinListener(l);
  }
  private fails(errno: number): void {
    this.connecting = false;
    this.reset(errno);
  }
  /** Unconnected, as if it had never been (but for the address bind() gave it). */
  private disconnect(): void {
    const p = this.peer;
    this.peer = null;
    if (p !== null) p.peerClosed(true);
    if (this.listening >= 0) this.stopListening();
    if (this.connecting) this.stopConnecting();
    this.phase = Phase.Unconnected;
    this.connected = false;
    this.remoteIp = this.remotePort = 0;
    if (!this.ipFixed) this.localIp = this.any;
    if (!this.portFixed) this.unbind();
    this.shutRead = this.shutWrite = false;
    this.changed.wake();
  }
  private stopListening(): void {
    this.listening = -1;
    this.inet.net?.unlisten(this);
    for (const c of this.waiting.splice(0)) c.fails(E.ECONNREFUSED);
    for (const s of this.backlog.splice(0)) {
      s.peer?.peerClosed(true);
      s.peer = null;
      s.ref().unref();
    }
  }

  /** The network connected it. */
  opened(r: Remote): void {
    this.peer = r;
    this.connecting = false;
    this.connected = true;
    this.changed.wake();
  }
  /** The network says it's over. */
  gone(errno: number): void {
    if (this.connecting) this.fails(errno || E.ECONNREFUSED);
    // (After the peer's end, what's lost is only what we send.)
    else if (errno !== 0)
      this.reset(this.shutRead && errno === E.ECONNRESET ? E.EPIPE : errno);
    else {
      this.peer = null;
      this.shut(true, true);
    }
  }
  peerShut(_read: boolean, write: boolean): void {
    this.shut(write, false);
  }
  peerClosed(unread: boolean): void {
    if (unread) this.reset(this.shutRead ? E.EPIPE : E.ECONNRESET);
    else {
      this.peer = null;
      this.shut(true, false);
    }
  }
  /** The peer's closed it: what's sent yet makes it say so. */
  protected override sendToNobody(n: number): number {
    this.reset(E.EPIPE);
    return n;
  }
  override shutdown(how: number): void {
    if (how < 0 || how > 2) fail(E.EINVAL);
    if (this.listening >= 0 || this.connecting) {
      if (how !== 1 || this.connecting) this.disconnect();
      return;
    }
    super.shutdown(how);
  }

  protected override checkSend(t: Thread, flags: number): void {
    if (this.connecting) this.waitToSend(t, [this.changed], flags);
    if (this.error === 0 && !this.connected && !this.shutWrite)
      this.pipe(t, flags);
    super.checkSend(t, flags);
    // (TCP's urgent pointer isn't there.)
    if (flags & MSG_OOB && !(this.peer instanceof TcpSocket))
      fail(E.EOPNOTSUPP);
  }
  protected override nothing(t: Thread, flags: number): Received {
    if (this.connecting)
      return this.waitToReceive(t, [this.inbox.canRead, this.changed], flags);
    return super.nothing(t, flags);
  }
  protected sendPacket(): number {
    return fail(E.EOPNOTSUPP);
  }
  protected override pollWrite(): number {
    if (this.connecting) return 0;
    if (!this.connected && !this.shutWrite) return POLLOUT | POLLHUP;
    return super.pollWrite();
  }
  protected override closed(): void {
    if (this.listening >= 0) this.stopListening();
    if (this.connecting) {
      this.peer?.peerClosed(true);
      this.peer = null;
      this.stopConnecting();
    }
    super.closed();
  }
}

// ------------------------------------------------------------ UDP

export class UdpSocket extends InetSocket {
  protected readonly protocolOptions: number[] = [];

  constructor(inet: Inet, family: number, flags: number, uid: number) {
    super(inet, family, SOCK_DGRAM, IPPROTO_UDP, flags, uid);
  }
  protected get ports(): Ports<InetSocket> {
    return this.inet.udp as Ports<InetSocket>;
  }
  protected conflicts(other: InetSocket): boolean {
    // (What comes to a port is nobody else's.)
    return (
      this.uid !== other.uid ||
      (!(this.reuse && other.reuse) && !(this.reusePort && other.reusePort))
    );
  }
  /** Whether the network has its port open for it. */
  private open = false;
  protected override bound(): void {
    this.open = !isLoopback(this.localIp) && this.inet.net !== null;
    if (this.open) this.inet.net!.udpOpen(this.localPort);
  }
  protected override unbound(): void {
    if (this.open) this.inet.net!.udpClose(this.localPort);
    this.open = false;
  }
  protected override finishBind(t: Thread): void {
    if (!this.open) return;
    const net = this.inet.net!;
    const errno = net.udpResult(this.localPort);
    t.call.binding = true;
    if (errno === null) t.block([net.answered]);
    if (errno === 0) return;
    this.unbind();
    this.localIp = this.any;
    this.ipFixed = this.portFixed = false;
    fail(errno);
  }

  listen(): void {
    fail(E.EOPNOTSUPP);
  }
  connect(_t: Thread, address: Uint8Array): void {
    const family = familyIn(address);
    if (family === AF_UNSPEC) return this.disconnect();
    this.autobind();
    if (family !== this.family) fail(E.EAFNOSUPPORT);
    const ip = this.destination(address);
    if (this.inet.isBroadcast(ip) && !this.options.get(SO.SO_BROADCAST))
      fail(E.EACCES);
    const from = this.source(ip);
    if (isAny(this.localIp)) this.localIp = from;
    this.remoteIp = ip;
    this.remotePort = portIn(address);
    this.connected = true;
  }
  private disconnect(): void {
    this.connected = false;
    this.remoteIp = this.remotePort = 0;
    if (!this.ipFixed) this.localIp = this.any;
    if (!this.portFixed) this.unbind();
  }
  override shutdown(how: number): void {
    if (how < 0 || how > 2) fail(E.EINVAL);
    this.shut(how !== 1, how !== 0);
    if (!this.connected) fail(E.ENOTCONN);
  }
  peerShut(): void {}
  peerClosed(): void {}

  protected sendPacket(
    t: Thread,
    data: Uint8Array,
    _files: OpenFile[],
    to: Uint8Array | null,
    flags: number,
  ): number {
    this.autobind();
    if (data.length > 65535) fail(E.EMSGSIZE);
    if (flags & MSG_OOB) fail(E.EOPNOTSUPP);
    let ip = this.remoteIp;
    let port = this.remotePort;
    if (to !== null) {
      if (to.length < SOCKADDR_SIZE[this.family]) fail(E.EINVAL);
      const family = familyIn(to);
      if (
        family !== this.family &&
        (this.family !== AF_INET || family !== AF_UNSPEC)
      )
        fail(E.EAFNOSUPPORT);
      ip = this.destination(to);
      port = portIn(to);
      if (port === 0) fail(E.EINVAL);
    } else if (!this.connected) fail(E.EDESTADDRREQ);
    const from = this.source(ip);
    const broadcast = this.inet.isBroadcast(ip);
    if (broadcast && !this.options.get(SO.SO_BROADCAST)) fail(E.EACCES);
    if (isMulticast(ip)) fail(E.ENETUNREACH);
    const six = isIp6(ip);
    if (data.length > (six ? MAX_DATAGRAM6 : MAX_DATAGRAM)) fail(E.EMSGSIZE);
    const local = this.inet.isLocal(ip);
    const iface = local ? undefined : this.inet.net!.route(ip)?.iface;
    if (
      iface !== undefined &&
      (six
        ? data.length + UDP_HEADERS6 > iface.mtu6
        : data.length + UDP_HEADERS > iface.mtu)
    )
      fail(E.EMSGSIZE);
    if (this.error !== 0) fail(this.takeError());
    if (this.shutWrite) this.pipe(t, flags, false);
    if (local) {
      const found = this.inet.datagram(from, this.localPort, ip, port, data);
      if (!found && !broadcast)
        this.inet.undelivered(this.localPort, ip, port, E.ECONNREFUSED);
      return data.length;
    }
    const net = this.inet.net!;
    const ttl = this.hops(six ? HOPS : TTL);
    if (!net.udpSend(this.localPort, this.fixed, ip, port, ttl, data))
      this.waitToSend(t, [net.canSend], flags);
    if (broadcast) this.inet.datagram(from, this.localPort, ip, port, data);
    return data.length;
  }
  /** Who sent it goes with it. */
  put(ip: IpAddress, port: number, data: Uint8Array): void {
    const from = sockaddr(this.family, ip, port);
    const p = { data: data.slice(), files: [], from };
    if (this.inbox.fits(p)) this.inbox.put(p);
  }
  /** How well it matches a datagram (-1: it isn't for this socket). */
  score(from: IpAddress, fromPort: number, ip: IpAddress): number {
    if (!covers(this.localIp, ip)) return -1;
    if (this.remoteIp !== 0 && this.remoteIp !== from) return -1;
    if (this.remotePort !== 0 && this.remotePort !== fromPort) return -1;
    return (
      (!isAny(this.localIp) ? 1 : 0) +
      (this.remoteIp !== 0 ? 1 : 0) +
      (this.remotePort !== 0 ? 1 : 0)
    );
  }
  protected override nothing(t: Thread, flags: number): Received {
    if (this.error === 0 && this.shutRead && this.nonblock(flags))
      fail(E.EAGAIN);
    return super.nothing(t, flags);
  }
  protected override receivePacket(
    t: Thread,
    out: Uint8Array,
    flags: number,
  ): Received {
    if (flags & MSG_OOB) fail(E.EOPNOTSUPP);
    if (this.error !== 0) fail(this.takeError());
    return super.receivePacket(t, out, flags);
  }
}

// ------------------------------------------------------------ all of it

const LO_MTU = 65536;
const LO: NetIface = {
  index: 1,
  name: "lo",
  mac: new Uint8Array(6),
  mtu: LO_MTU,
  up: true,
  ip: LOOPBACK,
  prefix: 8,
  gateway: 0,
  ip6: [
    {
      ip: LOOPBACK6,
      prefix: 128,
      ready: true,
      preferred: Infinity,
      valid: Infinity,
    },
  ],
  prefixes: [],
  router6: false,
  mtu6: LO_MTU,
  rxBytes: 0,
  rxPackets: 0,
  rxDropped: 0,
  txBytes: 0,
  txPackets: 0,
  txDropped: 0,
};

export class Inet {
  readonly tcp: Ports<TcpSocket>;
  readonly udp: Ports<UdpSocket>;
  /** What's beyond this machine (null: nothing). */
  readonly net: Network | null;

  constructor(readonly kernel: Kernel) {
    this.tcp = new Ports(kernel);
    this.udp = new Ports(kernel);
    const post = kernel.host.network;
    this.net = post === undefined ? null : new Network(this, post);
  }

  socket(
    family: number,
    kind: number,
    protocol: number,
    flags: number,
    uid: number,
  ): Socket {
    if (kind === SOCK_STREAM)
      return protocol === 0 || protocol === IPPROTO_TCP
        ? new TcpSocket(this, family, flags, uid)
        : fail(E.EPROTONOSUPPORT);
    if (kind === SOCK_DGRAM)
      return protocol === 0 || protocol === IPPROTO_UDP
        ? new UdpSocket(this, family, flags, uid)
        : fail(E.EPROTONOSUPPORT);
    return fail(
      kind === SOCK_RAW && protocol === 0
        ? E.EPROTONOSUPPORT
        : E.ESOCKTNOSUPPORT,
    );
  }

  isLocal(ip: IpAddress): boolean {
    return isLoopback(ip) || (this.net?.isLocal(ip) ?? false);
  }
  isBroadcast(ip: IpAddress): boolean {
    return (
      ip === BROADCAST ||
      ip === subnetBroadcast(LOOPBACK, 8) ||
      (this.net?.isBroadcast(ip) ?? false)
    );
  }
  /** Who takes connections to there. */
  listener(ip: IpAddress, port: number): TcpSocket | null {
    let any: TcpSocket | null = null;
    for (const s of this.tcp.on(port)) {
      if (s.listening < 0) continue;
      if (s.localIp === ip) return s;
      if (covers(s.localIp, ip)) any = s;
    }
    return any;
  }
  /** Gives a datagram to whom it's for; false if that's nobody. */
  datagram(
    from: IpAddress,
    fromPort: number,
    ip: IpAddress,
    port: number,
    data: Uint8Array,
  ): boolean {
    let best: UdpSocket | null = null;
    let most = -1;
    const all = this.isBroadcast(ip);
    for (const s of this.udp.on(port)) {
      const score = s.score(from, fromPort, ip);
      if (all && score >= 0) s.put(from, fromPort, data);
      if (score > most) {
        best = s;
        most = score;
      }
    }
    if (!all) best?.put(from, fromPort, data);
    return best !== null;
  }
  /** A datagram that was sent from a port to there found nobody: the socket that's connected there is told. */
  undelivered(
    port: number,
    ip: IpAddress,
    toPort: number,
    errno: number,
  ): void {
    for (const s of this.udp.on(port)) {
      if (!s.connected || s.remoteIp !== ip || s.remotePort !== toPort)
        continue;
      s.error = errno;
      s.changed.wake();
      s.inbox.canRead.wake();
    }
  }

  // ------------------------------------------------------------ interfaces

  get ifaces(): NetIface[] {
    return [LO, ...(this.net?.ifaces ?? [])];
  }
  /** Has what's known of interfaces be what's so now. */
  private refresh(t: Thread): void {
    const net = this.net;
    if (net === null) return;
    if (t.call.configs === undefined) {
      t.call.configs = net.configs;
      net.post({ type: "net-query" });
    }
    if (net.configs === t.call.configs) t.block([net.answered]);
  }
  /** Their IPv6 addresses: as many as there's room for. */
  interfaceAddresses(t: Thread, addr: number, room: number): number {
    this.refresh(t);
    const list = this.ifaces.flatMap((i) => i.ip6.map((a) => ({ i, a })));
    list.slice(0, Math.max(0, room)).forEach(({ i, a }, n) => {
      const b = INTERFACE_ADDRESS.encode({
        index: i.index,
        prefix: a.prefix,
        scope_id: zoneOf(a.ip),
        address: ip6Bytes(a.ip),
      });
      t.writeBytes(addr + INTERFACE_ADDRESS.size * n, b);
    });
    return list.length;
  }
  /** What there is to know about interfaces: as many as there's room for, with the counters there are now (which have to be asked for). */
  interfaces(t: Thread, addr: number, room: number): number {
    this.refresh(t);
    const list = this.ifaces;
    list.slice(0, Math.max(0, room)).forEach((i, n) => {
      const b = INTERFACE.encode({
        name: i.name,
        index: i.index,
        flags: interfaceFlags(i),
        mtu: i.mtu,
        address: i.ip,
        prefix: i.prefix,
        gateway: i.gateway,
        mac: i.mac,
        rx_bytes: i.rxBytes,
        rx_packets: i.rxPackets,
        tx_bytes: i.txBytes,
        tx_packets: i.txPackets,
      });
      t.writeBytes(addr + INTERFACE.size * n, b);
    });
    return list.length;
  }
}

function interfaceFlags(i: NetIface): number {
  if (i === LO) return IFF.IFF_UP | IFF.IFF_LOOPBACK | IFF.IFF_RUNNING;
  return (
    IFF.IFF_BROADCAST |
    IFF.IFF_MULTICAST |
    (i.ip !== 0 || i.up ? IFF.IFF_UP : 0) |
    (i.up ? IFF.IFF_RUNNING : 0)
  );
}
