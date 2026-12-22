// A page's scripts, as IE has them: its session with the world they run in
// (../dom/world, by ./sandbox). It keeps the copy of the page's tree IE lays
// out (./mirror), passes the keyboard's and the mouse's doings on, and does
// what the scripts can't: gets things off the network, as far as a page is
// to have them, shows message boxes, goes to other pages. What the world
// says is checked here, as whatever a page's scripts did to it, it's theirs.
import { clearInterval, setInterval, setTimeout } from "@/globals";
import { formatUrl, parseUrl, request, resolveUrl } from "@/net/http";
import { WebSocketClient } from "@/net/websocket";
import { askOnce, originOf } from "./ask";
import { jar, withinOf } from "./jar";
import type { Asker } from "./jar";
import type { Header, HttpResponse, Url } from "@/net/http";
import type { Surface } from "@/fb";
import type { KeyEvent, PointerEvent, Rect } from "@/react-fb";
import type { Modifiers, ToWorld } from "@/shell/apps/ie/dom/protocol";
import { formStateOf } from "./form";
import { boxesOf } from "./layout";
import type { Laid } from "./layout";
import {
  Download,
  HEADERS,
  USER_AGENT,
  baseOf,
  loadSheets,
  askerOf,
  readAll,
} from "./load";
import type { HtmlDoc } from "./load";
import { Mirror, worldId } from "./mirror";
import { note } from "./perf";
import { Sandbox } from "./sandbox";
import { attr } from "./style";
import type { Element } from "./style";

/** What a session has done by the window it's in. */
export type ScriptHost = {
  /** The page is another than it was: it's laid out again. */
  changed(): void;
  title(s: string): void;
  /** A message box: `done` when it's closed. */
  alert(text: string, done: () => void): void;
  /** The scripts are stuck: whether to end them. */
  stuck(answer: (end: boolean) => void): void;
  /** To another page, in the window `target` says ("": the page's own). */
  navigate(
    url: string,
    replace: boolean,
    post: string | null,
    target: string,
  ): void;
  history(delta: number): void;
  open(url: string): void;
  address(url: string): void;
  scrollTo(y: number): void;
  status(text: string): void;
  /** An exception nothing caught. */
  failed(text: string): void;
  /** Wants a picture got. */
  picture(url: string): void;
  /** The page's load event is over. */
  loaded(): void;
};

/** Where a page is: in a window of its own, or a frame of `parent`'s page (null: one without scripts), which is its element `el`. */
export type Place = {
  framed: boolean;
  parent: PageScripts | null;
  el: Element | null;
  /** The parent's address and origin, for document.referrer. */
  from: { url: string; origin: string } | null;
};
export const OUTERMOST: Place = {
  framed: false,
  parent: null,
  el: null,
  from: null,
};

/** How long scripts can go without answering before the user's asked (ms). */
const PATIENCE = 5000;
const PING = 1000;
/** The most of an answer a script gets, the most asked for at once, and waiting. */
const MAX_ANSWER = 8 << 20;
const AT_ONCE = 6;
const ASKED_MAX = 500;
const MAX_BODY = 4 << 20;
/** What a site can keep (localStorage), in characters. */
const STORAGE_MAX = 1 << 20;
/** How long after a click a script can open a window (ms). */
const CLICK = 1000;

/** How many pixels a page's canvases can have, in all (4 bytes each). */
const CANVAS_MAX = 1 << 24;

/** WebSockets a page has at once, and what waits to be sent on one (bytes). */
const SOCKETS_MAX = 100;
const UNSENT_MAX = 16 << 20;

/** What sites' scripts have stored, by origin (and the site they were in, as cookies: ./jar), while whoever's logged on is. */
const stores = new Map<string, Map<string, string>>();
export const forgetStores = (): void => stores.clear();

/** Headers a script doesn't set. */
const FORBIDDEN =
  /^(accept-charset|accept-encoding|access-control-.*|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|proxy-.*|referer|sec-.*|set-cookie|te|trailer|transfer-encoding|upgrade|user-agent|via)$/i;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SIMPLE = /^(accept|accept-language|content-language|content-type)$/i;
const SIMPLE_TYPE =
  /^(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)\s*(;|$)/i;
const METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);

type Asked = {
  id: number;
  url: Url;
  method: string;
  headers: Header[];
  body: Uint8Array | null;
  script: boolean;
  /** Whether cookies go with it: always, never, or to its own site alone. */
  credentials: "include" | "omit" | "same-origin";
};

const mods = (e: Modifiers): Modifiers => ({
  shiftKey: e.shiftKey,
  ctrlKey: e.ctrlKey,
  altKey: e.altKey,
});

/** The windows whose pages have scripts, by number: messages go between those of one page and its frames. */
const windows = new Map<number, PageScripts>();
let nextWindow = 1;

export class PageScripts {
  readonly win = nextWindow++;
  private readonly top: PageScripts;
  private readonly mirror: Mirror;
  private readonly box: Sandbox;
  private readonly origin: string;
  private readonly who: Asker;
  /** Its address, as cookies go by it. */
  private readonly at: Url | null;
  private readonly storeKey: string;
  /** What it was last told its cookies are, and how many it set since. */
  private cookies = "";
  private cookiesSet = 0;
  private readonly onCookies = () => this.sendCookies();
  private readonly dl = new Download();
  /** The tree has come from the world: until then the page is as it came. */
  live = false;
  /** The scripts were ended, or never were. */
  over = false;
  /** Whether they listen for keys. */
  keys = false;
  /** Counts what changed, for the layout. */
  revision = 0;
  private started = false;
  private waits = false;
  private ackTimer = false;
  private ping: { n: number; at: number } = { n: 0, at: 0 };
  private asking = false;
  private readonly timer: number;
  private readonly keysAsked = new Map<number, () => void>();
  private seq = 0;
  private readonly asked: Asked[] = [];
  private readonly running = new Map<number, Download>();
  private readonly pictures = new Set<string>();
  private focus: number | null = null;
  private lastClick = -Infinity;
  private view: { width: number; height: number };
  private scroll = 0;
  private sheetsRun = 0;
  /** Its WebSockets, by their numbers: there once they're open. */
  private readonly sockets = new Map<
    number,
    { ws: WebSocketClient | null; unsent: number; dl: Download }
  >();
  /** What's on the page's canvases, by their numbers. */
  private readonly canvases = new Map<number, Surface>();
  /** Told what changed on them (null: nobody draws them now). */
  onCanvas: ((el: Element, part: Rect) => void) | null = null;

  constructor(
    private readonly doc: HtmlDoc,
    private readonly host: ScriptHost,
    view: { width: number; height: number },
    private readonly now: () => number,
    private readonly place: Place = OUTERMOST,
  ) {
    this.view = view;
    this.origin = doc.origin;
    this.who = askerOf(doc);
    // (A srcdoc's is only its site's.)
    this.at =
      this.origin === "null"
        ? null
        : parseUrl(/^https?:/i.test(doc.url) ? doc.url : `${this.origin}/`);
    this.storeKey = `${this.at === null ? "" : withinOf(this.at, this.who)}|${this.origin}`;
    jar.heard.add(this.onCookies);
    this.top = place.parent?.top ?? this;
    windows.set(this.win, this);
    this.mirror = new Mirror(doc.document);
    this.box = new Sandbox(
      (m) => this.hear(m),
      () => {
        note("scripts ended: they said too much");
        this.end();
      },
    );
    this.timer = setInterval(() => this.watch(), PING);
  }

  /** Ends the scripts; the page stays as it is. */
  end(): void {
    if (this.over) return;
    this.over = true;
    windows.delete(this.win);
    jar.heard.delete(this.onCookies);
    clearInterval(this.timer);
    this.box.close();
    this.dl.stop();
    for (const d of this.running.values()) d.stop();
    this.running.clear();
    this.asked.length = 0;
    for (const s of this.sockets.values()) {
      s.ws?.abort();
      s.dl.stop();
    }
    this.sockets.clear();
    // Keys that wait do what they do.
    for (const f of this.keysAsked.values()) f();
    this.keysAsked.clear();
  }

  private post(m: ToWorld): void {
    if (!this.over) this.box.post(m);
  }

