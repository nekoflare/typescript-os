// TCP (RFC 9293), the protocol: connections, their state machines, sequence
// numbers, windows and retransmission. It sits on the stack (stack.ts) as
// IP protocol 6, IPv4's and IPv6's alike, and knows nothing of applications: they use sockets
// (socket.ts), which drive a TcpConnection through connect, write, take,
// close and abort, and are told what happens through its `wake`.
//
// What it does:
// - Active opens (connect): SYN with our MSS, SYN-ACK, ACK.
// - Passive opens (listen): a SYN to a port somebody listens on gets a
//   SYN-ACK, and its connection goes to the listener once that is
//   acknowledged. One that has its backlog waiting already answers no
//   SYNs; where too many are opening, the oldest of them goes. A segment
//   for no connection and no listener gets a RST.
// - Sending: what's written is buffered and sent in MSS-sized segments as
//   the peer's window and the congestion window (slow start, congestion
//   avoidance, Reno's halving: RFC 5681) let it; the earliest unacknowledged
//   segment is retransmitted when the retransmission timer (RFC 6298:
//   smoothed RTT, Karn's rule, backing off) runs out or on 3 duplicate
//   ACKs. A zero window is probed a byte at a time. Where IPv6's way there
//   takes less than the MSS, segments get smaller and go again.
// - Receiving: in-order data goes to the connection's receive buffer (its
//   free space is the window we advertise; reading it opens the window
//   again), out-of-order segments wait for the gap to fill; every segment
//   that carries data or a FIN is acknowledged at once.
// - Closing: FIN both ways in either order, TIME-WAIT for 2 MSL (30 s
//   here), RST in and out. ICMP unreachables end a connection that is
//   still opening.
// - Minding what others make up (RFC 5961): only a RST with exactly the next
//   sequence number ends a connection; that and a SYN anywhere else in the
//   window, or an ACK for what's long past, get an ACK that says where the
//   connection really is, a few per second.
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import {
  BROADCAST,
  covers,
  formatEndpoint,
  isAny,
  isIp6,
  isMulticast,
} from "./addr";
import type { IpAddress } from "./addr";
import { pathMtu } from "./ip6";
import {
  IP6_HEADER,
  IP_HEADER,
  IP_TCP,
  TCP_ACK,
  TCP_FIN,
  TCP_HEADER,
  TCP_PSH,
  TCP_RST,
  TCP_SYN,
  TCPOPT_END,
  TCPOPT_MSS,
  TCPOPT_NOP,
  concat,
  pseudoChecksum,
  pseudoSum,
  tcp,
} from "./packets";
import { NetError, Rate, ipProtocol, ipSend, wayTo } from "./stack";
import type { Iface, IpHeader } from "./stack";

export type TcpState =
  | "SYN-SENT"
  | "SYN-RECEIVED"
  | "ESTABLISHED"
  | "FIN-WAIT-1"
  | "FIN-WAIT-2"
  | "CLOSE-WAIT"
  | "CLOSING"
  | "LAST-ACK"
  | "TIME-WAIT"
  | "CLOSED";

/** Our receive buffer, and so the largest window we advertise (no window scaling). */
const RCV_BUFFER = 65535;
/** How much a writer may have buffered before write() waits. */
const SND_BUFFER = 64 * 1024;
const RTO_INITIAL = 1000;
const RTO_MIN = 200;
const RTO_MAX = 60_000;
/** Retransmissions before giving up: a SYN's (1+2+4+8+16 s), and data's. */
const SYN_RETRIES = 5;
const DATA_RETRIES = 10;
/** 2 MSL. */
const TIME_WAIT = 30_000;
/** How long a connection nobody reads any more waits for the peer to close its side. */
const FIN_WAIT_2 = 60_000;
/** A listener's connections that may be opening at once. */
const MAX_OPENING = 128;
const EPHEMERAL_FIRST = 49152;
const DEFAULT_MSS = 536;
/** The most data a segment the card cuts up may carry: an IP packet's 64 KiB less IP's and TCP's headers, and room for options. */
const TSO_DATA = 65535 - IP6_HEADER - 60;
/** The smallest segments a peer gets us to send, whatever it asks for. */
const MIN_MSS = 88;
/** Segments past a gap that are kept: how many of them, and how many bytes. */
const OOO_SEGMENTS = 256;
const OOO_BYTES = RCV_BUFFER;
/** What a connection answers segments that aren't in its window or otherwise odd with, per second. */
const CHALLENGES = 10;
/** RSTs per second for segments of no connection. */
const RESETS = 200;
/** The largest window a peer can have had. */
const MAX_WINDOW = 65535;
/** Connections there can be, and bytes they hold in all before each gets only a little more room. */
const CONNECTIONS = 8192;
const HELD = 64 << 20;
const LITTLE = 4096;
/** Bytes from a chunk this small are put together with others. */
const SMALL = 512;
const GATHERED = 4096;

/** Sequence-number arithmetic, modulo 2^32: a - b as a signed distance. */
const sub = (a: number, b: number) => (a - b) | 0;
const add = (a: number, n: number) => (a + n) >>> 0;
const lt = (a: number, b: number) => sub(a, b) < 0;
const le = (a: number, b: number) => sub(a, b) <= 0;

export type TcpStats = {
  active: number;
  segsIn: number;
  segsOut: number;
  retransmits: number;
  resetsIn: number;
  resetsOut: number;
  badChecksum: number;
};
export const tcpStats: TcpStats = {
  active: 0,
  segsIn: 0,
  segsOut: 0,
  retransmits: 0,
  resetsIn: 0,
  resetsOut: 0,
  badChecksum: 0,
};

/** Bytes in all connections' buffers. */
let held = 0;

