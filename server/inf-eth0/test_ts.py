"""Tests of the terminal server: its lines to consoles by rollover
cables, reverse Telnet, connections from its own exec, and the exec a
line starts: python3 -m unittest test_ts"""

import asyncio
import os
import tempfile
import unittest

import ios
from isp import Isp
from rack import Rack
import tcp
from test_isp import LATER, SECRET, T, Wire, a, settle, tcp_segment

TS1 = """\
hostname ts1
username neko privilege 15 secret 8 {s}
ip host r1 2001 10.64.1.4
ip host sw1 2002 10.64.1.4
interface Ethernet0
 ip address 10.64.1.4 255.255.255.0
line 1 16
 no exec
 transport input telnet
"""

R1 = """\
hostname r1
username neko privilege 15 secret 8 {s}
"""


class Writer:
    def __init__(self):
        self.out = []
        self.closed = False

    def write(self, b):
        self.out.append(b)

    async def drain(self):
        pass

    def close(self):
        self.closed = True

    def is_closing(self):
        return self.closed

    def get_extra_info(self, name, default=None):
        return ("10.64.0.2", 1) if name == "peername" else default

    def text(self):
        return b"".join(self.out)


class TsTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = self.tmp.name
        r = Rack()
        r.add("pdu-8", "A", 1, T)
        r.add("c2511-rj", "A", 20, T, "ts1")
        r.add("c2620", "A", 22, T, "r1")
        r.add("c2950-24", "A", 24, T, "sw1")
        for n, dev in enumerate(("ts1", "r1", "sw1"), 1):
            r.connect("power", ("pdu1", "Outlet %d" % n), (dev, "Power"), T)
        r.connect("rollover", ("ts1", "Line 1"), ("r1", "Console"), T)
        r.connect("straight", ("ts1", "Line 2"), ("sw1", "Console"), T)  # the wrong cable
        r.save(os.path.join(d, "rack.json"))
        os.makedirs(os.path.join(d, "devices"))
        for name, text in (("ts1", TS1), ("r1", R1)):
            with open(os.path.join(d, "devices", name), "w") as f:
                f.write(text.format(s=SECRET))
        self.clock = [LATER]
        self.isp = Isp(d, asyncio.get_running_loop(), Wire(), lambda: self.clock[0])
        await self.isp.refresh()
        await settle()
        self.ts = self.isp.net.behaviour("ts1")
        self.r1 = self.isp.net.behaviour("r1")

    async def asyncTearDown(self):
        self.tmp.cleanup()

    def reverse(self, n):
        reader, writer = asyncio.StreamReader(), Writer()
        task = asyncio.ensure_future(self.ts.reverse(n, reader, writer))
        return reader, writer, task

    async def test_reverse_telnet(self):
        listeners = self.ts.tcp.listeners
        self.assertIn(2001, listeners)
        self.assertNotIn(2017, listeners)
        reader, writer, task = self.reverse(1)
        await settle()
        self.assertNotIn(2001, listeners)  # busy: refused
        reader.feed_data(b"\r\nshow version\r\n")
        await settle(400)
        text = writer.text()
        self.assertIn(b"\xff\xfb\x01", text)
        self.assertIn(b"r1>show version", text)
        self.assertIn(b"r1 uptime is", text)
        # IOS's escape isn't the terminal server's on reverse Telnet: it
        # goes down the line.
        reader.feed_data(b"\x1ex")
        await settle()
        self.assertFalse(task.done())
        reader.feed_eof()
        await task
        self.assertIn(2001, listeners)
        self.assertEqual(self.ts.ttys[1].uses, 1)

    async def test_transport_none_refuses(self):
        t = ios_term(self.ts)
        await t.run("configure terminal", "line 1", "transport input none", "end")
        self.assertNotIn(2001, self.ts.tcp.listeners)

    async def test_wrong_cable_and_speed(self):
        reader, writer, task = self.reverse(2)  # a straight cable: the pairs don't meet
        reader.feed_data(b"\r\n")
        await settle()
        self.assertNotIn(b"sw1", writer.text())
        reader.feed_eof()
        await task
        t = ios_term(self.ts)
        await t.run("configure terminal", "line 1", "speed 19200", "end")
        reader, writer, task = self.reverse(1)
        reader.feed_data(b"\r\n")
        await settle()
        self.r1.con_line.write("r1>\n")
        self.assertNotIn(b"r1>", writer.text())
        reader.feed_eof()
        await task

    async def test_exec_holds_the_line(self):
        t = ios_term(self.ts)
        await t.run("configure terminal", "line 1", "exec", "end")
        self.r1.con_line.write("%LINK-3-UPDOWN: whatever\n")
        self.assertTrue(self.ts.ttys[1].exec)
        self.assertNotIn(2001, self.ts.tcp.listeners)
        self.assertTrue(self.ts.clear_tty(1))
        self.assertIn(2001, self.ts.tcp.listeners)

    async def test_connect_suspend_resume(self):
        reader, writer = asyncio.StreamReader(), Writer()
        s = ios.Session(self.ts.console, reader, writer, "10.64.0.2", 23, 0)
        s.priv, s.user = 15, "neko"
        reader.feed_data(b"\r\nshow clock\r\n")
        task = asyncio.ensure_future(s.execute("r1"))
        await settle(400)
        reader.feed_data(b"\x1ex")
        await task
        text = writer.text()
        self.assertIn(b"Trying r1 (10.64.1.4, 2001)... ", text)
        self.assertIn(b"r1>show clock", text)
        self.assertIs(self.ts.ttys[1].holder, s.conns[0])
        # What comes while it's suspended waits for it.
        self.r1.con_line.write("meanwhile\n")
        self.assertNotIn(b"meanwhile", writer.text())
        await s.execute("show sessions")
        self.assertIn(b"r1                  10.64.1.4", writer.text())
        reader.feed_data(b"\x1ex")
        await s.execute("")  # an empty line resumes it
        self.assertIn(b"meanwhile", writer.text())
        await s.execute("disconnect")
        self.assertIsNone(self.ts.ttys[1].holder)
        self.assertIn(2001, self.ts.tcp.listeners)
        # Not this one's lines: refused, as the real one would be.
        await s.execute("telnet 10.64.1.1 2001")
        self.assertIn(b"isn't there yet", writer.text())

    async def test_clear_line_ends_a_connection(self):
        reader, writer, task = self.reverse(1)
        await settle()
        self.assertTrue(self.ts.clear_tty(1))
        await task
        self.assertTrue(writer.closed)
        self.assertIn(2001, self.ts.tcp.listeners)

    async def test_busy_line_resets(self):
        sent = []
        self.ts.tcp.output = lambda src, dst, seg: sent.append(seg)
        me, ts = a("10.64.0.2"), a("10.64.1.4")

        sports = iter(range(40000, 40100))

        def syn(port):
            sent.clear()
            self.ts.tcp.input(me, ts, tcp_segment(me, ts, next(sports), port, 1, 0, tcp.SYN)[20:])
            return sent[-1][13]

        self.assertEqual(syn(2001) & (tcp.SYN | tcp.ACK), tcp.SYN | tcp.ACK)
        self.assertTrue(syn(2017) & tcp.RST)  # no such line
        reader, writer, task = self.reverse(1)
        await settle()
        self.assertTrue(syn(2001) & tcp.RST)  # the line's taken
        reader.feed_eof()
        await task

    async def test_show_line(self):
        reader, writer, task = self.reverse(1)
        await settle()
        t = ios_term(self.ts)
        await t.run("show line")
        rows = [l for l in t.lines if " TTY " in l]
        self.assertEqual(len(rows), 16)
        self.assertTrue(rows[0].startswith("*    1 TTY   9600/9600"), rows[0])
        reader.feed_eof()
        await task


def ios_term(device):
    from test_devices import Term

    class T(Term):
        async def run(self, *lines):
            for line in lines:
                await self.execute(line)

    return T(device.console)


if __name__ == "__main__":
    unittest.main()
