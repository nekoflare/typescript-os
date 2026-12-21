"""The network the rack makes (DESIGN.md, The ISP): frames between its
devices, as its cables, their state and their configuration take them.

Net carries frames between the ports of the rack's model (rack.py) that
have a link up, and tells each device's behaviour when it boots, loses
power, or a link of its comes up or goes down; what it was keeping (MAC
tables, ARP caches, translations) is gone when it loses power. A link with
a duplex mismatch loses frames, as one does: late collisions on the half
duplex side, and what's sent into them.

The behaviours here are the ones every kind of device needs: a Catalyst's
learning bridge, with 802.1Q's VLANs (what each port carries is the
switch's to say: its access VLAN, or a trunk's native and tagged ones),
IPv4 routing with ARP, on interfaces and 802.1Q subinterfaces, ICMP's errors and NAT (IOS's:
inside and outside interfaces, overload onto an interface's address by a
standard access list, static forwards of ports), and the uplink, whose
port is the Internet: a tap device of the server's (or anything with
write(frame), in tests).

Nothing from callers or the Internet is trusted: lengths are checked
before anything's read, and what's kept (tables, queues) is bounded.
"""

import hashlib
import ipaddress
import random
import struct
import time

from nat64 import checksum, ones, pseudo4

ETH_IP = 0x0800
ETH_ARP = 0x0806
ETH_IP6 = 0x86DD
ETH_8021Q = 0x8100
BROADCAST = b"\xff" * 6
MTU = 1500
TCP, UDP, ICMP = 6, 17, 1

# A Catalyst's MAC table: how many, how long one that's quiet is kept (s).
MACS_MAX = 8192
MAC_AGING = 300
# ARP: how long an answer is kept (s; IOS's four hours), how long to wait
# for one, and what may wait for it.
ARP_TIMEOUT = 4 * 3600
ARP_WAIT = 2
ARP_PENDING = 16
ARP_MAX = 4096
# NAT: entries in all and for one inside host, and how long quiet ones are
# kept (IOS's defaults: s).
NAT_MAX = 65536
NAT_PER_HOST = 512
NAT_TIMEOUT = {TCP: 86400, UDP: 300, ICMP: 60}
NAT_TCP_CLOSED = 60
# What's lost of a duplex mismatch's frames.
MISMATCH_LOSS = 0.08
# Cisco's OUI, for devices' MACs.
OUI = b"\x00\x0b\xfc"


def device_mac(device_id: str, index: int) -> bytes:
    """A port's MAC: the device's base (from its id) plus the port's index."""
    base = int.from_bytes(hashlib.sha1(device_id.encode()).digest()[:3], "big") & 0xFFFF00
    return OUI + (base + index & 0xFFFFFF).to_bytes(3, "big")


