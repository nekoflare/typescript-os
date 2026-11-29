// TCP (RFC 9293), the protocol: connections, their state machines, sequence
// numbers, windows and retransmission. It sits on the stack (stack.ts) as
// IP protocol 6 and knows nothing of applications: they use sockets
// (socket.ts), which drive a TcpConnection through connect, write, take,
// close and abort, and are told what happens through its `wake`.
//
// What it does:
// - Active opens (connect): SYN with our MSS, SYN-ACK, ACK.
// - Passive opens (listen): a SYN to a port somebody listens on gets a
//   SYN-ACK, and its connection goes to the listener once that is
//   acknowledged. One that has its backlog waiting already answers no
//   SYNs. A segment for no connection and no listener gets a RST.
// - Sending: what's written is buffered and sent in MSS-sized segments as
//   the peer's window and the congestion window (slow start, congestion
//   avoidance, Reno's halving: RFC 5681) let it; the earliest unacknowledged
//   segment is retransmitted when the retransmission timer (RFC 6298:
//   smoothed RTT, Karn's rule, backing off) runs out or on 3 duplicate
//   ACKs. A zero window is probed a byte at a time.
// - Receiving: in-order data goes to the connection's receive buffer (its
//   free space is the window we advertise; reading it opens the window
//   again), out-of-order segments wait for the gap to fill; every segment
//   that carries data or a FIN is acknowledged at once.
// - Closing: FIN both ways in either order, TIME-WAIT for 2 MSL (30 s
//   here), RST in and out. ICMP unreachables end a connection that is
//   still opening.
import { timeNow } from "jsos:intrinsics";
import { sleep } from "../hw/wait";
import { formatIp } from "./addr";
import {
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
  tcp,
} from "./packets";
import { NetError, ipProtocol, ipSend, route } from "./stack";
import type { Iface, IpHeader } from "./stack";

export type TcpState = "SYN-SENT" | "SYN-RECEIVED" | "ESTABLISHED" | "FIN-WAIT-1" | "FIN-WAIT-2" | "CLOSE-WAIT" | "CLOSING" | "LAST-ACK" | "TIME-WAIT" | "CLOSED";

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

/** Sequence-number arithmetic, modulo 2^32: a - b as a signed distance. */
const sub = (a: number, b: number) => (a - b) | 0;
const add = (a: number, n: number) => (a + n) >>> 0;
const lt = (a: number, b: number) => sub(a, b) < 0;
const le = (a: number, b: number) => sub(a, b) <= 0;

export type TcpStats = { active: number; segsIn: number; segsOut: number; retransmits: number; resetsIn: number; resetsOut: number; badChecksum: number };
export const tcpStats: TcpStats = { active: 0, segsIn: 0, segsOut: 0, retransmits: 0, resetsIn: 0, resetsOut: 0, badChecksum: 0 };

