"""inf-eth0's configuration and its console, as an old Cisco router's.

The configuration is IOS's kind of text: the running configuration is in
memory, `write memory` puts it in the startup configuration (a file), and
that's read back when the server starts by replaying it, a command at a
time, as a router does. Accounts are `username` lines: everyone with one
may dial in; who's privilege 15 also administers the server.

The console is a Telnet server (RFC 854), line at a time, on the gateway's
address (10.64.0.1, which only callers reach) and on the server's loopback
(for who's logged on to the server itself). Its commands are IOS's where
IOS has them (show, configure terminal, interface Dialer0, ...),
abbreviated as far as they're unambiguous, with `?` for help.

Accounts may have limits of their own: a bandwidth, a quota of data (in
MB, 10^6 bytes, both ways) for each day, week or month, and calls at
once. They may have an address of their own, ports of the server's IPv4
address forwarded to it (`ip nat inside source static`), and, where
there's a NAT64 prefix (`nat64 prefix stateful`), what comes to its IPv6
address let in (`ipv6 inbound`). What they've used is kept (usage.json, next to the startup
configuration), so it lasts a restart; a quota used up hangs up and keeps
them from calling until the period's over (UTC).

Nothing typed is trusted: lines are bounded, values checked, logins slowed
and, after too many failures from one address, refused for a while.
"""

import asyncio
import base64
import calendar
import collections
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import platform
import re
import secrets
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
FORWARDS_MAX = 256
# Ports nobody's forwarded: mail, and the console's.
FORWARD_REFUSED = {25, 2323}
CONFIG_MAX = 1 << 20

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


PERIODS = ("daily", "weekly", "monthly")
PERIOD_NOUN = {"daily": "day", "weekly": "week", "monthly": "month"}
MB = 1_000_000


class Account:
    """An account: its privilege and secret, and its own limits (None:
    Dialer0's; no quota)."""

    def __init__(self, priv: int = 1, secret=None):
        self.priv = priv
        self.secret = secret
        self.bandwidth = None
        self.quota = None
        self.period = "monthly"
        self.sessions = None
        # Its own address (an IPv4Address of the pool), and whether its IPv6
        # address lets anything in.
        self.address = None
        self.inbound6 = False

    def copy(self):
        a = Account(self.priv, self.secret)
        a.bandwidth, a.quota, a.period, a.sessions, a.address, a.inbound6 = (
            self.bandwidth,
            self.quota,
            self.period,
            self.sessions,
            self.address,
            self.inbound6,
        )
        return a

    def words(self) -> str:
        """What the username line says of it but the secret."""
        w = []
        if self.priv != 1:
            w.append("privilege %d" % self.priv)
        if self.bandwidth:
            w.append("bandwidth %d" % self.bandwidth)
        if self.quota:
            w.append("quota %d %s" % (self.quota, self.period))
        if self.sessions:
            w.append("max-sessions %d" % self.sessions)
        if self.address:
            w.append("ip address %s" % self.address)
        if self.inbound6:
            w.append("ipv6 inbound")
        return " ".join(w)


class Forward:
    """A static forward: the server's IPv4 port `outside` (TCP or UDP) to
    `inside`'s `port`."""

    def __init__(self, proto: str, inside, port: int, outside: int):
        self.proto, self.inside, self.port, self.outside = proto, inside, port, outside

    def __eq__(self, o):
        return isinstance(o, Forward) and self.words() == o.words()

    def words(self) -> str:
        return "ip nat inside source static %s %s %d interface Ethernet0 %d" % (
            self.proto,
            self.inside,
            self.port,
            self.outside,
        )


def listening(proto: str) -> set:
    """The ports (TCP: listening; UDP: bound) this host has sockets on
    other than its loopback's: forwarded, they'd be taken from it."""
    ports = set()
    for v in ("", "6"):
        try:
            with open("/proc/net/%s%s" % (proto, v)) as f:
                rows = f.read().splitlines()[1:]
        except OSError:
            continue
        for row in rows:
            w = row.split()
            if len(w) < 4 or (proto == "tcp" and w[3] != "0A"):
                continue
            addr, _, port = w[1].partition(":")
            if addr in ("0100007F", "00000000000000000000000001000000"):
                continue
            ports.add(int(port, 16))
    return ports


def period_bounds(period: str, now: float):
    """The period `now` is in (UTC): its start and end."""
    t = time.gmtime(now)
    day = calendar.timegm((t.tm_year, t.tm_mon, t.tm_mday, 0, 0, 0))
    if period == "daily":
        return day, day + 86400
    if period == "weekly":
        start = day - t.tm_wday * 86400
        return start, start + 7 * 86400
    start = calendar.timegm((t.tm_year, t.tm_mon, 1, 0, 0, 0))
    y, m = (t.tm_year + 1, 1) if t.tm_mon == 12 else (t.tm_year, t.tm_mon + 1)
    return start, calendar.timegm((y, m, 1, 0, 0, 0))


