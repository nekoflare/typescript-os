#!/usr/bin/env python3
"""A small IRC server to try mIRC on (make start-ircserver).

The guest reaches it at 10.0.2.2 (QEMU's user networking: mIRC's "Random
Local Server"); an IRC client on the host can join too, at 127.0.0.1, and
talk with the guest. It has things to try:

  #test       alice (op), bob, carol and ServBot, who answers !help
  #help       ServBot, for its commands
  #random     bots chatting, acting, coming and going, changing nicks
  #crowd      80 people, for the nick list's scroll bar
  #secret     +k: its key is "letmein"
  #vip        +i: ServBot invites you (!invite)
  #quiet      +m: only ops and voices speak (!voiceme)
  #full       +l 4, and full
  #banned     you're banned there (*!*@*)
  #tsos-NN    40 more channels, for List Channels

dave comes on IRC and goes every minute or so (put him in the notify list),
and every bot answers CTCP VERSION, PING, TIME, FINGER and CLIENTINFO.
"""
import argparse
import asyncio
import random
import time

SERVER = "irc.tsos.test"
NETWORK = "TSOSNet"
VERSION = "tsos-ircd-1.0"
CREATED = time.strftime("%a %b %d %Y at %H:%M:%S")

CHATTER = [
    "anyone tried the new kernel build?",
    "it boots in under a second here",
    "\x02bold\x02 claims need \x1fevidence\x1f",
    "\x034red\x03, \x033green\x03, \x032blue\x03 and \x038,1yellow on black\x03",
    "check https://example.com/ and www.example.org",
    "brb, coffee",
    "back",
    "lol",
    "does mIRC still have the trout?",
    "who wrote this server anyway",
    "\x0313,8pink on yellow\x0f is a crime",
    "ftp://ftp.example.com/pub/ has the files",
    "the quick brown fox jumps over the lazy dog " * 4,
    "TypeScript all the way down",
    ":)",
    "\x16reversed\x16 text, if your client does that",
]
ACTIONS = ["waves", "yawns", "is away: lunch", "sips coffee", "dances", "looks around", "hides behind the sofa"]
CROWD = """amber birch cedar delta ember fable garnet harbor indigo juniper kestrel lumen maple nectar onyx pepper quartz raven
sable thistle umber violet willow xenon yarrow zephyr acorn breeze cinder dusk ether fern glade hazel iris jasper koi lark
moss nettle orchid pine quill reed sage tansy ursa vale wren yew zinnia aspen bramble clover dune elm flint grove heath ivy
jade kelp lotus mint nova oak plum rowan""".split()


def lower(s):
    return s.lower()


def wildcard(mask):
    import re

    return re.compile("^" + "".join(".*" if c == "*" else "." if c == "?" else re.escape(c) for c in mask.lower()) + "$")


class User:
    def __init__(self, nick, user="", host="", real="", writer=None, bot=None):
        self.nick, self.user, self.host, self.real = nick, user, host, real
        self.writer = writer
        self.bot = bot
        self.registered = writer is None
        self.modes = set()
        self.channels = set()
        self.away = ""
        self.signon = int(time.time())
        self.idle = time.time()
        self.last_pong = time.time()

    @property
    def prefix(self):
        return f"{self.nick}!{self.user}@{self.host}"


class Channel:
    def __init__(self, name):
        self.name = name
        self.topic, self.topic_by, self.topic_at = "", "", 0
        self.modes = {"n", "t"}
        self.key = ""
        self.limit = 0
        self.bans = []
        self.members = []
        self.ops, self.voices, self.invited = set(), set(), set()
        self.created = int(time.time())

    def prefixes(self, u):
        return ("@" if u in self.ops else "") + ("+" if u in self.voices else "")


