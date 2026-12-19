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
is chosen when it connects.

Only the standard library. Run as root (the tap); INF_ETH0_USERS is the
accounts' file instead of /etc/inf-eth0/users; `inf-eth0d.py passwd
NAME` sets a password (asked for), `inf-eth0d.py remove NAME` takes an
account away.
"""

import asyncio
import base64
import fcntl
import getpass
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import secrets
import struct
import subprocess
import sys
import time

LISTEN = ("127.0.0.1", 8601)
TAP = "inf-eth0"
NET = ipaddress.ip_network("10.64.0.0/24")
GATEWAY = ipaddress.ip_address("10.64.0.1")
DNS = [ipaddress.ip_address("1.1.1.1"), ipaddress.ip_address("9.9.9.9")]
USERS = os.environ.get("INF_ETH0_USERS", "/etc/inf-eth0/users")
LEASE = 86400
MTU = 1500
# Each caller's frames, each way: bytes a second, and the burst.
RATE = 1_250_000
BURST = 256 * 1024
# Callers per account, and in all.
PER_USER = 2
CALLERS = 200
# Before the user name and password, and between pings (s).
LOGIN_TIMEOUT = 20
PING = 30
BANNER = "Welcome to inf-eth0, TypeScriptOS's access server."

ETH_IP = 0x0800
ETH_ARP = 0x0806
BROADCAST = b"\xff" * 6

log = logging.getLogger("inf-eth0")

# ------------------------------------------------------------ accounts

ITERATIONS = 200_000


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, ITERATIONS)
    return "pbkdf2-sha256$%d$%s$%s" % (
        ITERATIONS,
        base64.b64encode(salt).decode(),
        base64.b64encode(dk).decode(),
    )


def read_users() -> dict:
    users = {}
    try:
        with open(USERS) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and ":" in line:
                    name, h = line.split(":", 1)
                    users[name] = h
    except FileNotFoundError:
        pass
    return users


def write_users(users: dict) -> None:
    os.makedirs(os.path.dirname(USERS), mode=0o700, exist_ok=True)
    tmp = USERS + ".new"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        for name, h in sorted(users.items()):
            f.write("%s:%s\n" % (name, h))
    os.replace(tmp, USERS)


def check_password(name: str, password: str) -> bool:
    h = read_users().get(name)
    if h is None:
        # As long as a wrong password takes.
        hashlib.pbkdf2_hmac("sha256", password.encode(), b"x" * 16, ITERATIONS)
        return False
    try:
        kind, iterations, salt, dk = h.split("$")
        if kind != "pbkdf2-sha256":
            return False
        got = hashlib.pbkdf2_hmac(
            "sha256", password.encode(), base64.b64decode(salt), int(iterations)
        )
        return hmac.compare_digest(got, base64.b64decode(dk))
    except ValueError:
        return False


# ------------------------------------------------------------ the tap

TUNSETIFF = 0x400454CA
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
    def __init__(self):
        self.tokens = BURST
        self.at = time.monotonic()

    def take(self, n: int) -> bool:
        now = time.monotonic()
        self.tokens = min(BURST, self.tokens + (now - self.at) * RATE)
        self.at = now
        if self.tokens < n:
            return False
        self.tokens -= n
        return True


# ------------------------------------------------------------ callers


class Caller:
    def __init__(self, server, writer, user: str, ip, mac: bytes):
        self.server = server
        self.writer = writer
        self.user = user
        self.ip = ip
        self.mac = mac
        self.down = Bucket()
        self.up = Bucket()

    def send_frame(self, frame: bytes) -> None:
        if self.down.take(len(frame)):
            ws_send(self.writer, 2, frame)

    def from_caller(self, frame: bytes) -> None:
        if len(frame) < 14 or len(frame) > 14 + MTU or not self.up.take(len(frame)):
            return
        if frame[6:12] != self.mac:
            return
        kind = struct.unpack("!H", frame[12:14])[0]
        if kind == ETH_ARP:
            # Only about itself: sender MAC and address its own.
            if len(frame) < 42 or frame[22:28] != self.mac:
                return
            if frame[28:32] not in (self.ip.packed, b"\0\0\0\0"):
                return
        elif kind == ETH_IP:
            if len(frame) < 34:
                return
            ihl = (frame[14] & 0x0F) * 4
            src = frame[26:30]
            if frame[23] == 17 and len(frame) >= 14 + ihl + 8:
                dport = struct.unpack("!H", frame[14 + ihl + 2 : 14 + ihl + 4])[0]
                if dport == 67:
                    return self.dhcp(frame[14 + ihl + 8 :])
            if src != self.ip.packed:
                return
        else:
            return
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
            opts += bytes([6, 4 * len(DNS)]) + b"".join(d.packed for d in DNS)
            opts += bytes([26, 2]) + struct.pack("!H", MTU)
            if kind != 8:
                opts += bytes([51, 4]) + struct.pack("!I", LEASE)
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
    def __init__(self):
        self.fd = open_tap()
        self.by_mac: dict[bytes, Caller] = {}
        self.by_ip: dict[bytes, Caller] = {}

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
        for ip in NET.hosts():
            if ip != GATEWAY and ip.packed not in self.by_ip:
                return ip
        return None

    def add(self, c: Caller) -> None:
        self.by_mac[c.mac] = c
        self.by_ip[c.ip.packed] = c
        # What the kernel knew of the address before is of someone else.
        subprocess.run(
            ["ip", "neigh", "del", str(c.ip), "dev", TAP],
            stderr=subprocess.DEVNULL,
        )

    def remove(self, c: Caller) -> None:
        if self.by_mac.get(c.mac) is c:
            del self.by_mac[c.mac]
        if self.by_ip.get(c.ip.packed) is c:
            del self.by_ip[c.ip.packed]
        subprocess.run(
            ["ip", "neigh", "del", str(c.ip), "dev", TAP],
            stderr=subprocess.DEVNULL,
        )

    def calls_of(self, user: str) -> int:
        return sum(1 for c in self.by_mac.values() if c.user == user)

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
            ok = await asyncio.get_running_loop().run_in_executor(
                None, check_password, user, password
            )
            error = None
            if not ok:
                await asyncio.sleep(2)
                error = (
                    "The computer you are dialing in to cannot establish a "
                    "Dial-Up Networking connection. Check your password, and "
                    "then try again."
                )
            elif self.calls_of(user) >= PER_USER:
                error = "%s is connected %d times already." % (user, PER_USER)
            elif len(self.by_mac) >= CALLERS or self.free_ip() is None:
                error = "All lines are busy. Try again later."
            if error is not None:
                log.info("%s: %s refused (%s)", peer, user, error)
                ws_send(writer, 1, json.dumps({"ok": False, "error": error}).encode())
                ws_send(writer, 8, struct.pack("!H", 1008))
                await writer.drain()
                return
            ip = self.free_ip()
            mac = b"\x02" + secrets.token_bytes(5)
            while mac in self.by_mac:
                mac = b"\x02" + secrets.token_bytes(5)
            caller = Caller(self, writer, user, ip, mac)
            self.add(caller)
            log.info("%s: %s connected as %s", peer, user, ip)
            ws_send(
                writer,
                1,
                json.dumps(
                    {"ok": True, "mac": mac.hex(":"), "banner": BANNER}
                ).encode(),
            )
            while True:
                m = await asyncio.wait_for(ws_read(reader, writer), PING * 3)
                if m is None:
                    return
                if m[0] == 2:
                    caller.from_caller(m[1])
                if writer.transport.get_write_buffer_size() > 4 << 20:
                    return
        except (asyncio.TimeoutError, ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            if caller is not None:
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
    """The next message, (opcode, bytes); pings are answered. None: it's closed."""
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
            continue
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


async def main() -> None:
    server = Server()
    loop = asyncio.get_running_loop()
    loop.add_reader(server.fd, server.from_tap)
    s = await asyncio.start_server(server.serve, *LISTEN)
    asyncio.create_task(pinger(server))
    log.info("listening on %s:%d, %s %s/%d", *LISTEN, TAP, GATEWAY, NET.prefixlen)
    async with s:
        await s.serve_forever()


def usage() -> None:
    sys.exit("usage: inf-eth0d.py [passwd NAME | remove NAME | list]")


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        logging.basicConfig(level=logging.INFO, format="%(message)s")
        asyncio.run(main())
    elif args[0] == "passwd" and len(args) == 2:
        name = args[1]
        if not name or ":" in name or len(name) > 64 or not name.isprintable():
            sys.exit("A user name is 1 to 64 characters, without ':'.")
        p = getpass.getpass("Password for %s: " % name)
        if p != getpass.getpass("Again: "):
            sys.exit("They're not the same.")
        users = read_users()
        users[name] = hash_password(p)
        write_users(users)
    elif args[0] == "remove" and len(args) == 2:
        users = read_users()
        users.pop(args[1], None)
        write_users(users)
    elif args[0] == "list" and len(args) == 1:
        for name in sorted(read_users()):
            print(name)
    else:
        usage()
