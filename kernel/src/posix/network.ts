// The network as the POSIX kernel sees it: the stack is the desktop's agent's
// (netservice.ts), and what's said to it goes by messages (protocol.ts). A
// connection there is, here, the other end of a TCP socket (Remote).
import { sameSubnet, subnetBroadcast } from "@/net/addr";
import { SysError } from "./errno";
import type { Inet, TcpSocket } from "./inet";
import { TCP_WINDOW, UDP_COST, UDP_WINDOW } from "./protocol";
import type { FromNet, NetIface, ToNet } from "./protocol";
import { Inbox } from "./sockets";
import type { Peer } from "./sockets";
import { WaitQueue } from "./vfs";

const CHUNK = 16384;
/** Connections that go on sending what nobody has open any more. */
const ORPHANS = 256;

/** What goes out to a peer: sent as it comes. */
class Outbox extends Inbox {
  constructor(private readonly remote: Remote) {
    super();
  }
  override arrived(): void {
    this.remote.pump();
  }
}

/** The far end of a connection. */
export class Remote implements Peer {
  readonly inbox = new Outbox(this);
  /** The socket here (null: it's closed). */
  socket: TcpSocket | null;
  /** Bytes sent and not yet taken. */
  private inFlight = 0;
  /** Bytes read that weren't said to be. */
  private read = 0;
  private ending = false;
  closing = false;
  private ended = false;

  constructor(
    private readonly net: Network,
    readonly id: number,
    socket: TcpSocket,
  ) {
    this.socket = socket;
  }
  /** Sends what can be sent. */
  pump(): void {
    const out = this.inbox.stream;
    while (out.length > 0 && this.inFlight < TCP_WINDOW) {
      const data = new Uint8Array(
        Math.min(CHUNK, out.length, TCP_WINDOW - this.inFlight),
      );
      out.take(data);
      this.inbox.taken += data.length;
      this.inFlight += data.length;
      this.net.post({ type: "tcp-send", id: this.id, data });
      this.inbox.canWrite.wake();
    }
    if (out.length > 0) return;
    if (this.closing) {
      this.net.post({ type: "tcp-close", id: this.id });
      this.net.forget(this);
    } else if (this.ending && !this.ended) {
      this.ended = true;
      this.net.post({ type: "tcp-end", id: this.id });
    }
  }
  sent(bytes: number): void {
    this.inFlight -= bytes;
    this.pump();
  }
  abort(): void {
    this.net.post({ type: "tcp-abort", id: this.id });
    this.net.forget(this);
  }

  peerShut(_read: boolean, write: boolean): void {
    this.ending ||= write;
    this.pump();
  }
  peerClosed(unread: boolean): void {
    this.socket = null;
    if (unread || this.net.orphans >= ORPHANS) return this.abort();
    this.closing = true;
    this.net.orphans++;
    this.pump();
  }
  peerRead(n: number): void {
    this.read += n;
    // Not for every byte.
    if (this.read < CHUNK / 2 && (this.socket?.inbox.stream.length ?? 0) > 0)
      return;
    this.net.post({ type: "tcp-taken", id: this.id, bytes: this.read });
    this.read = 0;
  }
}

/** A UDP port, opened there for the sockets bound to it. */
type UdpPort = {
  users: number;
  opened: boolean;
  errno: number;
  inFlight: number;
};

export class Network {
  ifaces: NetIface[] = [];
  /** How often that came. */
  configs = 0;
  /** Woken by answers: the configuration's, a listener's, a port's. */
  readonly answered = new WaitQueue();
  /** Woken when more datagrams can be sent. */
  readonly canSend = new WaitQueue();
  private readonly remotes = new Map<number, Remote>();
  orphans = 0;
  private readonly listeners = new Map<
    number,
    { socket: TcpSocket; errno: number | null }
  >();
  private readonly udpPorts = new Map<number, UdpPort>();
  private nextId = 2;

  constructor(
    private readonly inet: Inet,
    readonly post: (m: ToNet) => void,
  ) {}

