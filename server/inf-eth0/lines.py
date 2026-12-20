"""Serial lines: a device's console port (con 0), and connections put
through to one.

A console port is a line of RS-232 at the speed its device's `line con 0`
says (9600 by default), whatever is on the far end of its cable: a
terminal server's line (a rollover cable), or inf-eth0's `connect`, which
is a laptop plugged in at the rack. What the device prints goes to them
all; what comes from them is heard by the device, garbled where the two
ends' speeds differ, as a UART at the wrong rate hears it. The exec on a
console belongs to the line, not to whoever is connected: it stays logged
in when they go, until its exec-timeout, and the next one to connect is
in it. It starts when RETURN is pressed, and when the device is booting
nothing hears what's typed; while it boots, its console shows how
(boot.py).

A connection is Telnet's (a vty session's, or a terminal server's reverse
Telnet): the device echoes, so the connection is told it does (WILL ECHO,
WILL SUPPRESS-GO-AHEAD), and Ctrl+^ then x (IOS's escape) leaves it.
"""

import asyncio
import random

import boot
import ios

SPEEDS = (300, 600, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200)
DEFAULT_SPEED = 9600
# Ctrl+^ (Ctrl+Shift+6), then x: back to where the connection was made.
ESCAPE = 0x1E
# What a line holds for an exec that hasn't read it yet.
INPUT_MAX = 4096

AVAILABLE = "\r\n%s con0 is now available\r\n\r\n\r\n\r\n\r\n\r\nPress RETURN to get started.\r\n"
NO_PASSWORD = "\r\nPassword required, but none set\r\n"

IAC, WILL, WONT, DO, DONT, SB, SE = 255, 251, 252, 253, 254, 250, 240
ECHO, SGA = 1, 3

_garbles = {}


def garble(data: bytes, sent: int, heard: int) -> bytes:
    """`data`, sent at `sent` bits per second, as a UART set to `heard`
    hears it: the same where they agree; otherwise framing errors, as
    junk, fewer characters where it's slower and more where it's faster."""
    if sent == heard or not data:
        return data
    key = (sent, heard)
    table = _garbles.get(key)
    if table is None:
        rng = random.Random(sent * 1000003 + heard)
        junk = list(range(0x80, 0x100)) + [0x00, 0x0F, 0x1C, 0x3F, 0x7E, 0x7F, 0xF8, 0xFE]
        table = _garbles[key] = bytes(rng.choice(junk) for _ in range(256))
    out = bytearray()
    if heard < sent:
        step = max(2, round(sent / heard))
        for i in range(0, len(data), step):
            out.append(table[data[i]])
    else:
        n = min(4, max(2, round(heard / sent)))
        for b in data:
            out.append(table[b])
            out.extend(table[(b + k * 37) & 0xFF] for k in range(1, n) if (b + k) % 3)
    return bytes(out)


class Wire:
    """The exec's end of a console line: what it reads (what's heard) and
    writes (what the device prints), as a Telnet session's reader and
    writer would be."""

    def __init__(self, line):
        self.line = line
        self.buf = bytearray()
        self.ready = asyncio.Event()
        self.closed = False

    async def read(self, n: int) -> bytes:
        while not self.buf and not self.closed:
            self.ready.clear()
            await self.ready.wait()
        data = bytes(self.buf[:n])
        del self.buf[:n]
        return data

    def put(self, data: bytes) -> None:
        if len(self.buf) + len(data) <= INPUT_MAX:
            self.buf += data
        self.ready.set()

    def write(self, data: bytes) -> None:
        if not self.closed:
            self.line.send(data)

    async def drain(self) -> None:
        pass

    def is_closing(self) -> bool:
        return self.closed

    def close(self) -> None:
        self.closed = True
        self.ready.set()

    def get_extra_info(self, key, default=None):
        return ("console",) if key == "peername" else default


