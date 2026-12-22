// The network, for a page's scripts: fetch and XMLHttpRequest. The world
// has none of its own (./world); IE makes the requests, over the system's
// stack, and says no to what a page isn't to have (another site's answers,
// unless that site says so).
import {
  Event,
  EventTarget,
  ProgressEvent,
  addHandlers,
  dispatch,
} from "./events";
import { RAW } from "./nodes";
import type { ToBrowser, ToWorld } from "./protocol";
import { got } from "./timing";
import { fieldType } from "../html/form";
import { forms, parsed } from "./tree";

// The engine's own, whatever a script puts in their place.
const { Promise, TextDecoder, TextEncoder } = globalThis;

export type Fetched = Extract<ToWorld, { t: "fetched" }>;
type Post = (m: ToBrowser, transfer?: ArrayBuffer[]) => void;

let post: Post = () => {};
let base = (): string => "about:blank";
let nextId = 1;
const waiting = new Map<number, (r: Fetched) => void>();

export function setNet(p: Post, b: () => string): void {
  post = p;
  base = b;
}
export function fetched(r: Fetched): void {
  const f = waiting.get(r.id);
  waiting.delete(r.id);
  f?.(r);
}

export type Ask = {
  url: string;
  method?: string;
  headers?: [string, string][];
  body?: Uint8Array | null;
  script?: boolean;
  credentials?: string;
  /** What asks, as a page is told (./timing); "": one of its workers, whose business it is. */
  by?: string;
};
/** What a data: address has in it. */
export function dataIn(
  url: string,
): { type: string; body: Uint8Array } | undefined {
  const m = /^data:([^,]*),([^#]*)/s.exec(url);
  if (m === null) return undefined;
  const type = m[1].replace(/;\s*base64\s*$/i, "");
  // (Percent signs that aren't escapes are themselves.)
  let bytes = new Uint8Array(m[2].length * 3);
  let n = 0;
  for (const part of m[2].split(/((?:%[0-9a-f]{2})+)/i))
    if (/^%[0-9a-f]{2}/i.test(part))
      for (const x of part.slice(1).split("%")) bytes[n++] = parseInt(x, 16);
    else {
      const b = new TextEncoder().encode(part);
      bytes.set(b, n);
      n += b.length;
    }
  bytes = bytes.slice(0, n);
  if (type !== m[1])
    try {
      const text = atob(new TextDecoder().decode(bytes));
      bytes = Uint8Array.from(text, (c) => c.charCodeAt(0));
    } catch {
      return undefined;
    }
  return {
    type: /^[^;/]+\/[^;]+/.test(type) ? type : "text/plain;charset=US-ASCII",
    body: bytes,
  };
}
export const local = {
  /** What's at a blob: address of the page's. */
  blob: (_url: string): Blob | undefined => undefined,
  /** Asks, and waits for the answer (null: that can't be done here). */
  wait: null as ((a: Ask) => Fetched) | null,
};
/** Answers for an address nobody has to be asked for. */
async function here(id: number, a: Ask): Promise<void> {
  const got: { type: string; body: Uint8Array | Blob } | undefined = (
    a.method ?? "GET"
  ).match(/^GET$|^HEAD$/)
    ? a.url.startsWith("data:")
      ? dataIn(a.url)
      : ((b) => b && { type: b.type, body: b })(local.blob(a.url))
    : undefined;
  const body =
    got?.body instanceof Blob
      ? new Uint8Array(await got.body.arrayBuffer())
      : (got?.body ?? new Uint8Array());
  fetched({
    t: "fetched",
    id,
    error: got === undefined ? "there's nothing there" : null,
    url: a.url,
    status: got === undefined ? 0 : 200,
    statusText: got === undefined ? "" : "OK",
    headers: got === undefined ? [] : [["content-type", got.type]],
    body: a.method === "HEAD" ? new Uint8Array() : body,
  });
}

/** Asks IE for `url`; its number, to give it up by. */
export function ask(a: Ask, then: (r: Fetched) => void): number {
  const id = nextId++;
  const start = performance.now();
  waiting.set(id, (r) => {
    then(r);
    got(a, r, start);
  });
  if (/^(data|blob):/.test(a.url)) {
    void Promise.resolve().then(() => here(id, a));
    return id;
  }
  post({
    t: "fetch",
    id,
    url: a.url,
    method: a.method ?? "GET",
    headers: a.headers ?? [],
    body: a.body ?? null,
    script: a.script === true,
    credentials: a.credentials ?? "same-origin",
  });
  return id;
}
export function giveUp(id: number): void {
  if (waiting.delete(id)) post({ t: "abort", id });
}

// (The browser's, before a page changes them.)
const later = globalThis.setTimeout.bind(globalThis);
const NativeResponse = globalThis.Response;
const NativeHeaders = globalThis.Headers;
const NativeForm = globalThis.FormData;

/** A body as bytes, and the type it says it is. */
async function bodyOf(
  b: unknown,
): Promise<{ bytes: Uint8Array | null; type: string | null }> {
  if (b === null || b === undefined) return { bytes: null, type: null };
  const r = new NativeResponse(b as BodyInit);
  return {
    bytes: new Uint8Array(await r.arrayBuffer()),
    type: r.headers.get("content-type"),
  };
}

const EMPTY = new Set([101, 204, 205, 304]);

export async function fetch(input: any, init: any = {}): Promise<Response> {
  const from =
    typeof input === "object" && input !== null && "url" in input ? input : {};
  const o = { ...from, ...init };
  const url = new URL(String(from.url ?? input), base()).href;
  const method = String(init?.method ?? from.method ?? "GET").toUpperCase();
  const headers = new NativeHeaders(init?.headers ?? from.headers);
  const { bytes, type } = await bodyOf(init?.body ?? from._body);
  if (type !== null && !headers.has("content-type"))
    headers.set("content-type", type);
  const signal = o.signal as AbortSignal | undefined;
  return new Promise((resolve, reject) => {
    const aborted = () =>
      reject(
        signal?.reason ??
          new DOMException("The user aborted a request.", "AbortError"),
      );
    if (signal?.aborted) return aborted();
    const credentials = String(o.credentials ?? "same-origin");
    const asked = { url, method, headers: [...headers], body: bytes };
    const id = ask({ ...asked, credentials, by: "fetch" }, (r) => {
      if (r.error !== null) return reject(new TypeError("Failed to fetch"));
      const res = new NativeResponse(
        EMPTY.has(r.status) ? null : (r.body as BodyInit),
        {
          status: Math.max(200, r.status),
          statusText: r.statusText,
          headers: r.headers,
        },
      );
      Object.defineProperty(res, "url", { value: r.url });
      Object.defineProperty(res, "redirected", { value: r.url !== url });
      resolve(res);
    });
    signal?.addEventListener("abort", () => {
      giveUp(id);
      aborted();
    });
  });
}

/** `new Request`, whose address is the page's to be against. */
export class Request {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly signal: AbortSignal | undefined;
  readonly credentials: string;
  readonly _body: unknown;
  constructor(input: any, init: any = {}) {
    this.url = new URL(String(input?.url ?? input), base()).href;
    this.method = String(init.method ?? input?.method ?? "GET").toUpperCase();
    this.headers = new NativeHeaders(init.headers ?? input?.headers);
    this.signal = init.signal ?? input?.signal;
    this.credentials = String(
      init.credentials ?? input?.credentials ?? "same-origin",
    );
    this._body = init.body ?? input?._body;
  }
  clone(): Request {
    return new Request(this);
  }
}

/** FormData, of a form's fields too. */
export class FormData extends NativeForm {
  constructor(form?: any) {
    super();
    if (form?.[RAW] === undefined) return;
    for (const f of form.elements) {
      const el = parsed(f[RAW]);
      const t = fieldType(el);
      if (!f.name || f.disabled || /submit|button|reset|image|file/.test(t))
        continue;
      if ((t === "checkbox" || t === "radio") && !forms.checked(el)) continue;
      this.append(f.name, f.value);
    }
  }
}

export class XMLHttpRequest extends EventTarget {
  static UNSENT = 0;
  static OPENED = 1;
  static HEADERS_RECEIVED = 2;
  static LOADING = 3;
  static DONE = 4;
  readyState = 0;
  status = 0;
  statusText = "";
  responseType = "";
  responseURL = "";
  timeout = 0;
  withCredentials = false;
  response: unknown = "";
  upload = new EventTarget();
  private text = "";
  private method = "GET";
  private url = "";
  private sent: [string, string][] = [];
  private got: [string, string][] = [];
  private id = 0;
  private waits = false;

  open(method: string, url: string, async = true): void {
    this.waits = async === false;
    if (this.waits && local.wait === null)
      throw new DOMException(
        "Synchronous requests aren't supported.",
        "InvalidAccessError",
      );
    if (this.id !== 0) giveUp(this.id);
    this.id = 0;
    this.method = String(method).toUpperCase();
    this.url = new URL(String(url), base()).href;
    this.sent = [];
    this.got = [];
    this.status = 0;
    this.statusText = "";
    this.text = "";
    this.response = "";
    this.to(1);
  }
  setRequestHeader(k: string, v: string): void {
    this.sent.push([String(k), String(v)]);
  }
  overrideMimeType(): void {}
  getResponseHeader(k: string): string | null {
    const l = this.got.filter(
      ([n]) => n.toLowerCase() === String(k).toLowerCase(),
    );
    return l.length === 0 ? null : l.map(([, v]) => v).join(", ");
  }
  getAllResponseHeaders(): string {
    return this.got.map(([k, v]) => `${k.toLowerCase()}: ${v}\r\n`).join("");
  }
  get responseText(): string {
    return this.text;
  }
  get responseXML(): null {
    return null;
  }
  private to(state: number): void {
    this.readyState = state;
    dispatch(this, new Event("readystatechange"));
  }
  private tell(type: string, n = 0): void {
    dispatch(this, new ProgressEvent(type, { loaded: n, total: n } as any));
  }
  send(body: unknown = null): void {
    if (this.readyState !== 1)
      throw new DOMException(
        "The object's state must be OPENED.",
        "InvalidStateError",
      );
    if (this.waits) return this.sendNow(body);
    void bodyOf(this.method === "GET" ? null : body).then(({ bytes, type }) => {
      if (this.readyState !== 1) return;
      const headers = [...this.sent];
      if (
        type !== null &&
        !headers.some(([k]) => k.toLowerCase() === "content-type")
      )
        headers.push(["Content-Type", type]);
      this.id = ask(
        {
          ...{ url: this.url, method: this.method, headers, body: bytes },
          credentials: this.withCredentials ? "include" : "same-origin",
        },
        (r) => this.answered(r),
      );
      if (this.timeout > 0) {
        const id = this.id;
        later(() => {
          if (this.id !== id) return;
          giveUp(id);
          this.id = 0;
          this.to(4);
          this.tell("timeout");
          this.tell("loadend");
        }, this.timeout);
      }
    });
  }
  private sendNow(body: unknown): void {
    const { url, method, sent: headers } = this;
    const bytes =
      method === "GET" || body === null || body === undefined
        ? null
        : body instanceof ArrayBuffer
          ? new Uint8Array(body.slice(0))
          : ArrayBuffer.isView(body)
            ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
            : new TextEncoder().encode(String(body));
    const credentials = this.withCredentials ? "include" : "same-origin";
    const a = { url, method, headers, body: bytes, credentials };
    const r = (local.wait as (a: Ask) => Fetched)(a);
    this.answered(r);
    if (r.error !== null)
      throw new DOMException(`Failed to load '${url}'.`, "NetworkError");
  }
  private answered(r: Fetched): void {
    this.id = 0;
    if (r.error !== null) {
      this.to(4);
      this.tell("error");
      this.tell("loadend");
      return;
    }
    this.status = r.status;
    this.statusText = r.statusText;
    this.responseURL = r.url;
    this.got = r.headers;
    this.to(2);
    const type = this.responseType;
    if (type === "arraybuffer") this.response = r.body.slice().buffer;
    else if (type === "blob")
      this.response = new Blob([r.body as BlobPart], {
        type: this.getResponseHeader("content-type") ?? "",
      });
    else {
      const charset =
        /charset\s*=\s*["']?([\w.:-]+)/i.exec(
          this.getResponseHeader("content-type") ?? "",
        )?.[1] ?? "utf-8";
      try {
        this.text = new TextDecoder(charset).decode(r.body);
      } catch {
        this.text = new TextDecoder().decode(r.body);
      }
      if (type === "json")
        try {
          this.response = JSON.parse(this.text);
        } catch {
          this.response = null;
        }
      else this.response = this.text;
    }
    this.to(3);
    this.to(4);
    this.tell("load", r.body.length);
    this.tell("loadend", r.body.length);
  }
  abort(): void {
    if (this.id === 0) return;
    giveUp(this.id);
    this.id = 0;
    this.to(4);
    this.tell("abort");
    this.tell("loadend");
    this.readyState = 0;
  }
}
addHandlers(XMLHttpRequest.prototype);
for (const t of ["loadend", "timeout", "progress", "loadstart"])
  Object.defineProperty(XMLHttpRequest.prototype, `on${t}`, {
    set(this: EventTarget & { [k: string]: unknown }, f: unknown) {
      const k = `_on${t}`;
      if (this[k]) this.removeEventListener(t, this[k]);
      this[k] = f;
      this.addEventListener(t, f);
    },
    get(this: { [k: string]: unknown }) {
      return this[`_on${t}`] ?? null;
    },
    configurable: true,
  });
for (const [k, v] of Object.entries({
  UNSENT: 0,
  OPENED: 1,
  HEADERS_RECEIVED: 2,
  LOADING: 3,
  DONE: 4,
}))
  Object.defineProperty(XMLHttpRequest.prototype, k, { value: v });