class Server:
    def __init__(self, chatter):
        self.users = {}
        self.channels = {}
        self.chatter = chatter

    # ---- sending

    def send(self, u, line):
        if u.writer is not None:
            try:
                u.writer.write((line[:510] + "\r\n").encode("utf-8", "replace"))
            except Exception:
                pass

    def num(self, u, code, *params):
        ps = list(params)
        if ps:
            ps[-1] = ":" + str(ps[-1])
        self.send(u, f":{SERVER} {code:03d} {u.nick or '*'} " + " ".join(str(p) for p in ps))

    def to_channel(self, ch, line, but=None):
        for m in ch.members:
            if m is not but:
                self.send(m, line)

    def to_common(self, u, line):
        """To everyone sharing a channel with u, and u."""
        seen = {u}
        self.send(u, line)
        for c in u.channels:
            for m in c.members:
                if m not in seen:
                    seen.add(m)
                    self.send(m, line)

    # ---- people and channels

    def find(self, nick):
        return self.users.get(lower(nick))

    def channel(self, name):
        return self.channels.get(lower(name))

    def add_bot(self, nick, handler=None, real="A bot"):
        u = User(nick, nick.lower()[:9], "bots.tsos.test", real, bot=handler)
        self.users[lower(nick)] = u
        return u

    def join(self, u, name, key="", quiet=False):
        ch = self.channel(name)
        if ch is None:
            ch = Channel(name)
            self.channels[lower(name)] = ch
            ch.ops.add(u)
        elif u in ch.members:
            return
        elif u.writer is not None:
            if any(wildcard(b[0]).match(u.prefix.lower()) for b in ch.bans) and u not in ch.invited:
                return self.num(u, 474, name, "Cannot join channel (+b)")
            if "i" in ch.modes and u not in ch.invited:
                return self.num(u, 473, name, "Cannot join channel (+i)")
            if ch.key and key != ch.key:
                return self.num(u, 475, name, "Cannot join channel (+k)")
            if ch.limit and len(ch.members) >= ch.limit:
                return self.num(u, 471, name, "Cannot join channel (+l)")
        ch.invited.discard(u)
        ch.members.append(u)
        u.channels.add(ch)
        if not quiet:
            self.to_channel(ch, f":{u.prefix} JOIN {ch.name}")
        if u.writer is not None:
            if ch.topic:
                self.num(u, 332, ch.name, ch.topic)
                self.num(u, 333, ch.name, ch.topic_by, ch.topic_at)
            self.names(u, ch)
        for m in list(ch.members):
            if m.bot is not None and m is not u and hasattr(m.bot, "joined"):
                m.bot.joined(ch, u)
        return ch

    def part(self, u, ch, why="", kicked_by=None):
        if u not in ch.members:
            return
        if kicked_by is not None:
            self.to_channel(ch, f":{kicked_by.prefix} KICK {ch.name} {u.nick} :{why or kicked_by.nick}")
        else:
            self.to_channel(ch, f":{u.prefix} PART {ch.name}" + (f" :{why}" if why else ""))
        ch.members.remove(u)
        ch.ops.discard(u)
        ch.voices.discard(u)
        u.channels.discard(ch)
        if not ch.members:
            del self.channels[lower(ch.name)]

    def quit(self, u, why):
        if self.users.get(lower(u.nick)) is not u:
            return
        seen = {u}
        for c in list(u.channels):
            for m in c.members:
                if m not in seen:
                    seen.add(m)
                    self.send(m, f":{u.prefix} QUIT :{why}")
            c.members.remove(u)
            c.ops.discard(u)
            c.voices.discard(u)
            if not c.members:
                del self.channels[lower(c.name)]
        u.channels.clear()
        del self.users[lower(u.nick)]

    def rename(self, u, new):
        self.to_common(u, f":{u.prefix} NICK :{new}")
        del self.users[lower(u.nick)]
        u.nick = new
        self.users[lower(new)] = u

    def say(self, u, target, text, notice=False):
        """u (a bot, or anyone) says text to a channel or a nick."""
        cmd = "NOTICE" if notice else "PRIVMSG"
        ch = self.channel(target)
        if ch is not None:
            self.to_channel(ch, f":{u.prefix} {cmd} {ch.name} :{text}", but=u)
            for m in list(ch.members):
                if m.bot is not None and m is not u and not notice:
                    m.bot.heard(u, ch, text)
            return
        t = self.find(target)
        if t is None:
            return
        self.send(t, f":{u.prefix} {cmd} {t.nick} :{text}")
        if t.bot is not None and not notice:
            t.bot.heard(u, None, text)

    def set_modes(self, by, ch, change):
        self.to_channel(ch, f":{by.prefix} MODE {ch.name} {change}")

    def names(self, u, ch):
        line = []
        for m in ch.members:
            line.append(("@" if m in ch.ops else "+" if m in ch.voices else "") + m.nick)
            if len(" ".join(line)) > 400:
                self.num(u, 353, "=", ch.name, " ".join(line))
                line = []
        if line:
            self.num(u, 353, "=", ch.name, " ".join(line))
        self.num(u, 366, ch.name, "End of /NAMES list.")

    # ---- a client's lines

    def welcome(self, u):
        u.registered = True
        self.num(u, 1, f"Welcome to the {NETWORK} IRC Network {u.prefix}")
        self.num(u, 2, f"Your host is {SERVER}, running version {VERSION}")
        self.num(u, 3, f"This server was created {CREATED}")
        self.send(u, f":{SERVER} 004 {u.nick} {SERVER} {VERSION} iwo biklmnopstv")
        self.num(u, 5, "CHANTYPES=#& PREFIX=(ov)@+ CHANMODES=b,k,l,imnpst", f"NETWORK={NETWORK} CASEMAPPING=ascii NICKLEN=30 TOPICLEN=390", "are supported by this server")
        self.lusers(u)
        self.motd(u)
        bot = self.find("ServBot")
        if bot is not None:
            self.send(u, f":{bot.prefix} NOTICE {u.nick} :Welcome, {u.nick}! Try /join #test, or /msg ServBot !help")

    def lusers(self, u):
        people = [x for x in self.users.values() if x.writer is not None]
        self.num(u, 251, f"There are {len(people)} users and {len(self.users) - len(people)} invisible on 1 servers")
        self.num(u, 252, 1, "operator(s) online")
        self.num(u, 254, len(self.channels), "channels formed")
        self.num(u, 255, f"I have {len(self.users)} clients and 0 servers")

    def motd(self, u):
        self.num(u, 375, f"- {SERVER} Message of the day - ")
        for l in __doc__.strip().splitlines():
            self.num(u, 372, f"- {l}")
        self.num(u, 376, "End of /MOTD command.")

    def handle(self, u, line):
        prefix_cut = line.split(" ", 1)[1] if line.startswith(":") and " " in line else line
        if " :" in prefix_cut:
            head, trail = prefix_cut.split(" :", 1)
            p = head.split() + [trail]
        else:
            p = prefix_cut.split()
        if not p:
            return
        cmd = p[0].upper()
        a = p[1:]
        u.idle = time.time() if cmd in ("PRIVMSG", "NOTICE") else u.idle
        if not u.registered and cmd not in ("NICK", "USER", "PASS", "CAP", "PING", "PONG", "QUIT"):
            return self.num(u, 451, "You have not registered")
        f = getattr(self, "c_" + cmd.lower(), None)
        if f is None:
            return self.num(u, 421, cmd, "Unknown command")
        f(u, a)

    def need(self, u, a, n, cmd):
        if len(a) < n:
            self.num(u, 461, cmd, "Not enough parameters")
            return False
        return True

    def c_cap(self, u, a):
        if a and a[0].upper() == "LS":
            self.send(u, f":{SERVER} CAP * LS :")

    def c_pass(self, u, a):
        pass

    def c_nick(self, u, a):
        if not a:
            return self.num(u, 431, "No nickname given")
        new = a[0][:30]
        import re

        if not re.match(r"^[A-Za-z\[\]\\`_^{|}][A-Za-z0-9\[\]\\`_^{|}-]*$", new):
            return self.num(u, 432, new, "Erroneous Nickname")
        other = self.find(new)
        if other is not None and other is not u:
            return self.num(u, 433, new, "Nickname is already in use.")
        if not u.registered:
            if u.nick:
                del self.users[lower(u.nick)]
            u.nick = new
            self.users[lower(new)] = u
            if u.user:
                self.welcome(u)
        else:
            self.rename(u, new)

    def c_user(self, u, a):
        if not self.need(u, a, 4, "USER"):
            return
        if u.registered:
            return self.num(u, 462, "You may not reregister")
        u.user = "~" + a[0][:9]
        u.real = a[3]
        if u.nick:
            self.welcome(u)

    def c_ping(self, u, a):
        self.send(u, f":{SERVER} PONG {SERVER} :{a[0] if a else ''}")

    def c_pong(self, u, a):
        u.last_pong = time.time()

    def c_quit(self, u, a):
        self.send(u, f"ERROR :Closing Link: {u.host} (Quit: {a[0] if a else ''})")
        self.quit(u, "Quit: " + (a[0] if a else ""))
        if u.writer is not None:
            u.writer.close()

    def c_join(self, u, a):
        if not self.need(u, a, 1, "JOIN"):
            return
        if a[0] == "0":
            for c in list(u.channels):
                self.part(u, c)
            return
        keys = a[1].split(",") if len(a) > 1 else []
        for i, name in enumerate(a[0].split(",")):
            if name[:1] not in "#&" or len(name) < 2 or " " in name or "," in name:
                self.num(u, 403, name, "No such channel")
                continue
            self.join(u, name, keys[i] if i < len(keys) else "")

    def c_part(self, u, a):
        if not self.need(u, a, 1, "PART"):
            return
        for name in a[0].split(","):
            ch = self.channel(name)
            if ch is None:
                self.num(u, 403, name, "No such channel")
            elif u not in ch.members:
                self.num(u, 442, name, "You're not on that channel")
            else:
                self.part(u, ch, a[1] if len(a) > 1 else "")

    def c_kick(self, u, a):
        if not self.need(u, a, 2, "KICK"):
            return
        ch = self.channel(a[0])
        if ch is None:
            return self.num(u, 403, a[0], "No such channel")
        if u not in ch.ops:
            return self.num(u, 482, ch.name, "You're not channel operator")
        t = self.find(a[1])
        if t is None or t not in ch.members:
            return self.num(u, 441, a[1], ch.name, "They aren't on that channel")
        self.part(t, ch, a[2] if len(a) > 2 else u.nick, kicked_by=u)

    def c_topic(self, u, a):
        if not self.need(u, a, 1, "TOPIC"):
            return
        ch = self.channel(a[0])
        if ch is None:
            return self.num(u, 403, a[0], "No such channel")
        if len(a) == 1:
            if not ch.topic:
                return self.num(u, 331, ch.name, "No topic is set.")
            self.num(u, 332, ch.name, ch.topic)
            return self.num(u, 333, ch.name, ch.topic_by, ch.topic_at)
        if u not in ch.members:
            return self.num(u, 442, ch.name, "You're not on that channel")
        if "t" in ch.modes and u not in ch.ops:
            return self.num(u, 482, ch.name, "You're not channel operator")
        self.set_topic(u, ch, a[1][:390])

    def set_topic(self, u, ch, text):
        ch.topic, ch.topic_by, ch.topic_at = text, u.nick, int(time.time())
        self.to_channel(ch, f":{u.prefix} TOPIC {ch.name} :{text}")

    def c_mode(self, u, a):
        if not self.need(u, a, 1, "MODE"):
            return
        target = a[0]
        if target[:1] not in "#&":
            t = self.find(target)
            if t is None:
                return self.num(u, 401, target, "No such nick/channel")
            if t is not u:
                return self.num(u, 502, "Can't change mode for other users")
            if len(a) == 1:
                return self.num(u, 221, "+" + "".join(sorted(u.modes)))
            on, done = True, ""
            for c in a[1]:
                if c in "+-":
                    on = c == "+"
                elif c in "iw" and (c in u.modes) != on:
                    (u.modes.add if on else u.modes.discard)(c)
                    done += ("+" if on else "-") + c
                elif c not in "iw":
                    self.num(u, 501, "Unknown MODE flag")
            if done:
                self.send(u, f":{u.prefix} MODE {u.nick} :{done}")
            return
        ch = self.channel(target)
        if ch is None:
            return self.num(u, 403, target, "No such channel")
        if len(a) == 1:
            modes = "+" + "".join(sorted(ch.modes)) + ("k" if ch.key else "") + ("l" if ch.limit else "")
            args = ([ch.key] if ch.key else []) + ([str(ch.limit)] if ch.limit else [])
            self.send(u, f":{SERVER} 324 {u.nick} {ch.name} {' '.join([modes] + args)}")
            return self.num(u, 329, ch.name, ch.created)
        if a[1].lstrip("+") == "b" and len(a) == 2:
            for mask, by, at in ch.bans:
                self.num(u, 367, ch.name, mask, by, at)
            return self.num(u, 368, ch.name, "End of Channel Ban List")
        if u not in ch.ops:
            return self.num(u, 482, ch.name, "You're not channel operator")
        self.apply_modes(u, ch, a[1], a[2:])

    def apply_modes(self, u, ch, modes, args):
        on, out, out_args = True, "", []
        sign = ""
        args = list(args)
        for c in modes:
            if c in "+-":
                on = c == "+"
                continue
            def emit(arg=None):
                nonlocal out, sign
                s = "+" if on else "-"
                if s != sign:
                    out += s
                    sign = s
                out += c
                if arg is not None:
                    out_args.append(arg)
            if c in "ov":
                if not args:
                    continue
                t = self.find(args.pop(0))
                if t is None or t not in ch.members:
                    self.num(u, 441, t.nick if t else "?", ch.name, "They aren't on that channel")
                    continue
                s = ch.ops if c == "o" else ch.voices
                (s.add if on else s.discard)(t)
                emit(t.nick)
            elif c == "b":
                if not args:
                    for mask, by, at in ch.bans:
                        self.num(u, 367, ch.name, mask, by, at)
                    self.num(u, 368, ch.name, "End of Channel Ban List")
                    continue
                mask = args.pop(0)
                if on and not any(b[0] == mask for b in ch.bans):
                    ch.bans.append((mask, u.nick, int(time.time())))
                elif not on:
                    ch.bans = [b for b in ch.bans if b[0] != mask]
                emit(mask)
            elif c == "k":
                if on:
                    if not args:
                        continue
                    ch.key = args.pop(0)
                    emit(ch.key)
                else:
                    if args:
                        args.pop(0)
                    ch.key = ""
                    emit("*")
            elif c == "l":
                if on:
                    if not args or not args[0].isdigit():
                        continue
                    ch.limit = int(args.pop(0))
                    emit(str(ch.limit))
                else:
                    ch.limit = 0
                    emit()
            elif c in "imnpst":
                (ch.modes.add if on else ch.modes.discard)(c)
                emit()
            else:
                self.num(u, 472, c, "is unknown mode char to me")
        if out:
            self.set_modes(u, ch, " ".join([out] + out_args))

    def c_privmsg(self, u, a, notice=False):
        cmd = "NOTICE" if notice else "PRIVMSG"
        if not a:
            return self.num(u, 411, f"No recipient given ({cmd})")
        if len(a) < 2:
            return self.num(u, 412, "No text to send")
        for target in a[0].split(","):
            ch = self.channel(target)
            if ch is not None:
                if u not in ch.members and "n" in ch.modes:
                    self.num(u, 404, ch.name, "Cannot send to channel")
                    continue
                if "m" in ch.modes and u not in ch.ops and u not in ch.voices:
                    self.num(u, 404, ch.name, "Cannot send to channel (+m)")
                    continue
                self.say(u, ch.name, a[1], notice)
                continue
            t = self.find(target)
            if t is None:
                self.num(u, 401, target, "No such nick/channel")
                continue
            if t.away and not notice:
                self.num(u, 301, t.nick, t.away)
            self.say(u, t.nick, a[1], notice)

    def c_notice(self, u, a):
        self.c_privmsg(u, a, notice=True)

    def c_names(self, u, a):
        if not a:
            return self.num(u, 366, "*", "End of /NAMES list.")
        for name in a[0].split(","):
            ch = self.channel(name)
            if ch is None:
                self.num(u, 366, name, "End of /NAMES list.")
            else:
                self.names(u, ch)

    def c_list(self, u, a):
        self.num(u, 321, "Channel", "Users  Name")
        for ch in sorted(self.channels.values(), key=lambda c: c.name.lower()):
            if "s" in ch.modes and u not in ch.members:
                continue
            self.num(u, 322, ch.name, len(ch.members), ch.topic)
        self.num(u, 323, "End of /LIST")

    def c_who(self, u, a):
        mask = a[0] if a else "*"
        ch = self.channel(mask)
        people = ch.members if ch is not None else [x for x in self.users.values() if wildcard(mask).match(x.nick.lower())]
        for m in people[:200]:
            where = ch.name if ch is not None else (next(iter(m.channels)).name if m.channels else "*")
            flags = ("G" if m.away else "H") + ("@" if ch is not None and m in ch.ops else "+" if ch is not None and m in ch.voices else "")
            self.num(u, 352, where, m.user, m.host, SERVER, m.nick, flags, f"0 {m.real}")
        self.num(u, 315, mask, "End of /WHO list.")

    def c_whois(self, u, a):
        if not self.need(u, a, 1, "WHOIS"):
            return
        nick = a[-1]
        t = self.find(nick)
        if t is None:
            self.num(u, 401, nick, "No such nick/channel")
            return self.num(u, 318, nick, "End of /WHOIS list.")
        self.num(u, 311, t.nick, t.user, t.host, "*", t.real)
        if t.channels:
            self.num(u, 319, t.nick, " ".join(c.prefixes(t)[:1] + c.name for c in t.channels))
        self.num(u, 312, t.nick, SERVER, f"{NETWORK} test server")
        if t.away:
            self.num(u, 301, t.nick, t.away)
        if t.nick == "ServBot":
            self.num(u, 313, t.nick, "is an IRC Operator")
        self.num(u, 317, t.nick, int(time.time() - t.idle), t.signon, "seconds idle, signon time")
        self.num(u, 318, t.nick, "End of /WHOIS list.")

    def c_whowas(self, u, a):
        if not self.need(u, a, 1, "WHOWAS"):
            return
        self.num(u, 406, a[0], "There was no such nickname")
        self.num(u, 369, a[0], "End of WHOWAS")

    def c_ison(self, u, a):
        nicks = " ".join(a).split()
        self.num(u, 303, " ".join(self.find(n).nick for n in nicks if self.find(n) is not None))

    def c_userhost(self, u, a):
        out = []
        for n in a[:5]:
            t = self.find(n)
            if t is not None:
                out.append(f"{t.nick}={'-' if t.away else '+'}{t.user}@{t.host}")
        self.num(u, 302, " ".join(out))

    def c_away(self, u, a):
        u.away = a[0] if a and a[0] else ""
        if u.away:
            self.num(u, 306, "You have been marked as being away")
        else:
            self.num(u, 305, "You are no longer marked as being away")

    def c_invite(self, u, a):
        if not self.need(u, a, 2, "INVITE"):
            return
        t = self.find(a[0])
        ch = self.channel(a[1])
        if t is None:
            return self.num(u, 401, a[0], "No such nick/channel")
        if ch is not None:
            if u not in ch.members:
                return self.num(u, 442, ch.name, "You're not on that channel")
            if "i" in ch.modes and u not in ch.ops:
                return self.num(u, 482, ch.name, "You're not channel operator")
            ch.invited.add(t)
        self.num(u, 341, t.nick, a[1])
        self.send(t, f":{u.prefix} INVITE {t.nick} :{a[1]}")

    def c_motd(self, u, a):
        self.motd(u)

    def c_lusers(self, u, a):
        self.lusers(u)

    def c_time(self, u, a):
        self.num(u, 391, SERVER, time.strftime("%A %B %d %Y -- %H:%M:%S %z"))

    def c_version(self, u, a):
        self.num(u, 351, VERSION + ".", SERVER, "A small server for trying mIRC")

    def c_admin(self, u, a):
        self.num(u, 256, SERVER, "Administrative info")
        self.num(u, 257, "TypeScriptOS")
        self.num(u, 258, "make start-ircserver")
        self.num(u, 259, "nobody@tsos.test")

    def c_info(self, u, a):
        for l in ["tsos-ircd: kernel/tools/ircserver.py", "Made for trying mIRC on TypeScriptOS."]:
            self.num(u, 371, l)
        self.num(u, 374, "End of /INFO list.")

    def c_wallops(self, u, a):
        self.num(u, 481, "Permission Denied- You're not an IRC operator")

    def c_oper(self, u, a):
        self.num(u, 491, "No O-lines for your host")