class ConsoleSession(ios.Session):
    """The exec on a console: it echoes what it's sent (but passwords), as
    there's no Telnet to do that."""

    console_line = True

    def __init__(self, console, wire):
        super().__init__(console, wire, wire, "console", 0, -1)
        self.echo = True

    def where(self):
        return " on console"

    def raw(self, data: bytes) -> None:
        self.writer.write(data)

    def feed(self, data: bytes) -> None:
        for b in data:
            self.char(b)

    def char(self, b: int) -> None:
        if b == 13 or (b == 10 and not self.cr):
            self.raw(b"\r\n")
        elif self.echo:
            if b in (8, 127):
                if self.cur:
                    self.raw(b"\b \b")
            elif b == 0x1A:
                self.raw(b"^Z\r\n")
            elif b >= 32 and len(self.cur) < ios.LINE_MAX:
                self.raw(bytes([b]))
        super().char(b)

    async def read_line(self, prompt: str, echo: bool = True, timeout=None) -> str:
        self.write(prompt)
        self.echo = echo
        try:
            return await asyncio.wait_for(self.next_line(), timeout)
        finally:
            self.echo = True

    async def run(self) -> None:
        cfg = self.config
        self.out()
        if cfg.motd:
            self.out(cfg.motd)
            self.out()
        login = cfg.con_login
        if login == "line" and not cfg.con_password:
            self.write(NO_PASSWORD)
            return
        if login:
            self.out("User Access Verification")
            self.out()
            if login == "local":
                account = await asyncio.wait_for(self.login(), ios.LOGIN_DEADLINE)
                if account is None:
                    return
                self.priv = 15 if account.priv >= 15 else 1
            elif not await asyncio.wait_for(self.line_login(), ios.LOGIN_DEADLINE):
                return
        while not self.closed:
            line = await self.read_line(self.prompt(), timeout=cfg.con_timeout or None)
            await self.execute(line)

    async def line_login(self) -> bool:
        """`login` (the line's password, no user name)."""
        for _ in range(3):
            p = await self.read_line("Password: ", False, ios.LOGIN_WAIT)
            if await ios.blocking(ios.check_password, self.config.con_password, p):
                return True
        self.out("% Bad passwords")
        return False


class ConsoleLine:
    """A device's console port: `device` is its behaviour (isp.py's)."""

    def __init__(self, device):
        self.device = device
        # Connections at the rack (inf-eth0's connect): each heard(bytes),
        # at its speed.
        self.taps = []
        self.session = None
        self.wire = None
        self.task = None
        # The power-on (the rack's `since`) the boot shown is of, and how
        # far it's got.
        self.boot_since = None
        self.boot_script = []
        self.boot_at = 0

    @property
    def speed(self) -> int:
        con = self.device.console
        return con.config.con_speed if con is not None else DEFAULT_SPEED

    @property
    def port(self):
        return (self.device.id, "Console")

    # ---- what the device prints

    def send(self, data: bytes) -> None:
        """Out of the port: to whoever is connected at the rack, and down
        the cable to the far end's line."""
        for t in list(self.taps):
            t.heard(garble(data, self.speed, t.speed))
        isp = self.device.isp
        link = isp.rack.link_from(self.port, isp.clock())
        if link is not None and link.up and link.b is not None:
            far = isp.net.behaviour(link.b[0])
            hear = getattr(far, "serial_heard", None)
            if hear is not None:
                hear(link.b[1], data, self.speed)

    def write(self, text: str) -> None:
        self.send(text.replace("\r\n", "\n").replace("\n", "\r\n").encode("utf-8", "replace"))

    def log(self, entry: str) -> None:
        """A message of its log, as its console shows it (logging console)."""
        if self.device.up:
            self.write("\n%s\n" % entry)

    # ---- what it hears

    def heard(self, data: bytes, speed: int) -> None:
        """`data` came in at the port, sent at `speed`."""
        data = garble(data, speed, self.speed)
        if not self.device.up or self.device.console is None:
            return  # booting, or off: nothing's listening
        if self.session is not None:
            self.wire.put(data)
            return
        for i, b in enumerate(data):
            if b in (10, 13):
                self.start(data[i + 1 :].lstrip(b"\n"))
                return

    def start(self, rest: bytes = b"") -> None:
        """RETURN was pressed: an exec starts."""
        self.wire = Wire(self)
        self.session = ConsoleSession(self.device.console, self.wire)
        if rest:
            self.wire.put(rest)
        self.task = asyncio.ensure_future(self.run(self.session))

    async def run(self, s) -> None:
        try:
            await s.run()
        except (EOFError, asyncio.TimeoutError, ConnectionError, OSError):
            pass
        finally:
            if self.session is s:
                self.session = self.wire = self.task = None
                if s.user:
                    s.console.log("%%SYS-6-LOGOUT: User %s has exited tty session 0(console)", s.user)
                if self.device.up:
                    self.write(AVAILABLE % s.config.hostname)

    def end(self) -> None:
        """The exec ends (power's lost, or it's cleared), without a word."""
        s, task = self.session, self.task
        self.session = self.wire = self.task = None
        if s is not None:
            s.closed = True
            s.writer.close()
        if task is not None:
            task.cancel()

    def clear(self) -> None:
        """`clear line 0`: the exec ends, and says so."""
        s = self.session
        if s is None:
            return
        self.end()
        self.write(AVAILABLE % s.config.hostname)

    # ---- booting

    def tick(self, now: float) -> None:
        """What its boot has printed by `now`."""
        rack = self.device.isp.rack
        d = rack.devices.get(self.device.id)
        since = d["since"] if d is not None else None
        if since is None:
            self.boot_since = None
            return
        if since != self.boot_since:
            self.boot_since = since
            self.boot_at = 0
            self.boot_script = boot.script(self.device.id, rack.model(self.device.id))
        t = (now - since) / max(1, rack.model(self.device.id).boot)
        while self.boot_at < len(self.boot_script) and self.boot_script[self.boot_at][0] <= t:
            self.send(self.boot_script[self.boot_at][1].encode())
            self.boot_at += 1


