#!/usr/bin/env python3
"""inf-eth0: the telephone company TypeScriptOS's web version dials
(kernel/src/net/dialup.ts), and the ISP's rack behind it (DESIGN.md, The
ISP).

A caller opens a WebSocket (nginx passes /inf-eth0 here) and says what
modem it has ({"modem": "V.90"}: modem.CALLER_MODEMS); the modems train,
and it's told what they came to ({"connect": 49333, "tx": 31200,
"modulation": "V.90", ...}). Then it sends its user name and password
({"user": ..., "password": ...}), is told it's in ({"ok": true, "mac":
..., "banner": ..., "speed": 49333}) or why not ({"ok": false, "error":
...}), and then Ethernet frames go both ways, a binary message each. A
client that sends its user name and password first, from before modems
trained, is taken as V.90's, and told only the rest. The call goes down a T1 of the demarc's to what's
plugged into it (isp.py): an access server there answers it, or the
caller gets NO CARRIER. What the rack is (rack.json), what its devices do
and how they're configured (devices/ID, each device's startup
configuration) are isp.py's, rack.py's and devices.py's.

The rack's uplink is the tap inf-eth0: the server is 10.64.255.1 and
fd64:ffff::1 there, and NATs what comes from it out of its default route's
interface (firewall.sh). Ports of the server's IPv4 address that a router
on the uplink forwards (its static translations on the interface there)
are forwarded to it (an iptables chain of DNATs this keeps), and the IPv6
prefixes inf-eth0's configuration routes into the uplink are routed to the
router there, fd64:ffff::2: NAT64's whole, with the addresses of the
callers who let anything in proxied (NDP) where it's on the server's own
link, and of callers' own /64 the addresses of who's there, proxied too.

inf-eth0's own configuration is of IOS's kind, in /etc/inf-eth0/
startup-config (INF_ETH0_CONFIG instead): who builds the rack (privilege
15) and the prefixes. Its console is `telnet 127.0.0.1 2323` on the server,
where `connect DEVICE` reaches a device's console. SIGHUP reads it and the
rack again. The first start where there's a startup configuration but no
rack builds one from it (migrate.py).

Only the standard library. Run as root (the tap). `inf-eth0d.py passwd
NAME [LEVEL]` sets a password (asked for) in inf-eth0's configuration, and
a privilege level (15: builds the rack); `inf-eth0d.py remove NAME` takes
an account away; `list` lists them; `rack ...` changes the rack. SIGHUP
then, if the server's running.

The rack's page (site/rack.html) opens a WebSocket at /inf-eth0/rack,
which nginx passes here too: view.py shows it the rack, live, and takes
the changes of who builds it.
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
import signal
import socket
import struct
import subprocess
import sys
import time

import devices
import isp as ispmod
import migrate
import rack
import view
from devices import TelcoConfig
from ios import hash_password
from ip6 import mac_of_eui64
from isp import AccessServer, Refused, Router
from modem import CALLER_MODEMS
from migrate import ROUTER_OUTSIDE6, UPLINK6, UPLINK_HOST, UPLINK_NET

LISTEN = ("127.0.0.1", 8601)
# The rack's page's WebSocket (view.py); anything else is a call.
RACK_PATH = "/inf-eth0/rack"
TAP = "inf-eth0"
DNAT_CHAIN = "INF-ETH0-DNAT"
CONFIG = os.environ.get("INF_ETH0_CONFIG", "/etc/inf-eth0/startup-config")
DIRECTORY = os.path.dirname(CONFIG)
RACK = os.environ.get("INF_ETH0_RACK", os.path.join(DIRECTORY, "rack.json"))
# inf-eth0's own console: the server's alone.
CONSOLE = ("127.0.0.1", 2323)
MTU = 1500
# Ports never forwarded (mail; the console).
FORWARD_REFUSED = {25, 2323}
# Before the user name and password, and between pings (s).
LOGIN_TIMEOUT = 20
PING = 30
# How often the host's side (forwards, proxies) is looked at again (s).
HOST_EVERY = 5
CHECKERS = 2
# What may wait to be sent to a caller (bytes): frames past it are dropped,
# and a caller that's sent something with it full is hung up.
SEND_BUFFER = 4 << 20

log = logging.getLogger("inf-eth0")

# ------------------------------------------------------------ the tap

TUNSETIFF = 0x400454CA
IFF_TAP = 0x0002
IFF_NO_PI = 0x1000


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


def open_tap() -> int:
    fd = os.open("/dev/net/tun", os.O_RDWR | os.O_NONBLOCK)
    fcntl.ioctl(fd, TUNSETIFF, struct.pack("16sH", TAP.encode(), IFF_TAP | IFF_NO_PI))
    have6 = sysctl("net/ipv6/conf/%s/disable_ipv6" % TAP, "0") is not None
    cmds = [
        ["ip", "link", "set", TAP, "mtu", str(MTU)],
        ["ip", "addr", "flush", "dev", TAP],
        ["ip", "addr", "add", "%s/%d" % (UPLINK_HOST, UPLINK_NET.prefixlen), "dev", TAP],
    ]
    if have6:
        sysctl("net/ipv6/conf/%s/accept_ra" % TAP, "0")
        cmds.append(["ip", "-6", "addr", "add", str(UPLINK6), "dev", TAP, "nodad"])
    cmds.append(["ip", "link", "set", TAP, "up"])
    for cmd in cmds:
        subprocess.run(cmd, check=True)
    return fd


class Tap:
    """The uplink's far side: the server's tap."""

    def __init__(self, fd):
        self.fd = fd
        self.uplink = None

    def write(self, frame: bytes) -> None:
        try:
            os.write(self.fd, frame)
        except (BlockingIOError, OSError):
            pass

    def readable(self) -> None:
        while True:
            try:
                frame = os.read(self.fd, 65536)
            except BlockingIOError:
                return
            self.uplink.from_wire(frame)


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


def listening(proto: str) -> set:
    """The ports (TCP: listening; UDP: bound) this host has sockets on
    other than its loopback's: forwarded, they'd be taken from it."""
    ports = set()
    for v in ("", "6"):
        try:
            with open("/proc/net/%s%s" % (proto, v)) as f:
                rows = f.read().splitlines()[1:]
        except OSError:
            continue
        for row in rows:
            w = row.split()
            if len(w) < 4 or (proto == "tcp" and w[3] != "0A"):
                continue
            addr, _, port = w[1].partition(":")
            if addr in ("0100007F", "00000000000000000000000001000000"):
                continue
            ports.add(int(port, 16))
    return ports


# ------------------------------------------------------------ the host's side


class Host:
    """What the rack has the server do outside the model: route NAT64's
    IPv6 prefix and callers' own IPv6 addresses to the uplink's router,
    proxy the addresses that are used, and forward the ports a router on
    the uplink forwards."""

    def __init__(self, isp):
        self.isp = isp
        self.routed = None
        # The /64 callers' own addresses are in, and those routed.
        self.callers = None
        self.routes = set()
        self.proxied = set()
        self.forwarded = None

    def update(self) -> None:
        self.route6(self.isp.telco_console.config.prefix6)
        self.own6(self.isp.telco_console.config.callers6)
        self.proxy6()
        self.forward4()

    def route6(self, net) -> None:
        if net == self.routed:
            return
        if self.routed is not None:
            subprocess.run(["ip", "-6", "route", "del", str(self.routed)], stderr=subprocess.DEVNULL)
            log.info("%%IPV6-5-ROUTE: %s isn't routed into the uplink now", self.routed)
        self.routed = None
        if net is None:
            return
        if sysctl("net/ipv6/conf/%s/disable_ipv6" % TAP) != "0":
            log.warning("%IPV6-3-NOIPV6: this server has no IPv6: no prefix is routed")
            return
        r = subprocess.run(
            ["ip", "-6", "route", "replace", str(net), "via", str(ROUTER_OUTSIDE6.ip), "dev", TAP],
            capture_output=True, text=True,
        )
        if r.returncode:
            log.warning("%%IPV6-3-ROUTE: %s: %s", net, r.stderr.strip())
            return
        self.routed = net
        log.info("%%IPV6-5-ROUTE: %s is routed into the uplink, via %s", net, ROUTER_OUTSIDE6.ip)
        self.enable_proxy(net)

    def own6(self, net) -> None:
        """Callers' own addresses are in `net` (None: they've none). It may
        be the /64 the server itself is in: only the addresses of who's
        there are routed (proxy6)."""
        if net == self.callers:
            return
        self.callers = None
        if net is None:
            log.info("%IPV6-5-CALLERS: callers' own addresses aren't routed into the uplink now")
            return
        if sysctl("net/ipv6/conf/%s/disable_ipv6" % TAP) != "0":
            log.warning("%IPV6-3-NOIPV6: this server has no IPv6: callers' own addresses aren't routed")
            return
        self.callers = net
        log.info("%%IPV6-5-CALLERS: callers' own addresses in %s are routed into the uplink, via %s", net, ROUTER_OUTSIDE6.ip)
        self.enable_proxy(net)

    def enable_proxy(self, net) -> None:
        if sysctl("net/ipv6/conf/all/forwarding") != "1":
            log.warning("%IPV6-4-FORWARDING: net.ipv6.conf.all.forwarding is off: nothing reaches callers")
        dev = default_dev("-6")
        if dev is not None:
            sysctl("net/ipv6/conf/%s/proxy_ndp" % dev, "1")
            self.unproxy_stale(net, dev)

    def unproxy_stale(self, net, dev) -> None:
        """Proxies in the prefix left from before (an earlier run's): in
        callers' /64, which may have others', those a caller's MAC made."""
        r = subprocess.run(["ip", "-6", "neigh", "show", "proxy", "dev", dev], capture_output=True, text=True)
        for line in r.stdout.splitlines():
            w = line.split()
            try:
                a = ipaddress.IPv6Address(w[0])
            except (ValueError, IndexError):
                continue
            mac = mac_of_eui64(a.packed[8:])
            if net.prefixlen == 64 and (mac is None or mac[0] != 2):
                continue
            if a in net and (str(a), dev) not in self.proxied:
                subprocess.run(["ip", "-6", "neigh", "del", "proxy", str(a), "dev", dev], stderr=subprocess.DEVNULL)

    def native6(self) -> set:
        """Callers' own IPv6 addresses."""
        out = set()
        for b in self.isp.net.devices.values():
            if self.callers is None or not isinstance(b, AccessServer) or not b.up:
                continue
            for c in b.callers():
                a = b.address6(c)
                if a is not None and ipaddress.IPv6Address(a) in self.callers:
                    out.add(str(ipaddress.IPv6Address(a)))
        return out

    def callers6(self) -> set:
        """The IPv6 addresses (in NAT64's prefix) of callers who let anything in."""
        if self.routed is None:
            return set()
        out = set()
        base = int(self.routed.network_address)
        for b in self.isp.net.devices.values():
            if not isinstance(b, AccessServer) or not b.up:
                continue
            for c in b.callers():
                a = b.config.users.get(c.user)
                if a is not None and a.inbound6:
                    out.add(str(ipaddress.IPv6Address(base + int(c.ip))))
        return out

    def proxy6(self) -> None:
        own = self.native6()
        for a in self.routes - own:
            subprocess.run(["ip", "-6", "route", "del", a + "/128", "dev", TAP], stderr=subprocess.DEVNULL)
        for a in own - self.routes:
            r = subprocess.run(
                ["ip", "-6", "route", "replace", a + "/128", "via", str(ROUTER_OUTSIDE6.ip), "dev", TAP],
                capture_output=True, text=True,
            )
            if r.returncode:
                log.warning("%%IPV6-3-ROUTE: %s: %s", a, r.stderr.strip())
        self.routes = own
        dev = default_dev("-6") if self.routed is not None or self.callers is not None else None
        want = {(a, dev) for a in self.callers6() | own} if dev is not None else set()
        for a, d in self.proxied - want:
            subprocess.run(["ip", "-6", "neigh", "del", "proxy", a, "dev", d], stderr=subprocess.DEVNULL)
        new = want - self.proxied
        for a, d in new:
            subprocess.run(["ip", "-6", "neigh", "replace", "proxy", a, "dev", d], stderr=subprocess.DEVNULL)
        self.proxied = want
        self.announce6(new)

    def announce6(self, which=None) -> None:
        r = default_router6()
        if r is None:
            return
        for a, d in self.proxied if which is None else which:
            try:
                solicit(a, d, r[1])
            except OSError as e:
                log.warning("%%IPV6-4-SOLICIT: %s: %s", a, e)

    def forwards(self) -> list:
        """(proto, port, router's address) a router on the uplink forwards."""
        out = []
        for b in self.isp.net.devices.values():
            if not isinstance(b, Router) or not b.up:
                continue
            o = getattr(b, "nat_outside", None)
            if o is None or o.ip is None or o.ip.ip not in UPLINK_NET or not b.interface_up(o.name):
                continue
            for proto, _, _, port in b.nat.statics:
                out.append(("tcp" if proto == 6 else "udp", port, str(o.ip.ip)))
        return sorted(set(out))

    def forward4(self) -> None:
        want = []
        busy = {"tcp": listening("tcp"), "udp": listening("udp")}
        for proto, port, to in self.forwards():
            if port in busy[proto] or port in FORWARD_REFUSED:
                continue
            want.append((proto, port, to))
        if want == self.forwarded:
            return
        rules = ["*nat", ":%s - [0:0]" % DNAT_CHAIN]
        for proto, port, to in want:
            rules.append("-A %s -p %s --dport %d -j DNAT --to-destination %s:%d" % (DNAT_CHAIN, proto, port, to, port))
        rules.append("COMMIT")
        r = subprocess.run(["iptables-restore", "--noflush"], input="\n".join(rules) + "\n", capture_output=True, text=True)
        if r.returncode:
            log.warning("%%NAT-3-TABLE: %s: %s", DNAT_CHAIN, r.stderr.strip() or "iptables-restore failed")
            return
        skipped = len(self.forwards()) - len(want)
        if skipped:
            log.warning("%%NAT-4-PORT: %d forwarded port(s) are the server's own or refused: not forwarded", skipped)
        self.forwarded = want


# ------------------------------------------------------------ calls


class WsCall:
    """A call, as isp.py takes it: its WebSocket's end."""

    def __init__(self, writer, peer: str, modem: str):
        self.writer = writer
        self.peer = peer
        self.modem = modem
        self.user = self.password = ""
        self.ended = None

    def send(self, frame: bytes) -> bool:
        if self.ended is not None or self.writer.transport.get_write_buffer_size() > SEND_BUFFER:
            return False
        ws_send(self.writer, 2, frame)
        return True

    def hang_up(self, reason: str) -> None:
        self.ended = reason
        ws_send(self.writer, 8, struct.pack("!H", 1000) + reason.encode()[:120])
        self.writer.close()


def credentials(m):
    """(user, password) from a message, or None."""
    if m is None or m[0] != 1:
        return None
    try:
        login = json.loads(m[1].decode())
        return str(login["user"])[:64], str(login["password"])[:128]
    except (ValueError, KeyError, TypeError, AttributeError):
        return None


class Server:
    def __init__(self, isp, host):
        self.isp = isp
        self.host = host
        self.hub = view.Hub(isp)

    async def train(self, reader, writer, call):
        """The call rings and trains (isp.place), while the caller may hang
        up: the modem that answered, or None (it hung up)."""
        placing = asyncio.ensure_future(self.isp.place(call))
        while True:
            reading = asyncio.ensure_future(ws_read(reader, writer))
            done, _ = await asyncio.wait({placing, reading}, return_when=asyncio.FIRST_COMPLETED)
            if placing in done:
                # Gone before the next read starts (it'd be a second reader).
                reading.cancel()
                await asyncio.gather(reading, return_exceptions=True)
                return placing.result()
            if reading.exception() is not None or reading.result() is None:
                placing.cancel()
                return None
            # (Anything else it says while the modems train is noise.)

    async def serve(self, reader, writer) -> None:
        peer = "?"
        caller = modem = None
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
                hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
            ).decode()
            writer.write((
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                "Connection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n" % accept
            ).encode())
            if headers[":path"].split("?")[0] == RACK_PATH:
                await self.hub.session(reader, writer, ws_read, ws_send, peer)
                return
            # Its modem ({"modem": ...}), or, from a client from before
            # modems trained, its user name and password at once.
            m = await asyncio.wait_for(ws_read(reader, writer), LOGIN_TIMEOUT)
            early = credentials(m)
            kind = "V.90"
            if early is None:
                try:
                    kind = json.loads(m[1].decode())["modem"] if m and m[0] == 1 else None
                except (ValueError, KeyError, TypeError, AttributeError):
                    kind = None
                if kind not in CALLER_MODEMS:
                    return
            call = WsCall(writer, peer, kind)
            try:
                modem = await self.train(reader, writer, call)
                if modem is None:
                    return
                tr = modem.training
                if early is None:
                    ws_send(writer, 1, json.dumps(
                        {"connect": tr.rx, "tx": tr.tx, "modulation": tr.modulation, "protocol": "LAPM", "compression": "V.42bis"}
                    ).encode())
                    early = credentials(await asyncio.wait_for(ws_read(reader, writer), LOGIN_TIMEOUT))
                    if early is None:
                        return
                call.user, call.password = early
                caller = await self.isp.log_in(modem)
                modem = None
            except Refused as e:
                log.info("%s: %s refused (%s)", peer, call.user or "a call", e.why)
                ws_send(writer, 1, json.dumps({"ok": False, "error": e.why}).encode())
                ws_send(writer, 8, struct.pack("!H", 1008))
                await writer.drain()
                return
            log.info("%s: %s connected as %s, %s %d/%d", peer, call.user, caller.ip, tr.modulation, tr.rx, tr.tx)
            ws_send(writer, 1, json.dumps(
                {"ok": True, "mac": caller.mac.hex(":"), "banner": caller.server.config.motd, "speed": caller.rates()[0]}
            ).encode())
            self.host.proxy6()
            while True:
                m = await asyncio.wait_for(ws_read(reader, writer), PING * 3)
                if m is None or not caller.connected:
                    return
                if m[0] == 2:
                    caller.from_call(m[1])
                if writer.transport.get_write_buffer_size() > SEND_BUFFER:
                    return
        except (asyncio.TimeoutError, ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            if modem is not None:
                self.isp.release(modem)
            if caller is not None:
                if caller.connected:
                    caller.disconnect()
                log.info("%s: %s (%s) hung up", peer, caller.user, caller.ip)
                self.host.proxy6()
            writer.close()


# ------------------------------------------------------------ WebSocket (RFC 6455)


async def read_request(reader):
    """The request's headers, by lower-case name, and its path as
    ":path"; None if it isn't a GET."""
    line = await reader.readline()
    if not line.startswith(b"GET "):
        return None
    headers = {":path": line.split(b" ")[1].decode("latin-1") if line.count(b" ") >= 2 else "/"}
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
        data = (int.from_bytes(raw, "big") ^ int.from_bytes(key, "big")).to_bytes(n, "big")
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


# ------------------------------------------------------------ running


async def housekeeping(server: Server) -> None:
    n = 0
    while True:
        await asyncio.sleep(HOST_EVERY)
        n += 1
        server.host.forward4()
        if n % (PING // HOST_EVERY) == 0:
            for b in server.isp.net.devices.values():
                if isinstance(b, AccessServer):
                    for c in b.callers():
                        ws_send(c.call.writer, 9, b"")
            server.host.proxy6()
            server.host.announce6()


async def main() -> None:
    if await migrate.migrate(DIRECTORY, CONFIG, time.time(), log.warning):
        log.info("%%SYS-5-MIGRATED: %s is a rack now (the old configuration is %s.legacy)", CONFIG, CONFIG)
    loop = asyncio.get_running_loop()
    tap = Tap(open_tap())
    isp = ispmod.Isp(DIRECTORY, loop, tap, telco_path=CONFIG,
                     checker=concurrent.futures.ThreadPoolExecutor(CHECKERS, "inf-eth0-login"))
    isp.rack_path = RACK
    isp.reload_rack()
    tap.uplink = isp.uplink
    if not await isp.telco_console.load():
        log.warning("%s isn't there: nobody can build the rack", CONFIG)
    host = Host(isp)
    isp.telco.on_prefix6 = lambda net: host.update()
    server = Server(isp, host)
    loop.add_reader(tap.fd, tap.readable)
    await isp.refresh()
    host.update()

    async def reload():
        con = isp.telco_console
        con.config = TelcoConfig()
        await con.load()
        for name in [s.user for s in con.sessions if s is not None and s.user]:
            if name not in con.config.users:
                con.kick(name)
        isp.reload_rack()
        await isp.refresh()
        host.update()
        log.info("%%SYS-5-CONFIG_I: Configured from %s and %s by SIGHUP", CONFIG, RACK)

    loop.add_signal_handler(signal.SIGHUP, lambda: asyncio.ensure_future(reload()))

    def stop():
        isp.save_usage()
        os._exit(0)

    loop.add_signal_handler(signal.SIGTERM, stop)
    loop.add_signal_handler(signal.SIGINT, stop)
    s = await asyncio.start_server(server.serve, *LISTEN)
    await asyncio.start_server(lambda r, w: isp.telco_console.serve(r, w, CONSOLE[1]), *CONSOLE)
    asyncio.create_task(isp.run())
    asyncio.create_task(housekeeping(server))
    asyncio.create_task(server.hub.run())
    log.info("listening on %s:%d; the uplink is %s, %s/%d", *LISTEN, TAP, UPLINK_HOST, UPLINK_NET.prefixlen)
    log.info("console on %s:%d", *CONSOLE)
    async with s:
        await s.serve_forever()


def usage() -> None:
    sys.exit("usage: inf-eth0d.py [passwd NAME [LEVEL] | remove NAME | list | rack ...]")


def telco_console():
    return devices.console_for("", TelcoConfig(), CONFIG)


def edit(f) -> None:
    """Changes inf-eth0's startup configuration with `f(config)`."""

    async def run():
        con = telco_console()
        await con.load()
        f(con.config)
        con.save()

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
            a = config.users.setdefault(name, devices.Account())
            if len(args) == 3:
                a.priv = int(args[2])
            a.secret = hash_password(p)

        edit(f)
    elif args[0] == "remove" and len(args) == 2:
        edit(lambda config: config.users.pop(args[1], None))
    elif args[0] == "list" and len(args) == 1:

        async def show():
            con = telco_console()
            await con.load()
            for name, a in sorted(con.config.users.items()):
                w = a.words()
                print("%s (%s)" % (name, w) if w else name)

        asyncio.run(show())
    elif args[0] == "rack":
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
