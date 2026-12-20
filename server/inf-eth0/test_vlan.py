"""Tests of the rack's VLANs: Catalysts' access and trunk ports, DTP,
their spanning trees, VLAN interfaces, and a router's 802.1Q
subinterfaces: python3 -m unittest test_vlan"""

import asyncio
import os
import tempfile
import unittest

import isp
import net
from isp import Isp
from net import arp
from rack import Rack
from test_devices import Term
from test_isp import LATER, T, Wire, a, settle
from test_net import Host, udp_packet

SW1 = """\
hostname sw1
vtp mode transparent
!
vlan 10
 name SALES
!
vlan 20
!
interface FastEthernet0/1
 switchport mode trunk
!
interface FastEthernet0/2
 switchport access vlan 10
 switchport mode access
!
interface FastEthernet0/23
 switchport mode dynamic desirable
!
interface FastEthernet0/24
 switchport mode dynamic desirable
"""

SW2 = """\
hostname sw2
vtp mode transparent
!
vlan 10
!
vlan 20
!
interface FastEthernet0/2
 switchport access vlan 10
!
interface FastEthernet0/3
 switchport access vlan 20
"""

R1 = """\
hostname r1
interface FastEthernet0/0
 no ip address
interface FastEthernet0/0.10
 encapsulation dot1Q 10
 ip address 10.10.0.1 255.255.255.0
interface FastEthernet0/0.20
 encapsulation dot1Q 20
 ip address 10.20.0.1 255.255.255.0
"""


class Seen(Host):
    """A host that also keeps every frame that reaches it."""

    def __init__(self, *args):
        super().__init__(*args)
        self.frames = []

    def receive(self, port, frame):
        self.frames.append(frame)
        super().receive(port, frame)

    def arp_requests(self):
        return [f for f in self.frames if f[12:14] == b"\x08\x06" and f[20:22] == b"\0\1"]


class VlanTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = self.tmp.name
        r = Rack()
        r.add("pdu-8", "A", 1, T)
        r.add("c2950-24", "A", 40, T, "sw1")
        r.add("c2950-24", "A", 39, T, "sw2")
        r.add("c2621", "A", 38, T, "r1")
        for n, dev in enumerate(("sw1", "sw2", "r1"), 1):
            r.connect("power", ("pdu1", "Outlet %d" % n), (dev, "Power"), T)
        r.connect("crossover", ("sw1", "FastEthernet0/24"), ("sw2", "FastEthernet0/24"), T)
        r.connect("crossover", ("sw1", "FastEthernet0/23"), ("sw2", "FastEthernet0/23"), T)
        r.connect("straight", ("r1", "FastEthernet0/0"), ("sw1", "FastEthernet0/1"), T)
        r.save(os.path.join(d, "rack.json"))
        os.makedirs(os.path.join(d, "devices"))
        for name, text in (("sw1", SW1), ("sw2", SW2), ("r1", R1)):
            with open(os.path.join(d, "devices", name), "w") as f:
                f.write(text)
        self.clock = [LATER]
        self.isp = Isp(d, asyncio.get_running_loop(), Wire(), lambda: self.clock[0], isp.Usage(None))
        await self.isp.refresh()
        await settle()
        n = self.isp.net
        self.h1 = self.host("h1", "sw1", "FastEthernet0/2", 0x11, "10.10.0.11", "10.10.0.12")
        self.h2 = self.host("h2", "sw2", "FastEthernet0/2", 0x12, "10.10.0.12", "10.10.0.1")
        self.h3 = self.host("h3", "sw2", "FastEthernet0/3", 0x13, "10.20.0.13", "10.20.0.1")
        n.refresh()
        await settle()

    def host(self, id, sw, port, k, ip, gw):
        n = self.isp.net
        h = Seen(n, id, "eth0", bytes([2, 0, 0, 0, 0, k]), ip, gw)
        n.attach(id, h)
        h.start()
        n.extra[(id, "eth0")] = (sw, port)
        n.extra[(sw, port)] = (id, "eth0")
        return h

    async def asyncTearDown(self):
        self.tmp.cleanup()

    def sw(self, id):
        return self.isp.net.behaviour(id)

    async def console(self, id, *lines):
        t = Term(self.isp.consoles[id])
        for line in lines:
            await t.execute(line)
        return "\n".join(t.lines)

    async def test_dtp(self):
        s1, s2 = self.sw("sw1"), self.sw("sw2")
        # desirable and auto agree; a trunk towards a router is one; access isn't.
        self.assertTrue(s1.trunking("FastEthernet0/24") and s2.trunking("FastEthernet0/24"))
        self.assertTrue(s1.trunking("FastEthernet0/1"))
        self.assertFalse(s1.trunking("FastEthernet0/2"))
        await self.console("sw1", "configure terminal", "interface fa0/24", "switchport mode dynamic auto", "end")
        self.assertFalse(s1.trunking("FastEthernet0/24") or s2.trunking("FastEthernet0/24"))
        out = await self.console("sw2", "show interfaces status")
        self.assertIn("Fa0/23    ", out)
        self.assertRegex(out, r"Fa0/23 +connected +trunk")
        self.assertRegex(out, r"Fa0/24 +connected +1 ")

    async def test_spanning_tree_breaks_the_loop(self):
        s1, s2 = self.sw("sw1"), self.sw("sw2")
        root = "sw1" if s1.base_mac < s2.base_mac else "sw2"
        other = "sw2" if root == "sw1" else "sw1"
        for v in (1, 10, 20):
            # Fa0/23's the lower port: the other switch's root port; Fa0/24 blocks there.
            self.assertEqual(self.isp.spanning_tree().blocked & {(x, p, v) for x in ("sw1", "sw2") for p in ("FastEthernet0/23", "FastEthernet0/24")},
                             {(other, "FastEthernet0/24", v)})
        out = await self.console(other, "show spanning-tree vlan 10")
        self.assertIn("Fa0/23           Root FWD 19        128.23   P2p", out)
        self.assertIn("Fa0/24           Altn BLK 19        128.24   P2p", out)
        self.assertIn("Port        23 (Fa0/23)", out)
        self.assertIn("This bridge is the root", await self.console(root, "show spanning-tree vlan 10"))
        # The other becomes VLAN 10's root, and the blocked port moves.
        await self.console(other, "configure terminal", "spanning-tree vlan 10 priority 4096", "end")
        self.assertIn((root, "FastEthernet0/24", 10), self.isp.spanning_tree().blocked)
        self.assertIn((other, "FastEthernet0/24", 20), self.isp.spanning_tree().blocked)
        self.assertIn("spanning-tree vlan 10 priority 4096", await self.console(other, "show running-config"))

    async def test_one_segment_across_the_trunk(self):
        self.h1.resolve()  # who has 10.10.0.12 (h2, on sw2)
        await settle()
        self.assertEqual(self.h1.gw_mac, self.h2.mac)
        self.assertEqual(len(self.h2.arp_requests()), 1)  # once: no loop
        self.assertEqual(self.h3.arp_requests(), [])  # another VLAN
        rows = self.sw("sw2").mac_rows()
        self.assertIn((10, self.h1.mac, "FastEthernet0/23"), rows)
        out = await self.console("sw2", "show mac address-table")
        self.assertIn("  10    0200.0000.0011    DYNAMIC     Fa0/23", out)

    async def test_router_on_a_stick(self):
        self.h1.gw = a("10.10.0.1")
        self.h1.resolve()
        await settle()
        self.assertEqual(self.h1.gw_mac, net.device_mac("r1", 0))
        self.h1.ip_send(udp_packet(self.h1.ip, self.h3.ip, 1000, 2000))
        await settle()
        got = [p for p in self.h3.got if p[16:20] == self.h3.ip]
        self.assertEqual(len(got), 1)
        self.assertEqual(got[0][12:16], self.h1.ip)
        self.assertEqual(got[0][8], 63)
        out = await self.console("r1", "show ip interface brief", "show interfaces fa0/0.20")
        self.assertRegex(out, r"FastEthernet0/0.20 +10.20.0.1 .*up +up")
        self.assertIn("Encapsulation 802.1Q Virtual LAN, Vlan ID  20.", out)

    async def test_allowed_vlans(self):
        await self.console("sw1", "configure terminal", "interface fa0/1", "switchport trunk allowed vlan remove 20", "end")
        self.h3.resolve()  # its gateway, r1's Fa0/0.20, beyond sw1's Fa0/1
        await settle()
        self.assertIsNone(self.h3.gw_mac)
        out = await self.console("sw1", "show interfaces trunk")
        self.assertIn("Fa0/1     on           802.1q         trunking      1", out)
        self.assertIn("Fa0/1     1-19,21-4094", out)
        self.assertIn("Fa0/1     1,10,1002-1005", out)
        await self.console("sw1", "configure terminal", "interface fa0/1", "switchport trunk allowed vlan add 20", "end")
        self.h3.resolve()
        await settle()
        self.assertEqual(self.h3.gw_mac, net.device_mac("r1", 0))

    async def test_vlans_and_access_ports(self):
        out = await self.console("sw1", "show vlan brief")
        self.assertIn("10   SALES                            active    Fa0/2", out)
        self.assertRegex(out, r"1    default +active +Fa0/3, Fa0/4, Fa0/5, Fa0/6\n {48}Fa0/7")
        self.assertNotIn("Fa0/1,", out)  # a trunk
        out = await self.console("sw1", "configure terminal", "vlan 1", "name x", "exit", "no vlan 1002",
                                 "interface fa0/5", "switchport access vlan 30", "end", "show running-config")
        self.assertIn("%Default VLAN 1 may not have its name changed.", out)
        self.assertIn("%Default VLAN 1002 may not be deleted.", out)
        self.assertIn("% Access VLAN does not exist. Creating vlan 30", out)
        self.assertIn("vlan 30\n!", out)
        self.assertIn("vlan 10\n name SALES\n!", out)
        await self.console("sw2", "configure terminal", "no vlan 10", "end")
        self.assertRegex(await self.console("sw2", "show interfaces status"), r"Fa0/2 +inactive +10")
        self.h1.resolve()
        await settle()
        self.assertIsNone(self.h1.gw_mac)

    async def test_vlan_interface(self):
        out = await self.console("sw2", "configure terminal", "interface vlan 10", "ip address 10.10.0.2 255.255.255.0",
                                 "no shutdown", "interface vlan 1", "no shutdown", "interface vlan 10", "no shutdown", "end",
                                 "show ip interface brief")
        self.assertRegex(out, r"Vlan10 +10.10.0.2 .* up +up")
        self.assertRegex(out, r"Vlan1 +unassigned .*administratively down")
        self.h1.gw = a("10.10.0.2")
        self.h1.resolve()
        await settle()
        self.assertEqual(self.h1.gw_mac, self.sw("sw2").base_mac)
        # Its line protocol goes down with the last port in its VLAN.
        await self.console("sw2", "configure terminal", "interface fa0/2", "shutdown", "interface fa0/23", "shutdown",
                           "interface fa0/24", "shutdown", "end")
        self.assertRegex(await self.console("sw2", "show ip interface brief"), r"Vlan10 +10.10.0.2 .* up +down")
        self.assertIn("% Removal of physical interfaces is not permitted", await self.console("sw2", "configure terminal", "no interface fa0/2"))
        await self.console("sw2", "configure terminal", "no interface vlan 10", "end")
        self.assertNotIn("Vlan10", await self.console("sw2", "show running-config"))

    async def test_subinterface_prompt(self):
        t = Term(self.isp.consoles["r1"])
        for line in ("configure terminal", "interface fa0/0.10"):
            await t.execute(line)
        self.assertEqual(t.prompt(), "r1(config-subif)#")
        await t.execute("interface fa0/0")
        self.assertEqual(t.prompt(), "r1(config-if)#")

    async def test_subinterface_rules(self):
        out = await self.console("r1", "configure terminal", "interface fa0/0.30", "ip address 10.30.0.1 255.255.255.0",
                                 "encapsulation dot1Q 20", "encapsulation dot1Q 30", "ip address 10.30.0.1 255.255.255.0",
                                 "end", "show running-config")
        self.assertIn("% Configuring IP routing on a LAN subinterface is only allowed", out)
        self.assertIn("This VID is already configured on FastEthernet0/0.20.", out)
        self.assertIn("interface FastEthernet0/0.30\n encapsulation dot1Q 30\n ip address 10.30.0.1 255.255.255.0", out)
        self.assertLess(out.index("interface FastEthernet0/0.30"), out.index("interface FastEthernet0/1"))
        # A parent shut down takes its subinterfaces with it.
        await self.console("r1", "configure terminal", "interface fa0/0", "shutdown", "end")
        self.assertRegex(await self.console("r1", "show ip interface brief"), r"FastEthernet0/0.10 +10.10.0.1 .*down +down")


if __name__ == "__main__":
    unittest.main()