/** Bytes in order, appended at the end and dropped from the front, without copying until they're read. */
class ByteQueue {
  private chunks: Uint8Array[] = [];
  /** Where small pieces are gathered: the last chunk is in it, and goes on up to its end. */
  private gather: Uint8Array | null = null;
  /** Whether it counts among what's held: its connection hasn't ended. */
  private counted = true;
  length = 0;
  private grow(n: number): void {
    this.length += n;
    if (this.counted) held += n;
  }
  /** Its connection has ended: what's in it is whoever's still reads it. */
  ended(): void {
    if (this.counted) held -= this.length;
    this.counted = false;
  }
  /** (The bytes are the queue's from then on.) */
  push(b: Uint8Array): void {
    if (b.length === 0) return;
    this.grow(b.length);
    const last = this.chunks.length - 1;
    const c = last >= 0 ? this.chunks[last] : null;
    const g = this.gather;
    if (
      c !== null &&
      g !== null &&
      c.buffer === g.buffer &&
      b.length <= g.length - (c.byteOffset + c.length)
    ) {
      const at = c.byteOffset + c.length;
      g.set(b, at);
      this.chunks[last] = g.subarray(c.byteOffset, at + b.length);
    } else if (b.length < SMALL) {
      const n = new Uint8Array(GATHERED);
      n.set(b);
      this.gather = n;
      this.chunks.push(n.subarray(0, b.length));
    } else this.chunks.push(b);
  }
  /** A copy of `n` bytes from `offset`. */
  peek(offset: number, n: number): Uint8Array {
    const out = new Uint8Array(n);
    let at = 0;
    for (const c of this.chunks) {
      if (at >= n) break;
      if (offset >= c.length) {
        offset -= c.length;
        continue;
      }
      const piece = c.subarray(offset, Math.min(c.length, offset + n - at));
      out.set(piece, at);
      at += piece.length;
      offset = 0;
    }
    return out;
  }
  drop(n: number): void {
    this.grow(-n);
    while (n > 0) {
      const c = this.chunks[0];
      if (c.length <= n) {
        n -= c.length;
        this.chunks.shift();
      } else {
        this.chunks[0] = c.subarray(n);
        n = 0;
      }
    }
  }
  /** Up to `max` bytes off the front. */
  take(max: number): Uint8Array {
    const n = Math.min(max, this.length);
    if (n === 0) return new Uint8Array(0);
    // One whole chunk with bytes of its own needs no copy.
    if (this.chunks[0].length === n && this.chunks[0].buffer.byteLength === n) {
      this.grow(-n);
      return this.chunks.shift()!;
    }
    const out = this.peek(0, n);
    this.drop(n);
    return out;
  }
}

/** One connection: (local address, local port, remote address, remote port). */
export class TcpConnection {
  state: TcpState = "SYN-SENT";
  readonly localPort: number;
  /** Why it ended, if it ended badly (reset, refused, timed out, unreachable). */
  error: NetError | null = null;

  // Sending (RFC 9293's SND.*): the first unacknowledged sequence number,
  // the next to send, the peer's window and the segment that last updated
  // it, the peer's MSS.
  private readonly iss: number;
  private sndUna: number;
  private sndNxt: number;
  private sndWnd = 0;
  private sndWl1 = 0;
  private sndWl2 = 0;
  mss = DEFAULT_MSS;
  /** Written, not yet acknowledged: byte k has sequence number sndUna + k (once the SYN is acknowledged). */
  private readonly tx = new ByteQueue();
  /** close() was called: a FIN goes after the data; and whether it has gone. */
  private finQueued = false;
  private finSent = false;
  /** release() was called: nobody reads it. */
  private released = false;
  /** Who it's for once it's open, if it was opened by the peer. */
  private listener: TcpListener | null = null;
  private cwnd = 0;
  private ssthresh = 65535;
  private dupAcks = 0;

  // Receiving: the next sequence number expected, segments past a gap, what's not yet read.
  private rcvNxt = 0;
  private readonly ooo = new Map<number, { data: Uint8Array; fin: boolean }>();
  private oooBytes = 0;
  private readonly challenges = new Rate(CHALLENGES);
  private readonly rx = new ByteQueue();
  private advertised = RCV_BUFFER;
  /** The peer's FIN has come (in order): no more data. */
  eof = false;

  // The retransmission timer (RFC 6298): its deadline (0: off), the RTO, the RTT estimate, the segment being timed.
  private deadline = 0;
  private timerArmed = false;
  private rto = RTO_INITIAL;
  private srtt = 0;
  private rttvar = 0;
  private timing: { seq: number; at: number } | null = null;
  private retries = 0;
  /** Up to here, what was sent before the way there turned out to take less is sent again. */
  private resendTo: number | null = null;

  /** Called when something changes for the socket: connected, data, space to write, EOF, closed. */
  wake: () => void = () => {};

  constructor(
    readonly iface: Iface,
    readonly localIp: IpAddress,
    readonly remoteIp: IpAddress,
    readonly remotePort: number,
    localPort: number,
  ) {
    this.localPort = localPort;
    this.iss = crypto.getRandomValues(new Uint32Array(1))[0];
    this.sndUna = this.iss;
    this.sndNxt = this.iss;
  }

  toString(): string {
    return `${formatEndpoint(this.localIp, this.localPort)} -> ${formatEndpoint(this.remoteIp, this.remotePort)}`;
  }

  // ---------------------------------------------------------------- what sockets call

  /** Bytes written and not yet acknowledged. */
  get unacked(): number {
    return this.tx.length;
  }

  /** How much more write() takes before the buffer is full. */
  get sendSpace(): number {
    return Math.max(0, (held < HELD ? SND_BUFFER : LITTLE) - this.tx.length);
  }

