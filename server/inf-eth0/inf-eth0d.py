#!/usr/bin/env python3
"""inf-eth0: the access server TypeScriptOS's web version dials
(kernel/src/net/dialup.ts).

A caller opens a WebSocket (nginx passes /inf-eth0 here), sends its user
name and password as JSON, and, once they're taken, Ethernet frames, a
binary message each. Every caller is on the tap device inf-eth0, whose
address (10.64.0.1/24) is their gateway; the kernel routes them out, NATed
(firewall.sh). Callers don't see each other's frames: what comes from the
tap goes to the caller its destination MAC (an ARP request: its target
address) is, and nothing else; a caller's frames go out only with its own
MAC and address. DHCP is answered here, from the caller's address, which
is chosen when it connects: its account's own, if it has one and it's
free, or any other that isn't anybody's.

Callers have IPv4 alone, but where the configuration has a NAT64 prefix
each one's address is an IPv6 address too, which what's let in reaches
(nat64.py; the tun inf-eth0-64 has the prefix's route). An account may
also have ports of the server's IPv4 address forwarded to its own address
(an iptables chain of DNATs this keeps as the configuration says).

The accounts, limits and the rest are a configuration of IOS's kind
(console.py), kept in /etc/inf-eth0/startup-config (INF_ETH0_CONFIG
instead), and changed from its console: `telnet 10.64.0.1` while dialed
in, or `telnet 127.0.0.1 2323` on the server. SIGHUP reads the startup
configuration again.

Only the standard library. Run as root (the tap). `inf-eth0d.py passwd
NAME [LEVEL]` sets a password (asked for) in the startup configuration,
and a privilege level (15: administers the server); `inf-eth0d.py remove
NAME` takes an account away; `list` lists them. SIGHUP then, if the
server's running. `inf-eth0d.py rack ...` changes the ISP's rack, as a
model (rack.py), which the server doesn't use yet.
"""

import asyncio
import base64
import concurrent.futures
import fcntl
import getpass
import hashlib
import ipaddress
import json
import logging
import os
import re
import secrets
import signal
import socket
import struct
import subprocess
import sys
import time

from console import MB, PERIOD_NOUN, Account, Config, Console, Failures, Usage, hash_password, check_password, listening
from nat64 import Nat64
import rack

LISTEN = ("127.0.0.1", 8601)
TAP = "inf-eth0"
# IPv6 to and from callers' addresses (NAT64), and the nat table's chain of
# forwarded ports (firewall.sh makes it).
TUN6 = "inf-eth0-64"
DNAT_CHAIN = "INF-ETH0-DNAT"
NET = ipaddress.ip_network("10.64.0.0/24")
GATEWAY = ipaddress.ip_address("10.64.0.1")
CONFIG = os.environ.get("INF_ETH0_CONFIG", "/etc/inf-eth0/startup-config")
# What accounts with quotas have used, next to it, and the rack.
USAGE = os.path.join(os.path.dirname(CONFIG), "usage.json")
RACK = os.environ.get("INF_ETH0_RACK", os.path.join(os.path.dirname(CONFIG), "rack.json"))
# The console's Telnet: callers', and the server's own.
CONSOLE = [(str(GATEWAY), 23), ("127.0.0.1", 2323)]
MTU = 1500
# Each caller's frames' burst (the rate is the configuration's bandwidth).
BURST = 256 * 1024
# Before the user name and password, and between pings (s).
LOGIN_TIMEOUT = 20
PING = 30
# Dial-in passwords are checked by threads of their own, so a flood of
# logins doesn't hold up the console's; past this many waiting, callers
# are told the lines are busy, unchecked.
CHECKERS = 2
CHECKS_MAX = 8
# What may wait to be sent to a caller (bytes): frames past it are dropped,
# and a caller that's sent something with it full is hung up.
SEND_BUFFER = 4 << 20

ETH_IP = 0x0800
ETH_ARP = 0x0806
BROADCAST = b"\xff" * 6

log = logging.getLogger("inf-eth0")

# ------------------------------------------------------------ the tap

TUNSETIFF = 0x400454CA
IFF_TUN = 0x0001
IFF_TAP = 0x0002
IFF_NO_PI = 0x1000