class Net:
    """`loop` is what it schedules with: asyncio's, or a fake one in tests
    (call_soon)."""

    def __init__(self, rack, loop, clock=time.time, seed=None):
        self.rack = rack
        self.loop = loop
        self.clock = clock
        self.random = random.Random(seed)
        self.devices = {}
        # port: (far port, mismatched) of the links that are up
        self.peer = {}
        self.states = {}
        # Links that aren't the rack's cables (tests' hosts): port: far port.
        self.extra = {}
        self.stats = {"frames": 0, "lost": 0}
        # Frames each port has put on the wire or taken off it (the rack
        # page's activity lights): port: count.
        self.activity = {}
        # Goes up whenever what's up, linked or configured may have changed
        # (what devices work out of all that can be kept until it does).
        self.generation = 0

    def behaviour(self, id):
        return self.devices.get(id)

    def attach(self, id, behaviour) -> None:
        self.devices[id] = behaviour

    def refresh(self) -> None:
        """Takes in the rack as it is now: who's up, which links are."""
        self.generation += 1
        now = self.clock()
        for id in list(self.states):
            if id not in self.rack.devices:
                del self.states[id]
                b = self.devices.pop(id, None)
                if b is not None:
                    b.stop()
        for id in self.rack.devices:
            st = self.rack.state(id, now)
            was = self.states.get(id)
            self.states[id] = st
            b = self.devices.get(id)
            if b is None or st == was:
                continue
            if st == "up":
                b.start()
            elif was == "up":
                b.stop()
        peer = {a: (b, False) for a, b in self.extra.items()}
        for l in self.rack.links(now):
            if l.up and l.b is not None:
                mismatch = l.duplex is not None and l.duplex[0] != l.duplex[1]
                peer[l.a] = (l.b, mismatch)
                peer[l.b] = (l.a, mismatch)
        old = self.peer
        self.peer = peer
        for port in set(old) | set(peer):
            if (port in old) != (port in peer) or (port in old and old[port][0] != peer[port][0]):
                b = self.devices.get(port[0])
                if b is not None and b.up:
                    b.link(port[1], port in peer)
        self.generation += 1

    def send(self, id: str, port: str, frame: bytes) -> None:
        """Puts `frame` on the wire at `id`'s `port`: it reaches whatever
        the link there joins, if it's up."""
        p = self.peer.get((id, port))
        if p is None:
            return
        (fid, fport), mismatch = p
        self.stats["frames"] += 1
        act = self.activity
        act[(id, port)] = act.get((id, port), 0) + 1
        act[p[0]] = act.get(p[0], 0) + 1
        if mismatch and self.random.random() < MISMATCH_LOSS:
            self.stats["lost"] += 1
            return
        b = self.devices.get(fid)
        if b is not None and b.up:
            self.loop.call_soon(b.receive_if_up, fport, frame)


class Device:
    """A device's behaviour: what it does with frames while it's up."""

    def __init__(self, net, id: str):
        self.net = net
        self.id = id
        self.up = False

    @property
    def now(self) -> float:
        return self.net.clock()

    def start(self) -> None:
        self.up = True

    def stop(self) -> None:
        self.up = False

    def link(self, port: str, up: bool) -> None:
        pass

    def linked(self, port: str) -> bool:
        return (self.id, port) in self.net.peer

    def receive_if_up(self, port: str, frame: bytes) -> None:
        if self.up:
            self.receive(port, frame)

    def receive(self, port: str, frame: bytes) -> None:
        pass

    def send(self, port: str, frame: bytes) -> None:
        if self.up:
            self.net.send(self.id, port, frame)


# ------------------------------------------------------------ a switch


def tag(frame: bytes, vlan: int) -> bytes:
    """`frame` with an 802.1Q tag for `vlan` (priority 0)."""
    return frame[:12] + struct.pack("!HH", ETH_8021Q, vlan & 0xFFF) + frame[12:]


def untag(frame: bytes):
    """(the VLAN `frame`'s tagged with or None, the frame untagged), or
    None if it's too short to be one."""
    if len(frame) < 14:
        return None
    if frame[12:14] != b"\x81\x00":
        return None, frame
    if len(frame) < 18:
        return None
    return struct.unpack("!H", frame[14:16])[0] & 0xFFF, frame[:12] + frame[16:]


