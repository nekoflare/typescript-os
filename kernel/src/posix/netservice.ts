// The network stack for the POSIX agent: what its kernel asks for by messages
// (protocol.ts), done with net/'s TCP and UDP.
import {
  NetError,
  allIfaces,
  udpBind,
  udpSend,
  udpUnbind,
  watchIfaces,
} from "@/net/stack";
import { ephemeralPort, tcpConnect, tcpListen } from "@/net/tcp";
import type { TcpConnection, TcpListener } from "@/net/tcp";
import { timeNow } from "jsos:intrinsics";
import * as E from "./errno";
import { TCP_WINDOW, UDP_COST, UDP_WINDOW } from "./protocol";
import type { FromNet, ToNet } from "./protocol";

const CHUNK = 16384;
const MIN_BACKLOG = 16;
/** Bytes that wait for a connection's room, or for a datagram's next hop, in all. */
const QUEUED_MAX = 64 << 20;
const SENDING_MAX = 16 << 20;

/** Error numbers for what the stack says. */
const ERRORS: [string, number][] = [
  ["Connection refused", E.ECONNREFUSED],
  ["Connection reset", E.ECONNRESET],
  ["Connection timed out", E.ETIMEDOUT],
  ["Network is unreachable", E.ENETUNREACH],
  ["Cannot assign", E.EADDRNOTAVAIL],
  ["Address already in use", E.EADDRINUSE],
  ["No buffer space", E.ENOBUFS],
  ["Message too long", E.EMSGSIZE],
  ["Destination Net Unreachable", E.ENETUNREACH],
  ["Destination Host Unreachable", E.EHOSTUNREACH],
  ["Destination Protocol Unreachable", E.ENOPROTOOPT],
  ["Destination Port Unreachable", E.ECONNREFUSED],
  ["Frag needed", E.EMSGSIZE],
  ["Source Route Failed", E.EOPNOTSUPP],
  ["Communication Administratively Prohibited", E.EACCES],
];
function errnoOf(e: unknown): number {
  if (!(e instanceof Error)) return E.EIO;
  return (
    ERRORS.find(([m]) => e.message.startsWith(m))?.[1] ??
    (e instanceof NetError ? E.EHOSTUNREACH : E.EIO)
  );
}

type Connection = {
  readonly id: number;
  readonly tcp: TcpConnection;
  /** What's to be sent that the connection has no room for yet. */
  queue: Uint8Array[];
  /** Received bytes handed over and not yet taken. */
  outstanding: number;
  open: boolean;
  eof: boolean;
  /** After what's queued: a FIN; nobody reads. */
  end: boolean;
  release: boolean;
};

export class NetService {
  private readonly connections = new Map<number, Connection>();
  /** By their numbers. */
  private readonly listeners = new Map<number, TcpListener>();
  /** What's handed over and not yet taken, by port. */
  private readonly udpPorts = new Map<number, { outstanding: number }>();
  private nextId = 1;
  private queued = 0;
  private sending = 0;

  constructor(private readonly post: (m: FromNet) => void) {
    const config = (): void => this.config();
    watchIfaces({
      added: config,
      removed: config,
      link: config,
      configured: config,
    });
    config();
  }

