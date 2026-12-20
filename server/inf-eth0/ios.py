"""IOS's kind of configuration and console, for whatever has one: the
telephone company's own (inf-eth0), and each device of the rack's.

A configuration is IOS's kind of text: the running configuration is in
memory, `write memory` puts it in the startup configuration (a file), and
that's read back by replaying it, a command at a time, as a router does.
What's in a configuration, how it's written out, and its commands are
the device's (devices.py; console.py, inf-eth0's as it was); what's here
is what they all have: commands matched as IOS matches them (abbreviated
as far as they're unambiguous, `?` for help, a submode left by a global
command), the console's Telnet (RFC 854) and its logins, and the commands
every IOS has (enable, show running-config, write memory, hostname,
username, banner motd, line vty, ...).

Nothing typed is trusted: lines are bounded, values checked, logins slowed
and, after too many failures from one address, refused for a while.
"""

import asyncio
import base64
import collections
import hashlib
import hmac
import ipaddress
import logging
import os
import platform
import re
import secrets
import time

log = logging.getLogger("inf-eth0")

import time

log = logging.getLogger("inf-eth0")

ITERATIONS = 200_000
VTYS = 8
VERSION = "1.0(1)"
# Login: tries a connection has, how long each takes at most (s), how long
# the whole of it may take (s), and how many failures from one address in
# BLOCK_WINDOW (s) close it to logins (the enable secret's count too).
LOGIN_TRIES = 3
LOGIN_WAIT = 30
LOGIN_DEADLINE = 60
BLOCK_FAILURES = 5
BLOCK_WINDOW = 300
# Vtys one address may hold before it has logged in; the last vty is kept
# for the server's own loopback, so callers can't take every line.
PENDING_PER_PEER = 2
# What a line and the lines not yet taken can be.
LINE_MAX = 512
LINES_MAX = 256
USERS_MAX = 1000
CONFIG_MAX = 1 << 20
# The console's idle sessions end (s; 0: never).
EXEC_TIMEOUT = 600

# ------------------------------------------------------------ secrets


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, ITERATIONS)
    return "pbkdf2-sha256$%d$%s$%s" % (
        ITERATIONS,
        base64.b64encode(salt).decode(),
        base64.b64encode(dk).decode(),
    )


def parse_hash(h: str):
    """A hash of ours' (iterations, salt, key), or None."""
    try:
        kind, it, salt, dk = h.split("$")
        it = int(it)
        salt = base64.b64decode(salt, validate=True)
        dk = base64.b64decode(dk, validate=True)
    except ValueError:
        return None
    if kind != "pbkdf2-sha256" or not 10_000 <= it <= 2_000_000:
        return None
    if not 8 <= len(salt) <= 64 or len(dk) != 32:
        return None
    return it, salt, dk


def check_password(h, password: str) -> bool:
    p = parse_hash(h) if h else None
    if p is None:
        # As long as a wrong password takes.
        hashlib.pbkdf2_hmac("sha256", password.encode(), b"x" * 16, ITERATIONS)
        return False
    it, salt, dk = p
    got = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, it)
    return hmac.compare_digest(got, dk)


async def blocking(f, *args):
    return await asyncio.get_running_loop().run_in_executor(None, f, *args)


class Failures:
    """Failed logins by address: BLOCK_FAILURES of them in BLOCK_WINDOW
    close the address to logins for the rest of it."""

    def __init__(self):
        self.by_peer = {}

    def failed(self, peer: str) -> None:
        q = self.by_peer.setdefault(peer, collections.deque(maxlen=BLOCK_FAILURES))
        q.append(time.monotonic())
        if len(self.by_peer) > 4096:
            self.by_peer.pop(next(iter(self.by_peer)))

    def blocked(self, peer: str) -> bool:
        q = self.by_peer.get(peer)
        return (
            q is not None
            and len(q) >= BLOCK_FAILURES
            and time.monotonic() - q[0] < BLOCK_WINDOW
        )


def is_loopback(peer: str) -> bool:
    try:
        return ipaddress.ip_address(peer).is_loopback
    except ValueError:
        return False


# ------------------------------------------------------------ the configuration

HOSTNAME = re.compile(r"[A-Za-z]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$")
USERNAME = re.compile(r"[!-~]{1,64}$")


