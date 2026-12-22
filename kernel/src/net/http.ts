// An HTTP/1.1 client (RFC 9112): one request per connection, on the
// sockets (socket.ts) and the resolver (dns.ts) like any application.
// It sends the request line, the headers (Host, User-Agent, Accept,
// Connection: close, Content-Length for a body) and the body; it reads the
// status line and headers, then the body as the response frames it: by
// Content-Length, chunked (trailers skipped), or until the server closes.
// HEAD, 1xx, 204 and 304 have none. https: goes over TLS 1.3 (tls.ts), but
// certificates aren't checked yet, so it needs `insecure` (curl -k); no
// keep-alive, no compression (nothing but identity is accepted).
//
//   const res = await request({ url: "http://example.com/" });
//   res.status; res.header("content-type"); await res.text();
import { formatEndpoint, formatIp, isIp6, parseIp } from "./addr";
import { lookup } from "./dns";
import type { Family } from "./dns";
import { TcpSocket } from "./socket";
import { ALERT, TlsError, TlsSocket } from "./tls";

export const USER_AGENT = "curl/8.11.0 (TypeScriptOS)";

/** A parsed http: URL. */
export type Url = { scheme: string; host: string; port: number; path: string };

export class HttpError extends Error {}

/** A response's lines: one's length, a head's (or a chunked body's trailers') in all, and the 1xx heads before the real one. */
const LINE_MAX = 32 * 1024;
const HEAD_MAX = 256 * 1024;
const INTERIM_MAX = 16;
/** How much bytes() and text() take, unless told otherwise. */
const BODY_MAX = 64 << 20;

/** What a request reads and writes: a TcpSocket, or a TlsSocket over one. */
export interface Stream {
  read(): Promise<Uint8Array | null>;
  write(data: Uint8Array): Promise<void>;
  close(): void;
  abort(reason?: string): void;
}

const defaultPort = (scheme: string) => (scheme === "https" ? 443 : 80);

/** Parses "http://host[:port][/path][?query]" ("host/path" is http:// too, as curl takes it); the fragment goes. */
export function parseUrl(s: string): Url {
  let rest = s.trim();
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(rest);
  const scheme = m !== null ? m[1].toLowerCase() : "http";
  if (m !== null) rest = rest.slice(m[0].length);
  if (scheme !== "http" && scheme !== "https")
    throw new HttpError(`Protocol "${scheme}" not supported`);
  const hash = rest.indexOf("#");
  if (hash >= 0) rest = rest.slice(0, hash);
  let slash = rest.search(/[/?]/);
  if (slash < 0) slash = rest.length;
  let authority = rest.slice(0, slash);
  let path = rest.slice(slash) || "/";
  if (path.startsWith("?")) path = "/" + path;
  // No credentials in the URL.
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1);
  let host = authority;
  let port = defaultPort(scheme);
  // An IPv6 address is in brackets (RFC 3986 3.2.2).
  const literal = /^\[([^\]]*)\](?=:|$)/.exec(authority);
  const colon = authority.indexOf(":", literal?.[0].length ?? 0);
  if (authority.startsWith("[") && literal === null)
    throw new HttpError("URL rejected: Bad IPv6 address");
  if (colon >= 0) {
    host = authority.slice(0, colon);
    const p = authority.slice(colon + 1);
    if (p !== "") {
      port = Number(p);
      if (!/^[0-9]+$/.test(p) || port < 1 || port > 65535)
        throw new HttpError(
          `Port number was not a decimal number between 0 and 65535`,
        );
    }
  }
  if (host === "") throw new HttpError("No host part in the URL");
  host = host.toLowerCase();
  if (literal !== null) {
    // (A zone's % may be escaped: RFC 6874.)
    host = literal[1].replace(/%25/, "%");
    const ip = parseIp(host);
    if (ip === null || !isIp6(ip))
      throw new HttpError("URL rejected: Bad IPv6 address");
  } else if (!/^[a-z0-9._-]+$/.test(host))
    throw new HttpError("URL rejected: Bad hostname");
  return { scheme, host, port, path: escapePath(path) };
}

/** What a request line can carry: visible ASCII; the rest as %XX, in UTF-8. */
function escapePath(path: string): string {
  if (/^[\x21-\x7e]*$/.test(path)) return path;
  let out = "";
  for (const b of new TextEncoder().encode(path))
    out +=
      b > 0x20 && b < 0x7f
        ? String.fromCharCode(b)
        : `%${b < 16 ? "0" : ""}${b.toString(16).toUpperCase()}`;
  return out;
}

export function formatUrl(u: Url): string {
  return `${u.scheme}://${authorityOf(u)}${u.path}`;
}
/** Its host and, if it isn't the usual one, port, as a URL and the Host header have them (without a zone, which is nobody else's). */
function authorityOf(u: Url): string {
  const host = u.host.includes(":") ? `[${u.host.replace(/%.*/, "")}]` : u.host;
  return u.port === defaultPort(u.scheme) ? host : `${host}:${u.port}`;
}

