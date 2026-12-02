// What mIRC keeps: who you are, the servers, the options, the channels
// folder, the notify list, the URLs caught, and the scripts (aliases,
// popups, users, variables, remote). It's kept as mirc.ini was, an INI
// file whose lists are n0=, n1=, ..., in the home of whoever runs it
// (~/.config/tsos/mirc.ini).
import { print } from "jsos:intrinsics";
import { FsError, join } from "@/fs/client";
import { currentUser, sessionFiles } from "@/session";

export type Server = {
  desc: string;
  host: string;
  ports: string;
  group: string;
};

export type PopupKind = "status" | "channel" | "query" | "nicklist" | "menubar";
export const POPUP_KINDS: PopupKind[] = [
  "status",
  "channel",
  "query",
  "nicklist",
  "menubar",
];

export type Settings = {
  name: string;
  email: string;
  nick: string;
  anick: string;
  invisible: boolean;
  /** The server chosen: an index into `servers`. */
  server: number;
  servers: Server[];
  // Connect, Options
  connectOnStartup: boolean;
  reconnect: boolean;
  retry: boolean;
  retries: number;
  retryDelay: number;
  quitMessage: string;
  // Identd
  identd: boolean;
  identUser: string;
  identSystem: string;
  // Perform
  perform: boolean;
  performLines: string[];
  // IRC
  rejoinOnKick: boolean;
  joinOnInvite: boolean;
  whoisOnQuery: boolean;
  beepOnQuery: boolean;
  timestamp: boolean;
  showModePrefix: boolean;
  whoisInActive: boolean;
  urlCatcher: boolean;
  // Logging
  logChannels: boolean;
  logQueries: boolean;
  logDir: string;
  // The channels folder
  folder: string[];
  folderOnConnect: boolean;
  // Notify
  notify: boolean;
  notifyList: string[];
  urls: string[];
  // Scripts
  aliases: string[];
  popups: Record<PopupKind, string[]>;
  users: string[];
  variables: string[];
  remote: string[];
  /** The options dialog shows on startup until it's been used once, as it did. */
  firstRun: boolean;
};

const SERVERS: Server[] = [
  {
    desc: "Libera.Chat: Random server",
    host: "irc.libera.chat",
    ports: "6665-6667",
    group: "Libera.Chat",
  },
  {
    desc: "OFTC: Random server",
    host: "irc.oftc.net",
    ports: "6667",
    group: "OFTC",
  },
  {
    desc: "EFnet: Random US EFnet server",
    host: "irc.efnet.org",
    ports: "6665-6669",
    group: "EFnet",
  },
  {
    desc: "EFnet: US, NY, Mount Kisco",
    host: "irc.mzima.net",
    ports: "6667",
    group: "EFnet",
  },
  {
    desc: "IRCnet: Random server",
    host: "open.ircnet.net",
    ports: "6667",
    group: "IRCnet",
  },
  {
    desc: "Undernet: Random US server",
    host: "us.undernet.org",
    ports: "6660-6669",
    group: "Undernet",
  },
  {
    desc: "Undernet: Random EU server",
    host: "eu.undernet.org",
    ports: "6660-6669",
    group: "Undernet",
  },
  {
    desc: "DALnet: Random server",
    host: "irc.dal.net",
    ports: "6660-6669",
    group: "DALnet",
  },
  {
    desc: "QuakeNet: Random server",
    host: "irc.quakenet.org",
    ports: "6667",
    group: "QuakeNet",
  },
  {
    desc: "Rizon: Random server",
    host: "irc.rizon.net",
    ports: "6660-6669",
    group: "Rizon",
  },
  {
    desc: "GeekShed: Random server",
    host: "irc.geekshed.net",
    ports: "6667",
    group: "GeekShed",
  },
  {
    desc: "Random Local Server",
    host: "10.0.2.2",
    ports: "6667",
    group: "Local",
  },
];

const ALIASES = [
  "/op /mode # +ooo $$1 $2 $3",
  "/dop /mode # -ooo $$1 $2 $3",
  "/j /join #$$1 $2-",
  "/p /part #",
  "/n /names #$$1",
  "/w /whois $$1",
  "/k /kick # $$1 $2-",
  "/q /query $$1",
  "/send /dcc send $1 $2",
  "/chat /dcc chat $1",
  "/ping /ctcp $$1 ping",
  "/s /server $$1-",
];