/** Bytes in order, appended at the end and dropped from the front, without copying until they're read. */
class ByteQueue {
  private chunks: Uint8Array[] = [];
  length = 0;
  push(b: Uint8Array): void {
    if (b.length === 0) return;
    this.chunks.push(b);
    this.length += b.length;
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
    this.length -= n;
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
    // One whole chunk needs no copy.
    if (this.chunks[0].length === n) {
      this.length -= n;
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
  readonly localIp: number;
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

  /** Called when something changes for the socket: connected, data, space to write, EOF, closed. */
  wake: () => void = () => {};

  constructor(
    readonly iface: Iface,
    readonly remoteIp: number,
    readonly remotePort: number,
    localPort: number,
  ) {
    this.localIp = iface.ip;
    this.localPort = localPort;
    this.iss = crypto.getRandomValues(new Uint32Array(1))[0];
    this.sndUna = this.iss;
    this.sndNxt = this.iss;
  }

  toString(): string {
    return `${formatIp(this.localIp)}:${this.localPort} -> ${formatIp(this.remoteIp)}:${this.remotePort}`;
  }

  // ---------------------------------------------------------------- what sockets call

  /** Bytes written and not yet acknowledged. */
  get unacked(): number {
    return this.tx.length;
  }

  /** How much more write() takes before the buffer is full. */
  get sendSpace(): number {
    return Math.max(0, SND_BUFFER - this.tx.length);
  }

  /** Bytes received and not yet taken. */
  get readable(): number {
    return this.rx.length;
  }

  /** Whether data can still be written (not closed, not ended). */
  get writable(): boolean {
    return !this.finQueued && (this.state === "ESTABLISHED" || this.state === "CLOSE-WAIT");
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
    if (b.length && this.state !== "CLOSED" && this.state !== "SYN-SENT" && wnd - this.advertised >= Math.min(RCV_BUFFER / 2, this.mss)) this.send(TCP_ACK, this.sndNxt);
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
    return Math.max(0, RCV_BUFFER - this.rx.length);
  }

  /** Sends a segment from us; ACK carries rcvNxt and every segment our window. */
  private send(flags: number, seq: number, data: Uint8Array = new Uint8Array(0), mssOption = false): void {
    const options = mssOption ? new Uint8Array([TCPOPT_MSS, 4, (this.ourMss() >> 8) & 255, this.ourMss() & 255]) : new Uint8Array(0);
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
    const c = pseudoChecksum(this.localIp, this.remoteIp, IP_TCP, segment);
    segment[16] = c >> 8;
    segment[17] = c & 255;
    tcpStats.segsOut++;
    ipSend(this.remoteIp, IP_TCP, segment, { iface: this.iface, src: this.localIp }).catch((e: unknown) => {
      // No ARP reply for the next hop: a connection still opening gives up; one open retransmits.
      if (this.opening) this.destroy(e instanceof NetError ? e : new NetError(String(e)));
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
    return this.iface.nic.mtu - 40;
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
    listener.opening++;
    this.state = "SYN-RECEIVED";
    this.rcvNxt = add(seg.seq, 1);
    this.mss = Math.min(seg.mss ?? DEFAULT_MSS, this.ourMss());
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
    while (offset < this.tx.length && offset < limit) {
      const n = Math.min(this.mss, this.tx.length - offset, limit - offset);
      // Sender SWS avoidance: no small segment while others are in flight, unless it's the end of what was written.
      if (n < this.mss && offset + n < this.tx.length && offset > 0) break;
      const last = offset + n === this.tx.length;
      this.send(TCP_ACK | (last ? TCP_PSH : 0), this.sndNxt, this.tx.peek(offset, n));
      if (this.timing === null) this.timing = { seq: this.sndNxt, at: timeNow() };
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
    if (this.state === "SYN-SENT") return this.send(TCP_SYN, this.iss, undefined, true);
    if (this.state === "SYN-RECEIVED") return this.send(TCP_SYN | TCP_ACK, this.iss, undefined, true);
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
    if (n > 0) this.send(TCP_ACK | TCP_PSH | (withFin ? TCP_FIN : 0), this.sndUna, this.tx.peek(0, n));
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
    if (this.state === "TIME-WAIT" || this.state === "FIN-WAIT-2") return this.destroy(null);
    this.retries++;
    if (this.retries > (this.opening ? SYN_RETRIES : DATA_RETRIES)) return this.destroy(new NetError("Connection timed out"));
    // RFC 5681: a timeout starts over from one segment.
    if (!this.opening) {
      this.ssthresh = Math.max(Math.floor(sub(this.sndNxt, this.sndUna) / 2), 2 * this.mss);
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
    this.rto = Math.min(RTO_MAX, Math.max(RTO_MIN, this.srtt + Math.max(10, 4 * this.rttvar)));
  }

  /** The smoothed round trip time (ms), for status lines. */
  get rtt(): number {
    return this.srtt;
  }

  // ---------------------------------------------------------------- receiving

  input(seg: Segment): void {
    if (this.state === "SYN-SENT") return this.synSent(seg);
    const { flags } = seg;
    const segLen = seg.data.length + (flags & TCP_SYN ? 1 : 0) + (flags & TCP_FIN ? 1 : 0);

    // Is it in the window? (RFC 9293 3.10.7.4's four cases.)
    const wnd = this.window();
    const end = add(seg.seq, Math.max(0, segLen - 1));
    const inWindow = (s: number) => le(this.rcvNxt, s) && lt(s, add(this.rcvNxt, wnd));
    const acceptable = segLen === 0 ? (wnd === 0 ? seg.seq === this.rcvNxt : inWindow(seg.seq)) : wnd > 0 && (inWindow(seg.seq) || inWindow(end));
    if (!acceptable) {
      // Our SYN-ACK was lost and the peer's SYN came again, or it's an old segment.
      if (this.state === "SYN-RECEIVED" && flags & TCP_SYN && add(seg.seq, 1) === this.rcvNxt) this.send(TCP_SYN | TCP_ACK, this.iss, undefined, true);
      else if (!(flags & TCP_RST)) this.send(TCP_ACK, this.sndNxt);
      return;
    }
    if (flags & TCP_RST) {
      tcpStats.resetsIn++;
      return this.destroy(this.state === "TIME-WAIT" ? null : new NetError("Connection reset by peer"));
    }
    if (flags & TCP_SYN) {
      // A SYN in the window: the peer restarted (RFC 5961 says challenge it; this just resets).
      tcpStats.resetsOut++;
      this.send(TCP_RST, this.sndNxt);
      return this.destroy(new NetError("Connection reset by peer"));
    }
    if (!(flags & TCP_ACK)) return;
    if (this.state === "SYN-RECEIVED") {
      if (seg.ack !== this.sndNxt) {
        tcpStats.resetsOut++;
        reset(this.iface, this.remoteIp, this.remotePort, this.localPort, seg.ack, 0, false);
        return;
      }
      const l = this.listener!;
      this.established(seg);
      this.listener = null;
      l.opening--;
      l.waiting++;
      l.accept(this);
      if (this.ended) return;
    }
    if (!this.ack(seg)) return;

    // Data and FIN, while the peer may still send them.
    if (this.state === "ESTABLISHED" || this.state === "FIN-WAIT-1" || this.state === "FIN-WAIT-2") {
      if (seg.data.length > 0 || flags & TCP_FIN) this.receive(seg.seq, seg.data, (flags & TCP_FIN) !== 0);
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
      if (!(flags & TCP_RST)) {
        tcpStats.resetsOut++;
        reset(this.iface, this.remoteIp, this.remotePort, this.localPort, seg.ack, 0, false);
      }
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
    this.mss = Math.min(seg.mss ?? DEFAULT_MSS, this.ourMss());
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
    if (this.timing !== null && this.retries === 0) this.sampleRtt(timeNow() - this.timing.at);
    this.timing = null;
    this.retries = 0;
    this.deadline = 0;
    this.state = "ESTABLISHED";
  }

  /** The ACK field: what it acknowledges, the window it gives. False: the segment goes no further. */
  private ack(seg: Segment): boolean {
    const a = seg.ack;
    if (lt(this.sndNxt, a)) {
      // Acknowledges what we never sent.
      this.send(TCP_ACK, this.sndNxt);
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
      else if (this.cwnd < this.ssthresh) this.cwnd += Math.min(acked, this.mss);
      else this.cwnd += Math.max(1, Math.floor((this.mss * this.mss) / this.cwnd));
      this.dupAcks = 0;
      this.retries = 0;
      // The timer restarts for what's still in flight (output() starts it for a zero window's probe).
      if (sub(this.sndNxt, this.sndUna) > 0) this.rearm();
      else this.deadline = 0;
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
    } else if (a === this.sndUna && seg.data.length === 0 && !(seg.flags & TCP_FIN) && seg.window === this.sndWnd && inFlight > 0) {
      // A duplicate ACK: three say a segment was lost (fast retransmit, RFC 5681).
      if (++this.dupAcks === 3) {
        this.ssthresh = Math.max(Math.floor(inFlight / 2), 2 * this.mss);
        this.cwnd = this.ssthresh + 3 * this.mss;
        this.retransmit();
      } else if (this.dupAcks > 3) this.cwnd += this.mss;
    }
    // The window, from the newest segment.
    if (lt(this.sndWl1, seg.seq) || (this.sndWl1 === seg.seq && le(this.sndWl2, a))) {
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
      if (data.length || fin) this.ooo.set(seq, { data: data.slice(), fin });
      this.send(TCP_ACK, this.sndNxt);
      return;
    }
    this.deliver(data, fin);
    // The gap may be filled now.
    for (let more = true; more && !this.eof; ) {
      more = false;
      for (const [s, piece] of this.ooo) {
        if (lt(this.rcvNxt, s)) continue;
        this.ooo.delete(s);
        const skip = sub(this.rcvNxt, s);
        if (skip > piece.data.length || (skip === piece.data.length && !piece.fin)) continue;
        this.deliver(piece.data.subarray(skip), piece.fin);
        more = true;
        break;
      }
    }
    this.send(TCP_ACK, this.sndNxt);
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

  /** An ICMP error about a segment we sent: fatal while opening (RFC 1122 4.2.3.9 calls it soft once open). */
  icmpError(message: string, from: number): void {
    if (this.opening) this.destroy(new NetError(message, from));
  }

  /** Gone: out of the table, the socket told why (null: a clean end). */
  private destroy(error: NetError | null): void {
    if (this.state === "CLOSED") return;
    this.state = "CLOSED";
    this.error = error;
    this.deadline = 0;
    this.ooo.clear();
    if (this.listener !== null) this.listener.opening--;
    this.listener = null;
    connections.delete(key(this.remoteIp, this.remotePort, this.localPort));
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
type Segment = { srcPort: number; dstPort: number; seq: number; ack: number; flags: number; window: number; mss: number | null; data: Uint8Array };

const connections = new Map<string, TcpConnection>();
const listeners = new Map<number, TcpListener>();
const key = (remoteIp: number, remotePort: number, localPort: number) => `${remoteIp}:${remotePort}:${localPort}`;

export function allConnections(): TcpConnection[] {
  return [...connections.values()];
}

export function allListeners(): TcpListener[] {
  return [...listeners.values()];
}

function portInUse(port: number): boolean {
  if (listeners.has(port)) return true;
  for (const c of connections.values()) if (c.localPort === port) return true;
  return false;
}

function ephemeralPort(): number {
  for (;;) {
    const p = EPHEMERAL_FIRST + Math.floor(Math.random() * (65536 - EPHEMERAL_FIRST));
    if (!portInUse(p)) return p;
  }
}

/**
 * Opens a connection to `ip`:`port` (its SYN goes now), from `localPort` or a
 * free one; the socket waits on its state. Throws if there's no route, or the
 * local port already has a connection there.
 */
export function tcpConnect(ip: number, port: number, localPort = ephemeralPort()): TcpConnection {
  const i = route(ip);
  if (i === null) throw new NetError("Network is unreachable");
  const k = key(ip, port, localPort);
  if (connections.has(k)) throw new NetError("Cannot assign requested address");
  const c = new TcpConnection(i, ip, port, localPort);
  connections.set(k, c);
  c.start();
  return c;
}

/** A port that takes connections. */
export class TcpListener {
  /** Connections not open yet, and those that are and nobody took (accepted() says it was). */
  opening = 0;
  waiting = 0;
  constructor(
    readonly port: number,
    /** The address it's for (0: any of ours). */
    readonly ip: number,
    /** How many connections may wait. */
    public backlog: number,
    /** A connection has opened. */
    readonly accept: (c: TcpConnection) => void,
  ) {}
  /** Whether a SYN gets no answer. (Those that got one may wait all the same.) */
  get full(): boolean {
    return this.waiting > this.backlog || this.opening >= MAX_OPENING;
  }
  accepted(): void {
    this.waiting--;
  }
  /** Takes no more. (The connections that wait are whoever's they were given to.) */
  close(): void {
    listeners.delete(this.port);
  }
}

/** Takes connections to `port`. Throws if it's taken. */
export function tcpListen(port: number, ip: number, backlog: number, accept: (c: TcpConnection) => void): TcpListener {
  if (listeners.has(port)) throw new NetError("Address already in use");
  const l = new TcpListener(port, ip, backlog, accept);
  listeners.set(port, l);
  return l;
}

/** A RST for a segment that has no connection (RFC 9293 3.10.7.1). */
function reset(i: Iface, dst: number, dstPort: number, srcPort: number, seq: number, ack: number, withAck: boolean): void {
  const header = { srcPort, dstPort, seq, ack, offsetFlags: (5 << 12) | TCP_RST | (withAck ? TCP_ACK : 0), window: 0, checksum: 0, urgent: 0 };
  const segment = tcp.toBuffer(header);
  const c = pseudoChecksum(i.ip, dst, IP_TCP, segment);
  segment[16] = c >> 8;
  segment[17] = c & 255;
  tcpStats.segsOut++;
  ipSend(dst, IP_TCP, segment, { iface: i }).catch(() => {});
}

function parseMss(options: Uint8Array): number | null {
  for (let k = 0; k < options.length; ) {
    const kind = options[k];
    if (kind === TCPOPT_END) break;
    if (kind === TCPOPT_NOP) {
      k++;
      continue;
    }
    const len = options[k + 1];
    if (len === undefined || len < 2 || k + len > options.length) break;
    if (kind === TCPOPT_MSS && len === 4) return (options[k + 2] << 8) | options[k + 3];
    k += len;
  }
  return null;
}

function tcpInput(i: Iface, h: IpHeader, payload: Uint8Array): void {
  if (payload.length < TCP_HEADER || i.ip === 0 || h.dst !== i.ip) return;
  if (pseudoChecksum(h.src, h.dst, IP_TCP, payload) !== 0) return void tcpStats.badChecksum++;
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
  const c = connections.get(key(h.src, seg.srcPort, seg.dstPort));
  const l = (seg.flags & (TCP_SYN | TCP_ACK | TCP_RST)) === TCP_SYN ? listeners.get(seg.dstPort) : undefined;
  if (c !== undefined) {
    // (A new connection may take the place of one in TIME-WAIT: RFC 1122 4.2.2.13.)
    if (l === undefined || !c.giveWay(seg)) return c.input(seg);
  }
  if (l !== undefined && (l.ip === 0 || l.ip === h.dst)) {
    // (No room: the peer tries again.)
    if (l.full) return;
    const n = new TcpConnection(i, h.src, seg.srcPort, seg.dstPort);
    connections.set(key(h.src, seg.srcPort, seg.dstPort), n);
    return n.answer(seg, l);
  }
  // Nobody's: a RST, unless it is one.
  if (seg.flags & TCP_RST) return;
  tcpStats.resetsOut++;
  if (seg.flags & TCP_ACK) reset(i, h.src, seg.srcPort, seg.dstPort, seg.ack, 0, false);
  else reset(i, h.src, seg.srcPort, seg.dstPort, 0, add(seg.seq, seg.data.length + (seg.flags & TCP_SYN ? 1 : 0) + (seg.flags & TCP_FIN ? 1 : 0)), true);
}

function tcpError(orig: IpHeader, head: Uint8Array, message: string, from: number): void {
  if (head.length < 4) return;
  const srcPort = (head[0] << 8) | head[1];
  const dstPort = (head[2] << 8) | head[3];
  connections.get(key(orig.dst, dstPort, srcPort))?.icmpError(message, from);
}

/** TCP joins the stack (main.ts, after startNet). */
export function startTcp(): void {
  ipProtocol(IP_TCP, { input: tcpInput, error: tcpError });
}