  receive(m: FromNet): void {
    switch (m.type) {
      case "net-config":
        this.ifaces = m.ifaces;
        this.configs++;
        return this.answered.wake();
      case "tcp-listening": {
        const l = this.listeners.get(m.port);
        if (l !== undefined) l.errno = m.errno;
        return this.answered.wake();
      }
      case "tcp-incoming": {
        const l = this.listeners.get(m.port);
        if (l === undefined) return this.post({ type: "tcp-abort", id: m.id });
        let s: TcpSocket;
        try {
          s = l.socket.arrival(m.localIp, m.ip, m.fromPort, true);
        } catch (e) {
          if (!(e instanceof SysError)) throw e;
          this.accepted(m.port);
          return this.post({ type: "tcp-abort", id: m.id });
        }
        const r = new Remote(this, m.id, s);
        this.remotes.set(m.id, r);
        s.opened(r);
        return l.socket.queue(s);
      }
      case "udp-opened": {
        const p = this.udpPorts.get(m.port);
        if (p === undefined) return;
        p.opened = true;
        p.errno = m.errno;
        return this.answered.wake();
      }
      case "udp-data":
        this.post({
          type: "udp-taken",
          port: m.port,
          bytes: m.data.length + UDP_COST,
        });
        this.inet.datagram(m.ip, m.fromPort, m.dst, m.port, m.data);
        return;
      case "udp-sent": {
        const p = this.udpPorts.get(m.port);
        if (p === undefined) return;
        p.inFlight -= m.bytes;
        return this.canSend.wake();
      }
      case "udp-error":
        return this.inet.undelivered(m.port, m.ip, m.toPort, m.errno);
    }
    const r = this.remotes.get(m.id);
    if (r === undefined) return;
    const s = r.socket;
    switch (m.type) {
      case "tcp-open":
        if (s !== null) {
          s.localIp = m.localIp;
          s.opened(r);
        }
        return;
      case "tcp-data":
        // (Nobody reads it: the peer is to know.)
        if (s === null) return r.abort();
        s.inbox.stream.push(m.data);
        return s.inbox.arrived();
      case "tcp-sent":
        return r.sent(m.bytes);
      case "tcp-eof":
        return s?.peerShut(false, true);
      case "tcp-gone":
        this.forget(r);
        return s?.gone(m.errno);
    }
  }
  forget(r: Remote): void {
    if (this.remotes.delete(r.id) && r.closing) this.orphans--;
  }

  /** The interface whose subnet has `ip`, else the first with a gateway. */
  route(ip: number): NetIface | null {
    const up = this.ifaces.filter((i) => i.up && i.ip !== 0);
    return (
      up.find((i) => sameSubnet(i.ip, ip, i.prefix)) ??
      up.find((i) => i.gateway !== 0) ??
      null
    );
  }
  isLocal(ip: number): boolean {
    return this.ifaces.some((i) => i.ip !== 0 && i.ip === ip);
  }
  isBroadcast(ip: number): boolean {
    return this.ifaces.some(
      (i) =>
        i.ip !== 0 && i.prefix < 31 && ip === subnetBroadcast(i.ip, i.prefix),
    );
  }

  // ------------------------------------------------------------ TCP

  connect(s: TcpSocket, ip: number, port: number, localPort: number): Remote {
    const r = new Remote(this, this.nextId, s);
    this.nextId += 2;
    this.remotes.set(r.id, r);
    this.post({ type: "tcp-connect", id: r.id, ip, port, localPort });
    return r;
  }
  listen(s: TcpSocket, ip: number, port: number, backlog: number): void {
    const l = this.listeners.get(port);
    if (l === undefined) this.listeners.set(port, { socket: s, errno: null });
    this.post({ type: "tcp-listen", port, ip, backlog });
  }
  /** How that went (null: not known yet). */
  listenResult(port: number): number | null {
    return this.listeners.get(port)?.errno ?? null;
  }
  accepted(port: number): void {
    this.post({ type: "tcp-accepted", port });
  }
  unlisten(s: TcpSocket, port: number): void {
    if (this.listeners.get(port)?.socket !== s) return;
    this.listeners.delete(port);
    this.post({ type: "tcp-unlisten", port });
  }

  // ------------------------------------------------------------ UDP

  udpOpen(port: number): void {
    const p = this.udpPorts.get(port);
    if (p !== undefined) return void p.users++;
    this.udpPorts.set(port, { users: 1, opened: false, errno: 0, inFlight: 0 });
    this.post({ type: "udp-open", port });
  }
  /** How that went (null: not known yet). */
  udpResult(port: number): number | null {
    const p = this.udpPorts.get(port);
    return p === undefined || !p.opened ? null : p.errno;
  }
  udpClose(port: number): void {
    const p = this.udpPorts.get(port);
    if (p === undefined || --p.users > 0) return;
    this.udpPorts.delete(port);
    this.post({ type: "udp-close", port });
  }
  /** Sends a datagram; false if there are too many on their way. */
  udpSend(
    port: number,
    ip: number,
    toPort: number,
    ttl: number,
    data: Uint8Array,
  ): boolean {
    const p = this.udpPorts.get(port);
    if (p === undefined) return true;
    const cost = data.length + UDP_COST;
    if (p.inFlight + cost > UDP_WINDOW) return false;
    p.inFlight += cost;
    this.post({ type: "udp-send", port, ip, toPort, ttl, data: data.slice() });
    return true;
  }
}