def open_tap() -> int:
    fd = os.open("/dev/net/tun", os.O_RDWR | os.O_NONBLOCK)
    fcntl.ioctl(fd, TUNSETIFF, struct.pack("16sH", TAP.encode(), IFF_TAP | IFF_NO_PI))
    # No IPv6 there (where there's IPv6 at all).
    try:
        with open("/proc/sys/net/ipv6/conf/%s/disable_ipv6" % TAP, "w") as f:
            f.write("1")
    except OSError:
        pass
    for cmd in (
        ["ip", "link", "set", TAP, "mtu", str(MTU)],
        ["ip", "addr", "replace", "%s/%d" % (GATEWAY, NET.prefixlen), "dev", TAP],
        ["ip", "link", "set", TAP, "up"],
    ):
        subprocess.run(cmd, check=True)
    return fd


def open_tun():
    """The tun IPv6 to callers' addresses is routed to (None: there's no IPv6)."""
    if not os.path.exists("/proc/sys/net/ipv6"):
        return None
    fd = os.open("/dev/net/tun", os.O_RDWR | os.O_NONBLOCK)
    fcntl.ioctl(fd, TUNSETIFF, struct.pack("16sH", TUN6.encode(), IFF_TUN | IFF_NO_PI))
    sysctl("net/ipv6/conf/%s/disable_ipv6" % TUN6, "0")
    for cmd in (
        ["ip", "link", "set", TUN6, "mtu", "1500"],
        ["ip", "link", "set", TUN6, "up"],
    ):
        subprocess.run(cmd, check=True)
    return fd


def sysctl(name: str, value=None):
    """/proc/sys/`name`, after it's set to `value` if that's given (None: it isn't there)."""
    path = "/proc/sys/" + name
    try:
        if value is not None:
            with open(path, "w") as f:
                f.write(value)
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


def default_dev(family: str):
    """The interface IPv4's (-4) or IPv6's (-6) default route is on, or None."""
    r = subprocess.run(["ip", family, "route", "show", "default"], capture_output=True, text=True)
    w = r.stdout.split()
    return w[w.index("dev") + 1] if "dev" in w[:-1] else None


def default_router6():
    """IPv6's default route: (interface, router), or None."""
    r = subprocess.run(["ip", "-6", "route", "show", "default"], capture_output=True, text=True)
    w = r.stdout.split()
    if "dev" not in w[:-1] or "via" not in w[:-1]:
        return None
    return w[w.index("dev") + 1], w[w.index("via") + 1]


IPV6_TRANSPARENT = 75


def solicit(src: str, dev: str, router: str) -> None:
    """A neighbour solicitation for `router` from `src` (not an address of
    ours: a caller's), with `dev`'s MAC as its source link-layer address,
    so the router has `src` in its neighbour cache. Routers that never
    solicit the link themselves (or whose solicitations don't reach us)
    learn addresses only so; once they have it, their unicast probes are
    what proxy NDP answers."""
    idx = socket.if_nametoindex(dev)
    with open("/sys/class/net/%s/address" % dev) as f:
        mac = bytes.fromhex(f.read().strip().replace(":", ""))
    target = ipaddress.IPv6Address(router.split("%")[0]).packed
    group = b"\xff\x02" + b"\0" * 9 + b"\x01\xff" + target[13:]
    with socket.socket(socket.AF_INET6, socket.SOCK_RAW, socket.IPPROTO_ICMPV6) as s:
        s.setsockopt(socket.IPPROTO_IPV6, IPV6_TRANSPARENT, 1)
        s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_MULTICAST_HOPS, 255)
        s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_MULTICAST_IF, idx)
        s.bind((src, 0))
        ns = struct.pack("!BBHI", 135, 0, 0, 0) + target + bytes([1, 1]) + mac
        s.sendto(ns, (str(ipaddress.IPv6Address(group)), 0, 0, idx))


def tap_mac() -> bytes:
    """The tap's MAC, as it is now: udev may give it another after it's made."""
    with open("/sys/class/net/%s/address" % TAP) as f:
        return bytes.fromhex(f.read().strip().replace(":", ""))


# ------------------------------------------------------------ packets


