"""IPv6 on the rack's routed devices (isp.py's Routed): their addresses,
neighbour discovery (RFC 4861), forwarding with static routes, ICMPv6's
echo and errors, and router advertisements (RFC 4862), by which hosts on
a /64 of theirs make addresses of their own; and what an access server
keeps of what a caller has started (Flows), which is all that's let in to
one whose account doesn't let anything in.

As IOS has it, a device with an IPv6 address answers there, and forwards
and advertises only once it's told to (`ipv6 unicast-routing`). Nothing
fragments, extension headers aren't looked into, and there are no
redirects: what would go back out of the port it came in on is dropped.

Nothing that comes from outside is trusted: lengths and checksums are
checked before anything is read, and what's kept is bounded.
"""

import collections
import ipaddress
import struct

from nat64 import ICMP6, checksum, pseudo6
from net import ETH_IP6, MTU, TCP, UDP

# Neighbours: how long one's kept, how long to wait for an answer, what
# may wait for it, and how many there may be.
ND_TIMEOUT = 4 * 3600
ND_WAIT = 2
ND_PENDING = 16
ND_MAX = 4096
# Router advertisements: how often, how long a router's believed (s; IOS's
# defaults), and how long an address made of a prefix is good and preferred.
RA_INTERVAL = 200
RA_LIFETIME = 1800
VALID, PREFERRED = 2592000, 604800
# ICMPv6 errors a device sends in a second, at most (RFC 4443, 2.4).
ERRORS_MAX = 100
# The least MTU, which an error has to fit.
MTU_MIN = 1280
# What a caller has started: how many are remembered, and for how long
# they're quiet (s).
FLOWS_MAX = 1024
FLOW_TIMEOUT = {TCP: 7440, UDP: 300, ICMP6: 60}

UNSPECIFIED = bytes(16)
ALL_NODES = ipaddress.IPv6Address("ff02::1").packed
ALL_NODES_MAC = b"\x33\x33\0\0\0\x01"
GLOBAL = ipaddress.IPv6Network("2000::/3")
ANY6 = ipaddress.IPv6Network("::/0")


def eui64(mac: bytes) -> bytes:
    """The interface identifier made of `mac` (RFC 4291, appendix A)."""
    return bytes([mac[0] ^ 2]) + mac[1:3] + b"\xff\xfe" + mac[3:6]


def mac_of_eui64(iid: bytes):
    """The MAC `iid` was made of, or None if it wasn't of one."""
    if iid[3:5] != b"\xff\xfe":
        return None
    return bytes([iid[0] ^ 2]) + iid[1:3] + iid[5:8]


def link_local(mac: bytes) -> bytes:
    return b"\xfe\x80" + bytes(6) + eui64(mac)


def is_link_local(a: bytes) -> bool:
    return a[0] == 0xFE and a[1] & 0xC0 == 0x80


def is_global(a: bytes) -> bool:
    return a[0] & 0xE0 == 0x20


def valid(p: bytes):
    """IPv6 packet `p` without what's after it, or None if it isn't one."""
    if len(p) < 40 or p[0] >> 4 != 6:
        return None
    n = struct.unpack("!H", p[4:6])[0]
    return p[: 40 + n] if len(p) >= 40 + n else None


def packet(src: bytes, dst: bytes, proto: int, hop: int, body: bytes) -> bytes:
    return struct.pack("!IHBB16s16s", 0x60000000, len(body), proto, hop, src, dst) + body


def icmp6_message(src: bytes, dst: bytes, body: bytes) -> bytes:
    """`body` with its checksum."""
    m = bytearray(body)
    m[2:4] = b"\0\0"
    m[2:4] = struct.pack("!H", checksum(m, pseudo6(src, dst, ICMP6, len(m))))
    return bytes(m)


