"""The ISP's rack (DESIGN.md, The ISP): its hardware, as a model.

What's in it is devices, their ports, the cables between them and power.
Devices are look-alikes of real ones of the late nineties, from CATALOGUE:
each has its height in rack units, its ports (what they take, what their
pins carry, which side of it they're on), whether it has a power switch,
and how long it takes to boot. Two are fixed, the telephone company's
demarc and the uplink, and aren't in a rack: they're what's at either end
of the ISP.

Nothing here decides what a port should do: a link is what the hardware
makes of it. A cable maps the pins at one end to those at the other
(straight-through, crossover, rollover, a telephone cord's reversal); a
plug in a bigger jack lands on its middle pins (RJ11 in RJ45), and a
patch panel passes its front jacks through to its back. Two ports meet
where what one sends arrives where the other listens; Ethernet ports then
negotiate (802.3's auto-negotiation, or parallel detection, which falls
back to half duplex) as they're configured, and both of their devices
have to be up. A device is up once it has had power for as long as it
takes to boot: power comes from a PDU's outlet by a cord, and its switch
(where it has one) on.

The model is plain data, kept as JSON (rack.json, next to the startup
configuration). It's changed by the methods of Rack, which check what's
asked before anything changes and raise RackError, saying why, when it
can't be done; time is given to them (`now`, seconds since the epoch),
so what's computed from it is the same every time.
"""

import json
import os
import re

# ------------------------------------------------------------ hardware

# What each kind of jack takes, by the kind of plug: an RJ11 plug fits an
# RJ45 jack too, on its middle six pins.
FITS = {
    "rj45": {"rj45"},
    "rj11": {"rj11", "rj45"},
    "c13": {"c14"},  # a power cord's socket, into a device's inlet
    "c14": {"c13"},  # its plug, into a PDU's outlet
}
PINS = {"rj45": 8, "rj11": 6, "c13": 3, "c14": 3}

# What the pins of a port carry, by family and role: the pairs it sends on
# and listens on, or (a telephone line) the pair it's on.
ROLES = {
    "ethernet": {
        "mdi": {"tx": (1, 2), "rx": (3, 6)},  # routers, hosts
        "mdix": {"tx": (3, 6), "rx": (1, 2)},  # switches, hubs
    },
    "console": {
        "console": {"tx": (3,), "rx": (6,)},  # a device's console port
        "async": {"tx": (3,), "rx": (6,)},  # a terminal server's line, an aux port
    },
    "t1": {
        "network": {"tx": (1, 2), "rx": (4, 5)},  # the telephone company's
        "cpe": {"tx": (4, 5), "rx": (1, 2)},  # what's plugged into it
    },
    "phone": {
        "exchange": {"line": (3, 4)},
        "station": {"line": (3, 4)},
    },
    "power": {"outlet": {}, "inlet": {}},
}
# Pairs of roles that make a link (either way round).
MEETS = {
    ("mdi", "mdix"), ("mdi", "mdi"), ("mdix", "mdix"),
    ("console", "async"), ("async", "async"),
    ("network", "cpe"),
    ("exchange", "station"),
}
FAMILY_NOUN = {
    "ethernet": "an Ethernet port",
    "console": "a console or async port",
    "t1": "a T1 port",
    "phone": "a telephone jack",
    "power": "a power socket",
}


def _crossover():
    m = {i: i for i in range(1, 9)}
    m.update({1: 3, 2: 6, 3: 1, 6: 2})
    return m


# Cables: the plug at each end, and where each pin of the first end goes at
# the second.
CABLES = {
    "straight": {"name": "straight-through cable", "ends": ("rj45", "rj45"), "pins": {i: i for i in range(1, 9)}},
    "crossover": {"name": "crossover cable", "ends": ("rj45", "rj45"), "pins": _crossover()},
    "rollover": {"name": "rollover cable", "ends": ("rj45", "rj45"), "pins": {i: 9 - i for i in range(1, 9)}},
    "telephone": {"name": "telephone cord", "ends": ("rj11", "rj11"), "pins": {i: 7 - i for i in range(1, 7)}},
    "power": {"name": "power cord", "ends": ("c13", "c14"), "pins": {1: 1, 2: 2, 3: 3}},
}


