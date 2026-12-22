// The world a page's scripts run in: a JavaScript engine's global object
// made a page's window, with the page's tree and the DOM over it (./nodes),
// and a line to IE (./protocol), which draws the tree, and has the network,
// the keyboard and the mouse. It's one page's, and ends with it.
//
// It parses the page itself (parse5), a script being run where the parser
// meets it, and tells IE of the tree when that's done; until then IE shows
// the page as it came. After that it tells what changed, a patch at a time,
// the next once IE has drawn the last.
//
// It has to run where nothing can be reached but IE: on the web, a worker
// in a sandboxed frame without an origin or a network (platform/web/page.ts),
// which is what keeps a page's scripts in, whatever they do to what's here.
// It can't wait for IE: alert() comes back at once, and what comes after
// (events, timers, answers) waits until it's closed; confirm() and prompt()
// are answered no; and where elements are is where they last were drawn.
import { Parser } from "parse5";
import { mediaMatches, supportsMatches } from "../html/css";
import { fieldType, isSubmit } from "../html/form";
import { setLiveChecked } from "../html/css";
import { textOf } from "../html/style";
import { PerformanceObserver, timingFor } from "./timing";
import { WebSocket, setSockets, socketHeard } from "./websocket";
import {
  CanvasRenderingContext2D,
  canvasHost,
  canvasSized,
  takeCanvases,
} from "./canvas";
import { cookieHost, cookiesAre } from "./cookies";
import { computedOf, setSheets } from "./cssom";
import * as events from "./events";
import {
  RAW,
  attributeSet,
  classes,
  clickOn,
  document,
  formOf,
  host,
  newImage,
  newOption,
  state,
  submitForm,
  wrap,
} from "./nodes";
import * as dom from "./nodes";
import {
  FormData,
  Request,
  XMLHttpRequest,
  ask,
  fetch,
  fetched,
  setNet,
} from "./net";
import type { ToBrowser, ToWorld } from "./protocol";
import {
  blankDocument,
  blankWindow,
  isBlank,
  noteWindow,
  forWhom,
  messageTo,
} from "./frames";
import {
  importNow,
  moduleAt,
  moduleHost,
  moduleOf,
  takeImports,
  withImports,
} from "./modules";
import { dress, interfaceNamed, interfaces, theOne } from "./idl";
import { observing, placed } from "./observers";
import { Range, selection } from "./range";
import * as tree from "./tree";
import {
  Worker,
  keepBlobs,
  navigatorOf,
  pageHost,
  put,
  without,
} from "./workers";
import type { Raw } from "./tree";

const { Event } = events;
/** (Those of the keyboard's and the mouse's go out of shadow trees.) */
const dispatch = (t: object, e: InstanceType<typeof Event>): boolean => {
  e.composed = e instanceof events.UIEvent;
  e.isTrusted = true;
  return events.dispatch(t, e);
};
const { getAttr, isElement, parsed, forms, root } = tree;

/** The line to IE. */
export type Port = {
  postMessage(m: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: { data: any }) => void) | null;
};

const scope = globalThis as any;
// The engine's own, before the page's are put in their place, or a page changes them.
const later: (f: () => void, ms?: number) => number =
  scope.setTimeout.bind(scope);
const native = {
  clearTimeout: scope.clearTimeout.bind(scope),
  setInterval: scope.setInterval.bind(scope),
  clearInterval: scope.clearInterval.bind(scope),
  importScripts: scope.importScripts?.bind(scope) as (url: string) => void,
  listen: scope.addEventListener?.bind(scope) as
    ((type: string, f: (e: any) => void) => void) | undefined,
  URL: scope.URL as typeof URL,
  makeURL: scope.URL.createObjectURL?.bind(scope.URL) as (b: Blob) => string,
  dropURL: scope.URL.revokeObjectURL?.bind(scope.URL) as (u: string) => void,
  Blob: scope.Blob as typeof Blob,
  now: performance.now.bind(performance),
};
/** `f` once what runs now is over (sooner than a timer, which browsers hold back). */
const soon = (() => {
  const { port1, port2 } = new MessageChannel();
  const queue: (() => void)[] = [];
  port1.onmessage = () => queue.shift()?.();
  return (f: () => void) => {
    queue.push(f);
    port2.postMessage(0);
  };
})();

let post: (m: ToBrowser, transfer?: Transferable[]) => void = () => {};
let url = new native.URL("about:blank");
let base = "about:blank";
let origin = "null";
let view = { width: 800, height: 600 };
let laidOut = false;
let pageHeight = 0;
let scrollY = 0;
let boxes = new Map<number, { x: number; y: number; w: number; h: number }>();

// ---- Tasks ----

/** Message boxes IE hasn't said are closed: tasks wait for that. */
let alerts = 0;
const held: (() => void)[] = [];

function task(f: () => void): void {
  if (alerts > 0) {
    held.push(f);
    return;
  }
  try {
    f();
  } catch (e) {
    failed(e);
  }
}
function letGo(): void {
  if (alerts > 0 || held.length === 0) return;
  task(held.shift() as () => void);
  if (held.length > 0) soon(letGo);
}

let failing = false;
/** An exception nothing caught: the window's error event's, and IE's. */
function failed(e: unknown): void {
  const text =
    e instanceof Error ||
    (typeof e === "object" && e !== null && "message" in e)
      ? `${(e as Error).name}: ${(e as Error).message}`
      : String(e);
  console.error(e);
  if (failing) return;
  failing = true;
  const at = /:(\d+):(\d+)\)?$/m.exec((e as Error | null)?.stack ?? "");
  const go = dispatch(
    scope,
    new events.ErrorEvent("error", {
      cancelable: true,
      message: `Uncaught ${text}`,
      filename: url.href,
      lineno: Number(at?.[1] ?? 0),
      colno: Number(at?.[2] ?? 0),
      error: e,
    } as any),
  );
  failing = false;
  if (go) post({ t: "error", text: text.slice(0, 1000) });
}
events.eventHost.failed = failed;

const fire = (t: object, type: string, bubbles = false): boolean =>
  dispatch(t, new Event(type, { bubbles }));

// ---- Telling IE what changed ----