const POPUPS: Record<PopupKind, string[]> = {
  status: [
    "Lusers:/lusers",
    "Motd:/motd",
    "Time:/time",
    "-",
    'Join a channel:/join $?="Enter channel name:"',
    'Query a user:/query $$?="Enter nickname:"',
    'Send a notice:/notice $$?="Enter nickname:" $$?="Enter message:"',
    'Whois a user:/whois $$?="Enter nickname:"',
    "-",
    'Set Away:/away $$?="Enter away message:"',
    "Set Back:/away",
    'Change Nick:/nick $$?="Enter new nickname:"',
    "-",
    "Quit IRC:/quit",
  ],
  channel: [
    "Channel Modes:/channel",
    "Who's here?:/who #",
    "-",
    'Set Topic:/topic # $$?="Enter new topic:"',
    "-",
    "Part channel:/part #",
  ],
  query: [
    "Info:/uwho $1",
    "Whois:/whois $$1",
    "-",
    "Ignore:/ignore $$1 1 | /closemsg $$1",
    "-",
    "CTCP",
    ".Ping:/ctcp $$1 ping",
    ".Time:/ctcp $$1 time",
    ".Version:/ctcp $$1 version",
    "DCC",
    ".Send:/dcc send $$1",
    ".Chat:/dcc chat $$1",
  ],
  nicklist: [
    "Info:/uwho $1",
    "Whois:/whois $$1",
    "Query:/query $$1",
    "-",
    "Control",
    ".Ignore:/ignore $$1 1",
    ".Unignore:/ignore -r $$1 1",
    ".Op:/mode # +ooo $$1 $2 $3",
    ".Deop:/mode # -ooo $$1 $2 $3",
    ".Voice:/mode # +vvv $$1 $2 $3",
    ".Devoice:/mode # -vvv $$1 $2 $3",
    ".Kick:/kick # $$1",
    '.Kick (why):/kick # $$1 $$?="Reason:"',
    ".Ban:/ban $$1 2",
    ".Ban, Kick:/ban $$1 2 | /timer 1 3 /kick # $$1",
    '.Ban, Kick (why):/ban $$1 2 | /timer 1 3 /kick # $$1 $$?="Reason:"',
    "CTCP",
    ".Ping:/ctcp $$1 ping",
    ".Time:/ctcp $$1 time",
    ".Version:/ctcp $$1 version",
    "DCC",
    ".Send:/dcc send $$1",
    ".Chat:/dcc chat $$1",
    "-",
    "Slap!:/me slaps $$1 around a bit with a large trout",
  ],
  menubar: [
    '&Join channel:/join $?="Enter channel name:"',
    '&Part channel:/part $?="Enter channel name:"',
    '&Query user:/query $$?="Enter nickname:"',
    '&Send notice:/notice $$?="Enter nickname:" $$?="Enter message:"',
    '&Whois user:/whois $$?="Enter nickname:"',
    "Send &CTCP",
    '.&Ping:/ctcp $$?="Enter nickname:" ping',
    '.&Time:/ctcp $$?="Enter nickname:" time',
    '.&Version:/ctcp $$?="Enter nickname:" version',
    "Set &Away",
    '.Set &Away:/away $$?="Enter away message:"',
    ".Set &Back:/away",
    "-",
    '&Invite user:/invite $$?="Enter nickname and channel:"',
    '&Ban user:/ban $$?="Enter channel and nickname:"',
    '&Kick user:/kick $$?="Enter channel and nickname:"',
    '&Ignore user:/ignore $$?="Enter nickname:"',
    '&Unignore user:/ignore -r $$?="Enter nickname:"',
    '&Op user:/mode $$?="Enter channel:" +o $$?="Enter nickname:"',
    '&Deop user:/mode $$?="Enter channel:" -o $$?="Enter nickname:"',
    "-",
    '&Change nick:/nick $$?="Enter new nickname:"',
    "&Quit IRC:/quit",
  ],
};

const REMOTE = [
  "; Lines here run on what happens: on <level>:<EVENT>:<match>:<where>:<commands>",
  "; EVENT is TEXT, ACTION, NOTICE, JOIN, PART, KICK, QUIT, NICK, INVITE, CONNECT or DISCONNECT;",
  "; <where> is a #channel, # (any), ? (a private message) or * (anywhere).",
  "; For example:",
  "; on 1:TEXT:hello*:#:/msg $chan Hello $nick!",
];

