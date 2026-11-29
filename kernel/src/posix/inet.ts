// AF_INET: TCP and UDP sockets. What's for this machine (127.0.0.0/8, its own
// addresses) never leaves the kernel: two TCP sockets are joined as AF_UNIX's
// are, and datagrams put in their socket's inbox. The rest goes through the
// network (network.ts).
import * as E from "./errno";
import { fail } from "./errno";
import { BROADCAST, LOOPBACK, isLoopback, isMulticast, maskOf, subnetBroadcast } from "../net/addr";
import { Network } from "./network";
import type { Remote } from "./network";
import type { Kernel, Thread } from "./process";
import type { NetIface } from "./protocol";
import { AF_INET, AF_UNSPEC, SOCK_DGRAM, SOCK_RAW, SOCK_STREAM, SO_BROADCAST, SO_REUSEADDR, SO_REUSEPORT, Socket } from "./sockets";
import type { Received } from "./sockets";
import { POLLHUP, POLLOUT, stringOf } from "./vfs";
import type { OpenFile } from "./vfs";

const IPPROTO_IP = 0;
const IPPROTO_TCP = 6;
const IPPROTO_UDP = 17;
const IP_TTL = 2;
/** Ports for sockets that don't say which: below those the desktop's programs use. */
const EPHEMERAL_FIRST = 32768;
const EPHEMERAL_LAST = 49151;
const MSG_OOB = 1;
/** The longest datagram there can be, and an IP and UDP header. */
const MAX_DATAGRAM = 65507;
const UDP_HEADERS = 28;

const portIn = (b: Uint8Array): number => (b[2] << 8) | b[3];
const ipIn = (b: Uint8Array): number => ((b[4] << 24) | (b[5] << 16) | (b[6] << 8) | b[7]) >>> 0;
const familyIn = (b: Uint8Array): number => (b.length < 2 ? fail(E.EINVAL) : b[0] | (b[1] << 8));
function sockaddr(ip: number, port: number): Uint8Array {
  return Uint8Array.of(AF_INET, 0, port >>> 8, port, ip >>> 24, ip >>> 16, ip >>> 8, ip, 0, 0, 0, 0, 0, 0, 0, 0);
}