let shown = false;
let acked = true;
let more = false;
/** IE has drawn the canvases it was told of. */
let drawn = true;
let flushing = false;
let last = 0;

function dirty(): void {
  if (!shown || flushing) return;
  flushing = true;
  later(flush, Math.max(0, 15 - (native.now() - last)));
}
function flush(): void {
  flushing = false;
  if (!acked) {
    more = true;
    return;
  }
  const patch = tree.takePatch(document.title);
  if (patch !== null) {
    acked = false;
    last = native.now();
    post({ t: "patch", patch });
  }
  if (!drawn) return;
  const parts = takeCanvases();
  if (parts.length === 0) return;
  drawn = false;
  last = native.now();
  post(
    { t: "canvas", parts },
    parts.map((p) => p.pixels.buffer),
  );
}
tree.hears.dirty = dirty;
canvasHost.dirty = dirty;
canvasHost.connected = (n) => tree.connected(n);

// ---- Scripts ----

const SCRIPT =
  /^((text|application)\/(x-)?(javascript|ecmascript|jscript|livescript)[\d.]*)?$/i;

const isModule = (n: Raw): boolean =>
  /^\s*module\s*$/i.test(getAttr(n, "type") ?? "");
/** Whether `n` is a script to be run. */
function isScript(n: Raw): boolean {
  if (n.tagName !== "script" || n.ran === true) return false;
  if (isModule(n)) return true;
  // (That's for browsers without modules.)
  if (getAttr(n, "nomodule") !== null) return false;
  const language = getAttr(n, "language");
  const type =
    getAttr(n, "type") ??
    (language === null || language === "" ? "" : `text/${language}`);
  return SCRIPT.test(type.split(";")[0].trim());
}

/** Runs `code` as a script of the page's: its top-level names are the page's, let and const too. */
function run(code: string, from: string, n: Raw | null): void {
  const was = state.script;
  state.script = n;
  const at = native.makeURL(
    new native.Blob(
      [
        withImports(code, from),
        `\n//# sourceURL=${from.replace(/\s/g, "%20")}`,
      ],
      {
        type: "text/javascript;charset=utf-8",
      },
    ),
  );
  try {
    native.importScripts(at);
  } catch (e) {
    failed(e);
  } finally {
    native.dropURL(at);
    state.script = was;
  }
}

