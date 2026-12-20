"""The rack's first start (DESIGN.md, The ISP): where inf-eth0 was the
access server itself, the ISP it was is built as a rack, so that nobody's
account, address or forward breaks.

What there is then: a PDU, an AS5300 (as1) on the demarc's first T1, a
Catalyst 2950 (sw1) and a 2621 (r1) out to the uplink, cabled, powered and
up. The startup configuration's users, limits, pool and Dialer0 are as1's
(it's read as as1's own: they're said the same way); its NAT64 prefix and
forwards are r1's, which NATs the callers out of the uplink's network; and
inf-eth0's own configuration, in its place, has who has privilege 15 (who
builds the rack; they have the devices' consoles too) and the prefix,
routed into the uplink. The old one is kept beside it (.legacy).

The addresses:

  10.64.0.0/24    callers (Dialer0, as1: 10.64.0.1)
  10.64.1.0/24    the ISP's own (r1 .1, as1 .2, sw1 .3, ts1 .4)
  10.64.255.0/24  the uplink (the server .1, r1 .2), and fd64:ffff::/64
"""

import ipaddress
import os
import re
import shutil

import devices
import rack as rackmod
from devices import Account, AccessServerConfig, Acl, RouterConfig, SwitchConfig, TelcoConfig, TerminalServerConfig

UPLINK_NET = ipaddress.IPv4Network("10.64.255.0/24")
UPLINK_HOST = ipaddress.IPv4Address("10.64.255.1")
ROUTER_OUTSIDE = ipaddress.IPv4Interface("10.64.255.2/24")
UPLINK6 = ipaddress.IPv6Interface("fd64:ffff::1/64")
ROUTER_OUTSIDE6 = ipaddress.IPv6Interface("fd64:ffff::2/64")
LAN = {"r1": "10.64.1.1/24", "as1": "10.64.1.2/24", "sw1": "10.64.1.3/24", "ts1": "10.64.1.4/24"}
# The terminal server's lines, to the consoles: line, device.
CONSOLES = ((1, "as1"), (2, "sw1"), (3, "r1"))
CALLERS = ipaddress.IPv4Network("10.64.0.0/24")

NAT64_LINE = re.compile(r"\s*nat64 prefix stateful (\S+)\s*$")
STATIC_LINE = re.compile(r"\s*ip nat inside source static (tcp|udp) (\S+) (\d+) interface \S+ (\d+)\s*$")


def legacy(text: str):
    """What of the old configuration isn't an access server's: (the
    NAT64 prefix or None, forwards [(proto, inside, port, outside)], the
    rest of its lines)."""
    prefix, forwards, rest = None, [], []
    for line in text.splitlines():
        m = NAT64_LINE.match(line)
        if m:
            try:
                prefix = ipaddress.IPv6Network(m.group(1))
            except ValueError:
                pass
            continue
        m = STATIC_LINE.match(line)
        if m:
            try:
                forwards.append((m.group(1), ipaddress.IPv4Address(m.group(2)), int(m.group(3)), int(m.group(4))))
            except ValueError:
                pass
            continue
        rest.append(line)
    return prefix, forwards, rest


def admins(users: dict) -> dict:
    """Who has privilege 15, as users of a device that has no dial-in limits."""
    return {name: Account(15, a.secret) for name, a in users.items() if a.priv >= 15}


def build_rack(now: float) -> rackmod.Rack:
    r = rackmod.Rack()
    r.add("pdu-8", "A", 1, now, "pdu1")
    r.add("as5300", "A", 10, now, "as1")
    r.add("c2950-24", "A", 40, now, "sw1")
    r.add("c2621", "A", 38, now, "r1")
    r.add("c2511-rj", "A", 36, now, "ts1")
    for n, d in enumerate(("as1", "sw1", "r1", "ts1"), 1):
        r.connect("power", ("pdu1", "Outlet %d" % n), (d, "Power"), now)
    r.connect("straight", ("demarc", "T1 1"), ("as1", "T1 0"), now)
    r.connect("straight", ("as1", "FastEthernet0"), ("sw1", "FastEthernet0/1"), now)
    r.connect("straight", ("r1", "FastEthernet0/0"), ("sw1", "FastEthernet0/2"), now)
    r.connect("straight", ("r1", "FastEthernet0/1"), ("uplink", "Internet"), now)
    r.connect("straight", ("ts1", "Ethernet0"), ("sw1", "FastEthernet0/3"), now)
    for n, d in CONSOLES:
        r.connect("rollover", ("ts1", "Line %d" % n), (d, "Console"), now)
    # As the devices' configurations have them.
    for end in (("as1", "FastEthernet0"), ("r1", "FastEthernet0/0"), ("r1", "FastEthernet0/1"), ("ts1", "Ethernet0")):
        r.configure(end, now, shutdown=False)
    # Up already: they've been running all along.
    for id, d in r.devices.items():
        if d["since"] is not None:
            d["since"] = now - r.model(id).boot
    return r