  /** Bytes received and not yet taken. */
  get readable(): number {
    return this.rx.length;
  }

  /** Whether data can still be written (not closed, not ended). */
  get writable(): boolean {
    return (
      !this.finQueued &&
      (this.state === "ESTABLISHED" || this.state === "CLOSE-WAIT")
    );
  }

  /** Queues `data` and sends what the windows allow. The caller keeps to sendSpace. */
  write(data: Uint8Array): void {
    if (!this.writable) throw this.error ?? new NetError("Broken pipe");
    this.tx.push(data.slice());
    this.output();
  }

  /** Up to `max` received bytes; reading opens the window again. */
  take(max = Infinity): Uint8Array {
    const b = this.rx.take(max);
    // Tell the peer once the window has opened by a segment or half the buffer (RFC 9293's receiver SWS avoidance).
    const wnd = this.window();
    if (
      b.length &&
      this.state !== "CLOSED" &&
      this.state !== "SYN-SENT" &&
      wnd - this.advertised >= Math.min(RCV_BUFFER / 2, this.mss)
    )
      this.send(TCP_ACK, this.sndNxt);
    return b;
  }

  /** No more data from us: a FIN goes once everything written has. */
  close(): void {
    if (this.finQueued || this.state === "CLOSED") return;
    if (this.state === "SYN-SENT") return this.destroy(null);
    this.finQueued = true;
    this.output();
  }

  /**
   * close(), and nobody reads any more: what was received and isn't read, or
   * comes yet, ends it with a RST (the peer is to know it got lost), and the
   * peer has a minute to close its side.
   */
  release(): void {
    if (this.state === "CLOSED" || this.released) return;
    this.released = true;
    if (this.rx.length > 0) return this.abort();
    this.close();
    if (this.state === "FIN-WAIT-2") this.lastWait();
  }

  /** Ends it at once with a RST (Ctrl+C, a socket dropped). */
  abort(): void {
    if (this.state === "CLOSED") return;
    if (this.state !== "SYN-SENT" && this.state !== "TIME-WAIT") {
      tcpStats.resetsOut++;
      this.send(TCP_RST | TCP_ACK, this.sndNxt);
    }
    this.destroy(null);
  }

  // ---------------------------------------------------------------- sending

  private window(): number {
    return Math.max(0, (held < HELD ? RCV_BUFFER : LITTLE) - this.rx.length);
  }

  /** Sends a segment from us; ACK carries rcvNxt and every segment our window. */
  private send(
    flags: number,
    seq: number,
    data: Uint8Array = new Uint8Array(0),
    mssOption = false,
  ): void {
    const options = mssOption
      ? new Uint8Array([
          TCPOPT_MSS,
          4,
          (this.ourMss() >> 8) & 255,
          this.ourMss() & 255,
        ])
      : new Uint8Array(0);
    const wnd = this.window();
    if (flags & TCP_ACK) this.advertised = wnd;
    const header = {
      srcPort: this.localPort,
      dstPort: this.remotePort,
      seq,
      ack: flags & TCP_ACK ? this.rcvNxt : 0,
      offsetFlags: (((TCP_HEADER + options.length) / 4) << 12) | flags,
      window: Math.min(0xffff, wnd),
      checksum: 0,
      urgent: 0,
    };
    const segment = concat(tcp.toBuffer(header), options, data);
    // The checksum is the card's (or nic.ts's) to finish.
    const c = pseudoSum(this.localIp, this.remoteIp, IP_TCP, segment.length);
    segment[16] = c >> 8;
    segment[17] = c & 255;
    tcpStats.segsOut++;
    const headerLength = TCP_HEADER + options.length;
    ipSend(this.remoteIp, IP_TCP, segment, {
      iface: this.iface,
      src: this.localIp,
      checksumAt: 16,
      // More than a segment's worth: the card's to cut up (output() asks only of one that can).
      tso: data.length > this.mss ? { mss: this.mss, headerLength } : undefined,
    }).catch((e: unknown) => {
      // No ARP reply for the next hop: a connection still opening gives up; one open retransmits.
      if (this.opening)
        this.destroy(e instanceof NetError ? e : new NetError(String(e)));
    });
  }

  /** Gone from the table: nothing comes any more. */
  get ended(): boolean {
    return this.state === "CLOSED";
  }

  /** Not open yet. */
  private get opening(): boolean {
    return this.state === "SYN-SENT" || this.state === "SYN-RECEIVED";
  }

  private ourMss(): number {
    const mtu = isIp6(this.remoteIp)
      ? this.iface.link6.mtu - IP6_HEADER
      : this.iface.nic.mtu - IP_HEADER;
    return mtu - TCP_HEADER;
  }

  /** The segments we send: as large as the peer takes, and we can. */
  private agreeMss(seg: Segment): void {
    this.mss = Math.max(
      MIN_MSS,
      Math.min(seg.mss ?? DEFAULT_MSS, this.ourMss()),
    );
    if (isIp6(this.remoteIp)) this.shrink(pathMtu(this.iface, this.remoteIp));
  }
  /** Segments go in packets of no more than `mtu`: whether they get smaller. */
  private shrink(mtu: number): boolean {
    const mss = mtu - IP6_HEADER - TCP_HEADER;
    if (mss >= this.mss) return false;
    this.mss = mss;
    return true;
  }

  /** ICMPv6 says a packet with what we sent at `seq` was too big for the way there. False: we didn't send that. */
  tooBig(seq: number, mtu: number): boolean {
    if (this.ended || lt(seq, this.sndUna) || !lt(seq, this.sndNxt))
      return false;
    // (What's in flight went in segments of that size: all of it is lost.)
    if (this.shrink(mtu) && !this.opening) {
      this.resendTo = this.sndNxt;
      this.retransmit();
      this.rearm();
    }
    return true;
  }