class PortSpec:
    def __init__(self, name, connector, family, role, side="back", speeds=(), autoneg=False, shutdown=False, through=None):
        self.name = name
        self.connector = connector
        self.family = family
        self.role = role
        self.side = side
        # Ethernet: the speeds it has (Mb/s), and whether it negotiates.
        self.speeds = tuple(speeds)
        self.autoneg = autoneg
        # Whether it's shut down until it's configured otherwise (a router's
        # interfaces are; a switch's ports aren't).
        self.shutdown = shutdown
        # A passive device's: the port this one is wired through to.
        self.through = through


class Model:
    def __init__(self, key, name, kind, units, ports, boot=0, switch=True, fixed=False, passive=False, prefix="dev", modems=0):
        self.key = key
        self.name = name
        self.kind = kind
        self.units = units
        self.ports = ports
        self.by_name = {p.name: p for p in ports}
        # Seconds from power to up.
        self.boot = boot
        self.switch = switch
        # Fixed devices aren't in a rack and can't be removed, and always
        # have power; passive ones need none.
        self.fixed = fixed
        self.passive = passive
        self.prefix = prefix
        # Modems inside it (an access server's carrier cards), each on an
        # async line of its own.
        self.modems = modems


def _fe(name, role, side="back", shutdown=False):
    return PortSpec(name, "rj45", "ethernet", role, side, (10, 100), True, shutdown)


def _e10(name, role, side="back", shutdown=False):
    # 10BASE-T of its time: no auto-negotiation.
    return PortSpec(name, "rj45", "ethernet", role, side, (10,), False, shutdown)


def _console(side="back"):
    return [PortSpec("Console", "rj45", "console", "console", side), PortSpec("Aux", "rj45", "console", "async", side)]


def _inlet():
    return PortSpec("Power", "c14", "power", "inlet")


def _patch_panel(n):
    ports = []
    for i in range(1, n + 1):
        ports.append(PortSpec("Front %d" % i, "rj45", "pass", None, "front", through="Back %d" % i))
        ports.append(PortSpec("Back %d" % i, "rj45", "pass", None, "back", through="Front %d" % i))
    return ports


DEMARC_LINES = 8
DEMARC_T1S = 4

CATALOGUE = {
    m.key: m
    for m in (
        Model(
            "demarc", "Telephone company demarc", "demarc", 0,
            [PortSpec("Line %d" % i, "rj11", "phone", "exchange") for i in range(1, DEMARC_LINES + 1)]
            + [PortSpec("T1 %d" % i, "rj45", "t1", "network") for i in range(1, DEMARC_T1S + 1)],
            switch=False, fixed=True, prefix="demarc",
        ),
        Model(
            "uplink", "Upstream provider's handoff", "uplink", 0,
            [_fe("Internet", "mdix")],
            switch=False, fixed=True, prefix="uplink",
        ),
        Model(
            "as5300", "Cisco AS5300 Universal Access Server", "access-server", 2,
            [_e10("Ethernet0", "mdi", shutdown=True), _fe("FastEthernet0", "mdi", shutdown=True)]
            + [PortSpec("T1 %d" % i, "rj45", "t1", "cpe") for i in range(4)]
            + _console() + [_inlet()],
            boot=95, prefix="as", modems=96,
        ),
        Model(
            "c2950-24", "Cisco Catalyst 2950-24", "switch", 1,
            [_fe("FastEthernet0/%d" % i, "mdix", "front") for i in range(1, 25)]
            + [PortSpec("Console", "rj45", "console", "console", "front"), _inlet()],
            boot=70, switch=False, prefix="sw",
        ),
        Model(
            "c2620", "Cisco 2620 Router", "router", 1,
            [_fe("FastEthernet0/0", "mdi", shutdown=True)] + _console() + [_inlet()],
            boot=50, prefix="r",
        ),
        Model(
            "c2621", "Cisco 2621 Router", "router", 1,
            [_fe("FastEthernet0/0", "mdi", shutdown=True), _fe("FastEthernet0/1", "mdi", shutdown=True)]
            + _console() + [_inlet()],
            boot=50, prefix="r",
        ),
        Model(
            # The 2511-RJ: sixteen async lines on RJ-45s (consoles, by
            # rollover cables), and its Ethernet's AUI with a 10BASE-T
            # transceiver on it.
            "c2511-rj", "Cisco 2511-RJ Access Server", "terminal-server", 1,
            [_e10("Ethernet0", "mdi", shutdown=True)]
            + [PortSpec("Line %d" % i, "rj45", "console", "async") for i in range(1, 17)]
            + _console() + [_inlet()],
            boot=40, prefix="ts",
        ),
        Model(
            "patch-24", "24-port Category 5 patch panel", "patch-panel", 1,
            _patch_panel(24), switch=False, passive=True, prefix="pp",
        ),
        Model(
            "pdu-8", "8-outlet rack PDU", "pdu", 1,
            [PortSpec("Outlet %d" % i, "c13", "power", "outlet") for i in range(1, 9)],
            switch=False, fixed=False, prefix="pdu",
        ),
    )
}
# Fixed devices the rack always has, by id.
FIXED = {"demarc": "demarc", "uplink": "uplink"}
RACK_UNITS = 42
LIMITS = {"racks": 8, "devices": 200, "cables": 2000}


