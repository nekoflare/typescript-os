"""Tests of the ISP at work (isp.py): python3 -m unittest test_isp"""

import asyncio
import ipaddress
import os
import random
import struct
import tempfile
import unittest

import ip6
import isp
import net
import tcp
from ios import hash_password
from isp import Isp, Refused
from migrate import migrate
from test_devices import Term
from nat64 import checksum, pseudo4, pseudo6
from net import arp, ip_header, with_checksum
from rack import Rack

T = 1_000_000.0
LATER = T + 3600
SECRET = hash_password("pw")
PREFIX = "2a01:4f8:1:64::"

AS1 = """\
hostname as1
username neko privilege 15 secret 8 {s}
username fixed ip address 10.64.0.5 secret 8 {s}
username open ipv6 inbound secret 8 {s}
username capped quota 1 monthly secret 8 {s}
isdn switch-type primary-5ess
controller T1 0
 framing esf
 linecode b8zs
 pri-group timeslots 1-24
interface FastEthernet0
 ip address 10.64.1.2 255.255.255.0
interface Serial0:23
 isdn incoming-voice modem
ip route 0.0.0.0 0.0.0.0 10.64.1.1
line 1 96
 modem InOut
"""

R1 = """\
hostname r1
username neko privilege 15 secret 8 {s}
ipv6 unicast-routing
interface FastEthernet0/0
 ip address 10.64.1.1 255.255.255.0
 ip nat inside
interface FastEthernet0/1
 ip address 10.64.255.2 255.255.255.0
 ipv6 address fd64:ffff::2/64
 ip nat outside
ip nat inside source list 1 interface FastEthernet0/1 overload
ip nat inside source static tcp 10.64.0.5 80 interface FastEthernet0/1 8080
nat64 prefix stateful {p}/96
ip route 0.0.0.0 0.0.0.0 10.64.255.1
ip route 10.64.0.0 255.255.255.0 10.64.1.2
ipv6 route ::/0 fd64:ffff::1
access-list 1 permit 10.64.0.0 0.0.255.255
"""

SW1 = """\
hostname sw1
interface Vlan1
 ip address 10.64.1.3 255.255.255.0
ip default-gateway 10.64.1.1
"""


def a(s):
    return ipaddress.ip_address(s).packed


class Wire:
    """The uplink's far side: the server (10.64.255.1, fd64:ffff::1), which
    answers ARP and neighbour solicitations."""

    MAC = b"\x02\0\0\0\0\x01"
    IP = a("10.64.255.1")
    IP6 = a("fd64:ffff::1")

    def __init__(self):
        self.frames = []
        self.uplink = None
        self.router_mac = None

    def write(self, frame):
        self.frames.append(frame)
        kind = frame[12:14]
        if kind == b"\x08\x06" and frame[38:42] == self.IP and frame[20:22] == b"\0\1":
            self.uplink.from_wire(frame[6:12] + self.MAC + b"\x08\x06" + arp(2, self.MAC, self.IP, frame[6:12], frame[28:32]))
        elif kind == b"\x86\xdd" and frame[20] == 58:
            body = frame[54:]
            if body[0] == 135 and body[8:24] == self.IP6:
                src = frame[22:38]
                na = bytearray(struct.pack("!BBHI", 136, 0, 0, 0x60000000) + self.IP6 + bytes([2, 1]) + self.MAC)
                na[2:4] = struct.pack("!H", checksum(na, pseudo6(self.IP6, src, 58, len(na))))
                p = struct.pack("!IHBB16s16s", 0x60000000, len(na), 58, 255, self.IP6, src) + bytes(na)
                self.uplink.from_wire(frame[6:12] + self.MAC + b"\x86\xdd" + p)
            elif body[0] == 136:
                self.router_mac = frame[6:12]

    def ip(self):
        return [f[14:] for f in self.frames if f[12:14] == b"\x08\x00"]

    def ip6(self):
        return [f[14:] for f in self.frames if f[12:14] == b"\x86\xdd" and f[20] != 58]

    def send_ip(self, p):
        """`p` to the router's outside address (asked its MAC by ARP)."""
        macs = [f[6:12] for f in self.frames if f[12:14] == b"\x08\x06"]
        if not macs:
            ask = arp(1, self.MAC, self.IP, b"\0" * 6, a("10.64.255.2"))
            self.uplink.from_wire(net.BROADCAST + self.MAC + b"\x08\x06" + ask)
            self.pending = p
            return
        self.uplink.from_wire(macs[0] + self.MAC + b"\x08\x00" + p)

    def solicit(self, target):
        group = b"\xff\x02" + b"\0" * 9 + b"\x01\xff" + target[13:]
        ns = bytearray(struct.pack("!BBHI", 135, 0, 0, 0) + target + bytes([1, 1]) + self.MAC)
        ns[2:4] = struct.pack("!H", checksum(ns, pseudo6(self.IP6, group, 58, len(ns))))
        p = struct.pack("!IHBB16s16s", 0x60000000, len(ns), 58, 255, self.IP6, group) + bytes(ns)
        self.uplink.from_wire(b"\x33\x33\xff" + target[13:] + self.MAC + b"\x86\xdd" + p)

    def send_ip6(self, p):
        self.uplink.from_wire(self.router_mac + self.MAC + b"\x86\xdd" + p)