def ctcp_reply(server, bot, who, text):
    """A bot's answer to a CTCP, if text is one."""
    if not (text.startswith("\x01") and text.endswith("\x01")):
        return False
    body = text.strip("\x01")
    cmd, _, arg = body.partition(" ")
    cmd = cmd.upper()
    replies = {
        "VERSION": f"{VERSION} bot ({bot.nick})",
        "PING": arg,
        "TIME": time.strftime("%a %b %d %H:%M:%S %Y"),
        "FINGER": f"{bot.nick} ({bot.real}) Idle 0 seconds",
        "CLIENTINFO": "ACTION CLIENTINFO FINGER PING TIME VERSION",
    }
    if cmd in replies:
        server.say(bot, who.nick, f"\x01{cmd} {replies[cmd]}\x01", notice=True)
    return True


class Bot:
    def __init__(self, server, nick, real="A bot"):
        self.s = server
        self.u = server.add_bot(nick, self, real)

    def later(self, secs, f, *args):
        asyncio.get_running_loop().call_later(secs, lambda: f(*args) if self.s.find(self.u.nick) is self.u else None)

    def heard(self, who, ch, text):
        if ctcp_reply(self.s, self.u, who, text):
            return
        if ch is None and who.writer is not None:
            self.later(1, self.s.say, self.u, who.nick, f"I'm only a bot, {who.nick}. ServBot knows things: /msg ServBot !help")

    def joined(self, ch, who):
        pass