export function defaults(): Settings {
  const user = currentUser();
  const who = user?.name ?? "user";
  return {
    name: "TypeScriptOS User",
    email: `${who}@typescriptos`,
    nick: "",
    anick: "",
    invisible: true,
    server: 0,
    servers: SERVERS.map((s) => ({ ...s })),
    connectOnStartup: false,
    reconnect: true,
    retry: false,
    retries: 99,
    retryDelay: 10,
    quitMessage: "",
    identd: true,
    identUser: who,
    identSystem: "UNIX",
    perform: false,
    performLines: [],
    rejoinOnKick: false,
    joinOnInvite: false,
    whoisOnQuery: false,
    beepOnQuery: false,
    timestamp: false,
    showModePrefix: true,
    whoisInActive: false,
    urlCatcher: true,
    logChannels: false,
    logQueries: false,
    logDir: "mirc/logs",
    folder: [
      "#help",
      "#irchelp",
      "#linux",
      "#chat",
      "#mirc",
      "#newbies",
      "#typescript",
    ],
    folderOnConnect: true,
    notify: true,
    notifyList: [],
    urls: [],
    aliases: [...ALIASES],
    popups: {
      status: [...POPUPS.status],
      channel: [...POPUPS.channel],
      query: [...POPUPS.query],
      nicklist: [...POPUPS.nicklist],
      menubar: [...POPUPS.menubar],
    },
    users: [],
    variables: [],
    remote: [...REMOTE],
    firstRun: true,
  };
}

// ---- mirc.ini

const yn = (b: boolean) => (b ? "1" : "0");

function toIni(s: Settings): string {
  const out: string[] = [];
  const section = (name: string, pairs: [string, string][]) => {
    out.push(`[${name}]`);
    for (const [k, v] of pairs) out.push(`${k}=${v}`);
    out.push("");
  };
  const list = (name: string, lines: string[]) =>
    section(
      name,
      lines.map((l, i) => [`n${i}`, l]),
    );
  section("mirc", [
    ["user", s.name],
    ["email", s.email],
    ["nick", s.nick],
    ["anick", s.anick],
    ["host", String(s.server)],
  ]);
  section("options", [
    ["invisible", yn(s.invisible)],
    ["connectonstartup", yn(s.connectOnStartup)],
    ["reconnect", yn(s.reconnect)],
    ["retry", yn(s.retry)],
    ["retries", String(s.retries)],
    ["retrydelay", String(s.retryDelay)],
    ["quit", s.quitMessage],
    ["identd", yn(s.identd)],
    ["identuser", s.identUser],
    ["identsystem", s.identSystem],
    ["perform", yn(s.perform)],
    ["rejoinonkick", yn(s.rejoinOnKick)],
    ["joinoninvite", yn(s.joinOnInvite)],
    ["whoisonquery", yn(s.whoisOnQuery)],
    ["beeponquery", yn(s.beepOnQuery)],
    ["timestamp", yn(s.timestamp)],
    ["modeprefix", yn(s.showModePrefix)],
    ["whoisinactive", yn(s.whoisInActive)],
    ["urlcatcher", yn(s.urlCatcher)],
    ["logchannels", yn(s.logChannels)],
    ["logqueries", yn(s.logQueries)],
    ["logdir", s.logDir],
    ["folderonconnect", yn(s.folderOnConnect)],
    ["notify", yn(s.notify)],
    ["firstrun", yn(s.firstRun)],
  ]);
  section(
    "servers",
    s.servers.map((v, i) => [
      `n${i}`,
      `${v.desc}SERVER:${v.host}:${v.ports}GROUP:${v.group}`,
    ]),
  );
  list("chanfolder", s.folder);
  list("perform", s.performLines);
  list("notify", s.notifyList);
  list("urls", s.urls);
  list("aliases", s.aliases);
  for (const k of POPUP_KINDS) list(`popups-${k}`, s.popups[k]);
  list("users", s.users);
  list("variables", s.variables);
  list("remote", s.remote);
  return out.join("\r\n");
}