class Flows:
    """What a caller has started: TCP's and UDP's ends, and echoes."""

    def __init__(self):
        self.until = collections.OrderedDict()  # (proto, far, its port, ours): until

    @staticmethod
    def key(p: bytes, out: bool):
        """What packet `p` belongs to, sent by the caller (`out`) or to it;
        None if it's nothing that's kept."""
        proto, body = p[6], p[40:]
        far = p[24:40] if out else p[8:24]
        if proto in (TCP, UDP) and len(body) >= 4:
            sport, dport = struct.unpack("!HH", body[:4])
            return (proto, far, dport, sport) if out else (proto, far, sport, dport)
        if proto == ICMP6 and len(body) >= 8 and body[0] == (128 if out else 129):
            return proto, far, struct.unpack("!H", body[4:6])[0], 0
        return None

    def sent(self, p: bytes, now: float) -> None:
        """The caller sent `p`: what answers it may come in."""
        k = self.key(p, True)
        if k is None:
            return
        if k not in self.until and len(self.until) >= FLOWS_MAX:
            self.until.popitem(last=False)
        self.until[k] = now + FLOW_TIMEOUT[k[0]]
        self.until.move_to_end(k)

    def answers(self, p: bytes, now: float) -> bool:
        """Whether `p`, to the caller, is of something it started: an
        answer, or an error about what it sent."""
        if p[6] == ICMP6 and len(p) >= 48 and 1 <= p[40] <= 4:
            inner = p[48:]
            if len(inner) < 40 or inner[0] >> 4 != 6 or inner[8:24] != p[24:40]:
                return False
            k = self.key(inner, True)
        else:
            k = self.key(p, False)
        return k is not None and self.until.get(k, 0) > now


