"""A small TCP (RFC 9293) for the rack's devices' own addresses: what
their consoles' Telnet runs on, as a real router's does.

It only listens (passive opens), and keeps what a console needs: data in
order (what comes out of order is dropped and the peer told, by an ACK,
what's missing), retransmission from the first byte not acknowledged
(go-back-N) with a timeout that doubles, the peer's window and MSS, and
both sides' FINs. A connection gives its listener a reader and a writer
shaped as asyncio's streams (read, write, drain, close, is_closing,
get_extra_info("peername")), which is what ios.Console.serve takes.

Time is the stack's clock, and retransmissions are made by tick(), which
the device's owner calls now and then. Nothing from the network is
trusted: segments are checked (length, checksum) before anything's read,
and connections, what's queued to send and what waits to be read are
bounded.
"""

import asyncio
import random
import struct

from nat64 import checksum, pseudo4

TCP = 6
FIN, SYN, RST, PSH, ACK = 0x01, 0x02, 0x04, 0x08, 0x10
# Ours, and what's assumed of a peer that doesn't say (RFC 9293).
MSS = 1460
MSS_DEFAULT = 536
# What's taken before the console reads it (our window), and what may
# wait to be sent: drain() waits above DRAIN, and past SEND_MAX the
# connection is given up (the peer isn't reading).
WINDOW = 16384
DRAIN = 32768
SEND_MAX = 1 << 20
RTO_FIRST = 1.0
RTO_MAX = 30.0
RETRIES = 8
TIME_WAIT = 30.0
CONNECTIONS_MAX = 32

SEQ = 1 << 32


def before(a: int, b: int) -> bool:
    """Whether sequence number `a` comes before `b`."""
    return 0 < (b - a) % SEQ < SEQ // 2


class Reader:
    def __init__(self, conn):
        self.conn = conn
        self.buf = bytearray()
        self.eof = False
        self.waiter = None

    def feed(self, data: bytes) -> None:
        self.buf += data
        self.wake()

    def feed_eof(self) -> None:
        self.eof = True
        self.wake()

    def wake(self) -> None:
        if self.waiter is not None and not self.waiter.done():
            self.waiter.set_result(None)

    async def read(self, n: int = -1) -> bytes:
        while not self.buf and not self.eof:
            self.waiter = asyncio.get_running_loop().create_future()
            await self.waiter
        if n < 0:
            n = len(self.buf)
        data = bytes(self.buf[:n])
        del self.buf[:n]
        self.conn.read_some()
        return data


class Writer:
    def __init__(self, conn):
        self.conn = conn
        self.waiter = None

    def write(self, data: bytes) -> None:
        self.conn.write(data)

    def wake(self) -> None:
        if self.waiter is not None and not self.waiter.done():
            self.waiter.set_result(None)

    async def drain(self) -> None:
        c = self.conn
        while len(c.sendq) > DRAIN and c.state != "closed":
            self.waiter = asyncio.get_running_loop().create_future()
            await self.waiter
        if c.state == "closed" and c.aborted:
            raise ConnectionResetError

    def close(self) -> None:
        self.conn.close()

    def is_closing(self) -> bool:
        return self.conn.closing

    def get_extra_info(self, name, default=None):
        if name == "peername":
            return self.conn.peername
        if name == "sockname":
            return self.conn.sockname
        return default