  /** An ACK to something that isn't right: who's really there answers it. */
  private challenge(): void {
    if (this.challenges.allow()) this.send(TCP_ACK, this.sndNxt);
  }

  /** The SYN, at connect. */
  start(): void {
    tcpStats.active++;
    this.send(TCP_SYN, this.iss, undefined, true);
    this.sndNxt = add(this.iss, 1);
    this.timing = { seq: this.iss, at: timeNow() };
    this.arm();
  }

  /** The SYN-ACK to the peer's SYN. */
  answer(seg: Segment, listener: TcpListener): void {
    tcpStats.active++;
    this.listener = listener;
    listener.opening.add(this);
    this.state = "SYN-RECEIVED";
    this.rcvNxt = add(seg.seq, 1);
    this.agreeMss(seg);
    this.send(TCP_SYN | TCP_ACK, this.iss, undefined, true);
    this.sndNxt = add(this.iss, 1);
    this.timing = { seq: this.iss, at: timeNow() };
    this.arm();
  }

  /** Sends what's written as far as the peer's window and the congestion window go, then the FIN if it's due. */
  private output(): void {
    if (this.state !== "ESTABLISHED" && this.state !== "CLOSE-WAIT") return;
    let offset = sub(this.sndNxt, this.sndUna);
    const limit = Math.min(this.sndWnd, this.cwnd);
    // A card that does TSO takes up to 64 KiB at once, whole segments but at the end of what's written.
    const { offloads } = this.iface.nic;
    const burst = (isIp6(this.remoteIp) ? offloads.tso6 : offloads.tso)
      ? this.mss * Math.max(1, Math.floor(TSO_DATA / this.mss))
      : this.mss;
    while (offset < this.tx.length && offset < limit) {
      let n = Math.min(burst, this.tx.length - offset, limit - offset);
      if (n > this.mss && offset + n < this.tx.length) n -= n % this.mss;
      // Sender SWS avoidance: no small segment while others are in flight, unless it's the end of what was written.
      if (n < this.mss && offset + n < this.tx.length && offset > 0) break;
      const last = offset + n === this.tx.length;
      this.send(
        TCP_ACK | (last ? TCP_PSH : 0),
        this.sndNxt,
        this.tx.peek(offset, n),
      );
      if (this.timing === null)
        this.timing = { seq: this.sndNxt, at: timeNow() };
      this.sndNxt = add(this.sndNxt, n);
      offset += n;
    }
    if (this.finQueued && !this.finSent && offset === this.tx.length) {
      this.send(TCP_FIN | TCP_ACK, this.sndNxt);
      this.sndNxt = add(this.sndNxt, 1);
      this.finSent = true;
      this.state = this.state === "ESTABLISHED" ? "FIN-WAIT-1" : "LAST-ACK";
    }
    // Something in flight, or data waiting on a zero window (the probe): the timer runs.
    if (sub(this.sndNxt, this.sndUna) > 0 || this.tx.length > 0) this.arm();
  }

  /** The earliest unacknowledged segment again: on a timeout, or 3 duplicate ACKs. */
  private retransmit(): void {
    tcpStats.retransmits++;
    // Karn: a retransmitted segment's ACK times nothing.
    this.timing = null;
    if (this.state === "SYN-SENT")
      return this.send(TCP_SYN, this.iss, undefined, true);
    if (this.state === "SYN-RECEIVED")
      return this.send(TCP_SYN | TCP_ACK, this.iss, undefined, true);
    const inFlight = sub(this.sndNxt, this.sndUna);
    if (inFlight === 0) {
      // Nothing in flight but data waiting: the window is zero, probe it with a byte past it.
      if (this.tx.length === 0) return;
      this.send(TCP_ACK, this.sndUna, this.tx.peek(0, 1));
      this.sndNxt = add(this.sndUna, 1);
      return;
    }
    const n = Math.min(this.mss, this.tx.length, inFlight);
    const withFin = this.finSent && n === this.tx.length;
    if (n > 0)
      this.send(
        TCP_ACK | TCP_PSH | (withFin ? TCP_FIN : 0),
        this.sndUna,
        this.tx.peek(0, n),
      );
    else if (this.finSent) this.send(TCP_FIN | TCP_ACK, this.sndUna);
  }

  // ---------------------------------------------------------------- the timer

  /** Starts the retransmission timer if it isn't running. */
  private arm(): void {
    if (this.deadline === 0) this.deadline = timeNow() + this.rto;
    this.schedule();
  }

  /** Restarts it (new data acknowledged). */
  private rearm(): void {
    this.deadline = timeNow() + this.rto;
    this.schedule();
  }

  /** One sleep at a time per connection: when it ends early (the deadline moved), it sleeps again. */
  private schedule(): void {
    if (this.timerArmed || this.deadline === 0) return;
    this.timerArmed = true;
    void sleep(Math.max(0, this.deadline - timeNow())).then(() => {
      this.timerArmed = false;
      if (this.deadline === 0 || this.state === "CLOSED") return;
      if (timeNow() < this.deadline) return this.schedule();
      this.deadline = 0;
      this.expired();
    });
  }

  private expired(): void {
    if (this.state === "TIME-WAIT" || this.state === "FIN-WAIT-2")
      return this.destroy(null);
    this.retries++;
    if (this.retries > (this.opening ? SYN_RETRIES : DATA_RETRIES))
      return this.destroy(new NetError("Connection timed out"));
    // RFC 5681: a timeout starts over from one segment.
    if (!this.opening) {
      this.ssthresh = Math.max(
        Math.floor(sub(this.sndNxt, this.sndUna) / 2),
        2 * this.mss,
      );
      this.cwnd = this.mss;
    }
    this.rto = Math.min(RTO_MAX, this.rto * 2);
    this.retransmit();
    this.arm();
  }

