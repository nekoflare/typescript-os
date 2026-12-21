"""The configurations and consoles of the rack's devices (DESIGN.md, The
ISP), and of the telephone company's own (inf-eth0).

Each device is configured as the real one is: a configuration of IOS's
kind, its own, kept in a startup configuration of its own (devices/ID,
next to the rack), and changed from its console. What's in one depends
on what the device is:

- every one has a host name, an enable secret, users (who log in to its
  console), a banner, its interfaces (Ethernet ones' speed, duplex and
  shutdown are what the rack's ports negotiate with) and static routes;
- an access server (AS5300) has its T1 controllers and their PRI's
  D-channels, which the telephone company's calls come in on (framing
  ESF, line code B8ZS, switch type primary-5ess, as the demarc's are),
  Dialer0, the callers' interface, with their limits, and the DHCP pools
  their addresses come from (Dialer0's callers' from the one it names, a
  VLAN's from the one its subinterface's address is in); its users are
  who may dial in, with limits of their own, and a VLAN they're bridged
  onto rather than routed;
- both, and a router (2600), have IPv6 addresses and routes, and
  `ipv6 unicast-routing`, with which they forward IPv6 and advertise their
  interfaces' /64s; a call gets an address in Dialer0's;
- a router has NAT (access lists, overload onto an interface, static
  forwards) and NAT64 (`nat64 prefix stateful`);
- a Catalyst has its VLANs (in its configuration, as VTP's transparent
  mode keeps them), its ports (access or trunk ports, or dynamic ones that
  DTP makes trunks of where the switch at the other end wants one), its
  spanning tree's priorities, its VLAN interfaces (one of them up at a
  time, as a 2950 has it: its own address) and a default gateway; a
  router's and an access server's Ethernet interfaces have 802.1Q
  subinterfaces (FastEthernet0/0.10, `encapsulation dot1Q 10`);
- inf-eth0 has the accounts that build the rack, and the IPv6 prefixes it
  routes into the uplink: NAT64's, and callers' own.

What the commands show of what's going on (callers, translations, MAC
tables) is the device's behaviour's (Console.device; None while there's
none, as when a configuration's only being read).
"""

import collections
import ipaddress
import os
import re
import time

import boot
import ios
import ip6
import lines
import rack as rackmod
from ios import (
    HOSTNAME, SUBMODE, USERNAME, USERS_MAX, Cmd, Replay, c_banner, c_clear_vty, c_configure,
    c_copy_run_start, c_disable, c_do, c_enable, c_enable_secret, c_end, c_exec_timeout, c_exit,
    c_exit_config, c_hostname, c_ignore, c_line_vty, c_no_banner, c_no_enable_secret,
    c_no_exec_timeout, c_show_clock, c_show_logging, c_show_running, c_show_startup,
    c_write_memory, dotted_mac, hashed, hms, ios_uptime, plural, printable, tokens,
)

PERIODS = ("daily", "weekly", "monthly")
PERIOD_NOUN = {"daily": "day", "weekly": "week", "monthly": "month"}
MB = 1_000_000
ROUTES_MAX = 256
ACLS_MAX = 64
FORWARDS_MAX = 256

# What the demarc's T1s are: what an access server's controllers and
# D-channels have to be configured as for its calls to come in.
TELCO_FRAMING = "esf"
TELCO_LINECODE = "b8zs"
TELCO_SWITCH = "primary-5ess"
SWITCH_TYPES = ("primary-4ess", "primary-5ess", "primary-dms100", "primary-ni", "primary-net5")
# B channels a PRI on a T1 has (the 24th timeslot is its D-channel).
B_CHANNELS = 23
# A Catalyst's VLANs: those that are always there, how many it has room
# for, and its spanning tree's default priority.
DEFAULT_VLANS = {1: "default", 1002: "fddi-default", 1003: "token-ring-default", 1004: "fddinet-default", 1005: "trnet-default"}
VLANS_MAX = 250
STP_PRIORITY = 32768
SWITCHPORT_MODES = ("access", "trunk", "dynamic auto", "dynamic desirable")


# ------------------------------------------------------------ configurations


class Account:
    """A user: their privilege and secret, and (an access server's) their
    own limits (None: Dialer0's; no quota), address and whether what comes
    to their IPv6 addresses (their own, and NAT64's) unasked reaches them."""

    def __init__(self, priv: int = 1, secret=None):
        self.priv = priv
        self.secret = secret
        self.bandwidth = None
        self.quota = None
        self.period = "monthly"
        self.sessions = None
        self.address = None
        self.inbound6 = False
        # Calls go as fast as they can, whatever their modems trained at.
        self.full_speed = False
        # The VLAN their calls are bridged onto (an access server's 802.1Q
        # subinterface of it), or None: routed, on Dialer0.
        self.vlan = None

    def copy(self):
        a = Account(self.priv, self.secret)
        a.__dict__.update(self.__dict__)
        return a

    def words(self) -> str:
        w = []
        if self.priv != 1:
            w.append("privilege %d" % self.priv)
        if self.bandwidth:
            w.append("bandwidth %d" % self.bandwidth)
        if self.full_speed:
            w.append("full-speed")
        if self.quota:
            w.append("quota %d %s" % (self.quota, self.period))
        if self.sessions:
            w.append("max-sessions %d" % self.sessions)
        if self.address:
            w.append("ip address %s" % self.address)
        if self.inbound6:
            w.append("ipv6 inbound")
        if self.vlan:
            w.append("vlan %d" % self.vlan)
        return " ".join(w)


class Interface:
    """An interface's configuration. `port` is the rack's port it's on (an
    Ethernet one), or None (Dialer0, Vlan1, a D-channel)."""

    def __init__(self, name, port=None, shutdown=False, kind="ethernet"):
        self.name = name
        self.port = port
        self.kind = kind
        self.description = ""
        self.ip = None  # IPv4Interface
        self.ipv6 = None  # IPv6Interface
        self.shutdown = shutdown
        self.speed = "auto"
        self.duplex = "auto"
        self.nat = None
        # A D-channel's: whether its calls are modem calls.
        self.modem = False
        # A switch port's: its mode, access VLAN, a trunk's native VLAN and
        # those it allows (None: all), and whether it speaks DTP.
        self.mode = "dynamic auto"
        self.access_vlan = 1
        self.native_vlan = 1
        self.allowed = None
        self.nonegotiate = False
        # A subinterface's: the interface it's of, and its 802.1Q VLAN.
        self.parent = None
        self.dot1q = None
        self.dot1q_native = False


def vlan_ranges(vlans) -> str:
    """1,10,20-30: IOS's way of writing a set of VLANs."""
    out, run = [], []
    for v in sorted(vlans):
        if run and v == run[-1] + 1:
            run.append(v)
            continue
        if run:
            out.append(str(run[0]) if len(run) == 1 else "%d-%d" % (run[0], run[-1]))
        run = [v]
    if run:
        out.append(str(run[0]) if len(run) == 1 else "%d-%d" % (run[0], run[-1]))
    return ",".join(out)


def parse_vlans(text: str):
    """The VLANs `text` lists (1,10,20-30), or None if it doesn't."""
    vlans = set()
    for part in text.split(","):
        m = re.fullmatch(r"(\d+)(?:-(\d+))?", part.strip())
        if not m:
            return None
        a, b = int(m.group(1)), int(m.group(2) or m.group(1))
        if not 1 <= a <= b <= 4094:
            return None
        vlans.update(range(a, b + 1))
    return vlans


def short_name(name: str) -> str:
    """IOS's short form of an interface's name: Fa0/1, Et0, Se0:23."""
    m = re.match(r"([A-Za-z]+)(.*)$", name)
    return m.group(1)[:2] + m.group(2) if m else name


def mask_of(n: ipaddress.IPv4Network) -> str:
    return str(n.netmask)


def wildcard_of(n: ipaddress.IPv4Network) -> str:
    return str(n.hostmask)


class DeviceConfig:
    """What every device has."""

    version = "12.2"
    # Whether its interfaces have IP (a Catalyst's ports don't).
    routed = True
    # Its console's line (line con 0): exec-timeout, how it's logged in to
    # (None, "line": its password, "local": its users), the password, and
    # its speed.
    con_timeout = 600
    con_login = None
    con_password = None
    con_speed = lines.DEFAULT_SPEED

    def __init__(self, model_key: str, hostname: str):
        self.model = rackmod.CATALOGUE[model_key]
        self.hostname = hostname
        self.enable = None
        self.users = {}
        self.motd = ""
        self.exec_timeout = ios.EXEC_TIMEOUT
        self.interfaces = collections.OrderedDict()
        for p in self.model.ports:
            if p.family == "ethernet":
                self.interfaces[p.name] = Interface(p.name, p.name, p.shutdown)
        self.routes = []  # (IPv4Network, IPv4Address)
        self.ipv6_routing = False
        self.routes6 = []  # (IPv6Network, IPv6Address)

    def interface(self, text: str):
        """The interface `text` names (IOS's abbreviations: fa0/1, fa 0/1,
        se0:23), or None."""
        key = text.replace(" ", "").lower()
        for name in self.interfaces:
            if name.lower() == key:
                return self.interfaces[name]
        m = re.match(r"([a-z]+)(.*)$", key)
        if not m:
            return None
        found = [
            i for name, i in self.interfaces.items()
            if (n := re.match(r"([a-z]+)(.*)$", name.lower())) and n.group(1).startswith(m.group(1)) and n.group(2) == m.group(2)
        ]
        return found[0] if len(found) == 1 else None

    def unshut(self) -> None:
        """Before a startup configuration is read: an interface it doesn't
        say is shut down isn't, whatever the factory's was."""
        for i in self.interfaces.values():
            i.shutdown = False

    def port_settings(self) -> dict:
        """What the rack's ports are configured as: {port: {speed, duplex, shutdown}}."""
        return {
            i.port: {"speed": i.speed, "duplex": i.duplex, "shutdown": i.shutdown}
            for i in self.interfaces.values() if i.port is not None and i.kind == "ethernet"
        }

    def create_interface(self, text: str):
        """The interface `text` names, made (a subinterface, a VLAN
        interface), or None if it isn't one that can be; or a str: why."""
        return create_subinterface(self, text) if self.routed else None

    def insert(self, i: Interface, after: str = None) -> None:
        """Puts `i` among the interfaces: after `after` and those of its
        that follow it, or last."""
        items = list(self.interfaces.items())
        at = len(items)
        if after is not None:
            for n, (name, x) in enumerate(items):
                if name == after or x.parent == after:
                    at = n + 1
        items.insert(at, (i.name, i))
        self.interfaces = collections.OrderedDict(items)

    # ---- writing it out

    def render(self) -> list:
        c = ["!", "version %s" % self.version, "service timestamps debug datetime msec",
             "service timestamps log datetime msec", "no service password-encryption", "!",
             "hostname %s" % self.hostname, "!"]
        if self.enable:
            c += ["enable secret 8 %s" % self.enable, "!"]
        for name, a in sorted(self.users.items()):
            w = a.words()
            c.append("username %s %ssecret 8 %s" % (name, w + " " if w else "", a.secret))
        if self.users:
            c.append("!")
        c += self.render_globals()
        for i in self.interfaces.values():
            c += self.render_interface(i) + ["!"]
        c += self.render_routing()
        for net, hop in self.routes:
            c.append("ip route %s %s %s" % (net.network_address, mask_of(net), hop))
        if self.routes:
            c.append("!")
        c += self.render_after()
        if self.motd:
            c += ["banner motd ^C%s^C" % self.motd, "!"]
        c += ["line con 0"] + self.render_con() + self.render_lines()
        c += ["line vty 0 %d" % (ios.VTYS - 1), " exec-timeout %d %d" % divmod(self.exec_timeout, 60),
              " login local", " transport input telnet", "!", "end"]
        return c

    def render_globals(self) -> list:
        return []

    def render_routing(self) -> list:
        return []

    def render_after(self) -> list:
        return []

    def render_ipv6_routing(self) -> list:
        return ["ipv6 unicast-routing", "!"] if self.ipv6_routing else []

    def render_routes6(self) -> list:
        return ["ipv6 route %s %s" % r for r in self.routes6] + ["!"] if self.routes6 else []

    def render_lines(self) -> list:
        return []

    def render_con(self) -> list:
        c = []
        if self.con_timeout != 600:
            c.append(" exec-timeout %d %d" % divmod(self.con_timeout, 60))
        if self.con_password:
            c.append(" password 8 %s" % self.con_password)
        if self.con_login:
            c.append(" login local" if self.con_login == "local" else " login")
        if self.con_speed != lines.DEFAULT_SPEED:
            c.append(" speed %d" % self.con_speed)
        return c

    def render_interface(self, i: Interface) -> list:
        c = ["interface %s" % i.name]
        if i.description:
            c.append(" description %s" % i.description)
        if i.kind == "sub" and i.dot1q is not None:
            c.append(" encapsulation dot1Q %d%s" % (i.dot1q, " native" if i.dot1q_native else ""))
        if self.routed or i.kind == "vlan":
            if i.ip is not None:
                c.append(" ip address %s %s" % (i.ip.ip, i.ip.netmask))
            elif i.kind != "dchannel":
                c.append(" no ip address")
        if i.ipv6 is not None:
            c.append(" ipv6 address %s" % i.ipv6)
        if i.nat:
            c.append(" ip nat %s" % i.nat)
        c += self.render_interface_more(i)
        if i.kind == "ethernet":
            if i.speed != "auto":
                c.append(" speed %s" % i.speed)
            if i.duplex != "auto":
                c.append(" duplex %s" % i.duplex)
        if i.shutdown:
            c.append(" shutdown")
        return c

    def render_interface_more(self, i: Interface) -> list:
        return []