  receive(m: ToNet): void {
    switch (m.type) {
      case "net-query":
        return this.config();
      case "tcp-connect":
        return this.connect(m);
      case "tcp-listen":
        return this.listen(m);
      case "tcp-unlisten":
        this.listeners.get(m.listener)?.close();
        this.listeners.delete(m.listener);
        return;
      case "tcp-accepted":
        return this.listeners.get(m.listener)?.accepted();
      case "udp-open":
        return this.udpOpen(m.port);
      case "udp-close":
        if (this.udpPorts.delete(m.port)) udpUnbind(m.port);
        return;
      case "udp-send":
        return this.udpSend(m);
      case "udp-taken": {
        const p = this.udpPorts.get(m.port);
        if (p !== undefined) p.outstanding -= m.bytes;
        return;
      }
    }
    const c = this.connections.get(m.id);
    if (c === undefined) return;
    if (m.type === "tcp-abort") {
      this.drop(c);
      return c.tcp.abort();
    }
    if (m.type === "tcp-send") {
      // (Those nobody has open any more make room first.)
      if (this.queued + m.data.length > QUEUED_MAX)
        for (const o of [...this.connections.values()].filter(
          (x) => x.release,
        )) {
          this.drop(o);
          o.tcp.abort();
        }
      if (this.queued + m.data.length > QUEUED_MAX) {
        this.drop(c);
        c.tcp.abort();
        return this.post({ type: "tcp-gone", id: c.id, errno: E.ENOBUFS });
      }
      c.queue.push(m.data);
      this.queued += m.data.length;
    } else if (m.type === "tcp-taken") c.outstanding -= m.bytes;
    else if (m.type === "tcp-end") c.end = true;
    else c.end = c.release = true;
    this.serve(c);
  }

  /** The POSIX kernel is gone: so is what it had open. */
  stop(): void {
    for (const c of [...this.connections.values()]) {
      this.drop(c);
      c.tcp.abort();
    }
    for (const l of this.listeners.values()) l.close();
    for (const port of this.udpPorts.keys()) udpUnbind(port);
    this.listeners.clear();
    this.udpPorts.clear();
  }

  private config(): void {
    const now = timeNow();
    this.post({
      type: "net-config",
      ifaces: allIfaces().map((i) => ({
        index: i.index,
        name: i.name,
        mac: i.nic.mac,
        mtu: i.nic.mtu,
        up: i.nic.link,
        ip: i.ip,
        prefix: i.prefix,
        gateway: i.gateway,
        // (Times are this agent's: what's left is whether they've passed.)
        ip6: i.ip6.map((a) => ({
          ...a,
          preferred: a.preferred > now ? Infinity : 0,
          valid: Infinity,
        })),
        prefixes: [...i.link6.prefixes].map(([ip, { length }]) => ({
          ip,
          length,
        })),
        router6: i.link6.routers.size > 0,
        mtu6: i.link6.mtu,
        ...i.nic.stats,
      })),
    });
  }

  // ------------------------------------------------------------ TCP

  private add(id: number, tcp: TcpConnection, open: boolean): Connection {
    const c: Connection = {
      id,
      tcp,
      queue: [],
      outstanding: 0,
      open,
      eof: false,
      end: false,
      release: false,
    };
    this.connections.set(id, c);
    tcp.wake = () => this.serve(c);
    return c;
  }
  private drop(c: Connection): void {
    c.tcp.wake = () => {};
    this.connections.delete(c.id);
    for (const data of c.queue) this.queued -= data.length;
    c.queue = [];
  }

  private connect(m: Extract<ToNet, { type: "tcp-connect" }>): void {
    try {
      this.add(
        m.id,
        tcpConnect(
          m.ip,
          m.port,
          m.localPort === 0 ? ephemeralPort() : m.localPort,
          m.localIp,
        ),
        false,
      );
    } catch (e) {
      this.post({ type: "tcp-gone", id: m.id, errno: errnoOf(e) });
    }
  }

  private listen(m: Extract<ToNet, { type: "tcp-listen" }>): void {
    const { listener } = m;
    const old = this.listeners.get(listener);
    // (That one was accepted takes a while to be said here, so a short backlog would be full of those.)
    const backlog = Math.max(m.backlog, MIN_BACKLOG);
    if (old !== undefined) {
      old.backlog = backlog;
      return this.post({ type: "tcp-listening", listener, errno: 0 });
    }
    try {
      const l = tcpListen(m.port, m.ip, backlog, (tcp) => {
        if (this.listeners.get(listener) !== l) return tcp.abort();
        const id = this.nextId;
        this.nextId += 2;
        this.add(id, tcp, true);
        this.post({
          type: "tcp-incoming",
          listener,
          id,
          ip: tcp.remoteIp,
          fromPort: tcp.remotePort,
          localIp: tcp.localIp,
        });
      });
      this.listeners.set(listener, l);
      this.post({ type: "tcp-listening", listener, errno: 0 });
    } catch (e) {
      this.post({ type: "tcp-listening", listener, errno: errnoOf(e) });
    }
  }