/** `ref` (a Location header) against `base`. */
export function resolveUrl(base: Url, ref: string): Url {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref)) return parseUrl(ref);
  if (ref.startsWith("//")) return parseUrl(`${base.scheme}:${ref}`);
  let path: string;
  if (ref.startsWith("/")) path = ref;
  else if (ref.startsWith("?")) path = base.path.replace(/\?.*$/, "") + ref;
  else path = base.path.replace(/\?.*$/, "").replace(/[^/]*$/, "") + ref;
  // Dot segments (RFC 3986 5.2.4).
  const [p, q] = path.split(/(?=\?)/);
  const out: string[] = [];
  const segs = p.split("/");
  segs.forEach((s, k) => {
    if (s === "..") {
      if (out.length > 1) out.pop();
      if (k === segs.length - 1) out.push("");
    } else if (s === ".") {
      if (k === segs.length - 1) out.push("");
    } else out.push(s);
  });
  return { ...base, path: escapePath((out.join("/") || "/") + (q ?? "")) };
}

/** Bytes off a socket, a line or a piece at a time. */
class Reader {
  private buf = new Uint8Array(0);
  private pos = 0;
  /** How far there's no line's end. */
  private scanned = 0;
  constructor(private readonly sock: Stream) {}

  /** More bytes into the buffer; false at EOF. */
  private async fill(): Promise<boolean> {
    const b = await this.sock.read();
    if (b === null) return false;
    const left = this.buf.subarray(this.pos);
    const next = new Uint8Array(left.length + b.length);
    next.set(left);
    next.set(b, left.length);
    this.scanned = Math.max(0, this.scanned - this.pos);
    this.buf = next;
    this.pos = 0;
    return true;
  }

  /** A line without its CRLF (or LF), as Latin-1; null at EOF before one. */
  async line(limit = LINE_MAX): Promise<string | null> {
    for (;;) {
      for (let k = Math.max(this.pos, this.scanned); k < this.buf.length; k++) {
        if (this.buf[k] !== 10) continue;
        let end = k;
        if (end > this.pos && this.buf[end - 1] === 13) end--;
        let s = "";
        for (let j = this.pos; j < end; j++)
          s += String.fromCharCode(this.buf[j]);
        this.pos = k + 1;
        return s;
      }
      this.scanned = this.buf.length;
      if (this.buf.length - this.pos > limit)
        throw new HttpError("A header line is too long");
      if (!(await this.fill())) return null;
    }
  }

  /** Up to `max` bytes; null at EOF. */
  async some(max: number): Promise<Uint8Array | null> {
    if (this.pos >= this.buf.length && !(await this.fill())) return null;
    const n = Math.min(max, this.buf.length - this.pos);
    const out = this.buf.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
}

export type Header = [name: string, value: string];

export type RequestOptions = {
  url: string | Url;
  method?: string;
  headers?: Header[];
  /** A body that's iterated is written as it comes, and needs a Content-Length header. */
  body?: Uint8Array | string | AsyncIterable<Uint8Array>;
  /** For connecting (ms). */
  timeout?: number;
  /** What happens, as curl -v says it: "*" for what it does, ">" for what it sends. */
  trace?: (kind: "*" | ">", text: string) => void;
  /** Told the socket once there is one (to abort it: Ctrl+C). */
  onSocket?: (s: TcpSocket) => void;
  /** Told once the connection is up (TLS too), just before the request goes. */
  onConnected?: () => void;
  /** The host's addresses that are to be used: IPv4's or IPv6's alone, or (0) any. */
  family?: Family;
  /** https: without checking the server's certificate (curl -k); until certificates are checked, https: needs it. */
  insecure?: boolean;
};

function headerOf(headers: Header[], name: string): string | null {
  const n = name.toLowerCase();
  const vs = headers.filter(([k]) => k.toLowerCase() === n).map(([, v]) => v);
  return vs.length ? vs.join(", ") : null;
}

export class HttpResponse {
  constructor(
    readonly url: Url,
    readonly version: string,
    readonly status: number,
    readonly statusText: string,
    readonly headers: Header[],
    readonly body: AsyncIterable<Uint8Array>,
    private readonly sock: Stream,
    /** What the connection is now, if it switched protocols (101). */
    readonly upgraded: Stream | null = null,
  ) {}

  /** A header's value (several are joined with ", "); null if there is none. */
  header(name: string): string | null {
    return headerOf(this.headers, name);
  }

  /** The whole body, if it's no more than `max` bytes. */
  async bytes(max = BODY_MAX): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let n = 0;
    for await (const b of this.body) {
      parts.push(b);
      n += b.length;
      if (n > max) throw new HttpError("The response is too long");
    }
    const out = new Uint8Array(n);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  async text(max = BODY_MAX): Promise<string> {
    return new TextDecoder().decode(await this.bytes(max));
  }