def printable(s: str, n: int) -> str:
    return "".join(ch for ch in s if ch.isprintable())[:n].strip()


# ------------------------------------------------------------ commands


class Cmd:
    """A command: its words (keywords, and WORD, LINE (the rest), [LINE]
    (the rest, or nothing), <LO-HI>, A.B.C.D for what's given), what does
    it, and the privilege it needs."""

    def __init__(self, pattern: str, fn, priv: int = 15, hidden: bool = False, arg: str = ""):
        self.words = pattern.split()
        self.fn = fn
        self.priv = priv
        self.hidden = hidden
        # What its WORD, LINE or the like is, for help.
        self.arg = arg


def is_keyword(w: str) -> bool:
    return w not in ("WORD", "LINE", "[LINE]", "A.B.C.D") and not w.startswith("<")


def fits(w: str, tok: str):
    """What `tok` is as the word `w` of a command: (its value,), or None."""
    if w == "WORD":
        return (tok,)
    if w.startswith("<"):
        lo, hi = (int(x) for x in w[1:-1].split("-"))
        if tok.isdigit() and len(tok) <= 10 and lo <= int(tok) <= hi:
            return (int(tok),)
        return None
    if w == "A.B.C.D":
        try:
            return (ipaddress.IPv4Address(tok),)
        except ValueError:
            return None
    return (w,) if w.lower().startswith(tok.lower()) else None


class Match:
    def __init__(self, cmd=None, args=(), error=None, pos=0):
        self.cmd, self.args, self.error, self.pos = cmd, list(args), error, pos


def tokens(line: str) -> list:
    return [(m.group(), m.start()) for m in re.finditer(r"\S+", line)]


def walk(cmds, toks, line):
    """The commands `toks` can begin, with what they gave, and those a
    LINE took the rest of; or an error (a Match)."""
    live = [(c, []) for c in cmds]
    done = []
    for i, (tok, pos) in enumerate(toks):
        step = []
        for c, args in live:
            if i >= len(c.words):
                continue
            w = c.words[i]
            if w in ("LINE", "[LINE]"):
                done.append((c, args + [line[pos:].rstrip()]))
                continue
            v = fits(w, tok)
            if v is not None:
                step.append((c, args if is_keyword(w) else args + [v[0]], w))
        kws = {w.lower() for _, _, w in step if is_keyword(w)}
        if tok.lower() in kws:
            step = [s for s in step if not is_keyword(s[2]) or s[2].lower() == tok.lower()]
        elif len(kws) > 1:
            return Match(error="ambiguous", pos=pos), done
        live = [(c, a) for c, a, _ in step]
        if not live:
            return (None if done else Match(error="invalid", pos=pos)), done
    return live, done


def match(cmds, toks, line) -> Match:
    live, done = walk(cmds, toks, line)
    if isinstance(live, Match):
        return live
    n = len(toks)
    for c, a in live or []:
        if len(c.words) == n:
            return Match(c, a)
        if len(c.words) == n + 1 and c.words[n] == "[LINE]":
            return Match(c, a + [""])
    if done:
        return Match(*done[0])
    return Match(error="incomplete")


