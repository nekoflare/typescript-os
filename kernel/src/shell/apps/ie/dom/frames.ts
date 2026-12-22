// The window of an empty frame: one with no address, or about:blank, whose
// document is this page's own to fill and to look into. A page in a frame
// has a world of its own (./world), out of reach; this one is in ours. Its
// document, its events and its names are its own, and what a window has is
// as the engine and the DOM had it before the page's scripts came. But a
// worker has one set of JavaScript's built-ins, so Array and the like are
// the page's own (eval too: what it's given runs as the page's), and scripts
// put in it aren't run.
import { EventTarget, MessageEvent, addHandlers } from "./events";
import type { Event } from "./events";
import { RAW, host, views, wrap } from "./nodes";
import { connected, documentOf, getAttr, newDocument, walk } from "./tree";
import type { Raw } from "./tree";

const scope = globalThis as any;

/** What a new window has. */
let clean: object | null = null;
/** The engine's functions that have to be called on its global object. */
const BOUND =
  /^(atob|btoa|structuredClone|queueMicrotask|reportError|createImageBitmap)$/;

/** Notes what the window has: before any script of the page's runs. */
export function noteWindow(): void {
  const w = Object.create(EventTarget.prototype) as object;
  for (
    let o = scope;
    o !== null && o !== Object.prototype;
    o = Object.getPrototypeOf(o)
  )
    for (const k of Reflect.ownKeys(o)) {
      if (k === "constructor" || Object.hasOwn(w, k)) continue;
      const d = Object.getOwnPropertyDescriptor(o, k) as PropertyDescriptor;
      const { get, value, enumerable } = d;
      if (get !== undefined)
        Object.defineProperty(w, k, {
          get: () => get.call(scope),
          set(this: object, v: unknown) {
            own(this, k, v);
          },
          enumerable,
          configurable: true,
        });
      else
        Object.defineProperty(w, k, {
          value: BOUND.test(String(k)) ? value.bind(scope) : value,
          writable: true,
          enumerable,
          configurable: true,
        });
    }
  addHandlers(w);
  clean = w;
}

const own = (w: object, k: PropertyKey, value: unknown): void =>
  void Object.defineProperty(w, k, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });

/** Whose window a message is for: an origin, or "*". */
export function forWhom(o: unknown, mine: string): string {
  const of = String(
    typeof o === "object" && o !== null
      ? ((o as { targetOrigin?: unknown }).targetOrigin ?? "/")
      : (o ?? "/"),
  );
  if (of === "/") return mine;
  if (of === "*") return of;
  try {
    return new URL(of).origin;
  } catch {
    throw new DOMException(
      `Invalid target origin '${of}' in a call to 'postMessage'.`,
      "SyntaxError",
    );
  }
}
/** The postMessage of window `to`, which is in this world. */
export const messageTo =
  (
    to: () => object,
    origin: () => string,
    later: (f: () => void) => void,
    tell: (t: object, e: Event) => void,
  ) =>
  (...args: [unknown?, unknown?, Transferable[]?]): void => {
    if (args.length === 0)
      throw new TypeError("1 argument required, but only 0 present.");
    const [m, o, list] = args;
    const whose = forWhom(o, origin());
    const transfer = [
      ...(list ?? (o as { transfer?: Transferable[] } | null)?.transfer ?? []),
    ];
    // (As it is now; ports go along.)
    const { data, ports } = copy(
      { data: m, ports: transfer.filter((p) => p instanceof MessagePort) },
      { transfer },
    );
    const e = { data, ports, origin: origin(), source: scope };
    later(() => {
      if (whose === "*" || whose === origin())
        tell(to(), new MessageEvent("message", e as object));
    });
  };
const copy = structuredClone;

const windows = new WeakMap<Raw, object>();

/** Whether frame `n` is empty, and this page's (`origin`'s) to look into. */
export function isBlank(n: Raw, origin: string): boolean {
  const sandbox = getAttr(n, "sandbox");
  return (
    origin !== "null" &&
    getAttr(n, "srcdoc") === null &&
    /^(about:blank([?#].*)?)?$/i.test((getAttr(n, "src") ?? "").trim()) &&
    (sandbox === null || /(^|\s)allow-same-origin(\s|$)/i.test(sandbox))
  );
}

/** The window of empty frame `n`; `later` runs a task, `tell` dispatches an event of the browser's. */
export function blankWindow(
  n: Raw,
  origin: string,
  later: (f: () => void) => void,
  tell: (t: object, e: Event) => void,
): object {
  const had = windows.get(n);
  if (had !== undefined) return had;
  const w = Object.create(clean) as any;
  windows.set(n, w);
  const doc = newDocument();
  views.set(doc, w);
  const document = wrap(doc);
  const outer = documentOf(n);
  const parent = (outer === null ? undefined : views.get(outer)) ?? scope;
  const frames = (): Raw[] => {
    const l: Raw[] = [];
    walk(doc, (x) => {
      if (x.tagName === "iframe") l.push(x);
    });
    return l;
  };
  for (const [k, v] of Object.entries({
    window: w,
    self: w,
    frames: w,
    globalThis: w,
    opener: null,
    document,
    name: getAttr(n, "name") ?? "",
    event: undefined,
    location: blankLocation(n),
    history: { length: 1, state: null, scrollRestoration: "auto" },
    postMessage: messageTo(
      () => w,
      () => origin,
      later,
      tell,
    ),
  }))
    own(w, k, v);
  const size = (which: "w" | "h", name: string, usual: number) => (): number =>
    host.box(n)?.[which] ?? (parseInt(getAttr(n, name) ?? "", 10) || usual);
  const now: Record<string, () => number> = {
    length: () => frames().length,
    innerWidth: size("w", "width", 300),
    innerHeight: size("h", "height", 150),
    scrollX: () => 0,
    scrollY: () => 0,
    pageXOffset: () => 0,
    pageYOffset: () => 0,
  };
  for (const [k, get] of Object.entries(now))
    Object.defineProperty(w, k, { get, configurable: true });
  // Out of the page, it's a window that's closed, and in nothing.
  const there = (): boolean => connected(n) && windows.get(n) === w;
  const around: Record<string, () => unknown> = {
    parent: () => (there() ? parent : null),
    top: () => (there() ? scope.top : null),
    frameElement: () => (there() ? wrap(n) : null),
    closed: () => !there(),
  };
  for (const [k, get] of Object.entries(around))
    Object.defineProperty(w, k, { get, configurable: true });
  for (let i = 0; i < 8; i++)
    Object.defineProperty(w, String(i), {
      get: () =>
        frames()[i] === undefined ? undefined : host.frame(frames()[i]),
      configurable: true,
    });
  return w;
}

/** An empty frame's location: sending it elsewhere sends the frame. */
function blankLocation(n: Raw): object {
  const go = (to: unknown) => {
    const at = new URL(String(to), (wrap(n) as any).baseURI).href;
    (wrap(n) as any).setAttribute("src", at);
  };
  return Object.defineProperties(
    {
      ...{ protocol: "about:", host: "", hostname: "", port: "" },
      ...{ pathname: "blank", search: "", hash: "", origin: "null" },
    },
    {
      href: { get: () => "about:blank", set: go, enumerable: true },
      assign: { value: go },
      replace: { value: go },
      reload: { value: () => {} },
      toString: { value: () => "about:blank" },
    },
  );
}

/** The document in it. */
export const blankDocument = (w: object): unknown =>
  (w as { document: { [RAW]: Raw } }).document;