async def migrate(directory: str, config_path: str, now: float, log=None) -> bool:
    """Builds the rack in `directory` from the startup configuration at
    `config_path`, if there's no rack there yet and that configuration
    is there; whether it did."""
    rack_path = os.path.join(directory, "rack.json")
    if os.path.exists(rack_path) or not os.path.exists(config_path):
        return False
    with open(config_path) as f:
        text = f.read()
    prefix, forwards, rest = legacy(text)

    def path(id):
        return os.path.join(directory, "devices", id)

    # as1: everything the old configuration says of callers.
    as1 = AccessServerConfig("as5300", "as1")
    con = devices.console_for("as1", as1, path("as1"))
    errors = await devices.read_config("\n".join(rest), con)
    if log is not None:
        for e in errors:
            log("%s: %s" % (config_path, e))
    as1.hostname = "as1"
    as1.switch_type = devices.TELCO_SWITCH
    t1 = as1.controllers[0]
    t1.framing, t1.linecode, t1.pri = devices.TELCO_FRAMING, devices.TELCO_LINECODE, True
    t1.description = "PRI from the telephone company"
    as1.interfaces["Serial0:23"].modem = True
    for n in as1.lines:
        as1.lines[n] = "InOut"
    for i in ("Serial1:23", "Serial2:23", "Serial3:23", "Ethernet0"):
        as1.interfaces[i].shutdown = True
    fa = as1.interfaces["FastEthernet0"]
    fa.ip, fa.shutdown, fa.description = ipaddress.IPv4Interface(LAN["as1"]), False, "to sw1"
    as1.routes = [(ipaddress.IPv4Network("0.0.0.0/0"), ipaddress.IPv4Address(LAN["r1"].split("/")[0]))]

    staff = admins(as1.users)

    # r1: NAT out of the uplink's network, the forwards, NAT64.
    r1 = RouterConfig("c2621", "r1")
    r1.users = dict(staff)
    inside, outside = r1.interfaces["FastEthernet0/0"], r1.interfaces["FastEthernet0/1"]
    inside.ip, inside.nat, inside.shutdown, inside.description = ipaddress.IPv4Interface(LAN["r1"]), "inside", False, "to sw1"
    outside.ip, outside.nat, outside.shutdown, outside.description = ROUTER_OUTSIDE, "outside", False, "uplink"
    outside.ipv6 = ROUTER_OUTSIDE6
    acl = r1.acls[1] = Acl()
    acl.entries.append((True, ipaddress.IPv4Network("10.64.0.0/16")))
    r1.overload = (1, "FastEthernet0/1")
    r1.statics = [(proto, ip, port, "FastEthernet0/1", out) for proto, ip, port, out in forwards]
    r1.routes = [
        (ipaddress.IPv4Network("0.0.0.0/0"), UPLINK_HOST),
        (CALLERS, ipaddress.IPv4Address(LAN["as1"].split("/")[0])),
    ]
    if prefix is not None and prefix.prefixlen == 96:
        r1.nat64 = prefix
        r1.ipv6_routing = True
        r1.routes6 = [(ipaddress.IPv6Network("::/0"), UPLINK6.ip)]

    # sw1: an address to be managed at.
    sw1 = SwitchConfig("c2950-24", "sw1")
    sw1.users = dict(staff)
    v = sw1.interfaces["Vlan1"]
    v.ip, v.shutdown = ipaddress.IPv4Interface(LAN["sw1"]), False
    sw1.gateway = ipaddress.IPv4Address(LAN["r1"].split("/")[0])

    # ts1: the consoles, by name (ip host), on lines that start no exec.
    ts1 = TerminalServerConfig("c2511-rj", "ts1")
    ts1.users = dict(staff)
    e = ts1.interfaces["Ethernet0"]
    e.ip, e.shutdown, e.description = ipaddress.IPv4Interface(LAN["ts1"]), False, "to sw1"
    ts1.routes = [(ipaddress.IPv4Network("0.0.0.0/0"), ipaddress.IPv4Address(LAN["r1"].split("/")[0]))]
    for n, d in CONSOLES:
        ts1.hosts[d] = (devices.REVERSE_BASE + n, e.ip.ip)
    for t in ts1.ttys.values():
        t.exec, t.transport = False, "telnet"

    # inf-eth0's own.
    telco = TelcoConfig()
    telco.users = dict(staff)
    if prefix is not None and prefix.prefixlen == 96 and prefix.is_global:
        telco.prefix6 = prefix

    for cfg in (as1, r1, sw1, ts1, telco):
        cfg.enable = as1.enable
        cfg.exec_timeout = as1.exec_timeout
    shutil.copy2(config_path, config_path + ".legacy")
    for id, cfg in (("as1", as1), ("r1", r1), ("sw1", sw1), ("ts1", ts1)):
        # Their console ports ask who it is: a factory's don't.
        cfg.con_login = "local"
        devices.console_for(id, cfg, path(id)).save()
    devices.console_for("", telco, config_path).save()
    build_rack(now).save(rack_path)
    return True