HELP = {
    "banner": "Define a login banner",
    "banner motd": "Set Message of the Day banner",
    "bandwidth": "Set each call's bandwidth, each way (Kbit/sec)",
    "caller": "Dial-up callers",
    "clear": "Reset functions",
    "clear caller": "Hang up a user's calls",
    "clear line": "Reset a terminal line (a call: its Di number)",
    "clock": "Display the system clock",
    "configure": "Enter configuration mode",
    "copy": "Copy from one file to another",
    "default-router": "Default routers",
    "description": "Interface specific description",
    "dhcp": "Configure DHCP server and relay parameters",
    "dialer0": "Dialer interface (the callers')",
    "disable": "Turn off privileged commands",
    "dns-server": "DNS servers",
    "do": "To run exec commands in config mode",
    "enable": "Turn on privileged commands",
    "enable secret": "Assign the privileged level secret",
    "end": "Exit from configure mode",
    "exec-timeout": "Set the EXEC timeout",
    "ethernet0": "The server's own interface (its IPv4 address)",
    "inside": "Inside address translation",
    "nat": "NAT configuration commands",
    "nat64": "NAT64 configuration and status",
    "prefix": "NAT64 prefix (callers' IPv6 addresses)",
    "show ip nat translations": "Translation entries",
    "source": "Source address translation",
    "static": "Static NAT mappings",
    "stateful": "The /96 callers' addresses are in",
    "statistics": "NAT64 counters",
    "tcp": "Transmission Control Protocol",
    "translations": "Translation entries",
    "udp": "User Datagram Protocol",
    "hostname": "Set system's network name",
    "interface": "Select an interface to configure",
    "interfaces": "Interface status and configuration",
    "ip": "IP information",
    "ip address": "Set the IP address of an interface",
    "ip dhcp pool": "Configure DHCP address pools",
    "binding": "DHCP address bindings",
    "brief": "Brief summary of IP status and configuration",
    "lease": "Address lease time",
    "line": "Configure a terminal line",
    "local": "Local password checking",
    "logging": "Show the contents of logging buffers",
    "login": "Enable password checking",
    "logout": "Exit from the EXEC",
    "max-calls": "Limit the calls on this interface",
    "max-calls per-user": "Limit each user's calls",
    "memory": "Write to NV memory",
    "network": "Network number and mask",
    "no": "Negate a command or set its defaults",
    "pool": "Configure DHCP address pools",
    "quit": "Exit from the EXEC",
    "quota": "Users' limits and what they've used",
    "clear quota": "Start a user's quota again",
    "running-config": "Current operating configuration",
    "secret": "Specify the secret",
    "show": "Show running system information",
    "shutdown": "Shutdown the selected interface",
    "startup-config": "Contents of startup configuration",
    "terminal": "Configure from the terminal",
    "transport": "Define transport protocols for line",
    "user": "A user's calls",
    "username": "Establish User Name Authentication",
    "users": "Display information about terminal lines",
    "version": "System hardware and software status",
    "vty": "Virtual terminal",
    "write": "Write running configuration to memory or terminal",
    "write terminal": "Write to terminal",
}

MODES = {
    "config": "(config)",
    "config-if": "(config-if)",
    "config-dhcp": "(dhcp-config)",
    "config-line": "(config-line)",
}