  private sampleRtt(ms: number): void {
    if (this.srtt === 0) {
      this.srtt = ms;
      this.rttvar = ms / 2;
    } else {
      this.rttvar = 0.75 * this.rttvar + 0.25 * Math.abs(this.srtt - ms);
      this.srtt = 0.875 * this.srtt + 0.125 * ms;
    }
    this.rto = Math.min(
      RTO_MAX,
      Math.max(RTO_MIN, this.srtt + Math.max(10, 4 * this.rttvar)),
    );
  }

  /** The smoothed round trip time (ms), for status lines. */
  get rtt(): number {
    return this.srtt;
  }

  // ---------------------------------------------------------------- receiving

  input(seg: Segment): void {
    if (this.state === "SYN-SENT") return this.synSent(seg);
    const { flags } = seg;
    const segLen =
      seg.data.length + (flags & TCP_SYN ? 1 : 0) + (flags & TCP_FIN ? 1 : 0);

    // Is it in the window? (RFC 9293 3.10.7.4's four cases.)
    const wnd = this.window();
    const end = add(seg.seq, Math.max(0, segLen - 1));
    const inWindow = (s: number) =>
      le(this.rcvNxt, s) && lt(s, add(this.rcvNxt, wnd));
    const acceptable =
      segLen === 0
        ? wnd === 0
          ? seg.seq === this.rcvNxt
          : inWindow(seg.seq)
        : wnd > 0 && (inWindow(seg.seq) || inWindow(end));
    if (!acceptable) {
      // Our SYN-ACK was lost and the peer's SYN came again, or it's an old segment.
      if (
        this.state === "SYN-RECEIVED" &&
        flags & TCP_SYN &&
        add(seg.seq, 1) === this.rcvNxt
      )
        this.send(TCP_SYN | TCP_ACK, this.iss, undefined, true);
      else if (!(flags & TCP_RST)) this.challenge();
      return;
    }
    if (flags & TCP_RST) {
      if (seg.seq !== this.rcvNxt) return this.challenge();
      tcpStats.resetsIn++;
      return this.destroy(
        this.state === "TIME-WAIT"
          ? null
          : new NetError("Connection reset by peer"),
      );
    }
    // A SYN in the window: if the peer really restarted, it answers our ACK with a RST.
    if (flags & TCP_SYN) return this.challenge();
    if (!(flags & TCP_ACK)) return;
    if (this.state === "SYN-RECEIVED") {
      if (seg.ack !== this.sndNxt) {
        reset(
          this.iface,
          this.localIp,
          this.remoteIp,
          this.remotePort,
          this.localPort,
          seg.ack,
          0,
          false,
        );
        return;
      }
      const l = this.listener!;
      this.established(seg);
      this.listener = null;
      l.opening.delete(this);
      l.waiting++;
      l.accept(this);
      if (this.ended) return;
    }
    if (!this.ack(seg)) return;

    // Data and FIN, while the peer may still send them.
    if (
      this.state === "ESTABLISHED" ||
      this.state === "FIN-WAIT-1" ||
      this.state === "FIN-WAIT-2"
    ) {
      if (seg.data.length > 0 || flags & TCP_FIN)
        this.receive(seg.seq, seg.data, (flags & TCP_FIN) !== 0);
    } else if (this.state === "TIME-WAIT" && flags & TCP_FIN) {
      // Our ACK of their FIN was lost: again, and TIME-WAIT starts over.
      this.send(TCP_ACK, this.sndNxt);
      this.deadline = timeNow() + TIME_WAIT;
      this.schedule();
    }
    this.output();
    this.wake();
  }

  private synSent(seg: Segment): void {
    const { flags } = seg;
    if (flags & TCP_ACK && seg.ack !== add(this.iss, 1)) {
      if (!(flags & TCP_RST))
        reset(
          this.iface,
          this.localIp,
          this.remoteIp,
          this.remotePort,
          this.localPort,
          seg.ack,
          0,
          false,
        );
      return;
    }
    if (flags & TCP_RST) {
      if (flags & TCP_ACK) {
        tcpStats.resetsIn++;
        this.destroy(new NetError("Connection refused", this.remoteIp));
      }
      return;
    }
    // A SYN without our ACK (a simultaneous open) isn't handled: it waits for the SYN-ACK.
    if (!(flags & TCP_SYN) || !(flags & TCP_ACK)) return;
    this.rcvNxt = add(seg.seq, 1);
    this.agreeMss(seg);
    this.established(seg);
    this.send(TCP_ACK, this.sndNxt);
    this.output();
    this.wake();
  }

  /** Our SYN is acknowledged, by `seg`: it's open. */
  private established(seg: Segment): void {
    this.sndUna = seg.ack;
    this.sndWnd = seg.window;
    this.sndWl1 = seg.seq;
    this.sndWl2 = seg.ack;
    // RFC 5681's initial window: up to 4 segments, 4380 bytes.
    this.cwnd = Math.min(4 * this.mss, Math.max(2 * this.mss, 4380));
    if (this.timing !== null && this.retries === 0)
      this.sampleRtt(timeNow() - this.timing.at);
    this.timing = null;
    this.retries = 0;
    this.deadline = 0;
    this.state = "ESTABLISHED";
  }