def create_subinterface(cfg, text: str):
    """A routed device's subinterface, FastEthernet0/0.10: of an Ethernet
    interface of its."""
    key = text.replace(" ", "")
    if "." not in key:
        return None
    base, _, n = key.rpartition(".")
    parent = cfg.interface(base)
    if parent is None or parent.kind != "ethernet" or not n.isdigit() or not 0 < int(n) < 2**32:
        return None
    i = Interface("%s.%d" % (parent.name, int(n)), parent.port, kind="sub")
    i.parent = parent.name
    cfg.insert(i, parent.name)
    return i


class TelcoConfig(DeviceConfig):
    """inf-eth0's own: who builds the rack, and what it routes into the uplink."""

    version = "12.2"

    def __init__(self, hostname="inf-eth0"):
        self.model = None
        self.hostname = hostname
        self.enable = None
        self.users = {}
        self.motd = "inf-eth0, the telephone company. Authorized personnel only."
        self.exec_timeout = ios.EXEC_TIMEOUT
        self.interfaces = collections.OrderedDict()
        self.routes = []
        # The IPv6 prefixes routed into the uplink (to the router there), or
        # None: NAT64's (a /96), and the one callers' own addresses are in
        # (a /64, which may be the server's link's: only theirs are routed).
        self.prefix6 = None
        self.callers6 = None

    def port_settings(self) -> dict:
        return {}

    def render_routing(self) -> list:
        c = ["ipv6 route %s Uplink" % n for n in (self.prefix6, self.callers6) if n is not None]
        return c + ["!"] if c else []


class Controller:
    """A T1 controller of an access server's."""

    def __init__(self, n):
        self.n = n
        self.framing = "sf"
        self.linecode = "ami"
        self.pri = False
        self.description = ""


POOLS_MAX = 16


