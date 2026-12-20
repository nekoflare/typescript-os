"""The rack's page (site/rack.html; DESIGN.md, The ISP): what it's shown
of the model, live, and the changes it asks for.

A page opens a WebSocket (nginx passes /inf-eth0/rack here) and is sent
the catalogue ({"catalogue": ...}: models, their ports, cables), then the
rack as it is ({"state": ...}: racks, devices and their state, cables,
links, and the lights: which ports are up, have had traffic or are
blocked, and an access server's modems), again whenever it changes. What
it's shown has no caller's name or address in it, and nothing of the
devices' configurations.

An account of inf-eth0's own with privilege 15 logs on ({"login":
{"user": ..., "password": ...}}, answered {"login": {"ok": ...}}) and then
asks for changes ({"do": [words of `inf-eth0d.py rack`'s], "n": N},
answered {"done": N, "ok": true, "out": ...} or {"done": N, "error":
why}). The daemon decides: rack.py checks what's asked, and the rack is
changed, saved and taken in at once, by everybody's pages too.
"""

import asyncio
import json
import logging
import time

import rack as rackmod
from ios import hash_password
from isp import AccessServer, Refused, Switch

log = logging.getLogger("inf-eth0")

# Pages at once; how many wrong passwords one may try; what may wait to
# be sent to one (bytes) before it's dropped.
VIEWERS_MAX = 64
LOGIN_TRIES = 3
VIEW_BUFFER = 1 << 20
# How often the rack is looked at for what's changed, and how often it's
# sent anyway, so that a quiet page's connection stays open (s).
EVERY = 0.5
KEEPALIVE = 30
# Changes one page may ask for in a window of so many seconds.
CHANGES_MAX = 20
CHANGES_WINDOW = 10
# A command's words: how many, how long.
WORDS_MAX = 6
WORD_MAX = 64
VERBS = {"new-rack", "remove-rack", "add", "move", "remove", "connect", "unplug", "plug", "discard", "power", "port"}
# An access server's modems: idle, connected, or ringing and training.
MODEM_LIGHT = {"idle": ".", "conn": "C"}


def catalogue() -> dict:
    """The models (the fixed ones too) and cables, as the page draws them."""
    return {
        "models": {
            m.key: {
                "name": m.name, "kind": m.kind, "units": m.units, "switch": m.switch,
                "fixed": m.fixed, "passive": m.passive, "modems": m.modems, "boot": m.boot,
                "ports": [
                    {"name": p.name, "connector": p.connector, "family": p.family, "role": p.role,
                     "side": p.side, "speeds": list(p.speeds)}
                    for p in m.ports
                ],
            }
            for m in rackmod.CATALOGUE.values()
        },
        "cables": {k: {"name": c["name"], "ends": list(c["ends"])} for k, c in rackmod.CABLES.items()},
        "units": rackmod.RACK_UNITS,
    }


def link_data(l) -> dict:
    d = {"a": list(l.a), "b": list(l.b) if l.b else None, "up": l.up}
    if l.why:
        d["why"] = l.why
    if l.speed:
        d["speed"], d["duplex"] = l.speed, list(l.duplex)
    return d