class Terminal:
    """A Telnet connection's end of a serial line, while it's put through:
    shown what the line sends while it's in the foreground (`live`), and
    holding a little of it while it's suspended. `name` and `address` are
    what it was opened to; `owned`, whether ending it closes the connection
    (a reverse Telnet's) rather than going back to a prompt."""

    def __init__(self, writer, speed: int = DEFAULT_SPEED, name: str = "", address: str = "", owned: bool = False):
        self.writer = writer
        self.speed = speed
        self.name = name
        self.address = address
        self.owned = owned
        self.live = True
        self.buf = bytearray()
        self.closed = False
        self.ended = asyncio.Event()

    def heard(self, data: bytes) -> None:
        if self.closed:
            return
        if not self.live:
            self.buf += data[: max(0, INPUT_MAX - len(self.buf))]
        elif not self.writer.is_closing():
            self.writer.write(data.replace(b"\xff", b"\xff\xff"))

    def close(self) -> None:
        """The line's end closes it (clear line, power lost)."""
        if self.closed:
            return
        self.closed = True
        self.ended.set()
        if self.owned:
            self.writer.close()
        elif self.live and not self.writer.is_closing():
            self.writer.write(b"\r\n[Connection to %s closed by foreign host]\r\n" % self.name.encode())


async def relay(reader, writer, term, send, escape: bool = True) -> str:
    """Puts a Telnet connection through to a serial line, `term` its end,
    until it's escaped (Ctrl+^ x, if `escape`: "escape"), the line's end
    closes it ("closed") or the connection ends ("eof"). `send(bytes)`
    puts what's typed on the line."""
    writer.write(bytes([IAC, WILL, ECHO, IAC, WILL, SGA]))
    term.writer = writer
    if term.buf:
        writer.write(bytes(term.buf).replace(b"\xff", b"\xff\xff"))
        term.buf.clear()
    term.live = True
    state, esc = "data", False
    try:
        while True:
            if term.closed:
                return "closed"
            reading = asyncio.ensure_future(reader.read(1024))
            ending = asyncio.ensure_future(term.ended.wait())
            try:
                await asyncio.wait({reading, ending}, return_when=asyncio.FIRST_COMPLETED)
            finally:
                ending.cancel()
                if not reading.done():
                    reading.cancel()
                    await asyncio.gather(reading, return_exceptions=True)
            if term.closed:
                return "closed"
            data = reading.result()
            if not data:
                return "eof"
            out = bytearray()
            for b in data:
                if state == "iac":
                    state = "opt" if b in (WILL, WONT, DO, DONT) else "sb" if b == SB else "data"
                    if b != IAC:
                        continue
                elif state == "opt":
                    state = "data"
                    continue
                elif state == "sb":
                    state = "sb-iac" if b == IAC else "sb"
                    continue
                elif state == "sb-iac":
                    state = "data" if b == SE else "sb"
                    continue
                elif b == IAC:
                    state = "iac"
                    continue
                if esc:
                    esc = False
                    if b in (ord("x"), ord("X")):
                        if out:
                            send(bytes(out))
                        return "escape"
                    out.append(ESCAPE)
                if b == ESCAPE and escape:
                    esc = True
                else:
                    out.append(b)
            if out:
                send(bytes(out))
    finally:
        term.live = False
        if not writer.is_closing():
            writer.write(bytes([IAC, WONT, ECHO, IAC, WONT, SGA]))
