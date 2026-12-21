"""Tests of devices.py: each device's configuration, its commands, and
that what it writes out reads back the same."""

import asyncio
import ipaddress
import os
import tempfile
import unittest

import devices
import ios


class Term(ios.Shell):
    def __init__(self, console):
        super().__init__(console)
        self.priv = 15
        self.user = "tester"
        self.lines = []

    def out(self, text=""):
        self.lines.append(text)

    async def ask(self, prompt, echo=True):
        return ""


def console(cfg, name="dev"):
    d = tempfile.mkdtemp()
    return devices.console_for(name, cfg, os.path.join(d, name))


def run(con, *lines):
    t = Term(con)
    for line in lines:
        asyncio.run(t.execute(line))
    return t.lines


def round_trip(test, cfg, fresh):
    """Writes `cfg` out, reads it into `fresh`, and checks it writes the same."""
    text = "\n".join(cfg.render())
    errors = asyncio.run(devices.read_config(text, console(fresh)))
    test.assertEqual(errors, [])
    test.assertEqual(fresh.render(), cfg.render())


ACCESS = [
    "configure terminal",
    "hostname as1",
    "enable secret 0 hunter2",
    "username neko privilege 15 secret 0 meow",
    "username alice bandwidth 512 quota 2000 weekly max-sessions 1 ip address 10.64.0.5 ipv6 inbound secret 0 pw",
    "isdn switch-type primary-5ess",
    "controller T1 0",
    " framing esf",
    " linecode b8zs",
    " pri-group timeslots 1-24",
    "interface Serial0:23",
    " isdn incoming-voice modem",
    "interface fa0",
    " ip address 10.64.1.2 255.255.255.0",
    " speed 100",
    " duplex full",
    " no shutdown",
    "interface Dialer0",
    " bandwidth 56",
    " max-calls per-user 1",
    "ip dhcp pool DIALUP",
    " dns-server 1.1.1.1 8.8.8.8",
    " lease 0 12",
    "ip route 0.0.0.0 0.0.0.0 10.64.1.1",
    "banner motd ^CHello there^C",
    "line vty 0 7",
    " exec-timeout 30 0",
    "end",
]