/** The sockets that have a port, by port. */
class Ports<S extends InetSocket> {
  private readonly bound = new Map<number, Set<S>>();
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
    const from = Math.floor(Math.random() * n);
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
    if (!accepting && (this.remotePort === 0 || !this.connected)) fail(E.ENOTCONN);
    return sockaddr(this.remoteIp, this.remotePort);
  }
  get reuse(): boolean {
    return this.options.get(SO_REUSEADDR) === 1;
  }
  get reusePort(): boolean {
    return this.options.get(SO_REUSEPORT) === 1;
  }
  /** Whether what's sent to one's address is sent to the other's. */
  protected overlaps(other: InetSocket): boolean {
    return this.localIp === 0 || other.localIp === 0 || this.localIp === other.localIp;
  }

  bind(t: Thread, address: Uint8Array): void {
    if (t.call.binding === true) return this.finishBind(t);
    const family = familyIn(address);
    if (address.length < 16) fail(E.EINVAL);
    const ip = ipIn(address);
    const port = portIn(address);
    if (family !== AF_INET && (family !== AF_UNSPEC || ip !== 0)) fail(E.EAFNOSUPPORT);
    if (ip !== 0 && !isLoopback(ip) && !this.inet.isLocal(ip) && !this.inet.isBroadcast(ip) && !isMulticast(ip)) fail(E.EADDRNOTAVAIL);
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
    if (this.inet.isLocal(ip)) return this.localIp !== 0 && !this.inet.isBroadcast(this.localIp) ? this.localIp : isLoopback(ip) ? LOOPBACK : ip;
    const i = this.inet.net?.route(ip) ?? null;
    if (i === null) return fail(E.ENETUNREACH);
    if (this.localIp === 0 || this.inet.isBroadcast(this.localIp)) return i.ip;
    if (isLoopback(this.localIp)) fail(E.EINVAL);
    return this.localIp;
  }

  protected override setProtocolOption(level: number, name: number, v: number): void {
    if (level === IPPROTO_IP ? ![1, 2, 6, 8, 10, 11, 12, 13, 15, 24, 33, 34].includes(name) : level !== this.protocol || !this.protocolOptions.includes(name)) fail(E.ENOPROTOOPT);
    if (level === IPPROTO_IP && name === IP_TTL && v !== -1 && (v < 1 || v > 255)) fail(E.EINVAL);
    this.options.set(level * 65536 + name, v);
  }
  protected override protocolOption(level: number, name: number): number[] {
    const v = this.options.get(level * 65536 + name);
    if (level === IPPROTO_IP && name === IP_TTL) return [this.ttl];
    if (v !== undefined) return [v];
    return (level === IPPROTO_IP && [1, 8, 10, 11, 12, 13].includes(name)) || (level === this.protocol && this.protocolOptions.includes(name)) ? [0] : fail(E.ENOPROTOOPT);
  }
  protected abstract readonly protocolOptions: number[];
  protected get ttl(): number {
    const v = this.options.get(IP_TTL);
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
  protected readonly protocolOptions = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 18, 23];

  constructor(inet: Inet, flags: number) {
    super(inet, SOCK_STREAM, IPPROTO_TCP, flags);
  }
  protected get ports(): Ports<InetSocket> {
    return this.inet.tcp as Ports<InetSocket>;
  }
  protected conflicts(other: InetSocket): boolean {
    return !(this.reuse && other.reuse && other.listening < 0);
  }
  get state(): number {
    if (this.listening >= 0) return 10; // LISTEN
    if (this.connecting) return 2; // SYN_SENT
    if (!this.connected) return 7; // CLOSE
    return this.shutWrite ? (this.shutRead ? 11 : 5) : this.shutRead ? 8 : 1; // CLOSING, FIN_WAIT2, CLOSE_WAIT, ESTABLISHED
  }

  listen(t: Thread, backlog: number): void {
    if (this.connected || this.connecting) fail(E.EINVAL);
    const n = backlog < 0 || backlog > 4096 ? 4096 : backlog;
    const net = isLoopback(this.localIp) ? null : this.inet.net;
    if (t.call.listening === undefined) {
      this.autobind();
      for (const s of this.ports.on(this.localPort)) if (s !== this && s.listening >= 0 && this.overlaps(s)) fail(E.EADDRINUSE);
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
  /** A connection that came for this socket, from there. */
  arrival(localIp: number, remoteIp: number, remotePort: number, external: boolean): TcpSocket {
    const s = new TcpSocket(this.inet, 0);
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
      c.joinListener(this);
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
    this.phase = Phase.Unconnected;
    this.connecting = this.connected = false;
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
    else if (errno !== 0) this.reset(this.shutRead && errno === E.ECONNRESET ? E.EPIPE : errno);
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
    if (this.error === 0 && !this.connected && !this.shutWrite) this.pipe(t, flags);
    super.checkSend(t, flags);
    // (TCP's urgent pointer isn't there.)
    if (flags & MSG_OOB && !(this.peer instanceof TcpSocket)) fail(E.EOPNOTSUPP);
  }
  protected override nothing(t: Thread, flags: number): Received {
    if (this.connecting) return this.waitToReceive(t, [this.inbox.canRead, this.changed], flags);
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
      this.connecting = false;
      this.peer?.peerClosed(true);
      this.peer = null;
      for (const l of this.inet.tcp.on(this.remotePort)) {
        const i = l.waiting.indexOf(this);
        if (i >= 0) l.waiting.splice(i, 1);
      }
    }
    super.closed();
  }
}

// ------------------------------------------------------------ UDP