  /** The ACK field: what it acknowledges, the window it gives. False: the segment goes no further. */
  private ack(seg: Segment): boolean {
    const a = seg.ack;
    // Acknowledges what we never sent, or what was acknowledged long ago.
    if (lt(this.sndNxt, a) || sub(this.sndUna, a) > MAX_WINDOW) {
      this.challenge();
      return false;
    }
    const inFlight = sub(this.sndNxt, this.sndUna);
    if (lt(this.sndUna, a)) {
      let acked = sub(a, this.sndUna);
      const finAcked = this.finSent && a === this.sndNxt;
      if (finAcked) acked--;
      this.tx.drop(Math.min(acked, this.tx.length));
      this.sndUna = a;
      if (this.timing !== null && lt(this.timing.seq, a)) {
        this.sampleRtt(timeNow() - this.timing.at);
        this.timing = null;
      }
      // Slow start, then congestion avoidance (RFC 5681); after fast recovery, the halved window.
      if (this.dupAcks >= 3) this.cwnd = this.ssthresh;
      else if (this.cwnd < this.ssthresh)
        this.cwnd += Math.min(acked, this.mss);
      else
        this.cwnd += Math.max(1, Math.floor((this.mss * this.mss) / this.cwnd));
      this.dupAcks = 0;
      this.retries = 0;
      // The timer restarts for what's still in flight (output() starts it for a zero window's probe).
      if (sub(this.sndNxt, this.sndUna) > 0) this.rearm();
      else this.deadline = 0;
      if (this.resendTo !== null) {
        if (lt(a, this.resendTo)) this.retransmit();
        else this.resendTo = null;
      }
      if (finAcked) {
        if (this.state === "FIN-WAIT-1") {
          this.state = "FIN-WAIT-2";
          if (this.released) this.lastWait();
        } else if (this.state === "CLOSING") this.timeWait();
        else if (this.state === "LAST-ACK") {
          this.destroy(null);
          return false;
        }
      }
    } else if (
      a === this.sndUna &&
      seg.data.length === 0 &&
      !(seg.flags & TCP_FIN) &&
      seg.window === this.sndWnd &&
      inFlight > 0
    ) {
      // A duplicate ACK: three say a segment was lost (fast retransmit, RFC 5681).
      if (++this.dupAcks === 3) {
        this.ssthresh = Math.max(Math.floor(inFlight / 2), 2 * this.mss);
        this.cwnd = this.ssthresh + 3 * this.mss;
        this.retransmit();
      } else if (this.dupAcks > 3) this.cwnd += this.mss;
    }
    // The window, from the newest segment.
    if (
      lt(this.sndWl1, seg.seq) ||
      (this.sndWl1 === seg.seq && le(this.sndWl2, a))
    ) {
      this.sndWnd = seg.window;
      this.sndWl1 = seg.seq;
      this.sndWl2 = a;
    }
    return true;
  }

  /** Data (and a FIN) at `seq`: in order, it goes to the buffer with whatever was waiting behind it; past a gap, it waits. */
  private receive(seq: number, data: Uint8Array, fin: boolean): void {
    if (this.released && data.length > 0) return this.abort();
    // Whatever we have already, off the front; whatever doesn't fit, off the end.
    const before = sub(this.rcvNxt, seq);
    if (before > 0) {
      data = data.subarray(Math.min(before, data.length));
      seq = this.rcvNxt;
    }
    const room = this.window() - sub(seq, this.rcvNxt);
    if (data.length > room) {
      data = data.subarray(0, Math.max(0, room));
      fin = false;
    }
    if (seq !== this.rcvNxt) {
      // Past a gap: kept, and a duplicate ACK says what's missing.
      if (data.length || fin) this.keep(seq, data, fin);
      this.send(TCP_ACK, this.sndNxt);
      return;
    }
    this.deliver(data, fin);
    // The gap may be filled now.
    for (let more = true; more && !this.eof;) {
      more = false;
      for (const [s, piece] of this.ooo) {
        if (lt(this.rcvNxt, s)) continue;
        this.ooo.delete(s);
        this.oooBytes -= piece.data.length;
        const skip = sub(this.rcvNxt, s);
        if (
          skip > piece.data.length ||
          (skip === piece.data.length && !piece.fin)
        )
          continue;
        this.deliver(piece.data.subarray(skip), piece.fin);
        more = true;
        break;
      }
    }
    this.send(TCP_ACK, this.sndNxt);
  }

  /** A segment past a gap, as far as there's room for such: the peer sends it again otherwise. */
  private keep(seq: number, data: Uint8Array, fin: boolean): void {
    const there = this.ooo.get(seq);
    if (
      there !== undefined &&
      there.data.length >= data.length &&
      (there.fin || !fin)
    )
      return;
    const more = data.length - (there?.data.length ?? 0);
    if (
      (there === undefined && this.ooo.size >= OOO_SEGMENTS) ||
      this.oooBytes + more > OOO_BYTES
    )
      return;
    this.ooo.set(seq, { data: data.slice(), fin });
    this.oooBytes += more;
  }

  private deliver(data: Uint8Array, fin: boolean): void {
    if (data.length) {
      this.rx.push(data.slice());
      this.rcvNxt = add(this.rcvNxt, data.length);
    }
    if (!fin || this.eof) return;
    this.rcvNxt = add(this.rcvNxt, 1);
    this.eof = true;
    this.ooo.clear();
    this.oooBytes = 0;
    if (this.state === "ESTABLISHED") this.state = "CLOSE-WAIT";
    else if (this.state === "FIN-WAIT-1") this.state = "CLOSING";
    else if (this.state === "FIN-WAIT-2") this.timeWait();
  }