class AccessServer(unittest.TestCase):
    def setUp(self):
        self.cfg = devices.config_for("as5300", "as1")
        self.con = console(self.cfg, "as1")

    def test_configure(self):
        out = run(self.con, *ACCESS)
        self.assertFalse([l for l in out if l.startswith("%")], out)
        c = self.cfg
        a = c.users["alice"]
        self.assertEqual((a.bandwidth, a.quota, a.period, a.sessions), (512, 2000, "weekly", 1))
        self.assertEqual(a.address, ipaddress.IPv4Address("10.64.0.5"))
        self.assertTrue(a.inbound6)
        self.assertEqual(c.bandwidth, 56)
        self.assertEqual(c.per_user, 1)
        self.assertEqual(c.pools["DIALUP"].lease, 12 * 3600)
        self.assertEqual(c.exec_timeout, 1800)
        self.assertEqual(c.port_settings()["FastEthernet0"], {"speed": 100, "duplex": "full", "shutdown": False})
        self.assertTrue(c.port_settings()["Ethernet0"]["shutdown"])

    def test_round_trip(self):
        run(self.con, *ACCESS)
        round_trip(self, self.cfg, devices.config_for("as5300", "x"))

    def test_pri(self):
        self.assertIn("pri-group", self.cfg.pri_ready(0))
        run(self.con, *ACCESS)
        self.assertIsNone(self.cfg.pri_ready(0))
        self.assertIsNotNone(self.cfg.pri_ready(1))
        run(self.con, "conf t", "isdn switch-type primary-ni", "end")
        self.assertIn("switch type", self.cfg.pri_ready(0))
        run(self.con, "conf t", "isdn switch-type primary-5ess", "controller t1 0", " framing sf", "end")
        self.assertIn("framing", self.cfg.pri_ready(0))

    def test_pools_are_the_configuration_s(self):
        text = "ip dhcp pool CALLERS\n network 10.64.0.0 255.255.255.0\n default-router 10.64.0.1\n" \
               "interface Dialer0\n peer default ip address pool CALLERS\n"
        errors = asyncio.run(devices.read_config(text, self.con))
        self.assertEqual(errors, [])
        self.assertEqual(list(self.cfg.pools), ["CALLERS"])
        self.assertEqual(self.cfg.peer_pool, "CALLERS")
        # Defaults an older configuration didn't say stay the factory's.
        cfg = devices.config_for("as5300", "as1")
        asyncio.run(devices.read_config("ip dhcp pool OLD\n lease 0 12\nip dhcp pool LAN10\n", console(cfg, "as1")))
        self.assertEqual(str(cfg.pools["OLD"].net), "10.64.0.0/24")
        self.assertIsNone(cfg.pools["LAN10"].net)
        self.assertEqual(cfg.peer_pool, "OLD")

    def test_console_line(self):
        run(self.con, *ACCESS)
        out = run(self.con, "conf t", "line con 0", "login", "exec-timeout 0 0", "speed 19200", "speed 1234", "end")
        self.assertIn("Login disabled on line 0, until 'password' is set", out)
        self.assertIn("% Speeds are 300, 600, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200.", out)
        run(self.con, "conf t", "line con 0", "password 0 cisco", "end")
        c = self.cfg
        self.assertEqual((c.con_login, c.con_timeout, c.con_speed), ("line", 0, 19200))
        self.assertTrue(c.con_password.startswith("pbkdf2-sha256$"))
        text = "\n".join(c.render())
        self.assertIn("line con 0\n exec-timeout 0 0\n password 8 ", text)
        self.assertIn(" login\n speed 19200\nline vty", text)
        round_trip(self, self.cfg, devices.config_for("as5300", "x"))

    def test_pool_addresses(self):
        run(self.con, *ACCESS)
        out = run(self.con, "conf t", "username bob ip address 10.64.0.5 secret 0 x")
        self.assertIn("% 10.64.0.5 is alice's.", out)
        out = run(self.con, "conf t", "username bob ip address 10.64.0.1 secret 0 x")
        self.assertTrue(any("isn't an address of the pool" in l for l in out))
        self.assertNotIn("bob", self.cfg.users)

    def test_no_limits(self):
        run(self.con, *ACCESS)
        run(self.con, "conf t", "no username alice quota ip address ipv6 inbound", "end")
        a = self.cfg.users["alice"]
        self.assertEqual((a.quota, a.address, a.inbound6, a.bandwidth), (None, None, False, 512))

    def test_ipv6(self):
        run(self.con, "conf t", "ipv6 unicast-routing", "interface Dialer0", " ipv6 address 2a01:4f8:1:64:5300::1/64",
            "interface fa0", " ipv6 address fd64:1::2/64", "exit", "ipv6 route ::/0 fd64:1::1", "end")
        self.assertTrue(self.cfg.ipv6_routing)
        self.assertEqual(str(self.cfg.dialer.ipv6), "2a01:4f8:1:64:5300::1/64")
        round_trip(self, self.cfg, devices.config_for("as5300", "x"))
        # Callers' addresses are made in it: it takes a /64, and an address of its own there.
        for bad in ("2a01:4f8:1:64::1/96", "2a01:4f8:1:64::/64", "fe80::1/64", "nonsense"):
            out = run(self.con, "conf t", "interface Dialer0", " ipv6 address " + bad, "end")
            self.assertTrue([l for l in out if l.startswith("%")], bad)
        self.assertEqual(str(self.cfg.dialer.ipv6), "2a01:4f8:1:64:5300::1/64")

    def test_bad_interface(self):
        out = run(self.con, "conf t", "interface fa0/1")
        self.assertTrue(out[-1].startswith("% Invalid input detected"))

    def test_show(self):
        run(self.con, *ACCESS)
        out = run(self.con, "show ip interface brief")
        self.assertTrue(any(l.startswith("FastEthernet0") and "10.64.1.2" in l for l in out))
        self.assertTrue(any(l.startswith("Ethernet0") and "administratively down" in l for l in out))
        out = run(self.con, "show isdn status")
        self.assertIn("Global ISDN Switchtype = primary-5ess", out)
        self.assertIn("IOS (tm) 5300 Software (C5300-IS-M), Version 12.2(13)T, RELEASE SOFTWARE (fc1)", run(self.con, "show version"))