export class UdpSocket extends InetSocket {
  protected readonly protocolOptions = [1, 100, 101, 102];

  constructor(inet: Inet, flags: number) {
    super(inet, SOCK_DGRAM, IPPROTO_UDP, flags);
  }
  protected get ports(): Ports<InetSocket> {
    return this.inet.udp as Ports<InetSocket>;
  }
  protected conflicts(other: InetSocket): boolean {
    return !(this.reuse && other.reuse) && !(this.reusePort && other.reusePort);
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
    if (this.inet.isBroadcast(ip) && !this.options.get(SO_BROADCAST)) fail(E.EACCES);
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

  protected sendPacket(t: Thread, data: Uint8Array, _files: OpenFile[], to: Uint8Array | null, flags: number): number {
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
    if (broadcast && !this.options.get(SO_BROADCAST)) fail(E.EACCES);
    if (isMulticast(ip)) fail(E.ENETUNREACH);
    if (data.length > MAX_DATAGRAM) fail(E.EMSGSIZE);
    const local = this.inet.isLocal(ip);
    if (!local && data.length + UDP_HEADERS > (this.inet.net!.route(ip)?.mtu ?? 1500)) fail(E.EMSGSIZE);
    if (this.error !== 0) fail(this.takeError());
    if (this.shutWrite) this.pipe(t, flags, false);
    if (local) {
      const found = this.inet.datagram(from, this.localPort, ip, port, data);
      if (!found && !broadcast) this.inet.undelivered(this.localPort, ip, port, E.ECONNREFUSED);
      return data.length;
    }
    const net = this.inet.net!;
    if (!net.udpSend(this.localPort, ip, port, this.ttl, data)) this.waitToSend(t, [net.canSend], flags);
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
    return (this.localIp !== 0 ? 1 : 0) + (this.remoteIp !== 0 ? 1 : 0) + (this.remotePort !== 0 ? 1 : 0);
  }
  protected override nothing(t: Thread, flags: number): Received {
    if (this.error === 0 && this.shutRead && this.nonblock(flags)) fail(E.EAGAIN);
    return super.nothing(t, flags);
  }
  protected override receivePacket(t: Thread, out: Uint8Array, flags: number): Received {
    if (flags & MSG_OOB) fail(E.EOPNOTSUPP);
    if (this.error !== 0) fail(this.takeError());
    return super.receivePacket(t, out, flags);
  }
}

// ------------------------------------------------------------ all of it

const LO_MTU = 65536;
const IFF = { UP: 1, BROADCAST: 2, LOOPBACK: 8, RUNNING: 0x40, MULTICAST: 0x1000 };
const LO: NetIface = {
  name: "lo", mac: new Uint8Array(6), mtu: LO_MTU, up: true, ip: LOOPBACK, prefix: 8, gateway: 0, rxBytes: 0, rxPackets: 0, rxDropped: 0, txBytes: 0, txPackets: 0, txDropped: 0,
};

export class Inet {
  readonly tcp = new Ports<TcpSocket>();
  readonly udp = new Ports<UdpSocket>();
  /** What's beyond this machine (null: nothing). */
  readonly net: Network | null;

  constructor(readonly kernel: Kernel) {
    const post = kernel.host.network;
    this.net = post === undefined ? null : new Network(this, post);
  }

  socket(kind: number, protocol: number, flags: number): Socket {
    if (kind === SOCK_STREAM) return protocol === 0 || protocol === IPPROTO_TCP ? new TcpSocket(this, flags) : fail(E.EPROTONOSUPPORT);
    if (kind === SOCK_DGRAM) return protocol === 0 || protocol === IPPROTO_UDP ? new UdpSocket(this, flags) : fail(E.EPROTONOSUPPORT);
    return fail(kind === SOCK_RAW && protocol === 0 ? E.EPROTONOSUPPORT : E.ESOCKTNOSUPPORT);
  }