  /** In TIME-WAIT, a SYN past everything received: it's gone, and whether it is. */
  giveWay(seg: Segment): boolean {
    if (this.state !== "TIME-WAIT" || !lt(this.rcvNxt, seg.seq)) return false;
    this.destroy(null);
    return true;
  }

  private timeWait(): void {
    this.state = "TIME-WAIT";
    this.deadline = timeNow() + TIME_WAIT;
    this.schedule();
  }

  private lastWait(): void {
    this.deadline = timeNow() + FIN_WAIT_2;
    this.schedule();
  }

  /** An ICMP error about the segment we sent at `seq`: fatal while opening (RFC 1122 4.2.3.9 calls it soft once open). */
  icmpError(seq: number, message: string, from: IpAddress): void {
    if (this.opening && seq === this.iss)
      this.destroy(new NetError(message, from));
  }

  /** Makes room for another that's opening. */
  giveUp(): void {
    this.destroy(null);
  }

  /** Gone: out of the table, the socket told why (null: a clean end). */
  private destroy(error: NetError | null): void {
    if (this.state === "CLOSED") return;
    this.state = "CLOSED";
    this.error = error;
    this.deadline = 0;
    this.ooo.clear();
    this.tx.drop(this.tx.length);
    this.rx.ended();
    this.listener?.opening.delete(this);
    this.listener = null;
    const k = key(this.remoteIp, this.remotePort, this.localPort);
    if (connections.get(k) === this) connections.delete(k);
    tcpStats.active--;
    this.wake();
  }

  /** "ESTABLISHED, 1234 bytes unread, rtt 12 ms", for netstat. */
  describe(): string {
    return `${this.state}${this.rx.length ? `, ${this.rx.length} bytes unread` : ""}${this.tx.length ? `, ${this.tx.length} unacked` : ""}${this.srtt ? `, rtt ${Math.round(this.srtt)} ms` : ""}`;
  }
}

// ---------------------------------------------------------------- demultiplexing

/** A segment, decoded. */
type Segment = {
  srcPort: number;
  dstPort: number;
  seq: number;
  ack: number;
  flags: number;
  window: number;
  mss: number | null;
  data: Uint8Array;
};

const connections = new Map<string, TcpConnection>();
/** By port: several, where they're for different addresses. */
const listeners = new Map<number, TcpListener[]>();
const key = (remoteIp: IpAddress, remotePort: number, localPort: number) =>
  `${remoteIp}:${remotePort}:${localPort}`;

/** Whether there can be one more connection: if need be, where the oldest that has had its time was. */
function room(): boolean {
  if (connections.size < CONNECTIONS) return true;
  for (const c of connections.values())
    if (c.state === "TIME-WAIT") {
      c.giveUp();
      return true;
    }
  return false;
}

export function allConnections(): TcpConnection[] {
  return [...connections.values()];
}

export function allListeners(): TcpListener[] {
  return [...listeners.values()].flat();
}

/** A port nothing uses, from a random one on. */
export function ephemeralPort(): number {
  const used = new Set(listeners.keys());
  for (const c of connections.values()) used.add(c.localPort);
  const count = 65536 - EPHEMERAL_FIRST;
  const start = crypto.getRandomValues(new Uint32Array(1))[0] % count;
  for (let n = 0; n < count; n++) {
    const p = EPHEMERAL_FIRST + ((start + n) % count);
    if (!used.has(p)) return p;
  }
  throw new NetError("Cannot assign requested address");
}

/**
 * Opens a connection to `ip`:`port` (its SYN goes now), from `localPort` or a
 * free one; the socket waits on its state. Throws if there's no route, or the
 * local port already has a connection there.
 */
export function tcpConnect(
  ip: IpAddress,
  port: number,
  localPort = ephemeralPort(),
  /** One of ours to connect from (null: whichever suits). */
  from: IpAddress | null = null,
): TcpConnection {
  const way = wayTo(ip);
  if (way === null || isAny(ip) || ip === BROADCAST || isMulticast(ip))
    throw new NetError("Network is unreachable");
  if (from !== null && (isIp6(from) !== isIp6(ip) || !way.iface.has(from)))
    throw new NetError("Cannot assign requested address");
  ip = way.dst;
  const k = key(ip, port, localPort);
  if (connections.has(k)) throw new NetError("Cannot assign requested address");
  if (!room()) throw new NetError("No buffer space available");
  const c = new TcpConnection(way.iface, from ?? way.src, ip, port, localPort);
  connections.set(k, c);
  c.start();
  return c;
}

/** A port that takes connections. */
export class TcpListener {
  /** Connections not open yet (the oldest first), and how many are that nobody took (accepted() says it was). */
  readonly opening = new Set<TcpConnection>();
  waiting = 0;
  constructor(
    readonly port: number,
    /** The address it's for (0: any IPv4 one of ours; ANY6, any IPv6 one; ANY, any). */
    readonly ip: IpAddress,
    /** How many connections may wait. */
    public backlog: number,
    /** A connection has opened. */
    readonly accept: (c: TcpConnection) => void,
  ) {}
  /** Whether a SYN gets no answer. (Those that got one may wait all the same.) */
  get full(): boolean {
    return this.waiting > this.backlog;
  }
  accepted(): void {
    this.waiting--;
  }
  /** Takes no more. (The connections that wait are whoever's they were given to.) */
  close(): void {
    const left = (listeners.get(this.port) ?? []).filter((l) => l !== this);
    if (left.length > 0) listeners.set(this.port, left);
    else listeners.delete(this.port);
  }
}

