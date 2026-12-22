// Workers, for a page's scripts: `new Worker` in the page's world, and what
// makes the engine's global object there a worker's. Each is a worker of the
// engine's own, started by the page's world from the world's own script, so
// that it's in the same sandbox and has the same policy (./world): nothing
// can be reached from it but the page's world, which asks IE for what it
// fetches as for the page's own. It ends when the page does.
import { FormData, Request, XMLHttpRequest, ask, fetch, setNet } from "./net";
import { dataIn, fetched, giveUp, local } from "./net";
import type { Ask, Fetched } from "./net";
import {
  importNow as runModule,
  moduleAt,
  moduleOf,
  takeImports,
} from "./modules";
import type { ToBrowser, ToWorld } from "./protocol";
import { WebSocket, relay, setSockets, socketHeard } from "./websocket";

const scope = globalThis as any;
// The engine's own, before the page's are put in their place.
// (A script can put others in their place, which work when it says: TypeScriptOS does.)
const { Promise, TextDecoder, TextEncoder } = globalThis;
const later = scope.setTimeout?.bind(scope) as typeof setTimeout;
const NativeWorker = scope.Worker as typeof globalThis.Worker | undefined;
const NativeBlob = scope.Blob as typeof Blob;
const NativeURL = scope.URL as typeof URL;
const NativeMessage = scope.MessageEvent as typeof globalThis.MessageEvent;
const NativeEvent = scope.Event as typeof globalThis.Event;
const Shared = scope.SharedArrayBuffer as typeof SharedArrayBuffer | undefined;
const Channel = scope.MessageChannel as typeof MessageChannel;
const makeURL = NativeURL.createObjectURL?.bind(NativeURL);
const dropURL = NativeURL.revokeObjectURL?.bind(NativeURL);
const importNow = scope.importScripts?.bind(scope) as (url: string) => void;
/** The script the page's world is, which a worker starts as too. */
const SELF = String(scope.location?.href ?? "");

/** At once; more than any page needs. */
const MAX_WORKERS = 64;

/** A module's blob, or why there's none. */
type Imported = { t: "imported"; id: number; blob?: string; error?: string };
/** What a worker is started with. */
export type WorkerStart = {
  worker: {
    /** An address of the sandbox's for its script (null: it's on its way). */
    script: string | null;
    url: string;
    origin: string;
    userAgent: string;
    isolated: boolean;
  };
  /** For its script, once that's here, and what it fetches. */
  line: MessagePort;
};

// ---- The page's side ----

export const pageHost = {
  /** The page's address, its origin, and the browser's name. */
  url: (): string => "about:blank",
  origin: (): string => "null",
  userAgent: (): string => "",
  isolated: (): boolean => false,
  base: (): string => "about:blank",
  /** The text of a script of the page's site (null: there's no getting it). */
  script: (_url: string): Promise<string | null> => Promise.resolve(null),
};

/** What the page made blob: addresses for: a worker's script can be one. */
const blobs = new Map<string, Blob>();
export function keepBlobs(): void {
  local.blob = (url) => blobs.get(url);
  NativeURL.createObjectURL = (b: Blob) => {
    const url = makeURL(b);
    if (b instanceof NativeBlob) blobs.set(url, b);
    return url;
  };
  NativeURL.revokeObjectURL = (url: string) => {
    blobs.delete(String(url));
    dropURL(url);
  };
}

/** The script at `url` if it's here already (null: it has to be fetched; undefined: there's none). */
function codeHere(url: URL): BlobPart | null | undefined {
  // (Pages drop a blob's address at once: what's in it is kept.)
  if (url.protocol === "blob:") return blobs.get(url.href);
  return url.protocol === "data:"
    ? (dataIn(url.href)?.body as BlobPart | undefined)
    : null;
}
/** An address of the sandbox's for a script, by the name errors in it have. */
const scriptURL = (code: BlobPart, name: string): string =>
  makeURL(
    new NativeBlob([code, `\n//# sourceURL=${name.replace(/\s/g, "%20")}`], {
      type: "text/javascript;charset=utf-8",
    }),
  );

let running = 0;
/** (There's no hearing of one that ended itself but by its being gone.) */
const ended = new FinalizationRegistry<null>(() => void running--);

/**
 * `new Worker`: what it gives is a worker of the engine's, as it is. It's
 * started from the world's script, at once, and then runs its own: before it
 * hears anything else, if that's here (a blob's). What it's sent while its
 * script is fetched waits in it.
 */