class Greeter(Bot):
    """alice: greets people joining #test, and answers being named."""

    def joined(self, ch, who):
        if who.writer is not None and lower(ch.name) == "#test":
            self.later(1.5, self.s.say, self.u, ch.name, f"hi {who.nick}! welcome to {ch.name} \x033:)")

    def heard(self, who, ch, text):
        if ctcp_reply(self.s, self.u, who, text):
            return
        if ch is not None and who.writer is not None and self.u.nick.lower() in text.lower():
            self.later(1, self.s.say, self.u, ch.name, f"{who.nick}: yes? I'm here")
        elif ch is None and who.writer is not None:
            self.later(1, self.s.say, self.u, who.nick, f"hey {who.nick}, what's up? (I just echo: {text})")


class ServBot(Bot):
    HELP = [
        "\x02ServBot\x02 commands (in a channel or /msg ServBot):",
        "!time !colors !format !action !url !long !flood [n] !notice !ctcp !highlight",
        "!opme !deopme !voiceme !kickme !banme !unbanme !topic <text> !modes",
        "!invite (to #vip) !key (#secret's) !nick !query !join !part !away !back",
    ]

    def heard(self, who, ch, text):
        if ctcp_reply(self.s, self.u, who, text):
            return
        if not text.startswith("!"):
            if ch is None and who.writer is not None:
                self.later(0.5, self.s.say, self.u, who.nick, "Say !help for what I do.")
            return
        cmd, _, arg = text[1:].partition(" ")
        to = ch.name if ch is not None else who.nick
        self.later(0.3, self.run, who, ch, to, cmd.lower(), arg.strip())

    def run(self, who, ch, to, cmd, arg):
        s, me = self.s, self.u
        say = lambda t: s.say(me, to, t)
        here = ch if ch is not None else s.channel("#test")
        if cmd == "help":
            for l in self.HELP:
                s.say(me, who.nick, l, notice=True)
        elif cmd == "time":
            say(time.strftime("It's %H:%M:%S on %A, %d %B %Y"))
        elif cmd == "colors":
            say(" ".join(f"\x03{i},{0 if i else 15} {i:02d} \x03" for i in range(16)))
            say(" ".join(f"\x03{i:02d}{i:02d}\x03" for i in range(16)))
        elif cmd == "format":
            say("\x02bold\x02 \x1funderline\x1f \x16reverse\x16 \x034,1color\x03 \x02\x1fbold underline\x0f plain")
        elif cmd == "action":
            say(f"\x01ACTION slaps {who.nick} around a bit with a large trout\x01")
        elif cmd == "url":
            say("Links: https://example.com/path?q=1 http://10.0.2.2:8642/ www.example.org ftp://ftp.example.com/pub/")
        elif cmd == "long":
            say("This is a long line to see words wrap. " * 12)
        elif cmd == "flood":
            n = min(50, int(arg) if arg.isdigit() else 20)
            for i in range(1, n + 1):
                say(f"line {i} of {n}")
        elif cmd == "notice":
            s.say(me, who.nick, "This is a notice, to you alone.", notice=True)
        elif cmd == "ctcp":
            s.say(me, who.nick, "\x01VERSION\x01")
        elif cmd == "highlight":
            say(f"{who.nick}: this line names you")
        elif cmd in ("opme", "deopme", "voiceme") and here is not None and who in here.members:
            s.apply_modes(me, here, ("-o" if cmd == "deopme" else "+o" if cmd == "opme" else "+v"), [who.nick])
        elif cmd == "kickme" and here is not None and who in here.members:
            s.part(who, here, "You asked for it", kicked_by=me)
        elif cmd == "banme" and here is not None:
            s.apply_modes(me, here, "+b", [f"*!*{who.user}@{who.host}"])
        elif cmd == "unbanme" and here is not None:
            s.apply_modes(me, here, "-b", [f"*!*{who.user}@{who.host}"])
        elif cmd == "topic" and here is not None:
            s.set_topic(me, here, arg or f"Topic set by ServBot for {who.nick} at {time.strftime('%H:%M')}")
        elif cmd == "modes" and here is not None:
            s.apply_modes(me, here, "+ntl", ["50"])
        elif cmd == "invite":
            vip = s.channel("#vip")
            if vip is not None:
                vip.invited.add(who)
                s.send(who, f":{me.prefix} INVITE {who.nick} :#vip")
        elif cmd == "key":
            s.say(me, who.nick, "#secret's key is letmein: /join #secret letmein", notice=True)
        elif cmd == "nick":
            new = "ServBot2" if me.nick == "ServBot" else "ServBot"
            if s.find(new) is None:
                s.rename(me, new)
                self.later(5, lambda: s.find("ServBot") is None and s.rename(me, "ServBot"))
        elif cmd == "query":
            s.say(me, who.nick, f"Hello {who.nick}, this is a query window.")
        elif cmd == "join":
            s.join(me, "#botjoin")
            say("I'm in #botjoin now")
        elif cmd == "part" and ch is not None and lower(ch.name) not in ("#test", "#help"):
            s.part(me, ch, "Bye!")
        elif cmd == "away":
            me.away = "Gone fishing"
            say("I'm away now (whois me)")
        elif cmd == "back":
            me.away = ""
            say("I'm back")
        else:
            s.say(me, who.nick, f"I don't know !{cmd}. Say !help.", notice=True)


