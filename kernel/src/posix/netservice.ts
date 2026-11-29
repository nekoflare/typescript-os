// The network stack for the POSIX agent: what its kernel asks for by messages
// (protocol.ts), done with net/'s TCP and UDP.
import { NetError, allIfaces, udpBind, udpSend, udpUnbind, watchIfaces } from "../net/stack";
import { tcpConnect, tcpListen } from "../net/tcp";
import type { TcpConnection, TcpListener } from "../net/tcp";
import { TCP_WINDOW, UDP_COST, UDP_WINDOW } from "./protocol";
import type { FromNet, ToNet } from "./protocol";

const CHUNK = 16384;
const MIN_BACKLOG = 16;

/** Error numbers for what the stack says. */
const ERRORS: [string, number][] = [
  ["Connection refused", 111],
  ["Connection reset", 104],
  ["Connection timed out", 110],
  ["Network is unreachable", 101],
  ["Cannot assign", 99],
  ["Address already in use", 98],
  ["Message too long", 90],
  ["Destination Net Unreachable", 101],
  ["Destination Host Unreachable", 113],
  ["Destination Protocol Unreachable", 92],
  ["Destination Port Unreachable", 111],
  ["Frag needed", 90],
  ["Source Route Failed", 95],
];
function errnoOf(e: unknown): number {
  if (!(e instanceof Error)) return 5;
  return ERRORS.find(([m]) => e.message.startsWith(m))?.[1] ?? (e instanceof NetError ? 113 : 5);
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
  private readonly listeners = new Map<number, TcpListener>();
  /** What's handed over and not yet taken, by port. */
  private readonly udpPorts = new Map<number, { outstanding: number }>();
  private nextId = 1;

  constructor(private readonly post: (m: FromNet) => void) {
    const config = (): void => this.config();
    watchIfaces({ added: config, removed: config, link: config, configured: config });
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
        this.listeners.get(m.port)?.close();
        this.listeners.delete(m.port);
        return;
      case "tcp-accepted":
        return this.listeners.get(m.port)?.accepted();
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
    if (m.type === "tcp-send") c.queue.push(m.data);
    else if (m.type === "tcp-taken") c.outstanding -= m.bytes;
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
    this.post({
      type: "net-config",
      ifaces: allIfaces().map((i) => ({ name: i.name, mac: i.nic.mac, mtu: i.nic.mtu, up: i.nic.link, ip: i.ip, prefix: i.prefix, gateway: i.gateway, ...i.nic.stats })),
    });
  }

  // ------------------------------------------------------------ TCP

  private add(id: number, tcp: TcpConnection, open: boolean): Connection {
    const c: Connection = { id, tcp, queue: [], outstanding: 0, open, eof: false, end: false, release: false };
    this.connections.set(id, c);
    tcp.wake = () => this.serve(c);
    return c;
  }
  private drop(c: Connection): void {
    c.tcp.wake = () => {};
    this.connections.delete(c.id);
  }

  private connect(m: Extract<ToNet, { type: "tcp-connect" }>): void {
    try {
      this.add(m.id, tcpConnect(m.ip, m.port, m.localPort), false);
    } catch (e) {
      this.post({ type: "tcp-gone", id: m.id, errno: errnoOf(e) });
    }
  }

  private listen(m: Extract<ToNet, { type: "tcp-listen" }>): void {
    const old = this.listeners.get(m.port);
    // (That one was accepted takes a while to be said here, so a short backlog would be full of those.)
    const backlog = Math.max(m.backlog, MIN_BACKLOG);
    if (old !== undefined) {
      old.backlog = backlog;
      return this.post({ type: "tcp-listening", port: m.port, errno: 0 });
    }
    try {
      const l = tcpListen(m.port, m.ip, backlog, (tcp) => {
        if (this.listeners.get(m.port) !== l) return tcp.abort();
        const id = this.nextId;
        this.nextId += 2;
        this.add(id, tcp, true);
        this.post({ type: "tcp-incoming", port: m.port, id, ip: tcp.remoteIp, fromPort: tcp.remotePort, localIp: tcp.localIp });
      });
      this.listeners.set(m.port, l);
      this.post({ type: "tcp-listening", port: m.port, errno: 0 });
    } catch (e) {
      this.post({ type: "tcp-listening", port: m.port, errno: errnoOf(e) });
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
      const data = tcp.take(over ? CHUNK : Math.min(CHUNK, TCP_WINDOW - c.outstanding));
      c.outstanding += data.length;
      this.post({ type: "tcp-data", id: c.id, data });
    }
    if (tcp.eof && tcp.readable === 0 && !c.eof) {
      c.eof = true;
      this.post({ type: "tcp-eof", id: c.id });
    }
    if (over) {
      this.drop(c);
      this.post({ type: "tcp-gone", id: c.id, errno: tcp.error === null ? 0 : errnoOf(tcp.error) });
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
          this.post({ type: "udp-data", port, ip: from.src, fromPort: from.srcPort, dst: from.dst, data: data.slice() });
        },
        (e) => this.post({ type: "udp-error", port, ip: e.dst, toPort: e.dstPort, errno: errnoOf(new NetError(e.message)) }),
      );
    } catch {
      return this.post({ type: "udp-opened", port, errno: 98 });
    }
    this.udpPorts.set(port, p);
    this.post({ type: "udp-opened", port, errno: 0 });
  }
  private udpSend(m: Extract<ToNet, { type: "udp-send" }>): void {
    void udpSend(m.ip, m.port, m.toPort, m.data, { ttl: m.ttl })
      .catch((e: unknown) => this.post({ type: "udp-error", port: m.port, ip: m.ip, toPort: m.toPort, errno: errnoOf(e) }))
      .then(() => this.post({ type: "udp-sent", port: m.port, bytes: m.data.length + UDP_COST }));
  }
}