ROUTER = [
    "conf t",
    "username neko privilege 15 secret 0 meow",
    "interface fa0/0",
    " ip address 10.64.1.1 255.255.255.0",
    " ip nat inside",
    " no shutdown",
    "interface fa0/1",
    " ip address 10.64.255.2 255.255.255.0",
    " ipv6 address fd64:ffff::2/64",
    " ip nat outside",
    " no shutdown",
    "access-list 1 permit 10.64.0.0 0.0.255.255",
    "ip nat inside source list 1 interface FastEthernet0/1 overload",
    "ip nat inside source static tcp 10.64.0.5 80 interface fa0/1 8080",
    "ip route 0.0.0.0 0.0.0.0 10.64.255.1",
    "ip route 10.64.0.0 255.255.255.0 10.64.1.2",
    "ipv6 unicast-routing",
    "nat64 prefix stateful 2001:db8:64::/96",
    "ipv6 route ::/0 fd64:ffff::1",
    "end",
]


class Router(unittest.TestCase):
    def setUp(self):
        self.cfg = devices.config_for("c2621", "r1")
        self.con = console(self.cfg, "r1")

    def test_configure(self):
        out = run(self.con, *ROUTER)
        self.assertFalse([l for l in out if l.startswith("%")], out)
        c = self.cfg
        self.assertEqual(c.overload, (1, "FastEthernet0/1"))
        self.assertEqual(c.statics, [("tcp", ipaddress.IPv4Address("10.64.0.5"), 80, "FastEthernet0/1", 8080)])
        self.assertTrue(c.acls[1].permits(ipaddress.IPv4Address("10.64.0.9")))
        self.assertFalse(c.acls[1].permits(ipaddress.IPv4Address("10.65.0.9")))
        self.assertEqual(c.interface("fa0/0").nat, "inside")
        self.assertEqual(str(c.nat64), "2001:db8:64::/96")

    def test_round_trip(self):
        run(self.con, *ROUTER)
        round_trip(self, self.cfg, devices.config_for("c2621", "x"))

    def test_static_clash(self):
        run(self.con, *ROUTER)
        out = run(self.con, "conf t", "ip nat inside source static tcp 10.64.0.6 22 interface fa0/1 8080")
        self.assertTrue(any("goes to 10.64.0.5:80 already" in l for l in out))

    def test_overlap(self):
        run(self.con, *ROUTER)
        out = run(self.con, "conf t", "interface fa0/1", " ip address 10.64.1.9 255.255.255.0")
        self.assertTrue(any("overlaps" in l for l in out))

    def test_nat64_is_a_96(self):
        out = run(self.con, "conf t", "nat64 prefix stateful 2001:db8::/64")
        self.assertTrue(any("/96" in l for l in out))
        self.assertIsNone(self.cfg.nat64)


class Switch(unittest.TestCase):
    def setUp(self):
        self.cfg = devices.config_for("c2950-24", "sw1")
        self.con = console(self.cfg, "sw1")

    def test_configure(self):
        out = run(self.con, "conf t", "interface vlan1", " ip address 10.64.1.3 255.255.255.0", " no shutdown",
                  "ip default-gateway 10.64.1.1", "interface fa0/5", " duplex half", " description modem bank", "end")
        self.assertFalse([l for l in out if l.startswith("%")], out)
        self.assertEqual(self.cfg.port_settings()["FastEthernet0/5"]["duplex"], "half")
        round_trip(self, self.cfg, devices.config_for("c2950-24", "x"))

    def test_vlans_round_trip(self):
        out = run(self.con, "conf t", "vlan 10", " name SALES", " exit", "vlan 3000", "exit",
                  "spanning-tree vlan 10 priority 8192", "spanning-tree vlan 20 priority 100",
                  "interface fa0/1", " switchport mode trunk", " switchport trunk native vlan 10",
                  " switchport trunk allowed vlan 1,10,1002-1005", " switchport nonegotiate",
                  "interface fa0/2", " switchport access vlan 3000", " switchport mode access",
                  "interface fa0/3", " switchport mode dynamic desirable", " switchport nonegotiate",
                  "interface vlan 10", " ip address 10.10.0.2 255.255.255.0", "end")
        self.assertEqual([l for l in out if l.startswith(("%", "Command"))], [
            "% Bridge Priority must be in increments of 4096.", "% Allowed values are:",
            "Command rejected: Conflict between 'nonegotiate' and 'dynamic' status on this interface: Fa0/3",
        ])
        text = "\n".join(self.cfg.render())
        self.assertIn("interface FastEthernet0/1\n switchport trunk native vlan 10\n switchport trunk allowed vlan 1,10,1002-1005\n"
                      " switchport mode trunk\n switchport nonegotiate", text)
        self.assertIn("interface Vlan10\n ip address 10.10.0.2 255.255.255.0\n shutdown", text)
        round_trip(self, self.cfg, devices.config_for("c2950-24", "x"))

    def test_no_routing(self):
        out = run(self.con, "conf t", "interface fa0/1", " ip address 10.0.0.1 255.255.255.0")
        self.assertIn("% A switch port has no address: give a VLAN interface one.", out)
        out = run(self.con, "conf t", "ip route 0.0.0.0 0.0.0.0 10.64.1.1")
        self.assertTrue(any("Invalid input" in l for l in out))