export function Worker(
  this: unknown,
  url: unknown,
  o: { name?: string; type?: string } = {},
): globalThis.Worker {
  if (new.target === undefined)
    throw new TypeError("Worker constructor: 'new' is required");
  let at: URL;
  try {
    at = new NativeURL(String(url), pageHost.base());
  } catch {
    throw new DOMException(`'${url}' is not a valid URL.`, "SyntaxError");
  }
  const here = codeHere(at);
  if (here === null && at.origin !== pageHost.origin())
    throw new DOMException(
      `Script at '${at.href}' cannot be accessed from origin '${pageHost.origin()}'.`,
      "SecurityError",
    );
  if (NativeWorker === undefined || running >= MAX_WORKERS)
    throw new DOMException("There are too many workers.", "QuotaExceededError");
  const w = new NativeWorker(SELF, { name: String(o?.name ?? "") });
  running++;
  ended.register(w, null);
  const { port1, port2 } = new Channel();
  const sockets = serve(port1);
  // (What it had open goes with it.)
  const end = w.terminate;
  w.terminate = () => {
    sockets.end();
    end.call(w);
  };
  const failed = (): void => {
    w.terminate();
    w.dispatchEvent(new NativeEvent("error"));
  };
  const module = o?.type === "module";
  const runs = here !== undefined;
  const start: WorkerStart = {
    worker: {
      script:
        runs && here !== null && !module ? scriptURL(here, at.href) : null,
      url: at.href,
      origin: pageHost.origin(),
      userAgent: pageHost.userAgent(),
      isolated: pageHost.isolated(),
    },
    line: port2,
  };
  w.postMessage(start, [port2]);
  if (!runs) void Promise.resolve().then(failed);
  else if (module)
    (here === null
      ? moduleAt(at.href)
      : new NativeBlob([here]).text().then((s) => moduleOf(s, at.href))
    ).then((module) => port1.postMessage({ t: "code", module }), failed);
  else if (here === null)
    void pageHost
      .script(at.href)
      .then((code) =>
        code === null ? failed() : port1.postMessage({ t: "code", code }),
      );
  return w;
}
if (NativeWorker !== undefined) {
  Worker.prototype = NativeWorker.prototype;
  Object.defineProperty(Worker.prototype, "constructor", {
    value: Worker,
    writable: true,
    configurable: true,
  });
}

/** What a worker that waits is given: how far its answer is (ANSWERED, GIVEN), and its length. */
type Control = Int32Array;
const ANSWERED = 1;
const GIVEN = 2;
/** What a worker asks its page for, besides what the page asks IE for. */
type FromWorker =
  | ToBrowser
  /** The blob of a module. */
  | { t: "import"; id: number; url: string }
  /** An answer it waits for; and where to put it, once it knows how long it is. */
  | { t: "wait"; id: number; ask: Ask; control: Control }
  | { t: "into"; id: number; into: Uint8Array };

/** Asks IE for what a worker fetches, as the page would. */
function serve(line: MessagePort): { end(): void } {
  const sockets = relay((m) => line.postMessage(m));
  const asked = new Map<number, number>();
  const answers = new Map<number, [Control, Uint8Array]>();
  const tell = (control: Control, state: number): void => {
    Atomics.store(control, 0, state);
    Atomics.notify(control, 0);
  };
  line.onmessage = (e: MessageEvent) => {
    const m = e.data as FromWorker;
    if (m.t === "ws" || m.t === "wsSend" || m.t === "wsClose")
      return sockets.say(m);
    if (m.t === "import")
      return void moduleAt(m.url).then(
        (blob) => line.postMessage({ t: "imported", id: m.id, blob }),
        (x) => line.postMessage({ t: "imported", id: m.id, error: String(x) }),
      );
    if (m.t === "wait")
      return void ask(
        { ...m.ask, script: m.ask.script === true, by: "" },
        (r) => {
          const { body, ...rest } = r;
          const head = new TextEncoder().encode(JSON.stringify(rest));
          const b = new Uint8Array(4 + head.length + body.length);
          new DataView(b.buffer).setUint32(0, head.length);
          b.set(head, 4);
          b.set(body, 4 + head.length);
          answers.set(m.id, [m.control, b]);
          m.control[1] = b.length;
          tell(m.control, ANSWERED);
        },
      );
    if (m.t === "into") {
      const a = answers.get(m.id);
      answers.delete(m.id);
      if (a === undefined) return;
      m.into.set(a[1]);
      return tell(a[0], GIVEN);
    }
    if (m.t === "abort") {
      const id = asked.get(m.id);
      asked.delete(m.id);
      if (id !== undefined) giveUp(id);
    } else if (m.t === "fetch") {
      const id = ask({ ...m, script: false, by: "" }, (r) => {
        asked.delete(m.id);
        line.postMessage({ ...r, id: m.id });
      });
      asked.set(m.id, id);
    }
  };
  return sockets;
}

// ---- The worker's side ----

/** What a page's worker hasn't got: what would reach further, and what isn't there yet. */
const GONE = (
  "Worker SharedWorker WebSocket WebSocketStream EventSource WebTransport BroadcastChannel " +
  "indexedDB caches CacheStorage FileReaderSync onrtctransform webkitRequestFileSystem " +
  "webkitRequestFileSystemSync webkitResolveLocalFileSystemURL webkitResolveLocalFileSystemSyncURL"
).split(" ");

/** Takes names of the engine's out of its global object. */
export function without(names: string[]): void {
  for (const k of names) {
    for (let o = scope; o !== null; o = Object.getPrototypeOf(o))
      if (Object.hasOwn(o, k)) Reflect.deleteProperty(o, k);
    if (k in scope) put(k, undefined);
  }
}
export function put(k: string, value: unknown): void {
  Object.defineProperty(scope, k, {
    value,
    writable: true,
    configurable: true,
    enumerable: false,
  });
}

