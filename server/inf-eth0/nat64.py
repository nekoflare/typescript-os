"""NAT64 for inf-eth0's callers, who have IPv4 alone.

Each caller's address is an IPv6 address too: the configured /96 with it
in its last 32 bits (RFC 6052), so 10.64.0.5 is PREFIX::a40:5. What comes
to that address from the IPv6 Internet (routed to the tun device
inf-eth0-64) is translated to IPv4 (RFC 7915) and given to the caller, if
its account lets anything in: its destination is the caller, and its
source an address of 100.64.0.0/10 that stands for the IPv6 host while
they talk. Each caller has its own table of those, bounded, and forgotten
when they've been quiet a while. What the caller sends to such an address
is translated back and goes out of the tun.

TCP, UDP and ICMP are translated: echo, and the errors, with the packet
they're about translated too. IPv6's extension headers and fragments, IP
options and IPv4's fragments aren't: they're dropped. Mail isn't either
way (TCP port 25). TCP's MSS is clamped to what fits IPv6 at 1500 bytes,
and what's sent too big for that with DF is answered as a router would.
Callers can't reach IPv6 hosts that haven't called them first: they have
no name for them.

Nothing from either side is trusted: lengths are checked before anything
is read, and what's kept is bounded.
"""

import collections
import ipaddress
import struct
import time

POOL = ipaddress.ip_network("100.64.0.0/10")
POOL_FIRST = int(POOL.network_address) + 1
POOL_HOSTS = POOL.num_addresses - 2
# IPv6 hosts a caller can be talking to at once, and how long one that's
# quiet is remembered (s; RFC 6146's TCP established timeout).
MAPPINGS_MAX = 1024
IDLE = 7440
# The IPv6 side's MTU, and so the TCP MSS that fits it.
MTU6 = 1500
MSS = MTU6 - 40 - 20
SMTP = 25
# How much of the packet an error is about it carries.
ERROR_INNER = 512

TCP, UDP, ICMP, ICMP6 = 6, 17, 1, 58


