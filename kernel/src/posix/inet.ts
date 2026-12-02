// AF_INET: TCP and UDP sockets. What's for this machine (127.0.0.0/8, its own
// addresses) never leaves the kernel: two TCP sockets are joined as AF_UNIX's
// are, and datagrams put in their socket's inbox. The rest goes through the
// network (network.ts).
import { IFF, INTERFACE, IP, IPPROTO, MSG, SO, TCP } from "./abi";
import * as E from "./errno";
import { SysError, fail } from "./errno";
import {
  BROADCAST,
  LOOPBACK,
  isLoopback,
  isMulticast,
  maskOf,
  subnetBroadcast,
} from "@/net/addr";
import { Network } from "./network";
import type { Remote } from "./network";
import type { Kernel, Thread } from "./process";
import type { NetIface } from "./protocol";
import {
  AF_INET,
  AF_UNSPEC,
  SOCK_DGRAM,
  SOCK_RAW,
  SOCK_STREAM,
  Socket,
} from "./sockets";
import type { Received } from "./sockets";
import { POLLHUP, POLLOUT } from "./vfs";
import type { OpenFile } from "./vfs";

const { IPPROTO_IP, IPPROTO_TCP, IPPROTO_UDP } = IPPROTO;
const { IP_TOS, IP_TTL } = IP;
/** Ports for sockets that don't say which: below those the desktop's programs use. */
const EPHEMERAL_FIRST = 32768;
const EPHEMERAL_LAST = 49151;
const { MSG_OOB } = MSG;
/** The longest datagram there can be, and an IP and UDP header. */
const MAX_DATAGRAM = 65507;
const UDP_HEADERS = 28;

const portIn = (b: Uint8Array): number => (b[2] << 8) | b[3];
const ipIn = (b: Uint8Array): number =>
  ((b[4] << 24) | (b[5] << 16) | (b[6] << 8) | b[7]) >>> 0;
const familyIn = (b: Uint8Array): number =>
  b.length < 2 ? fail(E.EINVAL) : b[0] | (b[1] << 8);
function sockaddr(ip: number, port: number): Uint8Array {
  return Uint8Array.of(
    AF_INET,
    0,
    port >>> 8,
    port,
    ip >>> 24,
    ip >>> 16,
    ip >>> 8,
    ip,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  );
}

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

export abstract class InetSocket extends Socket {
  /** Where it's bound to and connected to (0: nowhere). */
  localIp = 0;
  localPort = 0;
  remoteIp = 0;
  remotePort = 0;
  /** bind() said the address, the port. */
  protected ipFixed = false;
  protected portFixed = false;

  constructor(
    protected readonly inet: Inet,
    kind: number,
    protocol: number,
    flags: number,
    /** Whose it is: who made it. */
    readonly uid: number,
  ) {
    super(inet.kernel, AF_INET, kind, protocol, flags);
  }
  protected abstract get ports(): Ports<InetSocket>;
  /** Whether two sockets can't both have a port they're about to share. */
  protected abstract conflicts(other: InetSocket): boolean;