class Bridge(Device):
    """A learning bridge across `ports` (802.1D), a table for each VLAN:
    what it's learnt goes where it was learnt, the rest everywhere else in
    the VLAN. What a port carries is `carries(port)`'s (by default VLAN 1,
    untagged), and whether it forwards a VLAN `forwards(port, vlan)`'s
    (a spanning tree's: by default, all of them)."""

    def __init__(self, net, id, ports):
        super().__init__(net, id)
        self.ports = list(ports)
        self.macs = {}  # (vlan, mac): (port, last seen)

    def carries(self, port: str):
        """(the VLAN it carries untagged or None, those it takes tagged: a
        trunk's, its native one among them), or None: it carries nothing."""
        return 1, ()

    def forwards(self, port: str, vlan: int) -> bool:
        return True

    def stop(self) -> None:
        super().stop()
        self.macs.clear()

    def link(self, port, up) -> None:
        if not up:
            self.macs = {k: e for k, e in self.macs.items() if e[0] != port}

    def vlan_in(self, port: str, vid):
        """The VLAN a frame that came in on `port` (tagged `vid`, or None)
        is on, or None: it's dropped."""
        c = self.carries(port)
        if c is None:
            return None
        native, tagged = c
        if vid is None:
            return native
        return vid if vid in tagged else None

    def put(self, port: str, vlan: int, frame: bytes) -> None:
        """`frame` (untagged) out of `port`, tagged as the port has it."""
        c = self.carries(port)
        if c is None or not self.forwards(port, vlan):
            return
        if vlan == c[0]:
            self.send(port, frame)
        elif vlan in c[1]:
            self.send(port, tag(frame, vlan))

    def receive(self, port, frame) -> None:
        u = untag(frame)
        if u is None or port not in self.ports:
            return
        vid, frame = u
        vlan = self.vlan_in(port, vid)
        if vlan is None or not self.forwards(port, vlan):
            return
        now = self.now
        src, dst = frame[6:12], frame[0:6]
        if not src[0] & 1:
            key = (vlan, src)
            if key in self.macs or len(self.macs) < MACS_MAX:
                self.macs[key] = (port, now)
        e = self.macs.get((vlan, dst))
        if e is not None and now - e[1] < MAC_AGING:
            if e[0] != port:
                self.put(e[0], vlan, frame)
            return
        for p in self.ports:
            if p != port and self.linked(p):
                self.put(p, vlan, frame)


# ------------------------------------------------------------ packets


def ip_header(src: bytes, dst: bytes, proto: int, n: int, ttl: int = 255, ident: int = 0) -> bytes:
    h = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 20 + n, ident, 0, ttl, proto, 0, src, dst)
    return h[:10] + struct.pack("!H", checksum(h)) + h[12:]


def arp(op: int, smac: bytes, sip: bytes, tmac: bytes, tip: bytes) -> bytes:
    return struct.pack("!HHBBH6s4s6s4s", 1, ETH_IP, 6, 4, op, smac, sip, tmac, tip)


def with_checksum(p: bytearray, ihl: int) -> None:
    """Makes IPv4 packet `p`'s header checksum, and its TCP's, UDP's or
    ICMP's, again."""
    p[10:12] = b"\0\0"
    p[10:12] = struct.pack("!H", checksum(bytes(p[:ihl])))
    proto, body = p[9], p[ihl:]
    if p[6] & 0x1F or p[7]:
        return  # a fragment past the first: its header is someone else's
    if proto == TCP and len(body) >= 20:
        p[ihl + 16 : ihl + 18] = b"\0\0"
        s = pseudo4(bytes(p[12:16]), bytes(p[16:20]), TCP, len(body))
        p[ihl + 16 : ihl + 18] = struct.pack("!H", checksum(bytes(p[ihl:]), s))
    elif proto == UDP and len(body) >= 8 and body[6:8] != b"\0\0":
        p[ihl + 6 : ihl + 8] = b"\0\0"
        s = pseudo4(bytes(p[12:16]), bytes(p[16:20]), UDP, len(body))
        p[ihl + 6 : ihl + 8] = struct.pack("!H", checksum(bytes(p[ihl:]), s) or 0xFFFF)
    elif proto == ICMP and len(body) >= 4:
        p[ihl + 2 : ihl + 4] = b"\0\0"
        p[ihl + 2 : ihl + 4] = struct.pack("!H", checksum(bytes(p[ihl:])))


def valid_ip(p: bytes):
    """IPv4 packet `p`'s header length, if it's one (its header checksum
    right, its length what it says), or None."""
    if len(p) < 20 or p[0] >> 4 != 4:
        return None
    ihl = (p[0] & 0x0F) * 4
    n = struct.unpack("!H", p[2:4])[0]
    if ihl < 20 or n < ihl or len(p) < n or ones(p[:ihl]) != 0xFFFF:
        return None
    return ihl


# ------------------------------------------------------------ NAT