class Ip6:
    """A routed device's IPv6 (over net.Router: its interfaces, `now`,
    `linked`, and `frame`, which gives a frame to an interface's link)."""

    def init_ip6(self) -> None:
        self.routing6 = False
        self.routes6 = []  # (IPv6Network, next hop's IPv6Address)
        self.nd = {}  # (interface, IPv6 address): (mac, until)
        self.nd_pending = {}  # (interface name, IPv6 address): ([packets], since)
        self.errors6 = (0.0, 0)  # since, how many

    def stop_ip6(self) -> None:
        self.nd.clear()
        self.nd_pending.clear()
        for i in self.interfaces.values():
            i.ra_prefix, i.ra_next = None, 0.0

    def iface6_up(self, i) -> bool:
        return self.up and not i.shutdown and i.ipv6 is not None and (i.port is None or self.linked(i.port))

    def own6(self, i, dst: bytes) -> bool:
        """Whether `dst` is this device's, for what came in on `i`."""
        if dst == link_local(i.mac):
            return True
        return any(o.ipv6 is not None and o.ipv6.ip.packed == dst and self.iface6_up(o) for o in self.interfaces.values())

    # ---- in

    def receive_ip6(self, i, frame) -> None:
        p = valid(frame[14:])
        if p is None:
            return
        i.counters["in_packets"] += 1
        i.counters["in_bytes"] += len(p)
        src, dst = p[8:24], p[24:40]
        if src[0] == 0xFF:
            return
        mine = self.own6(i, dst)
        if p[6] == ICMP6 and (mine or dst[0] == 0xFF):
            body = p[40:]
            if len(body) >= 8 and not checksum(body, pseudo6(src, dst, ICMP6, len(body))):
                self.icmp6(i, frame[6:12], p, body, mine)
        if not mine and dst[0] != 0xFF:
            self.input6(i, p)

    def icmp6(self, i, smac: bytes, p: bytes, body: bytes, mine: bool) -> None:
        """Neighbour discovery and echo."""
        kind, src = body[0], p[8:24]
        if kind == 128 and mine:
            own = p[24:40]
            reply = packet(own, src, ICMP6, 64, icmp6_message(own, src, b"\x81\0\0\0" + body[4:]))
            if is_link_local(src):
                self.frame(i, smac, ETH_IP6, reply)
            else:
                self.output6(reply)
            return
        # Neighbour discovery's doesn't come from beyond the link.
        if p[7] != 255:
            return
        if kind == 133:
            if self.advertised(i) is not None:
                # Who has no address yet is told as everyone is.
                self.advertise6(i, smac, src if src != UNSPECIFIED else ALL_NODES)
            return
        if kind not in (135, 136) or len(body) < 24:
            return
        target = body[8:24]
        mac = self.nd_option(body[24:], 1 if kind == 135 else 2) or smac
        if kind == 136:
            if (i, target) in self.nd or (i.name, target) in self.nd_pending:
                self.nd_learn(i, target, mac)
            return
        if target not in (i.ipv6.ip.packed, link_local(i.mac)):
            return
        if src != UNSPECIFIED:
            self.nd_learn(i, src, mac)
            to, to_mac, flags = src, mac, 0x60000000  # solicited, override
        else:
            to, to_mac, flags = ALL_NODES, ALL_NODES_MAC if i.port is not None else smac, 0x20000000
        if self.routing6:
            flags |= 0x80000000
        self.send_nd(i, to_mac, target, to, struct.pack("!BBHI", 136, 0, 0, flags) + target + bytes([2, 1]) + i.mac)

    @staticmethod
    def nd_option(opts: bytes, want: int):
        while len(opts) >= 8:
            n = opts[1] * 8
            if n == 0 or n > len(opts):
                return None
            if opts[0] == want and n >= 8:
                return opts[2:8]
            opts = opts[n:]
        return None

    def nd_learn(self, i, ip: bytes, mac: bytes) -> None:
        # (Who's on an interface without a link of its own is known.)
        if i.port is None or mac[0] & 1 or (len(self.nd) >= ND_MAX and (i, ip) not in self.nd):
            return
        self.nd[(i, ip)] = (mac, self.now + ND_TIMEOUT)
        waiting = self.nd_pending.pop((i.name, ip), None)
        if waiting:
            for q in waiting[0]:
                self.frame(i, mac, ETH_IP6, q)

    def send_nd(self, i, mac: bytes, src: bytes, dst: bytes, body: bytes) -> None:
        """A message of neighbour discovery's, to `mac`."""
        self.frame(i, mac, ETH_IP6, packet(src, dst, ICMP6, 255, icmp6_message(src, dst, body)))

    # ---- through, and out

    def input6(self, i, p: bytes) -> None:
        """Packet `p`, that came in on `i` and isn't for this device."""
        if self.routing6:
            self.forward6(i, p)

    def forward6(self, i, p: bytes) -> None:
        src, dst = p[8:24], p[24:40]
        if is_link_local(src) or is_link_local(dst) or src == UNSPECIFIED or dst[:15] == bytes(15):
            return  # never beyond their link
        if p[7] <= 1:
            self.icmp6_error(p, 3, 0)
            return
        r = self.route6(dst)
        if r is None:
            self.icmp6_error(p, 1, 0)
            return
        if r[0] is i and i.port is not None:
            i.counters["drops"] += 1
            return
        if len(p) > MTU:
            self.icmp6_error(p, 2, 0, MTU)
            return
        self.transmit6(r[0], r[1], p[:7] + bytes([p[7] - 1]) + p[8:])

    def route6(self, dst: bytes):
        """(interface, next hop) for IPv6 address `dst`, or None."""
        a = ipaddress.IPv6Address(dst)
        best = None
        for i in self.interfaces.values():
            if self.iface6_up(i) and a in i.ipv6.network and (best is None or i.ipv6.network.prefixlen > best[0]):
                best = (i.ipv6.network.prefixlen, i, dst)
        for n, hop in self.routes6:
            if a in n and (best is None or n.prefixlen > best[0]):
                for i in self.interfaces.values():
                    if self.iface6_up(i) and hop in i.ipv6.network:
                        best = (n.prefixlen, i, hop.packed)
                        break
        return None if best is None else best[1:]

    def output6(self, p: bytes) -> None:
        """A packet of its own (or that it translated)."""
        r = self.route6(p[24:40])
        if r is not None:
            self.transmit6(r[0], r[1], p)

    def transmit6(self, i, hop: bytes, p: bytes) -> None:
        e = self.nd.get((i, hop))
        if e is not None and e[1] > self.now:
            self.frame(i, e[0], ETH_IP6, p)
            return
        key = (i.name, hop)
        w = self.nd_pending.get(key)
        if w is None or self.now - w[1] > ND_WAIT:
            if w is None and len(self.nd_pending) >= ND_MAX:
                return
            w = self.nd_pending[key] = ([], self.now)
            group = b"\xff\x02" + b"\0" * 9 + b"\x01\xff" + hop[13:]
            ns = struct.pack("!BBHI", 135, 0, 0, 0) + hop + bytes([1, 1]) + i.mac
            self.send_nd(i, b"\x33\x33\xff" + hop[13:], i.ipv6.ip.packed, group, ns)
        if len(w[0]) < ND_PENDING:
            w[0].append(p)

    def icmp6_error(self, p: bytes, kind: int, code: int, word: int = 0) -> None:
        """An error about `p`, back to where it came from, from the
        interface that's towards it."""
        src = p[8:24]
        if p[6] == ICMP6 and (len(p) < 41 or p[40] < 128):
            return  # never about an error
        if src == UNSPECIFIED or src[0] == 0xFF or p[24] == 0xFF or is_link_local(src):
            return
        r = self.route6(src)
        if r is None:
            return
        since, n = self.errors6
        if self.now - since >= 1:
            since, n = self.now, 0
        if n >= ERRORS_MAX:
            return
        self.errors6 = (since, n + 1)
        own = r[0].ipv6.ip.packed
        body = struct.pack("!BBHI", kind, code, 0, word) + p[: MTU_MIN - 48]
        self.output6(packet(own, src, ICMP6, 64, icmp6_message(own, src, body)))

    # ---- router advertisements

    def advertised(self, i):
        """The /64 hosts on `i` make their addresses in, or None."""
        if not self.routing6 or not self.iface6_up(i) or i.ipv6.network.prefixlen != 64:
            return None
        return i.ipv6.network

    def nodes6(self, i) -> list:
        """The MACs that everyone on `i` is reached by."""
        return [ALL_NODES_MAC]

    def advertise6(self, i, mac: bytes, dst: bytes, gone=None) -> None:
        """A router advertisement on `i`; `gone` is a prefix that isn't
        advertised there any more."""
        now = self.advertised(i)
        body = struct.pack("!BBHBBHII", 134, 0, 0, 64, 0, RA_LIFETIME if now is not None else 0, 0, 0)
        body += bytes([1, 1]) + i.mac + struct.pack("!BBHI", 5, 1, 0, MTU)
        # Hosts make addresses in it; they reach each other themselves only
        # where they share a link.
        flags = 0xC0 if i.port is not None else 0x40
        for net, ok, preferred in ((now, VALID, PREFERRED), (gone, 0, 0)):
            if net is not None:
                body += struct.pack("!BBBBIII", 3, 4, 64, flags, ok, preferred, 0) + net.network_address.packed
        self.send_nd(i, mac, link_local(i.mac), dst, body)

    def tick6(self, now: float) -> None:
        for i in self.interfaces.values():
            net, was = self.advertised(i), i.ra_prefix
            if net == was and (net is None or now < i.ra_next):
                continue
            i.ra_prefix, i.ra_next = net, now + RA_INTERVAL
            if i.ipv6 is None and was is None:
                continue
            for mac in self.nodes6(i):
                self.advertise6(i, mac, ALL_NODES, was if was != net else None)
        for key, w in list(self.nd_pending.items()):
            if self.now - w[1] > 2 * ND_WAIT:
                del self.nd_pending[key]

    def neighbors6(self) -> list:
        """(address, age in minutes, MAC, interface name), for the console."""
        now = self.now
        return sorted(
            (str(ipaddress.IPv6Address(ip)), int((ND_TIMEOUT - (until - now)) // 60), mac, i.name)
            for (i, ip), (mac, until) in self.nd.items() if until > now
        )
