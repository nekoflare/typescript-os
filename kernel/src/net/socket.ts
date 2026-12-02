// Sockets: what applications use to talk over the network, with promises
// rather than callbacks, and nothing of the protocols' insides. A TcpSocket
// is a byte stream to a host and port (tcp.ts underneath); a UdpSocket is
// a port to send datagrams from and receive them on (the stack's UDP).
// Addresses are numbers (addr.ts parses them; dns.ts resolves names to
// them): looking up a name is the application's business, as with BSD
// sockets.
//
//   const s = await TcpSocket.connect(ip, 80);
//   await s.write("GET / HTTP/1.0\r\n\r\n");
//   for await (const chunk of s) ...;    // or: await s.read() until null
//   s.close();
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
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

export type ConnectOptions = { timeout?: number };

/** A TCP connection's two byte streams. */
export class TcpSocket {
  private readonly changed = new Signal();
  /** abort() was called: whatever is waiting rejects with this. */
  private aborted: NetError | null = null;

  /** (Of a connection tcp.ts has: connect() and TcpServer make them.) */
  constructor(private readonly conn: TcpConnection) {
    conn.wake = () => this.changed.wake();
  }

  /** Connects to `ip`:`port`; rejects with a NetError (refused, timed out, unreachable). */
  static async connect(
    ip: number,
    port: number,
    opts: ConnectOptions = {},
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
    return within(open, opts.timeout ?? Infinity, () => s.abort());
  }

  get localAddress(): number {
    return this.conn.localIp;
  }
  get localPort(): number {
    return this.conn.localPort;
  }
  get remoteAddress(): number {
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

  /** Listens on `port` (0: a free one) of `ip` (0: any of ours); throws if it's taken. */
  constructor(port = 0, ip = 0, backlog = 4) {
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
  from: number;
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

  send(ip: number, port: number, data: Uint8Array | string): Promise<void> {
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
