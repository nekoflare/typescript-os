// Sockets: what applications use to talk over the network, with promises
// rather than callbacks, and nothing of the protocols' insides. A TcpSocket
// is a byte stream to a host and port (tcp.ts underneath); a UdpSocket is
// a port to send datagrams from and receive them on (the stack's UDP).
// Addresses are addr.ts's, IPv4's or IPv6's (it parses them; dns.ts resolves
// names to them): looking up a name is the application's business, as with
// BSD sockets. All a name's addresses can be given to connect(), which
// tries one after another, the next before the last has given up (RFC
// 8305), so that one that's nowhere to be reached costs little.
//
//   const s = await TcpSocket.connect((await lookup("example.com")).addresses, 80);
//   await s.write("GET / HTTP/1.0\r\n\r\n");
//   for await (const chunk of s) ...;    // or: await s.read() until null
//   s.close();
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import { isIp6 } from "./addr";
import type { IpAddress } from "./addr";
import { NetError, udpBind, udpBound, udpSend, udpUnbind } from "./stack";
import type { UdpError, UdpSource } from "./stack";
import { ephemeralPort, tcpConnect, tcpListen } from "./tcp";
import type { TcpConnection, TcpListener } from "./tcp";

const encoder = new TextEncoder();

/** A promise that something changes, settled by the next wake. */
class Signal {
  private waiters: (() => void)[] = [];
  wait(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }
}

/** Settles with `p`, or rejects with a timeout after `ms` (Infinity: never). */
function within<T>(
  p: Promise<T>,
  ms: number,
  onTimeout: () => void,
): Promise<T> {
  if (ms === Infinity) return p;
  return new Promise<T>((resolve, reject) => {
    let done = false;
    p.then(
      (v) => {
        done = true;
        resolve(v);
      },
      (e: unknown) => {
        done = true;
        reject(e);
      },
    );
    void sleep(ms).then(() => {
      if (done) return;
      onTimeout();
      reject(new NetError("Connection timed out"));
    });
  });
}

export type ConnectOptions = {
  /** Gives up after so many ms in all. */
  timeout?: number;
  /** Told of each address as it's tried. */
  trying?: (ip: IpAddress) => void;
};
/** How long an address has before the next is tried beside it (ms; RFC 8305 8). */
const NEXT_ATTEMPT = 250;

/** The first of the first's kind, the first of the other, the second of the first's, and so on. */
function alternate(list: readonly IpAddress[]): IpAddress[] {
  const kind = (six: boolean) => list.filter((ip) => isIp6(ip) === six);
  const first = list.length > 0 && isIp6(list[0]);
  const [a, b] = [kind(first), kind(!first)];
  const out: IpAddress[] = [];
  for (let k = 0; k < Math.max(a.length, b.length); k++)
    out.push(...a.slice(k, k + 1), ...b.slice(k, k + 1));
  return out;
}

/** A TCP connection's two byte streams. */
export class TcpSocket {
  private readonly changed = new Signal();
  /** abort() was called: whatever is waiting rejects with this. */
  private aborted: NetError | null = null;

  /** (Of a connection tcp.ts has: connect() and TcpServer make them.) */
  constructor(private readonly conn: TcpConnection) {
    conn.wake = () => this.changed.wake();
  }

  /**
   * Connects to `port` of an address, or of whichever of several answers
   * first; rejects with a NetError (refused, timed out, unreachable: what
   * the first to fail did of, where all do).
   */
  static async connect(
    to: IpAddress | readonly IpAddress[],
    port: number,
    opts: ConnectOptions = {},
  ): Promise<TcpSocket> {
    const list = typeof to === "object" ? alternate(to) : [to];
    if (list.length === 1) {
      opts.trying?.(list[0]);
      return TcpSocket.open(list[0], port, opts.timeout);
    }
    const until = timeNow() + (opts.timeout ?? Infinity);
    let open: TcpSocket | null = null;
    let error: unknown = null;
    let failed = 0;
    const changed = new Signal();
    for (let k = 0; k < list.length && open === null; k++) {
      opts.trying?.(list[k]);
      const before = failed;
      TcpSocket.open(list[k], port, until - timeNow()).then(
        (s) => {
          // (One that comes second isn't needed.)
          if (open !== null) return s.abort();
          open = s;
          changed.wake();
        },
        (e: unknown) => {
          error ??= e;
          failed++;
          changed.wake();
        },
      );
      const next = sleep(NEXT_ATTEMPT);
      let waited = false;
      void next.then(() => (waited = true));
      while (open === null && failed === before && !waited)
        await Promise.race([next, changed.wait()]);
    }
    while (open === null && failed < list.length) await changed.wait();
    if (open !== null) return open;
    throw error ?? new NetError("Network is unreachable");
  }

  private static async open(
    ip: IpAddress,
    port: number,
    timeout = Infinity,
  ): Promise<TcpSocket> {
    const s = new TcpSocket(tcpConnect(ip, port));
    const open = (async () => {
      while (s.conn.state === "SYN-SENT") {
        s.check();
        await s.changed.wait();
      }
      s.check();
      return s;
    })();
    return within(open, timeout, () => s.abort());
  }

  get localAddress(): IpAddress {
    return this.conn.localIp;
  }
  get localPort(): number {
    return this.conn.localPort;
  }
  get remoteAddress(): IpAddress {
    return this.conn.remoteIp;
  }
  get remotePort(): number {
    return this.conn.remotePort;
  }
  /** The connection's state (ESTABLISHED, CLOSE-WAIT, ...). */
  get state(): string {
    return this.conn.state;
  }

  /** Throws why the connection ended, if it ended badly. */
  private check(): void {
    if (this.aborted !== null) throw this.aborted;
    if (this.conn.state === "CLOSED" && this.conn.error !== null)
      throw this.conn.error;
  }

