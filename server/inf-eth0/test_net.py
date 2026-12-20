"""Tests of the rack's network (net.py): python3 -m unittest test_net"""

import ipaddress
import struct
import unittest

import net
from net import ETH_ARP, ETH_IP, ICMP, TCP, UDP, Bridge, Interface, Net, Router, Uplink, arp, ip_header, valid_ip, with_checksum
from rack import Rack

T = 1_000_000.0
LATER = T + 3600


class Loop:
    def __init__(self):
        self.q = []

    def call_soon(self, fn, *a):
        self.q.append((fn, a))

    def run(self):
        n = 0
        while self.q:
            fn, a = self.q.pop(0)
            fn(*a)
            n += 1
            assert n < 100000


class Wire:
    """The uplink's far side: what reaches it, and a host there (the
    server, 10.64.255.1) that answers ARP."""

    MAC = b"\x02\0\0\0\0\x01"
    IP = bytes([10, 64, 255, 1])

    def __init__(self):
        self.frames = []
        self.uplink = None

    def write(self, frame):
        self.frames.append(frame)
        if frame[12:14] == b"\x08\x06" and frame[38:42] == self.IP and frame[20:22] == b"\0\1":
            self.uplink.from_wire(frame[6:12] + self.MAC + b"\x08\x06" + arp(2, self.MAC, self.IP, frame[6:12], frame[28:32]))

    def ip(self):
        return [f[14:] for f in self.frames if f[12:14] == b"\x08\x00"]


def udp_packet(src, dst, sport, dport, data=b"hello", ttl=64):
    u = struct.pack("!HHHH", sport, dport, 8 + len(data), 0) + data
    p = bytearray(ip_header(src, dst, UDP, len(u), ttl) + u)
    p[6] = 0x40
    with_checksum(p, 20)
    return bytes(p)


def a(s):
    return ipaddress.IPv4Address(s).packed


class Host(net.Device):
    """A host on an Ethernet port: an address, a gateway, and what it got."""

    def __init__(self, n, id, port, mac, ip, gw):
        super().__init__(n, id)
        self.port, self.mac, self.ip, self.gw = port, mac, a(ip), a(gw)
        self.got = []
        self.gw_mac = None

    def receive(self, port, frame):
        kind = frame[12:14]
        if kind == b"\x08\x06":
            if frame[20:22] == b"\0\1" and frame[38:42] == self.ip:
                self.send(self.port, frame[6:12] + self.mac + b"\x08\x06" + arp(2, self.mac, self.ip, frame[6:12], frame[28:32]))
            elif frame[20:22] == b"\0\2":
                self.gw_mac = frame[22:28]
        elif kind == b"\x08\x00" and frame[0:6] == self.mac:
            self.got.append(frame[14:])

    def resolve(self):
        self.send(self.port, net.BROADCAST + self.mac + b"\x08\x06" + arp(1, self.mac, self.ip, b"\0" * 6, self.gw))

    def ip_send(self, p):
        self.send(self.port, self.gw_mac + self.mac + b"\x08\x00" + p)