  /** Asks now and then whether they're still there; and the user, if they aren't. */
  private watch(): void {
    if (!this.started || this.asking) return;
    if (this.ping.at === 0) {
      this.ping = { n: this.ping.n + 1, at: this.now() };
      this.post({ t: "ping", n: this.ping.n });
    } else if (this.now() - this.ping.at > PATIENCE) {
      this.asking = true;
      this.host.stuck((end) => {
        this.asking = false;
        if (end) this.end();
        // Another while, then.
        else if (this.ping.at !== 0) this.ping.at = this.now();
      });
    }
  }

  // ---- What the world says ----

  private hear(x: unknown): void {
    if (this.over || typeof x !== "object" || x === null) return;
    const m = x as Record<string, unknown>;
    switch (m.t) {
      case "ready":
        return this.start();
      case "pong":
        if (m.n === this.ping.n) this.ping.at = 0;
        return;
      case "patch":
        return this.patch(m.patch);
      case "canvas":
        return this.drew(m.parts);
      case "key": {
        const f = this.keysAsked.get(m.seq as number);
        this.keysAsked.delete(m.seq as number);
        if (m.prevented !== true) f?.();
        return;
      }
      case "keys":
        this.keys = m.wanted === true;
        return;
      case "fetch":
        return this.ask(m);
      case "ws":
        return this.socket(m);
      case "wsSend": {
        const s = this.sockets.get(m.id as number);
        const { data } = m;
        if (typeof data !== "string" && !(data instanceof Uint8Array)) return;
        if (s === undefined || s.ws === null) return;
        const bytes =
          typeof data === "string"
            ? new TextEncoder().encode(data).length
            : data.length;
        s.unsent += bytes;
        if (s.unsent > UNSENT_MAX) return s.ws.abort();
        s.ws.send(data).then(
          () => {
            s.unsent -= bytes;
            this.post({ t: "ws", id: m.id as number, event: "sent", bytes });
          },
          () => {},
        );
        return;
      }
      case "wsClose": {
        const s = this.sockets.get(m.id as number);
        if (s === undefined) return;
        // (Not open yet: given up.)
        if (s.ws === null) return s.dl.stop();
        if (m.now === true) return s.ws.abort();
        const code = Number.isInteger(m.code) ? (m.code as number) : null;
        return s.ws.close(code, String(m.reason).slice(0, 123));
      }
      case "abort": {
        const id = m.id as number;
        const at = this.asked.findIndex((a) => a.id === id);
        if (at >= 0) this.asked.splice(at, 1);
        this.running.get(id)?.stop();
        return;
      }
      case "alert":
        if (!this.may("allow-modals")) return this.post({ t: "closed" });
        return this.host.alert(String(m.text).slice(0, 4000), () =>
          this.post({ t: "closed" }),
        );
      case "navigate": {
        const url = this.address(m.url);
        if (url === null) return;
        const post =
          typeof m.post === "string" ? m.post.slice(0, MAX_BODY) : null;
        const target = typeof m.target === "string" ? m.target : "";
        if (!this.mayGo(target)) return;
        return this.host.navigate(url, m.replace === true, post, target);
      }
      case "post":
        return this.posted(m);
      case "loaded":
        return this.host.loaded();
      case "history":
        if (Number.isInteger(m.delta)) this.host.history(m.delta as number);
        return;
      case "open": {
        const url = this.address(m.url);
        // Only for a click, once: no windows by themselves.
        if (url === null || !this.clicked() || !this.may("allow-popups"))
          return;
        this.lastClick = -Infinity;
        return this.host.open(url);
      }
      case "address": {
        const url = this.address(m.url);
        if (url !== null && originOf(parseUrl(url)) === this.origin)
          this.host.address(url);
        return;
      }
      case "focus":
        this.focus = typeof m.id === "number" ? m.id : 0;
        if (this.live) this.focused();
        return;
      case "scroll":
        if (typeof m.y === "number" && Number.isFinite(m.y))
          this.host.scrollTo(Math.max(0, m.y));
        return;
      case "picture": {
        const url = String(m.url);
        if (!/^data:image\//i.test(url) && this.address(url) === null) return;
        if (this.pictures.size > 2000) return;
        this.pictures.add(url);
        return this.host.picture(url);
      }
      case "cookie":
        this.cookiesSet++;
        if (this.at !== null && typeof m.text === "string")
          jar.set(m.text.slice(0, 16384), this.at, this.who);
        return this.sendCookies();
      case "store":
        return this.store(m.key, m.value);
      case "status":
        return this.host.status(String(m.text).slice(0, 500));
      case "error": {
        const text = String(m.text).slice(0, 1000);
        note(`script on ${this.doc.url}: ${text}`);
        return this.host.failed(text);
      }
    }
  }

  /** An address a page can go to or ask for (null: another kind). */
  private address(x: unknown): string | null {
    if (typeof x !== "string") return null;
    if (x === "about:blank") return x;
    if (!/^https?:\/\//i.test(x)) return null;
    try {
      const u = parseUrl(x);
      const hash = x.indexOf("#");
      return formatUrl(u) + (hash >= 0 ? x.slice(hash) : "");
    } catch {
      return null;
    }
  }

  private readonly clicked = () => this.now() - this.lastClick <= CLICK;
  /** Whether the page's sandbox, if it's in one, lets it do `what`. */
  private may(what: string): boolean {
    return this.doc.sandbox === null || this.doc.sandbox.has(what);
  }

  /** Whether the page can send window `target` elsewhere: itself, its frames; those it's in and new ones for a click alone. */
  private mayGo(target: string): boolean {
    const t = target.toLowerCase();
    if (t === "_blank") {
      if (!this.clicked() || !this.may("allow-popups")) return false;
      this.lastClick = -Infinity;
      return true;
    }
    if (!this.place.framed || (t !== "_top" && t !== "_parent")) return true;
    if (this.doc.sandbox === null) return this.clicked();
    return (
      this.may("allow-top-navigation") ||
      (this.may("allow-top-navigation-by-user-activation") && this.clicked())
    );
  }

  /** postMessage's: to a window of the same page's, if it's whose it's meant for. */
  private posted(m: Record<string, unknown>): void {
    let to: PageScripts | undefined;
    if (typeof m.frame === "number") {
      const el = this.mirror.element(m.frame);
      for (const w of windows.values())
        if (el !== null && w.place.el === el) to = w;
    } else if (typeof m.win === "number") to = windows.get(m.win);
    if (to === undefined || to.top !== this.top || !to.started) return;
    if (m.origin !== "*" && m.origin !== to.origin) return;
    to.post({
      t: "message",
      data: m.data,
      origin: this.origin,
      from: this.win,
      frame: this.place.parent === to ? worldId(this.place.el) : null,
    });
  }

  /** The page in the frame that's `el` has loaded. */
  frameLoaded(el: Element): void {
    const id = worldId(el);
    if (id !== null) this.post({ t: "frame", id });
  }

  private start(): void {
    if (this.started || this.doc.source === null) return;
    this.started = true;
    const from = this.place.from;
    this.post({
      t: "start",
      html: this.doc.source,
      url: this.doc.url,
      base: this.doc.fallback,
      origin: this.origin,
      referrer:
        from === null || from.origin === "null"
          ? ""
          : from.origin === this.origin
            ? from.url
            : `${from.origin}/`,
      win: this.win,
      // (A parent without scripts has no window to tell of: a number nobody has.)
      parent: this.place.framed ? (this.place.parent?.win ?? 0) : null,
      top: !this.place.framed ? null : this.top === this ? 0 : this.top.win,
      name: this.place.el === null ? "" : (attr(this.place.el, "name") ?? ""),
      userAgent: USER_AGENT,
      isolated: this.doc.isolated === true,
      ...this.view,
      cookies: (this.cookies = this.seen()),
      cookiesAt: this.at === null ? null : { at: this.at, who: this.who },
      storage: [...(stores.get(this.storeKey) ?? [])],
    });
    this.sendSheets();
  }

  private patch(p: unknown): void {
    this.mirror.apply(p);
    this.live = true;
    this.doc.sheets.touched();
    this.doc.base = baseOf(this.doc.document, this.doc.fallback);
    const { sheets, title } = p as { sheets?: unknown; title?: unknown };
    if (typeof title === "string") {
      const t = title.slice(0, 1000);
      this.host.title(t === "" ? this.doc.url : t);
    }
    if (sheets === true) this.getSheets();
    this.focused();
    this.revision++;
    this.waits = true;
    // If it isn't drawn (the window's hidden), it's to go on all the same.
    if (!this.ackTimer) {
      this.ackTimer = true;
      setTimeout(() => {
        this.ackTimer = false;
        this.ack();
      }, 500);
    }
    this.host.changed();
  }

  /** What's on canvas `el` (null: nothing yet). */
  canvas(el: Element): Surface | null {
    return this.canvases.get(worldId(el) ?? 0) ?? null;
  }
  /** Something was drawn on canvases. */
  private drew(parts: unknown): void {
    for (const p of Array.isArray(parts) ? parts.slice(0, 1000) : []) {
      const el = this.mirror.element(p?.id);
      if (el !== null && el.tagName === "canvas") this.part(el, p);
    }
    this.post({ t: "drawn" });
  }
  private part(el: Element, p: Record<string, unknown>): void {
    const { id, width, height, x, y, w, h } = p as Record<string, number>;
    if (
      ![width, height, x, y, w, h].every((n) => Number.isInteger(n) && n >= 0)
    )
      return;
    const from = p.pixels;
    if (
      x + w > width ||
      y + h > height ||
      !(from instanceof Uint8ClampedArray) ||
      from.length !== w * h * 4
    )
      return;
    let s = this.canvases.get(id);
    if (s === undefined || s.width !== width || s.height !== height) {
      this.canvases.delete(id);
      let used = width * height;
      for (const [k, c] of this.canvases)
        if (this.mirror.element(k) === null) this.canvases.delete(k);
        else used += c.width * c.height;
      if (used > CANVAS_MAX) return;
      s = { pixels: new Uint32Array(width * height), width, height };
      this.canvases.set(id, s);
    }
    // Red, green, blue and alpha to premultiplied 0xAARRGGBB.
    const src = new Uint32Array(from.buffer, from.byteOffset, w * h);
    const to = s.pixels;
    for (let r = 0; r < h; r++) {
      let i = r * w;
      for (let at = (y + r) * width + x, end = at + w; at < end; at++, i++) {
        const c = src[i];
        const a = c >>> 24;
        const red = c & 255;
        const green = (c >> 8) & 255;
        const blue = (c >> 16) & 255;
        to[at] =
          a === 255
            ? (0xff000000 | (red << 16) | (green << 8) | blue) >>> 0
            : ((a << 24) |
                (Math.round((red * a) / 255) << 16) |
                (Math.round((green * a) / 255) << 8) |
                Math.round((blue * a) / 255)) >>>
              0;
      }
    }
    this.onCanvas?.(el, { x, y, w, h });
  }

  private ack(): void {
    if (!this.waits) return;
    this.waits = false;
    this.post({ t: "ack" });
  }

  /** The keyboard where a script put it (0: nowhere). */
  private focused(): void {
    if (this.focus === null) return;
    const form = formStateOf(this.doc.document);
    const el = this.mirror.element(this.focus);
    if (el === null && this.focus !== 0) return;
    this.focus = null;
    form.focus = el;
    if (el !== null) form.caret = form.value(el).length;
    this.host.changed();
  }

  /** Style sheets that came or changed. */
  private getSheets(): void {
    const run = ++this.sheetsRun;
    loadSheets(
      this.doc.document,
      this.doc.base,
      this.dl,
      this.doc.texts,
      this.who,
    )
      .then(({ sheets, sources }) => {
        if (this.over || run !== this.sheetsRun) return;
        this.doc.sheets = sheets;
        this.doc.sources = sources;
        this.sendSheets();
        this.revision++;
        this.host.changed();
      })
      .catch(() => {});
  }
  private sendSheets(): void {
    this.post({
      t: "sheets",
      sheets: this.doc.sources,
      imports: [...this.doc.texts].flatMap(([url, text]): [string, string][] =>
        text === null ? [] : [[url, text]],
      ),
    });
  }

  private store(key: unknown, value: unknown): void {
    if (this.origin === "null") return;
    if (key === null) {
      stores.delete(this.storeKey);
      return;
    }
    if (typeof key !== "string") return;
    let s = stores.get(this.storeKey);
    if (s === undefined) stores.set(this.storeKey, (s = new Map()));
    if (typeof value !== "string") {
      s.delete(key);
      return;
    }
    let size = key.length + value.length;
    for (const [k, v] of s) if (k !== key) size += k.length + v.length;
    if (size <= STORAGE_MAX) s.set(key, value);
  }

  // ---- Cookies ----

  private seen(): string {
    return this.at === null ? "" : jar.text(this.at, this.who);
  }
  /** Tells the page of its cookies, if they aren't what it knows. */
  private sendCookies(): void {
    if (!this.started) return;
    const text = this.seen();
    if (text === this.cookies && this.cookiesSet === 0) return;
    this.cookies = text;
    this.post({ t: "cookies", text, heard: this.cookiesSet });
    this.cookiesSet = 0;
  }

  // ---- The network ----

  private ask(m: Record<string, unknown>): void {
    const id = m.id;
    if (typeof id !== "number") return;
    const url = this.address(m.url);
    const method = String(m.method);
    if (
      url === null ||
      url === "about:blank" ||
      !METHODS.has(method) ||
      this.asked.length >= ASKED_MAX
    )
      return this.refuse(id, "refused");
    const headers: Header[] = [];
    for (const h of Array.isArray(m.headers) ? m.headers.slice(0, 100) : []) {
      const [k, v] = Array.isArray(h) ? h : [];
      if (typeof k !== "string" || typeof v !== "string") continue;
      if (!TOKEN.test(k) || /[\r\n\0]/.test(v) || FORBIDDEN.test(k)) continue;
      headers.push([k, v.trim()]);
    }
    const body = m.body instanceof Uint8Array ? m.body : null;
    if (body !== null && body.length > MAX_BODY)
      return this.refuse(id, "too long");
    this.asked.push({
      id,
      url: parseUrl(url),
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? null : body,
      script: m.script === true,
      credentials:
        m.script === true || m.credentials === "include"
          ? "include"
          : m.credentials === "omit"
            ? "omit"
            : "same-origin",
    });
    this.pump();
  }

  /** A WebSocket: to any site, which is told whose page it is (Origin), with that site's cookies; from a page that came by TLS, by TLS alone. */
  private socket(m: Record<string, unknown>): void {
    const id = m.id;
    if (typeof id !== "number" || this.sockets.has(id)) return;
    const closed = (code: number, reason: string, clean: boolean): void => {
      this.sockets.delete(id);
      this.post({ t: "ws", id, event: "close", code, reason, clean });
    };
    const said = /^ws(s?):(\/\/.*)$/is.exec(String(m.url));
    const at = said === null ? null : this.address(`http${said[1]}:${said[2]}`);
    const protocols = (Array.isArray(m.protocols) ? m.protocols : [])
      .slice(0, 100)
      .map(String);
    if (at === null || this.sockets.size >= SOCKETS_MAX)
      return closed(1006, "", false);
    const url = parseUrl(at);
    const secure = this.origin.startsWith("https:");
    if (
      (secure && url.scheme !== "https") ||
      protocols.some((p) => !TOKEN.test(p))
    )
      return closed(1006, "", false);
    const dl = new Download();
    const s = { ws: null as WebSocketClient | null, unsent: 0, dl };
    this.sockets.set(id, s);
    WebSocketClient.connect(
      (headers) =>
        askOnce(
          {
            url,
            insecure: true,
            timeout: 20000,
            onSocket: (x) => dl.watch(x),
            headers: [
              ["User-Agent", USER_AGENT],
              ["Accept", ""],
              ["Origin", this.origin],
              ...headers,
            ],
          },
          this.who,
        ),
      protocols,
      {
        message: (data) => this.post({ t: "ws", id, event: "message", data }),
        closed,
      },
      setTimeout,
    ).then(
      (ws) => {
        if (this.over || dl.stopped) return ws.abort();
        s.ws = ws;
        this.post({ t: "ws", id, event: "open", protocol: ws.protocol });
      },
      (e: unknown) => {
        note(`WebSocket to ${url.host}: ${e instanceof Error ? e.message : e}`);
        closed(1006, "", false);
      },
    );
  }

  private refuse(id: number, error: string): void {
    this.post({
      t: "fetched",
      id,
      error,
      url: "",
      status: 0,
      statusText: "",
      headers: [],
      body: new Uint8Array(0),
    });
  }

  private pump(): void {
    while (this.running.size < AT_ONCE && this.asked.length > 0) {
      const a = this.asked.shift() as Asked;
      const dl = new Download();
      this.running.set(a.id, dl);
      this.fetch(a, dl)
        .catch((e: unknown) => {
          if (dl.stopped) return;
          note(`script's request for ${formatUrl(a.url)}: ${e}`);
          this.refuse(a.id, "failed");
        })
        .finally(() => {
          this.running.delete(a.id);
          if (!this.over) this.pump();
        });
    }
  }

  /** Gets what a script asked for, and gives it if it's its page's to have: its own site's, or what another lets it (CORS), or, for a <script>, a script. */
  private async fetch(a: Asked, dl: Download): Promise<void> {
    const opts = {
      insecure: true,
      timeout: 20000,
      onSocket: (s: Parameters<Download["watch"]>[0]) => dl.watch(s),
    };
    const other = (u: Url) => originOf(u) !== this.origin;
    /** Whether cookies go to `u` with it. */
    const known = (u: Url) =>
      a.credentials === "include" ||
      (a.credentials === "same-origin" && !other(u));
    // (With cookies it has to be this page that's let, by name, and them.)
    const personal = a.credentials === "include" && !a.script;
    const allows = (r: HttpResponse): boolean => {
      const o = r.header("access-control-allow-origin")?.trim();
      return personal
        ? o === this.origin &&
            r.header("access-control-allow-credentials")?.trim() === "true"
        : o === "*" || o === this.origin;
    };
    // What another site has to be asked about before it's sent it.
    const names = a.headers
      .filter(
        ([k, v]) =>
          !SIMPLE.test(k) ||
          (/^content-type$/i.test(k) && !SIMPLE_TYPE.test(v)),
      )
      .map(([k]) => k.toLowerCase())
      .sort();
    const usual = (m: string) => ["GET", "HEAD", "POST"].includes(m);
    const unusual = !usual(a.method) || names.length > 0;
    const send = async (u: Url, method: string): Promise<HttpResponse> => {
      if (other(u) && unusual && !a.script) {
        const r = await request({
          ...opts,
          url: u,
          method: "OPTIONS",
          headers: [
            ["User-Agent", USER_AGENT],
            ["Origin", this.origin],
            ["Access-Control-Request-Method", method],
            ...(names.length > 0
              ? [["Access-Control-Request-Headers", names.join(",")] as Header]
              : []),
          ],
        });
        r.close();
        const says = (h: string) =>
          (r.header(h) ?? "").split(",").map((s) => s.trim().toLowerCase());
        const methods = says("access-control-allow-methods");
        const may = says("access-control-allow-headers");
        const any = (l: string[]) => !personal && l.includes("*");
        if (
          r.status < 200 ||
          r.status > 299 ||
          !allows(r) ||
          !(
            usual(method) ||
            any(methods) ||
            methods.includes(method.toLowerCase())
          ) ||
          !names.every((k) => any(may) || may.includes(k))
        )
          throw new Error("the site doesn't allow it");
      }
      const o = {
        ...opts,
        url: u,
        method,
        headers: [
          ...HEADERS.filter(
            ([k]) =>
              !a.headers.some(([h]) => h.toLowerCase() === k.toLowerCase()),
          ),
          ...((other(u) || !/^(GET|HEAD)$/.test(method)) && !a.script
            ? [["Origin", this.origin] as Header]
            : []),
          ...a.headers,
        ],
        ...(a.body !== null && method === a.method ? { body: a.body } : {}),
      };
      return known(u) ? askOnce(o, this.who) : request(o);
    };
    let method = a.method;
    let at = a.url;
    let res = await send(at, method);
    for (let n = 0; res.status >= 300 && res.status < 400; n++) {
      const to = res.header("location");
      if (to === null) break;
      if (n >= 5) throw new Error("too many redirects");
      if (!a.script && other(at) && !allows(res))
        throw new Error("the site doesn't allow it");
      res.close();
      // (As browsers do: a form's POST is followed by a GET.)
      if (res.status === 303 || (res.status < 303 && method === "POST"))
        method = "GET";
      at = resolveUrl(at, to);
      res = await send(at, method);
    }
    if (dl.stopped || this.over) return res.close();
    if (other(at) || other(a.url)) {
      const type = res.header("content-type") ?? "";
      const ok = a.script
        ? /javascript|ecmascript|jscript/i.test(type) || allows(res)
        : allows(res);
      // (What's kept apart from other sites has only what they let it have.)
      const lent =
        this.doc.isolated !== true ||
        allows(res) ||
        /^cross-origin$/i.test(
          res.header("cross-origin-resource-policy")?.trim() ?? "",
        );
      if (!ok || !lent) {
        res.close();
        throw new Error("the site doesn't allow it");
      }
    }
    const body = await readAll(res.body, MAX_ANSWER, dl);
    this.post({
      t: "fetched",
      id: a.id,
      error: null,
      url: formatUrl(at),
      status: res.status,
      statusText: res.statusText,
      headers: res.headers.filter(([k]) => !/^set-cookie2?$/i.test(k)),
      body,
    });
  }

  // ---- What the window says ----

  /** The page was laid out (and drawn): the scripts hear where things are, and may go on. */
  laidOut(laid: Laid): void {
    if (this.over || !this.live) return;
    const all = boxesOf(laid);
    const boxes = new Float64Array(all.size * 5);
    let i = 0;
    for (const [el, b] of all) {
      const id = worldId(el);
      if (id === null) continue;
      boxes.set([id, b.x, b.y, b.w, b.h], i);
      i += 5;
    }
    this.post({ t: "boxes", boxes: boxes.subarray(0, i), height: laid.height });
    this.ack();
  }

  size(width: number, height: number): void {
    if (width === this.view.width && height === this.view.height) return;
    this.view = { width, height };
    if (this.started) this.post({ t: "view", width, height });
  }

  scrolled(y: number): void {
    if (y === this.scroll) return;
    this.scroll = y;
    if (this.live) this.post({ t: "scroll", y });
  }

  mouse(
    type: "mousedown" | "mouseup" | "click" | "mousemove" | "contextmenu",
    el: Element | null,
    x: number,
    y: number,
    e: PointerEvent,
  ): void {
    if (type === "click") this.lastClick = this.now();
    this.post({
      t: "mouse",
      type,
      id: worldId(el),
      x,
      y,
      button: e.button,
      buttons: e.buttons,
      ...mods(e),
    });
  }

  /** A key: `then` is what it does, unless the scripts prevent it. */
  key(e: KeyEvent, el: Element | null, then: () => void): void {
    if (this.over) return then();
    const seq = ++this.seq;
    this.keysAsked.set(seq, then);
    if (e.key === "Enter" || e.key === " ") this.lastClick = this.now();
    this.post({
      t: "key",
      seq,
      type: e.type,
      id: worldId(el),
      key: e.key,
      code: e.code,
      repeat: e.repeat,
      ...mods(e),
    });
  }

  private about(el: Element, f: (id: number) => ToWorld): void {
    const id = worldId(el);
    if (id !== null) this.post(f(id));
  }
  typed(el: Element, value: string): void {
    this.about(el, (id) => ({ t: "input", id, value }));
  }
  chose(el: Element, chosen: number): void {
    this.about(el, (id) => ({ t: "choose", id, chosen }));
  }
  entered(el: Element): void {
    this.lastClick = this.now();
    this.about(el, (id) => ({ t: "enter", id }));
  }
  pressed(el: Element): void {
    this.lastClick = this.now();
    this.about(el, (id) => ({ t: "press", id }));
  }
  focusOn(el: Element | null): void {
    this.post({ t: "focus", id: worldId(el) });
  }
  moved(url: string): void {
    if (this.started) this.post({ t: "moved", url });
  }

  /** Pictures came: the scripts hear of those they wait for. */
  picturesCame(
    size: (url: string) => { w: number; h: number } | "error" | null,
  ): void {
    for (const url of this.pictures) {
      const s = size(url);
      if (s === null) continue;
      this.pictures.delete(url);
      this.post({
        t: "picture",
        url,
        width: s === "error" ? -1 : s.w,
        height: s === "error" ? -1 : s.h,
      });
    }
  }
}
