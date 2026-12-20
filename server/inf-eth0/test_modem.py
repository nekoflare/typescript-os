"""Tests of the modems' training and pacing (modem.py): python3 -m unittest test_modem"""

import random
import statistics
import unittest

import modem
from modem import Line, Pipe, train


class TrainingTest(unittest.TestCase):
    def test_rates_are_the_protocols(self):
        rng = random.Random(1)
        for _ in range(500):
            line = modem.random_line(rng)
            for caller in modem.CALLER_MODEMS:
                t = train(line, caller, rng)
                if t.modulation == "V.90":
                    self.assertIn(t.rx, modem.V90_RATES)
                    self.assertIn(t.tx, modem.V34_RATES)
                    self.assertLessEqual(t.rx, 53333)
                elif t.modulation == "V.34":
                    self.assertIn(t.rx, modem.V34_RATES)
                    self.assertIn(t.tx, modem.V34_RATES)
                else:
                    self.assertIn(t.rx, modem.V32_RATES)

    def test_what_callers_get(self):
        """Most V.90 calls connect in the 40s and low 50s, some at V.34."""
        rng = random.Random(2)
        got = [train(modem.random_line(rng), "V.90", rng) for _ in range(2000)]
        v90 = [t.rx for t in got if t.modulation == "V.90"]
        self.assertTrue(0.8 < len(v90) / len(got) < 0.95)
        self.assertTrue(44000 <= statistics.median(v90) <= 50667, statistics.median(v90))
        v34 = [t.rx for t in got if t.modulation == "V.34"]
        self.assertTrue(26400 <= statistics.median(v34) <= 33600)

    def test_a_v34_modem_never_does_v90(self):
        t = train(Line(40, True, 0), "V.34", random.Random(3))
        self.assertEqual((t.modulation, t.rx), ("V.34", 33600))

    def test_no_digital_path_is_v34(self):
        self.assertEqual(train(Line(40, False, 0), "V.90", random.Random(4)).modulation, "V.34")

    def test_robbed_bits_cost(self):
        clean = train(Line(37, True, 0), "V.90", random.Random(5)).rx
        robbed = train(Line(37, True, 1), "V.90", random.Random(5)).rx
        self.assertLess(robbed, clean)

    def test_time_it_takes(self):
        rng = random.Random(6)
        v90 = train(Line(37, True, 0), "V.90", rng)
        self.assertTrue(9 < v90.seconds < 14, v90.seconds)
        self.assertEqual([s for s, _ in v90.phases], ["ring", "v8", "probing", "train", "final", "lapm"])


class FakeLoop:
    def __init__(self):
        self.now = 100.0
        self.timers = []

    def time(self):
        return self.now

    def call_at(self, when, fn, *args):
        self.timers.append((when, fn, args))

    def run_until(self, t):
        self.now = t
        due = sorted((x for x in self.timers if x[0] <= t), key=lambda x: x[0])
        self.timers = [x for x in self.timers if x[0] > t]
        for _, fn, args in due:
            fn(*args)


class PipeTest(unittest.TestCase):
    def test_paced_at_the_rate(self):
        loop, got = FakeLoop(), []
        p = Pipe(loop, lambda: 8000, lambda f: got.append((loop.now, f)), latency=0.05, queue=10_000)
        frame = bytes(1014)  # 1000 bytes and Ethernet's header: 1010 on the line
        for _ in range(3):
            self.assertTrue(p.send(frame))
        self.assertEqual(sorted(round(w, 3) for w, _, _ in loop.timers), [100.05, 101.06, 102.07])
        loop.run_until(101.5)
        self.assertEqual(len(got), 2)

    def test_full_queue_drops(self):
        loop = FakeLoop()
        p = Pipe(loop, lambda: 8000, lambda f: None, latency=0, queue=2100)
        sent = [p.send(bytes(1014)) for _ in range(5)]
        self.assertEqual(sent, [True, True, True, False, False])

    def test_unpaced_and_closed(self):
        got = []
        p = Pipe(FakeLoop(), lambda: 8000, got.append, paced=False)
        p.send(b"x")
        p.close()
        self.assertFalse(p.send(b"y"))
        self.assertEqual(got, [b"x"])