def isp():
    """A router (its FastEthernet0/0 inside, 10.64.0.1/24, its 0/1 outside,
    10.64.255.2/24, NATing 10.64.0.0/24) behind a switch whose port 2 has
    a host (10.64.0.5), the uplink crossed over to the router."""
    r = Rack()
    r.add("pdu-8", "A", 1, T)
    r.add("c2950-24", "A", 40, T)
    r.add("c2621", "A", 38, T)
    r.connect("power", ("pdu1", "Outlet 1"), ("sw1", "Power"), T)
    r.connect("power", ("pdu1", "Outlet 2"), ("r1", "Power"), T)
    r.connect("straight", ("sw1", "FastEthernet0/1"), ("r1", "FastEthernet0/0"), T)
    r.connect("straight", ("r1", "FastEthernet0/1"), ("uplink", "Internet"), T)
    for port in ("FastEthernet0/0", "FastEthernet0/1"):
        r.configure(("r1", port), T, shutdown=False)
    loop, clock = Loop(), [LATER]
    n = Net(r, loop, lambda: clock[0], seed=1)
    sw = Bridge(n, "sw1", ["FastEthernet0/%d" % i for i in range(1, 25)])
    rt = Router(n, "r1")
    inside = rt.add_interface(Interface("FastEthernet0/0", "FastEthernet0/0", net.device_mac("r1", 0)))
    outside = rt.add_interface(Interface("FastEthernet0/1", "FastEthernet0/1", net.device_mac("r1", 1)))
    inside.ip = ipaddress.IPv4Interface("10.64.0.1/24")
    outside.ip = ipaddress.IPv4Interface("10.64.255.2/24")
    inside.nat, outside.nat = "inside", "outside"
    rt.nat_outside = outside
    rt.nat_acl = [(True, ipaddress.IPv4Network("10.64.0.0/24"))]
    rt.routes.append((ipaddress.IPv4Network("0.0.0.0/0"), ipaddress.IPv4Address("10.64.255.1"), None))
    wire = Wire()
    up = Uplink(n, "uplink", wire)
    wire.uplink = up
    host = Host(n, "pc", "eth0", b"\x02\0\0\0\0\x05", "10.64.0.5", "10.64.0.1")
    for id, b in (("sw1", sw), ("r1", rt), ("uplink", up)):
        n.attach(id, b)
    n.refresh()
    # The host isn't in the rack's model: it's on the switch's port 2 by
    # a link of the test's own.
    n.attach("pc", host)
    host.start()
    n.extra[("pc", "eth0")] = ("sw1", "FastEthernet0/2")
    n.extra[("sw1", "FastEthernet0/2")] = ("pc", "eth0")
    n.refresh()
    host.resolve()
    loop.run()
    return r, n, loop, clock, sw, rt, host, wire


class Bridging(unittest.TestCase):
    def test_learns_and_forwards(self):
        r, n, loop, clock, sw, rt, host, wire = isp()
        self.assertEqual(host.gw_mac, net.device_mac("r1", 0))
        self.assertEqual(sw.macs[(1, host.mac)][0], "FastEthernet0/2")
        self.assertEqual(sw.macs[(1, host.gw_mac)][0], "FastEthernet0/1")

    def test_power_loss_forgets(self):
        r, n, loop, clock, sw, rt, host, wire = isp()
        r.unplug("c1", 1, clock[0])
        n.refresh()
        self.assertFalse(sw.up)
        self.assertEqual(sw.macs, {})