const resolve = (ref: string): string | null => {
  try {
    const u = new native.URL(ref.trim(), document.baseURI);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
};

/** Scripts on their way that the page's load event waits for. */
let coming = 0;
const early = new Map<string, Promise<string | null>>();

/** The text of the script at `src` (null: there's no getting it). */
function get(src: string): Promise<string | null> {
  const had = early.get(src);
  if (had !== undefined) {
    early.delete(src);
    return had;
  }
  return new Promise((done) =>
    ask({ url: src, script: true }, (r) => {
      if (r.error !== null || r.status < 200 || r.status > 299)
        return done(null);
      const type =
        r.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
      const charset = /charset\s*=\s*["']?([\w.:-]+)/i.exec(type)?.[1];
      try {
        done(new TextDecoder(charset ?? "utf-8").decode(r.body));
      } catch {
        done(new TextDecoder().decode(r.body));
      }
    }),
  );
}

/** How long a module that awaits at its top level holds up those after it (ms). */
const MODULE_WAIT = 2000;

/** Gets module `n` and all it imports, and runs it, then does `then`. */
function runModule(n: Raw, then: () => void): void {
  const src = getAttr(n, "src");
  const at = src === null ? null : resolve(src);
  const over = (type: "load" | "error" | null): void =>
    task(() => {
      if (type !== null) fire(wrap(n) as object, type);
      then();
    });
  if (src !== null && at === null) return soon(() => over("error"));
  (at === null
    ? moduleOf(textOf(parsed(n)), document.baseURI)
    : moduleAt(at)
  ).then(
    (blob) => {
      let waits = true;
      const on = (): void => {
        if (!waits) return;
        waits = false;
        over(src === null ? null : "load");
      };
      later(on, MODULE_WAIT);
      importNow(blob).then(on, (e) => {
        task(() => failed(e));
        on();
      });
    },
    (e) => {
      task(() => failed(e));
      over("error");
    },
  );
}

/** Gets script `n` and runs it, then does `then`. */
function fetchAndRun(n: Raw, then: () => void): void {
  if (isModule(n)) return runModule(n, then);
  const src = resolve(getAttr(n, "src") ?? "");
  const ran = (code: string | null): void =>
    task(() => {
      if (code !== null && src !== null) run(code, src, n);
      fire(wrap(n) as object, code === null ? "error" : "load");
      then();
    });
  if (src === null) soon(() => ran(null));
  else void get(src).then(ran);
}

/** Script `n` was put in by a script: run now, or when it's come. */
function scriptCame(n: Raw): void {
  const inline = getAttr(n, "src") === null;
  if (inline && textOf(parsed(n)).trim() === "") return;
  n.ran = true;
  if (inline && !isModule(n)) {
    run(textOf(parsed(n)), url.href, n);
    return;
  }
  coming++;
  fetchAndRun(n, () => {
    coming--;
    loaded();
  });
}

// ---- The parser ----

let parser: Parser<any> | null = null;
/** Whether it waits for a script. */
const paused = (): boolean =>
  (parser?.tokenizer as unknown as { paused?: boolean } | undefined)?.paused ===
  true;
/** document.write's, for where the parser is. */
let written = "";
/** document.open()'d by a script: what's written is the page, until it's closed. */
let writing = false;
const deferred: Raw[] = [];
let finished = false;

function onScript(n: Raw): void {
  if (!isScript(n) || parser === null) return;
  n.ran = true;
  // (A module is as if it had both an address and defer.)
  const module = isModule(n);
  const external = module || getAttr(n, "src") !== null;
  if (external && getAttr(n, "async") !== null) {
    coming++;
    return fetchAndRun(n, () => {
      coming--;
      loaded();
    });
  }
  if (module || (external && getAttr(n, "defer") !== null)) {
    deferred.push(n);
    return;
  }
  parser.tokenizer.pause();
  const mine = parser;
  // The promises a script settles have their turn before the parser goes on.
  const on = () => soon(() => task(() => mine === parser && resume()));
  if (external) fetchAndRun(n, on);
  else
    soon(() =>
      task(() => {
        run(textOf(parsed(n)), url.href, n);
        on();
      }),
    );
}

function newParser(): Parser<any> {
  return new Parser<any>(
    { treeAdapter: tree.adapter as any, scriptingEnabled: true },
    root as any,
    null,
    onScript as any,
  );
}

function resume(): void {
  if (parser === null) return;
  const t = parser.tokenizer;
  if (written !== "") {
    const s = written;
    written = "";
    t.insertHtmlAtCurrentPos(s);
  }
  t.resume();
  if (!paused() && !writing) parsedAll();
}

function parse(html: string): void {
  parser = newParser();
  // Scripts it will meet are asked for at once, a line being slow.
  const src = /<script\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  for (const m of html.matchAll(src)) {
    const u = resolve((m[1] ?? m[2] ?? m[3]).replace(/&amp;/g, "&"));
    if (u === null || early.has(u) || early.size >= 32) continue;
    if (/\btype\s*=\s*["']?module/i.test(m[0])) {
      moduleAt(u).catch(() => {});
      continue;
    }
    early.set(u, get(u));
  }
  parser.tokenizer.write(html, true);
  if (!paused()) parsedAll();
}

function parsedAll(): void {
  parser = null;
  state.ready = "interactive";
  fire(document, "readystatechange");
  const next = (): void => {
    const n = deferred.shift();
    if (n !== undefined) return fetchAndRun(n, next);
    early.clear();
    fire(document, "DOMContentLoaded", true);
    shown = true;
    dirty();
    pictures();
    finished = true;
    soon(() => task(loaded));
  };
  next();
}

/** All there: the load event, once. */
function loaded(): void {
  if (!finished || coming > 0 || state.ready !== "interactive") return;
  state.ready = "complete";
  fire(document, "readystatechange");
  fire(scope, "load");
  post({ t: "loaded" });
}

host.open = () => {
  if (parser !== null) return;
  tree.empty(root);
  parser = newParser();
  writing = true;
  finished = false;
  state.ready = "loading";
};
host.write = (s) => {
  if (parser === null) host.open();
  if (writing) parser?.tokenizer.write(s, false);
  else written += s;
};
host.close = () => {
  if (!writing || parser === null) return;
  writing = false;
  parser.tokenizer.write("", true);
  if (!paused()) parsedAll();
};

// ---- Pictures ----

const sizes = new Map<string, { w: number; h: number } | "error">();
const wanted = new Map<string, Set<Raw>>();

const sourceOf = (n: Raw): string | null => {
  const src = getAttr(n, "src");
  if (src === null) return null;
  return /^data:/i.test(src.trim()) ? src.trim() : resolve(src);
};
function picture(n: Raw): void {
  const src = sourceOf(n);
  if (src === null) return;
  const had = sizes.get(src);
  if (had !== undefined) {
    soon(() =>
      task(
        () => void fire(wrap(n) as object, had === "error" ? "error" : "load"),
      ),
    );
    return;
  }
  const l = wanted.get(src);
  if (l !== undefined) {
    l.add(n);
    return;
  }
  wanted.set(src, new Set([n]));
  post({ t: "picture", url: src });
}
function pictures(): void {
  tree.walk(root, (n) => {
    if (n.tagName === "img") picture(n);
  });
}
host.picture = (n) => {
  const src = sourceOf(n);
  return src === null ? null : (sizes.get(src) ?? null);
};

// ---- What's put in the page ----

tree.hears.entered = (n) => {
  const scripts: Raw[] = [];
  tree.walk(n, (x) => {
    if (isScript(x)) scripts.push(x);
  });
  for (const s of scripts) if (tree.connected(s)) scriptCame(s);
};
tree.hears.attribute = (n, name) => {
  attributeSet(n, name);
  if (n.tagName === "canvas" && (name === "width" || name === "height"))
    canvasSized(n);
  // (The parser's pictures are asked for when it's done.)
  if (name !== "src") return;
  if (n.tagName === "img") picture(n);
  else if (isScript(n) && tree.connected(n) && parser === null) scriptCame(n);
};
/** An element's id or name is a name of the window's, unless something has it. */
tree.hears.named = (name) => {
  if (name === "" || name in scope) return;
  Object.defineProperty(scope, name, {
    get: () => {
      const e = (document.getElementById(name) ??
        document.getElementsByName(name)[0]) as any;
      // (A frame's name is its window's.)
      return e?.tagName === "IFRAME" && e.name === name
        ? e.contentWindow
        : (e ?? undefined);
    },
    set: (value) =>
      Object.defineProperty(scope, name, {
        value,
        writable: true,
        configurable: true,
        enumerable: true,
      }),
    configurable: true,
    enumerable: false,
  });
};
let keys = false;
events.eventHost.listened = (type) => {
  if (keys || !type.startsWith("key")) return;
  keys = true;
  post({ t: "keys", wanted: true });
};

// ---- Where things are ----

host.url = () => (url.protocol === "about:" ? base : url.href);
host.range = () => new Range();
host.box = (n) => (n.id === undefined ? null : (boxes.get(n.id) ?? null));
host.scroll = () => scrollY;
host.view = () => ({ ...view, page: Math.max(pageHeight, view.height) });
host.computed = (n) => computedOf(n, view.width, host.box(n));
host.scrollTo = (y) => {
  if (!Number.isFinite(y)) return;
  scrollY = Math.max(0, Math.min(y, Math.max(0, pageHeight - view.height)));
  post({ t: "scroll", y });
};
setLiveChecked((el) => {
  const n = el as unknown as Raw;
  if (n.tagName === "option") return (wrap(n) as any).selected;
  return n.tagName === "input" ? forms.checked(el) : null;
});

// ---- Going places ----

/** Follows `ref`; as a script's doing before the page has loaded, in place of it. */
function navigate(ref: string, replace = false, target = ""): void {
  const js = /^\s*javascript:([\s\S]*)$/i.exec(ref);
  if (js !== null) {
    let code = js[1];
    try {
      code = decodeURIComponent(code);
    } catch {
      // (As it is.)
    }
    soon(() => task(() => void (0, eval)(code)));
    return;
  }
  const to = ref.trim() === "about:blank" ? ref.trim() : resolve(ref);
  if (to === null) return;
  const bare = (s: string) => s.replace(/#.*$/, "");
  const here = target === "" || /^_self$/i.test(target);
  post({ t: "navigate", url: to, replace, post: null, target });
  if (!here) return;
  if (to.includes("#") && bare(to) === bare(url.href)) moved(to);
}
/** Another place on this page. */
function moved(to: string): void {
  if (to === url.href) return;
  const oldURL = url.href;
  url = new native.URL(to);
  soon(() =>
    task(
      () =>
        void dispatch(
          scope,
          new events.HashChangeEvent("hashchange", {
            oldURL,
            newURL: to,
          } as any),
        ),
    ),
  );
}
host.navigate = (ref, target) => navigate(ref, false, target);
host.submit = (form, by) => {
  const action = getAttr(form, "action") ?? "";
  if (/^\s*javascript:/i.test(action)) return navigate(action);
  const s = forms.submission(
    parsed(form),
    by === null ? null : parsed(by),
    url.href,
    resolve,
    clickAt,
  );
  if (s !== null)
    post({
      t: "navigate",
      url: s.url,
      replace: false,
      post: s.post,
      target: getAttr(form, "target") ?? "",
    });
};
/** Where on a picture button the click was. */
let clickAt: { x: number; y: number } | null = null;

const location = {};
const scripted = (to: string) => navigate(to, state.ready !== "complete");
for (const k of [
  "href",
  "protocol",
  "host",
  "hostname",
  "port",
  "pathname",
  "search",
  "hash",
] as const)
  Object.defineProperty(location, k, {
    get: () => url[k],
    set(v: unknown) {
      if (k === "href") return scripted(String(v));
      const u = new native.URL(url.href);
      u[k] = String(v);
      scripted(u.href);
    },
    enumerable: true,
  });
Object.defineProperties(location, {
  origin: { get: () => url.origin },
  assign: { value: scripted },
  replace: { value: (to: unknown) => navigate(String(to), true) },
  reload: {
    value: () =>
      post({
        t: "navigate",
        url: url.href,
        replace: true,
        post: null,
        target: "",
      }),
  },
  toString: { value: () => url.href },
});

let historyState: unknown = null;
const history = {
  length: 1,
  get state() {
    return historyState;
  },
  scrollRestoration: "auto",
  back: () => post({ t: "history", delta: -1 }),
  forward: () => post({ t: "history", delta: 1 }),
  go: (n: unknown = 0) =>
    Number(n) === 0
      ? (location as any).reload()
      : post({ t: "history", delta: Number(n) || 0 }),
  pushState: (s: unknown, _t: unknown, to?: unknown) => address(s, to),
  replaceState: (s: unknown, _t: unknown, to?: unknown) => address(s, to),
};
function address(s: unknown, to: unknown): void {
  const state = structuredClone(s);
  if (to === undefined || to === null) {
    historyState = state;
    return;
  }
  const u = new native.URL(String(to), document.baseURI);
  if (u.origin !== origin)
    throw new DOMException("Another site's address.", "SecurityError");
  historyState = state;
  url = u;
  post({ t: "address", url: u.href });
}

// ---- Other windows ----

/** Window `win` (or `frame`'s, of this page's): another world's, so messages can be sent it, and it sent elsewhere, and no more. */
function otherWindow(
  to: { win: number } | { frame: Raw },
  target: string,
): object {
  const go = (ref: unknown) =>
    "frame" in to
      ? (wrap(to.frame) as any).setAttribute("src", String(ref))
      : navigate(String(ref), false, target);
  const place = { replace: go, assign: go };
  Object.defineProperty(place, "href", { set: go });
  const w = {
    closed: false,
    length: 0,
    postMessage(data: unknown, o: unknown = "/") {
      const whose = forWhom(o, origin);
      post({
        t: "post",
        win: "win" in to ? to.win : null,
        frame: "frame" in to ? tree.idOf(to.frame) : null,
        data,
        origin: whose,
      });
    },
    focus() {},
    blur() {},
    close() {},
  };
  Object.defineProperty(w, "location", { get: () => place, set: go });
  for (const k of ["window", "self", "frames"])
    Object.defineProperty(w, k, { value: w });
  Object.defineProperty(w, "parent", {
    get: () => ("frame" in to ? scope : w === top ? w : (top ?? w)),
  });
  Object.defineProperty(w, "top", { get: () => top ?? scope });
  return w;
}
let parent: object | null = null;
let top: object | null = null;
const others = new Map<number, object>();
const inFrames = new WeakMap<Raw, object>();
host.frameDocument = (n) =>
  isBlank(n, origin) ? blankDocument(host.frame(n) as object) : null;
host.frame = (n) => {
  if (isBlank(n, origin))
    return blankWindow(
      n,
      origin,
      (f) => soon(() => task(f)),
      (t, e) => void dispatch(t, e),
    );
  let w = inFrames.get(n);
  if (w === undefined) inFrames.set(n, (w = otherWindow({ frame: n }, "")));
  return w;
};
const frameList = (): Raw[] => {
  const l: Raw[] = [];
  tree.walk(root, (n) => {
    if (n.tagName === "iframe" && tree.hostOf(n) === null) l.push(n);
  });
  return l;
};
function message(m: Extract<ToWorld, { t: "message" }>): void {
  const from = m.frame === null ? null : tree.nodeOf(m.frame);
  let source =
    from !== null ? (host.frame(from) as object) : others.get(m.from);
  if (source === undefined)
    others.set(m.from, (source = otherWindow({ win: m.from }, "_blank")));
  dispatch(
    scope,
    new events.MessageEvent("message", {
      data: m.data,
      origin: m.origin,
      source,
    } as any),
  );
}

// ---- Storage ----

type Kept = {
  m: Map<string, string>;
  changed: (key: string | null, value: string | null) => void;
};
const keeps = new WeakMap<object, Kept>();
const keptIn = (s: object): Kept => {
  const k = keeps.get(s);
  if (k === undefined) throw new TypeError("That's not a Storage.");
  return k;
};
class Storage {
  get length(): number {
    return keptIn(this).m.size;
  }
  key(i: number): string | null {
    return [...keptIn(this).m.keys()][Number(i)] ?? null;
  }
  getItem(k: unknown): string | null {
    return keptIn(this).m.get(String(k)) ?? null;
  }
  setItem(k: unknown, v: unknown): void {
    const { m, changed } = keptIn(this);
    m.set(String(k), String(v));
    changed(String(k), String(v));
  }
  removeItem(k: unknown): void {
    const { m, changed } = keptIn(this);
    if (m.delete(String(k))) changed(String(k), null);
  }
  clear(): void {
    const { m, changed } = keptIn(this);
    m.clear();
    changed(null, null);
  }
}
dress("Storage", Storage);
function storage(items: [string, string][], changed: Kept["changed"]): object {
  const m = new Map(items);
  const target = new Storage();
  const s: Storage = new Proxy(target, {
    get: (t, k) =>
      typeof k === "symbol" || k in t ? Reflect.get(t, k, s) : m.get(k),
    set: (_t, k, v) => (s.setItem(k, v), true),
    deleteProperty: (_t, k) => (s.removeItem(k), true),
    has: (t, k) => k in t || (typeof k === "string" && m.has(k)),
    ownKeys: () => [...m.keys()],
    getOwnPropertyDescriptor: (_t, k) =>
      m.has(String(k))
        ? {
            value: m.get(String(k)),
            enumerable: true,
            configurable: true,
            writable: true,
          }
        : undefined,
  });
  keeps.set(target, { m, changed });
  keeps.set(s, { m, changed });
  return s;
}

// ---- The keyboard and the mouse ----

/** What an element that has the keyboard held when it got it (its change event is for another). */
let had = "";
const valueOf = (n: Raw): string =>
  n.tagName === "textarea" ||
  (n.tagName === "input" && /^(text|password)$/.test(fieldType(parsed(n))))
    ? forms.value(parsed(n))
    : "";

function setFocus(n: Raw | null): void {
  const was = state.active;
  if (was === n) return;
  state.active = n;
  if (was !== null && tree.connected(was)) {
    const o = wrap(was) as object;
    if (valueOf(was) !== had) fire(o, "change", true);
    dispatch(o, new events.FocusEvent("blur"));
    dispatch(o, new events.FocusEvent("focusout", { bubbles: true }));
  }
  if (n === null || state.active !== n) return;
  had = valueOf(n);
  dispatch(wrap(n) as object, new events.FocusEvent("focus"));
  dispatch(
    wrap(n) as object,
    new events.FocusEvent("focusin", { bubbles: true }),
  );
}
const FOCUSED = new Set(["input", "select", "textarea", "button"]);
host.focus = (n) => {
  if (n !== null && !tree.connected(n)) return;
  if (n !== null && getAttr(n, "disabled") !== null) return;
  setFocus(n);
  // (IE knows of it once the patch it's in has come.)
  if (n === null || FOCUSED.has(n.tagName ?? ""))
    later(() => post({ t: "focus", id: n === null ? null : tree.idOf(n) }), 20);
};

const body = (): Raw =>
  ((document.body ?? document.documentElement) as any)?.[RAW] ?? root;
let over: Raw | null = null;
let clickedLast: { n: Raw; at: number } | null = null;

function mouse(m: Extract<ToWorld, { t: "mouse" }>): void {
  const n = tree.nodeOf(m.id) ?? body();
  const b = host.box(n);
  const init = {
    bubbles: true,
    cancelable: true,
    view: scope,
    clientX: m.x,
    clientY: m.y - scrollY,
    pageX: m.x,
    pageY: m.y,
    screenX: m.x,
    screenY: m.y - scrollY,
    offsetX: b === null ? 0 : m.x - b.x,
    offsetY: b === null ? 0 : m.y - b.y,
    button: m.button,
    buttons: m.buttons,
    shiftKey: m.shiftKey,
    ctrlKey: m.ctrlKey,
    altKey: m.altKey,
  };
  const send = (t: Raw, type: string, o: object = {}) =>
    dispatch(
      wrap(t) as object,
      new events.MouseEvent(type, { ...init, ...o } as any),
    );
  // The mouse is a pointer too, and is told of as one first.
  const point = (t: Raw, type: string, o: object = {}) =>
    dispatch(
      wrap(t) as object,
      new events.PointerEvent(type, {
        ...init,
        ...{ pointerId: 1, pointerType: "mouse", isPrimary: true },
        pressure: m.buttons !== 0 ? 0.5 : 0,
        ...o,
      } as any),
    );
  if (m.type === "click") {
    clickAt = { x: init.offsetX, y: init.offsetY };
    clickOn(n, { ...init, isTrusted: true });
    clickAt = null;
    const now = native.now();
    if (clickedLast?.n === n && now - clickedLast.at < 500) {
      clickedLast = null;
      send(n, "dblclick", { detail: 2 });
    } else clickedLast = { n, at: now };
    return;
  }
  if (m.type === "mousemove" && over !== n) {
    const was = over !== null && tree.connected(over) ? over : null;
    over = n;
    const up = (x: Raw | null): Raw[] => {
      const l: Raw[] = [];
      for (let p = x; isElement(p); p = p.parentNode ?? null) l.push(p);
      return l;
    };
    const from = up(was);
    const to = up(n);
    const quiet = { bubbles: false, cancelable: false };
    if (was !== null) point(was, "pointerout", { relatedTarget: wrap(n) });
    point(n, "pointerover", { relatedTarget: wrap(was) });
    if (was !== null) {
      send(was, "mouseout", { relatedTarget: wrap(n) });
      for (const x of from)
        if (!to.includes(x))
          send(x, "mouseleave", { ...quiet, relatedTarget: wrap(n) });
    }
    send(n, "mouseover", { relatedTarget: wrap(was) });
    for (const x of to.reverse())
      if (!from.includes(x))
        send(x, "mouseenter", { ...quiet, relatedTarget: wrap(was) });
  }
  const pointer = { mousedown: "down", mouseup: "up", mousemove: "move" };
  if (m.type in pointer)
    point(n, `pointer${pointer[m.type as keyof typeof pointer]}`);
  send(n, m.type);
}

function key(m: Extract<ToWorld, { t: "key" }>): void {
  const n = tree.nodeOf(m.id) ?? state.active ?? body();
  const init = {
    bubbles: true,
    cancelable: true,
    view: scope,
    key: m.key,
    code: m.code,
    keyCode: events.keyCodeOf(m.key, m.code),
    repeat: m.repeat,
    shiftKey: m.shiftKey,
    ctrlKey: m.ctrlKey,
    altKey: m.altKey,
  };
  let go = true;
  try {
    const at = wrap(n) as object;
    go = dispatch(at, new events.KeyboardEvent(m.type, init as any));
    const types = m.key.length === 1 || m.key === "Enter";
    if (go && m.type === "keydown" && types && !m.ctrlKey && !m.altKey) {
      const c = m.key === "Enter" ? 13 : m.key.charCodeAt(0);
      go = dispatch(
        at,
        new events.KeyboardEvent("keypress", {
          ...init,
          keyCode: c,
          charCode: c,
        } as any),
      );
    }
  } finally {
    post({ t: "key", seq: m.seq, prevented: !go });
  }
}

/** Enter in a text field: its form's first button is clicked, or the form sent. */
function enter(n: Raw): void {
  const form = formOf(n);
  if (form === null) return;
  if (valueOf(n) !== had) {
    had = valueOf(n);
    fire(wrap(n) as object, "change", true);
  }
  const button = (forms.fields() as unknown as Raw[]).find(
    (f) => formOf(f) === form && isSubmit(parsed(f)),
  );
  if (button !== undefined) clickOn(button, {});
  else submitForm(form, null);
}

// ---- What IE says ----

function heard(m: ToWorld): void {
  switch (m.t) {
    case "ack":
      acked = true;
      if (more) {
        more = false;
        flush();
      }
      return;
    case "drawn":
      drawn = true;
      return dirty();
    case "ping":
      return post({ t: "pong", n: m.n });
    case "closed":
      alerts = Math.max(0, alerts - 1);
      return letGo();
    case "boxes": {
      boxes = new Map();
      const b = m.boxes;
      for (let i = 0; i + 4 < b.length; i += 5)
        boxes.set(b[i], { x: b[i + 1], y: b[i + 2], w: b[i + 3], h: b[i + 4] });
      pageHeight = m.height;
      laidOut = true;
      placed();
      return;
    }
    case "cookies":
      return cookiesAre(m.text, m.heard);
    case "sheets":
      return setSheets(m.sheets, m.imports);
    case "start":
      return start(m);
    default:
      task(() => act(m));
  }
}

function act(m: ToWorld): void {
  switch (m.t) {
    case "mouse":
      return mouse(m);
    case "key":
      return key(m);
    case "input": {
      const n = tree.nodeOf(m.id);
      if (n === null) return;
      forms.setValue(parsed(n), m.value);
      dispatch(
        wrap(n) as object,
        new events.InputEvent("input", { bubbles: true }),
      );
      return;
    }
    case "choose": {
      const n = tree.nodeOf(m.id);
      if (n === null) return;
      forms.choose(parsed(n), m.chosen);
      fire(wrap(n) as object, "input", true);
      fire(wrap(n) as object, "change", true);
      return;
    }
    case "enter": {
      const n = tree.nodeOf(m.id);
      if (n !== null) enter(n);
      return;
    }
    case "press": {
      const n = tree.nodeOf(m.id);
      if (n !== null) clickOn(n, {});
      return;
    }
    case "focus":
      return setFocus(tree.nodeOf(m.id));
    case "scroll":
      if (m.y === scrollY) return;
      scrollY = m.y;
      dispatch(document, new Event("scroll", { bubbles: true }));
      placed();
      return;
    case "view":
      view = { width: m.width, height: m.height };
      fire(scope, "resize");
      for (const q of queries) {
        const l = q.deref();
        if (l === undefined) queries.delete(q);
        else l.look();
      }
      placed();
      return;
    case "fetched":
      return fetched(m);
    case "ws":
      return socketHeard(m);
    case "message":
      return message(m);
    case "frame": {
      const n = tree.nodeOf(m.id);
      if (n !== null) fire(wrap(n) as object, "load");
      return;
    }
    case "moved":
      return moved(m.url);
    case "picture": {
      const p = m.width < 0 ? ("error" as const) : { w: m.width, h: m.height };
      sizes.set(m.url, p);
      const l = wanted.get(m.url);
      wanted.delete(m.url);
      for (const n of l ?? [])
        if (sourceOf(n) === m.url)
          fire(wrap(n) as object, p === "error" ? "error" : "load");
      return;
    }
  }
}

// ---- The window ----

Object.setPrototypeOf(location, interfaceNamed("Location").prototype);

/** What matchMedia gives; it hears of the window's size. */
class MediaQueryList extends events.EventTarget {
  readonly media: string;
  #was: boolean;
  constructor(media: string) {
    super();
    this.media = media;
    this.#was = this.matches;
    queries.add(new WeakRef(this));
  }
  get matches(): boolean {
    return mediaMatches(this.media, { width: view.width });
  }
  addListener(f: unknown): void {
    this.addEventListener("change", f as any);
  }
  removeListener(f: unknown): void {
    this.removeEventListener("change", f as any);
  }
  /** (Ours: the window's size changed.) */
  look(): void {
    const { media, matches } = this;
    if (matches === this.#was) return;
    this.#was = matches;
    const e = { media, matches } as object;
    dispatch(this, new events.MediaQueryListEvent("change", e));
  }
}
events.addHandlers(MediaQueryList.prototype);
dress("MediaQueryList", MediaQueryList);
const queries = new Set<WeakRef<MediaQueryList>>();

/** A worker's own, which a window doesn't have (and pages look for). */
const GONE = (
  "importScripts Worker SharedWorker WebSocket WebSocketStream EventSource WebTransport BroadcastChannel " +
  "indexedDB caches CacheStorage WorkerGlobalScope DedicatedWorkerGlobalScope WorkerNavigator WorkerLocation " +
  "FileReaderSync onrtctransform webkitRequestFileSystem webkitRequestFileSystemSync " +
  "webkitResolveLocalFileSystemURL webkitResolveLocalFileSystemSyncURL"
).split(" ");

/** Something that's worked out when it's looked at, and is a script's own once it sets it. */
function live(k: string, get: () => unknown, set?: (v: unknown) => void): void {
  Object.defineProperty(scope, k, {
    get,
    set: set ?? ((v) => put(k, v)),
    configurable: true,
    enumerable: false,
  });
}

/** Runs what a timer was given: a function, or code. */
const timed = (f: unknown, args: unknown[]) => () => {
  if (typeof f === "function") f.apply(scope, args);
  else (0, eval)(String(f));
};

let frames: [number, (t: number) => void][] = [];
let nextFrame = 1;
let lateFrames = 0;
function frame(): void {
  // Not faster than IE draws.
  if (!(acked && drawn) && ++lateFrames < 12) {
    later(frame, 16);
    return;
  }
  lateFrames = 0;
  const l = frames;
  frames = [];
  const t = native.now();
  for (const [, f] of l) task(() => f(t));
}

function makeWindow(m: Extract<ToWorld, { t: "start" }>): void {
  without(m.isolated ? GONE : [...GONE, "SharedArrayBuffer"]);
  keepBlobs();
  for (const [k, v] of Object.entries({
    window: scope,
    self: scope,
    top: top ?? scope,
    parent: parent ?? scope,
    frames: scope,
    opener: null,
    frameElement: null,
    closed: false,
    name: m.name,
    document,
    history: theOne("History", history),
    event: undefined,
    devicePixelRatio: 1,
    screenX: 0,
    screenY: 0,
    screenLeft: 0,
    screenTop: 0,
    scrollX: 0,
    pageXOffset: 0,
    ...classes,
    Event,
    EventTarget: events.EventTarget,
    CustomEvent: events.CustomEvent,
    UIEvent: events.UIEvent,
    MouseEvent: events.MouseEvent,
    PointerEvent: events.PointerEvent,
    WheelEvent: events.WheelEvent,
    DragEvent: events.DragEvent,
    ClipboardEvent: events.ClipboardEvent,
    AnimationEvent: events.AnimationEvent,
    TransitionEvent: events.TransitionEvent,
    PageTransitionEvent: events.PageTransitionEvent,
    StorageEvent: events.StorageEvent,
    MediaQueryListEvent: events.MediaQueryListEvent,
    KeyboardEvent: events.KeyboardEvent,
    FocusEvent: events.FocusEvent,
    InputEvent: events.InputEvent,
    ErrorEvent: events.ErrorEvent,
    SubmitEvent: events.SubmitEvent,
    ProgressEvent: events.ProgressEvent,
    HashChangeEvent: events.HashChangeEvent,
    PopStateEvent: events.PopStateEvent,
    MessageEvent: events.MessageEvent,
    CloseEvent: events.CloseEvent,
    WebSocket,
    MutationObserver: dom.MutationObserver,
    CanvasRenderingContext2D,
    PerformanceObserver,
    Image: newImage,
    Option: newOption,
    fetch,
    Request,
    FormData,
    XMLHttpRequest,
    Worker,
    navigator: theOne("Navigator", {
      ...navigatorOf(m.userAgent),
      cookieEnabled: true,
      maxTouchPoints: 0,
      plugins: [],
      mimeTypes: [],
      javaEnabled: () => false,
      sendBeacon: () => false,
    }),
    alert: (text: unknown = "") => {
      alerts++;
      post({ t: "alert", text: String(text).slice(0, 4000) });
    },
    confirm: () => {
      post({ t: "error", text: "confirm() isn't supported: answered Cancel" });
      return false;
    },
    prompt: () => {
      post({ t: "error", text: "prompt() isn't supported: answered Cancel" });
      return null;
    },
    open: (to: unknown = "") => {
      const u = resolve(String(to));
      if (u !== null) post({ t: "open", url: u });
      return null;
    },
    close: () => {},
    stop: () => {},
    focus: () => {},
    blur: () => {},
    print: () => {},
    moveTo: () => {},
    moveBy: () => {},
    resizeTo: () => {},
    resizeBy: () => {},
    postMessage: messageTo(
      () => scope,
      () => origin,
      (f) => soon(() => task(f)),
      dispatch,
    ),
    getComputedStyle: (e: any) => host.computed(e[RAW]),
    getSelection: () => selection,
    matchMedia: (media: unknown) => new MediaQueryList(String(media)),
    CSS: {
      supports: (a: unknown, b?: unknown) =>
        supportsMatches(b === undefined ? `(${a})` : `(${a}: ${b})`) ||
        (b === undefined && supportsMatches(String(a))),
      escape: (v: unknown) =>
        String(v).replace(/^-?\d|[^\w\u0080-\uffff-]/g, (c) =>
          /\d$/.test(c) ? `${c.slice(0, -1)}\\3${c.slice(-1)} ` : `\\${c}`,
        ),
    },
    setTimeout: (f: unknown, ms = 0, ...args: unknown[]) =>
      later(() => task(timed(f, args)), Number(ms) || 0),
    clearTimeout: native.clearTimeout,
    setInterval: (f: unknown, ms = 0, ...args: unknown[]) =>
      native.setInterval(
        () => {
          if (alerts === 0) task(timed(f, args));
        },
        Math.max(4, Number(ms) || 0),
      ),
    clearInterval: native.clearInterval,
    requestAnimationFrame: (f: (t: number) => void) => {
      if (frames.length === 0) later(frame, 16);
      frames.push([nextFrame, f]);
      return nextFrame++;
    },
    cancelAnimationFrame: (id: number) => {
      frames = frames.filter(([n]) => n !== id);
    },
    requestIdleCallback: (f: (d: object) => void) =>
      later(
        () => task(() => f({ didTimeout: false, timeRemaining: () => 10 })),
        1,
      ),
    cancelIdleCallback: native.clearTimeout,
  }))
    put(k, v);
  const to = (x: unknown, y?: unknown) =>
    host.scrollTo(
      typeof x === "object" && x !== null
        ? Number((x as { top?: number }).top ?? scrollY)
        : Number(y) || 0,
    );
  put("scrollTo", to);
  put("scroll", to);
  put("scrollBy", (x: any, y?: unknown) =>
    host.scrollTo(
      scrollY + (Number(typeof x === "object" && x !== null ? x.top : y) || 0),
    ),
  );
  live("scrollY", () => scrollY);
  live("pageYOffset", () => scrollY);
  live("innerWidth", () => view.width);
  live("innerHeight", () => view.height);
  live("outerWidth", () => view.width);
  live("outerHeight", () => view.height);
  live("origin", () => origin);
  live("length", () => frameList().length);
  for (let i = 0; i < 32; i++)
    live(String(i), () => {
      const n = frameList()[i];
      return n === undefined ? undefined : host.frame(n);
    });
  const kept = storage(m.storage, (key, value) =>
    post({ t: "store", key, value }),
  );
  const session = storage([], () => {});
  // (Nobody's page keeps nothing.)
  const mine = (s: object) => () => {
    if (origin !== "null") return s;
    throw new DOMException("The page is sandboxed.", "SecurityError");
  };
  live("localStorage", mine(kept));
  live("sessionStorage", mine(session));
  live(
    "location",
    () => location,
    (v) => scripted(String(v)),
  );
  let status = "";
  live(
    "status",
    () => status,
    (v) => {
      status = String(v);
      post({ t: "status", text: status.slice(0, 500) });
    },
  );
  const area = { width: 1024, height: 768 };
  put("isSecureContext", url.protocol === "https:");
  put("crossOriginIsolated", m.isolated);
  put(
    "screen",
    theOne("Screen", {
      ...area,
      availWidth: area.width,
      availHeight: area.height,
      availLeft: 0,
      availTop: 0,
      colorDepth: 24,
      pixelDepth: 24,
    }),
  );
  const E = events.EventTarget.prototype;
  for (const k of [
    "addEventListener",
    "removeEventListener",
    "dispatchEvent",
    "attachEvent",
    "detachEvent",
  ] as const)
    put(k, E[k]);
  events.addHandlers(scope);
  Object.defineProperty(scope, Symbol.toStringTag, {
    value: "Window",
    configurable: true,
  });
  // (Before the page is first laid out there's nothing to tell.)
  observing.soon = () => soon(() => void (laidOut && placed()));
  observing.task = task;
  for (const [name, c] of Object.entries({
    ...events,
    Worker,
    XMLHttpRequest,
    Request,
    FormData,
    MutationObserver: dom.MutationObserver,
  }))
    if (typeof c === "function" && /^[A-Z]/.test(name) && c.prototype)
      dress(name, c as { prototype: object });
  for (const [name, c] of Object.entries(interfaces))
    if (!(name in scope) || !Object.hasOwn(scope, name)) put(name, c);
  const Window = interfaceNamed("Window", events.EventTarget);
  Object.defineProperty(Window, Symbol.hasInstance, {
    value: (o: unknown) => String(o) === "[object Window]",
  });
  put("Window", Window);
  // (Its own names are listed; the interfaces' aren't.)
  for (const k of Object.getOwnPropertyNames(scope)) {
    const d = Object.getOwnPropertyDescriptor(scope, k) as PropertyDescriptor;
    if (
      !/^[A-Z]|^(eval|escape|unescape|decodeURI|encodeURI|parse|is(NaN|Finite)|undefined|globalThis)/.test(
        k,
      )
    )
      if (d.configurable === true && d.enumerable !== true)
        Object.defineProperty(scope, k, { ...d, enumerable: true });
  }
  noteWindow();
}

function start(m: Extract<ToWorld, { t: "start" }>): void {
  url = new native.URL(m.url);
  base = m.base;
  origin = m.origin;
  state.referrer = m.referrer;
  if (m.top !== null)
    others.set(m.top, (top = otherWindow({ win: m.top }, "_top")));
  if (m.parent !== null) {
    parent = others.get(m.parent) ?? otherWindow({ win: m.parent }, "_parent");
    others.set(m.parent, parent);
  }
  view = { width: m.width, height: m.height };
  cookiesAre(m.cookies, 0);
  cookieHost.put = (text) => post({ t: "cookie", text });
  cookieHost.page = m.cookiesAt;
  Object.assign(pageHost, {
    url: () => url.href,
    origin: () => origin,
    userAgent: () => m.userAgent,
    isolated: () => m.isolated,
    base: () => document.baseURI,
    script: get,
  });
  moduleHost.get = (at) =>
    new Promise((done, no) =>
      ask({ url: at, by: "script" }, (r) => {
        const type =
          r.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1] ??
          "";
        if (r.error !== null || r.status < 200 || r.status > 299)
          no(
            new TypeError(`Failed to fetch dynamically imported module: ${at}`),
          );
        else if (!SCRIPT.test(type.split(";")[0].trim()) || type === "")
          no(
            new TypeError(
              `Failed to load module script: ${at} is of type "${type}", not JavaScript's.`,
            ),
          );
        else done({ url: r.url || at, text: new TextDecoder().decode(r.body) });
      }),
    );
  takeImports(moduleAt);
  makeWindow(m);
  parse(m.html);
}

/** Takes the line to IE, and says it's there. */
export function begin(port: Port): void {
  const send = port.postMessage.bind(port);
  post = (m, transfer) => send(m, transfer);
  setNet(post, () => document.baseURI);
  timingFor(() => url.origin);
  setSockets(post, () => document.baseURI);
  native.listen?.("unhandledrejection", (e) => {
    e.preventDefault();
    task(() => failed(e.reason));
  });
  // (What handlers of the engine's own objects throw: workers', ports'.)
  native.listen?.("error", (e) => {
    e.preventDefault();
    task(() => failed(e.error ?? new Error(e.message)));
  });
  port.onmessage = (e) => heard(e.data as ToWorld);
  post({ t: "ready" });
}