  isLocal(ip: number): boolean {
    return isLoopback(ip) || (this.net?.isLocal(ip) ?? false);
  }
  isBroadcast(ip: number): boolean {
    return ip === BROADCAST || ip === subnetBroadcast(LOOPBACK, 8) || (this.net?.isBroadcast(ip) ?? false);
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
  datagram(from: number, fromPort: number, ip: number, port: number, data: Uint8Array): boolean {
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
      if (!s.connected || s.remoteIp !== ip || s.remotePort !== toPort) continue;
      s.error = errno;
      s.changed.wake();
      s.inbox.canRead.wake();
    }
  }

  // ------------------------------------------------------------ interfaces

  get ifaces(): NetIface[] {
    return [LO, ...(this.net?.ifaces ?? [])];
  }
  /** SO_BINDTODEVICE: there's one way to everywhere, so the name only has to be one. */
  checkDevice(t: Thread, addr: number, len: number): void {
    const name = stringOf(t.readBytes(addr, Math.max(0, Math.min(len, 16)))).split("\0")[0];
    if (name !== "" && !this.ifaces.some((i) => i.name === name)) fail(E.ENODEV);
  }
  /** SIOCGIF...: what there is to know about interfaces, in a struct ifreq. */
  ioctl(t: Thread, request: number, arg: number): number {
    const ifaces = this.ifaces;
    if (request === 0x8912) {
      // SIOCGIFCONF
      const room = t.readU32(arg) | 0;
      const buf = t.readU64(arg + 8);
      const list = ifaces.filter((i) => i.ip !== 0);
      const n = buf === 0 ? list.length : Math.min(list.length, Math.floor(room / 40));
      for (let k = 0; buf !== 0 && k < n; k++) {
        const b = new Uint8Array(40);
        for (let j = 0; j < list[k].name.length; j++) b[j] = list[k].name.charCodeAt(j);
        b.set(sockaddr(list[k].ip, 0), 16);
        t.writeBytes(buf + 40 * k, b);
      }
      t.writeU32(arg, 40 * n);
      return 0;
    }
    if (request < 0x8910 || request > 0x8970) return fail(E.ENOTTY);
    if (request === 0x8910) {
      // SIOCGIFNAME
      const i = ifaces[(t.readU32(arg + 16) | 0) - 1];
      if (i === undefined) return fail(E.ENODEV);
      const b = new Uint8Array(16);
      for (let j = 0; j < i.name.length; j++) b[j] = i.name.charCodeAt(j);
      t.writeBytes(arg, b);
      return 0;
    }
    const name = stringOf(t.readBytes(arg, 16)).split("\0")[0];
    const index = ifaces.findIndex((x) => x.name === name);
    const i = ifaces[index];
    if (i === undefined) return fail(E.ENODEV);
    const address = (ip: number): number => {
      if (i.ip === 0) fail(E.EADDRNOTAVAIL);
      t.writeBytes(arg + 16, sockaddr(ip, 0));
      return 0;
    };
    switch (request) {
      case 0x8913: // SIOCGIFFLAGS
        t.writeBytes(arg + 16, Uint8Array.of(interfaceFlags(i), interfaceFlags(i) >>> 8));
        return 0;
      case 0x8915: // SIOCGIFADDR
      case 0x8917: // SIOCGIFDSTADDR
        return address(i.ip);
      case 0x8919: // SIOCGIFBRDADDR
        return address(i === LO ? 0 : subnetBroadcast(i.ip, i.prefix));
      case 0x891b: // SIOCGIFNETMASK
        return address(maskOf(i.prefix));
      case 0x891d: // SIOCGIFMETRIC
        t.writeU32(arg + 16, 0);
        return 0;
      case 0x8921: // SIOCGIFMTU
        t.writeU32(arg + 16, i.mtu);
        return 0;
      case 0x8927: {
        // SIOCGIFHWADDR
        const b = new Uint8Array(16);
        const type = i === LO ? 772 : 1;
        b[0] = type;
        b[1] = type >>> 8;
        b.set(i.mac, 2);
        t.writeBytes(arg + 16, b);
        return 0;
      }
      case 0x8933: // SIOCGIFINDEX
        t.writeU32(arg + 16, index + 1);
        return 0;
      case 0x8942: // SIOCGIFTXQLEN
        t.writeU32(arg + 16, 1000);
        return 0;
    }
    return fail(request >= 0x8914 && request < 0x8940 ? E.EPERM : E.ENOTTY);
  }

