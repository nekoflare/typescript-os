"""Tests of the rack's model (rack.py): python3 -m unittest test_rack"""

import os
import tempfile
import unittest

from rack import Rack, RackError, command, negotiate

T = 1_000_000.0  # when the tests' racks are built
LATER = T + 3600  # everything's booted


def auto(speeds=(10, 100), autoneg=True, speed="auto", duplex="auto"):
    return {"speeds": speeds, "autoneg": autoneg, "speed": speed, "duplex": duplex}


class Negotiation(unittest.TestCase):
    def test_both_auto(self):
        self.assertEqual(negotiate(auto(), auto()), (100, "full", "full"))

    def test_auto_against_fixed_full_is_a_mismatch(self):
        # Parallel detection finds the speed, and falls back to half.
        self.assertEqual(negotiate(auto(), auto(speed=100, duplex="full")), (100, "half", "full"))

    def test_old_10base_t(self):
        self.assertEqual(negotiate(auto(), auto((10,), False)), (10, "half", "half"))

    def test_fixed_speeds_that_differ(self):
        self.assertIsInstance(negotiate(auto(speed=10), auto(speed=100)), str)

    def test_auto_with_a_duplex_of_its_own(self):
        self.assertEqual(negotiate(auto(duplex="half"), auto()), (100, "half", "half"))


def built():
    """A switch, a router and an access server, powered; the switch's
    ports 1 and 2 cabled."""
    r = Rack()
    r.add("pdu-8", "A", 1, T)
    r.add("c2950-24", "A", 40, T)
    r.add("c2620", "A", 38, T)
    r.add("as5300", "A", 35, T)
    r.add("patch-24", "A", 39, T)
    for i, d in enumerate(("sw1", "r1", "as1"), 1):
        r.connect("power", ("pdu1", "Outlet %d" % i), (d, "Power"), T)
    return r


def link(r, a, now=LATER):
    return r.link_from(a, now)