async def chatter(server, bots):
    """Things happening in #random and #test now and then."""
    while True:
        await asyncio.sleep(random.uniform(8, 25))
        live = [b for b in bots if server.find(b.u.nick) is b.u]
        if not live:
            continue
        b = random.choice(live)
        u = b.u
        ch = random.choice([c for c in (server.channel("#random"), server.channel("#test")) if c is not None])
        r = random.random()
        if u not in ch.members:
            server.join(u, ch.name)
        elif r < 0.55:
            server.say(u, ch.name, random.choice(CHATTER))
        elif r < 0.7:
            server.say(u, ch.name, f"\x01ACTION {random.choice(ACTIONS)}\x01")
        elif r < 0.78:
            new = u.nick + "_" if not u.nick.endswith("_") else u.nick.rstrip("_")
            if server.find(new) is None:
                server.rename(u, new)
        elif r < 0.86:
            server.part(u, ch, random.choice(["", "bbl", "off to work"]))
        elif r < 0.92 and server.find("alice") is not None and server.find("alice") in ch.ops and u.nick != "alice":
            server.apply_modes(server.find("alice"), ch, random.choice(["+v", "-v"]), [u.nick])
        elif r < 0.96 and server.find("alice") is not None and server.find("alice") in ch.ops:
            server.set_topic(server.find("alice"), ch, random.choice(["Welcome!", "Be nice", "Testing mIRC on TypeScriptOS", "\x02Topic\x02 with \x034color"]))
        else:
            server.say(u, ch.name, random.choice(CHATTER), notice=True)