const engine = scope.navigator as Navigator | undefined;
const PLATFORM = String(engine?.platform ?? "");
const CORES = Number(engine?.hardwareConcurrency ?? 1);
/** What navigator says, in a page and its workers: the engine's, which is what runs here. */
export const navigatorOf = (userAgent: string) => ({
  appName: "Netscape",
  appCodeName: "Mozilla",
  product: "Gecko",
  appVersion: userAgent.replace(/^Mozilla\//, ""),
  userAgent,
  platform: PLATFORM,
  language: "en-US",
  languages: ["en-US"],
  onLine: true,
  hardwareConcurrency: CORES,
});

/** Asks the page, and waits here, as a worker may, until it has the answer: it's put in memory both have. */
function waitFor(line: MessagePort): ((a: Ask) => Fetched) | null {
  if (Shared === undefined) return null;
  const Memory = Shared;
  let id = 0;
  return (a) => {
    const control = new Int32Array(new Memory(8));
    line.postMessage({ t: "wait", id: ++id, ask: a, control });
    Atomics.wait(control, 0, 0);
    const into = new Uint8Array(new Memory(control[1]));
    line.postMessage({ t: "into", id, into });
    Atomics.wait(control, 0, ANSWERED);
    const b = into.slice();
    const n = new DataView(b.buffer).getUint32(0);
    const head = JSON.parse(new TextDecoder().decode(b.subarray(4, 4 + n)));
    return { ...head, body: b.slice(4 + n) };
  };
}

/** Makes this a worker of a page's, and runs its script. */
export function beginWorker(m: WorkerStart): void {
  const { origin, userAgent, isolated } = m.worker;
  const url = new NativeURL(m.worker.url);
  without(isolated ? GONE : [...GONE, "SharedArrayBuffer"]);
  const importing = new Map<
    number,
    [(blob: string) => void, (e: unknown) => void]
  >();
  const heard = (
    x: Fetched | Imported | Extract<ToWorld, { t: "ws" }>,
  ): void => {
    if (x.t === "ws") return socketHeard(x);
    if (x.t !== "imported") return fetched(x);
    const [done, no] = importing.get(x.id) ?? [];
    importing.delete(x.id);
    if (x.blob !== undefined) done?.(x.blob);
    else no?.(new TypeError(x.error));
  };
  let imports = 0;
  takeImports(
    (at) =>
      new Promise((done, no) => {
        importing.set(++imports, [done, no]);
        m.line.postMessage({ t: "import", id: imports, url: at });
      }),
  );
  m.line.onmessage = (e: MessageEvent) => heard(e.data);
  local.wait = waitFor(m.line);
  // (An address in a blob is against nothing.)
  setNet(
    (x) => m.line.postMessage(x),
    () => url.href,
  );
  setSockets(
    (x) => m.line.postMessage(x),
    () => url.href,
  );
  const { href, protocol, host, hostname, port, pathname, search, hash } = url;
  for (const [k, v] of Object.entries({
    fetch,
    Request,
    FormData,
    XMLHttpRequest,
    WebSocket,
    origin,
    navigator: navigatorOf(userAgent),
    crossOriginIsolated: isolated,
    location: {
      ...{ href, protocol, host, hostname, port, pathname, search, hash },
      origin: url.origin,
      toString: () => href,
    },
    importScripts: (...list: unknown[]) => {
      for (const u of list) {
        if (/^(blob|data):/.test(String(u))) {
          importNow(String(u));
          continue;
        }
        const at = new NativeURL(String(u), href).href;
        const r = local.wait?.({ url: at, script: true });
        if (r === undefined || r.error !== null || r.status > 299)
          throw new DOMException(
            `The script at '${at}' failed to load.`,
            "NetworkError",
          );
        run(scriptURL(r.body as BlobPart, at));
      }
    },
  }))
    put(k, v);
  const run = (at: string): void => {
    try {
      importNow(at);
    } finally {
      dropURL(at);
    }
  };
  if (m.worker.script !== null) return run(m.worker.script);
  // What it's sent before its script is here waits.
  let early: MessageEvent[] | null = [];
  const hold = (e: MessageEvent): void => {
    e.stopImmediatePropagation();
    early?.push(e);
  };
  scope.addEventListener("message", hold);
  m.line.onmessage = async (e: MessageEvent) => {
    if (e.data.t !== "code") return heard(e.data);
    const { code, module } = e.data as { code?: string; module?: string };
    try {
      if (module !== undefined) await runModule(module);
      else run(scriptURL(code as string, href));
    } catch (e) {
      // (For the engine to tell the page of.)
      later(() => {
        throw e;
      });
    } finally {
      scope.removeEventListener("message", hold);
      const l = early ?? [];
      early = null;
      for (const { data, ports } of l)
        scope.dispatchEvent(
          new NativeMessage("message", { data, ports: [...ports] }),
        );
    }
  };
}
