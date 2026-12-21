// Dial-Up Networking, the web's (platform/web): the browser has no NIC, so
// a call to an ISP (server/inf-eth0/) gives it one. What's dialed is a
// WebSocket's address ("tsos.catfla.re/inf-eth0"). The modem is a V.90
// one, and the ISP's trains with it, which takes a while (the time a real
// pair takes) and settles at a rate the line allows, which the call then
// goes at; then the user name and password go, and once the ISP takes
// them, Ethernet frames go both ways, a binary message each, through a NIC
// of ours, the Dial-Up Adapter: DHCP gives it its address as any does.
//
//   client: {"modem": "V.90"}                         (text)
//   server: {"connect": 49333, "tx": 31200, "modulation": "V.90", ...}
//        or {"ok": false, "error": "..."}, and it closes
//   client: {"user": "...", "password": "..."}
//   server: {"ok": true, "mac": "02:..:..", "banner": "...", "speed": 49333}
//        or {"ok": false, "error": "..."}, and it closes
//   then:   frames, both ways                         (binary)
//
// The WebSocket's events come between the event loop's turns, from the
// browser's: what they bring is news this agent tells itself, so that it's
// dealt with in a turn, as the page's input is.
//
// Connections (a name, the number, the user name and, if it's to be saved,
// the password) are who's logged on's, in ~/.config/tsos/dialup.json; their
// session's end hangs up.
import { agentId, timeNow } from "jsos:intrinsics";
import { create } from "zustand";
import { root } from "@/hw/device";
import { handle, tell } from "@/hw/link";
import { onSession } from "@/session";
import { loadSettings, saveSettings } from "@/shell/settings";
import type { User } from "@/posix/protocol";
import { addNic, removeNic } from "./nic";
import type { Nic } from "./nic";
import { formatIp } from "./addr";
import { watchIfaces } from "./stack";

export type Connection = {
  name: string;
  number: string;
  user: string;
  /** Saved, or "" (asked for each time). */
  password: string;
};

export type DialState =
  "idle" | "dialing" | "verifying" | "logging-on" | "connected";

export type DialUp = {
  connections: Connection[];
  state: DialState;
  /** The connection being made or made. */
  name: string;
  /** Why the last call ended, if it wasn't hung up: what to tell. */
  error: string;
  /** When it connected (timeNow()), the address it got, what the server said. */
  since: number;
  address: string;
  banner: string;
  /** The rate the modems trained at, as Windows 95 said it ("49,333 bps"), or "". */
  speed: string;
  /** Bytes, for the Connected To dialog and the tray's lights. */
  received: number;
  sent: number;
};

/** The modem: what it tells the ISP's it can do. */
const MODEM = "V.90";

const CONNECTIONS_MAX = 32;
/** How long the server has to answer, at each step (ms). */
const PATIENCE = 20000;
/** How long the modems have to train, as Windows 95 waited for a carrier (ms). */
const CARRIER_WAIT = 60000;
/** Frames waiting for the next turn, at most (more are dropped, as a full ring's). */
const QUEUE_MAX = 1024;

/** The make-believe modem takes this long to dial, at least (ms). */
const DIALING = 1200;

export const useDialUp = create<DialUp>()(() => ({
  connections: [],
  state: "idle",
  name: "",
  error: "",
  since: 0,
  address: "",
  banner: "",
  speed: "",
  received: 0,
  sent: 0,
}));

/** The number a new connection has: this page's own access server. */
export function defaultNumber(): string {
  const host = (globalThis as { location?: { host?: string } }).location?.host;
  return `${host || "tsos.catfla.re"}/inf-eth0`;
}