async def dave(server):
    """dave comes and goes: for the notify list."""
    while True:
        await asyncio.sleep(random.uniform(40, 80))
        u = server.find("dave")
        if u is None:
            d = Bot(server, "dave", "Dave, who comes and goes")
            server.join(d.u, "#random")
        else:
            server.quit(u, random.choice(["Quit: Leaving", "Ping timeout: 240 seconds", "Quit: shutting down"]))


def populate(server):
    bot = ServBot(server, "ServBot", "Your friendly test bot")
    for name in ("#test", "#help"):
        server.join(bot.u, name)
    alice = Greeter(server, "alice", "Alice Liddell")
    server.join(alice.u, "#test")
    c = server.channel("#test")
    c.ops = {bot.u, alice.u}
    server.set_topic(alice.u, c, "Testing mIRC on TypeScriptOS | https://example.com | say !help")
    bob = Bot(server, "bob", "Bob")
    carol = Bot(server, "carol", "Carol")
    eve = Bot(server, "eve", "Eve, listening")
    for b in (bob, carol):
        server.join(b.u, "#test")
    c.voices.add(bob.u)
    server.set_topic(bot.u, server.channel("#help"), "Ask ServBot: !help")
    for b in (alice, bob, carol, eve):
        server.join(b.u, "#random")
    server.set_topic(alice.u, server.channel("#random"), "Anything goes")
    Bot(server, "dave", "Dave, who comes and goes")
    server.join(server.find("dave"), "#random")

    crowd = [Bot(server, n, f"{n.capitalize()} of the crowd") for n in CROWD]
    for i, b in enumerate(crowd):
        server.join(b.u, "#crowd")
        if i % 9 == 0:
            server.channel("#crowd").ops.add(b.u)
        elif i % 4 == 0:
            server.channel("#crowd").voices.add(b.u)
    server.set_topic(crowd[0].u, server.channel("#crowd"), f"{len(crowd)} people, for the nick list")

    def special(name, topic, who, setup):
        server.join(who.u, name)
        ch = server.channel(name)
        server.set_topic(who.u, ch, topic)
        setup(ch)

    special("#secret", "You found it (key: letmein)", bot, lambda ch: setattr(ch, "key", "letmein"))
    special("#vip", "Invited guests only", bot, lambda ch: ch.modes.add("i"))
    special("#quiet", "+m: ask ServBot to !voiceme", bot, lambda ch: ch.modes.add("m"))

    def full(ch):
        for b in crowd[:3]:
            server.join(b.u, "#full")
        ch.limit = 4

    special("#full", "+l 4: no room", bot, full)
    special("#banned", "You can't come in", bot, lambda ch: ch.bans.append(("*!~*@*", "ServBot", int(time.time()))))
    for i in range(1, 41):
        name = f"#tsos-{i:02d}"
        members = random.sample(crowd, random.randint(1, 25))
        for b in members:
            server.join(b.u, name)
        server.set_topic(members[0].u, server.channel(name), random.choice(["Kernel talk", "Drivers", "Off topic", "Music", "Retro computing", "Help with ports", "Games", "\x034Red\x03 topic", ""]) + f" ({i})")
    return [alice, bob, carol, eve]