class Hub:
    """The pages looking at `isp`'s rack."""

    def __init__(self, isp):
        self.isp = isp
        self.viewers = set()
        self.counts = {}
        self.text = None
        self.sent = 0.0
        self.dummy = None

    # ---- what's shown

    def state(self) -> dict:
        """The rack as it is, and its lights since the last time."""
        isp = self.isp
        r, now = isp.rack, isp.clock()
        devices = []
        for id in sorted(r.devices, key=rackmod._natural):
            d, m = r.devices[id], r.model(id)
            st = r.state(id, now)
            e = {"id": id, "model": d["model"], "state": st}
            if not m.fixed:
                e.update(rack=d.get("rack"), u=d.get("u"), on=d["on"])
            if st == "booting":
                e["boot"] = round(min(1.0, (now - d["since"]) / m.boot), 3) if m.boot else 1.0
            devices.append(e)
        links = r.links(now)
        counts = dict(isp.net.activity)
        busy = {p for p, n in counts.items() if n != self.counts.get(p, 0)}
        self.counts = counts
        blocked = set()
        if any(isinstance(b, Switch) for b in isp.net.devices.values()):
            blocked = {(s, p) for s, p, _ in isp.spanning_tree().blocked}
        ports = {}
        for l in links:
            for end in (l.a, l.b):
                if end is None:
                    continue
                f = ""
                if l.up:
                    f += "L"
                    if l.speed == 100:
                        f += "1"
                    if l.duplex and l.duplex[0 if end == l.a else 1] == "full":
                        f += "F"
                if tuple(end) in busy and l.up:
                    f += "A"
                if tuple(end) in blocked:
                    f += "B"
                ports.setdefault(end[0], {})[end[1]] = f
        modems = {}
        for id, b in isp.net.devices.items():
            if isinstance(b, AccessServer) and b.up:
                modems[id] = "".join(MODEM_LIGHT.get(m.state, "R") for m in b.modems)
        return {
            "racks": dict(r.racks),
            "devices": devices,
            "cables": [
                {"id": c["id"], "type": c["type"], "ends": [list(e) if e else None for e in c["ends"]]}
                for c in sorted(r.cables.values(), key=lambda c: rackmod._natural(c["id"]))
            ],
            "links": [link_data(l) for l in links],
            "ports": ports,
            "modems": modems,
        }

    def tick(self, force=False) -> None:
        """Sends the rack to the pages it's changed for (all of them, now
        and then, or when `force`)."""
        if not self.viewers:
            return
        text = json.dumps({"state": self.state()}, separators=(",", ":"))
        keep = time.monotonic() - self.sent >= KEEPALIVE
        if text == self.text and not keep and not force:
            return
        self.text = text
        self.sent = time.monotonic()
        for v in list(self.viewers):
            v.push(text)

    async def run(self) -> None:
        while True:
            try:
                self.tick()
            except Exception:
                log.exception("the rack's page")
            await asyncio.sleep(EVERY)

    # ---- pages

    async def session(self, reader, writer, read, send, peer: str) -> None:
        """A page's WebSocket, once it's open: `read` and `send` are the
        daemon's (ws_read, ws_send)."""
        if len(self.viewers) >= VIEWERS_MAX:
            send(writer, 8, (1013).to_bytes(2, "big"))
            return
        v = Viewer(self, writer, send, peer)
        self.viewers.add(v)
        try:
            send(writer, 1, json.dumps({"catalogue": catalogue()}, separators=(",", ":")).encode())
            v.push(json.dumps({"state": self.state()}, separators=(",", ":")))
            while True:
                m = await read(reader, writer)
                if m is None:
                    return
                if m[0] != 1:
                    continue
                try:
                    msg = json.loads(m[1].decode())
                except (ValueError, UnicodeDecodeError):
                    return
                if not isinstance(msg, dict):
                    return
                if "login" in msg:
                    if not await v.login(msg["login"]):
                        return
                elif "do" in msg:
                    await v.do(msg.get("do"), msg.get("n"))
        finally:
            self.viewers.discard(v)

    def account(self, user):
        """`user`'s account of inf-eth0's, if it builds the rack."""
        a = self.isp.telco_console.config.users.get(user) if isinstance(user, str) else None
        return a if a is not None and a.priv >= 15 and a.secret else None


class Viewer:
    def __init__(self, hub, writer, send, peer):
        self.hub = hub
        self.writer = writer
        self.send = send
        self.peer = peer
        self.user = None
        self.tries = 0
        self.changes = []

    def reply(self, msg: dict) -> None:
        self.send(self.writer, 1, json.dumps(msg, separators=(",", ":")).encode())

    def push(self, text: str) -> None:
        w = self.writer
        if w.is_closing():
            self.hub.viewers.discard(self)
            return
        t = getattr(w, "transport", None)
        if t is not None and t.get_write_buffer_size() > VIEW_BUFFER:
            self.hub.viewers.discard(self)
            w.close()
            return
        self.send(w, 1, text.encode())

    async def login(self, m) -> bool:
        """Whether the page may go on (it's out of tries, otherwise)."""
        user = m.get("user") if isinstance(m, dict) else None
        password = m.get("password") if isinstance(m, dict) else None
        if not isinstance(password, str) or len(password) > 128:
            password = ""
        hub = self.hub
        a = hub.account(user)
        if hub.dummy is None:
            hub.dummy = hash_password("not anybody's")
        try:
            # Somebody who isn't there takes as long as a wrong password.
            ok = await hub.isp.check(a.secret if a else hub.dummy, password) and a is not None
        except Refused as e:
            self.reply({"login": {"ok": False, "error": e.why}})
            return True
        if ok:
            self.user = user
            log.info("%s: %s builds the rack", self.peer, user)
            self.reply({"login": {"ok": True, "user": user}})
            return True
        self.tries += 1
        log.info("%s: a log on to the rack's page refused", self.peer)
        self.reply({"login": {"ok": False, "error": "That user name and password don't build the rack."}})
        return self.tries < LOGIN_TRIES

    async def do(self, words, n) -> None:
        def no(why):
            self.reply({"done": n, "error": why})

        if not isinstance(n, int):
            n = None
        if self.user is None or self.hub.account(self.user) is None:
            self.user = None
            return no("Log on first: only who builds the rack changes it.")
        if (not isinstance(words, list) or not 1 <= len(words) <= WORDS_MAX
                or not all(isinstance(w, str) and 0 < len(w) <= WORD_MAX for w in words)
                or words[0] not in VERBS):
            return no("That isn't a change of the rack's.")
        now = time.monotonic()
        self.changes = [t for t in self.changes if now - t < CHANGES_WINDOW]
        if len(self.changes) >= CHANGES_MAX:
            return no("Slow down: that's a lot of changes at once.")
        self.changes.append(now)
        isp = self.hub.isp
        try:
            out = rackmod.command(isp.rack, words, isp.clock())
        except rackmod.RackError as e:
            return no(str(e))
        try:
            isp.save_rack()
        except OSError as e:
            log.warning("%s: %s", isp.rack_path, e)
        log.info("%%RACK-5-CHANGED: %s (%s): rack %s", self.user, self.peer, " ".join(words))
        await isp.refresh()
        self.reply({"done": n, "ok": True, "out": out})
        self.hub.tick(force=True)
