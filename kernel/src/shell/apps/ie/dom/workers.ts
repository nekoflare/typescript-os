// Workers, for a page's scripts: `new Worker` in the page's world, and what
// makes the engine's global object there a worker's. Each is a worker of the
// engine's own, started by the page's world from the world's own script, so
// that it's in the same sandbox and has the same policy (./world): nothing
// can be reached from it but the page's world, which asks IE for what it
// fetches as for the page's own. It ends when the page does.
import { FormData, Request, XMLHttpRequest, ask, fetch, setNet } from "./net";
import { dataIn, fetched, giveUp, local } from "./net";
import type { Fetched } from "./net";
import type { ToBrowser } from "./protocol";

const scope = globalThis as any;
// The engine's own, before the page's are put in their place.
const NativeWorker = scope.Worker as typeof globalThis.Worker | undefined;
const NativeBlob = scope.Blob as typeof Blob;
const NativeURL = scope.URL as typeof URL;
const NativeMessage = scope.MessageEvent as typeof globalThis.MessageEvent;
const NativeEvent = scope.Event as typeof globalThis.Event;
const Channel = scope.MessageChannel as typeof MessageChannel;
const makeURL = NativeURL.createObjectURL?.bind(NativeURL);
const dropURL = NativeURL.revokeObjectURL?.bind(NativeURL);
const importNow = scope.importScripts?.bind(scope) as (url: string) => void;
/** The script the page's world is, which a worker starts as too. */
const SELF = String(scope.location?.href ?? "");

/** At once; more than any page needs. */
const MAX_WORKERS = 64;

/** What a worker is started with. */
export type WorkerStart = {
  worker: {
    /** An address of the sandbox's for its script (null: it's on its way). */
    script: string | null;
    url: string;
    origin: string;
    userAgent: string;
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
  serve(port1);
  const failed = (): void => {
    w.terminate();
    w.dispatchEvent(new NativeEvent("error"));
  };
  // (Modules aren't supported yet.)
  const runs = here !== undefined && o?.type !== "module";
  const start: WorkerStart = {
    worker: {
      script: runs && here !== null ? scriptURL(here, at.href) : null,
      url: at.href,
      origin: pageHost.origin(),
      userAgent: pageHost.userAgent(),
    },
    line: port2,
  };
  w.postMessage(start, [port2]);
  if (!runs) void Promise.resolve().then(failed);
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

/** Asks IE for what a worker fetches, as the page would. */
function serve(line: MessagePort): void {
  const asked = new Map<number, number>();
  line.onmessage = (e: MessageEvent) => {
    const m = e.data as ToBrowser;
    if (m.t === "abort") {
      const id = asked.get(m.id);
      asked.delete(m.id);
      if (id !== undefined) giveUp(id);
    } else if (m.t === "fetch") {
      const id = ask({ ...m, script: false }, (r) => {
        asked.delete(m.id);
        line.postMessage({ ...r, id: m.id });
      });
      asked.set(m.id, id);
    }
  };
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

/** Makes this a worker of a page's, and runs its script. */
export function beginWorker(m: WorkerStart): void {
  const { origin, userAgent } = m.worker;
  const url = new NativeURL(m.worker.url);
  without(GONE);
  m.line.onmessage = (e: MessageEvent) => fetched(e.data as Fetched);
  // (An address in a blob is against nothing.)
  setNet(
    (x) => m.line.postMessage(x),
    () => url.href,
  );
  const { href, protocol, host, hostname, port, pathname, search, hash } = url;
  for (const [k, v] of Object.entries({
    fetch,
    Request,
    FormData,
    XMLHttpRequest,
    origin,
    navigator: navigatorOf(userAgent),
    location: {
      ...{ href, protocol, host, hostname, port, pathname, search, hash },
      origin: url.origin,
      toString: () => href,
    },
    importScripts: (...list: unknown[]) => {
      for (const u of list) {
        // (Getting one from the network would have to block.)
        if (!/^(blob|data):/.test(String(u)))
          throw new DOMException(
            `The script at '${u}' failed to load.`,
            "NetworkError",
          );
        importNow(String(u));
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
  m.line.onmessage = (e: MessageEvent) => {
    if (e.data.t !== "code") return fetched(e.data as Fetched);
    try {
      run(scriptURL(e.data.code as string, href));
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