async def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=6667)
    ap.add_argument("--quiet", action="store_true", help="no chatter in #random and #test")
    opts = ap.parse_args()
    server = Server(not opts.quiet)
    talkers = populate(server)

    async def client(reader, writer):
        peer = writer.get_extra_info("peername")
        u = User("", host=peer[0] if peer else "unknown", writer=writer)
        u.registered = False
        print(f"connection from {u.host}", flush=True)
        server.send(u, f":{SERVER} NOTICE AUTH :*** Looking up your hostname...")
        server.send(u, f":{SERVER} NOTICE AUTH :*** Found your hostname")

        async def pinger():
            while True:
                await asyncio.sleep(90)
                if time.time() - u.last_pong > 240:
                    server.quit(u, "Ping timeout: 240 seconds")
                    writer.close()
                    return
                server.send(u, f"PING :{SERVER}")

        ping = asyncio.create_task(pinger())
        try:
            while True:
                raw = await reader.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", "replace").rstrip("\r\n")
                if len(raw) > 4096:
                    break
                print(f"{u.nick or '?'} > {line}", flush=True)
                u.last_pong = time.time()
                server.handle(u, line)
                await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            ping.cancel()
            if u.nick and server.find(u.nick) is u:
                server.quit(u, "Connection closed")
            writer.close()
            print(f"{u.nick or u.host} left", flush=True)

    srv = await asyncio.start_server(client, opts.host, opts.port)
    print(f"{SERVER} on {opts.host}:{opts.port}: the guest connects to 10.0.2.2 {opts.port} (/server 10.0.2.2)", flush=True)
    if server.chatter:
        asyncio.create_task(chatter(server, talkers))
    asyncio.create_task(dave(server))
    async with srv:
        await srv.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
