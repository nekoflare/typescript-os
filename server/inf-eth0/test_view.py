"""Tests of the rack's page's side of the daemon (view.py): what it's
shown, logging on, and the changes it asks for: python3 -m unittest
test_view"""

import asyncio
import json
import os
import tempfile
import unittest

import devices
import view
from test_isp import LATER, SECRET, Call, a, build, settle, udp_packet


class Writer:
    def __init__(self):
        self.closed = False

    def is_closing(self):
        return self.closed

    def close(self):
        self.closed = True


class Page:
    """A page's end of the WebSocket: what it's sent, as messages."""

    def __init__(self, hub):
        self.hub = hub
        self.writer = Writer()
        self.inbox = asyncio.Queue()
        self.got = []
        self.task = asyncio.ensure_future(hub.session(None, self.writer, self.read, self.send, "203.0.113.7"))

    async def read(self, reader, writer):
        return await self.inbox.get()

    def send(self, writer, op, data):
        if op == 1:
            self.got.append(json.loads(data.decode()))
        elif op == 8:
            self.got.append({"closed": int.from_bytes(data, "big")})

    async def say(self, msg):
        key = "login" if "login" in msg else "done"
        before = sum(1 for m in self.got if key in m)
        self.inbox.put_nowait((1, json.dumps(msg).encode()))
        for _ in range(500):
            await settle()
            if self.task.done() or sum(1 for m in self.got if key in m) > before:
                return
            await asyncio.sleep(0.01)

    def last(self, key):
        return [m[key] for m in self.got if key in m][-1]

    def done(self, n):
        return [m for m in self.got if m.get("done") == n][-1]

    async def close(self):
        self.inbox.put_nowait(None)
        await self.task


class ViewTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.clock = [LATER]
        self.isp, self.wire = build(self.tmp.name, self.clock)
        a = devices.Account()
        a.priv, a.secret = 15, SECRET
        b = devices.Account()
        b.priv, b.secret = 1, SECRET
        self.isp.telco_console.config.users.update(boss=a, peon=b)
        await self.isp.refresh()
        await settle()
        self.hub = view.Hub(self.isp)

    async def asyncTearDown(self):
        self.tmp.cleanup()

    async def test_catalogue_and_state(self):
        p = Page(self.hub)
        await settle()
        cat = p.last("catalogue")
        self.assertIn("c2511-rj", cat["models"])
        self.assertEqual(cat["models"]["c2950-24"]["ports"][0]["side"], "front")
        self.assertIn("rollover", cat["cables"])
        st = p.last("state")
        as1 = next(d for d in st["devices"] if d["id"] == "as1")
        self.assertEqual((as1["rack"], as1["u"], as1["state"]), ("A", 10, "up"))
        self.assertEqual(st["ports"]["sw1"]["FastEthernet0/1"][:3], "L1F")
        self.assertEqual(st["modems"]["as1"], "." * 96)
        await p.close()
        self.assertNotIn(self.hub.viewers and p, self.hub.viewers)

    async def test_lights_and_no_callers(self):
        p = Page(self.hub)
        await settle()
        call = Call("fixed")
        call.caller = await self.isp.log_in(await self.isp.place(call))
        call.resolve()
        await settle()
        call.send_ip(udp_packet(call.caller.ip.packed, a("192.0.2.1"), 1000, 53))
        await settle()
        self.hub.tick(force=True)
        st = p.last("state")
        self.assertEqual(st["modems"]["as1"].count("C"), 1)
        text = json.dumps(st)
        for secret in ("fixed", "10.64.0.5", call.caller.mac.hex(":"), "203.0.113.9"):
            self.assertNotIn(secret, text)
        # The packet went out across sw1 and r1: as1's port was busy.
        self.assertIn("A", st["ports"]["as1"]["FastEthernet0"])
        await p.close()

    async def test_changes_need_a_builder(self):
        p = Page(self.hub)
        await p.say({"do": ["add", "c2620", "A", "20"], "n": 1})
        self.assertIn("Log on first", p.done(1)["error"])
        await p.say({"login": {"user": "peon", "password": "pw"}})
        self.assertFalse(p.last("login")["ok"])
        await p.say({"login": {"user": "boss", "password": "nope"}})
        self.assertFalse(p.last("login")["ok"])
        await p.say({"login": {"user": "boss", "password": "pw"}})
        self.assertEqual(p.last("login"), {"ok": True, "user": "boss"})
        await p.say({"do": ["add", "c2620", "A", "20"], "n": 2})
        self.assertEqual(p.done(2)["out"], "Racked r2.")
        self.assertIn("r2", self.isp.rack.devices)
        self.assertIn("r2", self.isp.net.devices)
        st = p.last("state")
        self.assertTrue(any(d["id"] == "r2" for d in st["devices"]))
        # Saved, as it is.
        with open(os.path.join(self.tmp.name, "rack.json")) as f:
            self.assertIn('"r2"', f.read())
        await p.say({"do": ["add", "c2620", "A", "20"], "n": 3})
        self.assertEqual(p.done(3)["error"], "r2 is in the way.")
        await p.say({"do": ["show"], "n": 4})
        self.assertIn("isn't a change", p.done(4)["error"])
        await p.say({"do": ["connect", "power", "pdu1:outlet4", "r2:power"], "n": 5})
        self.assertTrue(p.done(5)["ok"])
        self.assertEqual(next(d for d in p.last("state")["devices"] if d["id"] == "r2")["state"], "booting")
        await p.close()

    async def test_others_see_it(self):
        a, b = Page(self.hub), Page(self.hub)
        await a.say({"login": {"user": "boss", "password": "pw"}})
        await a.say({"do": ["new-rack", "B"], "n": 1})
        self.assertEqual(b.last("state")["racks"], {"A": 42, "B": 42})
        await a.close()
        await b.close()

    async def test_out_of_tries(self):
        p = Page(self.hub)
        for _ in range(view.LOGIN_TRIES):
            await p.say({"login": {"user": "nobody", "password": "x"}})
        await p.task
        self.assertNotIn(p, self.hub.viewers)

    async def test_lost_its_privilege(self):
        p = Page(self.hub)
        await p.say({"login": {"user": "boss", "password": "pw"}})
        self.isp.telco_console.config.users["boss"].priv = 1
        await p.say({"do": ["new-rack", "B"], "n": 1})
        self.assertIn("Log on first", p.done(1)["error"])
        await p.close()

    async def test_too_many_pages(self):
        self.hub.viewers = set(range(view.VIEWERS_MAX))
        p = Page(self.hub)
        await p.task
        self.assertEqual(p.got, [{"closed": 1013}])


if __name__ == "__main__":
    unittest.main()