/** The WebSocket's URL for a number: as typed if it says, else wss:, or ws: on the page's own host when the page is http:. */
export function numberUrl(number: string): string {
  const n = number.trim();
  if (/^wss?:\/\//i.test(n)) return n;
  const loc = (
    globalThis as { location?: { host?: string; protocol?: string } }
  ).location;
  const host = n.split("/")[0];
  const plain = loc?.protocol === "http:" && host === loc.host;
  return `${plain ? "ws" : "wss"}://${n}`;
}

// ------------------------------------------------------------ the call

type WS = {
  readyState: number;
  binaryType: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
};

type Call = {
  ws: WS;
  nic: Nic | null;
  /** Ended: what comes after is ignored. */
  over: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

let call: Call | null = null;
/** What the WebSocket brought, for the next turn: frames, text, or that it closed (the reason). */
const inbox: (
  | { frame: Uint8Array }
  | { text: string }
  | { closed: string }
  | { opened: number }
)[] = [];

function post(m: (typeof inbox)[number]): void {
  if ("frame" in m && inbox.length >= QUEUE_MAX) {
    if (call?.nic) call.nic.droppedByCard(1);
    return;
  }
  inbox.push(m);
  if (inbox.length === 1) tell(agentId(), "dialup.inbox");
}

function set(s: Partial<DialUp>): void {
  useDialUp.setState(s);
}

function patience(c: Call, what: string, ms = PATIENCE): void {
  if (c.timer !== null) clearTimeout(c.timer);
  c.timer = setTimeout(() => {
    if (call === c) end(c, what);
  }, ms);
}

/** A rate, as Windows 95 said it: "49,333 bps". */
export function formatSpeed(bps: number): string {
  return `${String(Math.round(bps)).replace(/\B(?=(\d{3})+$)/g, ",")} bps`;
}

/** Calls `c`, with `password` (the saved one, or what was typed). */
export function dial(c: Connection, password: string): void {
  if (call !== null) hangUp();
  const Ctor = (globalThis as { WebSocket?: new (url: string) => WS })
    .WebSocket;
  set({
    state: "dialing",
    name: c.name,
    error: "",
    address: "",
    banner: "",
    speed: "",
    received: 0,
    sent: 0,
  });
  if (Ctor === undefined) {
    set({ state: "idle", error: "There is no modem on this computer." });
    return;
  }
  let ws: WS;
  try {
    ws = new Ctor(numberUrl(c.number));
  } catch {
    set({
      state: "idle",
      error: `${c.number} isn't a number that can be dialed.`,
    });
    return;
  }
  ws.binaryType = "arraybuffer";
  const me: Call = { ws, nic: null, over: false, timer: null };
  call = me;
  inbox.length = 0;
  const started = timeNow();
  ws.onopen = () => call === me && post({ opened: started });
  ws.onmessage = (e) => {
    if (call !== me) return;
    if (typeof e.data === "string") post({ text: e.data });
    else if (e.data instanceof ArrayBuffer)
      post({ frame: new Uint8Array(e.data) });
  };
  ws.onclose = (e) => call === me && post({ closed: e.reason });
  ws.onerror = () => {};
  patience(
    me,
    "The computer you are dialing in to is not answering. Try again later.",
  );
  pending = { user: c.user, password };
}

/** What's sent once the call is answered. */
let pending: { user: string; password: string } | null = null;

/** Ends the call (nothing's told: it was asked for). */
export function hangUp(): void {
  if (call !== null) end(call, "");
}

function end(c: Call, why: string): void {
  if (c.over) return;
  c.over = true;
  if (c.timer !== null) clearTimeout(c.timer);
  try {
    c.ws.close(1000, "hung up");
  } catch {
    // (Closed already.)
  }
  if (c.nic !== null) removeNic(c.nic);
  if (call === c) {
    call = null;
    inbox.length = 0;
    pending = null;
  }
  set({ state: "idle", error: why, address: "" });
}

handle("dialup.inbox", () => {
  const c = call;
  const items = inbox.splice(0);
  if (c === null) return;
  for (const m of items) {
    if (c.over) return;
    if ("frame" in m) {
      if (c.nic !== null) c.nic.received(m.frame);
    } else if ("opened" in m) {
      // Dialing takes its time; then the ISP's modem answers, and they train.
      const wait = Math.max(0, DIALING - (timeNow() - m.opened));
      setTimeout(() => {
        if (c.over) return;
        c.ws.send(JSON.stringify({ modem: MODEM }));
        patience(
          c,
          "The computer you are dialing in to is not answering. Try again later.",
          CARRIER_WAIT,
        );
      }, wait);
    } else if ("text" in m) answered(c, m.text);
    else
      end(
        c,
        useDialUp.getState().state === "connected"
          ? `The connection to ${useDialUp.getState().name} was terminated.${m.closed ? ` (${m.closed})` : ""}`
          : m.closed ||
              "The computer you are dialing in to cannot establish a Dial-Up Networking connection.",
      );
  }
});

const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;

function answered(c: Call, text: string): void {
  if (c.nic !== null) return;
  let a: {
    ok?: unknown;
    mac?: unknown;
    banner?: unknown;
    error?: unknown;
    connect?: unknown;
    speed?: unknown;
  };
  try {
    a = JSON.parse(text) as typeof a;
  } catch {
    return end(c, "The computer you are dialing in to answered nonsense.");
  }
  if (typeof a.connect === "number" && a.ok === undefined) {
    // The modems have trained: now who's calling.
    if (useDialUp.getState().state !== "dialing") return;
    set({ state: "verifying", speed: formatSpeed(a.connect) });
    const p = pending;
    pending = null;
    c.ws.send(
      JSON.stringify({ user: p?.user ?? "", password: p?.password ?? "" }),
    );
    return patience(
      c,
      "The computer you are dialing in to is not answering. Try again later.",
    );
  }
  if (a.ok !== true || typeof a.mac !== "string" || !MAC.test(a.mac))
    return end(
      c,
      typeof a.error === "string"
        ? a.error.slice(0, 200)
        : "The computer you are dialing in to cannot establish a Dial-Up Networking connection. Check your password, and then try again.",
    );
  const mac = new Uint8Array(a.mac.split(":").map((h) => parseInt(h, 16)));
  const speed =
    typeof a.speed === "number"
      ? formatSpeed(a.speed)
      : useDialUp.getState().speed;
  set({
    state: "logging-on",
    banner: typeof a.banner === "string" ? a.banner.slice(0, 200) : "",
    speed,
  });
  c.nic = addNic(root, {
    mac,
    describe: () => "Dial-Up Adapter",
    ip4Only: true,
    transmit: (frame) => {
      if (c.over || c.ws.readyState !== 1) return false;
      c.ws.send(frame);
      return true;
    },
  });
  c.nic.setLink(true, speed);
  patience(
    c,
    "The computer you are dialing in to didn't give this one an address.",
  );
}

// The connection's address, as DHCP gives it; the bytes, now and then.
watchIfaces({
  configured: (i) => {
    const c = call;
    if (c === null || c.nic !== i.nic) return;
    if (i.ip === 0) return;
    if (c.timer !== null) clearTimeout(c.timer);
    c.timer = null;
    if (useDialUp.getState().state !== "connected")
      set({ state: "connected", since: timeNow() });
    set({ address: formatIp(i.ip) });
  },
});

/** Its bytes so far, for who shows them (the tray, Connected To). */
export function dialStats(): { received: number; sent: number } {
  const s = call?.nic?.stats;
  return { received: s?.rxBytes ?? 0, sent: s?.txBytes ?? 0 };
}

// ------------------------------------------------------------ connections

const str = (v: unknown, max: number): string =>
  typeof v === "string" ? v.slice(0, max) : "";

async function load(u: User): Promise<Connection[]> {
  const raw = await loadSettings("dialup", u);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (c): c is Record<string, unknown> =>
        typeof c === "object" && c !== null && typeof c.name === "string",
    )
    .map((c) => ({
      name: str(c.name, 64),
      number: str(c.number, 256),
      user: str(c.user, 64),
      password: str(c.password, 128),
    }))
    .filter((c) => c.name !== "")
    .slice(0, CONNECTIONS_MAX);
}

async function save(): Promise<void> {
  // In ~/.config/tsos, which is theirs alone (0700): passwords are in it.
  if (!(await saveSettings("dialup", useDialUp.getState().connections)))
    throw new Error("The connections couldn't be saved.");
}

/** Adds a connection, or replaces the one of its name (`was`: its old name). */
export async function saveConnection(
  c: Connection,
  was: string = c.name,
): Promise<void> {
  const name = c.name.trim();
  if (name === "" || name.length > 64)
    throw new Error("A connection's name is 1 to 64 characters.");
  const { connections } = useDialUp.getState();
  if (name !== was && connections.some((x) => x.name === name))
    throw new Error(`There's a connection called ${name} already.`);
  if (
    connections.length >= CONNECTIONS_MAX &&
    !connections.some((x) => x.name === was)
  )
    throw new Error("There are too many connections.");
  const next = connections.filter((x) => x.name !== was);
  next.push({ ...c, name });
  next.sort((a, b) => a.name.localeCompare(b.name));
  useDialUp.setState({ connections: next });
  await save();
}

export async function deleteConnection(name: string): Promise<void> {
  useDialUp.setState({
    connections: useDialUp
      .getState()
      .connections.filter((c) => c.name !== name),
  });
  await save();
}

onSession({
  begin: async (user) => {
    useDialUp.setState({ connections: await load(user) });
  },
  end: () => {
    hangUp();
    useDialUp.setState({ connections: [], error: "" });
  },
});