class RackError(Exception):
    pass


# ------------------------------------------------------------ Ethernet


def negotiate(a: dict, b: dict):
    """802.3's negotiation between two Ethernet ports, each {"speeds",
    "autoneg", "speed": "auto" or Mb/s, "duplex": "auto", "half" or
    "full"}: (speed, duplex of a, duplex of b), or a string saying why
    there's no link. A port negotiates when it can and its speed is auto;
    one that does, facing one that doesn't, detects its speed and runs at
    half duplex."""

    def offer(p):
        neg = p["autoneg"] and p["speed"] == "auto"
        if neg:
            speeds = set(p["speeds"])
            duplexes = {"half", "full"} if p["duplex"] == "auto" else {p["duplex"]}
        else:
            speed = p["speeds"][-1] if p["speed"] == "auto" else p["speed"]
            speeds = {speed}
            duplexes = {"half" if p["duplex"] == "auto" else p["duplex"]}
        return neg, speeds, duplexes

    na, sa, da = offer(a)
    nb, sb, db = offer(b)
    common = sa & sb
    if not common:
        return "speeds don't match (%s and %s Mb/s)" % ("/".join(map(str, sorted(sa))), "/".join(map(str, sorted(sb))))
    speed = max(common)
    if na and nb:
        d = "full" if "full" in da & db else "half"
        return speed, d, d
    da_ = ("half" if na else next(iter(da)))
    db_ = ("half" if nb else next(iter(db)))
    return speed, da_, db_


# ------------------------------------------------------------ the rack


class Link:
    """Two active ports the hardware joins, and what came of it."""

    def __init__(self, family, a, b, up, why=None, speed=None, duplex=None):
        self.family = family
        self.a = a  # (device id, port name)
        self.b = b
        self.up = up
        self.why = why
        self.speed = speed
        self.duplex = duplex  # (a's, b's)

    def describe(self) -> str:
        ends = "%s %s <-> %s %s" % (self.a[0], self.a[1], self.b[0], self.b[1])
        if not self.up:
            return "%s: down (%s)" % (ends, self.why)
        if self.family == "ethernet":
            da, db = self.duplex
            d = "%s duplex" % da if da == db else "duplex mismatch (%s, %s)" % (da, db)
            return "%s: up, %d Mb/s, %s" % (ends, self.speed, d)
        return "%s: up" % ends