class Links(unittest.TestCase):
    def setUp(self):
        self.r = built()
        self.r.configure(("r1", "FastEthernet0/0"), T, shutdown=False)

    def test_straight_between_mdi_and_mdix(self):
        self.r.connect("straight", self.r.end("sw1:fa0/1"), self.r.end("r1:fa0/0"), T)
        l = link(self.r, ("sw1", "FastEthernet0/1"))
        self.assertTrue(l.up, l.why)
        self.assertEqual((l.speed, l.duplex), (100, ("full", "full")))

    def test_crossover_between_mdi_and_mdix(self):
        self.r.connect("crossover", ("sw1", "FastEthernet0/1"), ("r1", "FastEthernet0/0"), T)
        l = link(self.r, ("sw1", "FastEthernet0/1"))
        self.assertFalse(l.up)
        self.assertIn("straight-through", l.why)

    def test_switch_to_uplink_needs_a_crossover(self):
        self.r.connect("straight", ("sw1", "FastEthernet0/24"), ("uplink", "Internet"), T)
        self.assertIn("crossover", link(self.r, ("sw1", "FastEthernet0/24")).why)
        self.r.throw_away("c4", T)
        self.r.connect("crossover", ("sw1", "FastEthernet0/24"), ("uplink", "Internet"), T)
        self.assertTrue(link(self.r, ("sw1", "FastEthernet0/24")).up)

    def test_through_a_patch_panel(self):
        self.r.connect("straight", ("sw1", "FastEthernet0/1"), ("pp1", "Front 7"), T)
        self.r.connect("straight", ("pp1", "Back 7"), ("r1", "FastEthernet0/0"), T)
        l = link(self.r, ("r1", "FastEthernet0/0"))
        self.assertTrue(l.up, l.why)
        self.assertEqual(l.b, ("sw1", "FastEthernet0/1"))
        # Each pair once.
        self.assertEqual(sum(1 for x in self.r.links(LATER) if x.b is not None), 1)

    def test_two_rollovers_make_a_straight(self):
        self.r.connect("rollover", ("sw1", "FastEthernet0/1"), ("pp1", "Front 1"), T)
        self.assertIn("nothing's plugged into pp1 Back 1", link(self.r, ("sw1", "FastEthernet0/1")).why)
        self.r.connect("rollover", ("pp1", "Back 1"), ("r1", "FastEthernet0/0"), T)
        self.assertTrue(link(self.r, ("sw1", "FastEthernet0/1")).up)

    def test_rollover_to_a_console(self):
        self.r.connect("rollover", ("r1", "Aux"), ("sw1", "Console"), T)
        self.assertTrue(link(self.r, ("r1", "Aux")).up)

    def test_straight_to_a_console(self):
        self.r.connect("straight", ("r1", "Aux"), ("sw1", "Console"), T)
        self.assertIn("rollover", link(self.r, ("r1", "Aux")).why)

    def test_t1_to_the_demarc(self):
        self.r.connect("straight", ("demarc", "T1 1"), ("as1", "T1 0"), T)
        self.assertTrue(link(self.r, ("as1", "T1 0")).up)

    def test_a_routers_interface_is_shut_down_at_first(self):
        self.r.connect("straight", ("sw1", "FastEthernet0/2"), ("as1", "FastEthernet0"), T)
        self.assertIn("administratively down", link(self.r, ("as1", "FastEthernet0")).why)

    def test_10base_t_against_a_switch(self):
        self.r.configure(("as1", "Ethernet0"), T, shutdown=False)
        self.r.connect("straight", ("sw1", "FastEthernet0/2"), ("as1", "Ethernet0"), T)
        l = link(self.r, ("as1", "Ethernet0"))
        self.assertEqual((l.speed, l.duplex), (10, ("half", "half")))

    def test_duplex_mismatch(self):
        self.r.configure(("r1", "FastEthernet0/0"), T, speed=100, duplex="full")
        self.r.connect("straight", ("sw1", "FastEthernet0/1"), ("r1", "FastEthernet0/0"), T)
        l = link(self.r, ("sw1", "FastEthernet0/1"))
        self.assertEqual(l.duplex, ("half", "full"))
        self.assertIn("mismatch", l.describe())

    def test_unplugged_far_end(self):
        c = self.r.connect("straight", ("sw1", "FastEthernet0/1"), ("r1", "FastEthernet0/0"), T)
        self.r.unplug(c, 1, T)
        l = link(self.r, ("sw1", "FastEthernet0/1"))
        self.assertIsNone(l.b)
        self.assertIn("other end", l.why)

    def test_telephone_cord_in_an_ethernet_port(self):
        # It fits (an RJ11 plug in an RJ45 jack); it does nothing.
        self.r.connect("telephone", ("demarc", "Line 1"), ("sw1", "FastEthernet0/3"), T)
        self.assertIn("telephone jack", link(self.r, ("demarc", "Line 1")).why)


class Power(unittest.TestCase):
    def setUp(self):
        self.r = built()
        self.r.connect("straight", ("demarc", "T1 1"), ("as1", "T1 0"), T)

    def test_boot(self):
        self.assertEqual(self.r.state("as1", T + 1), "booting")
        self.assertIn("booting", link(self.r, ("as1", "T1 0"), T + 1).why)
        self.assertEqual(self.r.state("as1", T + 95), "up")

    def test_switch_off_and_on(self):
        self.r.switch("as1", False, LATER)
        self.assertEqual(self.r.state("as1", LATER), "off")
        self.assertIn("off", link(self.r, ("as1", "T1 0")).why)
        self.r.switch("as1", True, LATER)
        self.assertEqual(self.r.state("as1", LATER + 1), "booting")

    def test_no_switch_on_a_catalyst(self):
        with self.assertRaises(RackError):
            self.r.switch("sw1", False, LATER)

    def test_pulling_the_cord(self):
        self.r.unplug("c3", 1, LATER)
        self.assertEqual(self.r.state("as1", LATER), "off")
        self.r.plug("c3", 1, ("pdu1", "Outlet 8"), LATER + 10)
        self.assertEqual(self.r.state("as1", LATER + 10), "booting")


