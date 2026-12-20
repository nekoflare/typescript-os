"""The ISP at work (DESIGN.md, The ISP): what each of the rack's devices
does, as its configuration (devices.py) says, on the network the rack
makes (net.py), and the telephone company's side of a call.

A device runs while it's up (rack.py: powered, and booted): when it comes
up, its running configuration is read from its startup configuration
(devices/ID, next to the rack), and what it was doing is gone when it
loses power, its unsaved changes with it. While it runs, its configuration
is what it does: its interfaces' addresses and state, the speed and duplex
its ports negotiate with, its routes, NAT and the rest; a command that
changes them changes what it does at once.

A call is the telephone company's (Telco): it comes in on a telephone
line of its own (modem.py's: how good it is) and goes down a T1 of the
demarc's to whatever's plugged into it, and an AS5300 there takes it on a
B channel of a PRI that's configured as the telephone company's is. One of
its modems answers, if its async line says to (`modem InOut`), and trains
with the caller's, which takes the time it takes and settles at a rate;
where nothing answers, the caller gets NO CARRIER. Then the access server
checks the caller's user name and password against its own users, gives
the call an address of its pool (DHCP), holds it to the rate it trained
at, its bandwidth and its quota, and routes what it sends; callers don't
reach each other (no hairpinning), and what comes to one from the
router's NAT64 reaches it only if its account lets it in (`ipv6
inbound`). A caller whose account has a VLAN (`username NAME vlan 10`) is
bridged onto it instead, by the access server's subinterface of that
VLAN, and its address comes from the pool that subinterface's address is
in: the callers of a VLAN are one segment, with whatever else the
switches put on it, and see each other's broadcasts; still no other
caller.

A router (2600) routes, NATs (overload onto its outside interface, static
forwards) and translates IPv6 to its inside hosts (NAT64, nat64.py's
translator, the router's inside hosts standing in for its callers), with
as much of IPv6 as that needs: its addresses, and neighbour discovery on
its interfaces, and its subinterfaces' VLANs. A Catalyst bridges each of
its VLANs across the ports that carry it (access ports, and trunks, which
dynamic ports become where DTP agrees with the switch at the other end),
with a spanning tree for each, worked out from the rack as 802.1D's would
settle (no timers: a port forwards or blocks as soon as its link is up),
and has an address of its own on a VLAN interface. Every device that has an address answers ICMP echo there,
and Telnet to its console (tcp.py).

A call, as the daemon gives it (`place`): who it's from (`peer`), the
modem it's from (`modem`: modem.CALLER_MODEMS), `send(frame)`, which gives
the caller a frame, and `hang_up(reason)`, which ends it, saying why.
`place` gives back the Modem that answered it, once it's trained (its
`training`); then, with the call's `user` and `password` set, `log_in`
gives back the access server's Caller, whose `from_call(frame)` takes the
caller's frames and `disconnect()` says it hung up. A modem that's given
up before that is `release`d.
"""

import asyncio
import calendar
import collections
import ipaddress
import json
import logging
import os
import random
import secrets
import struct
import time
import types

import devices
import lines
import modem as modemmod
import net
import rack as rackmod
import tcp
import ios
from devices import B_CHANNELS, MB, PERIOD_NOUN, PERIODS, AccessServerConfig, RouterConfig, TelcoConfig, config_for
from ios import CONFIG_MAX, LOGIN_DEADLINE, LOGIN_WAIT, USERS_MAX, Failures, check_password, dotted_mac, hms
from nat64 import ICMP6, POOL, Nat64, checksum, pseudo6
from net import BROADCAST, ETH_ARP, ETH_IP, ETH_IP6, MTU, TCP, UDP

log = logging.getLogger("inf-eth0")

# What callers' Dial-Up Networking is told.
NO_CARRIER = "NO CARRIER"
BAD_LOGIN = (
    "The computer you are dialing in to cannot establish a Dial-Up Networking "
    "connection. Check your password, and then try again."
)
NOT_ACCEPTING = "The computer you are dialing in to is not accepting calls. Try again later."
BUSY = "All lines are busy. Try again later."
BLOCKED = "Too many failed attempts. Try again later."
REMOVED = "Your account was removed."
CLEARED = "Disconnected by the administrator."
# How long a call rings where no modem's line answers, before the
# caller's modem gives up (s).
NO_ANSWER = 8.0
# Password checks running or waiting at once (past it: busy), and how long
# a wrong one waits before it's told.
CHECKS_MAX = 8
FAIL_DELAY = 2.0
# How often the ISP looks at the rack (boots, links) and runs timers (s).
TICK = 0.5
# Inside hosts a router's NAT64 keeps tables for.
NAT64_HOSTS = 4096
# IPv6 neighbours: how long one's kept, how long to wait for an answer,
# what may wait for it.
ND_TIMEOUT = 4 * 3600
ND_WAIT = 2
ND_PENDING = 16
ND_MAX = 4096
ANY = ipaddress.IPv4Network("0.0.0.0/0")


class Refused(Exception):
    """A call that isn't taken, and why (what the caller is told)."""

    def __init__(self, why: str, login_failed: bool = False):
        super().__init__(why)
        self.why = why
        self.login_failed = login_failed


# ------------------------------------------------------------ quotas


def period_bounds(period: str, now: float):
    """The period `now` is in (UTC): its start and end."""
    t = time.gmtime(now)
    day = calendar.timegm((t.tm_year, t.tm_mon, t.tm_mday, 0, 0, 0))
    if period == "daily":
        return day, day + 86400
    if period == "weekly":
        start = day - t.tm_wday * 86400
        return start, start + 7 * 86400
    start = calendar.timegm((t.tm_year, t.tm_mon, 1, 0, 0, 0))
    y, m = (t.tm_year + 1, 1) if t.tm_mon == 12 else (t.tm_year, t.tm_mon + 1)
    return start, calendar.timegm((y, m, 1, 0, 0, 0))


class Usage:
    """What each account with a quota has used this period: {name: [period,
    start, end, bytes]}, kept in a file."""

    def __init__(self, path):
        self.path = path
        self.used = {}
        self.dirty = False
        if path is None:
            return
        try:
            with open(path) as f:
                raw = json.loads(f.read(CONFIG_MAX))
            for name, e in list(raw.items())[:USERS_MAX]:
                if (
                    isinstance(name, str)
                    and isinstance(e, list)
                    and len(e) == 4
                    and e[0] in PERIODS
                    and all(isinstance(x, (int, float)) and x >= 0 for x in e[1:])
                ):
                    self.used[name] = [e[0], float(e[1]), float(e[2]), int(e[3])]
        except FileNotFoundError:
            pass
        except (OSError, ValueError, AttributeError) as e:
            log.warning("%s: %s; usage starts again", path, e)

    def entry(self, name: str, period: str):
        now = time.time()
        e = self.used.get(name)
        if e is None or e[0] != period or not e[1] <= now < e[2]:
            start, end = period_bounds(period, now)
            e = self.used[name] = [period, start, end, 0]
            self.dirty = True
        return e

    def of(self, name: str, period: str) -> int:
        return self.entry(name, period)[3]

    def add(self, name: str, period: str, n: int) -> int:
        e = self.entry(name, period)
        e[3] += n
        self.dirty = True
        return e[3]

    def clear(self, name: str) -> None:
        if self.used.pop(name, None) is not None:
            self.dirty = True

    def save(self, names=None) -> None:
        if names is not None:
            for name in [n for n in self.used if n not in names]:
                del self.used[name]
                self.dirty = True
        if not self.dirty or self.path is None:
            return
        d = os.path.dirname(self.path)
        if d:
            os.makedirs(d, mode=0o700, exist_ok=True)
        tmp = self.path + ".new"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(self.used, f)
        os.replace(tmp, self.path)
        self.dirty = False


# ------------------------------------------------------------ packets


def udp4(src: bytes, dst: bytes, sport: int, dport: int, data: bytes, ident: int = 0) -> bytes:
    u = bytearray(struct.pack("!HHHH", sport, dport, 8 + len(data), 0) + data)
    p = bytearray(net.ip_header(src, dst, UDP, len(u), 64, ident) + u)
    net.with_checksum(p, 20)
    return bytes(p)