class Usage:
    """What each account with a quota has used this period: {name: [period,
    start, end, bytes]}, kept in a file."""

    def __init__(self, path: str):
        self.path = path
        self.used = {}
        self.dirty = False
        try:
            with open(path) as f:
                raw = json.loads(f.read(CONFIG_MAX))
            for name, e in list(raw.items())[:USERS_MAX]:
                if (
                    isinstance(name, str)
                    and isinstance(e, list)
                    and len(e) == 4
                    and e[0] in PERIODS
                    and all(isinstance(x, (int, float)) and x >= 0 for x in e[1:])
                ):
                    self.used[name] = [e[0], float(e[1]), float(e[2]), int(e[3])]
        except FileNotFoundError:
            pass
        except (OSError, ValueError, AttributeError) as e:
            log.warning("%s: %s; usage starts again", path, e)

    def entry(self, name: str, period: str):
        now = time.time()
        e = self.used.get(name)
        if e is None or e[0] != period or not e[1] <= now < e[2]:
            start, end = period_bounds(period, now)
            e = self.used[name] = [period, start, end, 0]
            self.dirty = True
        return e

    def of(self, name: str, period: str) -> int:
        return self.entry(name, period)[3]

    def add(self, name: str, period: str, n: int) -> int:
        e = self.entry(name, period)
        e[3] += n
        self.dirty = True
        return e[3]

    def clear(self, name: str) -> None:
        if self.used.pop(name, None) is not None:
            self.dirty = True

    def save(self, names=None) -> None:
        if names is not None:
            for name in [n for n in self.used if n not in names]:
                del self.used[name]
                self.dirty = True
        if not self.dirty:
            return
        d = os.path.dirname(self.path)
        if d:
            os.makedirs(d, mode=0o700, exist_ok=True)
        tmp = self.path + ".new"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(self.used, f)
        os.replace(tmp, self.path)
        self.dirty = False


def megabytes(n: int) -> str:
    return "%.1f MB" % (n / MB)