class Conn:
    def __init__(self, stack, local: bytes, lport: int, remote: bytes, rport: int, irs: int, mss: int):
        self.stack = stack
        self.local, self.lport, self.remote, self.rport = local, lport, remote, rport
        self.peername = (".".join(map(str, remote)), rport)
        self.sockname = (".".join(map(str, local)), lport)
        self.state = "syn-received"
        self.iss = stack.random.getrandbits(32)
        self.snd_una = self.iss
        self.snd_nxt = (self.iss + 1) % SEQ  # the SYN
        self.snd_wnd = 0
        self.rcv_nxt = (irs + 1) % SEQ
        self.mss = mss
        # What's been written from snd_una (sent or not), and whether a FIN
        # follows it (and has gone).
        self.sendq = bytearray()
        self.fin_queued = False
        self.fin_sent = False
        self.rto = RTO_FIRST
        self.deadline = None
        self.retries = 0
        self.closing = False
        self.aborted = False
        self.reader = Reader(self)
        self.writer = Writer(self)
        self.window_was = WINDOW

    @property
    def key(self):
        return self.local, self.lport, self.remote, self.rport

    def window(self) -> int:
        return max(0, WINDOW - len(self.reader.buf))

    def segment(self, flags: int, seq: int, data: bytes = b"") -> None:
        opts = struct.pack("!BBH", 2, 4, MSS) if flags & SYN else b""
        off = (20 + len(opts)) // 4
        h = struct.pack(
            "!HHIIBBHHH", self.lport, self.rport, seq, self.rcv_nxt if flags & ACK else 0,
            off << 4, flags, min(0xFFFF, self.window()), 0, 0,
        ) + opts
        seg = bytearray(h + data)
        seg[16:18] = struct.pack("!H", checksum(seg, pseudo4(self.local, self.remote, TCP, len(seg))))
        self.window_was = self.window()
        self.stack.output(self.local, self.remote, bytes(seg))

    def arm(self) -> None:
        if self.deadline is None:
            self.deadline = self.stack.clock() + self.rto

    # ---- sending

    def write(self, data: bytes) -> None:
        if self.closing or self.state == "closed":
            return
        if len(self.sendq) + len(data) > SEND_MAX:
            self.abort()
            return
        self.sendq += data
        self.push()

    def push(self) -> None:
        if self.state not in ("established", "close-wait", "fin-wait-1", "last-ack", "closing"):
            return
        sent = (self.snd_nxt - self.snd_una) % SEQ
        if self.fin_sent:
            return
        # A closed window is probed a byte at a time (the timer resends it).
        wnd = self.snd_wnd if self.snd_wnd or sent else 1
        while sent < len(self.sendq) and sent < wnd:
            n = min(self.mss, len(self.sendq) - sent, wnd - sent)
            self.segment(ACK | PSH, self.snd_nxt, bytes(self.sendq[sent : sent + n]))
            self.snd_nxt = (self.snd_nxt + n) % SEQ
            sent += n
            self.arm()
        if sent == len(self.sendq) and self.fin_queued and not self.fin_sent:
            self.segment(FIN | ACK, self.snd_nxt)
            self.snd_nxt = (self.snd_nxt + 1) % SEQ
            self.fin_sent = True
            self.arm()

    def close(self) -> None:
        if self.closing or self.state == "closed":
            return
        self.closing = True
        self.fin_queued = True
        if self.state in ("syn-received", "established"):
            self.state = "fin-wait-1"
        elif self.state == "close-wait":
            self.state = "last-ack"
        self.push()

    def abort(self) -> None:
        """Gives the connection up, telling the peer (RST)."""
        if self.state != "closed":
            self.segment(RST | ACK, self.snd_nxt)
        self.aborted = True
        self.gone()

    def gone(self) -> None:
        self.state = "closed"
        self.closing = True
        self.deadline = None
        self.reader.feed_eof()
        self.writer.wake()
        self.stack.conns.pop(self.key, None)

    def read_some(self) -> None:
        """The console read: if our window had closed down, it's told it's open."""
        if self.state in ("established", "fin-wait-1", "fin-wait-2") and self.window_was < self.mss <= self.window():
            self.segment(ACK, self.snd_nxt)

    # ---- receiving

    def input(self, seq: int, ack: int, flags: int, wnd: int, data: bytes) -> None:
        if flags & RST:
            if self.state != "closed" and (seq - self.rcv_nxt) % SEQ < max(1, self.window()):
                self.aborted = True
                self.gone()
            return
        if flags & SYN:
            if self.state == "syn-received" and seq == (self.rcv_nxt - 1) % SEQ:
                self.segment(SYN | ACK, self.iss)  # it didn't hear ours
            else:
                self.segment(ACK, self.snd_nxt)
            return
        if not flags & ACK:
            return
        if self.state == "syn-received":
            if ack != (self.iss + 1) % SEQ:
                self.segment(RST, ack)
                return
            self.snd_una = ack
            self.snd_wnd = wnd
            self.state = "established"
            self.deadline, self.retries, self.rto = None, 0, RTO_FIRST
            self.stack.accepted(self)
        self.acked(ack, wnd)
        if self.state == "closed":
            return
        # Data and FIN, in order only.
        if seq != self.rcv_nxt:
            if data or flags & FIN:
                self.segment(ACK, self.snd_nxt)
            return
        took = 0
        if data and self.state in ("established", "fin-wait-1", "fin-wait-2"):
            took = min(len(data), self.window())
            if took:
                self.reader.feed(data[:took])
                self.rcv_nxt = (self.rcv_nxt + took) % SEQ
        fin = flags & FIN and took == len(data)
        if fin:
            self.rcv_nxt = (self.rcv_nxt + 1) % SEQ
            self.reader.feed_eof()
            if self.state == "established":
                self.state = "close-wait"
            elif self.state == "fin-wait-1":
                self.state = "closing"
            elif self.state == "fin-wait-2":
                self.time_wait()
        if data or fin:
            self.segment(ACK, self.snd_nxt)

    def acked(self, ack: int, wnd: int) -> None:
        if before(self.snd_una, ack) and not before(self.snd_nxt, ack):
            n = (ack - self.snd_una) % SEQ
            fin_acked = self.fin_sent and ack == self.snd_nxt
            del self.sendq[: min(n, len(self.sendq))]
            self.snd_una = ack
            self.retries, self.rto = 0, RTO_FIRST
            self.deadline = None
            if self.snd_una != self.snd_nxt:
                self.arm()
            if len(self.sendq) <= DRAIN:
                self.writer.wake()
            if fin_acked:
                if self.state == "fin-wait-1":
                    self.state = "fin-wait-2"
                elif self.state == "closing":
                    self.time_wait()
                elif self.state == "last-ack":
                    self.gone()
                    return
        if not before(ack, self.snd_una):
            self.snd_wnd = wnd
        self.push()

    def time_wait(self) -> None:
        self.state = "time-wait"
        self.deadline = self.stack.clock() + TIME_WAIT

    # ---- the timer

    def tick(self, now: float) -> None:
        if self.deadline is None or now < self.deadline:
            return
        self.deadline = None
        if self.state == "time-wait":
            self.gone()
            return
        self.retries += 1
        if self.retries > RETRIES:
            self.abort()
            return
        self.rto = min(RTO_MAX, self.rto * 2)
        if self.state == "syn-received":
            self.segment(SYN | ACK, self.iss)
            self.arm()
            return
        # Everything not acknowledged is sent again.
        self.snd_nxt = self.snd_una
        self.fin_sent = False
        self.push()