def checksum(b: bytes) -> int:
    if len(b) % 2:
        b += b"\0"
    s = sum(struct.unpack("!%dH" % (len(b) // 2), b))
    while s >> 16:
        s = (s & 0xFFFF) + (s >> 16)
    return ~s & 0xFFFF


def ipv4(src: bytes, dst: bytes, proto: int, payload: bytes) -> bytes:
    h = struct.pack(
        "!BBHHHBBH4s4s", 0x45, 0, 20 + len(payload), 0, 0x4000, 64, proto, 0, src, dst
    )
    h = h[:10] + struct.pack("!H", checksum(h)) + h[12:]
    return h + payload


def udp(src: bytes, dst: bytes, sport: int, dport: int, data: bytes) -> bytes:
    u = struct.pack("!HHHH", sport, dport, 8 + len(data), 0) + data
    pseudo = src + dst + struct.pack("!BBH", 0, 17, len(u))
    c = checksum(pseudo + u) or 0xFFFF
    return u[:6] + struct.pack("!H", c) + u[8:]


class Bucket:
    def __init__(self, rate):
        # Bytes a second, as it is now (the configuration can change it).
        self.rate = rate
        self.tokens = BURST
        self.at = time.monotonic()

    def take(self, n: int) -> bool:
        now = time.monotonic()
        rate = self.rate()
        self.tokens = min(BURST, self.tokens + (now - self.at) * rate)
        self.at = now
        if self.tokens < n:
            return False
        self.tokens -= n
        return True


# ------------------------------------------------------------ callers


class Caller:
    def __init__(self, server, writer, user: str, ip, mac: bytes, peer: str, line: int):
        self.server = server
        self.writer = writer
        self.user = user
        self.ip = ip
        self.mac = mac
        self.peer = peer
        self.line = line
        self.since = self.last = time.monotonic()
        self.in_packets = self.in_bytes = self.out_packets = self.out_bytes = 0
        rate = lambda: server.rate_of(user)
        self.down = Bucket(rate)
        self.up = Bucket(rate)

    def count(self, n: int) -> None:
        """`n` bytes more of its account's quota, if it has one."""
        a = self.server.config.users.get(self.user)
        if a is not None and a.quota:
            if self.server.usage.add(self.user, a.period, n) >= a.quota * MB:
                self.server.enforce(self.user)

    def send_frame(self, frame: bytes) -> None:
        st = self.server.stats
        if self.writer.transport.get_write_buffer_size() > SEND_BUFFER or not self.down.take(len(frame)):
            st["out_drops"] += 1
            return
        ws_send(self.writer, 2, frame)
        self.out_packets += 1
        self.out_bytes += len(frame)
        st["out_packets"] += 1
        st["out_bytes"] += len(frame)
        self.count(len(frame))

    def from_caller(self, frame: bytes) -> None:
        st = self.server.stats
        self.last = time.monotonic()
        self.in_packets += 1
        self.in_bytes += len(frame)
        st["in_packets"] += 1
        st["in_bytes"] += len(frame)
        if self.check(frame) is False:
            st["in_drops"] += 1
        else:
            self.count(len(frame))

    def check(self, frame: bytes):
        if len(frame) < 14 or len(frame) > 14 + MTU or not self.up.take(len(frame)):
            return False
        if frame[6:12] != self.mac:
            return False
        kind = struct.unpack("!H", frame[12:14])[0]
        if kind == ETH_ARP:
            # Only about itself: sender MAC and address its own.
            if len(frame) < 42 or frame[22:28] != self.mac:
                return False
            if frame[28:32] not in (self.ip.packed, b"\0\0\0\0"):
                return False
        elif kind == ETH_IP:
            if len(frame) < 34:
                return False
            ihl = (frame[14] & 0x0F) * 4
            src = frame[26:30]
            if frame[23] == 17 and len(frame) >= 14 + ihl + 8:
                dport = struct.unpack("!H", frame[14 + ihl + 2 : 14 + ihl + 4])[0]
                if dport == 67:
                    return self.dhcp(frame[14 + ihl + 8 :])
            if src != self.ip.packed:
                return False
            # 100.64.0.0/10: an IPv6 host, through NAT64.
            if frame[30] == 100 and frame[31] & 0xC0 == 64:
                self.server.nat64.from_caller(self, frame[14:])
                return None
        else:
            return False
        self.server.to_tap(frame)

    # DHCP (RFC 2131): its address, whatever it asks for.
    def dhcp(self, m: bytes) -> None:
        if len(m) < 240 or m[0] != 1 or m[236:240] != b"\x63\x82\x53\x63":
            return
        xid, flags = m[4:8], struct.unpack("!H", m[10:12])[0]
        chaddr = m[28:34]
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
        if chaddr != self.mac:
            return
        if kind == 1:
            reply = 2  # OFFER
        elif kind == 3:
            ciaddr = m[12:16]
            asked = wanted or ciaddr
            reply = 5 if asked in (self.ip.packed, b"\0\0\0\0") else 6  # ACK, NAK
        elif kind == 8:
            reply = 5
        else:
            return
        mask = NET.netmask.packed
        opts = bytes([53, 1, reply, 54, 4]) + GATEWAY.packed
        if reply != 6:
            opts += bytes([1, 4]) + mask + bytes([3, 4]) + GATEWAY.packed
            dns = self.server.config.dns
            opts += bytes([6, 4 * len(dns)]) + b"".join(d.packed for d in dns)
            opts += bytes([26, 2]) + struct.pack("!H", MTU)
            if kind != 8:
                opts += bytes([51, 4]) + struct.pack("!I", self.server.config.lease)
        opts += b"\xff"
        yiaddr = self.ip.packed if reply != 6 and kind != 8 else b"\0" * 4
        body = (
            struct.pack("!BBBB", 2, 1, 6, 0)
            + xid
            + struct.pack("!HH", 0, flags)
            + m[12:16]
            + yiaddr
            + GATEWAY.packed
            + b"\0" * 4
            + m[28:44]
            + b"\0" * 192
            + b"\x63\x82\x53\x63"
            + opts
        )
        dst = b"\xff" * 4 if flags & 0x8000 or reply == 6 else self.ip.packed
        packet = ipv4(GATEWAY.packed, dst, 17, udp(GATEWAY.packed, dst, 67, 68, body))
        dst_mac = BROADCAST if dst == b"\xff" * 4 else self.mac
        self.send_frame(dst_mac + tap_mac() + struct.pack("!H", ETH_IP) + packet)


class Server:
    tap = TAP
    mtu = MTU

    def __init__(self, config: Config):
        self.config = config
        self.usage = Usage(USAGE)
        self.fd = open_tap()
        self.tun = open_tun()
        self.nat64 = Nat64(self, GATEWAY.packed)
        # What reconfigure() has done: the prefix routed to the tun, the
        # addresses proxied (NDP) on the IPv6 default route's interface,
        # the forwards in DNAT_CHAIN.
        self.routed = None
        self.proxied = set()
        self.forwarded = None
        self.mac = (-10.0, b"")
        self.by_mac: dict[bytes, Caller] = {}
        self.by_ip: dict[bytes, Caller] = {}
        # Failed dial-in logins by address (X-Forwarded-For), and the
        # password checks running or waiting.
        self.failures = Failures()
        self.checker = concurrent.futures.ThreadPoolExecutor(CHECKERS, "inf-eth0-login")
        self.checks = 0
        self.stats = dict.fromkeys(
            ("in_packets", "in_bytes", "in_drops", "out_packets", "out_bytes", "out_drops"), 0
        )

    def tap_mac(self) -> bytes:
        """The tap's MAC, read again every few seconds."""
        t, mac = self.mac
        if time.monotonic() - t > 5:
            mac = tap_mac()
            self.mac = (time.monotonic(), mac)
        return mac

    def inbound6(self, user: str) -> bool:
        a = self.config.users.get(user)
        return a is not None and a.inbound6

    def address6(self, c):
        """`c`'s IPv6 address, or None."""
        if self.nat64.prefix is None:
            return None
        return ipaddress.IPv6Address(self.nat64.address6(c.ip.packed))

    def to_caller(self, c, packet: bytes) -> None:
        c.send_frame(c.mac + self.tap_mac() + struct.pack("!H", ETH_IP) + packet)

    def to_tun(self, packet: bytes) -> None:
        try:
            os.write(self.tun, packet)
        except OSError:
            pass

    def from_tun(self) -> None:
        while True:
            try:
                packet = os.read(self.tun, 65536)
            except BlockingIOError:
                return
            self.nat64.from_net(packet)

    # ---- what the configuration has the host do: NAT64's route and
    # proxies, and the forwarded ports

    def reconfigure(self) -> None:
        self.route6()
        self.proxy6()
        self.forward4()

    def route6(self) -> None:
        net = self.config.nat64 if self.tun is not None else None
        if net == self.routed:
            return
        if self.routed is not None:
            subprocess.run(["ip", "-6", "route", "del", str(self.routed), "dev", TUN6], stderr=subprocess.DEVNULL)
            log.info("%%NAT64-5-PREFIX: %s isn't translated now", self.routed)
        self.routed = None
        self.nat64.prefix = None
        if net is None:
            if self.config.nat64 is not None:
                log.warning("%NAT64-3-NOIPV6: this server has no IPv6: no prefix is translated")
            return
        r = subprocess.run(["ip", "-6", "route", "replace", str(net), "dev", TUN6], capture_output=True, text=True)
        if r.returncode:
            log.warning("%%NAT64-3-ROUTE: %s: %s", net, r.stderr.strip())
            return
        self.routed = net
        self.nat64.prefix = net.network_address.packed[:12]
        log.info("%%NAT64-5-PREFIX: %s is translated to callers' addresses", net)
        if sysctl("net/ipv6/conf/all/forwarding") != "1":
            log.warning("%NAT64-4-FORWARDING: net.ipv6.conf.all.forwarding is off: nothing reaches callers")
        dev = default_dev("-6")
        if dev is not None:
            sysctl("net/ipv6/conf/%s/proxy_ndp" % dev, "1")

    def proxy6(self) -> None:
        """Answers neighbour solicitations for the addresses of the callers
        who let anything in, on the IPv6 default route's interface: needed
        where the prefix is on that link rather than routed here, harmless
        where it's routed."""
        want = set()
        dev = default_dev("-6") if self.nat64.prefix is not None else None
        if dev is not None:
            for c in self.callers():
                if self.inbound6(c.user):
                    want.add((str(self.address6(c)), dev))
        for a, d in self.proxied - want:
            subprocess.run(["ip", "-6", "neigh", "del", "proxy", a, "dev", d], stderr=subprocess.DEVNULL)
        new = want - self.proxied
        for a, d in new:
            subprocess.run(["ip", "-6", "neigh", "replace", "proxy", a, "dev", d], stderr=subprocess.DEVNULL)
        self.proxied = want
        self.announce6(new)

    def announce6(self, which=None) -> None:
        """Tells the IPv6 router of proxied addresses (`which`, or all of
        them): see solicit()."""
        r = default_router6()
        if r is None:
            return
        for a, d in self.proxied if which is None else which:
            try:
                solicit(a, d, r[1])
            except OSError as e:
                log.warning("%%NAT64-4-SOLICIT: %s: %s", a, e)

    def forward4(self) -> None:
        """DNAT_CHAIN, as the configuration's static forwards say, but for
        ports the server listens on itself."""
        want = []
        busy = {"tcp": listening("tcp"), "udp": listening("udp")}
        for f in self.config.forwards:
            if f.outside in busy[f.proto]:
                log.warning("%%NAT-4-PORT: %s port %d is the server's own: not forwarded", f.proto, f.outside)
                continue
            want.append(f)
        if want == self.forwarded:
            return
        rules = ["*nat", ":%s - [0:0]" % DNAT_CHAIN]
        for f in want:
            rules.append(
                "-A %s -p %s --dport %d -j DNAT --to-destination %s:%d"
                % (DNAT_CHAIN, f.proto, f.outside, f.inside, f.port)
            )
        rules.append("COMMIT")
        r = subprocess.run(
            ["iptables-restore", "--noflush"], input="\n".join(rules) + "\n", capture_output=True, text=True
        )
        if r.returncode:
            log.warning("%%NAT-3-TABLE: %s: %s", DNAT_CHAIN, r.stderr.strip() or "iptables-restore failed")
            return
        self.forwarded = want

    def callers(self) -> list:
        return sorted(self.by_mac.values(), key=lambda c: c.line)

    def free_line(self) -> int:
        used = {c.line for c in self.by_mac.values()}
        n = 1
        while n in used:
            n += 1
        return n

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
            PERIOD_NOUN[a.period],
            time.strftime("%b %d %H:%M", time.gmtime(end)),
        )

    def enforce(self, user: str) -> None:
        """Hangs up `user`'s calls if they're over what their account allows now."""
        why = self.over_quota(user)
        if why is not None:
            for c in self.callers():
                if c.user == user:
                    log.info("%%QUOTA-4-EXCEEDED: %s (%s) hung up: quota used up", user, c.ip)
                    self.hang_up(c, why)

    def hang_up(self, c: Caller, reason: str) -> None:
        """Ends `c`'s call, telling it why (its Dial-Up Networking shows it)."""
        ws_send(c.writer, 8, struct.pack("!H", 1000) + reason.encode()[:120])
        c.writer.close()
        self.remove(c)

    def to_tap(self, frame: bytes) -> None:
        try:
            os.write(self.fd, frame)
        except BlockingIOError:
            pass

    def from_tap(self) -> None:
        while True:
            try:
                frame = os.read(self.fd, 65536)
            except BlockingIOError:
                return
            if len(frame) < 14:
                continue
            dst = frame[0:6]
            if dst == BROADCAST:
                kind = struct.unpack("!H", frame[12:14])[0]
                # Who has ...? Only whoever has it is asked.
                if kind == ETH_ARP and len(frame) >= 42:
                    c = self.by_ip.get(frame[38:42])
                    if c is not None:
                        c.send_frame(frame)
                continue
            c = self.by_mac.get(dst)
            if c is not None:
                c.send_frame(frame)

    def free_ip(self):
        """An address that's nobody's: no call's, account's own or forward's."""
        kept = self.config.reserved()
        for ip in NET.hosts():
            if ip != GATEWAY and ip.packed not in self.by_ip and ip not in kept:
                return ip
        return None

    def address_for(self, user: str):
        """The address a call of `user`'s has: its account's own, if that's
        free (another call of theirs may have it), or else a free one."""
        a = self.config.users.get(user)
        if a is not None and a.address is not None and a.address.packed not in self.by_ip:
            return a.address
        return self.free_ip()

    def add(self, c: Caller) -> None:
        self.by_mac[c.mac] = c
        self.by_ip[c.ip.packed] = c
        # What the kernel knew of the address before is of someone else.
        subprocess.run(
            ["ip", "neigh", "del", str(c.ip), "dev", TAP],
            stderr=subprocess.DEVNULL,
        )
        self.proxy6()

    def remove(self, c: Caller) -> None:
        self.save_usage()
        if self.by_mac.get(c.mac) is c:
            del self.by_mac[c.mac]
        if self.by_ip.get(c.ip.packed) is c:
            del self.by_ip[c.ip.packed]
        subprocess.run(
            ["ip", "neigh", "del", str(c.ip), "dev", TAP],
            stderr=subprocess.DEVNULL,
        )
        self.proxy6()

    def save_usage(self) -> None:
        try:
            self.usage.save(set(self.config.users))
        except OSError as e:
            log.warning("%s: %s", USAGE, e)

    def calls_of(self, user: str) -> int:
        return sum(1 for c in self.by_mac.values() if c.user == user)

    async def check(self, account, password: str) -> bool:
        """Whether `password` is `account`'s (None: there's no such account)."""
        self.checks += 1
        try:
            return await asyncio.get_running_loop().run_in_executor(
                self.checker, check_password, account and account.secret, password
            )
        finally:
            self.checks -= 1

    async def serve(self, reader, writer) -> None:
        peer = "?"
        caller = None
        try:
            headers = await asyncio.wait_for(read_request(reader), LOGIN_TIMEOUT)
            if headers is None:
                return
            peer = headers.get("x-forwarded-for", "?").split(",")[0].strip()
            key = headers.get("sec-websocket-key")
            if headers.get("upgrade", "").lower() != "websocket" or key is None:
                writer.write(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
                return
            accept = base64.b64encode(
                hashlib.sha1(
                    (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()
                ).digest()
            ).decode()
            writer.write(
                (
                    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                    "Connection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n" % accept
                ).encode()
            )
            m = await asyncio.wait_for(ws_read(reader, writer), LOGIN_TIMEOUT)
            if m is None or m[0] != 1:
                return
            try:
                login = json.loads(m[1].decode())
                user = str(login["user"])[:64]
                password = str(login["password"])[:128]
            except (ValueError, KeyError, TypeError):
                return
            account = self.config.users.get(user)
            error = None
            if self.failures.blocked(peer):
                error = "Too many failed attempts. Try again later."
            elif self.checks >= CHECKS_MAX:
                error = "All lines are busy. Try again later."
            elif not await self.check(account, password):
                self.failures.failed(peer)
                if self.failures.blocked(peer):
                    log.info("%%SEC_LOGIN-1-QUIET_MODE_ON: Dial-in logins from %s refused for a while", peer)
                await asyncio.sleep(2)
                error = (
                    "The computer you are dialing in to cannot establish a "
                    "Dial-Up Networking connection. Check your password, and "
                    "then try again."
                )
            elif self.config.shutdown:
                error = (
                    "The computer you are dialing in to is not accepting calls. "
                    "Try again later."
                )
            elif self.over_quota(user) is not None:
                error = self.over_quota(user)
            elif self.calls_of(user) >= (account.sessions or self.config.per_user):
                error = "%s is connected %d times already." % (
                    user,
                    account.sessions or self.config.per_user,
                )
            elif len(self.by_mac) >= self.config.max_calls or self.address_for(user) is None:
                error = "All lines are busy. Try again later."
            if error is not None:
                log.info("%s: %s refused (%s)", peer, user, error)
                ws_send(writer, 1, json.dumps({"ok": False, "error": error}).encode())
                ws_send(writer, 8, struct.pack("!H", 1008))
                await writer.drain()
                return
            ip = self.address_for(user)
            mac = b"\x02" + secrets.token_bytes(5)
            while mac in self.by_mac:
                mac = b"\x02" + secrets.token_bytes(5)
            caller = Caller(self, writer, user, ip, mac, peer, self.free_line())
            self.add(caller)
            log.info("%s: %s connected as %s", peer, user, ip)
            ws_send(
                writer,
                1,
                json.dumps(
                    {"ok": True, "mac": mac.hex(":"), "banner": self.config.motd}
                ).encode(),
            )
            while True:
                m = await asyncio.wait_for(ws_read(reader, writer), PING * 3)
                if m is None or self.by_mac.get(caller.mac) is not caller:
                    return
                if m[0] == 2:
                    caller.from_caller(m[1])
                if writer.transport.get_write_buffer_size() > SEND_BUFFER:
                    return
        except (asyncio.TimeoutError, ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            if caller is not None and self.by_mac.get(caller.mac) is caller:
                self.remove(caller)
                log.info("%s: %s (%s) hung up", peer, caller.user, caller.ip)
            writer.close()


# ------------------------------------------------------------ WebSocket (RFC 6455)


async def read_request(reader):
    line = await reader.readline()
    if not line.startswith(b"GET "):
        return None
    headers = {}
    while True:
        line = await reader.readline()
        if line in (b"\r\n", b"\n", b""):
            return headers
        if len(headers) > 64:
            return None
        k, _, v = line.decode("latin-1").partition(":")
        headers[k.strip().lower()] = v.strip()


MAX_MESSAGE = 65536


async def ws_read(reader, writer):
    """The next message, (opcode, bytes); pings are answered, and pongs
    given as (10, b""), since they're what says a quiet caller is still
    there. None: it's closed."""
    parts, first = [], None
    while True:
        b0, b1 = await reader.readexactly(2)
        op, fin = b0 & 0x0F, b0 & 0x80
        n = b1 & 0x7F
        if n == 126:
            n = struct.unpack("!H", await reader.readexactly(2))[0]
        elif n == 127:
            n = struct.unpack("!Q", await reader.readexactly(8))[0]
        if not b1 & 0x80 or n > MAX_MESSAGE:
            return None
        mask = await reader.readexactly(4)
        raw = await reader.readexactly(n)
        key = (mask * (n // 4 + 1))[:n]
        data = (int.from_bytes(raw, "big") ^ int.from_bytes(key, "big")).to_bytes(
            n, "big"
        )
        if op == 8:
            ws_send(writer, 8, bytes(data[:2]))
            return None
        if op == 9:
            ws_send(writer, 10, bytes(data))
            continue
        if op == 10:
            return 10, b""
        if op != 0:
            first, parts = op, []
        parts.append(bytes(data))
        if sum(len(p) for p in parts) > MAX_MESSAGE:
            return None
        if fin and first is not None:
            return first, b"".join(parts)


def ws_send(writer, op: int, data: bytes) -> None:
    if writer.is_closing():
        return
    n = len(data)
    if n < 126:
        head = struct.pack("!BB", 0x80 | op, n)
    elif n < 65536:
        head = struct.pack("!BBH", 0x80 | op, 126, n)
    else:
        head = struct.pack("!BBQ", 0x80 | op, 127, n)
    writer.write(head + data)


async def pinger(server: Server) -> None:
    while True:
        await asyncio.sleep(PING)
        for c in list(server.by_mac.values()):
            ws_send(c.writer, 9, b"")
        server.save_usage()
        server.nat64.expire()
        server.announce6()


async def load_config():
    """The startup configuration, as a new running one."""
    console = Console(Config(NET, GATEWAY), None, CONFIG)
    if not await console.load():
        log.warning("%s isn't there: nobody can log in", CONFIG)
    return console.config


async def main() -> None:
    server = Server(await load_config())
    console = Console(server.config, server, CONFIG)
    loop = asyncio.get_running_loop()
    loop.add_reader(server.fd, server.from_tap)
    if server.tun is not None:
        loop.add_reader(server.tun, server.from_tun)
    server.reconfigure()

    async def reload():
        config = await load_config()
        server.config = console.config = config
        log.info("%%SYS-5-CONFIG_I: Configured from %s by SIGHUP", CONFIG)
        for c in server.callers():
            if c.user not in config.users:
                server.hang_up(c, "Your account was removed.")
        for user in {c.user for c in server.callers()}:
            server.enforce(user)
        server.reconfigure()

    loop.add_signal_handler(signal.SIGHUP, lambda: asyncio.ensure_future(reload()))

    def stop():
        server.save_usage()
        os._exit(0)

    loop.add_signal_handler(signal.SIGTERM, stop)
    loop.add_signal_handler(signal.SIGINT, stop)
    s = await asyncio.start_server(server.serve, *LISTEN)
    for host, port in CONSOLE:
        await asyncio.start_server(
            lambda r, w, port=port: console.serve(r, w, port), host, port
        )
    asyncio.create_task(pinger(server))
    log.info("listening on %s:%d, %s %s/%d", *LISTEN, TAP, GATEWAY, NET.prefixlen)
    if server.tun is None:
        log.info("no IPv6 here: callers have no IPv6 addresses")
    log.info("console on %s", ", ".join("%s:%d" % a for a in CONSOLE))
    async with s:
        await s.serve_forever()


def usage() -> None:
    sys.exit("usage: inf-eth0d.py [passwd NAME [LEVEL] | remove NAME | list | rack ...]")


def edit(f) -> None:
    """Changes the startup configuration with `f(config)`."""

    async def run():
        console = Console(Config(NET, GATEWAY), None, CONFIG)
        await console.load()
        f(console.config)
        console.save()

    asyncio.run(run())


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        logging.basicConfig(level=logging.INFO, format="%(message)s")
        asyncio.run(main())
    elif args[0] == "passwd" and len(args) in (2, 3):
        name = args[1]
        if not re.match(r"[!-~]{1,64}$", name):
            sys.exit("A user name is 1 to 64 characters, without spaces.")
        if len(args) == 3 and not (args[2].isdigit() and int(args[2]) <= 15):
            sys.exit("A privilege level is 0 to 15.")
        p = getpass.getpass("Password for %s: " % name)
        if not 1 <= len(p) <= 128:
            sys.exit("A password is 1 to 128 characters.")
        if p != getpass.getpass("Again: "):
            sys.exit("They're not the same.")

        def f(config):
            a = config.users.setdefault(name, Account())
            if len(args) == 3:
                a.priv = int(args[2])
            a.secret = hash_password(p)

        edit(f)
    elif args[0] == "remove" and len(args) == 2:
        edit(lambda config: config.users.pop(args[1], None))
    elif args[0] == "list" and len(args) == 1:

        async def show():
            console = Console(Config(NET, GATEWAY), None, CONFIG)
            await console.load()
            for name, a in sorted(console.config.users.items()):
                w = a.words()
                print("%s (%s)" % (name, w) if w else name)

        asyncio.run(show())
    elif args[0] == "rack":
        # The rack's model (rack.py), in RACK: nothing the running server
        # uses yet.
        try:
            r = rack.Rack.load(RACK)
            out = rack.command(r, args[1:], time.time())
        except rack.RackError as e:
            sys.exit(str(e))
        if args[1:2] not in (["show"], ["catalogue"]):
            r.save(RACK)
        if out:
            print(out)
    else:
        usage()