  /** Done with it before the body's end: the connection is dropped. */
  close(): void {
    this.sock.abort("Response closed");
  }
}

/** Sends a request and reads the response's head; the body comes as `body` is read. */
export async function request(opts: RequestOptions): Promise<HttpResponse> {
  const url = typeof opts.url === "string" ? parseUrl(opts.url) : opts.url;
  const method = (
    opts.method ?? (opts.body !== undefined ? "POST" : "GET")
  ).toUpperCase();
  const trace = opts.trace ?? (() => {});
  if (
    !/^[!-~]+$/.test(method) ||
    (opts.headers ?? []).some(
      ([k, v]) => /[\x00-\x20:]/.test(k) || /[\x00\r\n]/.test(v),
    )
  )
    throw new HttpError("A bad method or header");
  if (
    opts.body !== undefined &&
    typeof opts.body !== "string" &&
    !(opts.body instanceof Uint8Array) &&
    !(opts.headers ?? []).some(([k]) => k.toLowerCase() === "content-length")
  )
    throw new HttpError("A streamed body needs a Content-Length");

  const answer = await lookup(url.host, opts.family);
  if (answer.server !== 0)
    trace("*", `Host ${url.host}:${url.port} was resolved.`);
  if (answer.server !== 0)
    for (const six of [true, false]) {
      const some = answer.addresses.filter((ip) => isIp6(ip) === six);
      if (some.length > 0)
        trace("*", `IPv${six ? 6 : 4}: ${some.map(formatIp).join(", ")}`);
    }
  const tcp = await TcpSocket.connect(answer.addresses, url.port, {
    timeout: opts.timeout,
    trying: (ip) => trace("*", `  Trying ${formatEndpoint(ip, url.port)}...`),
  });
  const ip = tcp.remoteAddress;
  opts.onSocket?.(tcp);
  trace("*", `Connected to ${url.host} (${formatIp(ip)}) port ${url.port}`);
  let sock: Stream = tcp;
  if (url.scheme === "https") {
    trace("*", "ALPN: curl offers http/1.1");
    sock = await TlsSocket.connect(tcp, {
      serverName: url.host,
      alpn: ["http/1.1"],
      trace: (t) => trace("*", t),
      verify: () => {
        if (opts.insecure) {
          trace("*", "Server certificate: not checked (-k)");
          return;
        }
        throw new TlsError(
          "SSL certificate problem: certificates aren't checked yet (no X.509 or root CAs); use -k to go on without",
          ALERT.bad_certificate,
        );
      },
    });
  }

  const body =
    typeof opts.body === "string"
      ? new TextEncoder().encode(opts.body)
      : opts.body;
  const given = opts.headers ?? [];
  const has = (n: string) => given.some(([k]) => k.toLowerCase() === n);
  const headers: Header[] = [];
  // Given headers replace the defaults; an empty value removes one (as curl -H "Accept:").
  if (!has("host")) headers.push(["Host", authorityOf(url)]);
  if (!has("user-agent")) headers.push(["User-Agent", USER_AGENT]);
  if (!has("accept")) headers.push(["Accept", "*/*"]);
  if (!has("connection")) headers.push(["Connection", "close"]);
  if (body instanceof Uint8Array && !has("content-length"))
    headers.push(["Content-Length", String(body.length)]);
  if (body !== undefined && !has("content-type"))
    headers.push(["Content-Type", "application/x-www-form-urlencoded"]);
  for (const [k, v] of given) if (v !== "") headers.push([k, v]);

  const lines = [
    `${method} ${url.path} HTTP/1.1`,
    ...headers.map(([k, v]) => `${k}: ${v}`),
  ];
  for (const l of lines) trace(">", l);
  trace(">", "");
  // The head is ASCII (Latin-1 at most): a byte per character.
  const head = lines.join("\r\n") + "\r\n\r\n";
  const headBytes = new Uint8Array(head.length);
  for (let k = 0; k < head.length; k++) headBytes[k] = head.charCodeAt(k) & 255;
  opts.onConnected?.();
  await sock.write(headBytes);
  if (body instanceof Uint8Array) await sock.write(body);
  else if (body !== undefined) for await (const b of body) await sock.write(b);

  const r = new Reader(sock);
  // The status line; 1xx responses (100 Continue) come before the real one.
  for (let heads = 0; ; heads++) {
    if (heads > INTERIM_MAX) throw new HttpError("Too many interim responses");
    const status = await r.line();
    if (status === null) throw new HttpError("Empty reply from server");
    const m = /^HTTP\/(\d\.\d) (\d{3})(?: (.*))?$/.exec(status);
    // SHOUTcast's servers answer "ICY 200 OK": HTTP/1.0 otherwise.
    const icy = m === null ? /^ICY (\d{3})(?: (.*))?$/.exec(status) : null;
    if (m === null && icy === null)
      throw new HttpError(`Unsupported HTTP response: ${status.slice(0, 80)}`);
    const [version, codeText, reason] =
      m !== null ? [m[1], m[2], m[3]] : ["1.0", icy![1], icy![2]];
    const code = Number(codeText);
    const respHeaders: Header[] = [];
    let size = 0;
    for (;;) {
      const l = await r.line();
      if (l === null)
        throw new HttpError("The connection closed in the headers");
      if (l === "") break;
      size += l.length + 2;
      if (size > HEAD_MAX) throw new HttpError("Too large response headers");
      // A folded line continues the one before it (obsolete, but allowed to be read).
      if ((l.startsWith(" ") || l.startsWith("\t")) && respHeaders.length) {
        respHeaders[respHeaders.length - 1][1] += " " + l.trim();
        continue;
      }
      const c = l.indexOf(":");
      if (c <= 0) throw new HttpError(`A bad header line: ${l.slice(0, 80)}`);
      respHeaders.push([l.slice(0, c), l.slice(c + 1).trim()]);
    }
    if (code >= 100 && code < 200 && code !== 101) continue;
    const noBody =
      method === "HEAD" ||
      code === 204 ||
      code === 304 ||
      (code >= 100 && code < 200);
    const te = (headerOf(respHeaders, "transfer-encoding") ?? "").toLowerCase();
    const cl = headerOf(respHeaders, "content-length");
    let reader: AsyncIterable<Uint8Array>;
    if (noBody) reader = emptyBody();
    else if (te.split(",").some((t) => t.trim() === "chunked"))
      reader = chunked(r);
    else if (cl !== null) {
      const n = Number(cl.split(",")[0].trim());
      if (!Number.isInteger(n) || n < 0)
        throw new HttpError(`A bad Content-Length: ${cl}`);
      reader = sized(r, n);
    } else reader = untilClose(r);
    return new HttpResponse(
      url,
      version,
      code,
      reason ?? "",
      respHeaders,
      closing(reader, sock),
      sock,
      code !== 101
        ? null
        : {
            read: () => r.some(64 * 1024),
            write: (b) => sock.write(b),
            close: () => sock.close(),
            abort: (why) => sock.abort(why),
          },
    );
  }
}

async function* emptyBody(): AsyncGenerator<Uint8Array> {}

async function* sized(r: Reader, n: number): AsyncGenerator<Uint8Array> {
  while (n > 0) {
    const b = await r.some(n);
    if (b === null)
      throw new HttpError(`Transfer closed with ${n} bytes remaining to read`);
    n -= b.length;
    yield b;
  }
}

async function* untilClose(r: Reader): AsyncGenerator<Uint8Array> {
  for (;;) {
    const b = await r.some(64 * 1024);
    if (b === null) return;
    yield b;
  }
}

async function* chunked(r: Reader): AsyncGenerator<Uint8Array> {
  for (;;) {
    const sizeLine = await r.line();
    if (sizeLine === null)
      throw new HttpError("Transfer closed in a chunk's size");
    const hex = sizeLine.split(";")[0].trim();
    if (!/^[0-9a-fA-F]{1,13}$/.test(hex))
      throw new HttpError(`A bad chunk size: ${sizeLine.slice(0, 40)}`);
    const n = parseInt(hex, 16);
    if (n === 0) {
      // Trailers, up to the empty line.
      for (let size = 0; size <= HEAD_MAX;) {
        const t = await r.line();
        if (t === null || t === "") return;
        size += t.length + 2;
      }
      throw new HttpError("Too large trailers");
    }
    yield* sized(r, n);
    if ((await r.line()) !== "")
      throw new HttpError("A chunk didn't end with CRLF");
  }
}

/** The body, and the connection closed after it (or after a failure). */
async function* closing(
  body: AsyncIterable<Uint8Array>,
  sock: Stream,
): AsyncGenerator<Uint8Array> {
  try {
    yield* body;
  } finally {
    sock.close();
  }
}

/**
 * A GET that follows redirects (5 at most): the last response, whatever
 * its status (the caller checks it). `url` is where it ended up.
 */
export async function get(
  url: string | Url,
  opts: Omit<RequestOptions, "url" | "method" | "body"> = {},
): Promise<HttpResponse> {
  let at = typeof url === "string" ? parseUrl(url) : url;
  for (let redirects = 0; ; redirects++) {
    const res = await request({ ...opts, url: at });
    const location = res.header("location");
    if (
      location === null ||
      res.status < 300 ||
      res.status >= 400 ||
      redirects >= 5
    )
      return res;
    res.close();
    at = resolveUrl(at, location);
  }
}