def hms(s: float) -> str:
    s = int(max(0, s))
    return "%02d:%02d:%02d" % (s // 3600, s // 60 % 60, s % 60)


def dotted_mac(mac: bytes) -> str:
    h = mac.hex()
    return "%s.%s.%s" % (h[0:4], h[4:8], h[8:12])


def plural(n: int, word: str) -> str:
    return "%d %s%s" % (n, word, "" if n == 1 else "s")


class Shell:
    """What runs commands: a console session, or the startup configuration's replay."""

    def __init__(self, console):
        self.console = console
        self.mode = "exec"
        self.priv = 1
        self.user = ""
        self.closed = False

    @property
    def config(self):
        return self.console.config

    @property
    def server(self):
        return self.console.server

    @property
    def device(self):
        return self.console.device

    def out(self, text: str = "") -> None:
        raise NotImplementedError

    def prompt(self) -> str:
        if self.mode == "exec":
            return self.config.hostname + ("#" if self.priv >= 15 else ">")
        return self.config.hostname + self.console.modes[self.mode] + "#"

    async def ask(self, prompt: str, echo: bool = True):
        return None

    def allowed(self, mode):
        return [c for c in self.console.tables[mode] if c.priv <= self.priv]

    async def execute(self, line: str) -> None:
        if line == "\x1a":
            line = "end"
        indent = len(line) - len(line.lstrip())
        line = line.strip()
        fallback = getattr(self.console, "exec_fallback", None) if self.mode == "exec" else None
        if not line and fallback is not None and await fallback(self, line):
            return
        if not line or line.startswith("!"):
            return
        if line.endswith("?"):
            return self.help(line[:-1])
        toks = tokens(line)
        m = match(self.allowed(self.mode), toks, line)
        if m.cmd is None and self.mode not in ("exec", "config"):
            # A global command leaves the submode, as IOS's do.
            g = match(self.allowed("config"), toks, line)
            if g.cmd is not None:
                self.mode = "config"
                m = g
        if m.cmd is None and fallback is not None and await fallback(self, line):
            return
        if m.cmd is None:
            return self.error(m, line, indent)
        await m.cmd.fn(self, *m.args)

    def error(self, m: Match, line: str, indent: int) -> None:
        if m.error == "ambiguous":
            self.out('%% Ambiguous command:  "%s"' % line)
        elif m.error == "incomplete":
            self.out("% Incomplete command.")
            self.out()
        elif self.mode == "exec" and m.pos == 0:
            self.out("% Unknown command or computer name, or unable to find computer address")
        else:
            self.out(" " * (len(self.prompt()) + indent + m.pos) + "^")
            self.out("% Invalid input detected at '^' marker.")
            self.out()

    def help(self, text: str) -> None:
        partial = text != "" and not text[-1].isspace()
        toks = tokens(text)
        last = toks.pop()[0] if partial else None
        cmds = [c for c in self.allowed(self.mode) if not c.hidden]
        live, done = walk(cmds, toks, text)
        if isinstance(live, Match) or live is None:
            self.out("% Unrecognized command")
            return
        i = len(toks)
        seen, words, cr = set(), [], bool(done)
        for c, _ in live:
            if i == len(c.words):
                cr = True
                continue
            w = c.words[i]
            if partial:
                if is_keyword(w) and w.lower().startswith(last.lower()) and w not in seen:
                    seen.add(w)
                    words.append(w)
                continue
            if w == "[LINE]":
                cr = True
                w = "LINE"
            if w not in seen:
                seen.add(w)
                path = " ".join(x.lower() for x in c.words[: i + 1] if is_keyword(x))
                if w == "exit":
                    h = "Exit from the EXEC" if self.mode == "exec" else "Exit from the current mode"
                elif not is_keyword(w) and c.arg:
                    h = c.arg
                else:
                    h = self.console.help.get(path, self.console.help.get(w.lower(), ""))
                words.append((w, h))
        if partial:
            if not words:
                self.out("% Unrecognized command")
            else:
                self.out("  ".join(sorted(words)))
            return
        width = max([len(w) for w, _ in words] + [4])
        for w, h in sorted(words, key=lambda x: (not is_keyword(x[0]), x[0])):
            self.out("  %-*s  %s" % (width, w, h))
        if cr:
            self.out("  <cr>")
        self.out()

    def configured(self) -> None:
        self.console.dirty = True

    def left_config(self) -> None:
        self.console.log("%%SYS-5-CONFIG_I: Configured from console by %s%s", self.user, self.where())

    def where(self) -> str:
        return ""


class Replay(Shell):
    """The startup configuration's, read back: what it says is wrong is logged."""

    def __init__(self, console, path):
        super().__init__(console)
        self.mode = "config"
        self.priv = 15
        self.user = "startup-config"
        self.path = path
        self.n = 0
        self.errors = []

    def out(self, text=""):
        if text.startswith("%"):
            self.errors.append(text)

    def error(self, m, line, indent):
        self.errors.append("%s: %s" % (m.error or "invalid", line))

    def left_config(self):
        pass


IAC, DONT, DO, WONT, WILL, SB, SE = 255, 254, 253, 252, 251, 250, 240
ECHO = 1


class Session(Shell):
    """A Telnet connection to the console: a vty line."""

    def __init__(self, console, reader, writer, peer: str, port: int, vty: int):
        super().__init__(console)
        self.reader, self.writer = reader, writer
        self.peer, self.port, self.vty = peer, port, vty
        self.since = self.active = time.monotonic()
        self.lines = collections.deque()
        self.cur = bytearray()
        self.cr = False
        self.tstate = "data"
        self.verb = 0
        self.refused = set()
        self.own = True

    def where(self):
        return " on vty%d (%s)" % (self.vty, self.peer)

    def write(self, text: str) -> None:
        if self.closed or self.writer.is_closing():
            return
        text = text.replace("\r\n", "\n").replace("\n", "\r\n")
        self.writer.write(text.encode("utf-8", "replace"))

    def out(self, text: str = "") -> None:
        self.write(text + "\n")

    def close(self) -> None:
        self.closed = True
        for f in getattr(self, "cleanups", ()):
            f()
        self.cleanups = []
        if not self.own:
            return  # a connection borrowed (connect): its owner's to close
        try:
            self.writer.close()
        except Exception:
            pass

    # ---- Telnet

    def feed(self, data: bytes) -> None:
        for b in data:
            st = self.tstate
            if st == "data":
                if b == IAC:
                    self.tstate = "iac"
                else:
                    self.char(b)
            elif st == "iac":
                if b == IAC:
                    self.char(b)
                    self.tstate = "data"
                elif b in (WILL, WONT, DO, DONT):
                    self.verb = b
                    self.tstate = "opt"
                elif b == SB:
                    self.tstate = "sb"
                else:
                    self.tstate = "data"
            elif st == "opt":
                self.negotiate(self.verb, b)
                self.tstate = "data"
            elif st == "sb":
                if b == IAC:
                    self.tstate = "sb-iac"
            else:
                self.tstate = "data" if b == SE else "sb"

    def negotiate(self, verb: int, opt: int) -> None:
        # Nothing's taken; each refused once (RFC 1143: no loops). DO ECHO
        # is the answer to our WILL ECHO.
        if verb == DO and opt != ECHO and (DO, opt) not in self.refused:
            self.refused.add((DO, opt))
            self.writer.write(bytes([IAC, WONT, opt]))
        elif verb == WILL and (WILL, opt) not in self.refused:
            self.refused.add((WILL, opt))
            self.writer.write(bytes([IAC, DONT, opt]))

    def char(self, b: int) -> None:
        if b in (10, 13):
            if b == 10 and self.cr:
                self.cr = False
                return
            self.cr = b == 13
            self.finish()
            return
        if b == 0:
            self.cr = False
            return
        self.cr = False
        if b in (8, 127):
            while self.cur and 0x80 <= self.cur[-1] < 0xC0:
                self.cur.pop()
            if self.cur:
                self.cur.pop()
        elif b == 0x1A:
            self.cur = bytearray(b"\x1a")
            self.finish()
        elif b >= 32 and len(self.cur) < LINE_MAX:
            self.cur.append(b)

    def finish(self) -> None:
        if len(self.lines) < LINES_MAX:
            self.lines.append(self.cur.decode("utf-8", "replace"))
        self.cur = bytearray()

    async def next_line(self) -> str:
        while not self.lines:
            data = await self.reader.read(1024)
            if not data:
                raise EOFError
            self.feed(data)
        return self.lines.popleft()

    async def read_line(self, prompt: str, echo: bool = True, timeout=None) -> str:
        self.write(prompt)
        if not echo:
            self.writer.write(bytes([IAC, WILL, ECHO]))
        try:
            await self.writer.drain()
            return await asyncio.wait_for(self.next_line(), timeout)
        finally:
            if not echo and not self.closed and not self.writer.is_closing():
                self.writer.write(bytes([IAC, WONT, ECHO]))
                self.out()

    async def ask(self, prompt: str, echo: bool = True):
        return await self.read_line(prompt, echo, LOGIN_WAIT)

    # ---- the session

    async def run(self) -> None:
        c = self.console
        self.out()
        if self.config.motd:
            self.out(self.config.motd)
            self.out()
        self.out("User Access Verification")
        self.out()
        account = await asyncio.wait_for(self.login(), LOGIN_DEADLINE)
        if account is None:
            return
        self.priv = 15 if account.priv >= 15 else 1
        self.console.log(
            "%%SEC_LOGIN-5-LOGIN_SUCCESS: Login Success [user: %s] [Source: %s] [localport: %d]",
            self.user,
            self.peer,
            self.port,
        )
        while not self.closed:
            timeout = self.config.exec_timeout or None
            line = await self.read_line(self.prompt(), timeout=timeout)
            self.active = time.monotonic()
            await self.execute(line)
            await self.writer.drain()

    async def login(self):
        """The account logged in to (self.user is its name), or None."""
        c = self.console
        for _ in range(LOGIN_TRIES):
            user = (await self.read_line("Username: ", timeout=LOGIN_WAIT)).strip()
            password = await self.read_line("Password: ", False, LOGIN_WAIT)
            account = self.config.users.get(user)
            ok = await blocking(check_password, account and account.secret, password)
            if ok:
                break
            self.console.log(
                "%%SEC_LOGIN-4-LOGIN_FAILED: Login failed [user: %s] [Source: %s] [localport: %d]",
                printable(user, 64),
                self.peer,
                self.port,
            )
            c.failures.failed(self.peer)
            await asyncio.sleep(2)
            self.out("% Login invalid")
            self.out()
            if c.failures.blocked(self.peer):
                self.console.log("%%SEC_LOGIN-1-QUIET_MODE_ON: Logins from %s refused for a while", self.peer)
                return None
        else:
            self.out("% Bad passwords")
            return None
        self.user = user
        return account


class Ring(logging.Handler):
    def __init__(self, ring):
        super().__init__()
        self.ring = ring

    def emit(self, record):
        t = time.gmtime(record.created)
        ms = int(record.created * 1000) % 1000
        self.ring.append(
            "%s.%03d: %s" % (time.strftime("%b %d %H:%M:%S", t), ms, record.getMessage())
        )


class Console:
    """A configuration, its startup configuration's file, and the vtys of
    its console. `tables` are its commands by mode, `modes` its submodes'
    prompts, `help` what its words do; `device` is what the commands work
    on (a behaviour of net.py's, the server: None when there's none)."""

    tables = {}
    modes = MODES
    help = HELP

    def __init__(self, config, device, path: str, name: str = ""):
        self.config = config
        self.device = device
        self.path = path
        # Its logs' prefix ("as1: "), and whether they're its own: inf-eth0's
        # are the whole log's (Ring on the logger), a device's what it logs.
        self.name = name
        self.sessions = [None] * VTYS
        self.failures = Failures()
        self.started = time.time()
        self.dirty = False
        self.ring = collections.deque(maxlen=200)
        if device is not None and not name:
            log.addHandler(Ring(self.ring))

    @property
    def server(self):
        return self.device

    def log(self, fmt: str, *args) -> None:
        msg = fmt % args if args else fmt
        if self.name:
            t = time.time()
            self.ring.append("%s.%03d: %s" % (time.strftime("%b %d %H:%M:%S", time.gmtime(t)), int(t * 1000) % 1000, msg))
            log.info("%s: %s", self.name, msg)
        else:
            log.info("%s", msg)

    # ---- the startup configuration

    async def load(self) -> bool:
        """Replays the startup configuration onto a new running one (False: there's none)."""
        try:
            with open(self.path) as f:
                text = f.read(CONFIG_MAX)
        except FileNotFoundError:
            return False
        r = Replay(self, self.path)
        for n, line in enumerate(text.splitlines(), 1):
            await r.execute(line)
            for e in r.errors:
                log.warning("%s:%d: %s", self.path, n, e)
            r.errors = []
        self.dirty = False
        return True

    def save(self) -> None:
        d = os.path.dirname(self.path)
        if d:
            os.makedirs(d, mode=0o700, exist_ok=True)
        tmp = self.path + ".new"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write("\n".join(self.config.render()) + "\n")
        os.replace(tmp, self.path)
        self.dirty = False

    # ---- logins

    def kick(self, user: str) -> None:
        """Ends `user`'s console sessions (not the current one's command)."""
        for s in self.sessions:
            if s is not None and s.user == user:
                s.out()
                s.out("% Your account was removed.")
                s.close()

    async def serve(self, reader, writer, port: int, own: bool = True) -> None:
        """A Telnet connection's session (`own` False: a connection that's
        someone else's, as inf-eth0's console lends one to `connect`: it's
        left open when the session ends)."""
        peer = (writer.get_extra_info("peername") or ("?",))[0]
        if self.failures.blocked(peer):
            writer.write(b"\r\n% Too many failed logins; try again later.\r\n")
            if own:
                writer.close()
            return
        local = is_loopback(peer)
        free = [i for i, s in enumerate(self.sessions) if s is None and (local or i < VTYS - 1)]
        pending = sum(1 for s in self.sessions if s is not None and s.peer == peer and not s.user)
        if not free or (not local and pending >= PENDING_PER_PEER):
            writer.write(b"\r\n% All vty lines are busy.\r\n")
            if own:
                writer.close()
            return
        vty = free[0]
        s = Session(self, reader, writer, peer, port, vty)
        s.own = own
        self.sessions[vty] = s
        try:
            await s.run()
            await writer.drain()
        except (EOFError, asyncio.TimeoutError, ConnectionError, OSError):
            pass
        finally:
            self.sessions[vty] = None
            if s.user:
                self.log("%%SYS-6-LOGOUT: User %s has exited tty session vty%d(%s)", s.user, vty, peer)
            s.close()


# ------------------------------------------------------------ what the commands do


def secret_of(rest: str):
    """`0 PLAIN`, `8 HASH` or `PLAIN`: (plain, None) or (None, hash); an error is a str."""
    m = re.match(r"(\S+)(?:\s+(.*))?$", rest.strip())
    if m is None:
        return "% A secret is needed."
    kind, more = m.group(1), (m.group(2) or "").strip()
    if kind == "8" and more:
        return (None, more) if parse_hash(more) and " " not in more else "% That isn't a hash of ours."
    if kind in ("5", "7", "9") and more:
        return "%% Type %s secrets aren't kept here: give it as 0 (plain) or 8." % kind
    plain = more if kind == "0" and more else rest.strip()
    if not 1 <= len(plain) <= 128:
        return "% A secret is 1 to 128 characters."
    return (plain, None)


async def hashed(sh, rest: str):
    s = secret_of(rest)
    if isinstance(s, str):
        sh.out(s)
        return None
    plain, h = s
    return h if h is not None else await blocking(hash_password, plain)


# ---- EXEC


async def c_enable(sh):
    if sh.priv >= 15:
        return
    if not sh.config.enable:
        if getattr(sh, "console_line", False):
            sh.priv = 15  # the console needs none, as IOS's doesn't
            return
        sh.out("% No password set")
        return
    for _ in range(3):
        p = await sh.ask("Password: ", False)
        if p is None:
            return
        if await blocking(check_password, sh.config.enable, p):
            sh.priv = 15
            sh.console.log("%%SYS-5-PRIV_AUTH_PASS: Privilege level set to 15 by %s%s", sh.user, sh.where())
            return
        sh.console.log("%%SYS-4-PRIV_AUTH_FAIL: Authentication to privilege level 15 failed by %s%s", sh.user, sh.where())
        failures = sh.console.failures
        failures.failed(sh.peer)
        await asyncio.sleep(1)
        if failures.blocked(sh.peer):
            sh.console.log("%%SEC_LOGIN-1-QUIET_MODE_ON: Logins from %s refused for a while", sh.peer)
            sh.out("% Too many failed attempts.")
            sh.close()
            return
    sh.out("% Bad secrets")
    sh.out()


async def c_disable(sh):
    sh.priv = 1


async def c_exit(sh):
    sh.close()


def ios_uptime(seconds: int) -> str:
    """As IOS says it: "2 weeks, 3 days, 4 hours, 5 minutes"."""
    units = (("year", 365 * 86400), ("week", 7 * 86400), ("day", 86400), ("hour", 3600))
    parts = []
    for name, n in units:
        if seconds >= n or parts:
            parts.append(plural(seconds // n, name))
            seconds %= n
    parts.append(plural(seconds // 60, "minute"))
    return ", ".join(parts)


def meminfo() -> dict:
    """/proc/meminfo's and our own /proc/self/status's sizes (KiB), where there are."""
    m = {}
    for path, keys in (("/proc/meminfo", ("MemTotal",)), ("/proc/self/status", ("VmRSS",))):
        try:
            with open(path) as f:
                for line in f:
                    k, _, v = line.partition(":")
                    if k in keys:
                        m[k] = int(v.split()[0])
        except (OSError, ValueError):
            pass
    return m


def board_id() -> str:
    """A serial number of the machine's: its machine-id, hashed (not given away)."""
    try:
        with open("/etc/machine-id") as f:
            seed = f.read().strip()
    except OSError:
        seed = platform.node()
    h = hashlib.sha256(("inf-eth0:" + seed).encode()).hexdigest()
    return "TSO%08d (%010d)" % (int(h[:8], 16) % 10**8, int(h[8:16], 16) % 10**10)


async def c_show_clock(sh):
    now = time.time()
    t = time.gmtime(now)
    sh.out(
        "*%s.%03d UTC %s"
        % (time.strftime("%H:%M:%S", t), int(now * 1000) % 1000, time.strftime("%a %b %d %Y", t))
    )



async def c_show_logging(sh):
    ring = sh.console.ring
    sh.out("Syslog logging: enabled")
    sh.out("    Buffer logging: level informational, %d messages logged" % len(ring))
    sh.out()
    sh.out("Log Buffer (%d lines):" % ring.maxlen)
    for line in ring:
        sh.out(line)


async def c_show_running(sh):
    sh.out("Building configuration...")
    sh.out()
    text = sh.config.render()
    sh.out("Current configuration : %d bytes" % sum(len(x) + 1 for x in text))
    for line in text:
        sh.out(line)
    sh.out()


async def c_show_startup(sh):
    try:
        with open(sh.console.path) as f:
            text = f.read(CONFIG_MAX)
    except FileNotFoundError:
        sh.out("startup-config is not present")
        return
    sh.out("Using %d bytes" % len(text.encode()))
    for line in text.splitlines():
        sh.out(line)
    sh.out()


async def c_write_memory(sh):
    sh.out("Building configuration...")
    try:
        sh.console.save()
    except OSError as e:
        sh.out("%% Couldn't write the startup configuration: %s" % e.strerror)
        return
    sh.console.log("%%SYS-5-CONFIG_NV: Startup configuration written by %s%s", sh.user, sh.where())
    sh.out("[OK]")


async def c_copy_run_start(sh):
    a = await sh.ask("Destination filename [startup-config]? ")
    if a is None or a.strip() not in ("", "startup-config"):
        sh.out("%Error opening the destination (Invalid argument)")
        return
    await c_write_memory(sh)




async def c_clear_vty(sh, n):
    s = sh.console.sessions[n]
    if s is None:
        sh.out("%% vty %d isn't in use." % n)
        return
    a = await sh.ask("[confirm]")
    if a is None or a.strip().lower() not in ("", "y", "yes"):
        return
    sh.console.log("%%LINE-5-CLEARED: vty%d (%s) cleared by %s%s", n, s.user, sh.user, sh.where())
    sh.out(" [OK]")
    s.close()



async def c_configure(sh):
    sh.out("Enter configuration commands, one per line.  End with CNTL/Z.")
    sh.mode = "config"


# ---- configuration


async def c_end(sh):
    if sh.mode != "exec":
        sh.mode = "exec"
        sh.left_config()


async def c_exit_config(sh):
    if sh.mode == "config":
        await c_end(sh)
    else:
        sh.mode = "config"


async def c_do(sh, line):
    if tokens(line)[0][0].lower() == "do":
        return
    mode = sh.mode
    sh.mode = "exec"
    try:
        await sh.execute(line)
    finally:
        if not sh.closed and sh.mode == "exec":
            sh.mode = mode


async def c_ignore(sh, *args):
    pass


async def c_hostname(sh, name):
    if not HOSTNAME.match(name):
        sh.out("% Hostname contains one or more illegal characters.")
        return
    sh.config.hostname = name
    sh.configured()


async def c_enable_secret(sh, rest):
    h = await hashed(sh, rest)
    if h is not None:
        sh.config.enable = h
        sh.configured()


async def c_no_enable_secret(sh):
    sh.config.enable = None
    sh.configured()



async def c_line_vty(sh, a, b):
    sh.mode = "config-line"


async def c_banner(sh, text):
    if text.startswith("^C"):
        delim, body = "^C", text[2:]
    else:
        delim, body = text[0], text[1:]
    end = body.find(delim)
    if end < 0:
        sh.out("% The banner ends with its delimiter, on the same line.")
        return
    motd = printable(body[:end], 200)
    if "^C" in motd:
        sh.out("% A banner can't have ^C in it.")
        return
    sh.config.motd = motd
    sh.configured()


async def c_no_banner(sh):
    sh.config.motd = ""
    sh.configured()



# ---- line vty


async def c_exec_timeout(sh, m, s=0):
    sh.config.exec_timeout = min(m * 60 + s, 35791 * 60)
    sh.configured()


async def c_no_exec_timeout(sh):
    sh.config.exec_timeout = EXEC_TIMEOUT
    sh.configured()


SUBMODE = [
    Cmd("exit", c_exit_config),
    Cmd("end", c_end),
    Cmd("do LINE", c_do),
]