/** Takes connections to `port` of `ip` (as TcpListener has it). Throws if one that takes any of those is there. */
export function tcpListen(
  port: number,
  ip: IpAddress,
  backlog: number,
  accept: (c: TcpConnection) => void,
): TcpListener {
  const there = listeners.get(port) ?? [];
  if (there.some((l) => covers(l.ip, ip) || covers(ip, l.ip)))
    throw new NetError("Address already in use");
  const l = new TcpListener(port, ip, backlog, accept);
  listeners.set(port, [...there, l]);
  return l;
}

/** Who takes connections to there. */
const listenerFor = (ip: IpAddress, port: number): TcpListener | undefined =>
  listeners.get(port)?.find((l) => covers(l.ip, ip));

const resets = new Rate(RESETS);

/** A RST for a segment that has no connection (RFC 9293 3.10.7.1). */
function reset(
  i: Iface,
  src: IpAddress,
  dst: IpAddress,
  dstPort: number,
  srcPort: number,
  seq: number,
  ack: number,
  withAck: boolean,
): void {
  if (!resets.allow()) return;
  tcpStats.resetsOut++;
  const header = {
    srcPort,
    dstPort,
    seq,
    ack,
    offsetFlags: (5 << 12) | TCP_RST | (withAck ? TCP_ACK : 0),
    window: 0,
    checksum: 0,
    urgent: 0,
  };
  const segment = tcp.toBuffer(header);
  const c = pseudoChecksum(src, dst, IP_TCP, segment);
  segment[16] = c >> 8;
  segment[17] = c & 255;
  tcpStats.segsOut++;
  ipSend(dst, IP_TCP, segment, { iface: i, src }).catch(() => {});
}

function parseMss(options: Uint8Array): number | null {
  for (let k = 0; k < options.length;) {
    const kind = options[k];
    if (kind === TCPOPT_END) break;
    if (kind === TCPOPT_NOP) {
      k++;
      continue;
    }
    const len = options[k + 1];
    if (len === undefined || len < 2 || k + len > options.length) break;
    if (kind === TCPOPT_MSS && len === 4)
      return (options[k + 2] << 8) | options[k + 3];
    k += len;
  }
  return null;
}

function tcpInput(
  i: Iface,
  h: IpHeader,
  payload: Uint8Array,
  verified: boolean,
): void {
  if (payload.length < TCP_HEADER || !i.has(h.dst)) return;
  if (!verified && pseudoChecksum(h.src, h.dst, IP_TCP, payload) !== 0)
    return void tcpStats.badChecksum++;
  tcpStats.segsIn++;
  const t = tcp.fromBuffer(payload);
  const offset = (t.offsetFlags >>> 12) * 4;
  if (offset < TCP_HEADER || offset > payload.length) return;
  const seg: Segment = {
    srcPort: t.srcPort,
    dstPort: t.dstPort,
    seq: t.seq,
    ack: t.ack,
    flags: t.offsetFlags & 0x3f,
    window: t.window,
    mss: parseMss(payload.subarray(TCP_HEADER, offset)),
    data: payload.subarray(offset),
  };
  const found = connections.get(key(h.src, seg.srcPort, seg.dstPort));
  const c = found?.localIp === h.dst ? found : undefined;
  const l =
    (seg.flags & (TCP_SYN | TCP_ACK | TCP_RST)) === TCP_SYN
      ? listenerFor(h.dst, seg.dstPort)
      : undefined;
  if (c !== undefined) {
    // (A new connection may take the place of one in TIME-WAIT: RFC 1122 4.2.2.13.)
    if (l === undefined || !c.giveWay(seg)) return c.input(seg);
  }
  if (l !== undefined) {
    // (No room: the peer tries again.)
    if (l.full) return;
    if (l.opening.size >= MAX_OPENING)
      for (const oldest of l.opening) {
        oldest.giveUp();
        break;
      }
    if (!room()) return;
    const n = new TcpConnection(i, h.dst, h.src, seg.srcPort, seg.dstPort);
    connections.set(key(h.src, seg.srcPort, seg.dstPort), n);
    return n.answer(seg, l);
  }
  // Nobody's: a RST, unless it is one.
  if (seg.flags & TCP_RST) return;
  if (seg.flags & TCP_ACK)
    reset(i, h.dst, h.src, seg.srcPort, seg.dstPort, seg.ack, 0, false);
  else
    reset(
      i,
      h.dst,
      h.src,
      seg.srcPort,
      seg.dstPort,
      0,
      add(
        seg.seq,
        seg.data.length +
          (seg.flags & TCP_SYN ? 1 : 0) +
          (seg.flags & TCP_FIN ? 1 : 0),
      ),
      true,
    );
}

/** The connection a segment of ours was of, and its sequence number, from its first 8 bytes. */
function sent(
  orig: IpHeader,
  head: Uint8Array,
): { c: TcpConnection; seq: number } | null {
  if (head.length < 8) return null;
  const srcPort = (head[0] << 8) | head[1];
  const dstPort = (head[2] << 8) | head[3];
  const seq =
    ((head[4] << 24) | (head[5] << 16) | (head[6] << 8) | head[7]) >>> 0;
  const c = connections.get(key(orig.dst, dstPort, srcPort));
  return c === undefined || c.localIp !== orig.src ? null : { c, seq };
}

function tcpError(
  orig: IpHeader,
  head: Uint8Array,
  message: string,
  from: IpAddress,
): void {
  const s = sent(orig, head);
  s?.c.icmpError(s.seq, message, from);
}

function tcpTooBig(orig: IpHeader, head: Uint8Array, mtu: number): boolean {
  const s = sent(orig, head);
  return s !== null && s.c.tooBig(s.seq, mtu);
}

/** TCP joins the stack (main.ts, after startNet). */
export function startTcp(): void {
  ipProtocol(IP_TCP, {
    input: tcpInput,
    error: tcpError,
    tooBig: tcpTooBig,
  });
}