def dhcp_reply(pool, server_ip: bytes, server_mac: bytes, ip, mac: bytes, m: bytes):
    """The answer (an Ethernet frame) to DHCP message `m` from the caller
    whose address is `ip` (of `pool`) and MAC `mac` (RFC 2131): its
    address, whatever it asks for. None: nothing's answered."""
    if len(m) < 240 or m[0] != 1 or m[236:240] != b"\x63\x82\x53\x63" or m[28:34] != mac:
        return None
    xid, flags = m[4:8], struct.unpack("!H", m[10:12])[0]
    options, i, kind, wanted = m[240:], 0, 0, None
    while i < len(options) and options[i] != 255:
        if options[i] == 0:
            i += 1
            continue
        if i + 1 >= len(options):
            break
        code, n = options[i], options[i + 1]
        v = options[i + 2 : i + 2 + n]
        if code == 53 and n == 1:
            kind = v[0]
        elif code == 50 and n == 4:
            wanted = v
        i += 2 + n
    if kind == 1:
        reply = 2  # OFFER
    elif kind == 3:
        asked = wanted or m[12:16]
        reply = 5 if asked in (ip.packed, b"\0\0\0\0") else 6  # ACK, NAK
    elif kind == 8:
        reply = 5  # INFORM's ACK
    else:
        return None
    opts = bytes([53, 1, reply, 54, 4]) + server_ip
    if reply != 6:
        opts += bytes([1, 4]) + pool.net.netmask.packed
        if pool.default_router is not None:
            opts += bytes([3, 4]) + pool.default_router.packed
        if pool.dns:
            opts += bytes([6, 4 * len(pool.dns)]) + b"".join(d.packed for d in pool.dns)
        opts += bytes([26, 2]) + struct.pack("!H", MTU)
        if kind != 8:
            opts += bytes([51, 4]) + struct.pack("!I", pool.lease)
    opts += b"\xff"
    yiaddr = ip.packed if reply != 6 and kind != 8 else b"\0" * 4
    body = (
        struct.pack("!BBBB", 2, 1, 6, 0) + xid + struct.pack("!HH", 0, flags) + m[12:16]
        + yiaddr + server_ip + b"\0" * 4 + m[28:44] + b"\0" * 192 + b"\x63\x82\x53\x63" + opts
    )
    dst = b"\xff" * 4 if flags & 0x8000 or reply == 6 else ip.packed
    dst_mac = BROADCAST if dst == b"\xff" * 4 else mac
    return dst_mac + server_mac + struct.pack("!H", ETH_IP) + udp4(server_ip, dst, 67, 68, body)


# ------------------------------------------------------------ every device


class Managed:
    """What every device of the rack's has besides what it does with
    frames: its configuration and console (`console`, its `config`), and
    what the console's commands ask of it."""

    console = None
    # Its console port's line (lines.py).
    con_line = None

    @property
    def config(self):
        return self.console.config

    @property
    def booted(self):
        """When it came up (time.time()), or None."""
        d = self.isp.rack.devices.get(self.id)
        if d is None or d["since"] is None:
            return None
        return d["since"] + self.isp.rack.model(self.id).boot

    def mac_of(self, name: str):
        cfg = self.config
        i = cfg.interfaces.get(name)
        if i is not None and i.parent is not None:
            name = i.parent
        names = list(cfg.interfaces)
        return net.device_mac(self.id, names.index(name)) if name in names else None

    def link_at(self, port: str):
        return self.isp.rack.link_from((self.id, port), self.isp.clock())

    def negotiated(self, name: str):
        """An Ethernet interface's link: (speed, its duplex), or None (down)."""
        i = self.config.interfaces.get(name)
        if i is None or i.port is None:
            return None
        link = self.link_at(i.port)
        if link is None or not link.up or link.b is None:
            return None
        return link.speed, link.duplex[0]

    def push_ports(self) -> None:
        """Its Ethernet ports' configuration, into the rack's (what they
        negotiate with)."""
        now = self.isp.clock()
        for port, s in self.config.port_settings().items():
            self.isp.rack.configure((self.id, port), now, **s)

    def reconfigured(self, user=None, removed=False) -> None:
        self.apply()
        self.isp.net.refresh()

    def counters(self, name: str):
        return None

    def halt(self) -> None:
        """Its console's sessions end: it's lost power."""
        if self.con_line is not None:
            self.con_line.end()
        if self.console is None:
            return
        for s in self.console.sessions:
            if s is not None:
                s.close()

    def link(self, port: str, up: bool) -> None:
        """Logs what a link's coming up or going down does to an interface
        or controller of its."""
        super().link(port, up)
        if self.console is None:
            return
        st = "up" if up else "down"
        if port.startswith("T1 "):
            self.console.log("%%CONTROLLER-5-UPDOWN: Controller T1 %s, changed state to %s", port[3:], st)
            return
        for i in self.config.interfaces.values():
            if i.port == port and i.kind == "ethernet":
                if up and i.shutdown:
                    return
                self.console.log("%%LINK-3-UPDOWN: Interface %s, changed state to %s", i.name, st)
                self.console.log("%%LINEPROTO-5-UPDOWN: Line protocol on Interface %s, changed state to %s", i.name, st)
                return

    def tick(self, now: float) -> None:
        pass


class Telnet:
    """A device's own TCP, with Telnet to its console (port 23); `local`
    is net.Router's hook for what comes to its addresses."""

    def init_telnet(self) -> None:
        self.tcp = tcp.Stack(self.tcp_out, self.net.clock, {23: self.telnet})
        self.local = self.local_packet

    def local_packet(self, router, i, p: bytes) -> None:
        ihl = (p[0] & 0x0F) * 4
        if p[9] == TCP and not (p[6] & 0x3F or p[7]):
            n = struct.unpack("!H", p[2:4])[0]
            self.tcp.input(p[12:16], p[16:20], p[ihl:n])

    def tcp_out(self, src: bytes, dst: bytes, seg: bytes) -> None:
        self.ident = (self.ident + 1) & 0xFFFF
        q = bytearray(net.ip_header(src, dst, TCP, len(seg), 255, self.ident) + seg)
        q[6] = 0x40
        self.output(q, 20, None)

    async def telnet(self, reader, writer) -> None:
        await self.console.serve(reader, writer, 23)


# ------------------------------------------------------------ routers