class Stack:
    """A device's TCP: `output(src, dst, segment)` sends a segment from one
    of its addresses; `listeners` are {port: coroutine function(reader,
    writer)}, started for each connection made to that port."""

    def __init__(self, output, clock, listeners):
        self.output = output
        self.clock = clock
        self.listeners = listeners
        self.conns = {}
        self.random = random.SystemRandom()
        self.tasks = set()

    def input(self, src: bytes, dst: bytes, seg: bytes) -> None:
        """A segment for one of the device's own addresses."""
        if len(seg) < 20 or checksum(seg, pseudo4(src, dst, TCP, len(seg))):
            return
        sport, dport, seq, ack, off, flags, wnd = struct.unpack("!HHIIBBH", seg[:16])
        off = (off >> 4) * 4
        if off < 20 or off > len(seg):
            return
        data = seg[off:]
        c = self.conns.get((dst, dport, src, sport))
        if c is not None:
            c.input(seq, ack, flags, wnd, data)
            return
        if flags & RST:
            return
        if flags & ACK:
            self.reset(src, dst, sport, dport, ack, 0, RST)
            return
        if not flags & SYN:
            return
        if dport not in self.listeners or len(self.conns) >= CONNECTIONS_MAX:
            self.reset(src, dst, sport, dport, 0, (seq + 1 + len(data)) % SEQ, RST | ACK)
            return
        c = Conn(self, dst, dport, src, sport, seq, self.mss_of(seg[20:off]))
        c.snd_wnd = wnd
        self.conns[c.key] = c
        c.segment(SYN | ACK, c.iss)
        c.arm()

    @staticmethod
    def mss_of(opts: bytes) -> int:
        i = 0
        while i < len(opts):
            kind = opts[i]
            if kind == 0:
                break
            if kind == 1:
                i += 1
                continue
            if i + 1 >= len(opts) or opts[i + 1] < 2:
                break
            if kind == 2 and opts[i + 1] == 4 and i + 4 <= len(opts):
                return max(64, min(MSS, struct.unpack("!H", opts[i + 2 : i + 4])[0]))
            i += opts[i + 1]
        return MSS_DEFAULT

    def reset(self, src, dst, sport, dport, seq, ack, flags) -> None:
        h = bytearray(struct.pack("!HHIIBBHHH", dport, sport, seq, ack, 5 << 4, flags, 0, 0, 0))
        h[16:18] = struct.pack("!H", checksum(h, pseudo4(dst, src, TCP, len(h))))
        self.output(dst, src, bytes(h))

    def accepted(self, c: Conn) -> None:
        fn = self.listeners.get(c.lport)
        if fn is None:
            c.abort()
            return
        t = asyncio.ensure_future(self.run(fn, c))
        self.tasks.add(t)
        t.add_done_callback(self.tasks.discard)

    async def run(self, fn, c: Conn) -> None:
        try:
            await fn(c.reader, c.writer)
        finally:
            c.close()

    def tick(self, now: float) -> None:
        for c in list(self.conns.values()):
            c.tick(now)

    def clear(self) -> None:
        """Every connection gone at once, as when the device loses power:
        the peers hear nothing."""
        for c in list(self.conns.values()):
            c.aborted = True
            c.gone()