  /**
   * Sends `data` (a string goes as UTF-8); resolves once it's all in the
   * send buffer (not once it has arrived), waiting for room.
   */
  async write(data: Uint8Array | string): Promise<void> {
    let b = typeof data === "string" ? encoder.encode(data) : data;
    while (b.length > 0) {
      this.check();
      if (!this.conn.writable) throw new NetError("Broken pipe");
      const n = Math.min(b.length, this.conn.sendSpace);
      if (n === 0) {
        await this.changed.wait();
        continue;
      }
      this.conn.write(b.subarray(0, n));
      b = b.subarray(n);
    }
  }

  /** The next bytes received (up to `max`), or null when the peer has closed its side. */
  async read(max = Infinity): Promise<Uint8Array | null> {
    for (;;) {
      if (this.conn.readable > 0) return this.conn.take(max);
      this.check();
      if (this.conn.eof || this.conn.state === "CLOSED") return null;
      await this.changed.wait();
    }
  }

  /** Resolves once everything written has been acknowledged. */
  async flush(): Promise<void> {
    while (this.conn.unacked > 0) {
      this.check();
      if (this.conn.state === "CLOSED") return;
      await this.changed.wait();
    }
  }

  /** Sends a FIN after what's written: no more writes; reads go on until the peer closes. */
  end(): void {
    this.conn.close();
  }

  /** Done with it: what's written still goes, then the connection; what wasn't read, or comes yet, resets it. */
  close(): void {
    this.conn.release();
  }

  /** Ends it now with a RST; reads and writes waiting reject. */
  abort(reason = "Connection aborted"): void {
    if (this.aborted === null) this.aborted = new NetError(reason);
    this.conn.abort();
    this.changed.wake();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    for (;;) {
      const b = await this.read();
      if (b === null) return;
      yield b;
    }
  }
}

/** A port that takes connections, each a TcpSocket for accept(). */
export class TcpServer {
  private readonly queue: TcpSocket[] = [];
  private readonly changed = new Signal();
  private readonly listener: TcpListener;
  private closed = false;

  /** Listens on `port` (0: a free one) of `ip` (0: any IPv4 address of ours; ANY: any, IPv6's too); throws if it's taken. */
  constructor(port = 0, ip: IpAddress = 0, backlog = 4) {
    this.listener = tcpListen(
      port === 0 ? ephemeralPort() : port,
      ip,
      backlog,
      (conn) => {
        if (this.closed) return conn.abort();
        this.queue.push(new TcpSocket(conn));
        this.changed.wake();
      },
    );
  }

  get port(): number {
    return this.listener.port;
  }

  /** The next connection, or null once closed (or after `timeout` ms). */
  async accept(timeout = Infinity): Promise<TcpSocket | null> {
    const until = timeNow() + timeout;
    for (;;) {
      const s = this.queue.shift();
      if (s !== undefined) {
        this.listener.accepted();
        return s;
      }
      const left = until - timeNow();
      if (this.closed || left <= 0) return null;
      const woke = this.changed.wait();
      await (timeout === Infinity ? woke : Promise.race([woke, sleep(left)]));
    }
  }

  /** Takes no more; connections nobody accepted are reset. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listener.close();
    for (const s of this.queue.splice(0)) s.abort();
    this.changed.wake();
  }
}

/** A datagram received: its bytes, who sent it from which port. */
export type Datagram = {
  data: Uint8Array;
  from: IpAddress;
  port: number;
  source: UdpSource;
};

/** A bound UDP port. */
export class UdpSocket {
  private readonly queue: Datagram[] = [];
  private readonly changed = new Signal();
  private closed = false;
  /** The last ICMP error about a datagram sent from here (port unreachable, ...). */
  private error: UdpError | null = null;

  private constructor(readonly port: number) {}

  /** Binds `port`, or (0) a free one of the ephemeral range. */
  static bind(port = 0): UdpSocket {
    if (port === 0) {
      const start = crypto.getRandomValues(new Uint16Array(1))[0];
      for (let n = 0; n < 16384 && (port === 0 || udpBound(port)); n++)
        port = 49152 + ((start + n) & 16383);
    }
    const s = new UdpSocket(port);
    udpBind(
      port,
      (data, from) => {
        // A full queue drops, as a socket buffer does.
        if (s.queue.length >= 64) return;
        s.queue.push({
          data: data.slice(),
          from: from.src,
          port: from.srcPort,
          source: from,
        });
        s.changed.wake();
      },
      (e) => {
        s.error = e;
        s.changed.wake();
      },
    );
    return s;
  }

  send(ip: IpAddress, port: number, data: Uint8Array | string): Promise<void> {
    if (this.closed) return Promise.reject(new NetError("Socket is closed"));
    return udpSend(
      ip,
      this.port,
      port,
      typeof data === "string" ? encoder.encode(data) : data,
    );
  }

  /**
   * The next datagram, or null after `timeout` ms. An ICMP error about what
   * this socket sent rejects (once) with a NetError saying so.
   */
  async receive(timeout = Infinity): Promise<Datagram | null> {
    const until = timeNow() + timeout;
    for (;;) {
      const d = this.queue.shift();
      if (d !== undefined) return d;
      if (this.error !== null) {
        const e = this.error;
        this.error = null;
        throw new NetError(e.message, e.from);
      }
      if (this.closed) return null;
      const left = until - timeNow();
      if (left <= 0) return null;
      const woke = this.changed.wait();
      await (timeout === Infinity ? woke : Promise.race([woke, sleep(left)]));
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    udpUnbind(this.port);
    this.changed.wake();
  }
}
