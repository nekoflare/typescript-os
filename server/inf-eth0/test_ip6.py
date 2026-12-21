"""Tests of callers' own IPv6 (ip6.py, and isp.py's use of it):
python3 -m unittest test_ip6"""

import struct
import tempfile
import unittest

import ip6
from nat64 import checksum, pseudo6
from test_isp import (
    AS1, LATER, PREFIX, R1, Call, a, build, settle, udp6_packet, udp_packet,
)

# The callers' /64, which NAT64's /96 is in, as on a server with one /64.
NET6 = a(PREFIX)[:8]
FAR = a("2600:1f18::7")
AS1_6 = """\
ipv6 unicast-routing
interface FastEthernet0
 ipv6 address fd64:1::2/64
interface Dialer0
 ipv6 address 2a01:4f8:1:64:5300::1/64
ipv6 route ::/0 fd64:1::1
ipv6 route 2a01:4f8:1:64::/96 fd64:1::1
"""
R1_6 = """\
interface FastEthernet0/0
 ipv6 address fd64:1::1/64
ipv6 route 2a01:4f8:1:64::/64 fd64:1::2
"""


def icmp6(src, dst, body, hop=255):
    return ip6.packet(src, dst, 58, hop, ip6.icmp6_message(src, dst, body))


def tcp6(src, dst, sport, dport, flags=2):
    h = bytearray(struct.pack("!HHIIBBHHH", sport, dport, 1, 0, 5 << 4, flags, 8192, 0, 0))
    h[16:18] = struct.pack("!H", checksum(h, pseudo6(src, dst, 6, len(h))))
    return ip6.packet(src, dst, 6, 64, bytes(h))


class Call6(Call):
    def v6(self, nd=False):
        """The IPv6 packets it's been sent (`nd`: neighbour discovery's, or those that aren't)."""
        p = [f[14:] for f in self.frames if f[12:14] == b"\x86\xdd"]
        return [q for q in p if (q[6] == 58 and 133 <= q[40] <= 136) == nd]

    @property
    def ll(self):
        return ip6.link_local(self.caller.mac)

    @property
    def own(self):
        return NET6 + ip6.eui64(self.caller.mac)

    def send6(self, p, to=None):
        self.caller.from_call((to or self.router) + self.caller.mac + b"\x86\xdd" + p)

    def ask(self, src=None):
        """A router solicitation: the advertisement that answers it."""
        n = len(self.v6(True))
        self.send6(icmp6(src or self.ll, a("ff02::2"), b"\x85" + bytes(7)), b"\x33\x33\0\0\0\2")
        return self.v6(True)[n:]