class Rack:
    def __init__(self, data=None):
        data = data or {}
        self.racks = dict(data.get("racks") or {"A": RACK_UNITS})
        self.devices = {d["id"]: dict(d) for d in data.get("devices", [])}
        self.cables = {c["id"]: dict(c) for c in data.get("cables", [])}
        for id, key in FIXED.items():
            if id not in self.devices:
                self.devices[id] = {"id": id, "model": key}
        for d in self.devices.values():
            if d.get("model") not in CATALOGUE:
                raise RackError("%s: no such model, %r" % (d.get("id"), d.get("model")))
            d.setdefault("on", True)
            d.setdefault("since", None)
            d.setdefault("ports", {})
        for c in self.cables.values():
            if c.get("type") not in CABLES:
                raise RackError("%s: no such cable, %r" % (c.get("id"), c.get("type")))
            c["ends"] = [tuple(e) if e else None for e in c.get("ends", [None, None])]
        self.plugged = {}
        for c in self.cables.values():
            for i, e in enumerate(c["ends"]):
                if e is not None:
                    self.plugged[e] = (c["id"], i)

    # ---- persistence

    def data(self) -> dict:
        return {
            "racks": self.racks,
            "devices": sorted(self.devices.values(), key=lambda d: d["id"]),
            "cables": [
                dict(c, ends=[list(e) if e else None for e in c["ends"]])
                for c in sorted(self.cables.values(), key=lambda c: _natural(c["id"]))
            ],
        }

    @classmethod
    def load(cls, path: str):
        try:
            with open(path) as f:
                return cls(json.load(f))
        except FileNotFoundError:
            return cls()

    def save(self, path: str) -> None:
        tmp = path + ".new"
        with open(tmp, "w") as f:
            json.dump(self.data(), f, indent=1)
            f.write("\n")
        os.replace(tmp, path)

    # ---- looking things up

    def model(self, id) -> Model:
        return CATALOGUE[self.devices[id]["model"]]

    def device(self, id: str) -> str:
        """The device `id` names (case aside)."""
        if id in self.devices:
            return id
        for d in self.devices:
            if d.lower() == id.lower():
                return d
        raise RackError("There's no device %s." % id)

    def port(self, id: str, name: str) -> str:
        """The port of `id`'s that `name` names: its whole name, or IOS's
        abbreviation of it (Fa0/1, t1 0), case and spaces aside."""
        ports = self.model(id).ports
        key = name.replace(" ", "").lower()
        for p in ports:
            if p.name.replace(" ", "").lower() == key:
                return p.name
        m = re.match(r"([a-z]+)(.*)$", key)
        if m:
            found = [
                p.name for p in ports
                if (pm := re.match(r"([a-z]+)(.*)$", p.name.replace(" ", "").lower()))
                and pm.group(1).startswith(m.group(1)) and pm.group(2) == m.group(2)
            ]
            if len(found) == 1:
                return found[0]
            if found:
                raise RackError("%s %s is ambiguous: %s." % (id, name, ", ".join(found)))
        raise RackError("%s has no port %s." % (id, name))

    def end(self, spec: str):
        """DEVICE:PORT, as (device id, port name)."""
        dev, sep, port = spec.partition(":")
        if not sep or not port:
            raise RackError("%s: a port is DEVICE:PORT." % spec)
        dev = self.device(dev)
        return dev, self.port(dev, port)

    def spec(self, end) -> PortSpec:
        return self.model(end[0]).by_name[end[1]]

    def settings(self, end) -> dict:
        """A port's configuration, as it is: speed, duplex, shutdown."""
        p = self.spec(end)
        s = {"speed": "auto", "duplex": "auto", "shutdown": p.shutdown}
        s.update(self.devices[end[0]]["ports"].get(end[1], {}))
        return s

    # ---- power and state

    def _feeds(self, id):
        """The PDU outlet `id`'s inlet is plugged into, or None."""
        for p in self.model(id).ports:
            if p.family != "power" or p.role != "inlet":
                continue
            c = self.plugged.get((id, p.name))
            if c is None:
                continue
            other = self.cables[c[0]]["ends"][1 - c[1]]
            if other is not None and self.spec(other).role == "outlet":
                return other
        return None

    def powered(self, id) -> bool:
        m = self.model(id)
        if m.passive:
            return False
        if m.fixed or m.kind == "pdu":
            return True
        if m.switch and not self.devices[id]["on"]:
            return False
        outlet = self._feeds(id)
        return outlet is not None and self.powered(outlet[0])

    def state(self, id, now: float) -> str:
        """off, booting or up (passive: passive)."""
        m = self.model(id)
        if m.passive:
            return "passive"
        if m.fixed:
            return "up"
        since = self.devices[id]["since"]
        if since is None:
            return "off"
        return "up" if now >= since + m.boot else "booting"

    def _repower(self, now: float) -> None:
        """Notes when power came to what has it now, and that what's lost
        it is off: what every change ends with."""
        for id, d in self.devices.items():
            if self.model(id).passive:
                d["since"] = None
            elif self.powered(id):
                if d["since"] is None:
                    d["since"] = now - self.model(id).boot if self.model(id).fixed else now
            else:
                d["since"] = None

    # ---- following cables

    def trace(self, start):
        """Where a cable from `start` (an active port) leads, through
        passive ports: (far end or None, where it ended if not at a port,
        pin map {start's pin: far end's pin}, cables)."""
        pins = {i: i for i in range(1, PINS[self.spec(start).connector] + 1)}
        at, seen, cables = start, set(), []
        while True:
            c = self.plugged.get(at)
            if c is None:
                return None, "nothing's plugged into %s %s" % at, pins, cables
            cid, i = c
            if cid in seen:
                return None, "the cables go round in a loop", pins, cables
            seen.add(cid)
            cable = self.cables[cid]
            kind = CABLES[cable["type"]]
            cables.append(cid)
            # The jack's pins onto the plug's, through the cable, onto the
            # far jack's.
            jack_in = self.spec(at).connector
            plug_in = kind["ends"][i]
            off_in = (PINS[jack_in] - PINS[plug_in]) // 2
            m = kind["pins"] if i == 0 else {v: k for k, v in kind["pins"].items()}
            far = cable["ends"][1 - i]
            if far is None:
                return None, "%s %s's other end isn't plugged in" % (kind["name"], cid), pins, cables
            jack_out = self.spec(far).connector
            plug_out = kind["ends"][1 - i]
            off_out = (PINS[jack_out] - PINS[plug_out]) // 2
            new = {}
            for s, p in pins.items():
                q = m.get(p - off_in)
                if q is not None:
                    new[s] = q + off_out
            pins = new
            ps = self.spec(far)
            if ps.through is None:
                return far, None, pins, cables
            at = (far[0], ps.through)

    def link_from(self, a, now: float):
        """The Link at active port `a`'s cable, or None if it leads to no
        port (or, as yet, nowhere: Link with b None)."""
        b, why, pins, _ = self.trace(a)
        pa = self.spec(a)
        if b is None:
            return Link(pa.family, a, None, False, why)
        pb = self.spec(b)
        if pa.family != pb.family:
            return Link(pa.family, a, b, False, "%s %s is %s, %s %s %s" % (a[0], a[1], FAMILY_NOUN[pa.family], b[0], b[1], FAMILY_NOUN[pb.family]))
        if pa.family == "power":
            return None
        if (pa.role, pb.role) not in MEETS and (pb.role, pa.role) not in MEETS:
            return Link(pa.family, a, b, False, "both ends are %s" % pa.role)
        ra, rb = ROLES[pa.family][pa.role], ROLES[pb.family][pb.role]
        back = {v: k for k, v in pins.items()}
        if "line" in ra:
            ok = {pins.get(x) for x in ra["line"]} == set(rb["line"])
        else:
            ok = {pins.get(x) for x in ra["tx"]} == set(rb["rx"]) and {back.get(x) for x in rb["tx"]} == set(ra["rx"])
        if not ok:
            why = "the pairs don't meet"
            if pa.family == "ethernet":
                same = pa.role == pb.role
                why += ": %s and %s need a %s cable" % (
                    pa.role.upper().replace("X", "-X"), pb.role.upper().replace("X", "-X"),
                    "crossover" if same else "straight-through",
                )
            elif pa.family == "console":
                why += ": a console needs a rollover cable"
            return Link(pa.family, a, b, False, why)
        for e in (a, b):
            st = self.state(e[0], now)
            # A serial line carries what a booting device prints, too.
            if not self.model(e[0]).fixed and st != "up" and not (pa.family == "console" and st == "booting"):
                return Link(pa.family, a, b, False, "%s is %s" % (e[0], st))
        if pa.family != "ethernet":
            return Link(pa.family, a, b, True)
        sa, sb = self.settings(a), self.settings(b)
        for e, s in ((a, sa), (b, sb)):
            if s["shutdown"]:
                return Link(pa.family, a, b, False, "%s %s is administratively down" % e)
        r = negotiate(
            dict(sa, speeds=pa.speeds, autoneg=pa.autoneg),
            dict(sb, speeds=pb.speeds, autoneg=pb.autoneg),
        )
        if isinstance(r, str):
            return Link(pa.family, a, b, False, r)
        return Link(pa.family, a, b, True, speed=r[0], duplex=(r[1], r[2]))

    def links(self, now: float) -> list:
        """Every active port with a cable in it, once each pair: its Link."""
        out, done = [], set()
        for id in sorted(self.devices, key=_natural):
            m = self.model(id)
            if m.passive:
                continue
            for p in m.ports:
                a = (id, p.name)
                if a in done or a not in self.plugged or p.family == "power":
                    continue
                link = self.link_from(a, now)
                if link is None:
                    continue
                done.add(a)
                if link.b is not None:
                    done.add(link.b)
                out.append(link)
        return out

    # ---- changes

    def _free_id(self, prefix):
        n = 1
        while "%s%d" % (prefix, n) in self.devices:
            n += 1
        return "%s%d" % (prefix, n)

    def _occupied(self, rack, u, units, but=None):
        for d in self.devices.values():
            if d["id"] == but or d.get("rack") != rack:
                continue
            m = CATALOGUE[d["model"]]
            if d["u"] < u + units and u < d["u"] + m.units:
                return d["id"]
        return None

    def add(self, key: str, rack: str, u: int, now: float, id=None) -> str:
        """Racks a new device of model `key`, its lowest unit at `u`."""
        m = CATALOGUE.get(key)
        if m is None or m.fixed:
            raise RackError("There's no model %s in the catalogue." % key)
        if len(self.devices) >= LIMITS["devices"]:
            raise RackError("The rack can't take any more devices.")
        if id is None:
            id = self._free_id(m.prefix)
        elif not re.match(r"[A-Za-z][A-Za-z0-9_-]{0,23}$", id):
            raise RackError("A device's name is a letter, then letters, digits, - and _ (24 at most).")
        elif any(d.lower() == id.lower() for d in self.devices):
            raise RackError("There's a device %s already." % id)
        self._place(rack, u, m.units)
        self.devices[id] = {"id": id, "model": key, "rack": rack, "u": u, "on": True, "since": None, "ports": {}}
        self._repower(now)
        return id

    def _place(self, rack, u, units, but=None):
        if rack not in self.racks:
            raise RackError("There's no rack %s." % rack)
        if not 1 <= u or u + units - 1 > self.racks[rack]:
            raise RackError("Rack %s has units 1 to %d." % (rack, self.racks[rack]))
        o = self._occupied(rack, u, units, but)
        if o is not None:
            raise RackError("%s is in the way." % o)

    def new_rack(self, name: str, units: int = RACK_UNITS) -> None:
        if not re.match(r"[A-Za-z0-9]{1,8}$", name):
            raise RackError("A rack's name is letters and digits (8 at most).")
        if any(r.lower() == name.lower() for r in self.racks):
            raise RackError("There's a rack %s already." % name)
        if len(self.racks) >= LIMITS["racks"]:
            raise RackError("There's no room for another rack.")
        if not 4 <= units <= RACK_UNITS:
            raise RackError("A rack has 4 to %d units." % RACK_UNITS)
        self.racks[name] = units

    def remove_rack(self, name: str) -> None:
        if name not in self.racks:
            raise RackError("There's no rack %s." % name)
        if any(d.get("rack") == name for d in self.devices.values()):
            raise RackError("Rack %s isn't empty." % name)
        if len(self.racks) == 1:
            raise RackError("Rack %s is the only one." % name)
        del self.racks[name]

    def move(self, id: str, rack: str, u: int) -> None:
        """Moves a device to another place; its cables come with it."""
        if self.model(id).fixed:
            raise RackError("%s is fixed." % id)
        self._place(rack, u, self.model(id).units, but=id)
        self.devices[id].update(rack=rack, u=u)

    def remove(self, id: str, now: float) -> None:
        if self.model(id).fixed:
            raise RackError("%s is the telephone company's or the provider's: it stays." % id)
        busy = sorted(p for (d, p) in self.plugged if d == id)
        if busy:
            raise RackError("Unplug %s's cables first (%s)." % (id, ", ".join(busy)))
        del self.devices[id]
        self._repower(now)

    def switch(self, id: str, on: bool, now: float) -> None:
        if not self.model(id).switch:
            raise RackError("%s has no power switch: unplug it." % id)
        self.devices[id]["on"] = on
        self._repower(now)

    def configure(self, end, now: float, **settings) -> None:
        """A port's speed, duplex or shutdown (what its device's own
        configuration will set)."""
        p = self.spec(end)
        s = self.devices[end[0]]["ports"].setdefault(end[1], {})
        for k, v in settings.items():
            if k == "speed":
                if v != "auto" and v not in p.speeds:
                    raise RackError("%s %s runs at %s Mb/s." % (end + ("/".join(map(str, p.speeds)),)))
            elif k == "duplex":
                if v not in ("auto", "half", "full"):
                    raise RackError("Duplex is auto, half or full.")
            elif k != "shutdown":
                raise RackError("%s isn't a port's setting." % k)
            s[k] = v

    def _fits(self, kind, i, end):
        ps = self.spec(end)
        if ps.connector not in FITS[CABLES[kind]["ends"][i]]:
            return False
        return True

    def plug(self, cid: str, i: int, end, now: float) -> None:
        """Plugs end `i` (0 or 1) of cable `cid` into port `end`."""
        cable = self.cables.get(cid)
        if cable is None:
            raise RackError("There's no cable %s." % cid)
        if cable["ends"][i] is not None:
            raise RackError("That end of %s is plugged into %s %s." % ((cid,) + cable["ends"][i]))
        if end in self.plugged:
            raise RackError("%s %s has a cable in it (%s)." % (end + (self.plugged[end][0],)))
        if not self._fits(cable["type"], i, end):
            raise RackError("A %s's plug doesn't fit %s %s." % ((CABLES[cable["type"]]["name"],) + end))
        cable["ends"][i] = end
        self.plugged[end] = (cid, i)
        self._repower(now)

    def unplug(self, cid: str, i: int, now: float) -> None:
        cable = self.cables.get(cid)
        if cable is None:
            raise RackError("There's no cable %s." % cid)
        end = cable["ends"][i]
        if end is not None:
            del self.plugged[end]
            cable["ends"][i] = None
        self._repower(now)

    def connect(self, kind: str, a, b, now: float) -> str:
        """A new cable of `kind`, from port `a` to port `b` (whichever way
        round its ends fit)."""
        if kind not in CABLES:
            raise RackError("Cables are %s." % ", ".join(CABLES))
        if len(self.cables) >= LIMITS["cables"]:
            raise RackError("There are too many cables.")
        if a == b:
            raise RackError("Both ends would be in %s %s." % a)
        for e in (a, b):
            if e in self.plugged:
                raise RackError("%s %s has a cable in it (%s)." % (e + (self.plugged[e][0],)))
        if not (self._fits(kind, 0, a) and self._fits(kind, 1, b)):
            if self._fits(kind, 0, b) and self._fits(kind, 1, a):
                a, b = b, a
            else:
                bad = a if not (self._fits(kind, 0, a) or self._fits(kind, 1, a)) else b
                raise RackError("A %s's plug doesn't fit %s %s." % ((CABLES[kind]["name"],) + bad))
        n = 1
        while "c%d" % n in self.cables:
            n += 1
        cid = "c%d" % n
        self.cables[cid] = {"id": cid, "type": kind, "ends": [None, None]}
        self.plug(cid, 0, a, now)
        self.plug(cid, 1, b, now)
        return cid

    def throw_away(self, cid: str, now: float) -> None:
        """Unplugs a cable and takes it away."""
        if cid not in self.cables:
            raise RackError("There's no cable %s." % cid)
        for i in (0, 1):
            self.unplug(cid, i, now)
        del self.cables[cid]

    # ---- telling

    def show(self, now: float) -> str:
        out = []
        for rack, units in sorted(self.racks.items()):
            out.append("Rack %s (%dU):" % (rack, units))
            ds = sorted((d for d in self.devices.values() if d.get("rack") == rack), key=lambda d: -d["u"])
            for d in ds:
                m = CATALOGUE[d["model"]]
                where = "U%d" % d["u"] if m.units == 1 else "U%d-%d" % (d["u"], d["u"] + m.units - 1)
                st = self.state(d["id"], now)
                if m.switch and not d["on"]:
                    st += ", switched off"
                out.append("  %-8s %-8s %s (%s)" % (where, d["id"], m.name, st))
            if not ds:
                out.append("  (empty)")
        out.append("Fixed:")
        for id in FIXED:
            out.append("  %-8s %s" % (id, self.model(id).name))
        out.append("Cables:")
        for c in sorted(self.cables.values(), key=lambda c: _natural(c["id"])):
            ends = ["%s %s" % e if e else "(unplugged)" for e in c["ends"]]
            out.append("  %-5s %s: %s - %s" % (c["id"], CABLES[c["type"]]["name"], *ends))
        if not self.cables:
            out.append("  (none)")
        out.append("Links:")
        links = self.links(now)
        for l in links:
            out.append("  " + (l.describe() if l.b is not None else "%s %s: down (%s)" % (l.a + (l.why,))))
        if not links:
            out.append("  (none)")
        return "\n".join(out)