class Subinterfaces(unittest.TestCase):
    def test_round_trip(self):
        cfg = devices.config_for("c2621", "r1")
        con = console(cfg, "r1")
        out = run(con, "conf t", "interface fa0/0.10", " encapsulation dot1Q 10", " ip address 10.10.0.1 255.255.255.0",
                  "interface fa0/0.1", " encapsulation dot1Q 1 native", "interface fa0/1.5", " encapsulation dot1Q 5",
                  " ip nat inside", "interface fa0/0.99", "exit", "no interface fa0/0.99", "end")
        self.assertFalse([l for l in out if l.startswith("%")], out)
        self.assertEqual([n for n in cfg.interfaces], ["FastEthernet0/0", "FastEthernet0/0.10", "FastEthernet0/0.1",
                                                     "FastEthernet0/1", "FastEthernet0/1.5"])
        self.assertNotIn("FastEthernet0/0.10", cfg.port_settings())
        round_trip(self, cfg, devices.config_for("c2621", "x"))


class Telco(unittest.TestCase):
    def test_round_trip(self):
        cfg = devices.TelcoConfig()
        con = console(cfg, "inf-eth0")
        out = run(con, "conf t", "username neko privilege 15 secret 0 meow", "ipv6 route 2a01:4f8:1:64::/96 Uplink", "end")
        self.assertFalse([l for l in out if l.startswith("%")], out)
        self.assertEqual(str(cfg.prefix6), "2a01:4f8:1:64::/96")
        round_trip(self, cfg, devices.TelcoConfig())

    def test_callers_prefix(self):
        """Callers' own /64, besides NAT64's /96: each comes and goes by itself."""
        cfg = devices.TelcoConfig()
        con = console(cfg, "inf-eth0")
        run(con, "conf t", "ipv6 route 2a01:4f8:1:64::/64 Uplink", "ipv6 route 2a01:4f8:1:64::/96 Uplink", "end")
        self.assertEqual((str(cfg.callers6), str(cfg.prefix6)), ("2a01:4f8:1:64::/64", "2a01:4f8:1:64::/96"))
        round_trip(self, cfg, devices.TelcoConfig())
        out = run(con, "conf t", "ipv6 route 2a01:4f8:1::/48 Uplink", "ipv6 route fd00::/64 Uplink",
                  "no ipv6 route 2a01:4f8:1:65::/64 Uplink", "no ipv6 route 2a01:4f8:1:64::/64 Uplink", "end")
        self.assertEqual(len([l for l in out if l.startswith("%")]), 3, out)
        self.assertEqual((cfg.callers6, str(cfg.prefix6)), (None, "2a01:4f8:1:64::/96"))

    def test_no_rack(self):
        con = console(devices.TelcoConfig(), "inf-eth0")
        self.assertIn("% There's no rack here.", run(con, "connect r1"))



class TerminalServer(unittest.TestCase):
    def test_round_trip(self):
        cfg = devices.config_for("c2511-rj", "ts1")
        con = console(cfg, "ts1")
        out = run(con, "conf t", "ip host as1 2001 10.64.1.4", "ip host r1 10.64.1.1", "line 1 8", "no exec",
                  "transport input telnet", "line 9 16", "login", "password 0 x", "speed 19200", "line 17", "end")
        self.assertIn("% Invalid input detected at '^' marker.", out)
        self.assertEqual(cfg.hosts["r1"][0], 23)
        self.assertFalse(cfg.ttys[8].exec)
        self.assertTrue(cfg.ttys[9].exec)
        text = "\n".join(cfg.render())
        self.assertIn("ip host as1 2001 10.64.1.4", text)
        self.assertIn("line 1 8\n no exec\n transport input telnet\nline 9 16\n password 8 ", text)
        round_trip(self, cfg, devices.config_for("c2511-rj", "x"))

if __name__ == "__main__":
    unittest.main()