  // ------------------------------------------------------------ /proc/net

  /** /proc/net/dev: the counters there are now, which have to be asked for. */
  devices(t: Thread | null): string {
    const net = this.net;
    if (net !== null && t !== null) {
      if (t.call.configs === undefined) {
        t.call.configs = net.configs;
        net.post({ type: "net-query" });
      }
      if (net.configs === t.call.configs) t.block([net.answered]);
    }
    const lines = this.ifaces.map((i) => {
      const n = (v: number, w: number): string => String(v).padStart(w);
      return `${i.name.padStart(6)}: ${n(i.rxBytes, 7)} ${n(i.rxPackets, 7)}    0 ${n(i.rxDropped, 4)}    0     0          0         0 ${n(i.txBytes, 8)} ${n(i.txPackets, 7)}    0 ${n(i.txDropped, 4)}    0     0       0          0\n`;
    });
    return `Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n${lines.join("")}`;
  }
  /** /proc/net/route. */
  routes(): string {
    const hex = (ip: number): string => [ip & 255, (ip >>> 8) & 255, (ip >>> 16) & 255, ip >>> 24].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join("");
    const line = (i: NetIface, to: number, gateway: number, flags: number, mask: number): string =>
      `${i.name}\t${hex(to)}\t${hex(gateway)}\t${String(flags).padStart(4, "0")}\t0\t0\t0\t${hex(mask)}\t0\t0\t0`.padEnd(127) + "\n";
    const up = (this.net?.ifaces ?? []).filter((i) => i.up && i.ip !== 0);
    const gateway = up.filter((i) => i.gateway !== 0).map((i) => line(i, 0, i.gateway, 3, 0));
    const subnets = up.map((i) => line(i, (i.ip & maskOf(i.prefix)) >>> 0, 0, 1, maskOf(i.prefix)));
    const head = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT".padEnd(127);
    return `${head}\n${[...gateway, ...subnets].join("")}`;
  }
  /** /proc/net/tcp, /proc/net/udp. */
  table(sockets: InetSocket[], state: (s: InetSocket) => number): string {
    const hex = (v: number, w: number): string => v.toString(16).toUpperCase().padStart(w, "0");
    const address = (ip: number, port: number): string => `${hex(((ip & 255) << 24 | (ip >>> 8 & 255) << 16 | (ip >>> 16 & 255) << 8 | ip >>> 24) >>> 0, 8)}:${hex(port, 4)}`;
    const lines = sockets.map((s, n) =>
      `${String(n).padStart(4)}: ${address(s.localIp, s.localPort)} ${address(s.remoteIp, s.remotePort)} ${hex(state(s), 2)} ${hex(s.peer?.inbox.stream.length ?? 0, 8)}:${hex(s.inbox.stream.length + s.inbox.queued, 8)} 00:00000000 00000000 ${String(s.inode.uid).padStart(5)}        0 ${s.inode.ino} 1 0000000000000000 100 0 0 10 0\n`,
    );
    return `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n${lines.join("")}`;
  }
}

function interfaceFlags(i: NetIface): number {
  if (i === LO) return IFF.UP | IFF.LOOPBACK | IFF.RUNNING;
  return IFF.BROADCAST | IFF.MULTICAST | (i.ip !== 0 || i.up ? IFF.UP : 0) | (i.up ? IFF.RUNNING : 0);
}