def ones(b, s: int = 0) -> int:
    """The ones' complement sum of `b` (RFC 1071), folded to 16 bits."""
    if len(b) % 2:
        b = bytes(b) + b"\0"
    s += sum(struct.unpack("!%dH" % (len(b) // 2), b))
    while s >> 16:
        s = (s & 0xFFFF) + (s >> 16)
    return s


def checksum(b, s: int = 0) -> int:
    return ~ones(b, s) & 0xFFFF


def pseudo4(src: bytes, dst: bytes, proto: int, n: int) -> int:
    return ones(src + dst + struct.pack("!BBH", 0, proto, n))


def pseudo6(src: bytes, dst: bytes, proto: int, n: int) -> int:
    return ones(src + dst + struct.pack("!I3xB", n, proto))


def header4(src: bytes, dst: bytes, proto: int, ttl: int, tos: int, n: int) -> bytes:
    """An IPv4 header without options, DF set, for `n` bytes of payload."""
    h = struct.pack("!BBHHHBBH4s4s", 0x45, tos, 20 + n, 0, 0x4000, ttl, proto, 0, src, dst)
    return h[:10] + struct.pack("!H", checksum(h)) + h[12:]


def header6(src: bytes, dst: bytes, proto: int, hop: int, tc: int, n: int) -> bytes:
    return struct.pack("!IHBB16s16s", 0x60000000 | tc << 20, n, proto, hop, src, dst)


def clamp_mss(seg: bytearray) -> None:
    """Lowers a SYN's MSS option to MSS (the checksum is made after)."""
    end = min(len(seg), (seg[12] >> 4) * 4)
    i = 20
    while i < end:
        kind = seg[i]
        if kind == 0:
            return
        if kind == 1:
            i += 1
            continue
        if i + 1 >= end or seg[i + 1] < 2:
            return
        n = seg[i + 1]
        if kind == 2 and n == 4 and i + 4 <= end:
            if struct.unpack("!H", seg[i + 2 : i + 4])[0] > MSS:
                seg[i + 2 : i + 4] = struct.pack("!H", MSS)
            return
        i += n


def transport(proto: int, body: bytes, was: int, sum_pseudo: int):
    """`body` (TCP or UDP), whose checksum was over pseudo-header sum
    `was`, with it made again over `sum_pseudo`; None if it's malformed,
    its checksum's wrong, or it's mail."""
    if proto == TCP:
        if len(body) < 20 or (body[12] >> 4) < 5 or checksum(body, was):
            return None
        seg = bytearray(body)
        ports = struct.unpack("!HH", seg[0:4])
        if SMTP in ports:
            return None
        if seg[13] & 0x02:
            clamp_mss(seg)
        seg[16:18] = b"\0\0"
        seg[16:18] = struct.pack("!H", checksum(seg, sum_pseudo))
        return bytes(seg)
    if proto == UDP:
        # IPv4's UDP may have none (0).
        if len(body) < 8 or (body[6:8] != b"\0\0" and checksum(body, was)):
            return None
        seg = bytearray(body)
        seg[6:8] = b"\0\0"
        seg[6:8] = struct.pack("!H", checksum(seg, sum_pseudo) or 0xFFFF)
        return bytes(seg)
    return None


class Mappings:
    """A caller's IPv6 hosts and the 100.64.0.0/10 addresses that stand for them."""

    def __init__(self):
        # address6: [address4, last used]
        self.by6 = collections.OrderedDict()
        self.by4 = {}
        self.next = 0

    def v4_of(self, a6: bytes, now: float) -> bytes:
        e = self.by6.get(a6)
        if e is not None:
            e[1] = now
            self.by6.move_to_end(a6)
            return e[0]
        if len(self.by6) >= MAPPINGS_MAX:
            old, (old4, _) = self.by6.popitem(last=False)
            del self.by4[old4]
        while True:
            a4 = struct.pack("!I", POOL_FIRST + self.next)
            self.next = (self.next + 1) % POOL_HOSTS
            if a4 not in self.by4:
                break
        self.by6[a6] = [a4, now]
        self.by4[a4] = a6
        return a4

    def v6_of(self, a4: bytes, now: float):
        a6 = self.by4.get(a4)
        if a6 is not None:
            e = self.by6[a6]
            e[1] = now
            self.by6.move_to_end(a6)
        return a6

    def expire(self, now: float) -> None:
        while self.by6:
            a6, (a4, last) = next(iter(self.by6.items()))
            if now - last < IDLE:
                return
            del self.by6[a6]
            del self.by4[a4]


class Nat64:
    """The translator: `server` has the callers (by_ip), what an account
    allows (inbound6), the tun, and `gateway` for errors of its own."""

    def __init__(self, server, gateway: bytes):
        self.server = server
        self.gateway = gateway
        # The /96's first 12 bytes; None: there's no IPv6.
        self.prefix = None
        self.stats = dict.fromkeys(
            ("in", "out", "refused", "unmapped", "dropped", "too_big"), 0
        )

    def address6(self, ip4: bytes) -> bytes:
        return self.prefix + ip4

    @staticmethod
    def table(c) -> Mappings:
        t = getattr(c, "nat64", None)
        if t is None:
            t = c.nat64 = Mappings()
        return t

    def expire(self) -> None:
        now = time.monotonic()
        for c in self.server.callers():
            t = getattr(c, "nat64", None)
            if t is not None:
                t.expire(now)

    # ---- IPv6 -> IPv4: what comes to a caller

    def from_net(self, p: bytes) -> None:
        """A packet the tun gave, for one of the callers' addresses."""
        st = self.stats
        if self.prefix is None or len(p) < 40 or p[0] >> 4 != 6:
            st["dropped"] += 1
            return
        n = struct.unpack("!H", p[4:6])[0]
        if len(p) < 40 + n:
            st["dropped"] += 1
            return
        dst = p[24:40]
        c = self.server.by_ip.get(dst[12:]) if dst[:12] == self.prefix else None
        if c is None or not self.server.inbound6(c.user):
            st["refused"] += 1
            return
        now = time.monotonic()
        t = self.table(c)
        out = self.to4(p[: 40 + n], lambda a6: t.v4_of(a6, now), c.ip.packed, now, t)
        if out is None:
            st["dropped"] += 1
            return
        st["in"] += 1
        self.server.to_caller(c, out)

    def to4(self, p: bytes, map_src, dst4: bytes, now: float, t: Mappings):
        """The IPv4 packet for IPv6 packet `p`, its source mapped by
        `map_src` and to `dst4`; None if it isn't translated."""
        tc = (struct.unpack("!I", p[0:4])[0] >> 20) & 0xFF
        proto, hop, src = p[6], p[7], p[8:24]
        body = p[40:]
        if hop < 1:
            return None
        src4 = map_src(src)
        if proto == UDP and body[6:8] == b"\0\0":
            return None  # IPv6's UDP always has one.
        if proto in (TCP, UDP):
            seg = transport(
                proto, body, pseudo6(src, p[24:40], proto, len(body)), pseudo4(src4, dst4, proto, len(body))
            )
            if seg is None:
                return None
            return header4(src4, dst4, proto, hop, tc, len(seg)) + seg
        if proto == ICMP6:
            if len(body) < 8 or checksum(body, pseudo6(src, p[24:40], ICMP6, len(body))):
                return None
            msg = self.icmp6_to_4(body, dst4, t, now)
            if msg is None:
                return None
            return header4(src4, dst4, ICMP, hop, tc, len(msg)) + msg
        return None

    def icmp6_to_4(self, body: bytes, dst4: bytes, t: Mappings, now: float):
        kind, code = body[0], body[1]
        if kind in (128, 129):
            msg = bytearray(bytes([8 if kind == 128 else 0, 0, 0, 0]) + body[4:])
        else:
            if kind == 1:
                m = {0: 1, 1: 10, 2: 1, 3: 1, 4: 3}.get(code)
                if m is None:
                    return None
                kind4, code4, rest = 3, m, b"\0\0\0\0"
            elif kind == 2:
                mtu = struct.unpack("!I", body[4:8])[0]
                kind4, code4 = 3, 4
                rest = struct.pack("!HH", 0, max(68, min(0xFFFF, mtu - 20)))
            elif kind == 3:
                kind4, code4, rest = 11, code, b"\0\0\0\0"
            elif kind == 4 and code == 1:
                kind4, code4, rest = 3, 2, b"\0\0\0\0"
            else:
                return None
            # What it's about is what the caller sent: from it, to a host it
            # has a mapping of.
            inner = body[8:]
            if len(inner) < 40 or inner[0] >> 4 != 6 or inner[8:20] != self.prefix:
                return None
            if inner[20:24] != dst4:
                return None
            e = t.by6.get(inner[24:40])
            if e is None:
                return None
            n = struct.unpack("!H", inner[4:6])[0]
            tc = (struct.unpack("!I", inner[0:4])[0] >> 20) & 0xFF
            head = header4(dst4, e[0], inner[6] if inner[6] != ICMP6 else ICMP, inner[7], tc, n)
            msg = bytearray(bytes([kind4, code4, 0, 0]) + rest + head + inner[40 : 40 + ERROR_INNER])
        msg[2:4] = b"\0\0"
        msg[2:4] = struct.pack("!H", checksum(msg))
        return bytes(msg)

    # ---- IPv4 -> IPv6: what a caller sends to a host of the pool

    def from_caller(self, c, p: bytes) -> None:
        """IPv4 packet `p` (its source checked as `c`'s) to an address of POOL."""
        st = self.stats
        if self.prefix is None:
            st["dropped"] += 1
            return
        ihl = (p[0] & 0x0F) * 4
        total = struct.unpack("!H", p[2:4])[0]
        if p[0] >> 4 != 4 or ihl < 20 or total < ihl or len(p) < total or checksum(p[:ihl]):
            st["dropped"] += 1
            return
        p = p[:total]
        frag = struct.unpack("!H", p[6:8])[0]
        if frag & 0x3FFF:
            st["dropped"] += 1
            return
        now = time.monotonic()
        t = self.table(c)
        dst6 = t.v6_of(p[16:20], now)
        if dst6 is None:
            st["unmapped"] += 1
            return
        if 40 + total - ihl > MTU6:
            st["too_big"] += 1
            if frag & 0x4000:
                self.server.to_caller(c, self.frag_needed(p, ihl))
            return
        out = self.to6(p, ihl, self.address6(p[12:16]), dst6, t)
        if out is None:
            st["dropped"] += 1
            return
        st["out"] += 1
        self.server.to_tun(out)

    def to6(self, p: bytes, ihl: int, src6: bytes, dst6: bytes, t: Mappings):
        tos, ttl, proto = p[1], p[8], p[9]
        body = p[ihl:]
        if ttl <= 1:
            return None
        if proto in (TCP, UDP):
            seg = transport(
                proto, body, pseudo4(p[12:16], p[16:20], proto, len(body)), pseudo6(src6, dst6, proto, len(body))
            )
            if seg is None:
                return None
            return header6(src6, dst6, proto, ttl - 1, tos, len(seg)) + seg
        if proto == ICMP:
            if len(body) < 8 or checksum(body):
                return None
            msg = self.icmp4_to_6(body, p[12:16], t)
            if msg is None:
                return None
            msg[2:4] = struct.pack("!H", checksum(msg, pseudo6(src6, dst6, ICMP6, len(msg))))
            return header6(src6, dst6, ICMP6, ttl - 1, tos, len(msg)) + bytes(msg)
        return None

    def icmp4_to_6(self, body: bytes, caller4: bytes, t: Mappings):
        kind, code = body[0], body[1]
        if kind in (8, 0):
            return bytearray(bytes([128 if kind == 8 else 129, 0, 0, 0]) + body[4:])
        if kind == 3:
            if code in (0, 1, 5, 6, 7, 8, 11, 12):
                kind6, code6, rest = 1, 0, b"\0\0\0\0"
            elif code == 2:
                kind6, code6, rest = 4, 1, struct.pack("!I", 6)
            elif code == 3:
                kind6, code6, rest = 1, 4, b"\0\0\0\0"
            elif code == 4:
                mtu = struct.unpack("!H", body[6:8])[0]
                kind6, code6, rest = 2, 0, struct.pack("!I", max(1280, min(MTU6, mtu + 20)))
            elif code in (9, 10, 13, 15):
                kind6, code6, rest = 1, 1, b"\0\0\0\0"
            else:
                return None
        elif kind == 11:
            kind6, code6, rest = 3, code, b"\0\0\0\0"
        else:
            return None
        # What it's about is what came to the caller: from a host it has a
        # mapping of, to it.
        inner = body[8:]
        if len(inner) < 20 or inner[0] >> 4 != 4 or inner[16:20] != caller4:
            return None
        ihl = (inner[0] & 0x0F) * 4
        a6 = t.by4.get(inner[12:16])
        if a6 is None or ihl < 20 or len(inner) < ihl:
            return None
        n = max(0, struct.unpack("!H", inner[2:4])[0] - ihl)
        proto = inner[9] if inner[9] != ICMP else ICMP6
        head = header6(a6, self.address6(caller4), proto, inner[8], inner[1], n)
        room = 1280 - 40 - 8 - 40
        return bytearray(bytes([kind6, code6, 0, 0]) + rest + head + inner[ihl : ihl + room])

    def frag_needed(self, p: bytes, ihl: int) -> bytes:
        """The gateway's ICMP "fragmentation needed" for `p`, too big for IPv6."""
        msg = bytearray(struct.pack("!BBHHH", 3, 4, 0, 0, MTU6 - 20) + p[: ihl + 8])
        msg[2:4] = struct.pack("!H", checksum(msg))
        return header4(self.gateway, p[12:16], ICMP, 64, 0, len(msg)) + bytes(msg)