  /** Moves what can be moved, both ways. */
  private serve(c: Connection): void {
    const { tcp } = c;
    if (!c.open && tcp.state !== "SYN-SENT" && tcp.state !== "CLOSED") {
      c.open = true;
      this.post({ type: "tcp-open", id: c.id, localIp: tcp.localIp });
    }
    let sent = 0;
    while (c.queue.length > 0 && tcp.writable && tcp.sendSpace > 0) {
      const data = c.queue[0];
      const n = Math.min(data.length, tcp.sendSpace);
      tcp.write(data.subarray(0, n));
      sent += n;
      if (n === data.length) c.queue.shift();
      else c.queue[0] = data.subarray(n);
    }
    this.queued -= sent;
    if (sent > 0) this.post({ type: "tcp-sent", id: c.id, bytes: sent });
    if (c.open && c.queue.length === 0) {
      if (c.release) {
        this.drop(c);
        return tcp.release();
      }
      if (c.end) tcp.close();
    }
    const over = tcp.ended;
    while (tcp.readable > 0 && (over || c.outstanding < TCP_WINDOW)) {
      const data = tcp.take(
        over ? CHUNK : Math.min(CHUNK, TCP_WINDOW - c.outstanding),
      );
      c.outstanding += data.length;
      this.post({ type: "tcp-data", id: c.id, data });
    }
    if (tcp.eof && tcp.readable === 0 && !c.eof) {
      c.eof = true;
      this.post({ type: "tcp-eof", id: c.id });
    }
    if (over) {
      this.drop(c);
      this.post({
        type: "tcp-gone",
        id: c.id,
        errno: tcp.error === null ? 0 : errnoOf(tcp.error),
      });
    }
  }

  // ------------------------------------------------------------ UDP

  private udpOpen(port: number): void {
    const p = { outstanding: 0 };
    try {
      udpBind(
        port,
        (data, from) => {
          const cost = data.length + UDP_COST;
          if (p.outstanding + cost > UDP_WINDOW) return;
          p.outstanding += cost;
          this.post({
            type: "udp-data",
            port,
            ip: from.src,
            fromPort: from.srcPort,
            dst: from.dst,
            data: data.slice(),
          });
        },
        (e) =>
          this.post({
            type: "udp-error",
            port,
            ip: e.dst,
            toPort: e.dstPort,
            errno: errnoOf(new NetError(e.message)),
          }),
      );
    } catch {
      return this.post({ type: "udp-opened", port, errno: E.EADDRINUSE });
    }
    this.udpPorts.set(port, p);
    this.post({ type: "udp-opened", port, errno: 0 });
  }
  private udpSend(m: Extract<ToNet, { type: "udp-send" }>): void {
    const cost = m.data.length + UDP_COST;
    this.sending += cost;
    const sent =
      this.sending > SENDING_MAX
        ? Promise.reject(new NetError("No buffer space available"))
        : udpSend(m.ip, m.port, m.toPort, m.data, {
            ttl: m.ttl ?? undefined,
            src: m.from ?? undefined,
          });
    void sent
      .catch((e: unknown) =>
        this.post({
          type: "udp-error",
          port: m.port,
          ip: m.ip,
          toPort: m.toPort,
          errno: errnoOf(e),
        }),
      )
      .then(() => {
        this.sending -= cost;
        this.post({ type: "udp-sent", port: m.port, bytes: cost });
      });
  }
}