class Nat:
    """IOS's NAT on a router: what inside hosts that `allowed` lets out
    send leaves from the outside interface's address (overload: ports,
    ICMP echo's identifier), and static forwards take that address's ports
    to inside hosts'. Translations are kept by the inside host's address
    and port, the outside port, and the far end."""

    def __init__(self):
        # (proto, outside port): entry; (proto, inside ip, inside port, far ip, far port): entry
        self.by_out = {}
        self.by_in = {}
        self.per_host = {}
        self.statics = []  # (proto, inside ip, inside port, outside port)
        self.stats = {"hits": 0, "misses": 0, "refused": 0}

    def clear(self) -> None:
        self.by_out.clear()
        self.by_in.clear()
        self.per_host.clear()

    def static_for_out(self, proto, port):
        for s in self.statics:
            if s[0] == proto and s[3] == port:
                return s
        return None

    def static_of(self, p, ihl: int) -> bool:
        """Whether outgoing packet `p` is from a static translation's inside
        host and port (it's translated whatever the access list says, as
        IOS does)."""
        k = self.ports(p, ihl)
        return k is not None and self.static_for_in(k[0], bytes(p[12:16]), k[1]) is not None

    def static_for_in(self, proto, ip, port):
        for s in self.statics:
            if s[0] == proto and s[1] == ip and s[2] == port:
                return s
        return None

    def expire(self, now: float) -> None:
        for k, e in list(self.by_out.items()):
            if now >= e["until"]:
                self._drop(e)

    def _drop(self, e) -> None:
        self.by_out.pop((e["proto"], e["out"]), None)
        self.by_in.pop((e["proto"], e["ip"], e["port"], e["far"], e["fport"]), None)
        n = self.per_host.get(e["ip"], 1) - 1
        if n:
            self.per_host[e["ip"]] = n
        else:
            self.per_host.pop(e["ip"], None)

    def _free_port(self, proto, want: int):
        if (proto, want) not in self.by_out and not self.static_for_out(proto, want) and want >= 1024:
            return want
        start = 1024 + (want * 7919) % 64512
        for i in range(64512):
            port = 1024 + (start - 1024 + i) % 64512
            if (proto, port) not in self.by_out and not self.static_for_out(proto, port):
                return port
        return None

    @staticmethod
    def ports(p: bytes, ihl: int):
        """(proto, source port or ICMP id, destination port or id), or None
        for what isn't translated (fragments past the first, other
        protocols, ICMP that isn't echo or an error)."""
        proto = p[9]
        b = p[ihl:]
        if proto in (TCP, UDP) and len(b) >= 8:
            return proto, struct.unpack("!H", b[0:2])[0], struct.unpack("!H", b[2:4])[0]
        if proto == ICMP and len(b) >= 8 and b[0] in (0, 8):
            ident = struct.unpack("!H", b[4:6])[0]
            return proto, ident, ident
        return None

    def outbound(self, p: bytearray, ihl: int, outside: bytes, now: float) -> bool:
        """Translates `p`, going out, to `outside`'s address; False: it can't be."""
        k = self.ports(p, ihl)
        if k is None:
            return self._error_out(p, ihl, outside, now)
        proto, sport, dport = k
        src, far = bytes(p[12:16]), bytes(p[16:20])
        key = (proto, src, sport, far, dport if proto != ICMP else 0)
        e = self.by_in.get(key)
        if e is None:
            s = self.static_for_in(proto, src, sport)
            if s is not None:
                port = s[3]
            else:
                if len(self.by_out) >= NAT_MAX or self.per_host.get(src, 0) >= NAT_PER_HOST:
                    self.stats["refused"] += 1
                    return False
                port = self._free_port(proto, sport)
                if port is None:
                    self.stats["refused"] += 1
                    return False
            e = {"proto": proto, "ip": src, "port": sport, "out": port, "far": far, "fport": key[4]}
            self.by_in[key] = e
            if s is None:
                self.by_out[(proto, port)] = e
                self.per_host[src] = self.per_host.get(src, 0) + 1
            self.stats["misses"] += 1
        else:
            self.stats["hits"] += 1
        self._touch(e, p, ihl, now)
        p[12:16] = outside
        self._set_port(p, ihl, proto, e["out"], 0)
        with_checksum(p, ihl)
        return True

    def inbound(self, p: bytearray, ihl: int, outside: bytes, now: float) -> bool:
        """Translates `p`, coming in to `outside`'s address, to the inside
        host it's for; False: it's for nobody inside (the router's own)."""
        if bytes(p[16:20]) != outside:
            return False
        k = self.ports(p, ihl)
        if k is None:
            return self._error_in(p, ihl, now)
        proto, sport, dport = k
        port = dport if proto != ICMP else sport
        e = self.by_out.get((proto, port))
        if e is not None:
            self._touch(e, p, ihl, now)
            ip, iport = e["ip"], e["port"]
        else:
            s = self.static_for_out(proto, port)
            if s is None or proto == ICMP:
                return False
            ip, iport = s[1], s[2]
        self.stats["hits"] += 1
        p[16:20] = ip
        self._set_port(p, ihl, proto, iport, 2)
        with_checksum(p, ihl)
        return True

    def _touch(self, e, p, ihl, now) -> None:
        proto = e["proto"]
        t = NAT_TIMEOUT[proto]
        if proto == TCP and len(p) >= ihl + 14 and p[ihl + 13] & 0x05:
            t = NAT_TCP_CLOSED  # FIN or RST
        e["until"] = now + t

    @staticmethod
    def _set_port(p, ihl, proto, port, at):
        """Sets the source (`at` 0) or destination (2) port, or for ICMP
        echo its identifier."""
        if proto == ICMP:
            p[ihl + 4 : ihl + 6] = struct.pack("!H", port)
        else:
            p[ihl + at : ihl + at + 2] = struct.pack("!H", port)

    def _inner(self, p, ihl):
        """An ICMP error's packet: (offset of its IP header, its ihl, (proto,
        sport, dport)), or None."""
        if p[9] != ICMP or len(p) < ihl + 8 or p[ihl] not in (3, 4, 5, 11, 12):
            return None
        o = ihl + 8
        if len(p) < o + 20 or p[o] >> 4 != 4:
            return None
        ihl2 = (p[o] & 0x0F) * 4
        if ihl2 < 20 or len(p) < o + ihl2 + 8:
            return None
        k = self.ports(bytes(p[o:]), ihl2)
        return (o, ihl2, k) if k is not None else None

    def _error_in(self, p, ihl, now) -> bool:
        """An error from outside about what an inside host sent: the inside
        host's address and port put back, in it and in what it's about."""
        x = self._inner(p, ihl)
        if x is None:
            return False
        o, ihl2, (proto, sport, dport) = x
        e = self.by_out.get((proto, sport))
        if e is None:
            return False
        p[16:20] = e["ip"]
        p[o + 12 : o + 16] = e["ip"]
        self._set_port(p, o + ihl2, proto, e["port"], 0)
        p[o + 10 : o + 12] = b"\0\0"
        p[o + 10 : o + 12] = struct.pack("!H", checksum(bytes(p[o : o + ihl2])))
        with_checksum(p, ihl)
        return True

    def _error_out(self, p, ihl, outside, now) -> bool:
        """An error an inside host sends about what came to it from
        outside: the outside address and port put in."""
        x = self._inner(p, ihl)
        if x is None:
            return False
        o, ihl2, (proto, sport, dport) = x
        src, far = bytes(p[o + 12 : o + 16]), bytes(p[o + 16 : o + 20])
        e = self.by_in.get((proto, far, dport, src, sport if proto != ICMP else 0))
        if e is None:
            return False
        p[12:16] = outside
        p[o + 16 : o + 20] = outside
        self._set_port(p, o + ihl2, proto, e["out"], 2)
        p[o + 10 : o + 12] = b"\0\0"
        p[o + 10 : o + 12] = struct.pack("!H", checksum(bytes(p[o : o + ihl2])))
        with_checksum(p, ihl)
        return True

    def translations(self) -> list:
        return sorted(self.by_in.values(), key=lambda e: (e["proto"], e["out"]))