class Config:
    def __init__(self, net, gateway):
        self.net = net
        self.gateway = gateway
        self.hostname = "inf-eth0"
        self.enable = None
        # name: Account
        self.users = {}
        self.motd = "Welcome to inf-eth0, TypeScriptOS's access server."
        self.description = ""
        # Each call's, each way (kbit/s).
        self.bandwidth = 10_000
        self.max_calls = 200
        self.per_user = 2
        self.shutdown = False
        self.dns = [ipaddress.IPv4Address("1.1.1.1"), ipaddress.IPv4Address("9.9.9.9")]
        self.lease = 86400
        # The /96 callers' IPv6 addresses are in (an IPv6Network), or None.
        self.nat64 = None
        self.forwards = []
        # The console's idle sessions end (s; 0: never).
        self.exec_timeout = 600

    def reserved(self) -> set:
        """The pool's addresses that are kept: accounts' own, and forwards'."""
        r = {a.address for a in self.users.values() if a.address is not None}
        return r | {f.inside for f in self.forwards}

    @property
    def rate(self) -> int:
        """Each call's bytes a second, each way."""
        return self.bandwidth * 125

    def lease_words(self) -> str:
        d, r = divmod(self.lease, 86400)
        h, m = divmod(r // 60, 60)
        if m:
            return "%d %d %d" % (d, h, m)
        if h:
            return "%d %d" % (d, h)
        return "%d" % d

    def render(self) -> list:
        c = []
        c += ["!", "version %s" % VERSION.split("(")[0], "!", "hostname %s" % self.hostname, "!"]
        if self.enable:
            c += ["enable secret 8 %s" % self.enable, "!"]
        for name, a in sorted(self.users.items()):
            w = a.words()
            c.append("username %s %ssecret 8 %s" % (name, w + " " if w else "", a.secret))
        if self.users:
            c.append("!")
        c += [
            "ip dhcp pool DIALUP",
            " network %s %s" % (self.net.network_address, self.net.netmask),
            " default-router %s" % self.gateway,
            " dns-server %s" % " ".join(str(d) for d in self.dns),
            " lease %s" % self.lease_words(),
            "!",
            "interface Dialer0",
        ]
        if self.description:
            c.append(" description %s" % self.description)
        c += [
            " ip address %s %s" % (self.gateway, self.net.netmask),
            " bandwidth %d" % self.bandwidth,
            " max-calls %d" % self.max_calls,
            " max-calls per-user %d" % self.per_user,
        ]
        if self.shutdown:
            c.append(" shutdown")
        c.append("!")
        if self.nat64 is not None:
            c += ["nat64 prefix stateful %s" % self.nat64, "!"]
        if self.forwards:
            c += [f.words() for f in self.forwards] + ["!"]
        if self.motd:
            c += ["banner motd ^C%s^C" % self.motd, "!"]
        c += [
            "line vty 0 %d" % (VTYS - 1),
            " exec-timeout %d %d" % divmod(self.exec_timeout, 60),
            " login local",
            " transport input telnet",
            "!",
            "end",
        ]
        return c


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
    def config(self) -> Config:
        return self.console.config

    @property
    def server(self):
        return self.console.server

    def out(self, text: str = "") -> None:
        raise NotImplementedError

    def prompt(self) -> str:
        if self.mode == "exec":
            return self.config.hostname + ("#" if self.priv >= 15 else ">")
        return self.config.hostname + MODES[self.mode] + "#"

    async def ask(self, prompt: str, echo: bool = True):
        return None

    def allowed(self, mode):
        return [c for c in TABLES[mode] if c.priv <= self.priv]

    async def execute(self, line: str) -> None:
        if line == "\x1a":
            line = "end"
        indent = len(line) - len(line.lstrip())
        line = line.strip()
        if not line or line.startswith("!"):
            return
        if line.endswith("?"):
            return self.help(line[:-1])
        toks = tokens(line)
        m = match(self.allowed(self.mode), toks, line)
        if m.cmd is None and self.mode in ("config-if", "config-dhcp", "config-line"):
            # A global command leaves the submode, as IOS's do.
            g = match(self.allowed("config"), toks, line)
            if g.cmd is not None:
                self.mode = "config"
                m = g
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
                    h = HELP.get(path, HELP.get(w.lower(), ""))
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
        log.info(
            "%%SYS-5-CONFIG_I: Configured from console by %s%s",
            self.user,
            self.where(),
        )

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
        log.info(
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
            log.info(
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
                log.info("%%SEC_LOGIN-1-QUIET_MODE_ON: Logins from %s refused for a while", self.peer)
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
    def __init__(self, config: Config, server, path: str):
        self.config = config
        self.server = server
        self.path = path
        self.sessions = [None] * VTYS
        self.failures = Failures()
        self.started = time.time()
        self.dirty = False
        self.ring = collections.deque(maxlen=200)
        if server is not None:
            log.addHandler(Ring(self.ring))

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

    async def serve(self, reader, writer, port: int) -> None:
        peer = (writer.get_extra_info("peername") or ("?",))[0]
        if self.failures.blocked(peer):
            writer.write(b"\r\n% Too many failed logins; try again later.\r\n")
            writer.close()
            return
        local = is_loopback(peer)
        free = [i for i, s in enumerate(self.sessions) if s is None and (local or i < VTYS - 1)]
        pending = sum(1 for s in self.sessions if s is not None and s.peer == peer and not s.user)
        if not free or (not local and pending >= PENDING_PER_PEER):
            writer.write(b"\r\n% All vty lines are busy.\r\n")
            writer.close()
            return
        vty = free[0]
        s = Session(self, reader, writer, peer, port, vty)
        self.sessions[vty] = s
        try:
            await s.run()
            await writer.drain()
        except (EOFError, asyncio.TimeoutError, ConnectionError, OSError):
            pass
        finally:
            self.sessions[vty] = None
            if s.user:
                log.info("%%SYS-6-LOGOUT: User %s has exited tty session vty%d(%s)", s.user, vty, peer)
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
        sh.out("% No password set")
        return
    for _ in range(3):
        p = await sh.ask("Password: ", False)
        if p is None:
            return
        if await blocking(check_password, sh.config.enable, p):
            sh.priv = 15
            log.info("%%SYS-5-PRIV_AUTH_PASS: Privilege level set to 15 by %s%s", sh.user, sh.where())
            return
        log.info("%%SYS-4-PRIV_AUTH_FAIL: Authentication to privilege level 15 failed by %s%s", sh.user, sh.where())
        failures = sh.console.failures
        failures.failed(sh.peer)
        await asyncio.sleep(1)
        if failures.blocked(sh.peer):
            log.info("%%SEC_LOGIN-1-QUIET_MODE_ON: Logins from %s refused for a while", sh.peer)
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


async def c_show_version(sh):
    con = sh.console
    image = os.path.abspath(__file__).replace("console.py", "inf-eth0d.py")
    try:
        built = time.gmtime(os.stat(image).st_mtime)
    except OSError:
        built = time.gmtime(con.started)
    mem = meminfo()
    try:
        st = os.statvfs(os.path.dirname(os.path.abspath(con.path)) or "/")
        flash = st.f_bavail * st.f_frsize // 1024
    except OSError:
        flash = 0
    try:
        nvram = os.path.getsize(con.path)
    except OSError:
        nvram = 0
    calls = len(sh.server.callers()) if sh.server else 0
    v = VERSION
    for line in (
        "inf-eth0 Internetwork Operating System Software",
        "IOS (tm) INF-ETH0 Software (INF-ETH0-DIALUP-M), Version %s, RELEASE SOFTWARE (fc1)" % v,
        "Technical Support: there is none",
        "Copyright (c) 2026 by TypeScriptOS.",
        "Compiled %s by inf-eth0" % time.strftime("%a %d-%b-%y %H:%M", built),
        "Image text-base: 0x80008098, data-base: 0x81A0A3C0",
        "",
        "ROM: System Bootstrap, Version %s, RELEASE SOFTWARE (fc1)" % v.replace(")", "r)"),
        "ROM: Python %s (%s)" % (platform.python_version(), platform.python_implementation()),
        "",
        "%s uptime is %s" % (sh.config.hostname, ios_uptime(int(time.time() - con.started))),
        "System returned to ROM by power-on",
        "System restarted at %s" % time.strftime("%H:%M:%S UTC %a %b %d %Y", time.gmtime(con.started)),
        'System image file is "flash:inf-eth0d.py"',
        "",
        "inf-eth0 AS56K (%s) processor (revision 0x100) with %dK/%dK bytes of memory."
        % (platform.machine() or "unknown", mem.get("MemTotal", 0), mem.get("VmRSS", 0)),
        "Processor board ID %s" % board_id(),
        "%s processor: %s" % (platform.machine() or "unknown", plural(os.cpu_count() or 1, "core")),
        "Linux %s kernel." % platform.release().split("-")[0],
        "Dial-Up Networking software, Version 1.0.",
        "1 Dialer interface",
        "%s" % plural(calls, "Virtual Access interface"),
        "%d terminal lines" % VTYS,
        "%dK bytes of non-volatile configuration memory." % max(1, (nvram + 1023) // 1024),
        "%dK bytes of processor board System flash (Read/Write)" % flash,
        "",
        "Configuration register is 0x2102",
        "",
    ):
        sh.out(line)


async def c_show_clock(sh):
    now = time.time()
    t = time.gmtime(now)
    sh.out(
        "*%s.%03d UTC %s"
        % (time.strftime("%H:%M:%S", t), int(now * 1000) % 1000, time.strftime("%a %b %d %Y", t))
    )


async def c_show_caller(sh, who=None):
    callers = sh.server.callers() if sh.server else []
    if sh.priv < 15:
        callers = [c for c in callers if c.user == sh.user]
    if who is not None:
        callers = [c for c in callers if c.user == who]
        if not callers:
            sh.out("%% %s isn't connected." % who)
            return
        now = time.monotonic()
        for c in callers:
            sh.out("  User: %s, line Di%d, service Dial-Up" % (c.user, c.line))
            sh.out("        Active time %s, Idle time %s" % (hms(now - c.since), hms(now - c.last)))
            sh.out("  IP: Peer %s, MAC %s, calling from %s" % (c.ip, dotted_mac(c.mac), c.peer))
            a6 = sh.server.address6(c)
            if a6 is not None:
                sh.out(
                    "  IPv6: %s, inbound %s"
                    % (a6, "permitted" if sh.server.inbound6(c.user) else "refused")
                )
            sh.out("  Counts: %d packets input, %d bytes" % (c.in_packets, c.in_bytes))
            sh.out("          %d packets output, %d bytes" % (c.out_packets, c.out_bytes))
            a = sh.config.users.get(c.user)
            if a is not None:
                sh.out("  Bandwidth: %d Kbit/sec each way" % (a.bandwidth or sh.config.bandwidth))
                if a.quota:
                    e = sh.server.usage.entry(c.user, a.period)
                    sh.out(
                        "  Quota: %s of %d MB used this %s, which ends %s UTC"
                        % (megabytes(e[3]), a.quota, PERIOD_NOUN[a.period], time.strftime("%b %d %H:%M", time.gmtime(e[2])))
                    )
            sh.out()
        return
    if not callers:
        sh.out("No callers.")
        return
    now = time.monotonic()
    sh.out("  %-6s %-16s %-15s %-15s %-9s %-9s" % ("Line", "User", "IP Address", "MAC Address", "Active", "Idle"))
    for c in callers:
        sh.out(
            "  Di%-4d %-16s %-15s %-15s %-9s %-9s"
            % (c.line, c.user[:16], c.ip, dotted_mac(c.mac), hms(now - c.since), hms(now - c.last))
        )


async def c_show_users(sh):
    now = time.monotonic()
    sh.out("    Line       User       Host(s)              Idle       Location")
    for s in sh.console.sessions:
        if s is None:
            continue
        mark = "*" if s is sh else " "
        sh.out(
            "%s %3d vty %d     %-10s idle                 %s %s"
            % (mark, s.vty + 2, s.vty, (s.user or "")[:10], hms(now - s.active), s.peer)
        )
    callers = sh.server.callers() if sh.server else []
    if callers:
        sh.out()
        sh.out("  Interface    User               Mode         Idle     Peer Address")
        for c in callers:
            sh.out(
                "  Di%-10d %-18s Dial-Up      %s %s"
                % (c.line, c.user[:18], hms(now - c.last), c.ip)
            )
    sh.out()


async def c_show_interfaces(sh):
    cfg, srv = sh.config, sh.server
    st = srv.stats if srv else collections.defaultdict(int)
    if cfg.shutdown:
        sh.out("Dialer0 is administratively down, line protocol is down")
    else:
        sh.out("Dialer0 is up, line protocol is up")
    mac = dotted_mac(srv.tap_mac()) if srv else "0000.0000.0000"
    sh.out("  Hardware is a tap (%s), address is %s" % (srv.tap if srv else "?", mac))
    if cfg.description:
        sh.out("  Description: %s" % cfg.description)
    sh.out("  Internet address is %s/%d" % (cfg.gateway, cfg.net.prefixlen))
    if cfg.nat64 is not None:
        sh.out("  Callers' IPv6 addresses are in %s (NAT64)" % cfg.nat64)
    sh.out("  MTU %d bytes, BW %d Kbit/sec a call, each way" % (srv.mtu if srv else 1500, cfg.bandwidth))
    sh.out(
        "  %s up, %d at most, %d a user"
        % (plural(len(srv.callers()) if srv else 0, "call"), cfg.max_calls, cfg.per_user)
    )
    sh.out('  Last clearing of "show interface" counters never')
    sh.out("     %d packets input, %d bytes" % (st["in_packets"], st["in_bytes"]))
    sh.out("     %d input drops (spoofed, malformed or over the rate)" % st["in_drops"])
    sh.out("     %d packets output, %d bytes" % (st["out_packets"], st["out_bytes"]))
    sh.out("     %d output drops (over the rate)" % st["out_drops"])


async def c_show_ip_brief(sh):
    cfg = sh.config
    status = "administratively down" if cfg.shutdown else "up"
    sh.out("Interface              IP-Address      OK? Method Status                Protocol")
    sh.out(
        "%-22s %-15s YES manual %-21s %s"
        % ("Dialer0", cfg.gateway, status, "down" if cfg.shutdown else "up")
    )


async def c_show_dhcp_binding(sh):
    sh.out("Bindings from all pools not associated with VRF:")
    sh.out("IP address      Hardware address    Lease expiration         Type       User")
    wall = time.time() - time.monotonic()
    for c in sh.server.callers() if sh.server else []:
        expires = time.strftime("%b %d %Y %I:%M %p", time.gmtime(wall + c.since + sh.config.lease))
        a = sh.config.users.get(c.user)
        kind = "Manual" if a is not None and a.address == c.ip else "Automatic"
        sh.out("%-15s %-19s %-24s %-10s %s" % (c.ip, dotted_mac(c.mac), expires, kind, c.user))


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
    log.info("%%SYS-5-CONFIG_NV: Startup configuration written by %s%s", sh.user, sh.where())
    sh.out("[OK]")


async def c_copy_run_start(sh):
    a = await sh.ask("Destination filename [startup-config]? ")
    if a is None or a.strip() not in ("", "startup-config"):
        sh.out("%Error opening the destination (Invalid argument)")
        return
    await c_write_memory(sh)


async def c_clear_line(sh, n):
    if not sh.server:
        return
    for c in sh.server.callers():
        if c.line == n:
            a = await sh.ask("[confirm]")
            if a is None or a.strip().lower() not in ("", "y", "yes"):
                return
            sh.server.hang_up(c, "Disconnected by the administrator.")
            log.info("%%LINE-5-CLEARED: Di%d (%s) cleared by %s%s", n, c.user, sh.user, sh.where())
            sh.out(" [OK]")
            return
    sh.out("%% Line Di%d isn't in use." % n)


async def c_clear_vty(sh, n):
    s = sh.console.sessions[n]
    if s is None:
        sh.out("%% vty %d isn't in use." % n)
        return
    a = await sh.ask("[confirm]")
    if a is None or a.strip().lower() not in ("", "y", "yes"):
        return
    log.info("%%LINE-5-CLEARED: vty%d (%s) cleared by %s%s", n, s.user, sh.user, sh.where())
    sh.out(" [OK]")
    s.close()


async def c_clear_caller(sh, who):
    callers = [c for c in sh.server.callers() if c.user == who] if sh.server else []
    if not callers:
        sh.out("%% %s isn't connected." % who)
        return
    for c in callers:
        sh.server.hang_up(c, "Disconnected by the administrator.")
    log.info("%%LINE-5-CLEARED: %s's calls cleared by %s%s", who, sh.user, sh.where())
    sh.out("Hung up %s." % plural(len(callers), "call"))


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


USERNAME_HELP = (
    "[privilege 0-15] [bandwidth KBPS] [quota MB daily|weekly|monthly] "
    "[max-sessions 1-16] [ip address A.B.C.D] [ipv6 inbound] secret [0|8] SECRET"
)
LIMITS = "bandwidth | quota | max-sessions | ip address | ipv6 inbound"


def pool_address(sh, name, tok):
    """`tok` as an address of the pool for `name`'s own, or None (said why)."""
    cfg = sh.config
    try:
        ip = ipaddress.IPv4Address(tok)
    except ValueError:
        sh.out("%% %s isn't an IPv4 address." % tok)
        return None
    if ip not in cfg.net or ip in (cfg.net.network_address, cfg.net.broadcast_address, cfg.gateway):
        sh.out("%% %s isn't an address of the pool (%s)." % (ip, cfg.net))
        return None
    for other, a in cfg.users.items():
        if other != name and a.address == ip:
            sh.out("%% %s is %s's." % (ip, other))
            return None
    return ip


def number(toks, i, lo, hi):
    """toks[i] as a number from lo to hi, or None."""
    if i < len(toks) and toks[i][0].isdigit() and len(toks[i][0]) <= 10:
        n = int(toks[i][0])
        if lo <= n <= hi:
            return n
    return None


async def c_username(sh, name, rest):
    cfg = sh.config
    if not USERNAME.match(name):
        sh.out("% A user name is 1 to 64 characters, without spaces.")
        return
    old = cfg.users.get(name)
    a = old.copy() if old else Account()
    toks = tokens(rest)
    i = 0
    while i < len(toks):
        word = toks[i][0].lower()
        if len(word) >= 2 and "privilege".startswith(word):
            n = number(toks, i + 1, 0, 15)
            if n is None:
                sh.out("% privilege takes a level, 0 to 15.")
                return
            a.priv = n
            i += 2
        elif len(word) >= 1 and "bandwidth".startswith(word):
            n = number(toks, i + 1, 8, 1_000_000)
            if n is None:
                sh.out("% bandwidth takes Kbit/sec, 8 to 1000000 (each way).")
                return
            a.bandwidth = n
            i += 2
        elif len(word) >= 1 and "quota".startswith(word):
            n = number(toks, i + 1, 1, 10_000_000)
            if n is None:
                sh.out("% quota takes MB, 1 to 10000000, and daily, weekly or monthly.")
                return
            a.quota = n
            i += 2
            if i < len(toks):
                p = [x for x in PERIODS if x.startswith(toks[i][0].lower())]
                if len(p) == 1:
                    a.period = p[0]
                    i += 1
        elif len(word) >= 1 and "max-sessions".startswith(word):
            n = number(toks, i + 1, 1, 16)
            if n is None:
                sh.out("% max-sessions takes 1 to 16.")
                return
            a.sessions = n
            i += 2
        elif word == "ip":
            if i + 2 >= len(toks) or not "address".startswith(toks[i + 1][0].lower()):
                sh.out("% ip takes address A.B.C.D.")
                return
            ip = pool_address(sh, name, toks[i + 2][0])
            if ip is None:
                return
            a.address = ip
            i += 3
        elif word == "ipv6":
            if i + 1 >= len(toks) or not "inbound".startswith(toks[i + 1][0].lower()):
                sh.out("% ipv6 takes inbound.")
                return
            a.inbound6 = True
            i += 2
        elif len(word) >= 2 and ("secret".startswith(word) or "password".startswith(word)):
            if i + 1 >= len(toks):
                sh.out("% A secret is needed.")
                return
            h = await hashed(sh, rest[toks[i + 1][1] :])
            if h is None:
                return
            a.secret = h
            break
        else:
            sh.out("%% Invalid input: %s (%s)" % (toks[i][0], USERNAME_HELP))
            return
    if a.secret is None:
        sh.out("% A new user needs a secret.")
        return
    if old is None and len(cfg.users) >= USERS_MAX:
        sh.out("% There are too many users.")
        return
    cfg.users[name] = a
    sh.configured()
    if sh.server:
        sh.server.enforce(name)
        sh.server.reconfigure()


async def c_no_username(sh, name):
    cfg = sh.config
    if name not in cfg.users:
        sh.out("%% There's no user %s." % name)
        return
    del cfg.users[name]
    sh.configured()
    if sh.server:
        for c in sh.server.callers():
            if c.user == name:
                sh.server.hang_up(c, "Your account was removed.")
        sh.server.usage.clear(name)
        sh.console.kick(name)
        sh.server.reconfigure()
    if not any(a.priv >= 15 for a in cfg.users.values()) and not isinstance(sh, Replay):
        sh.out("% Warning: no user has privilege 15 now.")


async def c_no_username_limit(sh, name, what):
    a = sh.config.users.get(name)
    if a is None:
        sh.out("%% There's no user %s." % name)
        return
    toks = [t.lower() for t, _ in tokens(what)]
    i = 0
    while i < len(toks):
        t = toks[i]
        nxt = toks[i + 1] if i + 1 < len(toks) else ""
        if t == "ip" and nxt and "address".startswith(nxt):
            a.address = None
            i += 2
        elif t == "ipv6" and nxt and "inbound".startswith(nxt):
            a.inbound6 = False
            i += 2
        elif "bandwidth".startswith(t):
            a.bandwidth = None
            i += 1
        elif "quota".startswith(t):
            a.quota = None
            i += 1
        elif "max-sessions".startswith(t):
            a.sessions = None
            i += 1
        else:
            sh.out("%% %s: %s." % (toks[i], LIMITS))
            return
    sh.configured()
    if sh.server:
        sh.server.reconfigure()


async def c_show_quota(sh):
    cfg, srv = sh.config, sh.server
    if not cfg.users:
        sh.out("No users.")
        return
    sh.out("%-16s %-12s %-16s %-10s %-5s %s" % ("User", "Bandwidth", "Quota", "Used", "Calls", "Resets (UTC)"))
    for name, a in sorted(cfg.users.items()):
        bw = "%d Kb/s" % a.bandwidth if a.bandwidth else "(%d)" % cfg.bandwidth
        calls = "%d" % a.sessions if a.sessions else "(%d)" % cfg.per_user
        if a.quota and srv:
            e = srv.usage.entry(name, a.period)
            quota = "%d MB/%s" % (a.quota, PERIOD_NOUN[a.period])
            used = megabytes(e[3])
            resets = time.strftime("%b %d %H:%M", time.gmtime(e[2]))
        else:
            quota, used, resets = "none", "-", "-"
        sh.out("%-16s %-12s %-16s %-10s %-5s %s" % (name[:16], bw, quota, used, calls, resets))
    sh.out("(In parentheses: Dialer0's, which the user has no limit of their own instead of.)")


async def c_clear_quota(sh, who):
    if who not in sh.config.users:
        sh.out("%% There's no user %s." % who)
        return
    if sh.server:
        sh.server.usage.clear(who)
    log.info("%%QUOTA-5-CLEARED: %s's usage cleared by %s%s", who, sh.user, sh.where())
    sh.out("[OK]")


async def c_nat64_prefix(sh, text):
    try:
        net = ipaddress.IPv6Network(text)
    except ValueError:
        sh.out("%% %s isn't an IPv6 prefix (with its host bits 0)." % text)
        return
    if net.prefixlen != 96:
        sh.out("% The prefix is a /96: callers' IPv4 addresses are its last 32 bits.")
        return
    if not net.is_global or net.subnet_of(ipaddress.IPv6Network("64:ff9b::/96")):
        sh.out("% The prefix is a global one of this server's (not the well-known 64:ff9b::/96).")
        return
    sh.config.nat64 = net
    sh.configured()
    if sh.server:
        sh.server.reconfigure()


async def c_no_nat64_prefix(sh):
    sh.config.nat64 = None
    sh.configured()
    if sh.server:
        sh.server.reconfigure()


async def c_forward(sh, proto, inside, port, outside):
    cfg = sh.config
    f = Forward(proto, inside, port, outside)
    if f in cfg.forwards:
        return
    if inside not in cfg.net or inside in (cfg.net.network_address, cfg.net.broadcast_address, cfg.gateway):
        sh.out("%% %s isn't an address of the pool (%s)." % (inside, cfg.net))
        return
    if not isinstance(sh, Replay) and not any(a.address == inside for a in cfg.users.values()):
        sh.out("%% %s is nobody's: give it to a user first (username NAME ip address %s)." % (inside, inside))
        return
    if outside in FORWARD_REFUSED or port == 25:
        sh.out("%% %s port %d isn't forwarded." % (proto, outside if outside in FORWARD_REFUSED else port))
        return
    for g in cfg.forwards:
        if g.proto == proto and g.outside == outside:
            sh.out("%% %s port %d goes to %s:%d already." % (proto, outside, g.inside, g.port))
            return
    if not isinstance(sh, Replay) and outside in listening(proto):
        sh.out("%% %s port %d is the server's own." % (proto, outside))
        return
    if len(cfg.forwards) >= FORWARDS_MAX:
        sh.out("% There are too many forwards.")
        return
    cfg.forwards.append(f)
    sh.configured()
    if sh.server:
        sh.server.reconfigure()


async def c_no_forward(sh, proto, inside, port, outside):
    f = Forward(proto, inside, port, outside)
    if f not in sh.config.forwards:
        sh.out("% There's no such forward.")
        return
    sh.config.forwards.remove(f)
    sh.configured()
    if sh.server:
        sh.server.reconfigure()


async def c_show_nat(sh):
    fs = sh.config.forwards
    if not fs:
        sh.out("No translations.")
        return
    sh.out("Pro  Inside global         Inside local          Outside local         Outside global")
    for f in fs:
        sh.out(
            "%-4s %-21s %-21s %-21s %s"
            % (f.proto, "Ethernet0:%d" % f.outside, "%s:%d" % (f.inside, f.port), "---", "---")
        )


async def c_show_nat64(sh):
    srv = sh.server
    if not srv or srv.nat64.prefix is None:
        sh.out("NAT64 isn't on (nat64 prefix stateful).")
        return
    now = time.monotonic()
    any_ = False
    for c in srv.callers():
        t = getattr(c, "nat64", None)
        sh.out(
            "Di%d %s: %s (%s), inbound %s"
            % (c.line, c.user, srv.address6(c), c.ip, "permitted" if srv.inbound6(c.user) else "refused")
        )
        if t is not None and t.by6:
            sh.out("  %-40s %-15s %s" % ("Remote IPv6", "Seen as", "Idle"))
            for a6, (a4, last) in reversed(t.by6.items()):
                sh.out(
                    "  %-40s %-15s %s"
                    % (ipaddress.IPv6Address(a6), ipaddress.IPv4Address(a4), hms(now - last))
                )
        any_ = True
    if not any_:
        sh.out("No callers.")


async def c_show_nat64_stats(sh):
    srv = sh.server
    cfg = sh.config
    sh.out("NAT64 prefix: %s" % (cfg.nat64 or "none"))
    if not srv:
        return
    st = srv.nat64.stats
    sh.out("  Translated: %d packets to callers, %d from them" % (st["in"], st["out"]))
    sh.out("  Refused: %d (to nobody, or to an account without ipv6 inbound)" % st["refused"])
    sh.out("  Dropped: %d malformed, untranslatable or mail" % st["dropped"])
    sh.out("  Unmapped: %d from callers to no host they know" % st["unmapped"])
    sh.out("  Too big for IPv6: %d" % st["too_big"])
    n = sum(len(getattr(c, "nat64").by6) for c in srv.callers() if getattr(c, "nat64", None))
    sh.out("  Mappings: %d" % n)


async def c_interface(sh):
    sh.mode = "config-if"


async def c_dhcp_pool(sh, name):
    if name != "DIALUP":
        sh.out("% There's one pool here, DIALUP.")
        return
    sh.mode = "config-dhcp"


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


# ---- interface Dialer0


async def c_description(sh, text):
    sh.config.description = printable(text, 200)
    sh.configured()


async def c_no_description(sh):
    sh.config.description = ""
    sh.configured()


async def c_bandwidth(sh, kbps):
    sh.config.bandwidth = kbps
    sh.configured()


async def c_no_bandwidth(sh):
    sh.config.bandwidth = Config(None, None).bandwidth
    sh.configured()


async def c_max_calls(sh, n):
    sh.config.max_calls = n
    sh.configured()


async def c_no_max_calls(sh):
    sh.config.max_calls = Config(None, None).max_calls
    sh.configured()


async def c_per_user(sh, n):
    sh.config.per_user = n
    sh.configured()


async def c_no_per_user(sh):
    sh.config.per_user = Config(None, None).per_user
    sh.configured()


async def c_shutdown(sh):
    cfg = sh.config
    if cfg.shutdown:
        return
    cfg.shutdown = True
    sh.configured()
    if sh.server:
        for c in sh.server.callers():
            sh.server.hang_up(c, "Dialer0 was shut down.")
        log.info("%LINK-5-CHANGED: Interface Dialer0, changed state to administratively down")


async def c_no_shutdown(sh):
    if sh.config.shutdown:
        sh.config.shutdown = False
        sh.configured()
        if sh.server:
            log.info("%LINK-3-UPDOWN: Interface Dialer0, changed state to up")


async def c_ip_address(sh, ip, mask):
    if ip != sh.config.gateway or mask != sh.config.net.netmask:
        sh.out("%% Dialer0's address is fixed: %s %s." % (sh.config.gateway, sh.config.net.netmask))


# ---- ip dhcp pool DIALUP


async def c_dns(sh, text):
    servers = []
    for tok, _ in tokens(text):
        try:
            servers.append(ipaddress.IPv4Address(tok))
        except ValueError:
            sh.out("%% %s isn't an IPv4 address." % tok)
            return
    if not 1 <= len(servers) <= 8:
        sh.out("% 1 to 8 DNS servers.")
        return
    sh.config.dns = servers
    sh.configured()


async def c_no_dns(sh):
    sh.config.dns = Config(None, None).dns
    sh.configured()


async def c_lease(sh, d, h=0, m=0):
    s = d * 86400 + h * 3600 + m * 60
    if s < 60:
        sh.out("% A lease is a minute at least.")
        return
    sh.config.lease = s
    sh.configured()


async def c_network(sh, ip, mask):
    if ip != sh.config.net.network_address or mask != sh.config.net.netmask:
        sh.out("%% The pool's network is fixed: %s %s." % (sh.config.net.network_address, sh.config.net.netmask))


async def c_router(sh, ip):
    if ip != sh.config.gateway:
        sh.out("%% The default router is fixed: %s." % sh.config.gateway)


# ---- line vty


async def c_exec_timeout(sh, m, s=0):
    sh.config.exec_timeout = min(m * 60 + s, 35791 * 60)
    sh.configured()


async def c_no_exec_timeout(sh):
    sh.config.exec_timeout = Config(None, None).exec_timeout
    sh.configured()


SUBMODE = [
    Cmd("exit", c_exit_config),
    Cmd("end", c_end),
    Cmd("do LINE", c_do),
]

TABLES = {
    "exec": [
        Cmd("enable", c_enable, 1),
        Cmd("disable", c_disable, 1),
        Cmd("exit", c_exit, 1),
        Cmd("logout", c_exit, 1),
        Cmd("quit", c_exit, 1),
        Cmd("show version", c_show_version, 1),
        Cmd("show clock", c_show_clock, 1),
        Cmd("show caller", c_show_caller, 1),
        Cmd("show caller user WORD", c_show_caller),
        Cmd("show users", c_show_users),
        Cmd("show interfaces", c_show_interfaces),
        Cmd("show interfaces Dialer0", c_show_interfaces),
        Cmd("show ip interface brief", c_show_ip_brief),
        Cmd("show ip dhcp binding", c_show_dhcp_binding),
        Cmd("show logging", c_show_logging),
        Cmd("show quota", c_show_quota),
        Cmd("show ip nat translations", c_show_nat),
        Cmd("show nat64 translations", c_show_nat64),
        Cmd("show nat64 statistics", c_show_nat64_stats),
        Cmd("show running-config", c_show_running),
        Cmd("show startup-config", c_show_startup),
        Cmd("write", c_write_memory),
        Cmd("write memory", c_write_memory),
        Cmd("write terminal", c_show_running),
        Cmd("copy running-config startup-config", c_copy_run_start),
        Cmd("clear line <1-254>", c_clear_line),
        Cmd("clear line vty <0-%d>" % (VTYS - 1), c_clear_vty),
        Cmd("clear caller user WORD", c_clear_caller),
        Cmd("clear quota user WORD", c_clear_quota),
        Cmd("configure terminal", c_configure),
    ],
    "config": [
        Cmd("exit", c_exit_config),
        Cmd("end", c_end),
        Cmd("do LINE", c_do),
        Cmd("version LINE", c_ignore, hidden=True),
        Cmd("hostname WORD", c_hostname),
        Cmd("enable secret LINE", c_enable_secret),
        Cmd("no enable secret", c_no_enable_secret),
        Cmd("username WORD LINE", c_username, arg=USERNAME_HELP),
        Cmd("no username WORD", c_no_username),
        Cmd("no username WORD LINE", c_no_username_limit, arg=LIMITS),
        Cmd("nat64 prefix stateful WORD", c_nat64_prefix, arg="X:X:X:X::/96"),
        Cmd("no nat64 prefix stateful", c_no_nat64_prefix),
        Cmd("ip nat inside source static tcp A.B.C.D <1-65535> interface Ethernet0 <1-65535>", lambda sh, *a: c_forward(sh, "tcp", *a)),
        Cmd("ip nat inside source static udp A.B.C.D <1-65535> interface Ethernet0 <1-65535>", lambda sh, *a: c_forward(sh, "udp", *a)),
        Cmd("no ip nat inside source static tcp A.B.C.D <1-65535> interface Ethernet0 <1-65535>", lambda sh, *a: c_no_forward(sh, "tcp", *a)),
        Cmd("no ip nat inside source static udp A.B.C.D <1-65535> interface Ethernet0 <1-65535>", lambda sh, *a: c_no_forward(sh, "udp", *a)),
        Cmd("interface Dialer0", c_interface),
        Cmd("ip dhcp pool WORD", c_dhcp_pool),
        Cmd("banner motd LINE", c_banner),
        Cmd("no banner motd", c_no_banner),
        Cmd("line vty <0-%d> <0-%d>" % (VTYS - 1, VTYS - 1), c_line_vty),
    ],
    "config-if": SUBMODE
    + [
        Cmd("description LINE", c_description),
        Cmd("no description", c_no_description),
        Cmd("bandwidth <8-1000000>", c_bandwidth),
        Cmd("no bandwidth", c_no_bandwidth),
        Cmd("max-calls <1-253>", c_max_calls),
        Cmd("max-calls per-user <1-16>", c_per_user),
        Cmd("no max-calls", c_no_max_calls),
        Cmd("no max-calls per-user", c_no_per_user),
        Cmd("shutdown", c_shutdown),
        Cmd("no shutdown", c_no_shutdown),
        Cmd("ip address A.B.C.D A.B.C.D", c_ip_address),
    ],
    "config-dhcp": SUBMODE
    + [
        Cmd("dns-server LINE", c_dns),
        Cmd("no dns-server", c_no_dns),
        Cmd("lease <0-365>", c_lease),
        Cmd("lease <0-365> <0-23>", c_lease),
        Cmd("lease <0-365> <0-23> <0-59>", c_lease),
        Cmd("network A.B.C.D A.B.C.D", c_network),
        Cmd("default-router A.B.C.D", c_router),
    ],
    "config-line": SUBMODE
    + [
        Cmd("exec-timeout <0-35791>", c_exec_timeout),
        Cmd("exec-timeout <0-35791> <0-59>", c_exec_timeout),
        Cmd("no exec-timeout", c_no_exec_timeout),
        Cmd("login local", c_ignore),
        Cmd("transport input telnet", c_ignore),
    ],
}