class Changes(unittest.TestCase):
    def setUp(self):
        self.r = built()

    def test_in_the_way(self):
        with self.assertRaises(RackError) as e:
            self.r.add("as5300", "A", 38, T)
        self.assertIn("in the way", str(e.exception))

    def test_off_the_top(self):
        with self.assertRaises(RackError):
            self.r.add("as5300", "A", 42, T)

    def test_busy_port(self):
        with self.assertRaises(RackError):
            self.r.connect("straight", ("pdu1", "Outlet 1"), ("sw1", "FastEthernet0/1"), T)

    def test_plug_doesnt_fit(self):
        with self.assertRaises(RackError):
            self.r.connect("straight", ("demarc", "Line 1"), ("sw1", "FastEthernet0/1"), T)

    def test_remove_with_cables(self):
        with self.assertRaises(RackError) as e:
            self.r.remove("sw1", T)
        self.assertIn("Power", str(e.exception))
        self.r.throw_away("c1", T)
        self.r.remove("sw1", T)
        self.assertNotIn("sw1", self.r.devices)

    def test_fixed_devices_stay(self):
        with self.assertRaises(RackError):
            self.r.remove("demarc", T)

    def test_abbreviations(self):
        self.assertEqual(self.r.end("SW1:fa0/12"), ("sw1", "FastEthernet0/12"))
        self.assertEqual(self.r.end("as1:t1 3"), ("as1", "T1 3"))
        self.assertEqual(self.r.end("pp1:back 4"), ("pp1", "Back 4"))
        with self.assertRaises(RackError):
            self.r.end("sw1:fa0/25")

    def test_command_line(self):
        out = command(self.r, ["connect", "crossover", "sw1:fa0/24", "uplink:internet"], LATER)
        self.assertEqual(out, "Cable c4.")
        self.assertIn("sw1 FastEthernet0/24 <-> uplink Internet: up, 100 Mb/s, full duplex", command(self.r, ["show"], LATER))
        with self.assertRaises(RackError):
            command(self.r, ["power", "sw1", "sideways"], LATER)

    def test_saved_and_loaded(self):
        self.r.connect("crossover", ("sw1", "FastEthernet0/24"), ("uplink", "Internet"), T)
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "rack.json")
            self.r.save(path)
            again = Rack.load(path)
        self.assertEqual(again.data(), self.r.data())
        self.assertTrue(again.link_from(("uplink", "Internet"), LATER).up)



class Racks(unittest.TestCase):
    def test_new_and_remove(self):
        r = Rack()
        self.assertEqual(command(r, ["new-rack", "B", "24"], T), "Rack B.")
        self.assertEqual(r.racks, {"A": 42, "B": 24})
        for args, why in ((["new-rack", "b"], "There's a rack b already."),
                          (["new-rack", "C", "50"], "A rack has 4 to 42 units."),
                          (["new-rack", "no way"], "A rack's name is letters and digits (8 at most).")):
            with self.assertRaises(RackError) as e:
                command(r, args, T)
            self.assertEqual(str(e.exception), why)
        command(r, ["add", "c2620", "B", "24"], T)
        with self.assertRaises(RackError) as e:
            command(r, ["remove-rack", "B"], T)
        self.assertEqual(str(e.exception), "Rack B isn't empty.")
        command(r, ["remove", "r1"], T)
        command(r, ["remove-rack", "B"], T)
        with self.assertRaises(RackError) as e:
            command(r, ["remove-rack", "A"], T)
        self.assertEqual(str(e.exception), "Rack A is the only one.")

if __name__ == "__main__":
    unittest.main()