def udp_packet(src, dst, sport, dport, data=b"hello", ttl=64):
    u = struct.pack("!HHHH", sport, dport, 8 + len(data), 0) + data
    p = bytearray(ip_header(src, dst, net.UDP, len(u), ttl) + u)
    p[6] = 0x40
    with_checksum(p, 20)
    return bytes(p)


def udp6_packet(src, dst, sport, dport, data=b"hello"):
    u = bytearray(struct.pack("!HHHH", sport, dport, 8 + len(data), 0) + data)
    u[6:8] = struct.pack("!H", checksum(u, pseudo6(src, dst, 17, len(u))))
    return struct.pack("!IHBB16s16s", 0x60000000, len(u), 17, 64, src, dst) + bytes(u)


def tcp_segment(src, dst, sport, dport, seq, ack, flags, data=b"", window=8192):
    h = bytearray(struct.pack("!HHIIBBHHH", sport, dport, seq, ack, 5 << 4, flags, window, 0, 0) + data)
    h[16:18] = struct.pack("!H", checksum(h, pseudo4(src, dst, 6, len(h))))
    p = bytearray(ip_header(src, dst, 6, len(h), 64) + h)
    with_checksum(p, 20)
    return bytes(p)


def dhcp_discover(mac):
    m = struct.pack("!BBBB", 1, 1, 6, 0) + b"\x12\x34\x56\x78" + b"\0" * 4 + b"\0" * 16 + mac + b"\0" * 10
    m += b"\0" * 192 + b"\x63\x82\x53\x63" + bytes([53, 1, 1, 255])
    return b"\xff" * 6 + mac + b"\x08\x00" + udp_packet(b"\0" * 4, b"\xff" * 4, 68, 67, m)


class Call:
    """A caller's end of a call: what it's been sent, and how it ended."""

    def __init__(self, user, password="pw", peer="203.0.113.9"):
        self.user, self.password, self.peer = user, password, peer
        self.frames = []
        self.ended = None
        self.caller = None
        self.gw_mac = None

    def send(self, frame):
        self.frames.append(frame)
        if frame[12:14] == b"\x08\x06" and frame[20:22] == b"\0\2":
            self.gw_mac = frame[22:28]

    def hang_up(self, reason):
        self.ended = reason

    def ip(self):
        return [f[14:] for f in self.frames if f[12:14] == b"\x08\x00"]

    def resolve(self):
        c = self.caller
        self.caller.from_call(net.BROADCAST + c.mac + b"\x08\x06" + arp(1, c.mac, c.ip.packed, b"\0" * 6, a("10.64.0.1")))

    def send_ip(self, p):
        self.caller.from_call(self.gw_mac + self.caller.mac + b"\x08\x00" + p)


def build(directory, clock, as1=AS1, r1=R1):
    r = Rack()
    r.add("pdu-8", "A", 1, T)
    r.add("as5300", "A", 10, T, "as1")
    r.add("c2950-24", "A", 40, T, "sw1")
    r.add("c2621", "A", 38, T, "r1")
    for n, d in enumerate(("as1", "sw1", "r1"), 1):
        r.connect("power", ("pdu1", "Outlet %d" % n), (d, "Power"), T)
    r.connect("straight", ("demarc", "T1 1"), ("as1", "T1 0"), T)
    r.connect("straight", ("as1", "FastEthernet0"), ("sw1", "FastEthernet0/1"), T)
    r.connect("straight", ("r1", "FastEthernet0/0"), ("sw1", "FastEthernet0/2"), T)
    r.connect("straight", ("r1", "FastEthernet0/1"), ("uplink", "Internet"), T)
    r.save(os.path.join(directory, "rack.json"))
    os.makedirs(os.path.join(directory, "devices"))
    for name, text in (("as1", as1), ("r1", r1), ("sw1", SW1)):
        with open(os.path.join(directory, "devices", name), "w") as f:
            f.write(text.format(s=SECRET, p=PREFIX))
    wire = Wire()
    i = Isp(directory, asyncio.get_running_loop(), wire, lambda: clock[0], isp.Usage(None))
    i.telco.fail_delay = 0
    fast(i)
    wire.uplink = i.uplink
    return i, wire


async def no_wait(seconds):
    await asyncio.sleep(0)


def fast(i):
    """Calls ring and train at once, and go unpaced."""
    i.sleep = no_wait
    i.paced = False
    i.rng = random.Random(7)


async def settle(n=200):
    for _ in range(n):
        await asyncio.sleep(0)


class IspTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.clock = [LATER]
        self.isp, self.wire = build(self.tmp.name, self.clock)
        await self.isp.refresh()
        await settle()

    async def asyncTearDown(self):
        self.tmp.cleanup()

    async def dial(self, user, password="pw"):
        call = Call(user, password)
        call.caller = await self.isp.log_in(await self.isp.place(call))
        return call

    async def online(self, user):
        call = await self.dial(user)
        call.resolve()
        await settle()
        self.assertIsNotNone(call.gw_mac)
        return call

    async def test_booted(self):
        b = self.isp.net.behaviour("as1")
        self.assertTrue(b.up)
        self.assertEqual(b.config.hostname, "as1")
        self.assertTrue(b.interface_up("Serial0:23"))
        self.assertFalse(b.interface_up("Serial1:23"))
        self.assertEqual(self.isp.net.behaviour("r1").negotiated("FastEthernet0/1"), (100, "full"))

    async def test_call_dhcp_and_out(self):
        call = await self.dial("neko")
        c = call.caller
        self.assertEqual(c.ip, ipaddress.IPv4Address("10.64.0.2"))
        c.from_call(dhcp_discover(c.mac))
        await settle()
        offer = call.ip()[-1]
        self.assertEqual(offer[28 + 16 : 28 + 20], c.ip.packed)  # yiaddr, past IP's and UDP's headers
        call.resolve()
        await settle()
        call.send_ip(udp_packet(c.ip.packed, a("192.0.2.7"), 5000, 53))
        await settle()
        out = self.wire.ip()[-1]
        self.assertEqual(out[12:16], a("10.64.255.2"))
        self.assertEqual(out[16:20], a("192.0.2.7"))
        sport = struct.unpack("!H", out[20:22])[0]
        self.wire.send_ip(udp_packet(a("192.0.2.7"), a("10.64.255.2"), 53, sport, b"answer"))
        await settle()
        back = call.ip()[-1]
        self.assertEqual(back[16:20], c.ip.packed)
        self.assertEqual(back[28:], b"answer")

    async def test_refusals(self):
        with self.assertRaises(Refused) as e:
            await self.dial("neko", "wrong")
        self.assertTrue(e.exception.login_failed)
        with self.assertRaises(Refused):
            await self.dial("nobody")
        self.isp.usage.add("capped", "monthly", 2_000_000)
        with self.assertRaises(Refused) as e:
            await self.dial("capped")
        self.assertIn("used up", e.exception.why)

    async def test_no_carrier(self):
        call = await self.dial("neko")
        cable = self.isp.rack.plugged[("demarc", "T1 1")][0]
        self.isp.rack.throw_away(cable, LATER)
        await self.isp.refresh()
        self.assertEqual(call.ended, isp.NO_CARRIER)
        with self.assertRaises(Refused) as e:
            await self.dial("neko")
        self.assertEqual(e.exception.why, isp.NO_CARRIER)

    async def test_pri_must_match(self):
        con = self.isp.consoles["as1"]
        con.config.controllers[0].linecode = "ami"
        self.isp.net.behaviour("as1").reconfigured()
        with self.assertRaises(Refused) as e:
            await self.dial("neko")
        self.assertEqual(e.exception.why, isp.NO_CARRIER)

    async def test_no_hairpin(self):
        one = await self.online("neko")
        two = await self.online("open")
        one.send_ip(udp_packet(one.caller.ip.packed, two.caller.ip.packed, 1, 2))
        await settle()
        self.assertEqual(two.ip(), [])

    async def test_quota_hangs_up(self):
        call = await self.online("capped")
        self.isp.usage.add("capped", "monthly", 999_000)
        call.send_ip(udp_packet(call.caller.ip.packed, a("192.0.2.7"), 1, 2, b"x" * 1400))
        await settle()
        self.assertIn("used up", call.ended)

    async def test_power_off(self):
        call = await self.dial("neko")
        self.isp.rack.switch("as1", False, LATER)
        await self.isp.refresh()
        self.assertEqual(call.ended, isp.NO_CARRIER)
        self.isp.rack.switch("as1", True, LATER)
        await self.isp.refresh()
        with self.assertRaises(Refused):
            await self.dial("neko")  # booting
        self.clock[0] += 120
        await self.isp.refresh()
        await self.dial("neko")

    async def test_static_forward(self):
        call = await self.online("fixed")
        self.assertEqual(call.caller.ip, ipaddress.IPv4Address("10.64.0.5"))
        self.wire.send_ip(b"")  # (asks the router's MAC)
        await settle()
        syn = tcp_segment(a("192.0.2.7"), a("10.64.255.2"), 40000, 8080, 1, 0, tcp.SYN)
        self.wire.send_ip(syn)
        await settle()
        got = call.ip()[-1]
        self.assertEqual(got[16:20], a("10.64.0.5"))
        self.assertEqual(struct.unpack("!H", got[22:24])[0], 80)

    async def test_nat64(self):
        self.wire.solicit(a("fd64:ffff::2"))
        await settle()
        self.assertIsNotNone(self.wire.router_mac)
        shut = await self.online("neko")
        opened = await self.online("open")
        far = a("2001:db8::7")
        for call in (shut, opened):
            dst = a(PREFIX + str(call.caller.ip))
            self.wire.send_ip6(udp6_packet(far, dst, 7000, 9000, b"from v6"))
        await settle()
        self.assertEqual(shut.ip(), [])
        got = opened.ip()[-1]
        self.assertEqual(got[12:16], a("100.64.0.1"))
        self.assertEqual(got[28:], b"from v6")
        opened.send_ip(udp_packet(opened.caller.ip.packed, a("100.64.0.1"), 9000, 7000, b"back"))
        await settle()
        out = self.wire.ip6()[-1]
        self.assertEqual(out[8:24], a(PREFIX + str(opened.caller.ip)))
        self.assertEqual(out[24:40], far)
        self.assertEqual(out[48:], b"back")

    async def test_ping_switch(self):
        call = await self.online("neko")
        echo = bytearray(ip_header(call.caller.ip.packed, a("10.64.1.3"), net.ICMP, 8, 64) + struct.pack("!BBHHH", 8, 0, 0, 1, 1))
        with_checksum(echo, 20)
        call.send_ip(bytes(echo))
        await settle(400)
        replies = [p for p in call.ip() if p[9] == net.ICMP and p[20] == 0]
        self.assertTrue(replies)
        self.assertEqual(replies[-1][12:16], a("10.64.1.3"))

    async def test_telnet(self):
        call = await self.online("neko")
        me, gw = call.caller.ip.packed, a("10.64.0.1")
        call.send_ip(tcp_segment(me, gw, 33000, 23, 100, 0, tcp.SYN))
        await settle()
        synack = call.ip()[-1]
        self.assertEqual(synack[33] & (tcp.SYN | tcp.ACK), tcp.SYN | tcp.ACK)
        their = struct.unpack("!I", synack[24:28])[0]
        call.send_ip(tcp_segment(me, gw, 33000, 23, 101, their + 1, tcp.ACK))
        await settle(400)
        text = b"".join(p[40:] for p in call.ip() if p[9] == 6 and p[12:16] == gw)
        self.assertIn(b"User Access Verification", text)
        self.assertIn(b"Username: ", text)

    async def test_tcp_retransmits_and_closes(self):
        call = await self.online("neko")
        me, gw = call.caller.ip.packed, a("10.64.0.1")
        call.send_ip(tcp_segment(me, gw, 33001, 23, 500, 0, tcp.SYN))
        await settle()
        n = len(call.ip())
        self.clock[0] += 1.5
        await self.isp.tick()
        await settle()
        again = call.ip()[n:]
        self.assertTrue(again and again[-1][33] & tcp.SYN)
        their = struct.unpack("!I", again[-1][24:28])[0]
        call.send_ip(tcp_segment(me, gw, 33001, 23, 501, their + 1, tcp.ACK))
        await settle(400)
        data = [p for p in call.ip() if p[9] == 6 and len(p) > 40 and not p[33] & tcp.SYN]
        self.assertTrue(data)
        sent = sum(len(p) - 40 for p in data)
        # Not acknowledged: all of it comes again.
        before = len(call.ip())
        self.clock[0] += 1.5
        await self.isp.tick()
        await settle()
        self.assertEqual(sum(len(p) - 40 for p in call.ip()[before:] if p[9] == 6), sent)
        # Acknowledged, then closed from here: FIN, and the session ends.
        call.send_ip(tcp_segment(me, gw, 33001, 23, 501, their + 1 + sent, tcp.ACK | tcp.FIN))
        await settle(400)
        last = call.ip()[-1]
        self.assertTrue(last[33] & tcp.FIN)
        b = self.isp.net.behaviour("as1")
        self.assertEqual([c.state for c in b.tcp.conns.values()], ["last-ack"])
        call.send_ip(tcp_segment(me, gw, 33001, 23, 502, struct.unpack("!I", last[24:28])[0] + 1, tcp.ACK))
        await settle()
        self.assertEqual(b.tcp.conns, {})

    async def test_closed_port_resets(self):
        call = await self.online("neko")
        call.send_ip(tcp_segment(call.caller.ip.packed, a("10.64.0.1"), 33002, 80, 1, 0, tcp.SYN))
        await settle()
        self.assertTrue(call.ip()[-1][33] & tcp.RST)

    def laptop(self):
        """A Telnet connection's ends, for inf-eth0's connect."""
        reader = asyncio.StreamReader()
        out = []

        class W:
            def write(self, b):
                out.append(b)

            async def drain(self):
                pass

            def close(self):
                out.append(b"<closed>")

            def is_closing(self):
                return False

            def get_extra_info(self, name, default=None):
                return ("127.0.0.1", 1) if name == "peername" else default

        sh = type("Sh", (), {"reader": reader, "writer": W(), "out": lambda self, t="": out.append(t.encode() + b"\n")})()
        return sh, reader, out

    async def test_connect(self):
        sh, reader, out = self.laptop()
        task = asyncio.ensure_future(self.isp.telco.connect_console(sh, "AS1"))
        reader.feed_data(b"\r\nshow version\r\n")
        await settle()
        reader.feed_data(b"\x1ex")
        await task
        text = b"".join(out)
        self.assertIn(b"\xff\xfb\x01", text)  # WILL ECHO: the console echoes
        self.assertIn(b"as1>show version", text)
        self.assertIn(b"as1 uptime is", text)
        self.assertNotIn(b"<closed>", text)
        # The exec is the line's: it's still there for whoever's next.
        sh, reader, out = self.laptop()
        task = asyncio.ensure_future(self.isp.telco.connect_console(sh, "as1"))
        reader.feed_data(b"\r\nenable\r\n")
        await settle()
        reader.feed_data(b"\x1ex")
        await task
        text = b"".join(out)
        self.assertNotIn(b"Press RETURN", text)
        self.assertIn(b"as1#", text)  # no enable secret: the console needs none

    async def test_console_login_and_speed(self):
        await self.as1("configure terminal", "line con 0", "login local", "end")
        line = self.isp.net.behaviour("as1").con_line
        heard = []
        tap = type("Tap", (), {"speed": 9600, "heard": lambda self, b: heard.append(b)})()
        line.taps.append(tap)
        line.heard(b"\r", 9600)
        await settle()
        self.assertIn(b"Username: ", b"".join(heard))
        line.heard(b"neko\r", 9600)
        await settle()
        line.heard(b"pw\r", 9600)
        for _ in range(500):  # the password's checked in a thread
            if b"".join(heard).endswith(b"#"):
                break
            await asyncio.sleep(0.01)
        text = b"".join(heard)
        self.assertNotIn(b"pw", text.split(b"Password: ")[-1])  # not echoed
        self.assertTrue(text.endswith(b"as1#"), text[-40:])
        # At the wrong speed, what's sent is garbage both ways.
        heard.clear()
        tap.speed = 19200
        line.write("hello\n")
        self.assertNotIn(b"hello", b"".join(heard))
        line.heard(b"show version\r", 19200)
        await settle()
        self.assertNotIn(b"as1 uptime", b"".join(heard))

    async def test_boot(self):
        b = self.isp.net.behaviour("as1")
        heard = []
        tap = type("Tap", (), {"speed": 9600, "heard": lambda self, d: heard.append(d)})()
        b.con_line.taps.append(tap)
        self.isp.rack.switch("as1", False, self.clock[0])
        await self.isp.tick()
        self.assertFalse(b.up)
        self.isp.rack.switch("as1", True, self.clock[0])
        await self.isp.tick()
        text = b"".join(heard)
        self.assertIn(b"System Bootstrap", text)
        self.assertNotIn(b"[OK]", text)
        b.con_line.heard(b"\r", 9600)  # nobody's listening yet
        self.clock[0] += 60
        await self.isp.tick()
        self.assertIn(b"#" * 10 + b" [OK]", b"".join(heard))
        self.assertNotIn(b"Press RETURN", b"".join(heard))
        self.assertIsNone(b.con_line.session)
        self.clock[0] += 40
        await self.isp.tick()
        await settle()
        text = b"".join(heard)
        self.assertTrue(b.up)
        self.assertIn(b"IOS (tm) 5300 Software", text)
        self.assertIn(b"Press RETURN to get started!", text)
        self.assertGreater(text.index(b"%LINK-3-UPDOWN: Interface FastEthernet0, changed state to up"),
                           text.index(b"Press RETURN"))

    async def as1(self, *lines):
        t = Term(self.isp.consoles["as1"])
        for line in lines:
            await t.execute(line)
        return "\n".join(t.lines)

    async def test_trains(self):
        b = self.isp.net.behaviour("as1")
        seen = []

        async def sleep(seconds):
            seen.append((b.modems[0].state, seconds))
            await asyncio.sleep(0)

        self.isp.sleep = sleep
        call = await self.online("neko")
        m = call.caller.modem
        self.assertEqual(seen, m.training.phases)
        self.assertEqual((m.name, m.tty, m.state, call.caller.line), ("1/0", 1, "conn", 1))
        self.assertEqual(b.calls_on(0), 1)
        out = await self.as1("show modem")
        self.assertIn("* 1/0  %s" % m.training.modulation, out)
        self.assertIn("%d/%d" % (m.training.rx, m.training.tx), out)
        self.assertIn("Conn", out)
        self.assertIn("As1", await self.as1("show caller"))
        self.assertIn("Modem 1/0", "\n".join(b.describe(call.caller)))
        call.caller.disconnect()
        self.assertEqual((m.state, m.call), ("idle", None))
        self.assertEqual(b.calls_on(0), 0)

    async def test_paced_at_the_trained_rate(self):
        call = await self.online("neko")
        c = call.caller
        tr = c.modem.training
        self.assertEqual((c.tx.rate(), c.rx.rate()), (tr.rx, tr.tx))
        self.isp.net.behaviour("as1").config.users["neko"].bandwidth = 16
        self.assertEqual((c.tx.rate(), c.rx.rate()), (16000, 16000))

    async def test_full_speed(self):
        call = await self.online("neko")
        c, other = call.caller, (await self.online("open")).caller
        self.assertIn("full-speed", await self.as1("conf t", "username neko full-speed", "end", "show running-config"))
        self.assertEqual((c.tx.rate(), c.rx.rate(), c.tx.latency), (100_000_000, 100_000_000, 0))
        tr = other.modem.training
        self.assertEqual((other.tx.rate(), other.rx.rate()), (tr.rx, tr.tx))
        self.assertIn("full speed", "\n".join(self.isp.net.behaviour("as1").describe(c)))
        # A bandwidth of its own still holds it.
        await self.as1("conf t", "username neko bandwidth 2000", "end")
        self.assertEqual((c.tx.rate(), c.rx.rate()), (2_000_000, 2_000_000))
        await self.as1("conf t", "no username neko full-speed bandwidth", "end")
        tr = c.modem.training
        self.assertEqual((c.tx.rate(), c.rx.rate(), c.tx.latency), (tr.rx, tr.tx, self.isp.latency))
        self.assertNotIn("full-speed", await self.as1("show running-config"))

    async def test_lines_must_answer(self):
        b = self.isp.net.behaviour("as1")
        for n in b.config.lines:
            b.config.lines[n] = None
        with self.assertRaises(Refused) as e:
            await self.isp.place(Call("neko"))
        self.assertEqual(e.exception.why, isp.NO_CARRIER)
        self.assertTrue(all(m.call is None for m in b.modems))
        self.assertEqual(b.modems[0].incoming, 1)
        self.assertIn("Off", await self.as1("show modem"))

    async def test_line_config(self):
        out = await self.as1("configure terminal", "line 5 8", "no modem InOut", "end", "show running-config")
        self.assertIn("line 1 4\n modem InOut", out)
        self.assertIn("line 9 96\n modem InOut", out)
        self.assertFalse(self.isp.net.behaviour("as1").config.answers(6))

    async def test_failed_login_frees_the_modem(self):
        b = self.isp.net.behaviour("as1")
        call = Call("neko", "wrong")
        m = await self.isp.place(call)
        self.assertEqual(m.state, "conn")
        with self.assertRaises(Refused):
            await self.isp.log_in(m)
        self.assertEqual(m.state, "idle")
        self.assertEqual(b.calls_on(0), 0)

    async def test_t1_down_while_training(self):
        b = self.isp.net.behaviour("as1")
        gate = asyncio.Event()

        async def sleep(seconds):
            await gate.wait()

        self.isp.sleep = sleep
        placing = asyncio.ensure_future(self.isp.place(Call("neko")))
        await settle()
        self.assertEqual(b.modems[0].state, "ring")
        b.link("T1 0", False)
        gate.set()
        with self.assertRaises(Refused) as e:
            await placing
        self.assertEqual(e.exception.why, isp.NO_CARRIER)
        self.assertEqual(b.modems[0].state, "idle")

    async def test_busy_when_modems_are(self):
        b = self.isp.net.behaviour("as1")
        for m in b.modems:
            m.call = object()
            m.t1 = 9
        with self.assertRaises(Refused) as e:
            await self.isp.place(Call("neko"))
        self.assertEqual(e.exception.why, isp.BUSY)

    async def vlan10(self):
        """VLAN 10, from as1 (its Fa0.10, 10.64.10.2, and a pool) through
        sw1's trunks to r1 (its Fa0/0.10, 10.64.10.1, the gateway), and
        alice and bob on it."""
        await self.as1("configure terminal", "interface FastEthernet0.10", "encapsulation dot1Q 10",
                       "ip address 10.64.10.2 255.255.255.0", "exit", "ip dhcp pool LAN10",
                       " network 10.64.10.0 255.255.255.0", " default-router 10.64.10.1", " dns-server 1.1.1.1", "exit",
                       "username alice vlan 10 secret 0 pw", "username bob vlan 10 secret 0 pw", "end")
        for id, lines in (("sw1", ("vlan 10", "exit", "interface fa0/1", "switchport mode trunk",
                                   "interface fa0/2", "switchport mode trunk")),
                          ("r1", ("interface fa0/0.10", "encapsulation dot1Q 10", "ip address 10.64.10.1 255.255.255.0",
                                  "ip nat inside"))):
            t = Term(self.isp.consoles[id])
            for line in ("configure terminal",) + lines + ("end",):
                await t.execute(line)
            self.assertFalse([l for l in t.lines if l.startswith("%")], t.lines)

    def vlan_arp(self, call, ip):
        c = call.caller
        call.caller.from_call(net.BROADCAST + c.mac + b"\x08\x06" + arp(1, c.mac, c.ip.packed, b"\0" * 6, a(ip)))

    async def test_vlan_callers(self):
        await self.vlan10()
        alice, bob = await self.dial("alice"), await self.dial("bob")
        carol = await self.online("neko")
        self.assertIn(alice.caller.ip, ipaddress.ip_network("10.64.10.0/24"))
        self.assertNotIn(alice.caller.ip, (ipaddress.ip_address("10.64.10.1"), ipaddress.ip_address("10.64.10.2")))
        # Its address is the VLAN's pool's, with its router.
        alice.caller.from_call(dhcp_discover(alice.caller.mac))
        await settle()
        offer = alice.ip()[-1]
        self.assertEqual(offer[28 + 16 : 28 + 20], alice.caller.ip.packed)
        self.assertIn(bytes([3, 4]) + a("10.64.10.1"), offer)
        # One segment: bob sees alice's broadcast; carol, on Dialer0, doesn't.
        n = len(carol.frames)
        self.vlan_arp(alice, str(bob.caller.ip))
        await settle()
        self.assertTrue(any(f[12:14] == b"\x08\x06" and f[6:12] == alice.caller.mac for f in bob.frames))
        self.assertEqual(len(carol.frames), n)
        # And alice reaches bob directly.
        alice.caller.from_call(bob.caller.mac + alice.caller.mac + b"\x08\x00" +
                               udp_packet(alice.caller.ip.packed, bob.caller.ip.packed, 1, 2, b"hi bob"))
        await settle()
        self.assertTrue(any(p[28:] == b"hi bob" for p in bob.ip()))
        out = await self.as1("show caller user alice")
        self.assertIn("bridged onto VLAN 10", out)

    async def test_vlan_caller_out_through_its_gateway(self):
        await self.vlan10()
        alice = await self.dial("alice")
        self.vlan_arp(alice, "10.64.10.1")  # r1, across sw1
        await settle(400)
        self.assertEqual(alice.gw_mac, net.device_mac("r1", 0))
        echo = bytearray(ip_header(alice.caller.ip.packed, a("10.64.1.3"), net.ICMP, 8, 64) + struct.pack("!BBHHH", 8, 0, 0, 1, 1))
        with_checksum(echo, 20)
        alice.send_ip(bytes(echo))  # sw1's own address, routed by r1
        await settle(600)
        replies = [p for p in alice.ip() if p[9] == net.ICMP and p[20] == 0]
        self.assertTrue(replies)
        self.assertEqual(replies[-1][12:16], a("10.64.1.3"))

    async def test_vlan_ipv6(self):
        """A VLAN with a /64 of its own, r1's to advertise: its callers have
        addresses in it, reach each other and the Internet, and only what
        answers them comes in."""
        await self.vlan10()
        t = Term(self.isp.consoles["r1"])
        for line in ("configure terminal", "interface fa0/0.10", "ipv6 address 2a01:4f8:1:65::1/64", "end"):
            await t.execute(line)
        self.assertFalse([l for l in t.lines if l.startswith("%")], t.lines)
        self.wire.solicit(a("fd64:ffff::2"))
        alice, bob = await self.dial("alice"), await self.dial("bob")
        r1 = self.isp.net.devices["r1"]
        r1.tick(r1.now + 1000)
        await settle(600)
        far, own = a("2600:1f18::7"), {}
        for call in (alice, bob):
            ra, = [f for f in call.frames if f[12:14] == b"\x86\xdd" and f[54] == 134]
            self.assertEqual(ra[6:12], net.device_mac("r1", 0))
            self.assertEqual(ra[14 + 72 + 3], 0xC0)
            own[call] = ra[14 + 88 : 14 + 96] + ip6.eui64(call.caller.mac)
            # Who asks for it is told (r1 asks before it sends anything on).
            na = struct.pack("!BBHI", 136, 0, 0, 0x60000000) + own[call] + b"\2\1" + call.caller.mac
            gw = a("2a01:4f8:1:65::1")
            r1.nd[(r1.interfaces["FastEthernet0/0.10"], own[call])] = (call.caller.mac, r1.now + 1000)
            call.caller.from_call(ra[6:12] + call.caller.mac + b"\x86\xdd" + ip6.packet(own[call], gw, 58, 255, ip6.icmp6_message(own[call], gw, na)))
        got = lambda call: [f[62:] for f in call.frames if f[12:14] == b"\x86\xdd" and f[20] == 17]
        c = alice.caller
        c.from_call(net.device_mac("r1", 0) + c.mac + b"\x86\xdd" + udp6_packet(own[alice], far, 5000, 53, b"ask"))
        c.from_call(bob.caller.mac + c.mac + b"\x86\xdd" + udp6_packet(own[alice], own[bob], 1, 2, b"hi bob"))
        await settle(600)
        self.assertEqual(self.wire.ip6()[-1][48:], b"ask")
        self.assertEqual(got(bob), [b"hi bob"])
        self.wire.send_ip6(udp6_packet(far, own[alice], 53, 5000, b"answer"))
        self.wire.send_ip6(udp6_packet(far, own[alice], 53, 5001, b"unasked"))
        self.wire.send_ip6(udp6_packet(far, own[bob], 53, 5000, b"unasked"))
        await settle(600)
        self.assertEqual((got(alice), got(bob)), ([b"answer"], [b"hi bob"]))

    async def test_callers_still_dont_meet(self):
        await self.vlan10()
        alice, carol = await self.dial("alice"), await self.online("neko")
        carol.send_ip(udp_packet(carol.caller.ip.packed, alice.caller.ip.packed, 1, 2, b"hi alice"))
        await settle(400)
        self.assertFalse(any(p[28:] == b"hi alice" for p in alice.ip()))

    async def test_vlan_without_its_subinterface(self):
        await self.as1("configure terminal", "username alice vlan 20 secret 0 pw", "end")
        with self.assertRaises(Refused) as e:
            await self.dial("alice")
        self.assertEqual(e.exception.why, isp.NOT_ACCEPTING)

