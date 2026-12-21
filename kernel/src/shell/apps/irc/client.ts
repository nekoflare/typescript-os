// mIRC's insides: a connection to a server, the windows what's said goes to
// (the status window, channels, queries, the channels list), what each
// event looks like there (mIRC 5's "*** Joins: nick (user@host)" lines, in
// its default colors), and the scripting that ties it together: commands,
// identifiers ($1, $$?="prompt", #, $nick...), aliases, popups, remote
// events, users, variables and timers.
import { print } from "jsos:intrinsics";
import { ANY, formatIp } from "@/net/addr";
import type { IpAddress } from "@/net/addr";
import { lookup } from "@/net/dns";
import { TcpServer, TcpSocket } from "@/net/socket";
import { NetError } from "@/net/stack";
import {
  clearInterval,
  clearTimeout,
  queueMicrotask,
  setInterval,
  setTimeout,
} from "@/globals";
import { FsError, join } from "@/fs/client";
import { currentUser, sessionFiles } from "@/session";
import {
  CTCP,
  ctcpOf,
  ctime,
  decodeLine,
  dmy,
  duration,
  encodeLine,
  hhmm,
  hhmmss,
  isChannel,
  lc,
  parseLine,
  sameName,
  splitModes,
  strip,
  wildcard,
} from "./protocol";
import type { Message, Run } from "./protocol";
import { portsOf, saveSettings } from "./settings";
import type { PopupKind, Settings } from "./settings";

// mIRC's default colors for each kind of line.
export const C = {
  normal: 1,
  own: 1,
  action: 6,
  ctcp: 4,
  highlight: 4,
  info: 2,
  info2: 12,
  invite: 3,
  join: 3,
  kick: 3,
  mode: 3,
  nick: 3,
  notice: 5,
  notify: 4,
  other: 6,
  part: 3,
  quit: 2,
  topic: 3,
  wallops: 5,
  whois: 1,
};

export type Line = {
  text: string;
  color: number;
  /** Wrapped rows, for the width they were wrapped at. */ wrapped?: {
    cols: number;
    rows: Run[][];
  };
};

/** 0: nothing new; 1: an event (a join, a part); 2: a message; 3: a message that names you. */
export type Activity = 0 | 1 | 2 | 3;

export type Member = { nick: string; prefixes: string; address: string };
export type ListEntry = { name: string; users: number; topic: string };

export type Kind = "status" | "channel" | "query" | "list";

let nextId = 1;

export class Win {
  readonly id = nextId++;
  lines: Line[] = [];
  activity: Activity = 0;
  /** Bumped on every change, for what draws it. */
  version = 0;
  // A channel's
  topic = "";
  topicBy = "";
  modes = "";
  key = "";
  limit = "";
  joined = false;
  members = new Map<string, Member>();
  bans: { mask: string; by: string; at: number }[] = [];
  // A query's
  address = "";
  // The channels list's
  entries: ListEntry[] = [];
  constructor(
    public kind: Kind,
    public name: string,
  ) {}
}

const MAX_LINES = 1000;
/** What a server may send before a line's end before we stop listening. */
const MAX_LINE = 16384;

class Halt extends Error {}

export type Prompt = (title: string, text: string) => Promise<string | null>;

/** What the window does for the client. */
export type Ui = {
  /** A window was opened (focus it if `focus`). */
  opened(w: Win, focus: boolean): void;
  closed(w: Win): void;
  focus(w: Win): void;
  prompt: Prompt;
  message(text: string): void;
  openUrl(url: string): void;
  beep(): void;
  channelCentral(w: Win): void;
  folder(): void;
  urls(): void;
  exit(): void;
};

export type Timer = {
  name: string;
  reps: number;
  ms: number;
  cmd: string;
  handle: number;
  win: Win;
};

export type Ctx = {
  win: Win;
  nick?: string;
  address?: string;
  chan?: string;
  params?: string[];
  text?: string;
  target?: string;
};

const URL_RE =
  /\b((?:https?|ftp):\/\/[^\s"<>\x01-\x1f]+|www\.[^\s"<>\x01-\x1f]+)/gi;

export class Irc {
  readonly windows: Win[] = [];
  readonly status = new Win("status", "Status");
  active: Win = this.status;

  state: "disconnected" | "connecting" | "connected" = "disconnected";
  /** Registered (001 came). */
  registered = false;
  me = "";
  /** The server as asked for, and its name as it says it. */
  host = "";
  port = 6667;
  serverName = "";
  network = "";
  localIp: IpAddress = 0;
  usermodes = "";
  away = false;
  private sock: TcpSocket | null = null;
  private identd: TcpServer | null = null;
  private userQuit = false;
  private tries = 0;
  private retryTimer: number | undefined;
  private notifyTimer: number | undefined;
  private notified = new Set<string>();
  private nickTries = 0;
  /** WHO/MODE/ISON we asked for ourselves: their replies don't show. */
  private quietWho = new Set<string>();
  private quietMode = new Set<string>();
  private quietIson = 0;
  private ctcpPings = new Map<string, number>();
  /** The server's ISUPPORT. */
  chanTypes = "#&";
  prefixModes = "ov";
  prefixChars = "@+";
  listModes = "b";
  argModes = "k";
  setArgModes = "l";
  ignores: string[] = [];
  timers: Timer[] = [];
  private listeners = new Set<() => void>();
  private pending = false;
  private logs = new Map<string, Promise<void>>();

  constructor(
    public settings: Settings,
    private ui: Ui,
  ) {
    this.windows.push(this.status);
    this.me = settings.nick;
  }

  // ---- telling the window