class Routing(unittest.TestCase):
    def setUp(self):
        self.r, self.n, self.loop, self.clock, self.sw, self.rt, self.host, self.wire = isp()

    def test_ping_the_gateway(self):
        body = struct.pack("!BBHHH", 8, 0, 0, 7, 1) + b"ping"
        p = bytearray(ip_header(self.host.ip, a("10.64.0.1"), ICMP, len(body), 64) + body)
        with_checksum(p, 20)
        self.host.ip_send(bytes(p))
        self.loop.run()
        self.assertEqual(len(self.host.got), 1)
        self.assertEqual(self.host.got[0][20], 0)  # echo reply

    def test_out_through_nat_and_back(self):
        self.host.ip_send(udp_packet(self.host.ip, a("1.1.1.1"), 5000, 53))
        self.loop.run()
        out = self.wire.ip()
        self.assertEqual(len(out), 1)
        p = out[0]
        self.assertIsNotNone(valid_ip(p))
        self.assertEqual(p[12:16], a("10.64.255.2"))
        self.assertEqual(p[8], 63)
        sport = struct.unpack("!H", p[20:22])[0]
        self.assertEqual(sport, 5000)
        # The answer, from the Internet.
        reply = udp_packet(a("1.1.1.1"), a("10.64.255.2"), 53, sport, b"answer")
        self.wire.uplink.from_wire(net.device_mac("r1", 1) + Wire.MAC + b"\x08\x00" + reply)
        self.loop.run()
        self.assertEqual(len(self.host.got), 1)
        got = self.host.got[0]
        self.assertIsNotNone(valid_ip(got))
        self.assertEqual(got[16:20], self.host.ip)
        self.assertEqual(struct.unpack("!H", got[22:24])[0], 5000)
        self.assertTrue(got.endswith(b"answer"))

    def test_static_forward(self):
        self.rt.nat.statics.append((TCP, self.host.ip, 80, 8080))
        seg = struct.pack("!HHIIBBHHH", 40000, 8080, 1, 0, 5 << 4, 0x02, 1000, 0, 0)
        p = bytearray(ip_header(a("8.8.8.8"), a("10.64.255.2"), TCP, len(seg), 50) + seg)
        with_checksum(p, 20)
        self.wire.uplink.from_wire(net.device_mac("r1", 1) + Wire.MAC + b"\x08\x00" + bytes(p))
        self.loop.run()
        self.assertEqual(len(self.host.got), 1)
        self.assertEqual(struct.unpack("!H", self.host.got[0][22:24])[0], 80)

    def test_unsolicited_from_outside_goes_nowhere(self):
        p = udp_packet(a("8.8.8.8"), a("10.64.255.2"), 53, 6000)
        self.wire.uplink.from_wire(net.device_mac("r1", 1) + Wire.MAC + b"\x08\x00" + p)
        self.loop.run()
        self.assertEqual(self.host.got, [])

    def test_ttl_exceeded(self):
        self.host.ip_send(udp_packet(self.host.ip, a("1.1.1.1"), 5000, 33434, ttl=1))
        self.loop.run()
        self.assertEqual(len(self.host.got), 1)
        self.assertEqual(self.host.got[0][20], 11)
        self.assertEqual(self.host.got[0][12:16], a("10.64.0.1"))

    def test_error_from_outside_comes_back_translated(self):
        self.host.ip_send(udp_packet(self.host.ip, a("1.1.1.1"), 5000, 33434))
        self.loop.run()
        sent = self.wire.ip()[0]
        body = struct.pack("!BBHHH", 3, 3, 0, 0, 0) + sent[:28]
        q = bytearray(ip_header(a("1.1.1.1"), a("10.64.255.2"), ICMP, len(body), 50) + body)
        with_checksum(q, 20)
        self.wire.uplink.from_wire(net.device_mac("r1", 1) + Wire.MAC + b"\x08\x00" + bytes(q))
        self.loop.run()
        got = self.host.got[0]
        self.assertEqual((got[16:20], got[20]), (self.host.ip, 3))
        self.assertEqual(got[28 + 12 : 28 + 16], self.host.ip)
        self.assertEqual(struct.unpack("!H", got[48:50])[0], 5000)

    def test_link_down_stops_it(self):
        self.r.unplug("c3", 0, self.clock[0])
        self.n.refresh()
        self.host.ip_send(udp_packet(self.host.ip, a("1.1.1.1"), 5000, 53))
        self.loop.run()
        self.assertEqual(self.wire.ip(), [])

    def test_shut_interface_stops_it(self):
        self.r.configure(("r1", "FastEthernet0/1"), self.clock[0], shutdown=True)
        self.n.refresh()
        self.host.ip_send(udp_packet(self.host.ip, a("1.1.1.1"), 5000, 53))
        self.loop.run()
        self.assertEqual(self.wire.ip(), [])
        self.assertEqual(self.host.got[0][20], 3)  # unreachable

    def test_too_many_translations_for_one_host(self):
        # The first, alone, so the router has the server's MAC.
        self.host.ip_send(udp_packet(self.host.ip, a("1.1.1.1"), 10000, 53))
        self.loop.run()
        for i in range(1, net.NAT_PER_HOST + 5):
            self.host.ip_send(udp_packet(self.host.ip, a("1.1.1.1"), 10000 + i, 53))
        self.loop.run()
        self.assertEqual(len(self.wire.ip()), net.NAT_PER_HOST)
        self.assertEqual(self.rt.nat.stats["refused"], 5)

    def test_translations_expire(self):
        self.host.ip_send(udp_packet(self.host.ip, a("1.1.1.1"), 5000, 53))
        self.loop.run()
        self.assertEqual(len(self.rt.nat.translations()), 1)
        self.rt.nat.expire(self.clock[0] + 301)
        self.assertEqual(self.rt.nat.translations(), [])

    def test_duplex_mismatch_loses_frames(self):
        self.r.configure(("r1", "FastEthernet0/0"), self.clock[0], speed=100, duplex="full")
        self.n.refresh()
        for i in range(200):
            self.host.ip_send(udp_packet(self.host.ip, a("1.1.1.1"), 20000 + i, 53))
        self.loop.run()
        self.assertGreater(self.n.stats["lost"], 0)
        self.assertLess(len(self.wire.ip()), 200)


if __name__ == "__main__":
    unittest.main()
