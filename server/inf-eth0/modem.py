"""Modems (DESIGN.md, The ISP): the telephone line a call comes in on, how
an access server's modem and the caller's train on it (the phases, the
time they take and the rates they settle at), and the pace a connection's
bytes then go at.

A line is what the telephone company gives a call: its signal-to-noise
ratio, and whether there's one analog-to-digital conversion on the way
(the caller's loop to the digital network: what V.90 needs; an extra one,
a pair gain or an old exchange, leaves V.34) and robbed-bit signalling,
which takes V.90's top rates away. Lines aren't faulty: each is as good as
its draw, and the modems make the most of it.

The access server's modems are MICA's (V.90, V.34, V.32bis); the caller's
is what it says it is. Rates are what the protocols have: V.90's
downstream 28000 to 53333 (the FCC's limit on power) in steps of 4000/3,
upstream V.34's; V.34's 2400 to 33600 in steps of 2400; V.32bis's to
14400. Error correction is V.42 (LAPM), compression V.42bis, which isn't
modelled (what's carried goes at the line's rate).
"""

import random

V90_RATES = [round(28000 + k * 4000 / 3) for k in range(20)]
V34_RATES = list(range(2400, 33601, 2400))
V32_RATES = [4800, 7200, 9600, 12000, 14400]
# What a caller's modem can be, best first.
CALLER_MODEMS = ("V.90", "V.34", "V.32bis")
# A modem's own delay, each way (its DSP, LAPM's frames): s.
LATENCY = 0.06
# What may wait to go on a connection, each way (bytes): IOS's hold queue,
# the modem's buffer.
QUEUE_BYTES = 16 * 1024
# An account that's let off its modem's rate (`username NAME full-speed`):
# bits a second each way, and what may wait then.
FULL_SPEED = 100_000_000
FULL_QUEUE = 1 << 20
# What a frame costs beyond its IP packet on the line (PPP's and LAPM's
# headers, flags and checks), for the Ethernet header it comes with.
OVERHEAD = 10 - 14


class Line:
    def __init__(self, snr: float, digital: bool, rbs: int):
        self.snr = snr
        self.digital = digital
        self.rbs = rbs

    def __repr__(self):
        return "Line(snr=%.1f dB, %s, rbs %d)" % (self.snr, "digital" if self.digital else "analog", self.rbs)


def random_line(rng: random.Random) -> Line:
    snr = min(44.0, max(24.0, rng.gauss(37.0, 2.5)))
    return Line(snr, rng.random() < 0.88, 1 if rng.random() < 0.35 else 0)


def best(rates, limit):
    fit = [r for r in rates if r <= limit]
    return fit[-1] if fit else None


def v34_rate(snr: float):
    """V.34's rate at `snr`: 33600 takes 38 dB, each step down 1.7 less."""
    return best(V34_RATES, (snr - 14.0) * 1400)


def v90_rate(snr: float, rbs: int):
    k = int((snr - 25.0) * 1.4) - 2 * rbs
    return V90_RATES[max(0, min(len(V90_RATES) - 1, k))]


class Training:
    """What a training came to: the modulation, the rates (rx: what the
    caller receives, the server's modem's Tx; tx: what it sends), and the
    phases it went through, (state, seconds)."""

    def __init__(self, modulation, rx, tx, phases):
        self.modulation = modulation
        self.rx = rx
        self.tx = tx
        self.phases = phases

    @property
    def seconds(self) -> float:
        return sum(s for _, s in self.phases)


def train(line: Line, caller: str, rng: random.Random) -> Training:
    """How the access server's modem and a `caller` modem train on `line`.
    The phases are V.34's and V.90's (V.8's negotiation, line probing,
    the equalizers' and echo cancellers' training, the final one) and
    V.42's, after the ring; V.32bis's are its own."""

    def j(s):
        return round(s * rng.uniform(0.85, 1.15), 2)

    ring = ("ring", j(0.8))
    lapm = ("lapm", j(0.4))
    if caller == "V.32bis":
        rx = tx = best(V32_RATES, (line.snr - 6.0) * 600) or 4800
        return Training("V.32bis", rx, tx, [ring, ("v8", j(2.4)), ("train", j(4.2)), lapm])
    tx = v34_rate(line.snr - 1.5) or 2400
    if caller == "V.90" and line.digital:
        rx = v90_rate(line.snr, line.rbs)
        tx = min(tx, 33600)
        phases = [ring, ("v8", j(2.6)), ("probing", j(2.1)), ("train", j(4.0)), ("final", j(1.6)), lapm]
        return Training("V.90", rx, tx, phases)
    rx = v34_rate(line.snr) or 2400
    phases = [ring, ("v8", j(2.6)), ("probing", j(2.0)), ("train", j(2.8)), ("final", j(1.2)), lapm]
    return Training("V.34", rx, tx, phases)


class Pipe:
    """One way of a connection: frames go no faster than `rate()` bits a
    second, each after those before it, and arrive `latency` after they
    start; one that would wait behind more than `queue` bytes is dropped.
    `deliver(frame)` is where they arrive; `loop` has time() and call_at().
    Paced off, frames go at once (as tests want)."""

    def __init__(self, loop, rate, deliver, latency=LATENCY, queue=QUEUE_BYTES, paced=True):
        self.loop = loop
        self.rate = rate
        self.deliver = deliver
        self.latency = latency
        self.queue = queue
        self.paced = paced
        self.free_at = 0.0
        self.open = True

    def send(self, frame: bytes) -> bool:
        """Whether `frame` was taken (False: the queue's full)."""
        if not self.open:
            return False
        if not self.paced:
            self.deliver(frame)
            return True
        now = self.loop.time()
        rate = max(1, self.rate())
        start = max(now, self.free_at)
        if (start - now) * rate / 8 > self.queue:
            return False
        self.free_at = start + max(1, len(frame) + OVERHEAD) * 8 / rate
        at = start + self.latency
        if at <= now:
            self.deliver(frame)
        else:
            self.loop.call_at(at, self.arrive, frame)
        return True

    def arrive(self, frame: bytes) -> None:
        if self.open:
            self.deliver(frame)

    def close(self) -> None:
        self.open = False