class Pool:
    """A DHCP pool: its network, default router, DNS servers and lease."""

    def __init__(self, name: str):
        self.name = name
        self.net = None  # IPv4Network
        self.default_router = None
        self.dns = []
        self.lease = 86400

    def lease_words(self) -> str:
        d, r = divmod(self.lease, 86400)
        h, m = divmod(r // 60, 60)
        if m:
            return "%d %d %d" % (d, h, m)
        if h:
            return "%d %d" % (d, h)
        return "%d" % d

    def render(self) -> list:
        c = ["ip dhcp pool %s" % self.name]
        if self.net is not None:
            c.append(" network %s %s" % (self.net.network_address, mask_of(self.net)))
        if self.default_router is not None:
            c.append(" default-router %s" % self.default_router)
        if self.dns:
            c.append(" dns-server %s" % " ".join(str(d) for d in self.dns))
        if self.lease != 86400:
            c.append(" lease %s" % self.lease_words())
        return c + ["!"]


class AccessServerConfig(DeviceConfig):
    """An AS5300's: its T1s, their D-channels, Dialer0 and its callers."""

    version = "12.2"

    def __init__(self, model_key="as5300", hostname="as1"):
        super().__init__(model_key, hostname)
        self.switch_type = None
        self.controllers = [Controller(n) for n in range(4)]
        for n in range(4):
            self.interfaces["Serial%d:23" % n] = Interface("Serial%d:23" % n, kind="dchannel")
        d = self.interfaces["Dialer0"] = Interface("Dialer0", kind="dialer")
        d.ip = ipaddress.IPv4Interface("10.64.0.1/24")
        p = Pool("DIALUP")
        p.net = ipaddress.IPv4Network("10.64.0.0/24")
        p.default_router = ipaddress.IPv4Address("10.64.0.1")
        p.dns = [ipaddress.IPv4Address("1.1.1.1"), ipaddress.IPv4Address("9.9.9.9")]
        self.pools = collections.OrderedDict([(p.name, p)])
        # The pool Dialer0's callers' addresses come from.
        self.peer_pool = p.name
        # Each call's (kbit/s, each way), calls in all, a user's at once.
        self.bandwidth = 10_000
        self.max_calls = 200
        self.per_user = 2
        # The modems' async lines (tty 1, ...): how each answers ("InOut",
        # "Dialin": it does; None: it doesn't).
        self.lines = {n: None for n in range(1, self.model.modems + 1)}

    def answers(self, tty: int) -> bool:
        return self.lines.get(tty) is not None

    @property
    def dialer(self) -> Interface:
        return self.interfaces["Dialer0"]

    def pri_ready(self, n: int):
        """Why calls can't come in on T1 `n` (as its configuration is), or None."""
        c = self.controllers[n]
        d = self.interfaces["Serial%d:23" % n]
        if not c.pri:
            return "controller T1 %d has no pri-group" % n
        if c.framing != TELCO_FRAMING or c.linecode != TELCO_LINECODE:
            return "controller T1 %d's framing or line code isn't the telephone company's" % n
        if self.switch_type != TELCO_SWITCH:
            return "the ISDN switch type isn't the telephone company's"
        if d.shutdown:
            return "Serial%d:23 is shut down" % n
        if not d.modem:
            return "Serial%d:23 doesn't take modem calls" % n
        return None

    def reserved(self) -> set:
        return {a.address for a in self.users.values() if a.address is not None}

    def pool_of(self, ip):
        """The pool whose network `ip` is in, or None."""
        for p in self.pools.values():
            if p.net is not None and ip in p.net:
                return p
        return None

    def vlan_interface(self, vlan: int):
        """The subinterface of VLAN `vlan`'s, or None."""
        for i in self.interfaces.values():
            if i.kind == "sub" and i.dot1q == vlan:
                return i
        return None

    def render_globals(self) -> list:
        c = []
        if self.switch_type:
            c += ["isdn switch-type %s" % self.switch_type, "!"]
        for p in self.pools.values():
            c += p.render()
        for t in self.controllers:
            c.append("controller T1 %d" % t.n)
            if t.description:
                c.append(" description %s" % t.description)
            c += [" framing %s" % t.framing, " linecode %s" % t.linecode]
            if t.pri:
                c.append(" pri-group timeslots 1-24")
            c.append("!")
        return c

    def render_routing(self) -> list:
        return self.render_ipv6_routing()

    def render_after(self) -> list:
        return self.render_routes6()

    def render_lines(self) -> list:
        """The async lines that answer, as IOS groups them: runs alike."""
        c, run = [], None
        for n in sorted(self.lines) + [None]:
            mode = self.lines.get(n) if n is not None else None
            if run is not None and (mode != run[2] or n != run[1] + 1):
                c.append("line %d" % run[0] if run[0] == run[1] else "line %d %d" % run[:2])
                c += [" modem %s" % run[2], " transport input all", " autoselect ppp"]
                run = None
            if mode is not None:
                run = (run[0], n, mode) if run is not None else (n, n, mode)
        return c

    def render_interface_more(self, i) -> list:
        if i.kind == "dchannel":
            return [" isdn incoming-voice modem"] if i.modem else []
        if i.kind == "dialer":
            return [
                " peer default ip address pool %s" % self.peer_pool,
                " bandwidth %d" % self.bandwidth,
                " max-calls %d" % self.max_calls,
                " max-calls per-user %d" % self.per_user,
            ]
        return []


class Acl:
    """A standard access list's entries: (permit, IPv4Network or None for any)."""

    def __init__(self):
        self.entries = []

    def permits(self, a) -> bool:
        for permit, net in self.entries:
            if net is None or a in net:
                return permit
        return False


class RouterConfig(DeviceConfig):
    """A 2600's: NAT, NAT64."""

    version = "12.2"

    def __init__(self, model_key="c2621", hostname="r1"):
        super().__init__(model_key, hostname)
        self.acls = {}  # number: Acl
        self.overload = None  # (acl number, interface name)
        self.statics = []  # (proto, inside IPv4Address, port, interface name, outside port)
        self.nat64 = None  # IPv6Network, a /96

    def render_routing(self) -> list:
        c = self.render_ipv6_routing()
        if self.overload:
            c.append("ip nat inside source list %d interface %s overload" % self.overload)
        for proto, ip, port, name, outside in self.statics:
            c.append("ip nat inside source static %s %s %d interface %s %d" % (proto, ip, port, name, outside))
        if self.overload or self.statics:
            c.append("!")
        if self.nat64 is not None:
            c += ["nat64 prefix stateful %s" % self.nat64, "!"]
        return c

    def render_after(self) -> list:
        c = self.render_routes6()
        for n, acl in sorted(self.acls.items()):
            for permit, net in acl.entries:
                what = "any" if net is None else ("host %s" % net.network_address if net.prefixlen == 32 else "%s %s" % (net.network_address, wildcard_of(net)))
                c.append("access-list %d %s %s" % (n, "permit" if permit else "deny", what))
        if self.acls:
            c.append("!")
        return c


class SwitchConfig(DeviceConfig):
    """A Catalyst's: its VLANs, ports, VLAN interfaces, spanning tree and
    default gateway."""

    version = "12.1"
    routed = False

    def __init__(self, model_key="c2950-24", hostname="sw1"):
        super().__init__(model_key, hostname)
        v = self.interfaces["Vlan1"] = Interface("Vlan1", kind="vlan")
        v.shutdown = True
        self.gateway = None
        self.vlans = {}  # those made (not the defaults): vlan: name
        self.stp_priority = {}  # vlan: priority, where it isn't the default

    def vlan_names(self) -> dict:
        """Every VLAN it has: vlan: name."""
        v = dict(DEFAULT_VLANS)
        v.update(self.vlans)
        return dict(sorted(v.items()))

    def has_vlan(self, n: int) -> bool:
        return n in DEFAULT_VLANS or n in self.vlans

    def create_interface(self, text: str):
        m = re.fullmatch(r"v[a-z]*\s*(\d+)", text.strip().lower())
        if not m or not "vlan".startswith(re.match(r"[a-z]+", text.strip().lower()).group(0)):
            return None
        n = int(m.group(1))
        if not 1 <= n <= 4094:
            return "% VLAN interfaces are Vlan1 to Vlan4094."
        i = Interface("Vlan%d" % n, kind="vlan", shutdown=True)
        self.insert(i)
        return i

    def render_globals(self) -> list:
        c = ["vtp mode transparent"]
        for v, p in sorted(self.stp_priority.items()):
            c.append("spanning-tree vlan %d priority %d" % (v, p))
        c.append("!")
        for v, name in sorted(self.vlans.items()):
            c.append("vlan %d" % v)
            if name != "VLAN%04d" % v:
                c.append(" name %s" % name)
            c.append("!")
        return c

    def render_interface_more(self, i: Interface) -> list:
        if i.kind != "ethernet":
            return []
        c = []
        if i.access_vlan != 1:
            c.append(" switchport access vlan %d" % i.access_vlan)
        if i.native_vlan != 1:
            c.append(" switchport trunk native vlan %d" % i.native_vlan)
        if i.allowed is not None:
            c.append(" switchport trunk allowed vlan %s" % (vlan_ranges(i.allowed) or "none"))
        if i.mode != "dynamic auto":
            c.append(" switchport mode %s" % i.mode)
        if i.nonegotiate:
            c.append(" switchport nonegotiate")
        return c

    def render_after(self) -> list:
        if self.gateway is None:
            return []
        return ["ip default-gateway %s" % self.gateway, "!"]


class TtyConfig:
    """A terminal server's async line: whether an exec starts on it,
    what may connect to it (reverse Telnet), how it's logged in to, and
    its speed."""

    def __init__(self):
        self.exec = True
        self.transport = "all"
        self.login = None  # None, "line" or "local"
        self.password = None
        self.speed = lines.DEFAULT_SPEED

    def key(self):
        return (self.exec, self.transport, self.login, self.password, self.speed)

    def render(self) -> list:
        c = []
        if not self.exec:
            c.append(" no exec")
        if self.password:
            c.append(" password 8 %s" % self.password)
        if self.login:
            c.append(" login local" if self.login == "local" else " login")
        if self.speed != lines.DEFAULT_SPEED:
            c.append(" speed %d" % self.speed)
        if self.transport != "all":
            c.append(" transport input %s" % self.transport)
        return c


HOSTS_MAX = 64
# Reverse Telnet to line N is TCP port 2000 + N, as IOS has it.
REVERSE_BASE = 2000


class TerminalServerConfig(DeviceConfig):
    """A 2511's: its async lines, and names for them (ip host)."""

    def __init__(self, model_key="c2511-rj", hostname="ts1"):
        super().__init__(model_key, hostname)
        n = sum(1 for p in self.model.ports if p.name.startswith("Line "))
        self.ttys = {i: TtyConfig() for i in range(1, n + 1)}
        self.hosts = collections.OrderedDict()  # name: (port, IPv4Address)

    def render_globals(self) -> list:
        c = ["ip host %s %d %s" % (name, port, ip) for name, (port, ip) in self.hosts.items()]
        return c + ["!"] if c else c

    def render_lines(self) -> list:
        """Its lines, as IOS groups them: runs alike."""
        c, start = [], None
        ns = sorted(self.ttys)
        for i, n in enumerate(ns):
            if start is None:
                start = n
            last = i + 1 == len(ns) or self.ttys[ns[i + 1]].key() != self.ttys[n].key()
            if last:
                c.append("line %d" % n if start == n else "line %d %d" % (start, n))
                c += self.ttys[n].render()
                start = None
        return c


CONFIGS = {
    "access-server": AccessServerConfig, "router": RouterConfig, "switch": SwitchConfig,
    "terminal-server": TerminalServerConfig,
}


def config_for(model_key: str, hostname: str):
    """A new configuration for a device of `model_key`'s, as it comes from
    the factory, or None (a device without one: a patch panel, a PDU)."""
    m = rackmod.CATALOGUE[model_key]
    cls = CONFIGS.get(m.kind)
    return cls(model_key, hostname) if cls else None


# ------------------------------------------------------------ commands: every device's


def plain_config(sh):
    return sh.config


# What `show version` says each kind runs: (platform, image, version).
IMAGES = boot.IMAGES


async def c_show_version(sh):
    cfg, con = sh.config, sh.console
    m = cfg.model
    plat, image, version = IMAGES[con.kind]
    booted = getattr(sh.device, "booted", None) or con.started
    up = int(time.time() - booted)
    for line in (
        "Cisco Internetwork Operating System Software",
        "IOS (tm) %s Software (%s), Version %s, RELEASE SOFTWARE (fc1)" % (plat, boot.image_name(image), version),
        "Copyright (c) 1986-2003 by cisco Systems, Inc.",
        "",
        "%s uptime is %s" % (cfg.hostname, ios_uptime(max(0, up))),
        "System returned to ROM by power-on",
        'System image file is "flash:%s.%s.bin"' % (image, re.sub(r"[().]", "", version).lower()),
        "",
        "%s with %s of memory." % (m.name if m else "inf-eth0", "65536K/16384K bytes" if m else "the server's"),
        "Processor board ID %s" % board_serial(sh),
        "%d terminal lines" % ios.VTYS,
        "",
        "Configuration register is 0x2102",
        "",
    ):
        sh.out(line)


def board_serial(sh) -> str:
    return boot.serial(sh.console.name or "inf-eth0")


async def c_show_users(sh):
    now = time.monotonic()
    sh.out("    Line       User       Host(s)              Idle       Location")
    line = getattr(sh.device, "con_line", None)
    s = line.session if line is not None else None
    if s is not None:
        mark = "*" if s is sh else " "
        sh.out("%s   0 con 0     %-10s idle                 %s" % (mark, (s.user or "")[:10], hms(now - s.active)))
    for s in sh.console.sessions:
        if s is None:
            continue
        mark = "*" if s is sh else " "
        sh.out("%s %3d vty %d     %-10s idle                 %s %s" % (mark, s.vty + 2, s.vty, (s.user or "")[:10], hms(now - s.active), s.peer))
    sh.out()


def number(toks, i, lo, hi):
    if i < len(toks) and toks[i][0].isdigit() and len(toks[i][0]) <= 10:
        n = int(toks[i][0])
        if lo <= n <= hi:
            return n
    return None


USERNAME_HELP = "[privilege 0-15] secret [0|8] SECRET"
DIALIN_HELP = (
    "[privilege 0-15] [bandwidth KBPS] [full-speed] [quota MB daily|weekly|monthly] "
    "[max-sessions 1-16] [ip address A.B.C.D] [ipv6 inbound] [vlan 1-4094] secret [0|8] SECRET"
)
LIMITS = "bandwidth | full-speed | quota | max-sessions | ip address | ipv6 inbound | vlan"


def pool_address(cfg, name, tok, out):
    try:
        ip = ipaddress.IPv4Address(tok)
    except ValueError:
        out("%% %s isn't an IPv4 address." % tok)
        return None
    if not ip.is_private or ip.is_loopback or ip.is_multicast or ip.is_unspecified:
        out("%% %s can't be a caller's." % ip)
        return None
    # (Pools and interfaces come after users in a configuration: when one's
    # read, those it doesn't have yet aren't checked here.)
    p = cfg.pool_of(ip)
    if p is not None and ip in (p.net.network_address, p.net.broadcast_address, p.default_router):
        out("%% %s isn't an address of the pool (%s)." % (ip, p.net))
        return None
    for i in cfg.interfaces.values():
        if i.ip is not None and i.ip.ip == ip:
            out("%% %s is %s's." % (ip, i.name))
            return None
    for other, a in cfg.users.items():
        if other != name and a.address == ip:
            out("%% %s is %s's." % (ip, other))
            return None
    return ip


async def c_username(sh, name, rest):
    cfg = sh.config
    dialin = isinstance(cfg, AccessServerConfig)
    if not USERNAME.match(name):
        sh.out("% A user name is 1 to 64 characters, without spaces.")
        return
    old = cfg.users.get(name)
    a = old.copy() if old else Account()
    toks = tokens(rest)
    i = 0
    while i < len(toks):
        word = toks[i][0].lower()
        if len(word) >= 2 and "privilege".startswith(word):
            n = number(toks, i + 1, 0, 15)
            if n is None:
                sh.out("% privilege takes a level, 0 to 15.")
                return
            a.priv = n
            i += 2
        elif dialin and "bandwidth".startswith(word):
            n = number(toks, i + 1, 8, 1_000_000)
            if n is None:
                sh.out("% bandwidth takes Kbit/sec, 8 to 1000000 (each way).")
                return
            a.bandwidth = n
            i += 2
        elif dialin and "full-speed".startswith(word):
            a.full_speed = True
            i += 1
        elif dialin and "quota".startswith(word):
            n = number(toks, i + 1, 1, 10_000_000)
            if n is None:
                sh.out("% quota takes MB, 1 to 10000000, and daily, weekly or monthly.")
                return
            a.quota = n
            i += 2
            if i < len(toks):
                p = [x for x in PERIODS if x.startswith(toks[i][0].lower())]
                if len(p) == 1:
                    a.period = p[0]
                    i += 1
        elif dialin and "max-sessions".startswith(word):
            n = number(toks, i + 1, 1, 16)
            if n is None:
                sh.out("% max-sessions takes 1 to 16.")
                return
            a.sessions = n
            i += 2
        elif dialin and word == "ip":
            if i + 2 >= len(toks) or not "address".startswith(toks[i + 1][0].lower()):
                sh.out("% ip takes address A.B.C.D.")
                return
            ip = pool_address(cfg, name, toks[i + 2][0], sh.out)
            if ip is None:
                return
            a.address = ip
            i += 3
        elif dialin and word == "vlan":
            n = number(toks, i + 1, 1, 4094)
            if n is None:
                sh.out("% vlan takes 1 to 4094.")
                return
            a.vlan = n
            i += 2
        elif dialin and word == "ipv6":
            if i + 1 >= len(toks) or not "inbound".startswith(toks[i + 1][0].lower()):
                sh.out("% ipv6 takes inbound.")
                return
            a.inbound6 = True
            i += 2
        elif len(word) >= 2 and ("secret".startswith(word) or "password".startswith(word)):
            if i + 1 >= len(toks):
                sh.out("% A secret is needed.")
                return
            h = await hashed(sh, rest[toks[i + 1][1]:])
            if h is None:
                return
            a.secret = h
            break
        else:
            sh.out("%% Invalid input: %s (%s)" % (toks[i][0], DIALIN_HELP if dialin else USERNAME_HELP))
            return
    if a.secret is None:
        sh.out("% A new user needs a secret.")
        return
    if old is None and len(cfg.users) >= USERS_MAX:
        sh.out("% There are too many users.")
        return
    cfg.users[name] = a
    sh.configured()
    if sh.device is not None:
        sh.device.reconfigured(user=name)


async def c_no_username(sh, name):
    cfg = sh.config
    if name not in cfg.users:
        sh.out("%% There's no user %s." % name)
        return
    del cfg.users[name]
    sh.configured()
    sh.console.kick(name)
    if sh.device is not None:
        sh.device.reconfigured(user=name, removed=True)
    if not any(a.priv >= 15 for a in cfg.users.values()) and not isinstance(sh, Replay):
        sh.out("% Warning: no user has privilege 15 now.")


async def c_no_username_limit(sh, name, what):
    a = sh.config.users.get(name)
    if a is None:
        sh.out("%% There's no user %s." % name)
        return
    toks = [t.lower() for t, _ in tokens(what)]
    i = 0
    while i < len(toks):
        t = toks[i]
        nxt = toks[i + 1] if i + 1 < len(toks) else ""
        if t == "ip" and nxt and "address".startswith(nxt):
            a.address = None
            i += 2
        elif t == "ipv6" and nxt and "inbound".startswith(nxt):
            a.inbound6 = False
            i += 2
        elif t == "vlan":
            a.vlan = None
            i += 1
        elif "bandwidth".startswith(t):
            a.bandwidth = None
            i += 1
        elif "full-speed".startswith(t):
            a.full_speed = False
            i += 1
        elif "quota".startswith(t):
            a.quota = None
            i += 1
        elif "max-sessions".startswith(t):
            a.sessions = None
            i += 1
        else:
            sh.out("%% %s: %s." % (toks[i], LIMITS))
            return
    sh.configured()
    if sh.device is not None:
        sh.device.reconfigured(user=name)


def changed(sh) -> None:
    """The configuration changed in a way the device acts on at once."""
    sh.configured()
    if sh.device is not None:
        sh.device.reconfigured()


# ---- interfaces


async def c_interface(sh, text):
    i = sh.config.interface(text)
    if i is None:
        i = sh.config.create_interface(text)
        if isinstance(i, str):
            sh.out(i)
            return
        if i is None:
            sh.out("%% Invalid input detected: there's no interface %s here." % text.strip())
            return
        changed(sh)
    sh.iface = i
    sh.mode = "config-subif" if i.kind == "sub" else "config-if"


async def c_no_interface(sh, text):
    cfg = sh.config
    i = cfg.interface(text)
    if i is None:
        sh.out("%% Invalid input detected: there's no interface %s here." % text.strip())
        return
    if i.kind not in ("sub", "vlan") or i.name == "Vlan1":
        sh.out("% Removal of physical interfaces is not permitted" if i.kind == "ethernet" else "%% %s can't be removed." % i.name)
        return
    del cfg.interfaces[i.name]
    changed(sh)


def iface(sh, *kinds):
    i = getattr(sh, "iface", None)
    if i is None or (kinds and i.kind not in kinds):
        sh.out("%% Invalid input detected: not on %s." % (i.name if i else "this interface"))
        return None
    return i


async def c_description(sh, text):
    i = iface(sh)
    if i:
        i.description = printable(text, 200)
        sh.configured()


async def c_no_description(sh):
    i = iface(sh)
    if i:
        i.description = ""
        sh.configured()


async def c_ip_address(sh, ip, mask):
    i = iface(sh, "ethernet", "dialer", "vlan", "sub")
    if not i:
        return
    if i.kind == "ethernet" and not sh.config.routed:
        sh.out("% A switch port has no address: give a VLAN interface one.")
        return
    if i.kind == "sub" and i.dot1q is None:
        sh.out("% Configuring IP routing on a LAN subinterface is only allowed if that subinterface "
               "is already configured as part of an IEEE 802.10, IEEE 802.1Q, or ISL vLAN.")
        return
    try:
        a = ipaddress.IPv4Interface("%s/%s" % (ip, mask))
    except ValueError:
        sh.out("%% Bad mask %s for address %s" % (mask, ip))
        return
    if a.network.prefixlen > 30 or a.ip in (a.network.network_address, a.network.broadcast_address):
        sh.out("%% Bad mask /%d for address %s" % (a.network.prefixlen, ip))
        return
    for other in sh.config.interfaces.values():
        if other is not i and other.ip is not None and other.ip.network.overlaps(a.network):
            sh.out("%% %s overlaps with %s" % (a.network, other.name))
            return
    i.ip = a
    changed(sh)


async def c_no_ip_address(sh, *args):
    i = iface(sh)
    if i:
        i.ip = None
        changed(sh)


async def c_ipv6_address(sh, text):
    i = iface(sh, "ethernet", "sub", "dialer")
    if not i:
        return
    try:
        a = ipaddress.IPv6Interface(text)
    except ValueError:
        sh.out("%% %s isn't an IPv6 address with its prefix length." % text)
        return
    if a.network.prefixlen > 126 or a.ip.is_multicast or a.ip.is_link_local:
        sh.out("% That address can't be an interface's.")
        return
    if i.kind == "dialer" and (a.network.prefixlen != 64 or a.ip == a.network.network_address):
        sh.out("% Callers make their addresses in it: it takes an address of its own in a /64.")
        return
    i.ipv6 = a
    changed(sh)


async def c_no_ipv6_address(sh, *args):
    i = iface(sh)
    if i:
        i.ipv6 = None
        changed(sh)


async def c_shutdown(sh):
    i = iface(sh)
    if i and not i.shutdown:
        i.shutdown = True
        changed(sh)
        sh.console.log("%%LINK-5-CHANGED: Interface %s, changed state to administratively down", i.name)


async def c_no_shutdown(sh):
    i = iface(sh)
    if i and i.shutdown:
        i.shutdown = False
        if i.kind == "vlan":
            # A 2950 has one VLAN interface up at a time.
            for other in sh.config.interfaces.values():
                if other.kind == "vlan" and other is not i and not other.shutdown:
                    other.shutdown = True
                    sh.console.log("%%LINK-5-CHANGED: Interface %s, changed state to administratively down", other.name)
        changed(sh)


# ---- 802.1Q subinterfaces


async def c_encapsulation(sh, vlan, native=False):
    i = iface(sh, "sub")
    if not i:
        return
    for other in sh.config.interfaces.values():
        if other is not i and other.parent == i.parent and other.dot1q == vlan:
            sh.out("%% Configuration of multiple subinterfaces of the same main interface with the same "
                   "VID (%d) is not permitted. This VID is already configured on %s." % (vlan, other.name))
            return
        if native and other is not i and other.parent == i.parent and other.dot1q_native:
            sh.out("%% %s is the native VLAN's subinterface already." % other.name)
            return
    i.dot1q, i.dot1q_native = vlan, native
    changed(sh)


async def c_no_encapsulation(sh, *args):
    i = iface(sh, "sub")
    if i:
        i.dot1q, i.dot1q_native, i.ip, i.ipv6 = None, False, None, None
        changed(sh)


# ---- a Catalyst's VLANs and ports


async def c_vlan(sh, n):
    cfg = sh.config
    if not cfg.has_vlan(n):
        if len(cfg.vlans) + len(DEFAULT_VLANS) >= VLANS_MAX:
            sh.out("%% The switch has room for %d VLANs." % VLANS_MAX)
            return
        cfg.vlans[n] = "VLAN%04d" % n
        changed(sh)
    sh.vlan = n
    sh.mode = "config-vlan"


async def c_no_vlan(sh, n):
    cfg = sh.config
    if n in DEFAULT_VLANS:
        sh.out("%%Default VLAN %d may not be deleted." % n)
        return
    if cfg.vlans.pop(n, None) is not None:
        cfg.stp_priority.pop(n, None)
        changed(sh)


async def c_vlan_name(sh, name):
    if sh.vlan in DEFAULT_VLANS:
        sh.out("%%Default VLAN %d may not have its name changed." % sh.vlan)
        return
    if len(name) > 32 or not printable(name, 32) == name:
        sh.out("% A VLAN's name is 1 to 32 characters.")
        return
    sh.config.vlans[sh.vlan] = name
    sh.configured()


async def c_no_vlan_name(sh):
    if sh.vlan not in DEFAULT_VLANS:
        sh.config.vlans[sh.vlan] = "VLAN%04d" % sh.vlan
        sh.configured()


async def c_stp_priority(sh, vlan, prio):
    if prio % 4096:
        sh.out("% Bridge Priority must be in increments of 4096.")
        sh.out("% Allowed values are:")
        sh.out("  " + " ".join(str(p) for p in range(0, 61441, 4096)))
        return
    if prio == STP_PRIORITY:
        sh.config.stp_priority.pop(vlan, None)
    else:
        sh.config.stp_priority[vlan] = prio
    changed(sh)


async def c_no_stp_priority(sh, vlan):
    sh.config.stp_priority.pop(vlan, None)
    changed(sh)


def switchport(sh):
    return iface(sh, "ethernet")


async def c_switchport_mode(sh, mode):
    i = switchport(sh)
    if not i:
        return
    if mode.startswith("dynamic") and i.nonegotiate:
        sh.out("Command rejected: Conflict between 'nonegotiate' and 'dynamic' status on this interface: %s" % short_name(i.name))
        return
    i.mode = mode
    changed(sh)


async def c_access_vlan(sh, n):
    i = switchport(sh)
    if not i:
        return
    if not sh.config.has_vlan(n):
        if len(sh.config.vlans) + len(DEFAULT_VLANS) >= VLANS_MAX:
            sh.out("%% The switch has room for %d VLANs." % VLANS_MAX)
            return
        sh.out("%% Access VLAN does not exist. Creating vlan %d" % n)
        sh.config.vlans[n] = "VLAN%04d" % n
    i.access_vlan = n
    changed(sh)


async def c_no_access_vlan(sh, *args):
    i = switchport(sh)
    if i:
        i.access_vlan = 1
        changed(sh)


async def c_native_vlan(sh, n):
    i = switchport(sh)
    if i:
        i.native_vlan = n
        changed(sh)


async def c_no_native_vlan(sh, *args):
    i = switchport(sh)
    if i:
        i.native_vlan = 1
        changed(sh)


async def c_allowed_vlan(sh, text):
    i = switchport(sh)
    if not i:
        return
    words = text.split()
    every = set(range(1, 4095))
    now = every if i.allowed is None else set(i.allowed)
    if words == ["all"]:
        new = None
    elif words == ["none"]:
        new = set()
    elif len(words) == 2 and words[0] in ("add", "remove", "except"):
        v = parse_vlans(words[1])
        if v is None:
            sh.out("Command rejected: Bad VLAN allowed list. You have to include all default vlans, e.g. 1-2,1002-1005.")
            return
        new = {"add": now | v, "remove": now - v, "except": every - v}[words[0]]
    elif len(words) == 1 and parse_vlans(words[0]) is not None:
        new = parse_vlans(words[0])
    else:
        sh.out("% Invalid input detected: a list of VLANs (1,10,20-30), all, none, or add, remove or except and a list.")
        return
    if new is not None and new == every:
        new = None
    i.allowed = None if new is None else frozenset(new)
    changed(sh)


async def c_no_allowed_vlan(sh, *args):
    i = switchport(sh)
    if i:
        i.allowed = None
        changed(sh)


async def c_nonegotiate(sh, on):
    i = switchport(sh)
    if not i:
        return
    if on and i.mode.startswith("dynamic"):
        sh.out("Command rejected: Conflict between 'nonegotiate' and 'dynamic' status on this interface: %s" % short_name(i.name))
        return
    i.nonegotiate = on
    changed(sh)


async def c_speed(sh, v):
    i = iface(sh, "ethernet")
    if not i:
        return
    p = sh.config.model.by_name[i.port]
    if v != "auto" and int(v) not in p.speeds:
        sh.out("%% %s runs at %s Mb/s." % (i.name, "/".join(map(str, p.speeds))))
        return
    i.speed = v if v == "auto" else int(v)
    changed(sh)


async def c_duplex(sh, v):
    i = iface(sh, "ethernet")
    if i:
        i.duplex = v
        changed(sh)


async def c_ip_nat_side(sh, side):
    i = iface(sh, "ethernet", "sub")
    if i:
        i.nat = side
        changed(sh)


async def c_no_ip_nat_side(sh, side):
    i = iface(sh, "ethernet", "sub")
    if i and i.nat == side:
        i.nat = None
        changed(sh)


# ---- routes


async def c_ip_route(sh, net, mask, hop):
    try:
        n = ipaddress.IPv4Network("%s/%s" % (net, mask))
    except ValueError:
        sh.out("%Inconsistent address and mask")
        return
    if (n, hop) in sh.config.routes:
        return
    if len(sh.config.routes) >= ROUTES_MAX:
        sh.out("% There are too many routes.")
        return
    sh.config.routes.append((n, hop))
    changed(sh)


async def c_no_ip_route(sh, net, mask, hop):
    try:
        n = ipaddress.IPv4Network("%s/%s" % (net, mask))
    except ValueError:
        sh.out("%Inconsistent address and mask")
        return
    if (n, hop) not in sh.config.routes:
        sh.out("%No matching route to delete")
        return
    sh.config.routes.remove((n, hop))
    changed(sh)


async def c_show_ip_brief(sh):
    sh.out("Interface              IP-Address      OK? Method Status                Protocol")
    for i in sh.config.interfaces.values():
        st, proto = interface_status(sh, i)
        ip = str(i.ip.ip) if i.ip is not None else "unassigned"
        sh.out("%-22s %-15s YES %-6s %-21s %s" % (i.name, ip, "manual" if i.ip else "unset", st, proto))


def interface_status(sh, i):
    """(status, protocol), as `show ip interface brief` says them."""
    if i.shutdown:
        return "administratively down", "down"
    d = sh.device
    up = d is not None and d.interface_up(i.name)
    if i.kind == "vlan":
        return "up", "up" if up else "down"
    return ("up", "up") if up else ("down", "down")


async def c_show_interfaces(sh, text=""):
    if text.strip():
        i = sh.config.interface(text)
        if i is None:
            sh.out("%% Invalid input detected: there's no interface %s here." % text.strip())
            return
        show = [i]
    else:
        show = list(sh.config.interfaces.values())
    d = sh.device
    for i in show:
        st, proto = interface_status(sh, i)
        sh.out("%s is %s, line protocol is %s" % (i.name, st, proto))
        fast = "Fast Ethernet" if "Fast" in i.name else "Lance"
        hw = {"ethernet": fast, "sub": fast, "dialer": "Unknown", "vlan": "EtherSVI", "dchannel": "D-channel"}[i.kind]
        mac = d.mac_of(i.name) if d is not None else None
        sh.out("  Hardware is %s%s" % (hw, ", address is %s (bia %s)" % (dotted_mac(mac), dotted_mac(mac)) if mac else ""))
        if i.description:
            sh.out("  Description: %s" % i.description)
        if i.ip is not None:
            sh.out("  Internet address is %s" % i.ip.with_prefixlen)
        if i.kind == "sub" and i.dot1q is not None:
            sh.out("  Encapsulation 802.1Q Virtual LAN, Vlan ID  %d." % i.dot1q)
        if i.kind == "ethernet" and d is not None:
            l = d.negotiated(i.name)
            if l is not None:
                sh.out("  %s-duplex, %dMb/s" % (l[1].capitalize(), l[0]))
            else:
                sh.out("  %s-duplex, %s" % ({"auto": "Auto", "half": "Half", "full": "Full"}[i.duplex], "Auto Speed" if i.speed == "auto" else "%dMb/s" % i.speed))
        c = d.counters(i.name) if d is not None else None
        if c:
            sh.out("     %d packets input, %d bytes" % (c.get("in_packets", 0), c.get("in_bytes", 0)))
            sh.out("     %d packets output, %d bytes" % (c.get("out_packets", 0), c.get("out_bytes", 0)))
            if c.get("drops"):
                sh.out("     %d input drops" % c["drops"])


async def c_show_ip_route(sh):
    cfg = sh.config
    sh.out("Codes: C - connected, S - static")
    sh.out()
    gw = [h for n, h in cfg.routes if n.prefixlen == 0]
    sh.out("Gateway of last resort is %s" % ("%s to network 0.0.0.0" % gw[0] if gw else "not set"))
    sh.out()
    rows = []
    for i in cfg.interfaces.values():
        if i.ip is not None and interface_status(sh, i)[1] == "up":
            rows.append((i.ip.network, "C    %s is directly connected, %s" % (i.ip.network, i.name)))
    for n, h in cfg.routes:
        rows.append((n, "S%s   %s [1/0] via %s" % ("*" if n.prefixlen == 0 else " ", n, h)))
    for _, line in sorted(rows, key=lambda r: (int(r[0].network_address), r[0].prefixlen)):
        sh.out(line)


async def c_show_ipv6_route(sh):
    cfg = sh.config
    sh.out("Codes: C - Connected, S - Static")
    rows = []
    for i in cfg.interfaces.values():
        if i.ipv6 is not None and interface_status(sh, i)[1] == "up":
            rows.append((i.ipv6.network, "C", "via ::, %s" % i.name))
    rows += [(n, "S", "via %s" % h) for n, h in cfg.routes6]
    for n, code, via in sorted(rows, key=lambda r: (int(r[0].network_address), r[0].prefixlen)):
        sh.out("%s   %s [%d/0]" % (code, n, code == "S"))
        sh.out("     %s" % via)


async def c_show_ipv6_brief(sh):
    for i in sh.config.interfaces.values():
        if i.kind == "dchannel":
            continue
        sh.out("%-26s [%s/%s]" % ((i.name,) + interface_status(sh, i)))
        mac = sh.device.mac_of(i.name) if sh.device is not None else None
        if i.ipv6 is None:
            sh.out("    unassigned")
            continue
        if mac is not None:
            sh.out("    %s" % str(ipaddress.IPv6Address(ip6.link_local(mac))).upper())
        sh.out("    %s" % str(i.ipv6.ip).upper())


async def c_show_ipv6_neighbors(sh):
    sh.out("%-39s %3s %-14s %-5s %s" % ("IPv6 Address", "Age", "Link-layer Addr", "State", "Interface"))
    for ip, age, mac, name in sh.device.neighbors6() if sh.device is not None else []:
        sh.out("%-39s %3d %-15s %-5s %s" % (ip.upper(), age, dotted_mac(mac), "REACH" if not age else "STALE", short_name(name)))


# ---- the access server's


async def c_switch_type(sh, kind):
    if kind not in SWITCH_TYPES:
        sh.out("%% Switch types: %s." % ", ".join(SWITCH_TYPES))
        return
    sh.config.switch_type = kind
    changed(sh)


async def c_no_switch_type(sh):
    sh.config.switch_type = None
    changed(sh)


async def c_controller(sh, n):
    sh.controller = sh.config.controllers[n]
    sh.mode = "config-controller"


async def c_framing(sh, kind):
    sh.controller.framing = kind
    changed(sh)


async def c_linecode(sh, kind):
    sh.controller.linecode = kind
    changed(sh)


async def c_pri_group(sh):
    sh.controller.pri = True
    changed(sh)


async def c_no_pri_group(sh):
    sh.controller.pri = False
    changed(sh)


async def c_controller_description(sh, text):
    sh.controller.description = printable(text, 200)
    sh.configured()


async def c_line_tty(sh, a, b=None):
    b = a if b is None else b
    if b < a or b > len(sh.config.lines):
        sh.out("%% This access server's lines are 1 to %d." % len(sh.config.lines))
        return
    sh.ttys = (a, b)
    sh.mode = "config-tty"


async def c_line_modem(sh, mode):
    a, b = sh.ttys
    for n in range(a, b + 1):
        sh.config.lines[n] = mode
    sh.configured()


MODEM_STATES = {"idle": "Idle", "ring": "Ring", "v8": "V.8", "probing": "Probe", "train": "Train",
                "final": "Final", "lapm": "LAPM", "conn": "Conn"}


async def c_show_modem(sh):
    d = sh.device
    if d is None:
        return
    now = time.monotonic()
    sh.out("    Mdm  Typ      Status  Tx/Rx          Duration  Line  Inc calls  Succ")
    for m in d.modems:
        tr = m.training
        rates = "%d/%d" % (tr.rx, tr.tx) if tr is not None and m.state == "conn" else "-"
        succ = "%d%%" % (100 * m.connected // m.incoming) if m.incoming else "-"
        sh.out("  %s %-4s %-8s %-7s %-14s %-9s %-5s %5d/%-4d %s" % (
            "*" if m.call is not None else " ", m.name, tr.modulation if tr is not None and m.call is not None else "-",
            MODEM_STATES[m.state] if sh.config.answers(m.tty) or m.state != "idle" else "Off", rates,
            hms(now - m.since) if m.call is not None else "00:00:00",
            "As%d" % m.tty, m.connected, m.incoming - m.connected, succ))


async def c_show_modem_summary(sh):
    d = sh.device
    if d is None:
        return
    ms = d.modems
    inc = sum(m.incoming for m in ms)
    ok = sum(m.connected for m in ms)
    sh.out("  Incoming calls      Modems")
    sh.out("  Succ   Fail  Pct.   In use  Training  Idle  Off")
    sh.out("  %-6d %-5d %3s%%   %-7d %-9d %-5d %d" % (
        ok, inc - ok, 100 * ok // inc if inc else 0,
        sum(1 for m in ms if m.state == "conn"),
        sum(1 for m in ms if m.call is not None and m.state != "conn"),
        sum(1 for m in ms if m.call is None and sh.config.answers(m.tty)),
        sum(1 for m in ms if m.call is None and not sh.config.answers(m.tty))))


async def c_incoming_modem(sh):
    i = iface(sh, "dchannel")
    if i:
        i.modem = True
        changed(sh)


async def c_no_incoming_modem(sh):
    i = iface(sh, "dchannel")
    if i:
        i.modem = False
        changed(sh)


def dialer(sh):
    return iface(sh, "dialer")


async def c_bandwidth(sh, kbps):
    if dialer(sh):
        sh.config.bandwidth = kbps
        changed(sh)


async def c_no_bandwidth(sh):
    if dialer(sh):
        sh.config.bandwidth = AccessServerConfig().bandwidth
        changed(sh)


async def c_max_calls(sh, n):
    if dialer(sh):
        sh.config.max_calls = n
        changed(sh)


async def c_no_max_calls(sh):
    if dialer(sh):
        sh.config.max_calls = AccessServerConfig().max_calls
        changed(sh)


async def c_per_user(sh, n):
    if dialer(sh):
        sh.config.per_user = n
        changed(sh)


async def c_no_per_user(sh):
    if dialer(sh):
        sh.config.per_user = AccessServerConfig().per_user
        changed(sh)


async def c_peer_pool(sh, name):
    if dialer(sh):
        sh.config.peer_pool = name
        changed(sh)


async def c_dhcp_pool(sh, name):
    cfg = sh.config
    if isinstance(sh, Replay) and not getattr(sh, "pools_read", False):
        # The first pool a configuration that's read names is the factory's,
        # with its defaults (which older configurations left unsaid), under
        # that name.
        sh.pools_read = True
        if name not in cfg.pools and list(cfg.pools) == ["DIALUP"]:
            p = cfg.pools.pop("DIALUP")
            p.name = name
            cfg.pools[name] = p
            if cfg.peer_pool == "DIALUP":
                cfg.peer_pool = name
    if name not in cfg.pools:
        if not USERNAME.match(name) or len(name) > 32:
            sh.out("% A pool's name is 1 to 32 characters, without spaces.")
            return
        if len(cfg.pools) >= POOLS_MAX:
            sh.out("%% There are %d pools already." % POOLS_MAX)
            return
        cfg.pools[name] = Pool(name)
        sh.configured()
    sh.pool = cfg.pools[name]
    sh.mode = "config-dhcp"


async def c_no_dhcp_pool(sh, name):
    if sh.config.pools.pop(name, None) is None:
        sh.out("%% There's no pool %s." % name)
        return
    changed(sh)


async def c_network(sh, ip, mask):
    try:
        n = ipaddress.IPv4Network("%s/%s" % (ip, mask))
    except ValueError:
        sh.out("% Bad network and mask.")
        return
    if n.prefixlen > 30 or n.prefixlen < 16:
        sh.out("% A pool is a /16 to a /30.")
        return
    for other in sh.config.pools.values():
        if other is not sh.pool and other.net is not None and other.net.overlaps(n):
            sh.out("%% %s overlaps with pool %s." % (n, other.name))
            return
    sh.pool.net = n
    changed(sh)


async def c_default_router(sh, ip):
    sh.pool.default_router = ip
    changed(sh)


async def c_dns(sh, text):
    servers = []
    for tok, _ in tokens(text):
        try:
            servers.append(ipaddress.IPv4Address(tok))
        except ValueError:
            sh.out("%% %s isn't an IPv4 address." % tok)
            return
    if not 1 <= len(servers) <= 8:
        sh.out("% 1 to 8 DNS servers.")
        return
    sh.pool.dns = servers
    sh.configured()


async def c_no_dns(sh):
    sh.pool.dns = []
    sh.configured()


async def c_lease(sh, d, h=0, m=0):
    s = d * 86400 + h * 3600 + m * 60
    if s < 60:
        sh.out("% A lease is a minute at least.")
        return
    sh.pool.lease = s
    sh.configured()


async def c_show_controllers(sh):
    cfg, d = sh.config, sh.device
    for t in cfg.controllers:
        link = d.t1_state(t.n) if d is not None else None
        sh.out("T1 %d is %s." % (t.n, "up" if link == "up" else "down"))
        if link not in ("up", None):
            sh.out("  %s" % link)
        sh.out("  Applique type is Channelized T1")
        if t.description:
            sh.out("  Description: %s" % t.description)
        sh.out("  Framing is %s, Line Code is %s, Clock Source is Line." % (t.framing.upper(), t.linecode.upper()))


async def c_show_isdn_status(sh):
    cfg, d = sh.config, sh.device
    sh.out("Global ISDN Switchtype = %s" % (cfg.switch_type or "none"))
    for t in cfg.controllers:
        if not t.pri:
            continue
        sh.out("ISDN Serial%d:23 interface" % t.n)
        why = cfg.pri_ready(t.n)
        link = d.t1_state(t.n) if d is not None else "down"
        up = why is None and link == "up"
        sh.out("    Layer 1 Status:")
        sh.out("        %s" % ("ACTIVE" if link == "up" else "DEACTIVATED"))
        sh.out("    Layer 2 Status:")
        sh.out("        TEI = 0, Ces = 1, SAPI = 0, State = %s" % ("MULTIPLE_FRAME_ESTABLISHED" if up else "TEI_ASSIGNED"))
        if why and link == "up":
            sh.out("        (%s)" % why)
        calls = d.calls_on(t.n) if d is not None else 0
        sh.out("    Layer 3 Status:")
        sh.out("        %s" % ("%s" % plural(calls, "Active Layer 3 Call") if calls else "0 Active Layer 3 Call(s)"))


async def c_show_caller(sh, who=None):
    d = sh.device
    callers = d.callers() if d is not None else []
    if sh.priv < 15:
        callers = [c for c in callers if c.user == sh.user]
    if who is not None:
        callers = [c for c in callers if c.user == who]
        if not callers:
            sh.out("%% %s isn't connected." % who)
            return
        for c in callers:
            for line in d.describe(c):
                sh.out(line)
            sh.out()
        return
    if not callers:
        sh.out("No callers.")
        return
    now = time.monotonic()
    sh.out("  %-6s %-16s %-15s %-15s %-9s %-9s" % ("Line", "User", "IP Address", "MAC Address", "Active", "Idle"))
    for c in callers:
        sh.out("  As%-4d %-16s %-15s %-15s %-9s %-9s" % (c.line, c.user[:16], c.ip, dotted_mac(c.mac), hms(now - c.since), hms(now - c.last)))


async def c_show_dhcp_binding(sh):
    d = sh.device
    sh.out("Bindings from all pools not associated with VRF:")
    sh.out("IP address      Hardware address    Lease expiration         Type       User")
    wall = time.time() - time.monotonic()
    for c in d.callers() if d is not None else []:
        expires = time.strftime("%b %d %Y %I:%M %p", time.gmtime(wall + c.since + c.pool.lease))
        a = sh.config.users.get(c.user)
        kind = "Manual" if a is not None and a.address == c.ip else "Automatic"
        sh.out("%-15s %-19s %-24s %-10s %s" % (c.ip, dotted_mac(c.mac), expires, kind, c.user))


async def c_clear_line(sh, n):
    d = sh.device
    for c in d.callers() if d is not None else []:
        if c.line == n:
            a = await sh.ask("[confirm]")
            if a is None or a.strip().lower() not in ("", "y", "yes"):
                return
            d.hang_up(c, "Disconnected by the administrator.")
            sh.console.log("%%LINE-5-CLEARED: As%d (%s) cleared by %s%s", n, c.user, sh.user, sh.where())
            sh.out(" [OK]")
            return
    sh.out("%% Line As%d isn't in use." % n)


async def c_clear_caller(sh, who):
    d = sh.device
    callers = [c for c in d.callers() if c.user == who] if d is not None else []
    if not callers:
        sh.out("%% %s isn't connected." % who)
        return
    for c in callers:
        d.hang_up(c, "Disconnected by the administrator.")
    sh.console.log("%%LINE-5-CLEARED: %s's calls cleared by %s%s", who, sh.user, sh.where())
    sh.out("Hung up %s." % plural(len(callers), "call"))


async def c_show_quota(sh):
    cfg, d = sh.config, sh.device
    if not cfg.users:
        sh.out("No users.")
        return
    sh.out("%-16s %-12s %-16s %-10s %-5s %s" % ("User", "Bandwidth", "Quota", "Used", "Calls", "Resets (UTC)"))
    for name, a in sorted(cfg.users.items()):
        bw = "full speed" if a.full_speed and not a.bandwidth else "%d Kb/s" % a.bandwidth if a.bandwidth else "(%d)" % cfg.bandwidth
        calls = "%d" % a.sessions if a.sessions else "(%d)" % cfg.per_user
        if a.quota and d is not None:
            e = d.usage.entry(name, a.period)
            quota = "%d MB/%s" % (a.quota, PERIOD_NOUN[a.period])
            used = "%.1f MB" % (e[3] / MB)
            resets = time.strftime("%b %d %H:%M", time.gmtime(e[2]))
        else:
            quota, used, resets = "none", "-", "-"
        sh.out("%-16s %-12s %-16s %-10s %-5s %s" % (name[:16], bw, quota, used, calls, resets))
    sh.out("(In parentheses: Dialer0's, which the user has no limit of their own instead of.)")


async def c_clear_quota(sh, who):
    if who not in sh.config.users:
        sh.out("%% There's no user %s." % who)
        return
    if sh.device is not None:
        sh.device.usage.clear(who)
    sh.console.log("%%QUOTA-5-CLEARED: %s's usage cleared by %s%s", who, sh.user, sh.where())
    sh.out("[OK]")


# ---- the router's


def acl_entry(text, out):
    """`any`, `host A.B.C.D`, `A.B.C.D [WILDCARD]` as an IPv4Network or
    None (any); False if it's none of them."""
    toks = text.split()
    try:
        if toks == ["any"]:
            return None
        if len(toks) == 2 and toks[0] == "host":
            return ipaddress.IPv4Network(toks[1] + "/32")
        if len(toks) in (1, 2):
            wild = ipaddress.IPv4Address(toks[1] if len(toks) == 2 else "0.0.0.0")
            mask = ipaddress.IPv4Address(int(wild) ^ 0xFFFFFFFF)
            return ipaddress.IPv4Network("%s/%s" % (toks[0], mask))
    except ValueError:
        pass
    out("% An entry is any, host A.B.C.D, or A.B.C.D and a wildcard (0.0.0.255).")
    return False


async def c_access_list(sh, n, action, text):
    net = acl_entry(text, sh.out)
    if net is False:
        return
    acls = sh.config.acls
    if n not in acls and len(acls) >= ACLS_MAX:
        sh.out("% There are too many access lists.")
        return
    acl = acls.setdefault(n, Acl())
    if len(acl.entries) >= 100:
        sh.out("% That access list is full.")
        return
    acl.entries.append((action == "permit", net))
    changed(sh)


async def c_no_access_list(sh, n):
    if sh.config.acls.pop(n, None) is not None:
        changed(sh)


def routed_interface(sh, text):
    i = sh.config.interface(text)
    if i is None or i.port is None:
        sh.out("%% There's no interface %s here." % text)
        return None
    return i


async def c_nat_overload(sh, n, text):
    i = routed_interface(sh, text)
    if i:
        sh.config.overload = (n, i.name)
        changed(sh)


async def c_no_nat_overload(sh, *args):
    if sh.config.overload is not None:
        sh.config.overload = None
        changed(sh)


async def c_nat_static(sh, proto, inside, port, text, outside):
    i = routed_interface(sh, text)
    if not i:
        return
    cfg = sh.config
    entry = (proto, inside, port, i.name, outside)
    if entry in cfg.statics:
        return
    for s in cfg.statics:
        if s[0] == proto and s[4] == outside:
            sh.out("%% %s port %d goes to %s:%d already." % (proto, outside, s[1], s[2]))
            return
    if len(cfg.statics) >= FORWARDS_MAX:
        sh.out("% There are too many static translations.")
        return
    cfg.statics.append(entry)
    changed(sh)


async def c_no_nat_static(sh, proto, inside, port, text, outside):
    i = sh.config.interface(text)
    entry = (proto, inside, port, i.name if i else text, outside)
    if entry not in sh.config.statics:
        sh.out("% There's no such static translation.")
        return
    sh.config.statics.remove(entry)
    changed(sh)


async def c_nat64_prefix(sh, text):
    try:
        net = ipaddress.IPv6Network(text)
    except ValueError:
        sh.out("%% %s isn't an IPv6 prefix (with its host bits 0)." % text)
        return
    if net.prefixlen != 96:
        sh.out("% The prefix is a /96: IPv4 addresses are its last 32 bits.")
        return
    sh.config.nat64 = net
    changed(sh)


async def c_no_nat64_prefix(sh):
    sh.config.nat64 = None
    changed(sh)


async def c_ipv6_routing(sh):
    sh.config.ipv6_routing = True
    changed(sh)


async def c_no_ipv6_routing(sh):
    sh.config.ipv6_routing = False
    changed(sh)


async def c_ipv6_route(sh, text, hop):
    try:
        n = ipaddress.IPv6Network(text)
        h = ipaddress.IPv6Address(hop)
    except ValueError:
        sh.out("% ipv6 route takes X:X::X/LEN and a next hop, X:X::X.")
        return
    if (n, h) not in sh.config.routes6:
        if len(sh.config.routes6) >= ROUTES_MAX:
            sh.out("% There are too many routes.")
            return
        sh.config.routes6.append((n, h))
        changed(sh)


async def c_no_ipv6_route(sh, text, hop):
    try:
        e = (ipaddress.IPv6Network(text), ipaddress.IPv6Address(hop))
    except ValueError:
        e = None
    if e not in sh.config.routes6:
        sh.out("%No matching route to delete")
        return
    sh.config.routes6.remove(e)
    changed(sh)


async def c_show_nat(sh):
    d = sh.device
    rows = d.translations() if d is not None else []
    sh.out("Pro Inside global         Inside local          Outside local         Outside global")
    for r in rows:
        sh.out("%-3s %-21s %-21s %-21s %s" % r)


async def c_show_nat_stats(sh):
    cfg, d = sh.config, sh.device
    st = d.nat_stats() if d is not None else {}
    sh.out("Total active translations: %d (%d static, %d dynamic; %d extended)" % (
        st.get("active", 0) + len(cfg.statics), len(cfg.statics), st.get("active", 0), st.get("active", 0)))
    sh.out("Outside interfaces:")
    sh.out("  %s" % ", ".join(i.name for i in cfg.interfaces.values() if i.nat == "outside"))
    sh.out("Inside interfaces:")
    sh.out("  %s" % ", ".join(i.name for i in cfg.interfaces.values() if i.nat == "inside"))
    sh.out("Hits: %d  Misses: %d" % (st.get("hits", 0), st.get("misses", 0)))
    sh.out("Expired translations: %d" % st.get("expired", 0))
    if cfg.overload:
        sh.out("Dynamic mappings:")
        sh.out("-- Inside Source")
        sh.out("[Id: 1] access-list %d interface %s refcount %d" % (cfg.overload + (st.get("active", 0),)))


async def c_clear_nat(sh):
    if sh.device is not None:
        sh.device.clear_translations()


async def c_show_nat64(sh):
    d = sh.device
    if d is None or sh.config.nat64 is None:
        sh.out("NAT64 isn't on (nat64 prefix stateful).")
        return
    rows = d.nat64_rows()
    if not rows:
        sh.out("No translations.")
        return
    sh.out("%-40s %-15s %-15s %s" % ("Remote IPv6", "Seen as", "Host", "Idle"))
    for r in rows:
        sh.out("%-40s %-15s %-15s %s" % r)


async def c_show_nat64_stats(sh):
    d = sh.device
    sh.out("NAT64 prefix: %s" % (sh.config.nat64 or "none"))
    if d is None:
        return
    st = d.nat64_stats()
    sh.out("  Translated: %d packets to IPv4 hosts, %d from them" % (st["in"], st["out"]))
    sh.out("  Refused: %d (to no host this router reaches)" % st["refused"])
    sh.out("  Dropped: %d malformed, untranslatable or mail" % st["dropped"])
    sh.out("  Unmapped: %d to no IPv6 host that's been seen" % st["unmapped"])
    sh.out("  Too big for IPv6: %d" % st["too_big"])


async def c_show_arp(sh):
    d = sh.device
    sh.out("Protocol  Address          Age (min)  Hardware Addr   Type   Interface")
    for ip, age, mac, name in d.arp_rows() if d is not None else []:
        sh.out("Internet  %-16s %9s  %-15s ARPA   %s" % (ip, age, dotted_mac(mac), name))


# ---- the Catalyst's


async def c_default_gateway(sh, ip):
    sh.config.gateway = ip
    changed(sh)


async def c_no_default_gateway(sh, *args):
    sh.config.gateway = None
    changed(sh)


async def c_show_macs(sh):
    d = sh.device
    sh.out("          Mac Address Table")
    sh.out("-------------------------------------------")
    sh.out()
    sh.out("Vlan    Mac Address       Type        Ports")
    sh.out("----    -----------       --------    -----")
    rows = d.mac_rows() if d is not None else []
    for vlan, mac, port in rows:
        sh.out("%4d    %-17s %-11s %s" % (vlan, dotted_mac(mac), "DYNAMIC", short_name(port)))
    sh.out("Total Mac Addresses for this criterion: %d" % len(rows))


def port_vlan(sh, i) -> str:
    """What `show interfaces status` says a port's VLAN is."""
    d = sh.device
    if d is not None and d.trunking(i.name):
        return "trunk"
    return str(i.access_vlan)


async def c_show_status(sh):
    d = sh.device
    sh.out("Port      Name               Status       Vlan       Duplex  Speed Type")
    for i in sh.config.interfaces.values():
        if i.kind != "ethernet":
            continue
        neg = d.negotiated(i.name) if d is not None else None
        trunk = d is not None and d.trunking(i.name)
        if i.shutdown:
            st = "disabled"
        elif not trunk and not sh.config.has_vlan(i.access_vlan):
            st = "inactive"
        else:
            st = "connected" if neg else "notconnect"
        dup = ("a-" + neg[1] if i.duplex == "auto" else neg[1]) if neg else i.duplex
        spd = ("a-%d" % neg[0] if i.speed == "auto" else str(neg[0])) if neg else str(i.speed)
        sh.out("%-9s %-18s %-12s %-10s %-7s %-5s 10/100BaseTX" % (short_name(i.name), i.description[:18], st, port_vlan(sh, i), dup, spd))


async def c_show_vlan(sh, brief=False):
    cfg, d = sh.config, sh.device
    sh.out("VLAN Name                             Status    Ports")
    sh.out("---- -------------------------------- --------- -------------------------------")
    for v, name in cfg.vlan_names().items():
        ports = [
            short_name(i.name) for i in cfg.interfaces.values()
            if i.kind == "ethernet" and i.access_vlan == v and not (d is not None and d.trunking(i.name))
        ]
        status = "act/unsup" if v in (1002, 1003, 1004, 1005) else "active"
        rows = [", ".join(ports[k : k + 4]) for k in range(0, len(ports), 4)] or [""]
        sh.out(("%-4d %-32s %-9s %s" % (v, name, status, rows[0])).rstrip())
        for r in rows[1:]:
            sh.out("%48s%s" % ("", r))
    if brief:
        return
    sh.out()
    sh.out("VLAN Type  SAID       MTU   Parent RingNo BridgeNo Stp  BrdgMode Trans1 Trans2")
    sh.out("---- ----- ---------- ----- ------ ------ -------- ---- -------- ------ ------")
    kinds = {1002: "fddi", 1003: "tr", 1004: "fdnet", 1005: "trnet"}
    for v in cfg.vlan_names():
        stp = {1004: "ieee", 1005: "ibm"}.get(v, "-")
        sh.out("%-4d %-5s %-10d %-5d %-6s %-6s %-8s %-4s %-8s %-6d %-6d" % (v, kinds.get(v, "enet"), 100000 + v, 1500, "-", "-", "-", stp, "-", 0, 0))


async def c_show_trunk(sh):
    cfg, d = sh.config, sh.device
    trunks = [i for i in cfg.interfaces.values() if i.kind == "ethernet" and d is not None and d.trunking(i.name)]
    if not trunks:
        return
    mode = {"trunk": "on", "dynamic desirable": "desirable", "dynamic auto": "auto"}
    sh.out()
    sh.out("Port      Mode         Encapsulation  Status        Native vlan")
    for i in trunks:
        sh.out("%-9s %-12s %-14s %-13s %d" % (short_name(i.name), mode.get(i.mode, i.mode), "802.1q", "trunking", i.native_vlan))
    sh.out()
    sh.out("Port      Vlans allowed on trunk")
    for i in trunks:
        sh.out("%-9s %s" % (short_name(i.name), vlan_ranges(range(1, 4095) if i.allowed is None else i.allowed) or "none"))
    sh.out()
    sh.out("Port      Vlans allowed and active in management domain")
    for i in trunks:
        sh.out("%-9s %s" % (short_name(i.name), vlan_ranges(d.trunk_vlans(i.name)) or "none"))
    sh.out()
    sh.out("Port      Vlans in spanning tree forwarding state and not pruned")
    for i in trunks:
        sh.out("%-9s %s" % (short_name(i.name), vlan_ranges(v for v in d.trunk_vlans(i.name) if d.forwards(i.name, v)) or "none"))


def bridge_id(prio_mac) -> tuple:
    return prio_mac[0], dotted_mac(prio_mac[1])


async def c_show_spanning_tree(sh, vlan=None):
    d = sh.device
    if d is None or not d.up:
        return
    trees = d.spanning_tree()
    shown = False
    for v, t in sorted(trees.items()):
        if vlan is not None and v != vlan:
            continue
        shown = True
        sh.out()
        sh.out("VLAN%04d" % v)
        sh.out("  Spanning tree enabled protocol ieee")
        rp, ra = bridge_id(t["root"])
        sh.out("  Root ID    Priority    %d" % rp)
        sh.out("             Address     %s" % ra)
        if t["root"] == t["bridge"]:
            sh.out("             This bridge is the root")
        else:
            sh.out("             Cost        %d" % t["cost"])
            sh.out("             Port        %d (%s)" % (t["root_port_id"], t["root_port"]))
        sh.out("             Hello Time   2 sec  Max Age 20 sec  Forward Delay 15 sec")
        sh.out()
        bp, ba = bridge_id(t["bridge"])
        sh.out("  Bridge ID  Priority    %d  (priority %d sys-id-ext %d)" % (bp, bp - v, v))
        sh.out("             Address     %s" % ba)
        sh.out("             Hello Time   2 sec  Max Age 20 sec  Forward Delay 15 sec")
        sh.out("             Aging Time 300")
        sh.out()
        sh.out("Interface        Role Sts Cost      Prio.Nbr Type")
        sh.out("---------------- ---- --- --------- -------- --------------------------------")
        for port, role, cost, pid in t["ports"]:
            sts = "BLK" if role == "Altn" else "FWD"
            sh.out("%-16s %-4s %-3s %-9d 128.%-4d P2p" % (short_name(port), role, sts, cost, pid))
    if vlan is not None and not shown:
        sh.out("Spanning tree instance(s) for vlan %d does not exist." % vlan)


# ---- inf-eth0's


async def c_telco_route6(sh, text):
    try:
        net = ipaddress.IPv6Network(text)
    except ValueError:
        sh.out("%% %s isn't an IPv6 prefix (with its host bits 0)." % text)
        return
    if net.prefixlen not in (64, 96) or not net.is_global or net.subnet_of(ipaddress.IPv6Network("64:ff9b::/96")):
        sh.out("% It's a /96 of this server's, global (not the well-known 64:ff9b::/96), or the /64 of callers' own addresses.")
        return
    if net.prefixlen == 96:
        sh.config.prefix6 = net
    else:
        sh.config.callers6 = net
    changed(sh)


async def c_no_telco_route6(sh, text):
    try:
        net = ipaddress.IPv6Network(text.split()[0])
    except (ValueError, IndexError):
        net = None
    if net is None or net not in (sh.config.prefix6, sh.config.callers6):
        sh.out("%No matching route to delete")
        return
    if net == sh.config.prefix6:
        sh.config.prefix6 = None
    else:
        sh.config.callers6 = None
    changed(sh)


async def c_show_rack(sh):
    d = sh.device
    if d is None:
        sh.out("% There's no rack here.")
        return
    for line in d.rack_text().splitlines():
        sh.out(line)


# ---- line con 0


async def c_line_con(sh):
    sh.mode = "config-con"


async def c_con_timeout(sh, m, s=0):
    sh.config.con_timeout = min(m * 60 + s, 35791 * 60)
    sh.configured()


async def c_no_con_timeout(sh):
    sh.config.con_timeout = 600
    sh.configured()


async def c_con_login(sh, how):
    sh.config.con_login = how
    if how == "line" and not sh.config.con_password and not isinstance(sh, Replay):
        sh.out("Login disabled on line 0, until 'password' is set")
    sh.configured()


async def c_con_password(sh, rest):
    h = await hashed(sh, rest)
    if h is None:
        return
    sh.config.con_password = h
    sh.configured()


async def c_no_con_password(sh):
    sh.config.con_password = None
    sh.configured()


async def c_con_speed(sh, n):
    if n not in lines.SPEEDS:
        sh.out("%% Speeds are %s." % ", ".join(map(str, lines.SPEEDS)))
        return
    sh.config.con_speed = n
    sh.configured()


async def c_clear_con(sh):
    line = getattr(sh.device, "con_line", None)
    if line is None or line.session is None:
        sh.out("% The console isn't in use.")
        return
    if line.session is sh:
        sh.close()
        return
    sh.console.log("%%LINE-5-CLEARED: con 0 (%s) cleared by %s%s", line.session.user, sh.user, sh.where())
    line.clear()


# ---- a terminal server's lines and hosts


def tty_range(sh):
    return [sh.config.ttys[n] for n in sh.ttys]


async def c_ts_line(sh, a, b=None):
    b = a if b is None else b
    n = len(sh.config.ttys)
    if not 1 <= a <= b <= n:
        sh.out("%% Lines are 1 to %d." % n)
        return
    sh.ttys = range(a, b + 1)
    sh.mode = "config-async"


async def c_tty_set(sh, **kw):
    for t in tty_range(sh):
        for k, v in kw.items():
            setattr(t, k, v)
    sh.configured()


async def c_tty_login(sh, how):
    await c_tty_set(sh, login=how)
    if how == "line" and not isinstance(sh, Replay):
        for n, t in zip(sh.ttys, tty_range(sh)):
            if not t.password:
                sh.out("Login disabled on line %d, until 'password' is set" % n)


async def c_tty_password(sh, rest):
    h = await hashed(sh, rest)
    if h is not None:
        await c_tty_set(sh, password=h)


async def c_tty_speed(sh, n):
    if n not in lines.SPEEDS:
        sh.out("%% Speeds are %s." % ", ".join(map(str, lines.SPEEDS)))
        return
    await c_tty_set(sh, speed=n)


async def c_ip_host(sh, name, a, b=None):
    port, ip = (23, a) if b is None else (a, b)
    hosts = sh.config.hosts
    if not re.match(r"[A-Za-z][A-Za-z0-9_.-]{0,62}$", name):
        sh.out("% A host's name starts with a letter.")
        return
    if name not in hosts and len(hosts) >= HOSTS_MAX:
        sh.out("%% There are %d hosts already." % HOSTS_MAX)
        return
    hosts[name] = (port, ip)
    changed(sh)


async def c_no_ip_host(sh, name, *rest):
    if sh.config.hosts.pop(name, None) is None:
        sh.out("%% There's no host %s." % name)
        return
    changed(sh)


async def c_show_hosts(sh):
    sh.out("Default domain is not set")
    sh.out("Name/address lookup uses static mappings")
    sh.out()
    sh.out("Host                      Port  Flags      Age Type   Address(es)")
    for name, (port, ip) in sh.config.hosts.items():
        sh.out("%-25s %-5d (perm, OK)  0   IP    %s" % (name, port, ip))


async def c_show_line(sh):
    d = sh.device
    sh.out("   Tty Typ     Tx/Rx    A Modem  Roty AccO AccI   Uses   Noise  Overruns   Int")
    con = d.con_line.session if d is not None and d.con_line is not None else None
    sh.out("%s    0 CTY              -    -      -    -    -  %5d       0     0/0       -" % ("*" if con else " ", 0))
    for n, t in sh.config.ttys.items():
        st = d.ttys[n] if d is not None else None
        busy = st is not None and (st.holder is not None or st.exec)
        sh.out("%s%5d TTY %6d/%-6d -    -      -    -    -  %5d       0     0/0       -" % (
            "*" if busy else " ", n, t.speed, t.speed, st.uses if st else 0))
    base = len(sh.config.ttys) + 1
    sh.out("  %4d AUX   9600/9600  -    -      -    -    -      0       0     0/0       -" % base)
    for i, s in enumerate(sh.console.sessions):
        sh.out("%s%5d VTY              -    -      -    -    -  %5d       0     0/0       -" % ("*" if s else " ", base + 1 + i, 0))
    sh.out()


async def c_clear_tty(sh, n):
    d = sh.device
    if d is None or n not in d.ttys:
        sh.out("%% There's no line %d." % n)
        return
    a = await sh.ask("[confirm]")
    if a is None or a.strip().lower() not in ("", "y", "yes"):
        return
    if not d.clear_tty(n):
        sh.out("%% Line %d isn't in use." % n)
        return
    sh.console.log("%%LINE-5-CLEARED: tty%d cleared by %s%s", n, sh.user, sh.where())
    sh.out(" [OK]")


async def c_telnet(sh, host, port=None):
    if sh.device is not None:
        await sh.device.open_connection(sh, host, port)


async def c_resume(sh, n=None):
    if sh.device is not None:
        await sh.device.resume(sh, n)


async def c_disconnect(sh, n=None):
    if sh.device is not None:
        sh.device.disconnect(sh, n)


async def c_show_sessions(sh):
    conns = [c for c in getattr(sh, "conns", []) if not c.closed]
    if not conns:
        sh.out("% No connections open")
        return
    sh.out("Conn Host                Address             Byte  Idle Conn Name")
    for i, c in enumerate(conns, 1):
        sh.out("%s%4d %-19s %-19s %4d %5d %s" % ("*" if c is conns[-1] else " ", i, c.name, c.address, len(c.buf), 0, c.name))


async def c_connect(sh, name):
    d = sh.device
    if d is None:
        sh.out("% There's no rack here.")
        return
    await d.connect_console(sh, name)


# ------------------------------------------------------------ the tables

HELP = dict(ios.HELP)
HELP.update({
    "access-list": "Add an access list entry",
    "arp": "ARP table",
    "connect": "Open a terminal connection to a device's console port",
    "controller": "Configure a specific controller",
    "controllers": "Interface controller status",
    "default-gateway": "Specify default gateway (if not routing IP)",
    "duplex": "Configure duplex operation",
    "framing": "Specify the type of Framing on a T1 or E1",
    "isdn": "ISDN Interface configuration commands",
    "incoming-voice": "Specify options for incoming calls",
    "linecode": "Specify the line encoding method for a T1 or E1",
    "modem": "Modem information and configuration",
    "vlan": "VLAN commands",
    "vtp": "Configure global VTP state",
    "name": "Ascii name of the VLAN",
    "switchport": "Set switching mode characteristics",
    "switchport trunk": "Set trunking characteristics of the interface",
    "switchport mode trunk": "Set trunking mode to TRUNK unconditionally",
    "switchport trunk native": "Set trunking native characteristics",
    "encapsulation dot1q native": "Make this as native vlan",
    "allowed": "Set allowed VLAN characteristics when interface is in trunking mode",
    "switchport access": "Set access mode characteristics of the interface",
    "switchport mode access": "Set trunking mode to ACCESS unconditionally",
    "switchport mode dynamic": "Set trunking mode to dynamically negotiate access or trunk mode",
    "switchport mode dynamic desirable": "Set trunking mode dynamic negotiation parameter to desirable",
    "switchport mode dynamic auto": "Set trunking mode dynamic negotiation parameter to auto",
    "nonegotiate": "Device will not engage in negotiation protocol on this interface",
    "spanning-tree": "Spanning Tree Subsystem",
    "priority": "Set the bridge priority for the spanning tree",
    "encapsulation": "Set encapsulation type for an interface",
    "dot1q": "IEEE 802.1Q Virtual LAN",
    "inout": "Allow incoming and outgoing calls",
    "dialin": "Allow incoming calls only",
    "summary": "Totals for all of them",
    "autoselect": "Set line to autoselect",
    "flowcontrol": "Set the flow control",
    "transport": "Define transport protocols for line",
    "mac": "MAC configuration",
    "neighbors": "Show IPv6 neighbor cache entries",
    "mac address-table": "MAC forwarding table",
    "outside": "Outside interface for address translation",
    "overload": "Overload an address translation",
    "peer": "Peer parameters for point to point interfaces",
    "pri-group": "Configure the specified timeslots for PRI",
    "rack": "What's in the rack, and its links",
    "route": "Static routes",
    "speed": "Configure speed operation",
    "status": "Show interface line status",
    "switch-type": "Select the Interface ISDN switch type",
    "unicast-routing": "Enable unicast routing",
    "ipv6": "IPv6 configuration subcommands",
})

MODES = dict(ios.MODES)
MODES.update({"config-controller": "(config-controller)", "config-tty": "(config-line)", "config-vlan": "(config-vlan)", "config-subif": "(config-subif)", "config-con": "(config-line)", "config-async": "(config-line)"})


def common_tables():
    exec_ = [
        Cmd("enable", c_enable, 1),
        Cmd("disable", c_disable, 1),
        Cmd("exit", c_exit, 1),
        Cmd("logout", c_exit, 1),
        Cmd("quit", c_exit, 1),
        Cmd("show version", c_show_version, 1),
        Cmd("show clock", c_show_clock, 1),
        Cmd("show users", c_show_users),
        Cmd("show logging", c_show_logging),
        Cmd("show running-config", c_show_running),
        Cmd("show startup-config", c_show_startup),
        Cmd("write", c_write_memory),
        Cmd("write memory", c_write_memory),
        Cmd("write terminal", c_show_running),
        Cmd("copy running-config startup-config", c_copy_run_start),
        Cmd("clear line vty <0-%d>" % (ios.VTYS - 1), c_clear_vty),
        Cmd("clear line console 0", c_clear_con),
        Cmd("configure terminal", c_configure),
    ]
    config = SUBMODE + [
        Cmd("version LINE", c_ignore, hidden=True),
        Cmd("service LINE", c_ignore, hidden=True),
        Cmd("no service LINE", c_ignore, hidden=True),
        Cmd("hostname WORD", c_hostname),
        Cmd("enable secret LINE", c_enable_secret),
        Cmd("no enable secret", c_no_enable_secret),
        Cmd("username WORD LINE", c_username, arg=USERNAME_HELP),
        Cmd("no username WORD", c_no_username),
        Cmd("banner motd LINE", c_banner),
        Cmd("no banner motd", c_no_banner),
        Cmd("line vty <0-%d> <0-%d>" % (ios.VTYS - 1, ios.VTYS - 1), c_line_vty),
        Cmd("line con 0", c_line_con),
    ]
    con = SUBMODE + [
        Cmd("exec-timeout <0-35791>", c_con_timeout),
        Cmd("exec-timeout <0-35791> <0-59>", c_con_timeout),
        Cmd("no exec-timeout", c_no_con_timeout),
        Cmd("login local", lambda sh: c_con_login(sh, "local")),
        Cmd("login", lambda sh: c_con_login(sh, "line")),
        Cmd("no login", lambda sh: c_con_login(sh, None)),
        Cmd("password LINE", c_con_password, arg="[0|8] PASSWORD"),
        Cmd("no password", c_no_con_password),
        Cmd("speed <300-115200>", c_con_speed),
        Cmd("no speed", lambda sh: c_con_speed(sh, lines.DEFAULT_SPEED)),
        Cmd("logging synchronous", c_ignore, hidden=True),
        Cmd("transport input LINE", c_ignore, hidden=True),
    ]
    line = SUBMODE + [
        Cmd("exec-timeout <0-35791>", c_exec_timeout),
        Cmd("exec-timeout <0-35791> <0-59>", c_exec_timeout),
        Cmd("no exec-timeout", c_no_exec_timeout),
        Cmd("login local", c_ignore),
        Cmd("login", c_ignore),
        Cmd("transport input telnet", c_ignore),
    ]
    return {"exec": exec_, "config": config, "config-line": line, "config-con": con}


def routing_tables(t):
    t["exec"] += [
        Cmd("show interfaces", c_show_interfaces),
        Cmd("show interfaces LINE", c_show_interfaces),
        Cmd("show ip interface brief", c_show_ip_brief),
        Cmd("show ip route", c_show_ip_route),
        Cmd("show ip arp", c_show_arp),
    ]
    t["config"] += [
        Cmd("interface LINE", c_interface, arg="Fa0/0, Dialer0, Serial0:23, ..."),
        Cmd("no interface LINE", c_no_interface),
        Cmd("ip route A.B.C.D A.B.C.D A.B.C.D", c_ip_route),
        Cmd("no ip route A.B.C.D A.B.C.D A.B.C.D", c_no_ip_route),
    ]
    t["config-if"] = SUBMODE + [
        Cmd("description LINE", c_description),
        Cmd("no description", c_no_description),
        Cmd("ip address A.B.C.D A.B.C.D", c_ip_address),
        Cmd("no ip address", c_no_ip_address),
        Cmd("no ip address [LINE]", c_no_ip_address, hidden=True),
        Cmd("shutdown", c_shutdown),
        Cmd("no shutdown", c_no_shutdown),
        Cmd("speed auto", lambda sh: c_speed(sh, "auto")),
        Cmd("speed 10", lambda sh: c_speed(sh, "10")),
        Cmd("speed 100", lambda sh: c_speed(sh, "100")),
        Cmd("duplex auto", lambda sh: c_duplex(sh, "auto")),
        Cmd("duplex half", lambda sh: c_duplex(sh, "half")),
        Cmd("duplex full", lambda sh: c_duplex(sh, "full")),
    ]
    return t


def ipv6_tables(t):
    t["config"] += [
        Cmd("ipv6 unicast-routing", c_ipv6_routing),
        Cmd("no ipv6 unicast-routing", c_no_ipv6_routing),
        Cmd("ipv6 route WORD WORD", c_ipv6_route, arg="X:X::X/LEN, then X:X::X"),
        Cmd("no ipv6 route WORD WORD", c_no_ipv6_route),
    ]
    t["config-if"] += [
        Cmd("ipv6 address WORD", c_ipv6_address, arg="X:X::X/LEN"),
        Cmd("no ipv6 address", c_no_ipv6_address),
        Cmd("no ipv6 address [LINE]", c_no_ipv6_address, hidden=True),
    ]
    t["exec"] += [
        Cmd("show ipv6 interface brief", c_show_ipv6_brief),
        Cmd("show ipv6 route", c_show_ipv6_route),
        Cmd("show ipv6 neighbors", c_show_ipv6_neighbors),
    ]
    return t


def subinterface_tables(t):
    t["config-if"] += [
        Cmd("encapsulation dot1Q <1-4094>", c_encapsulation),
        Cmd("encapsulation dot1Q <1-4094> native", lambda sh, v: c_encapsulation(sh, v, True)),
        Cmd("no encapsulation dot1Q", c_no_encapsulation),
        Cmd("no encapsulation dot1Q [LINE]", c_no_encapsulation, hidden=True),
    ]
    return t


def access_server_tables():
    t = ipv6_tables(subinterface_tables(routing_tables(common_tables())))
    t["config"] = [c for c in t["config"] if c.fn is not c_username] + [
        Cmd("username WORD LINE", c_username, arg=DIALIN_HELP),
        Cmd("no username WORD LINE", c_no_username_limit, arg=LIMITS),
        Cmd("isdn switch-type WORD", c_switch_type, arg="primary-5ess, primary-ni, ..."),
        Cmd("no isdn switch-type", c_no_switch_type),
        Cmd("controller T1 <0-3>", c_controller),
        Cmd("ip dhcp pool WORD", c_dhcp_pool),
        Cmd("no ip dhcp pool WORD", c_no_dhcp_pool),
        Cmd("line <1-96>", c_line_tty),
        Cmd("line <1-96> <1-96>", c_line_tty),
    ]
    t["config-tty"] = SUBMODE + [
        Cmd("modem InOut", lambda sh: c_line_modem(sh, "InOut")),
        Cmd("modem Dialin", lambda sh: c_line_modem(sh, "Dialin")),
        Cmd("no modem InOut", lambda sh: c_line_modem(sh, None)),
        Cmd("no modem Dialin", lambda sh: c_line_modem(sh, None)),
        Cmd("transport input all", c_ignore),
        Cmd("transport input telnet", c_ignore),
        Cmd("autoselect ppp", c_ignore),
        Cmd("autoselect during-login", c_ignore),
        Cmd("speed <300-115200>", c_ignore, hidden=True),
        Cmd("flowcontrol hardware", c_ignore, hidden=True),
    ]
    t["exec"] += [
        Cmd("show caller", c_show_caller, 1),
        Cmd("show caller user WORD", c_show_caller),
        Cmd("show ip dhcp binding", c_show_dhcp_binding),
        Cmd("show quota", c_show_quota),
        Cmd("show controllers t1", c_show_controllers),
        Cmd("show isdn status", c_show_isdn_status),
        Cmd("show modem", c_show_modem),
        Cmd("show modem summary", c_show_modem_summary),
        Cmd("clear line <1-254>", c_clear_line),
        Cmd("clear caller user WORD", c_clear_caller),
        Cmd("clear quota user WORD", c_clear_quota),
    ]
    t["config-if"] += [
        Cmd("isdn incoming-voice modem", c_incoming_modem),
        Cmd("no isdn incoming-voice modem", c_no_incoming_modem),
        Cmd("isdn switch-type WORD", c_switch_type, hidden=True),
        Cmd("bandwidth <8-1000000>", c_bandwidth),
        Cmd("no bandwidth", c_no_bandwidth),
        Cmd("max-calls <1-253>", c_max_calls),
        Cmd("max-calls per-user <1-16>", c_per_user),
        Cmd("no max-calls", c_no_max_calls),
        Cmd("no max-calls per-user", c_no_per_user),
        Cmd("peer default ip address pool WORD", c_peer_pool),
        Cmd("encapsulation ppp", c_ignore, hidden=True),
    ]
    t["config-controller"] = SUBMODE + [
        Cmd("framing esf", lambda sh: c_framing(sh, "esf")),
        Cmd("framing sf", lambda sh: c_framing(sh, "sf")),
        Cmd("linecode b8zs", lambda sh: c_linecode(sh, "b8zs")),
        Cmd("linecode ami", lambda sh: c_linecode(sh, "ami")),
        Cmd("pri-group timeslots 1-24", c_pri_group),
        Cmd("pri-group timeslots 1-24 [LINE]", c_pri_group, hidden=True),
        Cmd("no pri-group", c_no_pri_group),
        Cmd("description LINE", c_controller_description),
    ]
    t["config-dhcp"] = SUBMODE + [
        Cmd("network A.B.C.D A.B.C.D", c_network),
        Cmd("default-router A.B.C.D", c_default_router),
        Cmd("dns-server LINE", c_dns),
        Cmd("no dns-server", c_no_dns),
        Cmd("lease <0-365>", c_lease),
        Cmd("lease <0-365> <0-23>", c_lease),
        Cmd("lease <0-365> <0-23> <0-59>", c_lease),
    ]
    return t


def router_tables():
    t = ipv6_tables(subinterface_tables(routing_tables(common_tables())))
    t["config"] += [
        Cmd("access-list <1-99> permit LINE", lambda sh, n, x: c_access_list(sh, n, "permit", x)),
        Cmd("access-list <1-99> deny LINE", lambda sh, n, x: c_access_list(sh, n, "deny", x)),
        Cmd("no access-list <1-99>", c_no_access_list),
        Cmd("ip nat inside source list <1-99> interface WORD overload", c_nat_overload),
        Cmd("no ip nat inside source list <1-99> interface WORD overload", c_no_nat_overload),
        Cmd("ip nat inside source static tcp A.B.C.D <1-65535> interface WORD <1-65535>", lambda sh, *a: c_nat_static(sh, "tcp", *a)),
        Cmd("ip nat inside source static udp A.B.C.D <1-65535> interface WORD <1-65535>", lambda sh, *a: c_nat_static(sh, "udp", *a)),
        Cmd("no ip nat inside source static tcp A.B.C.D <1-65535> interface WORD <1-65535>", lambda sh, *a: c_no_nat_static(sh, "tcp", *a)),
        Cmd("no ip nat inside source static udp A.B.C.D <1-65535> interface WORD <1-65535>", lambda sh, *a: c_no_nat_static(sh, "udp", *a)),
        Cmd("nat64 prefix stateful WORD", c_nat64_prefix, arg="X:X:X:X::/96"),
        Cmd("no nat64 prefix stateful", c_no_nat64_prefix),
    ]
    t["config-if"] += [
        Cmd("ip nat inside", lambda sh: c_ip_nat_side(sh, "inside")),
        Cmd("ip nat outside", lambda sh: c_ip_nat_side(sh, "outside")),
        Cmd("no ip nat inside", lambda sh: c_no_ip_nat_side(sh, "inside")),
        Cmd("no ip nat outside", lambda sh: c_no_ip_nat_side(sh, "outside")),
    ]
    t["exec"] += [
        Cmd("show ip nat translations", c_show_nat),
        Cmd("show ip nat statistics", c_show_nat_stats),
        Cmd("clear ip nat translation *", c_clear_nat),
        Cmd("show nat64 translations", c_show_nat64),
        Cmd("show nat64 statistics", c_show_nat64_stats),
    ]
    return t


def switch_tables():
    t = routing_tables(common_tables())
    t["config"] = [c for c in t["config"] if c.fn not in (c_ip_route, c_no_ip_route)] + [
        Cmd("ip default-gateway A.B.C.D", c_default_gateway),
        Cmd("no ip default-gateway", c_no_default_gateway),
        Cmd("no ip default-gateway [LINE]", c_no_default_gateway, hidden=True),
    ]
    t["config"] += [
        Cmd("vlan <1-4094>", c_vlan),
        Cmd("no vlan <1-4094>", c_no_vlan),
        Cmd("vtp mode transparent", c_ignore),
        Cmd("spanning-tree vlan <1-4094> priority <0-61440>", c_stp_priority),
        Cmd("no spanning-tree vlan <1-4094> priority", c_no_stp_priority),
        Cmd("no spanning-tree vlan <1-4094> priority [LINE]", c_no_stp_priority, hidden=True),
    ]
    t["config-vlan"] = SUBMODE + [
        Cmd("name WORD", c_vlan_name),
        Cmd("no name", c_no_vlan_name),
        Cmd("no name [LINE]", c_no_vlan_name, hidden=True),
    ]
    t["config-if"] += [
        Cmd("switchport mode access", lambda sh: c_switchport_mode(sh, "access")),
        Cmd("switchport mode trunk", lambda sh: c_switchport_mode(sh, "trunk")),
        Cmd("switchport mode dynamic auto", lambda sh: c_switchport_mode(sh, "dynamic auto")),
        Cmd("switchport mode dynamic desirable", lambda sh: c_switchport_mode(sh, "dynamic desirable")),
        Cmd("no switchport mode", lambda sh: c_switchport_mode(sh, "dynamic auto")),
        Cmd("no switchport mode [LINE]", lambda sh, *a: c_switchport_mode(sh, "dynamic auto"), hidden=True),
        Cmd("switchport access vlan <1-4094>", c_access_vlan),
        Cmd("no switchport access vlan", c_no_access_vlan),
        Cmd("no switchport access vlan [LINE]", c_no_access_vlan, hidden=True),
        Cmd("switchport trunk native vlan <1-4094>", c_native_vlan),
        Cmd("no switchport trunk native vlan", c_no_native_vlan),
        Cmd("no switchport trunk native vlan [LINE]", c_no_native_vlan, hidden=True),
        Cmd("switchport trunk allowed vlan LINE", c_allowed_vlan, arg="1,10,20-30, all, none, add/remove/except LIST"),
        Cmd("no switchport trunk allowed vlan", c_no_allowed_vlan),
        Cmd("no switchport trunk allowed vlan [LINE]", c_no_allowed_vlan, hidden=True),
        Cmd("switchport nonegotiate", lambda sh: c_nonegotiate(sh, True)),
        Cmd("no switchport nonegotiate", lambda sh: c_nonegotiate(sh, False)),
    ]
    t["exec"] = [c for c in t["exec"] if c.fn not in (c_show_ip_route,)] + [
        Cmd("show mac address-table", c_show_macs),
        Cmd("show interfaces status", c_show_status),
        Cmd("show interfaces trunk", c_show_trunk),
        Cmd("show vlan", c_show_vlan),
        Cmd("show vlan brief", lambda sh: c_show_vlan(sh, True)),
        Cmd("show spanning-tree", c_show_spanning_tree),
        Cmd("show spanning-tree vlan <1-4094>", c_show_spanning_tree),
    ]
    return t


def telco_tables():
    t = common_tables()
    t["config"] += [
        Cmd("ipv6 route WORD Uplink", c_telco_route6, arg="X:X::/96, NAT64's prefix, or X:X::/64, callers' own"),
        Cmd("no ipv6 route WORD Uplink", c_no_telco_route6),
        Cmd("no ipv6 route [LINE]", c_no_telco_route6, hidden=True),
    ]
    t["exec"] += [
        Cmd("show rack", c_show_rack),
        Cmd("connect WORD", c_connect, arg="a device of the rack's (as1, r1, ...)"),
    ]
    return t


def terminal_server_tables():
    t = routing_tables(common_tables())
    t["config"] += [
        Cmd("line <1-16>", c_ts_line),
        Cmd("line <1-16> <1-16>", c_ts_line),
        Cmd("ip host WORD <1-65535> A.B.C.D", c_ip_host, arg="NAME, then a port, then an address"),
        Cmd("ip host WORD A.B.C.D", c_ip_host),
        Cmd("no ip host WORD", c_no_ip_host),
        Cmd("no ip host WORD LINE", c_no_ip_host, hidden=True),
    ]
    t["config-async"] = SUBMODE + [
        Cmd("exec", lambda sh: c_tty_set(sh, exec=True)),
        Cmd("no exec", lambda sh: c_tty_set(sh, exec=False)),
        Cmd("transport input telnet", lambda sh: c_tty_set(sh, transport="telnet")),
        Cmd("transport input all", lambda sh: c_tty_set(sh, transport="all")),
        Cmd("transport input none", lambda sh: c_tty_set(sh, transport="none")),
        Cmd("login local", lambda sh: c_tty_login(sh, "local")),
        Cmd("login", lambda sh: c_tty_login(sh, "line")),
        Cmd("no login", lambda sh: c_tty_login(sh, None)),
        Cmd("password LINE", c_tty_password, arg="[0|8] PASSWORD"),
        Cmd("no password", lambda sh: c_tty_set(sh, password=None)),
        Cmd("speed <300-115200>", c_tty_speed),
        Cmd("no speed", lambda sh: c_tty_speed(sh, lines.DEFAULT_SPEED)),
        Cmd("stopbits LINE", c_ignore, hidden=True),
        Cmd("flowcontrol LINE", c_ignore, hidden=True),
        Cmd("exec-timeout LINE", c_ignore, hidden=True),
    ]
    t["exec"] += [
        Cmd("show line", c_show_line, 1),
        Cmd("show hosts", c_show_hosts, 1),
        Cmd("show sessions", c_show_sessions, 1),
        Cmd("clear line <1-16>", c_clear_tty),
        Cmd("telnet WORD", c_telnet, 1),
        Cmd("telnet WORD <1-65535>", c_telnet, 1),
        Cmd("connect WORD", c_telnet, 1),
        Cmd("connect WORD <1-65535>", c_telnet, 1),
        Cmd("resume", c_resume, 1),
        Cmd("resume <1-16>", c_resume, 1),
        Cmd("disconnect", c_disconnect, 1),
        Cmd("disconnect <1-16>", c_disconnect, 1),
    ]
    return t


TABLES = {
    "access-server": access_server_tables(),
    "router": router_tables(),
    "switch": switch_tables(),
    "terminal-server": terminal_server_tables(),
    "telco": telco_tables(),
}
for _t in TABLES.values():
    if "config-if" in _t:
        _t["config-subif"] = _t["config-if"]


class Console(ios.Console):
    """A device's console (or inf-eth0's: kind "telco")."""

    async def exec_fallback(self, sh, line: str) -> bool:
        """An exec's line that isn't a command: a host's name connects to
        it, and an empty line resumes the last connection, on a device that
        makes connections (a terminal server)."""
        d = self.device
        if not hasattr(d, "open_connection"):
            return False
        if not line:
            if any(not c.closed for c in getattr(sh, "conns", [])):
                await d.resume(sh, None)
                return True
            return False
        name = line.split()[0]
        if len(line.split()) == 1 and name in self.config.hosts:
            await d.open_connection(sh, name, None)
            return True
        return False

    modes = MODES
    help = HELP

    def __init__(self, config, device, path: str, name: str, kind: str):
        super().__init__(config, device, path, name)
        self.tables = TABLES[kind]
        self.kind = kind

    async def load(self) -> bool:
        if not os.path.exists(self.path):
            return False
        self.config.unshut()
        return await super().load()

    def log(self, fmt: str, *args) -> None:
        super().log(fmt, *args)
        line = getattr(self.device, "con_line", None)
        if line is not None and self.name and self.ring:
            line.log(self.ring[-1])

    def kick(self, user: str) -> None:
        super().kick(user)
        line = getattr(self.device, "con_line", None)
        if line is not None and line.session is not None and line.session.user == user:
            line.write("\n% Your account was removed.\n")
            line.clear()


def console_for(device_id: str, config, path: str, device=None):
    kind = "telco" if isinstance(config, TelcoConfig) else config.model.kind
    return Console(config, device, path, device_id, kind)


async def read_config(text: str, console) -> list:
    """Replays `text` onto `console`'s configuration: what it said was wrong."""
    console.config.unshut()
    r = Replay(console, console.path)
    errors = []
    for n, line in enumerate(text.splitlines(), 1):
        await r.execute(line)
        errors += ["%d: %s" % (n, e) for e in r.errors]
        r.errors = []
    console.dirty = False
    return errors