# ------------------------------------------------------------ IPv4 routing


class Interface:
    """A router's interface: on a port of its device (Ethernet: frames go
    out of it), or something of its own (`output`, given IP packets)."""

    def __init__(self, name, port=None, mac=None, output=None, vlan=None, native=False):
        self.name = name
        self.port = port
        # An 802.1Q subinterface's VLAN (None: the port's own, untagged),
        # and whether it's the native one (its frames go untagged).
        self.vlan = vlan
        self.native = native
        self.mac = mac
        self.output = output
        self.ip = None  # IPv4Interface, or None
        self.ipv6 = None  # IPv6Interface, or None
        # The prefix last advertised there, and when it's to be again (ip6.py).
        self.ra_prefix = None
        self.ra_next = 0.0
        self.shutdown = False
        self.nat = None  # "inside", "outside" or None
        self.counters = dict.fromkeys(("in_packets", "in_bytes", "out_packets", "out_bytes", "drops"), 0)

    @property
    def address(self):
        return self.ip.ip.packed if self.ip is not None else None


class Router(Device):
    """IPv4 routing between interfaces: connected networks, static routes
    (`routes`: (network, next hop, interface name or None)), ARP on
    Ethernet ones, ICMP's echo and errors from itself, and NAT where its
    interfaces say inside and outside (`nat_acl`, a standard access list:
    [(permit, network)], says whose; `statics` of Nat its forwards)."""

    def __init__(self, net, id):
        super().__init__(net, id)
        self.interfaces = {}
        self.routes = []
        self.nat = Nat()
        self.nat_acl = None
        self.nat_outside = None  # the interface overloaded onto
        self.arp_cache = {}  # (interface, ip): (mac, until)
        self.pending = {}  # (interface, ip): ([packets], since)
        self.ident = 0
        # Packets for one of its own addresses that aren't ICMP echo (a
        # Telnet to its console): given to this, or dropped.
        self.local = None

    def add_interface(self, i: Interface) -> Interface:
        self.interfaces[i.name] = i
        return i

    def stop(self) -> None:
        super().stop()
        self.arp_cache.clear()
        self.pending.clear()
        self.nat.clear()

    def iface_up(self, i: Interface) -> bool:
        if not self.up or i.shutdown or i.ip is None:
            return False
        return i.port is None or self.linked(i.port)

    def own(self, ip: bytes) -> bool:
        return any(i.address == ip and self.iface_up(i) for i in self.interfaces.values())

    def route(self, dst: bytes):
        """(interface, next hop) for `dst`, by the longest prefix, or None."""
        a = ipaddress.IPv4Address(dst)
        best = None
        for i in self.interfaces.values():
            if self.iface_up(i) and a in i.ip.network:
                if best is None or i.ip.network.prefixlen > best[0]:
                    best = (i.ip.network.prefixlen, i, dst)
        for net, hop, name in self.routes:
            if a not in net or (best is not None and best[0] >= net.prefixlen):
                continue
            if name is not None:
                i = self.interfaces.get(name)
                if i is not None and self.iface_up(i):
                    best = (net.prefixlen, i, hop.packed if hop is not None else dst)
            elif hop is not None:
                r = self.route_connected(hop.packed)
                if r is not None:
                    best = (net.prefixlen, r, hop.packed)
        return None if best is None else (best[1], best[2])

    def route_connected(self, ip: bytes):
        a = ipaddress.IPv4Address(ip)
        for i in self.interfaces.values():
            if self.iface_up(i) and a in i.ip.network:
                return i
        return None

    def interface_of(self, port: str, vid=None):
        """The interface on `port` that a frame tagged `vid` (None:
        untagged) is for: a subinterface of that VLAN's, or the port's own
        (untagged frames: a native subinterface first), or None."""
        own = None
        for i in self.interfaces.values():
            if i.port != port:
                continue
            if vid is None:
                if i.native:
                    return i
                if i.vlan is None:
                    own = i
            elif i.vlan == vid:
                return i
        return own

    # ---- frames in

    def receive(self, port, frame) -> None:
        u = untag(frame)
        if u is None:
            return
        vid, frame = u
        i = self.interface_of(port, vid)
        if i is not None:
            self.receive_on(i, frame)

    def receive_on(self, i, frame) -> None:
        """An untagged `frame` that came in on interface `i`."""
        if not self.iface_up(i):
            return
        if frame[0:6] not in (i.mac, BROADCAST):
            return
        kind = struct.unpack("!H", frame[12:14])[0]
        if kind == ETH_ARP:
            self.receive_arp(i, frame[14:])
        elif kind == ETH_IP:
            self.receive_ip(i, frame[14:])
        elif kind == ETH_IP6:
            self.receive_ip6(i, frame)

    def receive_ip6(self, i, frame) -> None:
        pass

    def receive_arp(self, i, a: bytes) -> None:
        if len(a) < 28 or a[0:6] != struct.pack("!HHBB", 1, ETH_IP, 6, 4) or a[6:8] not in (b"\0\1", b"\0\2"):
            return
        op = a[7]
        smac, sip, tip = a[8:14], a[14:18], a[24:28]
        if smac[0] & 1:
            return
        mine = tip == i.address
        if mine or (i, sip) in self.arp_cache or (i.name, sip) in self.pending:
            self.learn(i, sip, smac)
        if op == 1 and mine:
            self.frame(i, smac, ETH_ARP, arp(2, i.mac, i.address, smac, sip))

    def learn(self, i, ip: bytes, mac: bytes) -> None:
        if len(self.arp_cache) >= ARP_MAX and (i, ip) not in self.arp_cache:
            return
        self.arp_cache[(i, ip)] = (mac, self.now + ARP_TIMEOUT)
        waiting = self.pending.pop((i.name, ip), None)
        if waiting:
            for p in waiting[0]:
                self.frame(i, mac, ETH_IP, p)

    def frame(self, i, dst_mac: bytes, kind: int, payload: bytes) -> None:
        i.counters["out_packets"] += 1
        i.counters["out_bytes"] += len(payload) + 14
        f = dst_mac + i.mac + struct.pack("!H", kind) + payload
        self.send(i.port, tag(f, i.vlan) if i.vlan is not None and not i.native else f)

    # ---- IPv4

    def receive_ip(self, i, p: bytes) -> None:
        ihl = valid_ip(p)
        if ihl is None:
            i.counters["drops"] += 1
            return
        n = struct.unpack("!H", p[2:4])[0]
        p = bytearray(p[:n])
        i.counters["in_packets"] += 1
        i.counters["in_bytes"] += n
        self.input(i, p, ihl)

    def input(self, i, p: bytearray, ihl: int) -> None:
        """A packet that came in on `i`: NAT's outside-to-inside first, as
        IOS does it, then routed or taken."""
        if i.nat == "outside" and self.nat_outside is i:
            self.nat.inbound(p, ihl, i.address, self.now)
        dst = bytes(p[16:20])
        if self.own(dst):
            self.take(i, p, ihl)
            return
        if dst == b"\xff" * 4 or (i.ip is not None and dst == i.ip.network.broadcast_address.packed):
            return  # nothing here answers broadcasts
        self.forward(i, p, ihl)

    def take(self, i, p, ihl) -> None:
        """A packet for the router itself."""
        if p[9] == ICMP and len(p) >= ihl + 8 and p[ihl] == 8:
            reply = bytearray(p)
            reply[12:16], reply[16:20] = p[16:20], p[12:16]
            reply[8] = 255
            reply[ihl] = 0
            with_checksum(reply, ihl)
            self.output(reply, ihl, None)
        elif self.local is not None:
            self.local(self, i, bytes(p))

    def forward(self, i, p: bytearray, ihl: int) -> None:
        if p[8] <= 1:
            self.icmp_error(p, ihl, 11, 0)
            return
        p[8] -= 1
        self.output(p, ihl, i)

    def output(self, p: bytearray, ihl: int, came_in) -> None:
        """Routes a packet (forwarded from `came_in`, or the router's own:
        None) out of the interface its destination's route says."""
        r = self.route(bytes(p[16:20]))
        if r is None:
            if came_in is not None:
                self.icmp_error(p, ihl, 3, 0)  # network unreachable
            return
        out, hop = r
        if came_in is not None and came_in.nat == "inside" and out.nat == "outside" and out is self.nat_outside:
            src = ipaddress.IPv4Address(bytes(p[12:16]))
            if self.nat_permits(src) or self.nat.static_of(p, ihl):
                if not self.nat.outbound(p, ihl, out.address, self.now):
                    return
        if came_in is None:
            with_checksum(p, ihl)
        else:
            self.ttl_checksum(p, ihl)
        n = struct.unpack("!H", p[2:4])[0]
        mtu = MTU
        if n > mtu:
            if p[6] & 0x40:
                self.icmp_error(p, ihl, 3, 4, mtu)
            return  # (nothing here fragments)
        self.transmit(out, hop, bytes(p))

    def ttl_checksum(self, p, ihl) -> None:
        p[10:12] = b"\0\0"
        p[10:12] = struct.pack("!H", checksum(bytes(p[:ihl])))

    def nat_permits(self, src) -> bool:
        if self.nat_acl is None:
            return False
        for permit, net in self.nat_acl:
            if src in net:
                return permit
        return False

    def transmit(self, out: Interface, hop: bytes, p: bytes) -> None:
        if out.output is not None:
            out.counters["out_packets"] += 1
            out.counters["out_bytes"] += len(p)
            out.output(p, hop)
            return
        e = self.arp_cache.get((out, hop))
        if e is not None and e[1] > self.now:
            self.frame(out, e[0], ETH_IP, p)
            return
        key = (out.name, hop)
        w = self.pending.get(key)
        if w is None or self.now - w[1] > ARP_WAIT:
            w = self.pending[key] = ([], self.now)
            self.frame(out, BROADCAST, ETH_ARP, arp(1, out.mac, out.address, b"\0" * 6, hop))
        if len(w[0]) < ARP_PENDING:
            w[0].append(p)

    def icmp_error(self, p: bytes, ihl: int, kind: int, code: int, mtu: int = 0) -> None:
        """ICMP's error `kind`/`code` about `p`, back to where it came
        from, from the interface that route goes out of."""
        if p[9] == ICMP and len(p) > ihl and p[ihl] not in (0, 8):
            return  # never about an error
        if p[6] & 0x1F or p[7] or p[12:16] in (b"\0" * 4, b"\xff" * 4):
            return
        r = self.route(bytes(p[12:16]))
        if r is None or r[0].address is None:
            return
        body = struct.pack("!BBHHH", kind, code, 0, 0, mtu) + bytes(p[: ihl + 8])
        body = body[:2] + struct.pack("!H", checksum(body)) + body[4:]
        self.ident = (self.ident + 1) & 0xFFFF
        q = bytearray(ip_header(r[0].address, bytes(p[12:16]), ICMP, len(body), 255, self.ident) + body)
        self.output(q, 20, None)


# ------------------------------------------------------------ the uplink


class Uplink(Device):
    """The Internet: what comes to its port goes to `wire` (the server's
    tap), and what the wire gives goes out of the port."""

    PORT = "Internet"

    def __init__(self, net, id, wire=None):
        super().__init__(net, id)
        self.wire = wire

    def receive(self, port, frame) -> None:
        if self.wire is not None and 14 <= len(frame) <= 14 + MTU:
            self.wire.write(frame)

    def from_wire(self, frame: bytes) -> None:
        if 14 <= len(frame) <= 14 + MTU:
            self.send(self.PORT, frame)