  onChange(f: () => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }
  changed(): void {
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      this.pending = false;
      for (const f of this.listeners) f();
    });
  }
  setUi(ui: Ui): void {
    this.ui = ui;
  }
  save(): void {
    void saveSettings(this.settings);
  }

  // ---- windows

  find(name: string, kind?: Kind): Win | undefined {
    return this.windows.find(
      (w) =>
        (kind === undefined || w.kind === kind) &&
        w.kind !== "status" &&
        w.kind !== "list" &&
        sameName(w.name, name),
    );
  }
  private channel(name: string): Win | undefined {
    return this.find(name, "channel");
  }
  open(kind: Kind, name: string, focus: boolean): Win {
    const had =
      kind === "list"
        ? this.windows.find((w) => w.kind === "list")
        : this.find(name, kind);
    if (had !== undefined) {
      if (focus) this.ui.focus(had);
      return had;
    }
    const w = new Win(kind, name);
    this.windows.push(w);
    this.ui.opened(w, focus);
    this.changed();
    return w;
  }
  /** Closes a window: a channel's is parted. */
  close(w: Win): void {
    if (w.kind === "status") return;
    if (w.kind === "channel" && w.joined && this.state === "connected")
      this.send(`PART ${w.name}`);
    const i = this.windows.indexOf(w);
    if (i >= 0) this.windows.splice(i, 1);
    if (this.active === w) this.active = this.status;
    this.ui.closed(w);
    this.changed();
  }
  setActive(w: Win): void {
    this.active = w;
    if (w.activity !== 0) {
      w.activity = 0;
      w.version++;
    }
    this.changed();
  }

  /** Adds a line to a window. */
  print(w: Win, text: string, color: number, activity: Activity = 1): void {
    const stamp = this.settings.timestamp ? `[${hhmm(Date.now())}] ` : "";
    w.lines.push({ text: stamp + text, color });
    if (w.lines.length > MAX_LINES)
      w.lines.splice(0, w.lines.length - MAX_LINES);
    if (w !== this.active && activity > w.activity) w.activity = activity;
    w.version++;
    this.log(w, stamp + text);
    this.changed();
  }
  /** The active window, or the status window if that's the channels list. */
  textWin(): Win {
    return this.active.kind === "list" ? this.status : this.active;
  }
  printActive(text: string, color: number): void {
    this.print(this.textWin(), text, color);
  }
  printAll(text: string, color: number): void {
    for (const w of this.windows)
      if (w.kind !== "list") this.print(w, text, color, 0);
  }
  clear(w: Win): void {
    w.lines = [];
    w.version++;
    this.changed();
  }

  private log(w: Win, text: string): void {
    const s = this.settings;
    if (!(
      (w.kind === "channel" && s.logChannels) ||
      (w.kind === "query" && s.logQueries)
    ))
      return;
    const home = currentUser()?.home;
    if (home === undefined) return;
    const dir = join(home, s.logDir);
    const file = join(dir, `${w.name.replace(/[/\\]/g, "_")}.log`);
    const prev = this.logs.get(file) ?? Promise.resolve();
    const next = prev.then(async () => {
      const files = sessionFiles();
      try {
        if ((await files.find(dir)) === null) {
          let p = home;
          for (const part of s.logDir.split("/").filter((x) => x !== "")) {
            p = join(p, part);
            if ((await files.find(p)) === null) await files.mkdir(p, 0o755);
          }
        }
        await files.writeFile(file, `${strip(text)}\n`, { append: true });
      } catch (e) {
        if (!(e instanceof FsError)) throw e;
      }
    });
    this.logs.set(file, next);
  }

  // ---- the connection

  /** Whether a nick of the notify list is on IRC, as the last ISON said. */
  isOnline(nick: string): boolean {
    return this.notified.has(lc(nick));
  }

  get connected(): boolean {
    return this.state !== "disconnected";
  }

  async connect(host?: string, port?: number): Promise<void> {
    const s = this.settings;
    const server = s.servers[s.server];
    if (host === undefined) {
      if (server === undefined)
        return this.ui.message(
          "No server is chosen: pick one in the Options dialog.",
        );
      host = server.host;
    }
    const ports =
      port !== undefined
        ? [port]
        : host === server?.host
          ? portsOf(server.ports)
          : [6667];
    if (this.connected) this.quit(s.quitMessage, false);
    clearTimeout(this.retryTimer);
    this.userQuit = false;
    this.host = host;
    this.port = ports[Math.floor(Math.random() * ports.length)];
    this.state = "connecting";
    this.registered = false;
    this.me = s.nick;
    this.nickTries = 0;
    this.serverName = host;
    this.changed();
    this.print(
      this.status,
      `*** Connecting to ${host} (${this.port})`,
      C.info,
      0,
    );
    let addresses: IpAddress[];
    try {
      addresses = (await lookup(host)).addresses;
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
      this.print(this.status, `*** Unable to resolve server`, C.info);
      return this.failed();
    }
    if (this.state !== "connecting" || this.host !== host) return;
    this.startIdentd();
    let sock: TcpSocket;
    try {
      sock = await TcpSocket.connect(addresses, this.port, { timeout: 30000 });
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
      this.stopIdentd();
      if (this.state !== "connecting" || this.host !== host) return;
      this.print(
        this.status,
        `*** Unable to connect to server (${e.message})`,
        C.info,
      );
      return this.failed();
    }
    if (this.state !== "connecting" || this.host !== host) return sock.abort();
    this.sock = sock;
    this.localIp = sock.localAddress;
    this.tries = 0;
    this.print(
      this.status,
      `*** Local host: ${formatIp(this.localIp)} (${formatIp(this.localIp)})`,
      C.info,
      0,
    );
    this.send(`NICK ${s.nick}`);
    this.send(
      `USER ${s.identUser || s.nick} "${formatIp(this.localIp)}" "${host}" :${s.name}`,
    );
    void this.readLoop(sock);
  }

  private failed(): void {
    this.state = "disconnected";
    this.changed();
    const s = this.settings;
    if (s.retry && this.tries < s.retries && !this.userQuit) {
      this.tries++;
      this.retryTimer = setTimeout(() => {
        this.print(
          this.status,
          `*** Connect retry #${this.tries} ${this.host} (${this.port})`,
          C.info,
          0,
        );
        void this.connect(this.host);
      }, s.retryDelay * 1000);
    }
  }

  private async readLoop(sock: TcpSocket): Promise<void> {
    let buf = new Uint8Array(0);
    try {
      for (;;) {
        const got = await sock.read();
        if (got === null) break;
        const all = new Uint8Array(buf.length + got.length);
        all.set(buf);
        all.set(got, buf.length);
        let start = 0;
        for (;;) {
          const nl = all.indexOf(10, start);
          if (nl < 0) break;
          const end = nl > start && all[nl - 1] === 13 ? nl - 1 : nl;
          const line = decodeLine(all.subarray(start, end));
          start = nl + 1;
          if (this.sock !== sock) return;
          try {
            this.handle(line);
          } catch (e) {
            if (e instanceof Halt) continue;
            print(
              `mirc: ${line}: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        }
        buf = all.slice(start);
        if (buf.length > MAX_LINE) break;
      }
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
    }
    if (this.sock === sock) this.lost();
  }

  /** The connection ended. */
  private lost(): void {
    this.sock?.close();
    this.sock = null;
    this.stopIdentd();
    clearInterval(this.notifyTimer);
    this.notified.clear();
    const was = this.registered;
    this.state = "disconnected";
    this.registered = false;
    for (const w of this.windows) {
      if (w.kind === "channel") {
        w.joined = false;
        w.members.clear();
        w.version++;
      }
    }
    this.printAll("*** Disconnected", C.info);
    this.remote("DISCONNECT", { win: this.status });
    const s = this.settings;
    if (!this.userQuit && was && s.reconnect) {
      this.tries = 0;
      this.retryTimer = setTimeout(
        () => void this.connect(this.host, this.port),
        2000,
      );
    }
    this.changed();
  }

  send(line: string): void {
    const sock = this.sock;
    if (sock === null) return;
    // Nothing a line could carry past its end.
    const clean = line.replace(/[\r\n]/g, " ");
    void sock
      .write(encodeLine(`${clean.slice(0, 510)}\r\n`))
      .catch((e: unknown) => {
        if (!(e instanceof NetError)) throw e;
      });
  }

  quit(message: string, user = true): void {
    clearTimeout(this.retryTimer);
    if (this.sock === null) {
      if (this.state === "connecting") {
        this.state = "disconnected";
        this.stopIdentd();
        this.print(this.status, "*** Disconnected", C.info);
      }
      return;
    }
    this.userQuit = user;
    this.send(message === "" ? "QUIT" : `QUIT :${message}`);
    this.lost();
  }

  // ---- identd (RFC 1413), while connected

  private startIdentd(): void {
    if (!this.settings.identd || this.identd !== null) return;
    let srv: TcpServer;
    try {
      srv = new TcpServer(113, ANY);
    } catch {
      return;
    }
    this.identd = srv;
    void (async () => {
      for (;;) {
        const c = await srv.accept();
        if (c === null) return;
        void this.answerIdent(c);
      }
    })();
  }
  private stopIdentd(): void {
    this.identd?.close();
    this.identd = null;
  }
  private async answerIdent(c: TcpSocket): Promise<void> {
    try {
      this.print(
        this.status,
        `*** Identd request from ${formatIp(c.remoteAddress)}`,
        C.info,
        0,
      );
      let text = "";
      while (!text.includes("\n") && text.length < 100) {
        const b = await c.read();
        if (b === null) break;
        text += decodeLine(b);
      }
      const m = /^\s*(\d+)\s*,\s*(\d+)/.exec(text);
      if (m !== null) {
        const reply = `${m[1]}, ${m[2]} : USERID : ${this.settings.identSystem} : ${this.settings.identUser}`;
        await c.write(`${reply}\r\n`);
        this.print(this.status, `*** Identd replied: ${reply}`, C.info, 0);
      }
      await c.flush();
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
    }
    c.close();
  }

  // ---- what the server says

  private isMe(nick: string): boolean {
    return sameName(nick, this.me);
  }

  private handle(line: string): void {
    const m = parseLine(line);
    if (m === null) return;
    const p = m.params;
    const num = /^\d\d\d$/.test(m.command) ? Number(m.command) : -1;
    if (num >= 0) return this.numeric(num, m);
    switch (m.command) {
      case "PING":
        return this.send(`PONG :${p[p.length - 1] ?? ""}`);
      case "PONG":
        return;
      case "PRIVMSG":
        return this.privmsg(m);
      case "NOTICE":
        return this.notice(m);
      case "JOIN":
        return this.join(m);
      case "PART":
        return this.part(m);
      case "KICK":
        return this.kick(m);
      case "QUIT":
        return this.quitEvent(m);
      case "NICK":
        return this.nick(m);
      case "MODE":
        return this.mode(m);
      case "TOPIC": {
        const w = this.channel(p[0]);
        if (w === undefined) return;
        w.topic = p[1] ?? "";
        w.topicBy = m.nick;
        this.print(w, `*** ${m.nick} changes topic to '${w.topic}'`, C.topic);
        return;
      }
      case "INVITE": {
        this.printActive(
          `*** ${m.nick} (${m.address}) invites you to join ${p[1]}`,
          C.invite,
        );
        this.remote("INVITE", {
          win: this.active,
          nick: m.nick,
          address: m.address,
          chan: p[1],
          params: [p[1]],
        });
        if (this.settings.joinOnInvite) this.send(`JOIN ${p[1]}`);
        return;
      }
      case "WALLOPS":
        return this.print(this.status, `!${m.nick}! ${p[0] ?? ""}`, C.wallops);
      case "ERROR":
        return this.print(this.status, `ERROR ${p.join(" ")}`, C.info);
      default:
        return this.print(this.status, `${m.command} ${p.join(" ")}`, C.other);
    }
  }

  private ignored(m: Message): boolean {
    const who = `${m.nick}!${m.address}`;
    return this.ignores.some((mask) => wildcard(mask)(who));
  }

  private highlights(text: string): boolean {
    return this.me !== "" && lc(text).includes(lc(this.me));
  }

  private privmsg(m: Message): void {
    const [target, text = ""] = m.params;
    if (this.ignored(m)) return;
    const ctcp = ctcpOf(text);
    const toChan = isChannel(target, this.chanTypes);
    if (ctcp !== null && ctcp.cmd !== "ACTION")
      return this.ctcpRequest(m, target, ctcp.cmd, ctcp.args);
    const action = ctcp !== null;
    const body = action ? ctcp.args : text;
    this.catchUrls(body);
    let w: Win;
    if (toChan) {
      const c = this.channel(target);
      if (c === undefined) return;
      w = c;
    } else {
      const had = this.find(m.nick, "query");
      w = had ?? this.open("query", m.nick, false);
      if (had === undefined) {
        if (this.settings.beepOnQuery) this.ui.beep();
        if (this.settings.whoisOnQuery) this.send(`WHOIS ${m.nick}`);
      }
      if (w.address !== m.address) {
        w.address = m.address;
        w.name = m.nick;
        w.version++;
      }
    }
    const hl = this.highlights(body);
    this.print(
      w,
      action ? `* ${m.nick} ${body}` : `<${m.nick}> ${body}`,
      action ? C.action : C.normal,
      hl ? 3 : 2,
    );
    const ctx: Ctx = {
      win: w,
      nick: m.nick,
      address: m.address,
      chan: toChan ? target : undefined,
      params: body.split(" ").filter((x) => x !== ""),
      text: body,
      target,
    };
    this.remote(action ? "ACTION" : "TEXT", ctx);
  }

  private notice(m: Message): void {
    const [target, text = ""] = m.params;
    if (this.ignored(m)) return;
    const ctcp = ctcpOf(text);
    if (ctcp !== null) {
      if (ctcp.cmd === "PING") {
        const sent = this.ctcpPings.get(lc(m.nick)) ?? Number(ctcp.args);
        const secs = Number.isFinite(sent)
          ? Math.max(0, Math.round((Date.now() - sent) / 1000))
          : 0;
        this.printActive(`[${m.nick} PING reply]: ${secs}secs`, C.ctcp);
      } else
        this.printActive(`[${m.nick} ${ctcp.cmd} reply]: ${ctcp.args}`, C.ctcp);
      return;
    }
    // From the server, before we're registered or ever: the status window.
    if (m.address === "" || !this.registered) {
      this.print(
        this.status,
        `-${m.nick || this.serverName}- ${text}`,
        C.notice,
        0,
      );
      return;
    }
    if (isChannel(target, this.chanTypes)) {
      const w = this.channel(target);
      this.print(
        w ?? this.textWin(),
        `-${m.nick}:${target}- ${text}`,
        C.notice,
        2,
      );
    } else {
      const q = this.find(m.nick, "query");
      this.print(q ?? this.textWin(), `-${m.nick}- ${text}`, C.notice, 2);
    }
    this.remote("NOTICE", {
      win: this.active,
      nick: m.nick,
      address: m.address,
      chan: isChannel(target, this.chanTypes) ? target : undefined,
      params: text.split(" "),
      text,
      target,
    });
  }

  private ctcpRequest(
    m: Message,
    target: string,
    cmd: string,
    args: string,
  ): void {
    const where = isChannel(target, this.chanTypes) ? `:${target}` : "";
    this.printActive(
      `[${m.nick}${where} ${cmd}${args && cmd !== "PING" ? ` ${args}` : ""}]`,
      C.ctcp,
    );
    const reply = (text: string) =>
      this.send(`NOTICE ${m.nick} :${CTCP}${cmd} ${text}${CTCP}`);
    switch (cmd) {
      case "VERSION":
        return reply(
          "mIRC32 v5.91 for TypeScriptOS (an imitation, in TypeScript)",
        );
      case "PING":
        return reply(args);
      case "TIME":
        return reply(ctime(Date.now(), true));
      case "FINGER":
        return reply(
          `${this.settings.name} (${this.settings.email}) Idle 0 seconds`,
        );
      case "USERINFO":
        return reply(this.settings.name);
      case "CLIENTINFO":
        return reply("ACTION CLIENTINFO FINGER PING TIME USERINFO VERSION");
      case "DCC":
        return this.printActive(
          `*** DCC from ${m.nick} isn't taken: TypeScriptOS's mIRC has no DCC yet`,
          C.info,
        );
    }
  }

  private catchUrls(text: string): void {
    if (!this.settings.urlCatcher) return;
    for (const match of strip(text).matchAll(URL_RE)) {
      const url = match[1].replace(/[.,;:)!?]+$/, "");
      const list = this.settings.urls;
      if (!list.includes(url)) {
        list.unshift(url);
        if (list.length > 100) list.length = 100;
      }
    }
  }

  private member(w: Win, nick: string): Member | undefined {
    return w.members.get(lc(nick));
  }

  private join(m: Message): void {
    const chan = m.params[0];
    if (this.isMe(m.nick)) {
      const w = this.open("channel", chan, true);
      w.name = chan;
      w.joined = true;
      w.members.clear();
      w.topic = "";
      w.modes = "";
      this.print(w, `*** Now talking in ${chan}`, C.join, 0);
      this.quietMode.add(lc(chan));
      this.send(`MODE ${chan}`);
      this.quietWho.add(lc(chan));
      this.send(`WHO ${chan}`);
      this.remote("JOIN", { win: w, nick: m.nick, address: m.address, chan });
      return;
    }
    const w = this.channel(chan);
    if (w === undefined) return;
    w.members.set(lc(m.nick), {
      nick: m.nick,
      prefixes: "",
      address: m.address,
    });
    if (!this.ignored(m))
      this.print(w, `*** Joins: ${m.nick} (${m.address})`, C.join);
    this.remote("JOIN", { win: w, nick: m.nick, address: m.address, chan });
  }

  private part(m: Message): void {
    const [chan, reason] = m.params;
    const w = this.channel(chan);
    if (w === undefined) return;
    if (this.isMe(m.nick)) {
      w.joined = false;
      this.remote("PART", {
        win: w,
        nick: m.nick,
        address: m.address,
        chan,
        text: reason,
      });
      this.close(w);
      return;
    }
    w.members.delete(lc(m.nick));
    if (!this.ignored(m))
      this.print(
        w,
        `*** Parts: ${m.nick} (${m.address})${reason ? ` (${reason})` : ""}`,
        C.part,
      );
    this.remote("PART", {
      win: w,
      nick: m.nick,
      address: m.address,
      chan,
      text: reason,
    });
  }

  private kick(m: Message): void {
    const [chan, who, reason = ""] = m.params;
    const w = this.channel(chan);
    if (w === undefined) return;
    if (this.isMe(who)) {
      w.joined = false;
      w.members.clear();
      this.print(w, `*** You were kicked by ${m.nick} (${reason})`, C.kick, 2);
      if (this.settings.rejoinOnKick) this.send(`JOIN ${chan}`);
    } else {
      w.members.delete(lc(who));
      this.print(w, `*** ${who} was kicked by ${m.nick} (${reason})`, C.kick);
    }
    this.remote("KICK", {
      win: w,
      nick: m.nick,
      address: m.address,
      chan,
      params: [who],
      text: reason,
    });
  }

  private quitEvent(m: Message): void {
    const reason = m.params[0] ?? "";
    for (const w of this.windows) {
      if (
        (w.kind === "channel" && w.members.delete(lc(m.nick))) ||
        (w.kind === "query" && sameName(w.name, m.nick))
      ) {
        if (!this.ignored(m))
          this.print(
            w,
            `*** Quits: ${m.nick} (${m.address}) (${reason})`,
            C.quit,
          );
      }
    }
    this.remote("QUIT", {
      win: this.status,
      nick: m.nick,
      address: m.address,
      text: reason,
    });
  }

  private nick(m: Message): void {
    const to = m.params[0];
    const mine = this.isMe(m.nick);
    if (mine) {
      this.me = to;
      this.print(this.status, `*** Your nick is now ${to}`, C.nick, 0);
    }
    for (const w of this.windows) {
      if (w.kind === "channel") {
        const mem = this.member(w, m.nick);
        if (mem === undefined) continue;
        w.members.delete(lc(m.nick));
        w.members.set(lc(to), { ...mem, nick: to });
        this.print(
          w,
          mine
            ? `*** Your nick is now ${to}`
            : `*** ${m.nick} is now known as ${to}`,
          C.nick,
        );
      } else if (w.kind === "query" && sameName(w.name, m.nick)) {
        w.name = to;
        this.print(w, `*** ${m.nick} is now known as ${to}`, C.nick);
      }
    }
    this.remote("NICK", {
      win: this.status,
      nick: m.nick,
      address: m.address,
      params: [to],
      text: to,
    });
    this.changed();
  }

  private mode(m: Message): void {
    const [target, modes = "", ...args] = m.params;
    if (!isChannel(target, this.chanTypes)) {
      if (this.isMe(target))
        this.usermodes = applyUserModes(this.usermodes, modes);
      this.print(
        this.status,
        `*** ${m.nick} sets mode: ${[modes, ...args].join(" ")}`,
        C.mode,
        0,
      );
      this.changed();
      return;
    }
    const w = this.channel(target);
    if (w === undefined) return;
    this.applyChannelModes(w, modes, args, m.nick);
    this.print(
      w,
      `*** ${m.nick} sets mode: ${[modes, ...args].join(" ")}`,
      C.mode,
    );
  }

  private applyChannelModes(
    w: Win,
    modes: string,
    args: string[],
    by: string,
  ): void {
    const withArg = this.listModes + this.argModes + this.prefixModes;
    for (const ch of splitModes(modes, args, withArg, this.setArgModes)) {
      const pi = this.prefixModes.indexOf(ch.mode);
      if (pi >= 0 && ch.arg !== null) {
        const mem = this.member(w, ch.arg);
        if (mem === undefined) continue;
        const sym = this.prefixChars[pi];
        mem.prefixes = ch.on
          ? mem.prefixes.includes(sym)
            ? mem.prefixes
            : sortPrefixes(mem.prefixes + sym, this.prefixChars)
          : mem.prefixes.replace(sym, "");
      } else if (ch.mode === "b") {
        if (ch.arg === null) continue;
        if (ch.on) w.bans.push({ mask: ch.arg, by, at: Date.now() });
        else w.bans = w.bans.filter((b) => b.mask !== ch.arg);
      } else if (this.listModes.includes(ch.mode)) {
        // Exceptions, invite lists: not shown.
      } else if (ch.mode === "k") {
        w.key = ch.on ? (ch.arg ?? "") : "";
        w.modes = ch.on ? addMode(w.modes, "k") : w.modes.replace("k", "");
      } else if (ch.mode === "l") {
        w.limit = ch.on ? (ch.arg ?? "") : "";
        w.modes = ch.on ? addMode(w.modes, "l") : w.modes.replace("l", "");
      } else
        w.modes = ch.on
          ? addMode(w.modes, ch.mode)
          : w.modes.replace(ch.mode, "");
    }
    w.version++;
    this.changed();
  }

  private numeric(n: number, m: Message): void {
    const p = m.params;
    const rest = p.slice(1);
    const text = rest.join(" ");
    const st = this.status;
    switch (n) {
      case 1:
        this.registered = true;
        this.state = "connected";
        this.serverName = m.prefix || this.host;
        this.me = p[0];
        this.print(st, rest[rest.length - 1] ?? "", C.normal, 0);
        if (this.settings.invisible) this.send(`MODE ${this.me} +i`);
        this.afterConnect();
        return;
      case 5:
        for (const t of rest.slice(0, -1)) {
          const [k, v = ""] = t.split("=");
          if (k === "CHANTYPES") this.chanTypes = v;
          else if (k === "NETWORK") this.network = v;
          else if (k === "PREFIX") {
            const pm = /^\(([^)]*)\)(.*)$/.exec(v);
            if (pm !== null && pm[1].length === pm[2].length) {
              this.prefixModes = pm[1];
              this.prefixChars = pm[2];
            }
          } else if (k === "CHANMODES") {
            const [a = "b", b = "k", c = "l"] = v.split(",");
            this.listModes = a;
            this.argModes = b;
            this.setArgModes = c;
          }
        }
        this.print(st, text, C.normal, 0);
        return;
      case 221:
        this.usermodes = p[1] ?? "";
        this.print(st, `*** Your user mode is ${this.usermodes}`, C.mode, 0);
        return;
      case 301: {
        const q = this.find(p[1], "query");
        this.print(
          q ?? this.whoisWin(),
          `${p[1]} is away: ${p[2] ?? ""}`,
          C.whois,
          0,
        );
        return;
      }
      case 303: {
        if (this.quietIson > 0) {
          this.quietIson--;
          const on = new Set(
            (p[1] ?? "")
              .split(" ")
              .filter((x) => x !== "")
              .map(lc),
          );
          for (const nick of this.settings.notifyList) {
            const k = lc(nick);
            if (on.has(k) && !this.notified.has(k)) {
              this.notified.add(k);
              this.printActive(`*** ${nick} is on IRC`, C.notify);
              this.ui.beep();
            } else if (!on.has(k) && this.notified.has(k)) {
              this.notified.delete(k);
              this.printActive(`*** ${nick} has left IRC`, C.notify);
            }
          }
          this.changed();
          return;
        }
        this.print(st, `*** Online: ${p[1] ?? ""}`, C.normal, 0);
        return;
      }
      case 305:
        this.away = false;
        this.printActive(`*** You are no longer marked as being away`, C.info);
        return;
      case 306:
        this.away = true;
        this.printActive(`*** You have been marked as being away`, C.info);
        return;
      case 311:
        this.print(this.whoisWin(), "-", C.whois, 0);
        this.print(
          this.whoisWin(),
          `${p[1]} is ${p[2]}@${p[3]} * ${p[5] ?? ""}`,
          C.whois,
          0,
        );
        return;
      case 312:
        this.print(
          this.whoisWin(),
          `${p[1]} using ${p[2]} ${p[3] ?? ""}`,
          C.whois,
          0,
        );
        return;
      case 313:
        this.print(
          this.whoisWin(),
          `${p[1]} ${p[2] ?? "is an IRC Operator"}`,
          C.whois,
          0,
        );
        return;
      case 317: {
        const idle = Number(p[2]);
        const on = Number(p[3]);
        this.print(
          this.whoisWin(),
          `${p[1]} has been idle ${duration(idle)}${Number.isFinite(on) && p.length > 4 ? `, signed on ${ctime(on * 1000)}` : ""}`,
          C.whois,
          0,
        );
        return;
      }
      case 318:
        this.print(this.whoisWin(), `${p[1]} End of /WHOIS list.`, C.whois, 0);
        this.print(this.whoisWin(), "-", C.whois, 0);
        return;
      case 319:
        this.print(this.whoisWin(), `${p[1]} on ${p[2] ?? ""}`, C.whois, 0);
        return;
      case 314:
        this.print(st, "-", C.whois, 0);
        this.print(
          st,
          `${p[1]} was ${p[2]}@${p[3]} * ${p[5] ?? ""}`,
          C.whois,
          0,
        );
        return;
      case 369:
        this.print(st, `${p[1]} End of /WHOWAS list.`, C.whois, 0);
        this.print(st, "-", C.whois, 0);
        return;
      case 321: {
        const w = this.open("list", "Channels List", true);
        w.entries = [];
        w.version++;
        return;
      }
      case 322: {
        const w =
          this.windows.find((x) => x.kind === "list") ??
          this.open("list", "Channels List", true);
        w.entries.push({
          name: p[1],
          users: Number(p[2]) || 0,
          topic: strip(p[3] ?? ""),
        });
        w.version++;
        this.changed();
        return;
      }
      case 323: {
        const w = this.windows.find((x) => x.kind === "list");
        if (w !== undefined) {
          w.entries.sort((a, b) =>
            lc(a.name) < lc(b.name) ? -1 : lc(a.name) > lc(b.name) ? 1 : 0,
          );
          w.version++;
          this.changed();
        }
        return;
      }
      case 324: {
        const w = this.channel(p[1]);
        if (w === undefined) break;
        w.modes = "";
        w.key = "";
        w.limit = "";
        this.applyChannelModes(w, p[2] ?? "", p.slice(3), "");
        if (this.quietMode.delete(lc(p[1]))) return;
        this.print(w, `*** ${p[1]} modes: ${p.slice(2).join(" ")}`, C.mode, 0);
        return;
      }
      case 329:
        return;
      case 331: {
        const w = this.channel(p[1]);
        if (w !== undefined) this.print(w, `*** No topic is set`, C.topic, 0);
        return;
      }
      case 332: {
        const w = this.channel(p[1]);
        if (w === undefined) break;
        w.topic = p[2] ?? "";
        this.print(w, `*** Topic is '${w.topic}'`, C.topic, 0);
        return;
      }
      case 333: {
        const w = this.channel(p[1]);
        if (w === undefined) break;
        w.topicBy = (p[2] ?? "").split("!")[0];
        this.print(
          w,
          `*** Set by ${w.topicBy} on ${ctime(Number(p[3]) * 1000)}`,
          C.topic,
          0,
        );
        return;
      }
      case 341:
        this.printActive(`*** Inviting ${p[1]} to ${p[2]}`, C.invite);
        return;
      case 352: {
        // WHO: #chan user host server nick flags :hops real name
        const w = this.channel(p[1]);
        if (w !== undefined) {
          const mem = this.member(w, p[5]);
          if (mem !== undefined) mem.address = `${p[2]}@${p[3]}`;
        }
        if (this.quietWho.has(lc(p[1]))) return;
        break;
      }
      case 315:
        if (this.quietWho.delete(lc(p[1]))) return;
        break;
      case 353: {
        const w = this.channel(p[2]);
        if (w === undefined || !w.joined) break;
        for (const word of (p[3] ?? "").split(" ")) {
          if (word === "") continue;
          let i = 0;
          while (i < word.length && this.prefixChars.includes(word[i])) i++;
          const nick = word.slice(i).split("!")[0];
          w.members.set(lc(nick), {
            nick,
            prefixes: sortPrefixes(word.slice(0, i), this.prefixChars),
            address: "",
          });
        }
        w.version++;
        this.changed();
        return;
      }
      case 366:
        if (this.channel(p[1])?.joined) return;
        break;
      case 367: {
        const w = this.channel(p[1]);
        if (w !== undefined && !w.bans.some((b) => b.mask === p[2]))
          w.bans.push({
            mask: p[2],
            by: p[3] ?? "",
            at: Number(p[4]) * 1000 || 0,
          });
        break;
      }
      case 375:
        this.print(st, "-", C.normal, 0);
        this.print(st, rest[rest.length - 1] ?? "", C.normal, 0);
        return;
      case 376:
        this.print(st, rest[rest.length - 1] ?? "", C.normal, 0);
        this.print(st, "-", C.normal, 0);
        return;
      case 401:
      case 406: {
        const q = this.find(p[1], "query");
        this.print(q ?? st, `${p[1]} ${p[2] ?? ""}`, C.info, 0);
        return;
      }
      case 403:
      case 404:
      case 405:
      case 442:
      case 471:
      case 473:
      case 474:
      case 475:
      case 477:
      case 482: {
        const w = this.channel(p[1]);
        this.print(
          w ?? st,
          `${p[1]} ${p[2] ?? ""}`,
          C.info,
          w === undefined ? 0 : 1,
        );
        return;
      }
      case 432:
      case 433:
      case 436:
      case 437:
        this.print(st, `${p[1]} ${p[2] ?? ""}`, C.info, 0);
        if (!this.registered) this.nickInUse(p[1]);
        return;
    }
    // The rest as mIRC showed it: what follows our nick.
    this.print(st, text, C.normal, 0);
  }

  private whoisWin(): Win {
    return this.settings.whoisInActive && this.active.kind !== "list"
      ? this.active
      : this.status;
  }

  private nickInUse(nick: string): void {
    this.nickTries++;
    const s = this.settings;
    if (this.nickTries === 1 && s.anick !== "" && !sameName(s.anick, nick)) {
      this.me = s.anick;
      this.send(`NICK ${s.anick}`);
      return;
    }
    void this.ui
      .prompt(
        "Nickname in use",
        `The nickname ${nick} is already in use, please choose another:`,
      )
      .then((n) => {
        if (n === null || n.trim() === "") return this.quit("", true);
        this.me = n.trim().split(" ")[0];
        this.send(`NICK ${this.me}`);
      });
  }

  private afterConnect(): void {
    const s = this.settings;
    // Channels that are open (a reconnect) are joined again.
    const open = this.windows
      .filter((w) => w.kind === "channel")
      .map((w) => w.name);
    if (open.length > 0) this.send(`JOIN ${open.join(",")}`);
    if (s.perform)
      for (const l of s.performLines)
        if (l.trim() !== "") void this.exec(l, { win: this.status });
    this.remote("CONNECT", { win: this.status });
    if (s.folderOnConnect && open.length === 0) this.ui.folder();
    clearInterval(this.notifyTimer);
    if (s.notify && s.notifyList.length > 0) {
      const ask = () => {
        if (this.settings.notifyList.length === 0 || !this.registered) return;
        this.quietIson++;
        this.send(`ISON ${this.settings.notifyList.join(" ")}`);
      };
      ask();
      this.notifyTimer = setInterval(ask, 30000);
    }
    this.changed();
  }

  // ---- what's typed

  /** A line from a window's edit box: a command, or something to say there. */
  typed(w: Win, text: string, plain = false): void {
    if (text === "") return;
    if (!plain && text.startsWith("/")) {
      // As mIRC: "//" evaluates identifiers and runs each of "a | b"; "/" takes the line as it is.
      const run = text.startsWith("//")
        ? this.exec(text, { win: w })
        : this.command(text.replace(/^\/+/, ""), { win: w }, 0);
      void run.catch((e: unknown) => {
        if (!(e instanceof Halt)) throw e;
      });
      return;
    }
    for (const line of text.split("\n")) this.say(w, line);
  }

  /** Says something in a channel or query window. */
  say(w: Win, text: string): void {
    if (w.kind !== "channel" && w.kind !== "query")
      return this.print(this.status, `*** You're not on a channel`, C.info, 0);
    if (!this.registered)
      return this.print(w, `*** Not connected to server`, C.info, 0);
    this.send(`PRIVMSG ${w.name} :${text}`);
    this.print(w, `<${this.me}> ${text}`, C.own, 0);
  }

  private needServer(w: Win): boolean {
    if (this.registered) return true;
    this.print(
      w.kind === "list" ? this.status : w,
      `*** Not connected to server`,
      C.info,
      0,
    );
    return false;
  }

  /** The commands of a line ("/a x | /b y"), each with its identifiers evaluated as it runs. */
  async exec(line: string, ctx: Ctx, depth = 0): Promise<void> {
    if (depth > 20) return;
    for (const part of splitCommands(line)) {
      const cmd = part.trim();
      if (cmd === "") continue;
      const evaluated = await this.evaluate(cmd.replace(/^\/+/, ""), ctx);
      await this.command(evaluated, ctx, depth);
    }
  }

  /** Runs a popup's or remote's command, quietly giving up when an identifier halts it. */
  run(line: string, ctx: Ctx): void {
    void this.exec(line, ctx).catch((e: unknown) => {
      if (!(e instanceof Halt)) throw e;
    });
  }

  private chanOf(ctx: Ctx): string {
    if (ctx.chan !== undefined) return ctx.chan;
    return ctx.win.kind === "channel" ? ctx.win.name : "";
  }

  /** Identifiers: $1, $2-, $$1, #$1, $?="prompt", $me, $nick, $chan, %vars, $+... */
  async evaluate(s: string, ctx: Ctx): Promise<string> {
    const params = ctx.params ?? [];
    const re =
      /(\$\$?\?(?:="([^"]*)")?)|(#?)(\$\$?)(\d+)(-(\d*))?|\$([a-z]+)(?:\(([^)]*)\))?|(%[A-Za-z0-9_.]+)|(^|\s)#(?=\s|$)/g;
    let out = "";
    let last = 0;
    for (let m = re.exec(s); m !== null; m = re.exec(s)) {
      out += s.slice(last, m.index);
      last = m.index + m[0].length;
      if (m[1] !== undefined) {
        const needed = m[1].startsWith("$$");
        const answer = await this.ui.prompt("mIRC", m[2] ?? "Enter value:");
        if ((answer === null || answer === "") && needed) throw new Halt();
        out += answer ?? "";
      } else if (m[5] !== undefined) {
        const n = Number(m[5]);
        const from = Math.max(0, n - 1);
        let v: string;
        if (m[6] !== undefined)
          v = params
            .slice(
              from,
              m[7] === "" || m[7] === undefined ? undefined : Number(m[7]),
            )
            .join(" ");
        else v = n === 0 ? params.join(" ") : (params[from] ?? "");
        if (v === "" && m[4] === "$$") throw new Halt();
        if (m[3] === "#" && v !== "" && !isChannel(v, this.chanTypes))
          v = `#${v}`;
        else if (m[3] === "#" && v === "") v = "";
        out += v;
      } else if (m[8] !== undefined) {
        const v = this.identifier(m[8].toLowerCase(), m[9], ctx);
        out += v === null ? m[0] : v;
      } else if (m[10] !== undefined) {
        out += this.variable(m[10]) ?? "";
      } else {
        out += `${m[11]}${this.chanOf(ctx)}`;
      }
    }
    out += s.slice(last);
    return out.replace(/\s*\$\+\s*/g, "");
  }

  private identifier(
    name: string,
    args: string | undefined,
    ctx: Ctx,
  ): string | null {
    const a = args === undefined ? [] : args.split(",").map((x) => x.trim());
    switch (name) {
      case "me":
        return this.me;
      case "nick":
        return ctx.nick ?? "";
      case "chan":
        return this.chanOf(ctx);
      case "active":
        return this.active.name;
      case "server":
        return this.registered ? this.serverName : "";
      case "network":
        return this.network;
      case "port":
        return String(this.port);
      case "ip":
        return formatIp(this.localIp);
      case "address":
        return ctx.address ?? "";
      case "fulladdress":
        return ctx.nick !== undefined ? `${ctx.nick}!${ctx.address ?? ""}` : "";
      case "site":
        return (ctx.address ?? "").split("@")[1] ?? "";
      case "target":
        return ctx.target ?? "";
      case "time":
        return hhmmss(Date.now());
      case "date":
        return dmy(Date.now());
      case "fulldate":
        return ctime(Date.now(), true);
      case "ctime":
        return String(Math.floor(Date.now() / 1000));
      case "null":
        return "";
      case "len":
        return String((a[0] ?? "").length);
      case "upper":
        return (args ?? "").toUpperCase();
      case "lower":
        return (args ?? "").toLowerCase();
      case "rand": {
        const lo = Number(a[0]) || 0;
        const hi = Number(a[1]) || 0;
        return String(lo + Math.floor(Math.random() * (hi - lo + 1)));
      }
      case "version":
        return "5.91";
      case "away":
        return this.away ? "$true" : "$false";
      case "anick":
        return this.settings.anick;
      case "fullname":
        return this.settings.name;
      case "email":
        return this.settings.email;
      case "parms":
        return (ctx.params ?? []).join(" ");
      default:
        return null;
    }
  }

  private variable(name: string): string | null {
    for (const l of this.settings.variables) {
      const sp = l.indexOf(" ");
      const k = sp < 0 ? l : l.slice(0, sp);
      if (k.toLowerCase() === name.toLowerCase())
        return sp < 0 ? "" : l.slice(sp + 1);
    }
    return null;
  }
  private setVariable(name: string, value: string | null): void {
    if (!name.startsWith("%")) name = `%${name}`;
    const vars = this.settings.variables.filter(
      (l) => l.split(" ")[0].toLowerCase() !== name.toLowerCase(),
    );
    if (value !== null) vars.push(`${name} ${value}`);
    this.settings.variables = vars;
    this.save();
  }

  private alias(name: string): string | null {
    for (const l of this.settings.aliases) {
      const t = l.trim();
      if (t === "" || t.startsWith(";")) continue;
      const sp = t.indexOf(" ");
      const k = (sp < 0 ? t : t.slice(0, sp)).replace(/^\//, "");
      if (k.toLowerCase() === name.toLowerCase())
        return sp < 0 ? "" : t.slice(sp + 1);
    }
    return null;
  }

  /** One evaluated command (without its slash). */
  private async command(line: string, ctx: Ctx, depth: number): Promise<void> {
    const words = line.split(" ").filter((x) => x !== "");
    if (words.length === 0) return;
    let name = words[0].toLowerCase();
    const args = words.slice(1);
    const restOf = (i: number) => {
      // The text after `i` words, its own spaces kept.
      let at = 0;
      let n = 0;
      const s = line.replace(/^\s+/, "");
      while (n <= i && at < s.length) {
        const sp = s.indexOf(" ", at);
        if (sp < 0) return "";
        at = sp;
        while (s[at] === " ") at++;
        n++;
      }
      return s.slice(at);
    };
    const w = ctx.win;
    const here = w.kind === "list" ? this.status : w;
    const builtin = name.startsWith("!");
    if (builtin) name = name.slice(1);
    else {
      const a = this.alias(name);
      if (a !== null)
        return this.exec(
          a,
          {
            win: w,
            chan: this.chanOf(ctx),
            params: args,
            nick: ctx.nick,
            address: ctx.address,
          },
          depth + 1,
        );
    }
    const chan = this.chanOf(ctx);
    const chanArg = (i: number): [string, number] =>
      args[i] !== undefined && isChannel(args[i], this.chanTypes)
        ? [args[i], i + 1]
        : [chan, i];
    switch (name) {
      case "say":
        return this.say(w, restOf(0));
      case "msg":
      case "privmsg": {
        if (args.length < 2 || !this.needServer(w)) return;
        const text = restOf(1);
        for (const target of args[0].split(",")) {
          this.send(`PRIVMSG ${target} :${text}`);
          const open = this.find(target);
          if (open !== undefined)
            this.print(open, `<${this.me}> ${text}`, C.own, 0);
          else this.print(here, `-> *${target}* ${text}`, C.own, 0);
        }
        return;
      }
      case "me":
      case "action": {
        if (w.kind !== "channel" && w.kind !== "query")
          return this.print(
            this.status,
            `*** /me: not on a channel or query`,
            C.info,
            0,
          );
        if (!this.needServer(w)) return;
        const text = restOf(0);
        this.send(`PRIVMSG ${w.name} :${CTCP}ACTION ${text}${CTCP}`);
        this.print(w, `* ${this.me} ${text}`, C.action, 0);
        return;
      }
      case "describe": {
        if (args.length < 2 || !this.needServer(w)) return;
        const text = restOf(1);
        this.send(`PRIVMSG ${args[0]} :${CTCP}ACTION ${text}${CTCP}`);
        const open = this.find(args[0]);
        this.print(
          open ?? here,
          open ? `* ${this.me} ${text}` : `-> *${args[0]}* ${this.me} ${text}`,
          C.action,
          0,
        );
        return;
      }
      case "amsg":
      case "ame":
        for (const c of this.windows.filter(
          (x) => x.kind === "channel" && x.joined,
        )) {
          const text = restOf(0);
          if (name === "amsg") {
            this.send(`PRIVMSG ${c.name} :${text}`);
            this.print(c, `<${this.me}> ${text}`, C.own, 0);
          } else {
            this.send(`PRIVMSG ${c.name} :${CTCP}ACTION ${text}${CTCP}`);
            this.print(c, `* ${this.me} ${text}`, C.action, 0);
          }
        }
        return;
      case "notice": {
        if (args.length < 2 || !this.needServer(w)) return;
        const text = restOf(1);
        this.send(`NOTICE ${args[0]} :${text}`);
        this.print(here, `-> -${args[0]}- ${text}`, C.notice, 0);
        return;
      }
      case "query": {
        if (args.length < 1) return;
        const q = this.open("query", args[0], true);
        if (this.settings.whoisOnQuery && this.registered)
          this.send(`WHOIS ${args[0]}`);
        if (args.length > 1) this.say(q, restOf(1));
        return;
      }
      case "closemsg":
        for (const nick of args) {
          const q = this.find(nick, "query");
          if (q !== undefined) this.close(q);
        }
        return;
      case "join":
      case "j": {
        if (args.length < 1 || !this.needServer(w)) return;
        const chans = args[0]
          .split(",")
          .map((c) => (isChannel(c, this.chanTypes) ? c : `#${c}`))
          .join(",");
        const already = this.channel(chans);
        if (already !== undefined && already.joined)
          return this.ui.focus(already);
        this.send(`JOIN ${chans}${args[1] ? ` ${args[1]}` : ""}`);
        return;
      }
      case "part": {
        if (!this.needServer(w)) return;
        const [c, i] = chanArg(0);
        if (c === "")
          return this.print(
            here,
            `*** /part: insufficient parameters`,
            C.info,
            0,
          );
        this.send(`PART ${c}${args.length > i ? ` :${restOf(i)}` : ""}`);
        return;
      }
      case "partall":
        for (const c of this.windows.filter(
          (x) => x.kind === "channel" && x.joined,
        ))
          this.send(`PART ${c.name}`);
        return;
      case "hop": {
        if (w.kind !== "channel" || !this.needServer(w)) return;
        this.send(`PART ${w.name}`);
        this.send(`JOIN ${w.name}`);
        return;
      }
      case "topic": {
        if (!this.needServer(w)) return;
        const [c, i] = chanArg(0);
        if (c === "") return;
        this.send(args.length > i ? `TOPIC ${c} :${restOf(i)}` : `TOPIC ${c}`);
        return;
      }
      case "kick": {
        if (!this.needServer(w)) return;
        const [c, i] = chanArg(0);
        if (c === "" || args[i] === undefined) return;
        this.send(
          `KICK ${c} ${args[i]}${args.length > i + 1 ? ` :${restOf(i + 1)}` : ""}`,
        );
        return;
      }
      case "ban": {
        if (!this.needServer(w)) return;
        const [c, i] = chanArg(0);
        const who = args[i];
        if (c === "" || who === undefined) return;
        this.send(
          `MODE ${c} +b ${this.banMask(c, who, Number(args[i + 1] ?? "2"))}`,
        );
        return;
      }
      case "mode":
        if (!this.needServer(w) || args.length < 1) return;
        this.send(`MODE ${restOf(0)}`);
        return;
      case "op":
      case "deop":
      case "voice":
      case "devoice": {
        if (w.kind !== "channel" || args.length === 0 || !this.needServer(w))
          return;
        const letter = name.endsWith("op") ? "o" : "v";
        this.send(
          `MODE ${w.name} ${name.startsWith("de") ? "-" : "+"}${letter.repeat(args.length)} ${args.join(" ")}`,
        );
        return;
      }
      case "invite":
        if (args.length < 1 || !this.needServer(w)) return;
        this.send(`INVITE ${args[0]} ${args[1] ?? chan}`);
        return;
      case "nick": {
        if (args.length < 1) return;
        if (!this.connected || this.sock === null) {
          this.settings.nick = args[0];
          this.me = args[0];
          this.save();
          this.print(this.status, `*** Your nick is now ${args[0]}`, C.nick, 0);
          this.changed();
          return;
        }
        this.send(`NICK ${args[0]}`);
        return;
      }
      case "away":
        if (!this.needServer(w)) return;
        this.send(args.length > 0 ? `AWAY :${restOf(0)}` : "AWAY");
        return;
      case "back":
        if (this.needServer(w)) this.send("AWAY");
        return;
      case "whois":
      case "uwho":
        if (args.length < 1 || !this.needServer(w)) return;
        this.send(`WHOIS ${args[0]}`);
        return;
      case "ctcp": {
        if (args.length < 2 || !this.needServer(w)) return;
        const cmd = args[1].toUpperCase();
        let extra = restOf(2);
        if (cmd === "PING") {
          const now = Date.now();
          this.ctcpPings.set(lc(args[0]), now);
          extra = String(now);
        }
        this.send(
          `PRIVMSG ${args[0]} :${CTCP}${cmd}${extra ? ` ${extra}` : ""}${CTCP}`,
        );
        this.print(
          here,
          `-> [${args[0]}] ${cmd}${cmd === "PING" ? "" : extra ? ` ${extra}` : ""}`,
          C.ctcp,
          0,
        );
        return;
      }
      case "ctcpreply":
        if (args.length < 2 || !this.needServer(w)) return;
        this.send(
          `NOTICE ${args[0]} :${CTCP}${args[1].toUpperCase()}${args.length > 2 ? ` ${restOf(2)}` : ""}${CTCP}`,
        );
        return;
      case "quit":
      case "disconnect":
        return this.quit(
          args.length > 0 ? restOf(0) : this.settings.quitMessage,
        );
      case "server": {
        if (args.length === 0)
          return void this.connect(
            this.host || undefined,
            this.host ? this.port : undefined,
          );
        const [h, pt] = args[0].includes(":")
          ? args[0].split(":")
          : [args[0], args[1]];
        return void this.connect(
          h,
          pt !== undefined && Number(pt) > 0 ? Number(pt) : 6667,
        );
      }
      case "raw":
      case "quote":
        if (args.length > 0 && this.sock !== null) {
          const raw = args[0] === "-q" ? restOf(1) : restOf(0);
          this.send(raw);
          if (args[0] !== "-q")
            this.print(this.status, `-> Server: ${raw}`, C.other, 0);
        }
        return;
      case "list": {
        if (!this.needServer(w)) return;
        this.send(args.length > 0 ? `LIST ${args[0]}` : "LIST");
        return;
      }
      case "names":
        if (!this.needServer(w)) return;
        this.send(`NAMES ${args[0] ?? chan}`);
        return;
      case "echo": {
        let color = C.normal;
        let i = 0;
        let target: Win = here;
        if (args[i] === "-a") {
          target = this.active.kind === "list" ? this.status : this.active;
          i++;
        } else if (args[i] === "-s") {
          target = this.status;
          i++;
        }
        if (args[i] !== undefined && /^\d+$/.test(args[i])) {
          color = Number(args[i]) % 16;
          i++;
        }
        if (
          args[i] !== undefined &&
          i === 0 &&
          this.find(args[i]) !== undefined
        ) {
          target = this.find(args[i]) as Win;
          i++;
        }
        this.print(target, restOf(i), color, 0);
        return;
      }
      case "clear":
        return this.clear(
          args[0] !== undefined ? (this.find(args[0]) ?? here) : here,
        );
      case "clearall":
        for (const x of this.windows) this.clear(x);
        return;
      case "close":
        if (w.kind !== "status") this.close(w);
        return;
      case "exit":
        this.quit(this.settings.quitMessage);
        return this.ui.exit();
      case "ignore": {
        const remove = args[0] === "-r";
        const who = args[remove ? 1 : 0];
        if (who === undefined) {
          if (this.ignores.length === 0)
            this.print(here, `*** Ignore list is empty`, C.info, 0);
          for (const m of this.ignores)
            this.print(here, `*** Ignoring ${m}`, C.info, 0);
          return;
        }
        const mask =
          who.includes("!") || who.includes("@")
            ? who
            : this.maskOf(who, Number(args[remove ? 2 : 1] ?? "0"));
        if (remove) {
          this.ignores = this.ignores.filter((x) => x !== mask);
          this.print(here, `*** Removed ${mask} from ignore list`, C.info, 0);
        } else if (!this.ignores.includes(mask)) {
          this.ignores.push(mask);
          this.print(here, `*** Added ${mask} to ignore list`, C.info, 0);
        }
        return;
      }
      case "notify": {
        const remove = args[0] === "-r";
        const who = args[remove ? 1 : 0];
        const list = this.settings.notifyList;
        if (who === undefined) {
          for (const n of list)
            this.print(
              here,
              `*** ${n} ${this.notified.has(lc(n)) ? "is on IRC" : "is not on IRC"}`,
              C.notify,
              0,
            );
          if (list.length === 0)
            this.print(here, `*** Notify list is empty`, C.info, 0);
          return;
        }
        if (remove)
          this.settings.notifyList = list.filter((n) => !sameName(n, who));
        else if (!list.some((n) => sameName(n, who))) list.push(who);
        this.print(
          here,
          `*** ${remove ? "Removed" : "Added"} ${who} ${remove ? "from" : "to"} notify list`,
          C.info,
          0,
        );
        this.save();
        return;
      }
      case "set":
        if (args[0] !== undefined) this.setVariable(args[0], restOf(1));
        return;
      case "unset":
        for (const v of args) this.setVariable(v, null);
        return;
      case "inc":
      case "dec": {
        if (args[0] === undefined) return;
        const by = Number(args[1] ?? "1") || 1;
        const v =
          Number(
            this.variable(args[0].startsWith("%") ? args[0] : `%${args[0]}`) ??
              "0",
          ) || 0;
        this.setVariable(args[0], String(name === "inc" ? v + by : v - by));
        return;
      }
      case "timer":
      case "timers": {
        let i = 0;
        let tname = "";
        if (name === "timer" && args[0] !== undefined && !/^\d+$/.test(args[0]))
          tname = args[i++];
        if (args[i] === "off") {
          for (const t of this.timers.filter(
            (x) => tname === "" || x.name === tname,
          ))
            clearTimeout(t.handle);
          this.timers = this.timers.filter(
            (x) => tname !== "" && x.name !== tname,
          );
          this.print(
            here,
            `*** Timer${tname === "" ? "s" : ` ${tname}`} off`,
            C.info,
            0,
          );
          return;
        }
        if (args.length < i + 3) {
          if (this.timers.length === 0)
            this.print(here, `*** No active timers`, C.info, 0);
          for (const t of this.timers)
            this.print(
              here,
              `*** Timer ${t.name} ${t.ms / 1000}s delay ${t.cmd}`,
              C.info,
              0,
            );
          return;
        }
        const reps = Number(args[i]);
        const secs = Number(args[i + 1]);
        const cmd = restOf(i + 2);
        tname =
          tname ||
          String(
            this.timers.reduce((n, t) => Math.max(n, Number(t.name) || 0), 0) +
              1,
          );
        const t: Timer = {
          name: tname,
          reps,
          ms: Math.max(0, secs) * 1000,
          cmd,
          handle: 0,
          win: w,
        };
        const fire = () => {
          this.run(t.cmd, { win: t.win });
          if (t.reps > 0 && --t.reps === 0)
            this.timers = this.timers.filter((x) => x !== t);
          else t.handle = setTimeout(fire, t.ms);
        };
        t.handle = setTimeout(fire, t.ms);
        this.timers.push(t);
        this.print(here, `*** Timer ${tname} activated`, C.info, 0);
        return;
      }
      case "beep":
        return this.ui.beep();
      case "dns": {
        const host = args[0];
        if (host === undefined) return;
        this.print(here, `*** Looking up ${host}`, C.info, 0);
        try {
          const ans = await lookup(host);
          this.print(
            here,
            `*** Resolved ${host} to ${ans.addresses.map(formatIp).join(" ")}`,
            C.info,
            0,
          );
        } catch (e) {
          if (!(e instanceof NetError)) throw e;
          this.print(here, `*** Unable to resolve ${host}`, C.info, 0);
        }
        return;
      }
      case "channel": {
        const cw = this.channel(args[0] ?? chan);
        if (cw !== undefined) this.ui.channelCentral(cw);
        return;
      }
      case "url":
        return this.ui.urls();
      case "run":
        if (args[0] !== undefined) this.ui.openUrl(restOf(0));
        return;
      case "dcc":
        this.print(
          here,
          `*** DCC isn't there yet in TypeScriptOS's mIRC`,
          C.info,
          0,
        );
        return;
      case "help":
        this.ui.message(
          "mIRC Help isn't installed.\n\nType /commands in any window; Tools has the aliases, popups and remote scripts.",
        );
        return;
      case "load":
      case "unload":
      case "splay":
      case "sound":
        this.print(here, `*** /${name}: not supported`, C.info, 0);
        return;
    }
    // Anything else goes to the server as it is, as mIRC did (/motd, /lusers, /who, /whowas...).
    if (!this.needServer(w)) return;
    this.send(`${name.toUpperCase()}${args.length > 0 ? ` ${restOf(0)}` : ""}`);
  }

  /** mIRC's mask types (0-9) of a nick whose address we know. */
  private maskOf(nick: string, type: number): string {
    let address = "";
    for (const w of this.windows) {
      const mem = w.kind === "channel" ? this.member(w, nick) : undefined;
      if (mem !== undefined && mem.address !== "") address = mem.address;
      if (w.kind === "query" && sameName(w.name, nick) && w.address !== "")
        address = w.address;
    }
    if (address === "") return `${nick}!*@*`;
    const [user, host] = address.split("@");
    const u = user.replace(/^~/, "");
    const domain = /^\d+\.\d+\.\d+\.\d+$/.test(host)
      ? `${host.split(".").slice(0, 3).join(".")}.*`
      : `*.${host.split(".").slice(1).join(".")}`;
    switch (type % 5) {
      case 0:
        return `*!${user}@${host}`;
      case 1:
        return `*!*${u}@${host}`;
      case 2:
        return `*!*@${host}`;
      case 3:
        return `*!*${u}@${domain}`;
      default:
        return `*!*@${domain}`;
    }
  }
  private banMask(_chan: string, who: string, type: number): string {
    return who.includes("!") || who.includes("@")
      ? who
      : this.maskOf(who, type);
  }

  // ---- popups and remote

  /** A popup's menu: its items, each with what it runs (or what's under it). */
  popup(kind: PopupKind): PopupItem[] {
    return parsePopup(this.settings.popups[kind]);
  }

  private userLevel(nick: string, address: string): number {
    const who = `${nick}!${address}`;
    let level = 1;
    for (const l of this.settings.users) {
      const i = l.indexOf(":");
      if (i < 0) continue;
      const lv = Number(l.slice(0, i));
      if (Number.isFinite(lv) && wildcard(l.slice(i + 1).trim())(who))
        level = Math.max(level, lv);
    }
    return level;
  }

  /** The remote's event lines for `event`, run where they match. */
  private remote(event: string, ctx: Ctx): void {
    for (const raw of this.settings.remote) {
      const l = raw.trim();
      if (!/^on /i.test(l)) continue;
      const parts = l.slice(3).split(":");
      if (parts.length < 3) continue;
      const level = parts[0].replace(/^[!@]+/, "");
      if (parts[1].toUpperCase() !== event) continue;
      let match = "*";
      let where = "*";
      let cmd: string;
      if (["TEXT", "ACTION", "NOTICE"].includes(event)) {
        if (parts.length < 5) continue;
        match = parts[2];
        where = parts[3];
        cmd = parts.slice(4).join(":");
      } else if (["JOIN", "PART", "KICK"].includes(event)) {
        if (parts.length < 4) continue;
        where = parts[2];
        cmd = parts.slice(3).join(":");
      } else cmd = parts.slice(2).join(":");
      if (
        parts[0].startsWith("!") &&
        ctx.nick !== undefined &&
        this.isMe(ctx.nick)
      )
        continue;
      if (
        level !== "*" &&
        ctx.nick !== undefined &&
        this.userLevel(ctx.nick, ctx.address ?? "") < (Number(level) || 1)
      )
        continue;
      if (match !== "*" && !wildcard(match)(strip(ctx.text ?? ""))) continue;
      if (where !== "*") {
        if (where === "#" && ctx.chan === undefined) continue;
        if (where === "?" && ctx.chan !== undefined) continue;
        if (
          where.startsWith("#") &&
          where !== "#" &&
          !where
            .split(",")
            .some((c) => ctx.chan !== undefined && sameName(c, ctx.chan))
        )
          continue;
      }
      this.run(cmd, ctx);
    }
  }
}

export type PopupItem =
  { label: string; cmd: string | null; sub: PopupItem[] } | { separator: true };

/** Popup lines ("Label:/cmd", ".Sub:/cmd", "-") as a tree. */
export function parsePopup(lines: string[]): PopupItem[] {
  const root: PopupItem[] = [];
  const stack: PopupItem[][] = [root];
  for (const raw of lines) {
    const l = raw.replace(/\s+$/, "");
    if (l.trim() === "" || l.trim().startsWith(";")) continue;
    let depth = 0;
    while (l[depth] === ".") depth++;
    const body = l.slice(depth);
    stack.length = Math.min(stack.length, depth + 1);
    const into = stack[stack.length - 1];
    if (body === "-") {
      into.push({ separator: true });
      continue;
    }
    const colon = body.indexOf(":");
    const item: PopupItem = {
      label: colon < 0 ? body : body.slice(0, colon),
      cmd: colon < 0 ? null : body.slice(colon + 1),
      sub: [],
    };
    into.push(item);
    if (item.cmd === null) stack.push(item.sub);
  }
  return root;
}

/** Commands split at " | " (a "|" with spaces about it, as mIRC's were). */
export function splitCommands(line: string): string[] {
  return line.split(/\s\|\s/);
}

function sortPrefixes(p: string, order: string): string {
  return [...p].sort((a, b) => order.indexOf(a) - order.indexOf(b)).join("");
}
function addMode(modes: string, m: string): string {
  return modes.includes(m) ? modes : modes + m;
}
function applyUserModes(have: string, change: string): string {
  let on = true;
  let out = have.replace(/^\+/, "");
  for (const c of change) {
    if (c === "+" || c === "-") on = c === "+";
    else if (on && !out.includes(c)) out += c;
    else if (!on) out = out.replace(c, "");
  }
  return out === "" ? "" : `+${out}`;
}

/** A channel's modes, as its title shows them: "+ntkl key 10". */
export function modeString(w: Win): string {
  if (w.modes === "") return "";
  let s = `+${w.modes}`;
  if (w.modes.includes("k") && w.key !== "") s += ` ${w.key}`;
  if (w.modes.includes("l") && w.limit !== "") s += ` ${w.limit}`;
  return s;
}

/** A member's rank for the nick list: ops, then halfops, voices, the rest. */
export function rank(m: Member, order: string): number {
  return m.prefixes === "" ? order.length : order.indexOf(m.prefixes[0]);
}