class Routed(Managed, Telnet, net.Router):
    """A device that routes (an access server, a router): its interfaces,
    routes and Telnet, as its configuration says."""

    def __init__(self, isp, id):
        net.Router.__init__(self, isp.net, id)
        self.isp = isp
        self.init_telnet()

    def output_for(self, ci):
        """What an interface that isn't on a port gives its packets to."""
        return None

    def apply(self) -> None:
        cfg = self.config
        for name in list(self.interfaces):
            if name not in cfg.interfaces:
                del self.interfaces[name]
        for name, ci in cfg.interfaces.items():
            if ci.kind == "dchannel":
                continue
            ni = self.interfaces.get(name)
            if ni is None:
                ni = self.add_interface(net.Interface(name, ci.port, self.mac_of(name), self.output_for(ci)))
            ni.ip, ni.ipv6, ni.shutdown, ni.nat = ci.ip, ci.ipv6, ci.shutdown, ci.nat
            if ci.kind == "sub":
                parent = cfg.interfaces[ci.parent]
                # A subinterface without its VLAN takes nothing.
                ni.shutdown = ci.shutdown or parent.shutdown or ci.dot1q is None
                ni.vlan, ni.native = ci.dot1q, ci.dot1q_native
        self.routes = [(n, hop, None) for n, hop in cfg.routes]
        self.push_ports()

    def stop(self) -> None:
        net.Router.stop(self)
        self.tcp.clear()
        self.halt()

    def interface_up(self, name: str) -> bool:
        ci = self.config.interfaces.get(name)
        if ci is None or ci.shutdown or not self.up:
            return False
        if ci.kind == "sub" and self.config.interfaces[ci.parent].shutdown:
            return False
        return ci.port is None or self.linked(ci.port)

    def counters(self, name: str):
        i = self.interfaces.get(name)
        return i.counters if i is not None else None

    def arp_rows(self) -> list:
        now = self.now
        rows = []
        for i in self.interfaces.values():
            if i.port is not None and i.ip is not None and self.iface_up(i):
                rows.append((str(i.ip.ip), "-", i.mac, i.name))
        for (i, ip), (mac, until) in self.arp_cache.items():
            if until > now:
                age = int((net.ARP_TIMEOUT - (until - now)) // 60)
                rows.append((str(ipaddress.IPv4Address(ip)), str(age), mac, i.name))
        return sorted(rows, key=lambda r: ipaddress.IPv4Address(r[0]))

    def tick(self, now: float) -> None:
        self.tcp.tick(now)


class Router(Routed):
    """A 2600: NAT, NAT64 and the IPv6 that needs."""

    def __init__(self, isp, id):
        super().__init__(isp, id)
        self.hosts = Nat64Hosts(self)
        self.nat64 = Nat64(self.hosts, b"\0" * 4)
        self.routes6 = []
        self.nd = {}  # (interface, IPv6 address): (mac, until)
        self.nd_pending = {}  # (interface name, IPv6 address): ([packets], since)
        self.expired = 0

    def apply(self) -> None:
        super().apply()
        cfg = self.config
        acl = cfg.acls.get(cfg.overload[0]) if cfg.overload else None
        self.nat_acl = [(permit, n or ANY) for permit, n in acl.entries] if acl else None
        outside = cfg.overload[1] if cfg.overload else (cfg.statics[0][3] if cfg.statics else None)
        self.nat_outside = self.interfaces.get(outside) if outside else None
        self.nat.statics = [
            (TCP if proto == "tcp" else UDP, ip.packed, port, out)
            for proto, ip, port, name, out in cfg.statics if name == outside
        ]
        self.routes6 = list(cfg.routes6)
        on = cfg.nat64 is not None and cfg.ipv6_routing
        self.nat64.prefix = cfg.nat64.network_address.packed[:12] if on else None
        inside = next((i for i in self.interfaces.values() if i.nat == "inside" and i.ip is not None), None)
        self.nat64.gateway = inside.address if inside is not None else b"\0" * 4

    def stop(self) -> None:
        super().stop()
        self.nd.clear()
        self.nd_pending.clear()
        self.hosts.clear()

    # ---- what the console shows

    def translations(self) -> list:
        out = self.nat_outside.address if self.nat_outside is not None and self.nat_outside.ip else None
        g = str(ipaddress.IPv4Address(out)) if out else "---"
        name = {TCP: "tcp", UDP: "udp", net.ICMP: "icmp"}
        rows = []
        for proto, ip, port, op in self.nat.statics:
            rows.append((name[proto], "%s:%d" % (g, op), "%s:%d" % (ipaddress.IPv4Address(ip), port), "---", "---"))
        for e in self.nat.translations():
            if (e["proto"], e["out"]) not in self.nat.by_out:
                continue  # a static's, shown above
            far = "%s:%d" % (ipaddress.IPv4Address(e["far"]), e["fport"])
            rows.append((name[e["proto"]], "%s:%d" % (g, e["out"]), "%s:%d" % (ipaddress.IPv4Address(e["ip"]), e["port"]), far, far))
        return rows

    def nat_stats(self) -> dict:
        st = self.nat.stats
        return {"active": len(self.nat.by_out), "hits": st["hits"], "misses": st["misses"], "expired": self.expired}

    def clear_translations(self) -> None:
        self.nat.clear()

    def nat64_rows(self) -> list:
        now = time.monotonic()
        rows = []
        for h in self.hosts.callers():
            for a6, (a4, last) in h.nat64.by6.items():
                rows.append((str(ipaddress.IPv6Address(a6)), str(ipaddress.IPv4Address(a4)), str(h.ip), hms(now - last)))
        return rows

    def nat64_stats(self) -> dict:
        return self.nat64.stats

    def tick(self, now: float) -> None:
        super().tick(now)
        n = len(self.nat.by_out)
        self.nat.expire(now)
        self.expired += n - len(self.nat.by_out)
        self.nat64.expire()
        self.hosts.expire()

    # ---- IPv4: what's for NAT64's pool goes to IPv6

    def input(self, i, p: bytearray, ihl: int) -> None:
        if self.nat64.prefix is not None and i.nat != "outside" and ipaddress.IPv4Address(bytes(p[16:20])) in POOL:
            h = self.hosts.by_ip.get(bytes(p[12:16]))
            if h is not None:
                self.nat64.from_caller(h, bytes(p))
            return
        super().input(i, p, ihl)

    # ---- IPv6: its addresses, neighbour discovery, and NAT64's prefix

    def iface6_up(self, i) -> bool:
        return self.up and not i.shutdown and i.ipv6 is not None and (i.port is None or self.linked(i.port))

    def receive_on(self, i, frame) -> None:
        if len(frame) >= 54 and frame[12:14] == b"\x86\xdd":
            if self.iface6_up(i) and (frame[0:6] == i.mac or frame[0:2] == b"\x33\x33"):
                self.receive_ip6(i, frame)
            return
        super().receive_on(i, frame)

    def receive_ip6(self, i, frame) -> None:
        p = frame[14:]
        if len(p) < 40 or p[0] >> 4 != 6:
            return
        n = struct.unpack("!H", p[4:6])[0]
        if len(p) < 40 + n:
            return
        p = p[: 40 + n]
        i.counters["in_packets"] += 1
        i.counters["in_bytes"] += len(p)
        src, dst = p[8:24], p[24:40]
        mine = dst == i.ipv6.ip.packed
        if p[6] == ICMP6:
            body = p[40:]
            if len(body) < 4 or checksum(body, pseudo6(src, dst, ICMP6, len(body))):
                return
            if self.icmp6(i, frame[6:12], p, body, mine):
                return
        if mine:
            return
        if self.nat64.prefix is not None and dst[:12] == self.nat64.prefix:
            if p[7] <= 1:
                return
            self.nat64.from_net(p[:7] + bytes([p[7] - 1]) + p[8:])

    def icmp6(self, i, smac: bytes, p: bytes, body: bytes, mine: bool) -> bool:
        """Neighbour discovery and echo: True if it's dealt with."""
        kind, src = body[0], p[8:24]
        own = i.ipv6.ip.packed
        if kind in (135, 136):
            if p[7] != 255 or len(body) < 24:
                return True
            target = body[8:24]
            mac = self.nd_option(body[24:], 1 if kind == 135 else 2) or smac
            if kind == 135 and target == own:
                if src != bytes(16):
                    self.nd_learn(i, src, mac)
                    to, to_mac = src, mac
                else:
                    to, to_mac = ipaddress.IPv6Address("ff02::1").packed, b"\x33\x33\0\0\0\x01"
                flags = 0x60000000 if src != bytes(16) else 0x20000000  # solicited, override
                na = struct.pack("!BBHI", 136, 0, 0, flags) + own + bytes([2, 1]) + i.mac
                self.send6_to(i, to_mac, own, to, na)
            elif kind == 136 and ((i, target) in self.nd or (i.name, target) in self.nd_pending):
                self.nd_learn(i, target, mac)
            return True
        if kind == 128 and mine:
            self.send6(own, src, struct.pack("!BBH", 129, 0, 0) + body[4:], ICMP6)
            return True
        return mine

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
        if mac[0] & 1 or (len(self.nd) >= ND_MAX and (i, ip) not in self.nd):
            return
        self.nd[(i, ip)] = (mac, self.now + ND_TIMEOUT)
        waiting = self.nd_pending.pop((i.name, ip), None)
        if waiting:
            for q in waiting[0]:
                self.frame(i, mac, ETH_IP6, q)

    def send6_to(self, i, mac: bytes, src: bytes, dst: bytes, icmp: bytes) -> None:
        """An ICMPv6 message of its own, hop limit 255, to `mac` (ND's)."""
        msg = bytearray(icmp)
        msg[2:4] = struct.pack("!H", checksum(msg, pseudo6(src, dst, ICMP6, len(msg))))
        q = struct.pack("!IHBB16s16s", 0x60000000, len(msg), ICMP6, 255, src, dst) + bytes(msg)
        self.frame(i, mac, ETH_IP6, q)

    def send6(self, src: bytes, dst: bytes, body: bytes, proto: int) -> None:
        if proto == ICMP6:
            msg = bytearray(body)
            msg[2:4] = b"\0\0"
            msg[2:4] = struct.pack("!H", checksum(msg, pseudo6(src, dst, ICMP6, len(msg))))
            body = bytes(msg)
        self.output6(struct.pack("!IHBB16s16s", 0x60000000, len(body), proto, 64, src, dst) + body)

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
        r = self.route6(p[24:40])
        if r is None:
            return
        i, hop = r
        e = self.nd.get((i, hop))
        if e is not None and e[1] > self.now:
            self.frame(i, e[0], ETH_IP6, p)
            return
        key = (i.name, hop)
        w = self.nd_pending.get(key)
        if w is None or self.now - w[1] > ND_WAIT:
            w = self.nd_pending[key] = ([], self.now)
            group = b"\xff\x02" + b"\0" * 9 + b"\x01\xff" + hop[13:]
            ns = struct.pack("!BBHI", 135, 0, 0, 0) + hop + bytes([1, 1]) + i.mac
            self.send6_to(i, b"\x33\x33\xff" + hop[13:], i.ipv6.ip.packed, group, ns)
        if len(w[0]) < ND_PENDING:
            w[0].append(p)


class Nat64Hosts:
    """What nat64.Nat64 takes for its server, on a router: the inside hosts
    (those whose route is out of an inside interface) stand for its
    callers, every one letting in what comes; the access server in front
    of them decides that."""

    def __init__(self, router):
        self.router = router
        self.by_ip = self
        self.hosts = collections.OrderedDict()  # IPv4 address: host

    def get(self, a4: bytes):
        h = self.hosts.get(a4)
        if h is not None:
            self.hosts.move_to_end(a4)
            return h
        r = self.router.route(a4)
        if r is None or r[0].nat != "inside":
            return None
        if len(self.hosts) >= NAT64_HOSTS:
            self.hosts.popitem(last=False)
        h = self.hosts[a4] = types.SimpleNamespace(ip=ipaddress.IPv4Address(a4), user=None, nat64=None)
        return h

    def inbound6(self, user) -> bool:
        return True

    def callers(self) -> list:
        return list(self.hosts.values())

    def to_caller(self, h, packet: bytes) -> None:
        self.router.output(bytearray(packet), 20, None)

    def to_tun(self, packet: bytes) -> None:
        self.router.output6(packet)

    def expire(self) -> None:
        for a4, h in list(self.hosts.items()):
            if h.nat64 is None or not h.nat64.by6:
                del self.hosts[a4]

    def clear(self) -> None:
        self.hosts.clear()


# ------------------------------------------------------------ the access server


class Modem:
    """One of an access server's modems (MICA's, slot/port), on its async
    line (tty, the line's number): idle, or answering a call (its state:
    ringing, a phase of training, or connected)."""

    def __init__(self, slot: int, port: int, tty: int):
        self.slot = slot
        self.port = port
        self.tty = tty
        self.name = "%d/%d" % (slot, port)
        self.server = None
        self.incoming = self.connected = 0
        self.reset()

    def reset(self) -> None:
        self.state = "idle"
        self.call = None
        self.t1 = None
        self.channel = None
        self.training = None
        self.caller = None
        self.since = time.monotonic()


class Caller:
    """A call an access server has answered, and its caller logged in."""

    def __init__(self, server, call, user: str, ip, mac: bytes, m: Modem, pool=None, iface=None, vlan=None):
        self.server = server
        self.call = call
        self.user = user
        self.ip = ip
        self.mac = mac
        # Where it is: the pool its address is of, the interface it's
        # behind (Dialer0, or its VLAN's subinterface), and its VLAN.
        self.pool = pool
        self.iface = iface
        self.vlan = vlan
        self.modem = m
        self.line = m.tty
        self.t1 = m.t1
        self.peer = getattr(call, "peer", "?")
        self.since = self.last = time.monotonic()
        self.in_packets = self.in_bytes = self.out_packets = self.out_bytes = self.drops = 0
        self.connected = True
        isp, tr = server.isp, m.training
        # Each way no faster than it trained at, nor its bandwidth.
        self.rx = modemmod.Pipe(isp.loop, lambda: min(tr.tx, server.rate_of(user) * 8),
                                lambda f: server.from_caller(self, f), isp.latency, paced=isp.paced)
        self.tx = modemmod.Pipe(isp.loop, lambda: min(tr.rx, server.rate_of(user) * 8),
                                lambda f: server.to_caller(self, f), isp.latency, paced=isp.paced)

    def from_call(self, frame: bytes) -> None:
        """A frame the caller sent."""
        if self.connected and not self.rx.send(frame):
            self.drops += 1

    def disconnect(self) -> None:
        """The caller hung up."""
        self.server.remove(self, "hung up")


class AccessServer(Routed):
    """An AS5300: its PRIs' calls, on Dialer0."""

    def __init__(self, isp, id):
        super().__init__(isp, id)
        self.by_ip = {}
        self.by_mac = {}
        n = isp.rack.model(id).modems
        # MICA's carrier cards, in slots 1 and 2, 48 modems each.
        self.modems = [Modem(1 + i // 48, i % 48, i + 1) for i in range(n)]
        for m in self.modems:
            m.server = self

    @property
    def usage(self):
        return self.isp.usage

    def output_for(self, ci):
        return self.to_dialer if ci.kind == "dialer" else None

    @property
    def dialer(self):
        return self.interfaces.get("Dialer0")

    def callers(self) -> list:
        return sorted(self.by_mac.values(), key=lambda c: c.line)

    # ---- the T1s

    def t1_state(self, n: int) -> str:
        """"up", or why T1 `n` isn't."""
        link = self.link_at("T1 %d" % n)
        if link is None:
            return "nothing's plugged into T1 %d" % n
        return "up" if link.up else link.why

    def calls_on(self, n: int) -> int:
        """B channels of T1 `n` in use: calls ringing, training or connected."""
        return sum(1 for m in self.modems if m.call is not None and m.t1 == n)

    def free_modem(self):
        return next((m for m in self.modems if m.call is None), None)

    def interface_up(self, name: str) -> bool:
        ci = self.config.interfaces.get(name)
        if ci is not None and ci.kind == "dchannel":
            n = int(name[len("Serial")])
            return self.up and self.config.pri_ready(n) is None and self.t1_state(n) == "up"
        return super().interface_up(name)

    def pri_up(self, n: int) -> bool:
        return self.up and self.config.pri_ready(n) is None and self.t1_state(n) == "up"

    def can_take(self, n: int) -> bool:
        """Whether a call can come in on T1 `n` now: its PRI's up, and has a
        B channel free, and there's a modem free."""
        return self.pri_up(n) and self.calls_on(n) < B_CHANNELS and self.free_modem() is not None

    # ---- answering

    def rate_of(self, user: str) -> int:
        """A call's bytes a second, each way: its account's bandwidth, or Dialer0's."""
        a = self.config.users.get(user)
        return (a.bandwidth if a is not None and a.bandwidth else self.config.bandwidth) * 125

    def over_quota(self, user: str):
        """Why `user` can't call (its quota's used up), or None."""
        a = self.config.users.get(user)
        if a is None or not a.quota or self.usage.of(user, a.period) < a.quota * MB:
            return None
        end = self.usage.entry(user, a.period)[2]
        return "You've used up your data for this %s. It's back on %s UTC." % (
            PERIOD_NOUN[a.period], time.strftime("%b %d %H:%M", time.gmtime(end)))

    def calls_of(self, user: str) -> int:
        return sum(1 for c in self.by_mac.values() if c.user == user)

    def address_for(self, user: str, pool, gateway):
        """The address a call of `user`'s has, of `pool` (behind interface
        `gateway`): its account's own, if it's the pool's and free, or else
        one of the pool's that's nobody's."""
        cfg = self.config
        a = cfg.users.get(user)
        if a is not None and a.address is not None and a.address in pool.net and a.address.packed not in self.by_ip:
            return a.address
        kept = cfg.reserved() | {pool.default_router}
        if gateway.ip is not None:
            kept.add(gateway.ip.ip)
        for ip in pool.net.hosts():
            if ip.packed not in self.by_ip and ip not in kept:
                return ip
        return None

    async def ring(self, call, t1: int) -> Modem:
        """Takes `call` on a B channel of T1 `t1`'s PRI: the modem that
        answers it, once it's trained, or Refused."""
        m = self.free_modem()
        if m is None:
            raise Refused(BUSY)
        used = {x.channel for x in self.modems if x.call is not None and x.t1 == t1}
        m.call, m.t1, m.state, m.since = call, t1, "ring", time.monotonic()
        m.channel = next(ch for ch in range(B_CHANNELS) if ch not in used)
        m.incoming += 1
        try:
            if not self.config.answers(m.tty):
                await self.isp.sleep(NO_ANSWER)
                raise Refused(NO_CARRIER)
            m.training = tr = modemmod.train(self.isp.telco.line_for(call), getattr(call, "modem", "V.90"), self.isp.rng)
            for state, seconds in tr.phases:
                if m.call is not call or not self.pri_up(t1):
                    raise Refused(NO_CARRIER)
                m.state = state
                await self.isp.sleep(seconds)
            if m.call is not call or not self.pri_up(t1):
                raise Refused(NO_CARRIER)
        except BaseException:
            if m.call is call:
                m.reset()
            raise
        m.state, m.since = "conn", time.monotonic()
        m.connected += 1
        self.console.log("%%ISDN-6-CONNECT: Interface Serial%d:%d is now connected to %s N/A",
                         t1, m.channel, getattr(call, "peer", "?"))
        self.console.log("%%MODEM-5-CONNECT: Modem %s (As%d) connected, %s %d/%d bps, LAPM, V.42bis",
                         m.name, m.tty, tr.modulation, tr.rx, tr.tx)
        return m

    def release(self, m: Modem) -> None:
        """`m` hangs up (its call never logged in, or has ended)."""
        if m.call is None:
            return
        if m.state == "conn":
            self.console.log("%%ISDN-6-DISCONNECT: Interface Serial%d:%d disconnected from %s, call lasted %d seconds",
                             m.t1, m.channel, getattr(m.call, "peer", "?"), int(time.monotonic() - m.since))
        m.reset()

    async def log_in(self, m: Modem) -> Caller:
        """The trained call on `m` logs in (its user name and password: the
        call's): its Caller, or Refused."""
        call = m.call
        if call is None:
            raise Refused(NO_CARRIER)
        account = self.config.users.get(call.user)
        ok = await self.isp.check(account.secret if account else None, call.password)
        if m.call is not call or not self.pri_up(m.t1):
            raise Refused(NO_CARRIER)
        if not ok:
            raise Refused(BAD_LOGIN, True)
        cfg, d = self.config, self.dialer
        if d is None or d.shutdown or d.ip is None:
            raise Refused(NOT_ACCEPTING)
        vlan = account.vlan
        if vlan:
            sub = cfg.vlan_interface(vlan)
            gateway = self.interfaces.get(sub.name) if sub is not None else None
            if gateway is None or not self.iface_up(gateway):
                raise Refused(NOT_ACCEPTING)
            pool = cfg.pool_of(gateway.ip.ip)
        else:
            gateway, pool = d, cfg.pools.get(cfg.peer_pool)
        if pool is None or pool.net is None:
            raise Refused(NOT_ACCEPTING)
        why = self.over_quota(call.user)
        if why is not None:
            raise Refused(why)
        limit = account.sessions or cfg.per_user
        if self.calls_of(call.user) >= limit:
            raise Refused("%s is connected %d times already." % (call.user, limit))
        ip = self.address_for(call.user, pool, gateway)
        if len(self.by_mac) >= cfg.max_calls or ip is None:
            raise Refused(BUSY)
        mac = b"\x02" + secrets.token_bytes(5)
        while mac in self.by_mac:
            mac = b"\x02" + secrets.token_bytes(5)
        c = Caller(self, call, call.user, ip, mac, m, pool, gateway, vlan)
        m.caller = c
        self.by_mac[mac] = c
        self.by_ip[ip.packed] = c
        self.console.log("%%LINK-3-UPDOWN: Interface Async%d, changed state to up", m.tty)
        self.console.log("%%DIALIN-6-USER: As%d is %s (%s), from %s", m.tty, call.user, ip, getattr(call, "peer", "?"))
        return c

    def remove(self, c: Caller, why: str) -> None:
        if not c.connected:
            return
        c.connected = False
        if self.by_mac.get(c.mac) is c:
            del self.by_mac[c.mac]
        if self.by_ip.get(c.ip.packed) is c:
            del self.by_ip[c.ip.packed]
        c.rx.close()
        c.tx.close()
        self.isp.save_usage()
        self.console.log("%%LINK-3-UPDOWN: Interface Async%d, changed state to down (%s, %s: %s)", c.line, c.user, c.ip, why)
        if c.modem.caller is c:
            self.release(c.modem)

    def hang_up(self, c: Caller, reason: str) -> None:
        """Ends `c`'s call, telling it why."""
        if c.connected:
            c.call.hang_up(reason)
            self.remove(c, reason)

    def enforce(self, user: str) -> None:
        why = self.over_quota(user)
        if why is not None:
            for c in self.callers():
                if c.user == user:
                    self.console.log("%%QUOTA-4-EXCEEDED: %s (%s) hung up: quota used up", user, c.ip)
                    self.hang_up(c, why)

    def count(self, c: Caller, n: int) -> None:
        a = self.config.users.get(c.user)
        if a is not None and a.quota and self.usage.add(c.user, a.period, n) >= a.quota * MB:
            self.enforce(c.user)

    def describe(self, c: Caller) -> list:
        a = self.config.users.get(c.user)
        now = time.monotonic()
        quota = "none"
        if a is not None and a.quota:
            quota = "%.1f of %d MB this %s" % (self.usage.of(c.user, a.period) / MB, a.quota, PERIOD_NOUN[a.period])
        return [
            "  User: %s, line As%d, T1 %d, from %s" % (c.user, c.line, c.t1, c.peer),
            "  Modem %s: %s, %d/%d bps, LAPM, V.42bis" % (
                c.modem.name, c.modem.training.modulation, c.modem.training.rx, c.modem.training.tx),
            "  Active time %s, idle %s" % (hms(now - c.since), hms(now - c.last)),
            "  IP address %s, MAC address %s%s" % (c.ip, dotted_mac(c.mac), ", bridged onto VLAN %d" % c.vlan if c.vlan else ""),
            "  Bandwidth %d Kbit/s each way (the modem's: %s), quota %s" % (
                self.rate_of(c.user) // 125, "%.1f/%.1f" % (c.modem.training.rx / 1000, c.modem.training.tx / 1000), quota),
            "  %d packets input, %d bytes; %d packets output, %d bytes; %d dropped" % (
                c.in_packets, c.in_bytes, c.out_packets, c.out_bytes, c.drops),
        ]

    # ---- what it's told

    def reconfigured(self, user=None, removed=False) -> None:
        if user is not None:
            for c in self.callers():
                if c.user == user and removed:
                    self.hang_up(c, REMOVED)
            if not removed:
                self.enforce(user)
            return
        super().reconfigured()
        d = self.dialer
        for c in self.callers():
            if d is None or d.shutdown or self.config.pri_ready(c.t1) is not None:
                self.hang_up(c, NO_CARRIER)
        for m in self.modems:
            if m.call is not None and m.caller is None and self.config.pri_ready(m.t1) is not None:
                m.reset()

    def link(self, port: str, up: bool) -> None:
        super().link(port, up)
        if port.startswith("T1 ") and not up:
            n = int(port[3:])
            for c in self.callers():
                if c.t1 == n:
                    self.hang_up(c, NO_CARRIER)
            for m in self.modems:
                if m.call is not None and m.caller is None and m.t1 == n:
                    m.reset()

    def stop(self) -> None:
        for c in self.callers():
            self.hang_up(c, NO_CARRIER)
        for m in self.modems:
            m.reset()
        super().stop()

    # ---- frames: a caller's, and to callers

    def from_caller(self, c: Caller, frame: bytes) -> None:
        if not c.connected or not self.up:
            return
        c.last = time.monotonic()
        c.in_packets += 1
        c.in_bytes += len(frame)
        d = self.dialer
        if len(frame) < 14 or len(frame) > 14 + MTU or frame[6:12] != c.mac:
            c.drops += 1
            return
        self.count(c, len(frame))
        if not c.connected:
            return
        kind = struct.unpack("!H", frame[12:14])[0]
        if kind == ETH_ARP:
            self.caller_arp(c, frame)
        elif kind == ETH_IP:
            p = frame[14:]
            ihl = net.valid_ip(p)
            if ihl is None:
                c.drops += 1
                return
            if p[9] == UDP and len(p) >= ihl + 8 and p[ihl + 2 : ihl + 4] == b"\0\x43":
                g = c.iface
                reply = dhcp_reply(c.pool, g.address or b"\0" * 4, g.mac, c.ip, c.mac, p[ihl + 8 :])
                if reply is not None:
                    self.deliver(c, reply)
                return
            if p[12:16] != c.ip.packed:
                c.drops += 1
                return
            if c.vlan:
                self.bridge(c.vlan, frame, c)
            else:
                self.receive_ip(d, p)
        elif kind == ETH_IP6 and c.vlan:
            self.bridge(c.vlan, frame, c)
        else:
            c.drops += 1

    def caller_arp(self, c: Caller, frame: bytes) -> None:
        """A routed caller's: only the gateway answers, as callers don't
        see each other. A bridged one's goes onto its VLAN."""
        d, a = self.dialer, frame[14:]
        if len(a) < 28 or a[0:6] != struct.pack("!HHBB", 1, ETH_IP, 6, 4) or a[8:14] != c.mac:
            return
        if a[14:18] not in (c.ip.packed, b"\0\0\0\0"):
            return
        if c.vlan:
            self.bridge(c.vlan, frame, c)
            return
        if a[6:8] != b"\0\1":
            return
        tip = a[24:28]
        gw = c.pool.default_router
        if d is not None and d.ip is not None and tip in (d.address, gw.packed if gw else d.address):
            self.deliver(c, c.mac + d.mac + struct.pack("!H", ETH_ARP) + net.arp(2, d.mac, tip, c.mac, a[14:18]))

    def input(self, i, p: bytearray, ihl: int) -> None:
        d = self.dialer
        dst = bytes(p[16:20])
        if i is d and d.ip is not None:
            if ipaddress.IPv4Address(dst) in d.ip.network and not self.own(dst):
                d.counters["drops"] += 1
                return  # no hairpinning: callers don't reach each other
        a, b = self.by_ip.get(bytes(p[12:16])), self.by_ip.get(dst)
        if a is not None and b is not None and (a.vlan is None or a.vlan != b.vlan):
            i.counters["drops"] += 1
            return  # nor through another router, or a VLAN of theirs
        super().input(i, p, ihl)

    # ---- callers bridged onto VLANs

    def vlan_callers(self, vlan: int) -> list:
        return [c for c in self.by_mac.values() if c.vlan == vlan]

    def bridge(self, vlan: int, frame: bytes, came=None) -> None:
        """`frame` (untagged), from caller `came`, on VLAN `vlan`'s segment
        here: to its other callers, to this access server's own interface
        on it, and out of the subinterface's port (to the switch)."""
        dst = frame[0:6]
        group = dst[0] & 1
        for o in self.vlan_callers(vlan):
            if o is not came and (group or o.mac == dst):
                self.to_vlan_caller(o, frame)
                if not group:
                    return
        sub = self.config.vlan_interface(vlan)
        i = self.interfaces.get(sub.name) if sub is not None else None
        if i is None or not self.iface_up(i):
            return
        if group or dst == i.mac:
            net.Router.receive_on(self, i, frame)
            if not group:
                return
        i.counters["out_packets"] += 1
        i.counters["out_bytes"] += len(frame)
        self.send(i.port, net.tag(frame, vlan) if not i.native else frame)

    def to_vlan_caller(self, c: Caller, frame: bytes) -> None:
        if frame[12:14] == b"\x08\x00" and len(frame) >= 34 and frame[26] == 100 and frame[27] & 0xC0 == 64:
            a = self.config.users.get(c.user)
            if a is None or not a.inbound6:
                c.drops += 1
                return  # from IPv6, through NAT64: only for those who let it in
        self.deliver(c, frame)

    def receive(self, port, frame) -> None:
        u = net.untag(frame)
        if u is None:
            return
        vid, f = u
        i = self.interface_of(port, vid)
        if i is None:
            return
        if i.vlan is not None and self.iface_up(i):
            dst = f[0:6]
            group = dst[0] & 1
            for o in self.vlan_callers(i.vlan):
                if group or o.mac == dst:
                    self.to_vlan_caller(o, f)
                    if not group:
                        return
        self.receive_on(i, f)

    def frame(self, i, dst_mac: bytes, kind: int, payload: bytes) -> None:
        if i.vlan is not None:
            f = dst_mac + i.mac + struct.pack("!H", kind) + payload
            group = dst_mac[0] & 1
            for o in self.vlan_callers(i.vlan):
                if group or o.mac == dst_mac:
                    self.to_vlan_caller(o, f)
                    if not group:
                        i.counters["out_packets"] += 1
                        i.counters["out_bytes"] += len(f)
                        return
        super().frame(i, dst_mac, kind, payload)

    def to_dialer(self, p: bytes, hop: bytes) -> None:
        c = self.by_ip.get(p[16:20])
        if c is None:
            return
        if p[12] == 100 and p[13] & 0xC0 == 64:
            a = self.config.users.get(c.user)
            if a is None or not a.inbound6:
                c.drops += 1
                return  # from IPv6, through NAT64: only for those who let it in
        self.deliver(c, c.mac + self.dialer.mac + struct.pack("!H", ETH_IP) + p)

    def deliver(self, c: Caller, frame: bytes) -> None:
        if not c.connected or not c.tx.send(frame):
            c.drops += 1

    def to_caller(self, c: Caller, frame: bytes) -> None:
        """`frame` reaches the caller, at the modem's pace."""
        if not c.connected:
            return
        if c.call.send(frame) is False:
            c.drops += 1
            return
        c.out_packets += 1
        c.out_bytes += len(frame)
        self.count(c, len(frame))


# ------------------------------------------------------------ the Catalyst


class Svi(Telnet, net.Router):
    """A Catalyst's own addresses, on its VLAN interfaces: a host on each
    of those VLANs (its port, inside the switch, is the interface's
    name)."""

    def __init__(self, switch, mac: bytes):
        net.Router.__init__(self, switch.net, switch.id)
        self.switch = switch
        self.mac = mac
        self.init_telnet()

    @property
    def console(self):
        return self.switch.console

    def sync(self, cfg) -> None:
        names = [n for n, i in cfg.interfaces.items() if i.kind == "vlan"]
        for n in list(self.interfaces):
            if n not in names:
                del self.interfaces[n]
        for n in names:
            ci = cfg.interfaces[n]
            ni = self.interfaces.get(n) or self.add_interface(net.Interface(n, n, self.mac))
            ni.ip, ni.shutdown = ci.ip, ci.shutdown

    def linked(self, port: str) -> bool:
        return self.switch.svi_up(port)

    def send(self, port: str, frame: bytes) -> None:
        if self.up and self.switch.up:
            self.net.loop.call_soon(self.switch.receive_if_up, port, frame)


def svi_vlan(port: str):
    """The VLAN a VLAN interface's port is (Vlan10: 10), or None."""
    return int(port[4:]) if port.startswith("Vlan") and port[4:].isdigit() else None


class Switch(Managed, net.Bridge):
    """A Catalyst 2950: a learning bridge for each of its VLANs, across the
    ports that carry it and its VLAN interface's."""

    def __init__(self, isp, id):
        self.physical = [p.name for p in isp.rack.model(id).ports if p.family == "ethernet"]
        net.Bridge.__init__(self, isp.net, id, self.physical)
        self.isp = isp
        self.base_mac = net.device_mac(id, len(self.physical))
        self.svi = Svi(self, self.base_mac)

    @property
    def ports(self):
        if self.console is None:
            return self.physical
        return self.physical + [n for n, i in self.config.interfaces.items() if i.kind == "vlan"]

    @ports.setter
    def ports(self, value):
        pass

    def apply(self) -> None:
        cfg = self.config
        self.svi.sync(cfg)
        self.svi.routes = [(ANY, cfg.gateway, None)] if cfg.gateway is not None else []
        self.push_ports()

    def start(self) -> None:
        net.Bridge.start(self)
        self.svi.start()

    def stop(self) -> None:
        net.Bridge.stop(self)
        self.svi.stop()
        self.svi.tcp.clear()
        self.halt()

    # ---- what its ports carry

    def trunking(self, port: str) -> bool:
        """Whether `port` is a trunk: configured as one, or a dynamic port
        that DTP makes one with the switch at the other end."""
        ci = self.config.interfaces.get(port)
        if ci is None or ci.kind != "ethernet" or ci.mode == "access":
            return False
        if ci.mode == "trunk":
            return True
        far = self.net.peer.get((self.id, port))
        if far is None:
            return False
        fb = self.net.behaviour(far[0][0])
        if not isinstance(fb, Switch) or not fb.up:
            return False
        fc = fb.config.interfaces.get(far[0][1])
        if fc is None or fc.shutdown or fc.nonegotiate or fc.mode == "access":
            return False
        if ci.mode == "dynamic desirable":
            return True
        return fc.mode in ("trunk", "dynamic desirable")

    def trunk_vlans(self, port: str) -> list:
        """The VLANs a trunk carries: those it allows that the switch has."""
        ci = self.config.interfaces[port]
        return [v for v in self.config.vlan_names() if ci.allowed is None or v in ci.allowed]

    def carries(self, port: str):
        cfg = self.config
        v = svi_vlan(port)
        if v is not None:
            return (v, ()) if port in cfg.interfaces and cfg.has_vlan(v) else None
        ci = cfg.interfaces.get(port)
        if ci is None or ci.shutdown:
            return None
        if self.trunking(port):
            vlans = self.trunk_vlans(port)
            return (ci.native_vlan if ci.native_vlan in vlans else None), frozenset(vlans)
        return (ci.access_vlan, ()) if cfg.has_vlan(ci.access_vlan) else None

    def carries_vlan(self, port: str, vlan: int) -> bool:
        c = self.carries(port)
        return c is not None and (vlan == c[0] or vlan in c[1])

    def forwards(self, port: str, vlan: int) -> bool:
        if svi_vlan(port) is not None:
            return True
        return (self.id, port, vlan) not in self.isp.spanning_tree().blocked

    def svi_up(self, port: str) -> bool:
        """A VLAN interface's line protocol: its VLAN is there, and a port
        that's up forwards it."""
        v = svi_vlan(port)
        ci = self.config.interfaces.get(port)
        if not self.up or v is None or ci is None or ci.shutdown or not self.config.has_vlan(v):
            return False
        return any(self.linked(p) and self.carries_vlan(p, v) and self.forwards(p, v) for p in self.physical)

    def linked(self, port: str) -> bool:
        if svi_vlan(port) is not None:
            ci = self.config.interfaces.get(port)
            return ci is not None and not ci.shutdown
        return net.Bridge.linked(self, port)

    def send(self, port: str, frame: bytes) -> None:
        if svi_vlan(port) is not None:
            if self.up:
                self.net.loop.call_soon(self.svi.receive_if_up, port, frame)
            return
        net.Bridge.send(self, port, frame)

    def interface_up(self, name: str) -> bool:
        ci = self.config.interfaces.get(name)
        if ci is None or ci.shutdown or not self.up:
            return False
        if ci.kind == "vlan":
            return self.svi_up(name)
        return ci.port is None or self.linked(ci.port)

    # ---- what its console shows

    def mac_rows(self) -> list:
        now = self.now
        return sorted(
            (vlan, mac, port) for (vlan, mac), (port, t) in self.macs.items()
            if svi_vlan(port) is None and now - t < net.MAC_AGING
        )

    def spanning_tree(self) -> dict:
        return self.isp.spanning_tree().trees.get(self.id, {})

    def arp_rows(self) -> list:
        return Routed.arp_rows(self.svi)

    def counters(self, name: str):
        i = self.svi.interfaces.get(name)
        return i.counters if i is not None else None

    def tick(self, now: float) -> None:
        self.svi.tcp.tick(now)


class SpanningTree:
    """802.1D's outcome, for each VLAN, across the rack's switches: the
    root (the lowest bridge ID: priority plus the VLAN, then the MAC), each
    switch's root port (the cheapest path to it: 19 a port at 100 Mb/s,
    100 at 10), the designated port of each link between switches (the
    cheaper side's, then the lower bridge ID's and port's), and the other
    ports between switches blocked. `blocked` has (switch, port, vlan);
    `trees` what each switch's console shows: {switch: {vlan: ...}}."""

    def __init__(self, switches: dict, net_):
        self.blocked = set()
        self.trees = {}
        vlans = set()
        for b in switches.values():
            vlans |= set(b.config.vlan_names())
        for v in sorted(vlans):
            self.vlan(v, {id: b for id, b in switches.items() if b.config.has_vlan(v)}, net_)

    @staticmethod
    def port_id(b, port: str) -> int:
        return b.physical.index(port) + 1

    def vlan(self, v: int, members: dict, net_) -> None:
        bid = {id: (b.config.stp_priority.get(v, devices.STP_PRIORITY) + v, b.base_mac) for id, b in members.items()}
        edges = {}  # (switch, port): (far switch, far port, cost)
        ports = {id: [] for id in members}  # the ports that carry v and are up
        for id, b in members.items():
            for p in b.physical:
                if not b.linked(p) or not b.carries_vlan(p, v):
                    continue
                link = b.link_at(p)
                cost = 100 if link is not None and link.speed == 10 else 19
                ports[id].append((p, cost))
                far = net_.peer.get((id, p))
                if far is None:
                    continue
                fid, fport = far[0]
                fb = members.get(fid)
                if fb is not None and fb.linked(fport) and fb.carries_vlan(fport, v):
                    edges[(id, p)] = (fid, fport, cost)
        if not members:
            return
        root = min(members, key=lambda id: bid[id])
        # Dijkstra's, on (cost, the bridge ID it came from) as 802.1D compares.
        dist = {root: 0}
        todo = [root]
        while todo:
            todo.sort(key=lambda id: (dist[id], bid[id]))
            a = todo.pop(0)
            for (id, p), (fid, fport, cost) in edges.items():
                if fid != a:
                    continue
                d = dist[a] + cost
                if id not in dist or d < dist[id]:
                    dist[id] = d
                    todo.append(id)
        root_port = {}
        for id in members:
            if id == root or id not in dist:
                continue
            best = None
            for p, cost in ports[id]:
                e = edges.get((id, p))
                if e is None or e[0] not in dist:
                    continue
                fid, fport, _ = e
                key = (dist[fid] + cost, bid[fid], self.port_id(members[fid], fport), self.port_id(members[id], p))
                if best is None or key < best[0]:
                    best = (key, p)
            if best is not None:
                root_port[id] = best[1]
        for id, b in members.items():
            rows = []
            for p, cost in ports[id]:
                e = edges.get((id, p))
                if root_port.get(id) == p:
                    role = "Root"
                elif e is None:
                    role = "Desg"
                else:
                    fid, fport, _ = e
                    mine = (dist.get(id, 1 << 30), bid[id], self.port_id(b, p))
                    theirs = (dist.get(fid, 1 << 30), bid[fid], self.port_id(members[fid], fport))
                    role = "Desg" if mine < theirs else "Altn"
                if role == "Altn":
                    self.blocked.add((id, p, v))
                rows.append((p, role, cost, self.port_id(b, p)))
            rp = root_port.get(id)
            self.trees.setdefault(id, {})[v] = {
                "root": bid[root if id in dist else id],
                "bridge": bid[id],
                "cost": dist.get(id, 0),
                "root_port": rp and devices.short_name(rp),
                "root_port_id": self.port_id(b, rp) if rp else 0,
                "ports": rows,
            }


# ------------------------------------------------------------ the terminal server


class Tty:
    """A terminal server's async line, at work: what holds it (a
    connection's lines.Terminal, or an exec that started on it), and how
    often it's been connected to."""

    def __init__(self, n: int):
        self.n = n
        self.holder = None
        self.exec = False
        self.uses = 0


class Listeners(dict):
    """A terminal server's TCP ports: Telnet's, and reverse Telnet's to
    each line (2000 + N), which are there only while the line can take a
    connection; otherwise a connection is refused (RST)."""

    def __init__(self, ts):
        super().__init__({23: ts.telnet})
        self.ts = ts

    def tty(self, port):
        n = port - devices.REVERSE_BASE if isinstance(port, int) else None
        return n if n in self.ts.ttys else None

    def __contains__(self, port):
        if dict.__contains__(self, port):
            return True
        n = self.tty(port)
        return n is not None and self.ts.available(n, "telnet")

    def get(self, port, default=None):
        if dict.__contains__(self, port):
            return dict.get(self, port)
        n = self.tty(port)
        if n is None:
            return default
        return lambda reader, writer: self.ts.reverse(n, reader, writer)


class TerminalServer(Routed):
    """A 2511: its lines go to consoles, by rollover cables, and are
    reached by Telnet to its address at 2000 + the line's number (reverse
    Telnet), or from its own exec by a host's name (ip host) or `telnet`,
    with IOS's escape (Ctrl+^ x) to suspend a connection, and `resume`,
    `disconnect` and `show sessions`. A line whose exec is on starts one
    when its device sends anything, and is busy with it until it's
    cleared: lines to consoles want `no exec`."""

    def __init__(self, isp, id):
        super().__init__(isp, id)
        n = sum(1 for p in isp.rack.model(id).ports if p.name.startswith("Line "))
        self.ttys = {i: Tty(i) for i in range(1, n + 1)}
        self.tcp.listeners = Listeners(self)

    def available(self, n: int, transport: str) -> bool:
        """Whether line `n` takes a connection (over `transport`: telnet,
        or local, from its own exec)."""
        c, t = self.config.ttys[n], self.ttys[n]
        if not self.up or t.holder is not None or t.exec:
            return False
        return transport == "local" or c.transport in ("telnet", "all")

    def serial_heard(self, port: str, data: bytes, speed: int) -> None:
        """What the far end of line `port`'s cable sent, at `speed`."""
        if not self.up or not port.startswith("Line "):
            return
        n = int(port.split()[1])
        c, t = self.config.ttys[n], self.ttys[n]
        data = lines.garble(data, speed, c.speed)
        if t.holder is not None:
            t.holder.heard(data)
        elif c.exec:
            t.exec = True  # an exec starts on the line, and holds it

    def tty_send(self, n: int, data: bytes) -> None:
        """Out of line `n`, down its cable."""
        link = self.isp.rack.link_from((self.id, "Line %d" % n), self.isp.clock())
        if not self.up or link is None or not link.up or link.b is None:
            return
        far = self.isp.net.behaviour(link.b[0])
        speed = self.config.ttys[n].speed
        if link.b[1] == "Console" and getattr(far, "con_line", None) is not None:
            far.con_line.heard(data, speed)
        elif hasattr(far, "serial_heard"):
            far.serial_heard(link.b[1], data, speed)

    def clear_tty(self, n: int) -> bool:
        """`clear line N`: whatever holds it goes. Whether anything did."""
        t = self.ttys[n]
        if t.holder is None and not t.exec:
            return False
        if t.holder is not None:
            t.holder.close()
        t.holder, t.exec = None, False
        return True

    def stop(self) -> None:
        for n in self.ttys:
            self.clear_tty(n)
        super().stop()

    async def tty_login(self, n: int, s) -> bool:
        """Line `n`'s login, if it has one, on session `s`'s connection."""
        c = self.config.ttys[n]
        if not c.login:
            return True
        if c.login == "line" and not c.password:
            s.write(lines.NO_PASSWORD)
            return False
        s.out()
        s.out("User Access Verification")
        s.out()
        if c.login == "local":
            return await asyncio.wait_for(s.login(), LOGIN_DEADLINE) is not None
        for _ in range(3):
            p = await s.read_line("Password: ", False, LOGIN_WAIT)
            if await self.isp.check(c.password, p):
                return True
        s.out("% Bad passwords")
        return False

    async def reverse(self, n: int, reader, writer) -> None:
        """A Telnet connection to 2000 + `n`: put through to line `n`."""
        t = self.ttys[n]
        if not self.available(n, "telnet"):
            writer.close()
            return
        peer = (writer.get_extra_info("peername") or ("?",))[0]
        term = lines.Terminal(writer, name=self.config.hostname, owned=True)
        t.holder = term
        t.uses += 1
        try:
            s = ios.Session(self.console, reader, writer, peer, devices.REVERSE_BASE + n, -1)
            if await self.tty_login(n, s):
                await lines.relay(reader, writer, term, lambda d: self.tty_send(n, d), escape=False)
        except (EOFError, asyncio.TimeoutError, ConnectionError, OSError):
            pass
        finally:
            if t.holder is term:
                t.holder = None
            term.closed = True
            writer.close()

    # ---- connections from its own exec

    def own_address(self, ip) -> bool:
        return any(i.ip is not None and i.ip.ip == ip for i in self.config.interfaces.values())

    async def open_connection(self, sh, host: str, port) -> None:
        """`telnet HOST [PORT]`, or a host's name: to one of its own lines."""
        cfg = self.config
        if host in cfg.hosts:
            hport, ip = cfg.hosts[host]
            port = port or hport
        else:
            try:
                ip = ipaddress.IPv4Address(host)
            except ValueError:
                sh.out('Translating "%s"' % host)
                sh.out("% Unknown command or computer name, or unable to find computer address")
                return
            port = port or 23
        sh.out("Trying %s (%s, %d)... " % (host, ip, port) if host in cfg.hosts else "Trying %s, %d ... " % (ip, port))
        n = port - devices.REVERSE_BASE
        if not self.own_address(ip) or n not in self.ttys:
            sh.out("% Telnet to other hosts isn't there yet: only to this one's lines.")
            return
        if not self.available(n, "local"):
            sh.out("% Connection refused by remote host")
            return
        sh.out("Open")
        t = self.ttys[n]
        term = lines.Terminal(sh.writer, name=host, address=str(ip))
        term.tty = n
        t.holder = term
        t.uses += 1
        if not hasattr(sh, "conns"):
            sh.conns = []
            sh.cleanups = getattr(sh, "cleanups", [])
            sh.cleanups.append(lambda: self.release_all(sh))
        sh.conns.append(term)
        try:
            ok = await self.tty_login(n, sh)
        except asyncio.TimeoutError:
            ok = False
        if not ok:
            self.release(sh, term)
            return
        await self.run_connection(sh, term)

    async def run_connection(self, sh, term) -> None:
        how = await lines.relay(sh.reader, sh.writer, term, lambda d: self.tty_send(term.tty, d))
        if how == "escape":
            sh.out()
            return
        self.release(sh, term)
        if how == "eof":
            raise EOFError

    def live_conns(self, sh) -> list:
        sh.conns = [c for c in getattr(sh, "conns", []) if not c.closed]
        return sh.conns

    def pick(self, sh, n):
        conns = self.live_conns(sh)
        if not conns:
            sh.out("% No connections open")
            return None
        if n is None:
            return conns[-1]
        if not 1 <= n <= len(conns):
            sh.out("% No connection %d" % n)
            return None
        return conns[n - 1]

    async def resume(self, sh, n) -> None:
        term = self.pick(sh, n)
        if term is None:
            return
        sh.conns.remove(term)
        sh.conns.append(term)
        sh.out("[Resuming connection %d to %s ... ]" % (len(sh.conns), term.name))
        sh.out()
        await self.run_connection(sh, term)

    def disconnect(self, sh, n) -> None:
        term = self.pick(sh, n)
        if term is None:
            return
        sh.out("Closing connection to %s [confirm]" % term.name)
        self.release(sh, term)

    def release(self, sh, term) -> None:
        term.closed = True
        t = self.ttys.get(getattr(term, "tty", None))
        if t is not None and t.holder is term:
            t.holder = None
        if term in getattr(sh, "conns", []):
            sh.conns.remove(term)

    def release_all(self, sh) -> None:
        for term in list(getattr(sh, "conns", [])):
            self.release(sh, term)


KINDS = {"access-server": AccessServer, "router": Router, "switch": Switch, "terminal-server": TerminalServer}


# ------------------------------------------------------------ the telephone company


class Telco:
    """inf-eth0 itself, as its console's commands see it (the rack, and
    `connect`), and as callers do: it puts calls through to the demarc."""

    fail_delay = FAIL_DELAY

    def __init__(self, isp):
        self.isp = isp
        self.booted = time.time()
        self.failures = Failures()
        # Told the IPv6 prefix routed into the uplink when it changes (the
        # daemon routes it).
        self.on_prefix6 = None

    def reconfigured(self, user=None, removed=False) -> None:
        if user is None and self.on_prefix6 is not None:
            self.on_prefix6(self.isp.telco_console.config.prefix6)

    def rack_text(self) -> str:
        return self.isp.rack.show(self.isp.clock())

    def trunks(self) -> list:
        """The access servers on the demarc's T1s whose links are up: (its
        behaviour, which of its T1s)."""
        out = []
        now = self.isp.clock()
        for n in range(1, rackmod.DEMARC_T1S + 1):
            link = self.isp.rack.link_from(("demarc", "T1 %d" % n), now)
            if link is None or not link.up or link.b is None:
                continue
            b = self.isp.net.behaviour(link.b[0])
            if isinstance(b, AccessServer) and b.up:
                out.append((b, int(link.b[1].split()[1])))
        return out

    def line_for(self, call) -> modemmod.Line:
        """The telephone line `call` comes in on."""
        return modemmod.random_line(self.isp.rng)

    async def place(self, call):
        """Puts `call` through: the Modem that answers it, trained, or
        Refused (NO CARRIER where nothing answers, busy where everything
        that would is busy)."""
        if self.failures.blocked(call.peer):
            raise Refused(BLOCKED)
        trunks = self.trunks()
        for server, t1 in trunks:
            if server.can_take(t1):
                break
        else:
            raise Refused(BUSY if any(s.pri_up(t) for s, t in trunks) else NO_CARRIER)
        return await server.ring(call, t1)

    async def log_in(self, m):
        """The call on `m` logs in: its Caller, or Refused (and `m` hangs up)."""
        call, server = m.call, m.server
        try:
            return await server.log_in(m)
        except BaseException as e:
            if m.call is call:
                server.release(m)
            if isinstance(e, Refused) and e.login_failed and call is not None:
                self.failures.failed(call.peer)
                if self.failures.blocked(call.peer):
                    log.info("%%SEC_LOGIN-1-QUIET_MODE_ON: Dial-in logins from %s refused for a while", call.peer)
                await asyncio.sleep(self.fail_delay)
            raise

    async def connect_console(self, sh, name: str) -> None:
        """`connect DEVICE`: a terminal at 9600 plugged into the device's
        console port, at the rack, until Ctrl+^ x (or the connection ends)."""
        try:
            id = self.isp.rack.device(name)
        except rackmod.RackError as e:
            sh.out("%% %s" % e)
            return
        b = self.isp.net.behaviour(id)
        line = getattr(b, "con_line", None)
        if line is None:
            sh.out("%% %s has no console port." % id)
            return
        sh.out("Trying %s's console ... Open" % id)
        sh.out()
        await sh.writer.drain()
        line = b.con_line
        term = lines.Terminal(sh.writer, name=id)
        line.taps.append(term)
        try:
            how = await lines.relay(sh.reader, sh.writer, term, lambda data: line.heard(data, lines.DEFAULT_SPEED))
        finally:
            line.taps.remove(term)
        if how == "eof":
            raise EOFError
        sh.out()


# ------------------------------------------------------------ the whole


class Isp:
    """The rack (rack.json in `directory`), its network, and its devices
    at work: their configurations' files are devices/ID there, inf-eth0's
    own `telco_path`. `wire` is the uplink's far side (the server's tap),
    `clock` the time (time.time), `checker` the executor passwords are
    checked in (None: asyncio's default)."""

    def __init__(self, directory: str, loop, wire=None, clock=time.time, usage=None, telco_path=None, checker=None):
        self.dir = directory
        self.loop = loop
        self.clock = clock
        # How calls' time passes (training, ringing), how lines are drawn,
        # and whether callers' bytes are paced (as modems would) and delayed.
        self.sleep = asyncio.sleep
        self.rng = random.Random()
        self.paced = True
        self.latency = modemmod.LATENCY
        self.rack_path = os.path.join(directory, "rack.json")
        self.rack = rackmod.Rack.load(self.rack_path)
        self.net = net.Net(self.rack, loop, clock)
        self.stp_generation, self.stp = None, None
        self.usage = usage if usage is not None else Usage(os.path.join(directory, "usage.json"))
        self.checker = checker
        self.checks = 0
        self.uplink = net.Uplink(self.net, "uplink", wire)
        self.net.attach("uplink", self.uplink)
        self.telco = Telco(self)
        self.telco_console = devices.console_for(
            "", TelcoConfig(), telco_path or os.path.join(directory, "startup-config"), self.telco)
        self.consoles = {}
        # The power-on (rack's `since`) each device's running configuration
        # is from.
        self.loaded = {}
        self.sync()

    def config_path(self, id: str) -> str:
        return os.path.join(self.dir, "devices", id)

    def reload_rack(self) -> None:
        """Takes in rack.json as it is now (changed by `inf-eth0d.py rack`)."""
        self.rack = rackmod.Rack.load(self.rack_path)
        self.net.rack = self.rack
        self.sync()

    def save_rack(self) -> None:
        self.rack.save(self.rack_path)

    def sync(self) -> None:
        """A behaviour and console for each device that has them, as the
        rack is now."""
        for id in list(self.consoles):
            if id not in self.rack.devices:
                del self.consoles[id]
                self.loaded.pop(id, None)
        for id, d in self.rack.devices.items():
            if id in self.consoles:
                continue
            cls = KINDS.get(self.rack.model(id).kind)
            if cls is None:
                continue
            b = cls(self, id)
            b.console = devices.console_for(id, config_for(d["model"], id), self.config_path(id), b)
            b.con_line = lines.ConsoleLine(b)
            self.consoles[id] = b.console
            self.net.attach(id, b)

    async def boot(self, id: str, since: float) -> None:
        """`id` has come up: its running configuration is its startup one."""
        b, con = self.net.behaviour(id), self.consoles[id]
        self.loaded[id] = since
        con.config = config_for(self.rack.devices[id]["model"], id)
        con.started = time.time()
        # Read as a whole, then done: not a command at a time.
        con.device = None
        try:
            await con.load()
        finally:
            con.device = b
        b.apply()
        b.con_line.tick(self.clock())
        con.log("%SYS-5-RESTART: System restarted --")

    async def refresh(self) -> None:
        """Boots what's come up, and takes in the links as they are."""
        self.sync()
        now = self.clock()
        for id in list(self.consoles):
            since = self.rack.devices[id]["since"]
            if since is not None and self.rack.state(id, now) == "up" and self.loaded.get(id) != since:
                await self.boot(id, since)
        self.net.refresh()

    async def tick(self) -> None:
        await self.refresh()
        now = self.clock()
        for b in list(self.net.devices.values()):
            if isinstance(b, Managed):
                b.tick(now)
                if b.con_line is not None:
                    b.con_line.tick(now)

    async def run(self) -> None:
        n = 0
        while True:
            await self.tick()
            n += 1
            if n % int(30 / TICK) == 0:
                self.save_usage()
            await asyncio.sleep(TICK)

    async def check(self, secret, password: str) -> bool:
        """Whether `password` is `secret`'s, checked in another thread (so
        a flood of calls doesn't hold the consoles up)."""
        if self.checks >= CHECKS_MAX:
            raise Refused(BUSY)
        self.checks += 1
        try:
            return await asyncio.get_running_loop().run_in_executor(self.checker, check_password, secret, password)
        finally:
            self.checks -= 1

    def save_usage(self) -> None:
        names = set()
        for con in self.consoles.values():
            if isinstance(con.config, AccessServerConfig):
                names |= set(con.config.users)
        try:
            self.usage.save(names or None)
        except OSError as e:
            log.warning("%s: %s", self.usage.path, e)

    def spanning_tree(self) -> SpanningTree:
        """The switches' spanning trees, as the rack is now."""
        if self.stp_generation != self.net.generation:
            self.stp_generation = self.net.generation
            self.stp = SpanningTree({
                id: b for id, b in self.net.devices.items()
                if isinstance(b, Switch) and b.up and b.console is not None
            }, self.net)
        return self.stp

    def place(self, call):
        return self.telco.place(call)

    def log_in(self, m):
        return self.telco.log_in(m)

    def release(self, m) -> None:
        if m.server is not None:
            m.server.release(m)