class Ip6Test(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.clock = [LATER]
        self.isp, self.wire = build(self.tmp.name, self.clock, as1=AS1 + AS1_6, r1=R1 + R1_6)
        await self.isp.refresh()
        await settle()
        self.as1, self.r1 = self.isp.net.devices["as1"], self.isp.net.devices["r1"]
        self.wire.solicit(a("fd64:ffff::2"))
        await settle()

    async def asyncTearDown(self):
        self.tmp.cleanup()

    async def dial(self, user):
        call = Call6(user)
        call.caller = await self.isp.log_in(await self.isp.place(call))
        call.router = self.as1.dialer.mac
        await settle()
        return call

    async def test_advertised(self):
        call = await self.dial("neko")
        for src in (call.ll, bytes(16)):
            ra, = call.ask(src)
            self.assertEqual(ra[8:24], ip6.link_local(call.router))
            self.assertEqual(ra[24:40], src if any(src) else ip6.ALL_NODES)
            self.assertEqual(ra[7], 255)
            m = ra[40:]
            self.assertEqual(checksum(m, pseudo6(ra[8:24], ra[24:40], 58, len(m))), 0)
            self.assertEqual((m[0], struct.unpack("!H", m[6:8])[0]), (134, ip6.RA_LIFETIME))
            self.assertEqual(m[16:24], b"\1\1" + call.router)
            prefix = m[32:64]
            # Autonomous, not on the link: callers don't share one.
            self.assertEqual(prefix[:4], bytes([3, 4, 64, 0x40]))
            self.assertEqual(prefix[16:], NET6 + bytes(8))
        self.assertEqual(self.as1.address6(call.caller), call.own)

    async def test_out_and_back(self):
        call = await self.dial("neko")
        call.send6(udp6_packet(call.own, FAR, 5000, 53, b"ask"))
        await settle()
        out = self.wire.ip6()[-1]
        self.assertEqual((out[8:24], out[24:40], out[48:]), (call.own, FAR, b"ask"))
        self.assertEqual(out[7], 62)  # two routers
        self.wire.send_ip6(udp6_packet(FAR, call.own, 53, 5000, b"answer"))
        await settle()
        self.assertEqual([p[48:] for p in call.v6()], [b"answer"])

    async def test_only_answers_come_in(self):
        shut, opened = await self.dial("neko"), await self.dial("open")
        for call in (shut, opened):
            call.send6(udp6_packet(call.own, FAR, 5000, 53))
            self.wire.send_ip6(udp6_packet(FAR, call.own, 54, 5000))
            self.wire.send_ip6(udp6_packet(a("2600:1f18::8"), call.own, 53, 5000))
            self.wire.send_ip6(tcp6(FAR, call.own, 40000, 80))
            self.wire.send_ip6(icmp6(FAR, call.own, b"\x80\0\0\0\0\1\0\1", 64))
        await settle()
        self.assertEqual(shut.v6(), [])
        self.assertEqual(len(opened.v6()), 4)

    async def test_ping_and_errors(self):
        call = await self.dial("neko")
        call.send6(icmp6(call.own, FAR, b"\x80\0\0\0\x12\x34\0\1ping", 64))
        self.wire.send_ip6(icmp6(FAR, call.own, b"\x81\0\0\0\x12\x34\0\1ping", 64))
        sent = tcp6(call.own, FAR, 40000, 443)
        call.send6(sent)
        self.wire.send_ip6(icmp6(a("2600::1"), call.own, b"\x01\4\0\0\0\0\0\0" + sent, 64))
        # About what was never sent, and about somebody else's.
        self.wire.send_ip6(icmp6(a("2600::1"), call.own, b"\x01\4\0\0\0\0\0\0" + tcp6(call.own, FAR, 40001, 443), 64))
        self.wire.send_ip6(icmp6(a("2600::1"), call.own, b"\x01\4\0\0\0\0\0\0" + tcp6(FAR, FAR, 40000, 443), 64))
        self.wire.send_ip6(icmp6(a("2600::1"), call.own, b"\x01\4\0\0\0\0\0\0", 64))
        await settle()
        self.assertEqual([p[40] for p in call.v6()], [129, 1])

    async def test_flows_are_forgotten(self):
        f = ip6.Flows()
        p, back = udp6_packet(FAR, a("::1"), 1, 2), udp6_packet(a("::1"), FAR, 2, 1)
        f.sent(p, 0)
        self.assertTrue(f.answers(back, 299))
        self.assertFalse(f.answers(back, 301))
        for n in range(ip6.FLOWS_MAX + 10):
            f.sent(udp6_packet(FAR, a("::1"), n, 2), 0)
        self.assertEqual(len(f.until), ip6.FLOWS_MAX)
        for bad in (p[:40], p[:42], p[:6] + b"\0" + p[7:], icmp6(FAR, FAR, b"\1\0\0\0\0\0\0\0")):
            f.sent(bad, 0)
            f.answers(bad, 0)

    async def test_routers_answer(self):
        """A traceroute: each router says the packet's time was up."""
        call = await self.dial("neko")
        for hop, router in ((1, a("2a01:4f8:1:64:5300::1")), (2, a("fd64:1::1"))):
            p = udp6_packet(call.own, FAR, 5000, 33434)
            call.send6(p[:7] + bytes([hop]) + p[8:])
            await settle()
            e = call.v6()[-1]
            self.assertEqual((e[8:24], e[40]), (router, 3))
        # Its own address answers pings, to its link-local neighbour too.
        call.send6(icmp6(call.own, a("2a01:4f8:1:64:5300::1"), b"\x80\0\0\0\0\1\0\1", 64))
        call.send6(icmp6(call.ll, ip6.link_local(call.router), b"\x80\0\0\0\0\2\0\1", 64))
        await settle()
        self.assertEqual([p[40] for p in call.v6()[-2:]], [129, 129])
        self.assertEqual(call.v6()[-1][24:40], call.ll)

    async def test_neighbour(self):
        call = await self.dial("neko")
        router = ip6.link_local(call.router)
        ns = struct.pack("!BBHI", 135, 0, 0, 0) + router + b"\1\1" + call.caller.mac
        call.send6(icmp6(call.ll, router, ns))
        na = call.v6(True)[-1]
        self.assertEqual((na[40], na[44] >> 5, na[48:64], na[66:72]), (136, 7, router, call.router))
        n = len(call.v6(True))
        # Its own address, asked for before it's used: nobody's.
        call.send6(icmp6(bytes(16), a("ff02::1:ff00:1"), ns[:8] + call.own), b"\x33\x33\xff\0\0\1")
        # From beyond the link: not to be believed.
        call.send6(icmp6(call.ll, router, ns, 254))
        self.assertEqual(len(call.v6(True)), n)

    async def test_only_its_own_address(self):
        call, other = await self.dial("neko"), await self.dial("open")
        for src in (other.own, FAR, NET6 + bytes(7) + b"\7", a("fd64:1::2"), call.ll):
            call.send6(udp6_packet(src, FAR, 5000, 53))
        call.send6(udp6_packet(other.ll, call.ll, 5000, 53))
        await settle()
        self.assertEqual(self.wire.ip6(), [])

    async def test_callers_dont_meet(self):
        """Unless the account lets in what comes over IPv6."""
        shut, call = await self.dial("neko"), await self.dial("open")
        # Nor by NAT64's address of the other's, or the server's own.
        for dst in (shut.own, a(PREFIX + str(shut.caller.ip)), a(PREFIX), shut.ll, NET6 + bytes(7) + b"\7"):
            call.send6(udp6_packet(call.own, dst, 5000, 53))
        call.send6(udp6_packet(call.ll, shut.own, 5000, 53))
        await settle()
        self.assertEqual(self.wire.ip6(), [])
        self.assertEqual((shut.v6(), shut.ip()), ([], []))
        self.assertEqual([(p[40:42], p[72:88]) for p in call.v6()], [(b"\1\1", shut.own)])

    async def test_a_caller_that_lets_callers_in(self):
        call, opened = await self.dial("neko"), await self.dial("open")
        call.send6(udp6_packet(call.own, opened.own, 5000, 80, b"hello"))
        call.send6(udp6_packet(call.ll, opened.own, 5000, 80, b"no"))
        call.send6(tcp6(call.own, opened.own, 5000, 25))
        await settle()
        self.assertEqual([(p[7], p[8:24], p[48:]) for p in opened.v6()], [(63, call.own, b"hello")])
        # What answers comes back, to one that lets nothing in; no more than that.
        opened.send6(udp6_packet(opened.own, call.own, 80, 5000, b"hi"))
        opened.send6(udp6_packet(opened.own, call.own, 80, 5001, b"unasked"))
        await settle()
        self.assertEqual([p[48:] for p in call.v6() if p[6] == 17], [b"hi"])
        self.assertEqual(len(call.v6()), 2)  # and that mail isn't let through
        self.assertEqual(self.wire.ip6(), [])

    async def test_nat64_from_inside(self):
        """NAT64's address of a caller that lets anything in, from another
        and from itself."""
        opened, other = await self.dial("open"), await self.dial("neko")
        opened.gw_mac = opened.router
        there = a(PREFIX + str(opened.caller.ip))
        for call in (other, opened):
            call.send6(udp6_packet(call.own, there, 5000, 8000, b"get"))
            await settle()
            p = opened.ip()[-1]
            self.assertEqual((p[12], p[28:]), (100, b"get"))
            opened.send_ip(udp_packet(opened.caller.ip.packed, p[12:16], 8000, 5000, b"page"))
            await settle()
            self.assertEqual([(q[8:24], q[48:]) for q in call.v6()], [(there, b"page")])
        self.assertEqual(self.wire.ip6(), [])

    async def test_nat64_still_there(self):
        call = await self.dial("open")
        self.wire.send_ip6(udp6_packet(FAR, a(PREFIX + str(call.caller.ip)), 7000, 9000, b"v4"))
        await settle()
        self.assertEqual(call.ip()[-1][28:], b"v4")
        call.gw_mac = call.router
        call.send_ip(udp_packet(call.caller.ip.packed, a("100.64.0.1"), 9000, 7000, b"back"))
        await settle()
        self.assertEqual(self.wire.ip6()[-1][8:24], a(PREFIX + str(call.caller.ip)))

    async def test_nobody_there(self):
        call = await self.dial("open")
        own = call.own
        call.caller.disconnect()
        self.wire.send_ip6(udp6_packet(FAR, own, 1, 2))
        await settle()
        self.assertEqual(call.v6(), [])

    async def test_turned_off(self):
        call = await self.dial("neko")
        self.as1.tick(self.as1.now)
        n = len(call.v6(True))
        self.as1.tick(self.as1.now + 1)
        self.assertEqual(len(call.v6(True)), n)
        self.as1.tick(self.as1.now + ip6.RA_INTERVAL + 1)
        self.assertEqual(len(call.v6(True)), n + 1)
        self.as1.config.ipv6_routing = False
        self.as1.reconfigured()
        self.as1.tick(self.as1.now)
        ra = call.v6(True)[-1][40:]
        self.assertEqual(struct.unpack("!H", ra[6:8])[0], 0)
        self.assertEqual(ra[36:44], bytes(8))
        self.assertIsNone(self.as1.address6(call.caller))
        call.send6(udp6_packet(NET6 + ip6.eui64(call.caller.mac), FAR, 5000, 53))
        await settle()
        self.assertEqual(self.wire.ip6(), [])

    async def test_garbage(self):
        call = await self.dial("neko")
        good = icmp6(call.ll, a("ff02::2"), b"\x85" + bytes(7))
        ns = icmp6(call.ll, ip6.link_local(call.router), struct.pack("!BBHI", 135, 0, 0, 0) + ip6.link_local(call.router) + b"\1\0")
        for p in (b"", good[:39], good[:44], good[:-1], b"\x40" + good[1:], good[:41] + b"\1" + good[42:], ns, ns[:60]):
            for to in (call.router, b"\x33\x33\0\0\0\2"):
                call.send6(p, to)
        self.wire.uplink.from_wire(self.wire.router_mac + self.wire.MAC + b"\x86\xdd" + good[:50])
        await settle()

    async def test_without_it(self):
        """An access server that isn't told of IPv6 says nothing of it."""
        with tempfile.TemporaryDirectory() as d:
            isp, wire = build(d, self.clock, as1=AS1, r1=R1)
            await isp.refresh()
            call = Call6("open")
            call.caller = await isp.log_in(await isp.place(call))
            call.router = isp.net.devices["as1"].dialer.mac
            self.assertEqual(call.ask(), [])
            call.send6(udp6_packet(call.own, FAR, 5000, 53))
            await settle()
            self.assertEqual((wire.ip6(), call.v6()), ([], []))


if __name__ == "__main__":
    unittest.main()