  localAddress(): Uint8Array {
    return sockaddr(this.localIp, this.localPort);
  }
  remoteAddress(accepting: boolean): Uint8Array {
    if (!accepting && (this.remotePort === 0 || !this.connected))
      fail(E.ENOTCONN);
    return sockaddr(this.remoteIp, this.remotePort);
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
      this.localIp === 0 ||
      other.localIp === 0 ||
      this.localIp === other.localIp
    );
  }

  bind(t: Thread, address: Uint8Array): void {
    if (t.call.binding === true) return this.finishBind(t);
    const family = familyIn(address);
    if (address.length < 16) fail(E.EINVAL);
    const ip = ipIn(address);
    const port = portIn(address);
    if (family !== AF_INET && (family !== AF_UNSPEC || ip !== 0))
      fail(E.EAFNOSUPPORT);
    if (
      ip !== 0 &&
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
        this.localIp = this.localPort = 0;
        fail(E.EADDRINUSE);
      }
    if (this.localPort === 0) fail(E.EADDRINUSE);
    this.ipFixed = ip !== 0;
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

  /** The address it sends to `ip` from. Throws where there's no way there. */
  protected source(ip: number): number {
    if (this.inet.isLocal(ip))
      return this.localIp !== 0 && !this.inet.isBroadcast(this.localIp)
        ? this.localIp
        : isLoopback(ip)
          ? LOOPBACK
          : ip;
    const i = this.inet.net?.route(ip) ?? null;
    if (i === null) return fail(E.ENETUNREACH);
    if (isLoopback(this.localIp)) fail(E.EINVAL);
    return this.localIp === 0 || this.inet.isBroadcast(this.localIp)
      ? i.ip
      : this.localIp;
  }

  /** (IP's options are kept apart from TCP's by the level.) */
  private optionKey(level: number, name: number): number {
    const known =
      level === IPPROTO_IP
        ? name === IP_TOS || name === IP_TTL
        : level === this.protocol && this.protocolOptions.includes(name);
    return known ? (level + 1) * 65536 + name : fail(E.ENOPROTOOPT);
  }
  protected override setProtocolOption(
    level: number,
    name: number,
    v: number,
  ): void {
    const key = this.optionKey(level, name);
    if (
      level === IPPROTO_IP &&
      name === IP_TTL &&
      v !== -1 &&
      (v < 1 || v > 255)
    )
      fail(E.EINVAL);
    this.options.set(key, v);
  }
  protected override protocolOption(level: number, name: number): number[] {
    const key = this.optionKey(level, name);
    return [
      level === IPPROTO_IP && name === IP_TTL
        ? this.ttl
        : (this.options.get(key) ?? 0),
    ];
  }
  protected abstract readonly protocolOptions: number[];
  protected get ttl(): number {
    const v = this.options.get(65536 + IP_TTL);
    return v === undefined || v === -1 ? 64 : v;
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

  constructor(inet: Inet, flags: number, uid: number) {
    super(inet, SOCK_STREAM, IPPROTO_TCP, flags, uid);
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
      const errno = net.listenResult(this.localPort);
      if (errno === null) t.block([net.answered]);
      if (errno !== 0) {
        net.unlisten(this, this.localPort);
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
    localIp: number,
    remoteIp: number,
    remotePort: number,
    external: boolean,
  ): TcpSocket {
    const s = new TcpSocket(this.inet, 0, this.uid);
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
    if (s.external) this.inet.net?.accepted(this.localPort);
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
        if (address.length < 16) fail(E.EINVAL);
        if (family !== AF_INET) fail(E.EAFNOSUPPORT);
        this.begin(ipIn(address), portIn(address));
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
  private begin(ip: number, port: number): void {
    if (ip === 0) ip = LOOPBACK;
    if (isMulticast(ip) || this.inet.isBroadcast(ip)) fail(E.ENETUNREACH);
    const from = this.source(ip);
    this.autobind();
    this.shutRead = this.shutWrite = false;
    this.error = 0;
    this.inbox.drop();
    this.localIp = from;
    this.remoteIp = ip;
    this.remotePort = port;
    if (!this.inet.isLocal(ip)) {
      this.connecting = true;
      this.peer = this.inet.net!.connect(this, ip, port, this.localPort);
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
    if (!this.ipFixed) this.localIp = 0;
    if (!this.portFixed) this.unbind();
    this.shutRead = this.shutWrite = false;
    this.changed.wake();
  }
  private stopListening(): void {
    this.listening = -1;
    this.inet.net?.unlisten(this, this.localPort);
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

  constructor(inet: Inet, flags: number, uid: number) {
    super(inet, SOCK_DGRAM, IPPROTO_UDP, flags, uid);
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
    this.localIp = 0;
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
    if (address.length < 16) fail(E.EINVAL);
    if (family !== AF_INET) fail(E.EAFNOSUPPORT);
    const ip = ipIn(address) || LOOPBACK;
    if (this.inet.isBroadcast(ip) && !this.options.get(SO.SO_BROADCAST))
      fail(E.EACCES);
    const from = this.source(ip);
    if (this.localIp === 0) this.localIp = from;
    this.remoteIp = ip;
    this.remotePort = portIn(address);
    this.connected = true;
  }
  private disconnect(): void {
    this.connected = false;
    this.remoteIp = this.remotePort = 0;
    if (!this.ipFixed) this.localIp = 0;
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
      if (to.length < 16) fail(E.EINVAL);
      const family = familyIn(to);
      if (family !== AF_INET && family !== AF_UNSPEC) fail(E.EAFNOSUPPORT);
      ip = ipIn(to);
      port = portIn(to);
      if (port === 0) fail(E.EINVAL);
    } else if (!this.connected) fail(E.EDESTADDRREQ);
    if (ip === 0) ip = LOOPBACK;
    const from = this.source(ip);
    const broadcast = this.inet.isBroadcast(ip);
    if (broadcast && !this.options.get(SO.SO_BROADCAST)) fail(E.EACCES);
    if (isMulticast(ip)) fail(E.ENETUNREACH);
    if (data.length > MAX_DATAGRAM) fail(E.EMSGSIZE);
    const local = this.inet.isLocal(ip);
    if (
      !local &&
      data.length + UDP_HEADERS > (this.inet.net!.route(ip)?.mtu ?? 1500)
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
    if (!net.udpSend(this.localPort, ip, port, this.ttl, data))
      this.waitToSend(t, [net.canSend], flags);
    if (broadcast) this.inet.datagram(from, this.localPort, ip, port, data);
    return data.length;
  }
  /** Who sent it goes with it. */
  put(from: number, port: number, data: Uint8Array): void {
    const p = { data: data.slice(), files: [], from: sockaddr(from, port) };
    if (this.inbox.fits(p)) this.inbox.put(p);
  }
  /** How well it matches a datagram (-1: it isn't for this socket). */
  score(from: number, fromPort: number, ip: number): number {
    if (this.localIp !== 0 && this.localIp !== ip) return -1;
    if (this.remoteIp !== 0 && this.remoteIp !== from) return -1;
    if (this.remotePort !== 0 && this.remotePort !== fromPort) return -1;
    return (
      (this.localIp !== 0 ? 1 : 0) +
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
  name: "lo",
  mac: new Uint8Array(6),
  mtu: LO_MTU,
  up: true,
  ip: LOOPBACK,
  prefix: 8,
  gateway: 0,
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

  socket(kind: number, protocol: number, flags: number, uid: number): Socket {
    if (kind === SOCK_STREAM)
      return protocol === 0 || protocol === IPPROTO_TCP
        ? new TcpSocket(this, flags, uid)
        : fail(E.EPROTONOSUPPORT);
    if (kind === SOCK_DGRAM)
      return protocol === 0 || protocol === IPPROTO_UDP
        ? new UdpSocket(this, flags, uid)
        : fail(E.EPROTONOSUPPORT);
    return fail(
      kind === SOCK_RAW && protocol === 0
        ? E.EPROTONOSUPPORT
        : E.ESOCKTNOSUPPORT,
    );
  }

  isLocal(ip: number): boolean {
    return isLoopback(ip) || (this.net?.isLocal(ip) ?? false);
  }
  isBroadcast(ip: number): boolean {
    return (
      ip === BROADCAST ||
      ip === subnetBroadcast(LOOPBACK, 8) ||
      (this.net?.isBroadcast(ip) ?? false)
    );
  }
  /** Who takes connections to there. */
  listener(ip: number, port: number): TcpSocket | null {
    let any: TcpSocket | null = null;
    for (const s of this.tcp.on(port)) {
      if (s.listening < 0) continue;
      if (s.localIp === ip) return s;
      if (s.localIp === 0) any = s;
    }
    return any;
  }
  /** Gives a datagram to whom it's for; false if that's nobody. */
  datagram(
    from: number,
    fromPort: number,
    ip: number,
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
  undelivered(port: number, ip: number, toPort: number, errno: number): void {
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
  /** What there is to know about interfaces: as many as there's room for, with the counters there are now (which have to be asked for). */
  interfaces(t: Thread, addr: number, room: number): number {
    const net = this.net;
    if (net !== null) {
      if (t.call.configs === undefined) {
        t.call.configs = net.configs;
        net.post({ type: "net-query" });
      }
      if (net.configs === t.call.configs) t.block([net.answered]);
    }
    const list = this.ifaces;
    list.slice(0, Math.max(0, room)).forEach((i, n) => {
      const b = INTERFACE.encode({
        name: i.name,
        index: n + 1,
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