LEGACY = """\
hostname inf-eth0
enable secret 0 hunter2
username neko privilege 15 secret 0 pw
username alice bandwidth 512 quota 2000 monthly max-sessions 1 ip address 10.64.0.5 ipv6 inbound secret 0 pw
ip dhcp pool DIALUP
 dns-server 1.1.1.1 8.8.8.8
 lease 0 12
interface Dialer0
 description callers
 bandwidth 2000
 max-calls per-user 1
nat64 prefix stateful {p}/96
ip nat inside source static tcp 10.64.0.5 80 interface Ethernet0 8080
banner motd ^CHello there^C
line vty 0 7
 exec-timeout 30 0
"""


class MigrateTest(unittest.IsolatedAsyncioTestCase):
    """The first start of a server that was the access server itself."""

    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = self.tmp.name
        self.config = os.path.join(d, "startup-config")
        with open(self.config, "w") as f:
            f.write(LEGACY.format(p=PREFIX))
        errors = []
        self.assertTrue(await migrate(d, self.config, LATER, errors.append))
        self.assertEqual(errors, [])
        self.clock = [LATER]
        self.wire = Wire()
        self.isp = Isp(d, asyncio.get_running_loop(), self.wire, lambda: self.clock[0], isp.Usage(None), self.config)
        self.isp.telco.fail_delay = 0
        fast(self.isp)
        self.wire.uplink = self.isp.uplink
        await self.isp.telco_console.load()
        await self.isp.refresh()
        await settle()

    async def asyncTearDown(self):
        self.tmp.cleanup()

    async def test_once(self):
        self.assertFalse(await migrate(self.tmp.name, self.config, LATER))
        self.assertTrue(os.path.exists(self.config + ".legacy"))

    async def test_up_at_once(self):
        for id in ("as1", "sw1", "r1", "ts1"):
            self.assertTrue(self.isp.net.behaviour(id).up, id)
        links = {(l.a, l.b): l.up for l in self.isp.rack.links(LATER)}
        self.assertTrue(all(links.values()), links)
        self.assertIn((("as1", "Console"), ("ts1", "Line 1")), links)

    async def test_consoles_through_ts1(self):
        ts = self.isp.net.behaviour("ts1")
        self.assertEqual(ts.config.hosts["sw1"], (2002, ipaddress.IPv4Address("10.64.1.4")))
        self.isp.net.behaviour("as1").con_line.write("as1 talks\n")
        self.assertFalse(ts.ttys[1].exec)  # no exec on its lines
        self.assertIn(2001, ts.tcp.listeners)
        self.assertEqual(self.isp.net.behaviour("as1").config.con_login, "local")

    async def test_accounts(self):
        telco = self.isp.telco_console.config
        self.assertEqual(sorted(telco.users), ["neko"])
        self.assertEqual(telco.users["neko"].priv, 15)
        self.assertEqual(str(telco.prefix6), PREFIX + "/96")
        as1 = self.isp.net.behaviour("as1").config
        self.assertEqual(sorted(as1.users), ["alice", "neko"])
        alice = as1.users["alice"]
        self.assertEqual((alice.bandwidth, alice.quota, alice.sessions, alice.inbound6), (512, 2000, 1, True))
        self.assertEqual(as1.motd, "Hello there")
        for id in ("r1", "sw1"):
            self.assertEqual(sorted(self.isp.net.behaviour(id).config.users), ["neko"])

    async def dial(self, user):
        call = Call(user)
        call.caller = await self.isp.log_in(await self.isp.place(call))
        call.resolve()
        await settle()
        return call

    async def test_forward_and_nat64(self):
        call = await self.dial("alice")
        self.assertEqual(call.caller.ip, ipaddress.IPv4Address("10.64.0.5"))
        self.wire.send_ip(b"")
        await settle()
        self.wire.send_ip(tcp_segment(a("192.0.2.7"), a("10.64.255.2"), 40000, 8080, 1, 0, tcp.SYN))
        await settle()
        got = call.ip()[-1]
        self.assertEqual((got[16:20], struct.unpack("!H", got[22:24])[0]), (a("10.64.0.5"), 80))
        self.wire.solicit(a("fd64:ffff::2"))
        await settle()
        self.wire.send_ip6(udp6_packet(a("2001:db8::7"), a(PREFIX + "10.64.0.5"), 7000, 9000, b"v6"))
        await settle()
        self.assertEqual(call.ip()[-1][28:], b"v6")

    async def test_out(self):
        call = await self.dial("neko")
        call.send_ip(udp_packet(call.caller.ip.packed, a("192.0.2.9"), 5000, 53, b"q"))
        await settle()
        out = self.wire.ip()[-1]
        self.assertEqual((out[12:16], out[16:20]), (a("10.64.255.2"), a("192.0.2.9")))


if __name__ == "__main__":
    unittest.main()