USAGE = """\
rack show
rack catalogue
rack new-rack NAME [UNITS]         another rack (42U unless said)
rack remove-rack NAME              an empty one
rack add MODEL RACK U [NAME]       racks a device, its lowest unit at U
rack move DEVICE RACK U
rack remove DEVICE                 (its cables unplugged first)
rack connect CABLE DEV:PORT DEV:PORT
rack unplug CABLE [1|2]            (both ends if neither's said)
rack plug CABLE 1|2 DEV:PORT
rack discard CABLE
rack power DEVICE on|off           its switch
rack port DEV:PORT speed auto|10|100 | duplex auto|half|full | shutdown|no-shutdown"""


def command(rack: Rack, args: list, now: float) -> str:
    """Does what `args` says to `rack` (USAGE): what to print. RackError
    if it can't be done."""
    if not args:
        raise RackError(USAGE)
    verb, a = args[0], args[1:]

    def n(k):
        if len(a) != k:
            raise RackError(USAGE)

    def unit(s):
        if not s.isdigit():
            raise RackError("A unit is a number.")
        return int(s)

    def which(s):
        if s not in ("1", "2"):
            raise RackError("A cable's ends are 1 and 2.")
        return int(s) - 1

    if verb == "show" and not a:
        return rack.show(now)
    if verb == "catalogue" and not a:
        lines = ["Models:"]
        for m in CATALOGUE.values():
            if not m.fixed:
                lines.append("  %-9s %dU  %s" % (m.key, m.units, m.name))
        lines.append("Cables:")
        for k, c in CABLES.items():
            lines.append("  %-9s %s" % (k, c["name"]))
        return "\n".join(lines)
    if verb == "new-rack" and len(a) in (1, 2):
        rack.new_rack(a[0], unit(a[1]) if len(a) == 2 else RACK_UNITS)
        return "Rack %s." % a[0]
    if verb == "remove-rack":
        n(1)
        rack.remove_rack(a[0])
        return ""
    if verb == "add" and len(a) in (3, 4):
        return "Racked %s." % rack.add(a[0], a[1], unit(a[2]), now, a[3] if len(a) == 4 else None)
    if verb == "move":
        n(3)
        rack.move(rack.device(a[0]), a[1], unit(a[2]))
    elif verb == "remove":
        n(1)
        rack.remove(rack.device(a[0]), now)
    elif verb == "connect":
        n(3)
        return "Cable %s." % rack.connect(a[0], rack.end(a[1]), rack.end(a[2]), now)
    elif verb == "unplug" and len(a) in (1, 2):
        for i in [which(a[1])] if len(a) == 2 else [0, 1]:
            rack.unplug(a[0], i, now)
    elif verb == "plug":
        n(3)
        rack.plug(a[0], which(a[1]), rack.end(a[2]), now)
    elif verb == "discard":
        n(1)
        rack.throw_away(a[0], now)
    elif verb == "power":
        n(2)
        if a[1] not in ("on", "off"):
            raise RackError(USAGE)
        rack.switch(rack.device(a[0]), a[1] == "on", now)
    elif verb == "port" and len(a) in (2, 3):
        end = rack.end(a[0])
        if a[1:] == ["shutdown"]:
            rack.configure(end, now, shutdown=True)
        elif a[1:] == ["no-shutdown"]:
            rack.configure(end, now, shutdown=False)
        elif len(a) == 3 and a[1] in ("speed", "duplex"):
            v = int(a[2]) if a[1] == "speed" and a[2].isdigit() else a[2]
            rack.configure(end, now, **{a[1]: v})
        else:
            raise RackError(USAGE)
    else:
        raise RackError(USAGE)
    return ""


def _natural(s: str):
    return [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", s)]