function fromIni(text: string): Settings {
  const s = defaults();
  const sections = new Map<string, Map<string, string>>();
  let cur: Map<string, string> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s+/, "");
    if (line.startsWith("[") && line.includes("]")) {
      cur = new Map();
      sections.set(line.slice(1, line.indexOf("]")).toLowerCase(), cur);
    } else if (cur !== null) {
      const eq = line.indexOf("=");
      if (eq > 0) cur.set(line.slice(0, eq).toLowerCase(), line.slice(eq + 1));
    }
  }
  const get = (sec: string, k: string): string | undefined =>
    sections.get(sec)?.get(k);
  const str = (sec: string, k: string, d: string) => get(sec, k) ?? d;
  const bool = (k: string, d: boolean) => {
    const v = get("options", k);
    return v === undefined ? d : v === "1";
  };
  const num = (k: string, d: number) => {
    const v = Number(get("options", k));
    return Number.isFinite(v) && v >= 0 ? v : d;
  };
  const list = (sec: string, d: string[]): string[] => {
    const m = sections.get(sec);
    if (m === undefined) return d;
    const out: string[] = [];
    for (let i = 0; m.has(`n${i}`); i++) out.push(m.get(`n${i}`) ?? "");
    return out;
  };
  s.name = str("mirc", "user", s.name);
  s.email = str("mirc", "email", s.email);
  s.nick = str("mirc", "nick", s.nick);
  s.anick = str("mirc", "anick", s.anick);
  s.invisible = bool("invisible", s.invisible);
  s.connectOnStartup = bool("connectonstartup", s.connectOnStartup);
  s.reconnect = bool("reconnect", s.reconnect);
  s.retry = bool("retry", s.retry);
  s.retries = num("retries", s.retries);
  s.retryDelay = num("retrydelay", s.retryDelay);
  s.quitMessage = str("options", "quit", s.quitMessage);
  s.identd = bool("identd", s.identd);
  s.identUser = str("options", "identuser", s.identUser);
  s.identSystem = str("options", "identsystem", s.identSystem);
  s.perform = bool("perform", s.perform);
  s.rejoinOnKick = bool("rejoinonkick", s.rejoinOnKick);
  s.joinOnInvite = bool("joinoninvite", s.joinOnInvite);
  s.whoisOnQuery = bool("whoisonquery", s.whoisOnQuery);
  s.beepOnQuery = bool("beeponquery", s.beepOnQuery);
  s.timestamp = bool("timestamp", s.timestamp);
  s.showModePrefix = bool("modeprefix", s.showModePrefix);
  s.whoisInActive = bool("whoisinactive", s.whoisInActive);
  s.urlCatcher = bool("urlcatcher", s.urlCatcher);
  s.logChannels = bool("logchannels", s.logChannels);
  s.logQueries = bool("logqueries", s.logQueries);
  s.logDir = str("options", "logdir", s.logDir);
  s.folderOnConnect = bool("folderonconnect", s.folderOnConnect);
  s.notify = bool("notify", s.notify);
  s.firstRun = bool("firstrun", s.firstRun);
  const servers = list("servers", []);
  if (servers.length > 0) {
    s.servers = [];
    for (const l of servers) {
      const m = /^(.*)SERVER:([^:]+):([0-9,\-]*)GROUP:(.*)$/.exec(l);
      if (m !== null)
        s.servers.push({
          desc: m[1],
          host: m[2],
          ports: m[3] || "6667",
          group: m[4],
        });
    }
  }
  s.server = Math.min(
    Math.max(0, Number(str("mirc", "host", "0")) | 0),
    Math.max(0, s.servers.length - 1),
  );
  s.folder = list("chanfolder", s.folder);
  s.performLines = list("perform", s.performLines);
  s.notifyList = list("notify", s.notifyList);
  s.urls = list("urls", s.urls);
  s.aliases = list("aliases", s.aliases);
  for (const k of POPUP_KINDS) s.popups[k] = list(`popups-${k}`, s.popups[k]);
  s.users = list("users", s.users);
  s.variables = list("variables", s.variables);
  s.remote = list("remote", s.remote);
  return s;
}

const FILE = ".config/tsos/mirc.ini";
const MAX = 1 << 20;

const home = (): string | null => currentUser()?.home ?? null;

export async function loadSettings(): Promise<Settings> {
  const h = home();
  if (h === null) return defaults();
  try {
    const path = join(h, FILE);
    if ((await sessionFiles().find(path)) === null) return defaults();
    return fromIni(await sessionFiles().readText(path, MAX));
  } catch (e) {
    if (!(e instanceof FsError)) throw e;
    print(`mirc: ${e.message}`);
    return defaults();
  }
}

export async function saveSettings(s: Settings): Promise<void> {
  const h = home();
  if (h === null) return;
  const files = sessionFiles();
  try {
    for (const d of [join(h, ".config"), join(h, ".config/tsos")])
      if ((await files.find(d)) === null) await files.mkdir(d, 0o700);
    await files.writeFile(join(h, FILE), toIni(s));
  } catch (e) {
    if (!(e instanceof FsError)) throw e;
    print(`mirc: ${e.message}`);
  }
}

/** The ports a server's "6665-6667,7000" names, in order. */
export function portsOf(spec: string): number[] {
  const out: number[] = [];
  for (const part of spec.split(",")) {
    const [a, b] = part.split("-").map((x) => Number(x.trim()));
    if (!Number.isInteger(a) || a < 1 || a > 65535) continue;
    const end = Number.isInteger(b) && b >= a && b <= 65535 ? b : a;
    for (let p = a; p <= end && out.length < 64; p++) out.push(p);
  }
  return out.length > 0 ? out : [6667];
}
