// Getting pages and pictures off the Web for IE: over net/http.ts (redirects
// followed), saying it is IE 5.5 on Windows 2000, telling the status bar what
// it's doing as IE did ("Finding site", "Web site found. Waiting for
// reply..."), decoding the text in its charset and parsing it with parse5,
// and getting its style sheets (<link rel=stylesheet>, @import) before it's
// shown.
// https: goes without checking certificates (net/http's `insecure`: there is
// no X.509 yet).
import { parse } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import { readImage } from "@/image";
import type { Surface } from "@/fb";
import { formatUrl, parseUrl, resolveUrl } from "@/net/http";
import type { Header, HttpResponse } from "@/net/http";
import { askFor, originOf } from "./ask";
import type { Asker } from "./jar";
import type { TcpSocket } from "@/net/socket";
import { StyleSheets, mediaMatches, scopeOf } from "./css";
import { worldId } from "./mirror";
import { textOf } from "./layout";
import { note, now, round } from "./perf";
import { scriptsRun } from "./sandbox";
import type { SheetSource } from "@/shell/apps/ie/dom/protocol";
import type { Element } from "./style";

/**
 * What we say we are: IE 5.5; but on the web, where it's the engine of the
 * browser we're in that runs pages' scripts, that browser.
 */
const engine = (
  globalThis as { navigator?: { userAgent?: string } }
).navigator?.userAgent?.replace(/[^\x20-\x7e]/g, "");
export const USER_AGENT = engine?.startsWith("Mozilla/")
  ? engine
  : "Mozilla/4.0 (compatible; MSIE 5.5; Windows NT 5.0)";
export const HEADERS: Header[] = [
  ["User-Agent", USER_AGENT],
  ["Accept", "image/gif, image/x-xbitmap, image/jpeg, image/pjpeg, */*"],
  ["Accept-Language", "en-us"],
];
/** The most of a page or picture read. */
const MAX_PAGE = 8 << 20;
const MAX_PICTURE = 4 << 20;
/** The most of a style sheet read, and the most sheets (with their @imports) a page gets. */
const MAX_SHEET = 2 << 20;
const MAX_SHEETS = 40;

/** A page IE got: its address (after redirects), title, parsed document, style sheets and the base its links are against. */
export type HtmlDoc = {
  url: string;
  title: string;
  document: DefaultTreeAdapterTypes.Document;
  sheets: StyleSheets;
  base: string;
  /** What they're against where the page doesn't say (its address, or for a frame's srcdoc its parent's base). */
  fallback: string;
  /** Whose it is, as browsers say it: "http://host[:port]", or "null" (nobody's). */
  origin: string;
  /** The origins of the pages it's in, the outermost last. */
  above: string[];
  /** What a frame's sandbox lets it do (null: it's in none). */
  sandbox: Set<string> | null;
  /** Its site has it kept apart from others' pages, so that it may share memory with its workers. */
  isolated?: boolean;
  /** Its frames that have names: to send one somewhere. */
  frames: Map<string, Go>;
  /** In a frame: sends it elsewhere. */
  goTo?: Go;
  /** The page as it came, if it has scripts and they can be run (./scripts). */
  source: string | null;
  /** What `sheets` was made of. */
  sources: SheetSource[];
  /** The style sheets got, by address (null: there was no getting it). */
  texts: Map<string, string | null>;
};

/** Sends a frame somewhere, or a form there, for a page of `from`'s. */
export type Go = (url: string, post: string | null, from: string) => void;

/** Who asks for what's on a page. */
export const askerOf = (doc: Pick<HtmlDoc, "origin" | "above">): Asker => ({
  from: doc.origin,
  above: doc.above,
});

/** What can stop a download: Stop, or going elsewhere. */
export class Download {
  stopped = false;
  private sockets = new Set<TcpSocket>();
  watch(s: TcpSocket): void {
    if (this.stopped) s.abort("Stopped");
    else this.sockets.add(s);
  }
  stop(): void {
    this.stopped = true;
    for (const s of this.sockets) s.abort("Stopped");
    this.sockets.clear();
  }
}

export class Stopped extends Error {}

export async function readAll(
  body: AsyncIterable<Uint8Array>,
  max: number,
  dl: Download,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const b of body) {
    if (dl.stopped) throw new Stopped();
    parts.push(b);
    n += b.length;
    if (n > max) break;
  }
  const out = new Uint8Array(Math.min(n, max));
  let at = 0;
  for (const p of parts) {
    const take = Math.min(p.length, out.length - at);
    out.set(p.subarray(0, take), at);
    at += take;
    if (at >= out.length) break;
  }
  return out;
}

/** The charset a Content-Type, or a page's <meta> near its start, names. */
function charsetOf(contentType: string | null, bytes: Uint8Array): string {
  const fromType =
    contentType === null
      ? null
      : /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType);
  if (fromType !== null) return fromType[1];
  let head = "";
  for (let i = 0; i < Math.min(bytes.length, 2048); i++)
    head += String.fromCharCode(bytes[i]);
  const meta = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head);
  if (meta !== null) return meta[1];
  // No label: UTF-8 if it reads as UTF-8, else Windows' Western European.
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return "utf-8";
  } catch {
    return "windows-1252";
  }
}

function decodeText(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

const escapeHtml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function findElement(
  n: DefaultTreeAdapterTypes.ParentNode,
  tag: string,
): Element | null {
  for (const c of n.childNodes) {
    if (!("tagName" in c)) continue;
    if (c.tagName === tag) return c;
    const inner = findElement(c, tag);
    if (inner !== null) return inner;
  }
  return null;
}

/** What the status bar says along the way. */
export type Progress = (status: string) => void;

/**
 * Gets `url` (or sends it a form, `post`) and makes a page of it: HTML
 * parsed, plain text and pictures shown as IE shows them. `from` is the
 * origin of the page that has it go there (null: the user). Throws a net error
 * if there's no getting it, Stopped if `dl` was stopped.
 */
export async function loadPage(
  url: string,
  dl: Download,
  progress: Progress,
  post: string | null = null,
  frame: FrameOf | null = null,
  from: string | null = null,
): Promise<HtmlDoc> {
  const host = parseUrl(url).host;
  progress(`Finding site: ${host}`);
  const t0 = now();
  const above = frame?.above ?? [];
  const opts = {
    headers: HEADERS,
    insecure: true,
    timeout: 20000,
    onSocket: (s: TcpSocket) => dl.watch(s),
    trace: (kind: string, t: string) => {
      if (kind !== "*") return;
      const trying = /^\s*Trying ([0-9.]+)/.exec(t);
      if (trying !== null) progress(`Connecting to site ${trying[1]}`);
      else if (t.startsWith("Connected to "))
        progress("Web site found. Waiting for reply...");
    },
  };
  const res = await askFor(url, opts, { from, above, nav: true }, post);
  if (dl.stopped) {
    res.close();
    throw new Stopped();
  }
  const final = formatUrl(res.url);
  if (frame !== null && !mayFrame(res, frame.above)) {
    res.close();
    throw new Error("the site doesn't let its pages be in others' frames");
  }
  progress(`Opening page ${final}...`);
  const type = (res.header("content-type") ?? "text/html").toLowerCase();
  const t1 = now();
  const bytes = await readAll(
    res.body,
    type.startsWith("image/") ? MAX_PICTURE : MAX_PAGE,
    dl,
  );
  const t2 = now();
  let html: string;
  if (type.startsWith("image/"))
    html = `<html><head><title>${escapeHtml(final.replace(/^.*\//, "") || final)}</title></head><body><img src="${escapeHtml(final)}"></body></html>`;
  else if (type.includes("html") || type.includes("xml"))
    html = decodeText(bytes, charsetOf(type, bytes));
  else if (type.startsWith("text/") || !bytes.subarray(0, 1024).includes(0))
    html = `<html><body><pre>${escapeHtml(decodeText(bytes, charsetOf(type, bytes)))}</pre></body></html>`;
  else
    html = `<html><body><p>Internet Explorer can't show this file (${escapeHtml(type)}, ${bytes.length} bytes).</p></body></html>`;
  const t3 = now();
  const doc = await makePage(
    html,
    type.includes("html"),
    final,
    final,
    originOf(res.url),
    dl,
    frame?.sandbox ?? null,
    above,
  );
  // Kept apart from other sites' pages and what they don't lend (as browsers have it, on what's secure): it may share memory.
  const says = (h: string) => (res.header(h) ?? "").trim().toLowerCase();
  doc.isolated =
    frame === null &&
    (res.url.scheme === "https" || /^(localhost|127\.0\.0\.1)$/.test(host)) &&
    /^same-origin\s*(;|$)/.test(says("cross-origin-opener-policy")) &&
    /^(require-corp|credentialless)\b/.test(
      says("cross-origin-embedder-policy"),
    );
  note(
    `load ${final}: ${bytes.length} bytes; reply ${round(t1 - t0)} ms, body ${round(t2 - t1)} ms, decode ${round(t3 - t2)} ms, parse5 and style sheets ${round(now() - t3)} ms (${doc.sheets.rules.length} rules)`,
  );
  return doc;
}

/** The frame a page is for: the origins of the pages it's in, from the one with the frame up, and its sandbox. */
export type FrameOf = { above: string[]; sandbox: Set<string> | null };

/** Whether the page in `res` lets itself be in a frame of `above`'s: X-Frame-Options, or its policy's frame-ancestors, which goes before it. */
export function mayFrame(res: HttpResponse, above: string[]): boolean {
  const own = originOf(res.url);
  const policy = (res.header("content-security-policy") ?? "")
    .split(/[;,]/)
    .map((d) => d.trim().split(/\s+/))
    .find((d) => d[0].toLowerCase() === "frame-ancestors");
  if (policy !== undefined)
    return above.every((a) =>
      policy.slice(1).some((s) => sourceMatches(s.toLowerCase(), a, own)),
    );
  const option = (res.header("x-frame-options") ?? "").trim().toLowerCase();
  if (/^deny\b/.test(option)) return false;
  return !/^sameorigin\b/.test(option) || above.every((a) => a === own);
}
function sourceMatches(source: string, origin: string, own: string): boolean {
  if (source === "'self'") return origin === own;
  const o = /^(https?):\/\/(.*?)(?::(\d+))?$/.exec(origin);
  if (o === null) return false;
  if (source === "*") return true;
  if (/^https?:$/.test(source)) return source === `${o[1]}:`;
  const s = /^(?:(https?):\/\/)?(\*\.)?([^:/*]+)(?::(\d+|\*))?\/?$/.exec(
    source,
  );
  if (s === null) return false;
  if (
    s[1] !== undefined &&
    s[1] !== o[1] &&
    !(s[1] === "http" && o[1] === "https")
  )
    return false;
  if (s[2] === undefined ? o[2] !== s[3] : !o[2].endsWith(`.${s[3]}`))
    return false;
  return s[4] === "*" || s[4] === o[3];
}

/** A page of its text: `html` says whether scripts in it can be run; `base` is what its links are against unless it says. */
export async function makePage(
  html: string,
  isHtml: boolean,
  url: string,
  base: string,
  origin: string,
  dl: Download,
  sandbox: Set<string> | null,
  above: string[],
): Promise<HtmlDoc> {
  // Scripts, or handlers in attributes: the page is as they make it.
  const scripted =
    scriptsRun() &&
    isHtml &&
    (sandbox === null || sandbox.has("allow-scripts")) &&
    /<script\b|\son[a-z]+\s*=|javascript:/i.test(html);
  // (Where they aren't run, what <noscript> holds is the page's.)
  const document = parse(html, { scriptingEnabled: scripted });
  if (scripted) dropNoscript(document);
  const titleEl = findElement(document, "title");
  const title =
    titleEl === null ? "" : textOf(titleEl).replace(/\s+/g, " ").trim();
  const against = baseOf(document, base);
  const texts = new Map<string, string | null>();
  const mine =
    sandbox !== null && !sandbox.has("allow-same-origin") ? "null" : origin;
  const { sheets, sources } = await loadSheets(document, against, dl, texts, {
    from: mine,
    above,
  });
  return {
    url,
    title: title === "" ? url : title,
    document,
    sheets,
    base: against,
    fallback: base,
    origin: mine,
    above,
    sandbox,
    frames: new Map(),
    source: scripted ? html : null,
    sources,
    texts,
  };
}

/** What `document`, from `url`, has its links against: its <base>'s, or its own address. */
export function baseOf(
  document: DefaultTreeAdapterTypes.Document,
  url: string,
): string {
  const el = findElement(document, "base");
  const href = el?.attrs.find((a) => a.name === "href")?.value;
  if (href === undefined) return url;
  try {
    return formatUrl(resolveUrl(parseUrl(url), href.trim()));
  } catch {
    return url;
  }
}

/** Where scripts are run, <noscript>s hold nothing. */
function dropNoscript(n: DefaultTreeAdapterTypes.ParentNode): void {
  for (const c of n.childNodes) {
    if (!("tagName" in c)) continue;
    if (c.tagName === "noscript") c.childNodes = [];
    else dropNoscript(c);
  }
}

/** Gets a style sheet's text (null if there's no getting it). */
async function getSheet(
  url: string,
  dl: Download,
  who: Asker,
): Promise<string | null> {
  try {
    const opts = {
      headers: HEADERS,
      insecure: true,
      timeout: 15000,
      onSocket: (s: TcpSocket) => dl.watch(s),
    };
    const res = await askFor(url, opts, who);
    if (res.status !== 200) {
      res.close();
      return null;
    }
    const bytes = await readAll(res.body, MAX_SHEET, dl);
    const type = res.header("content-type");
    const fromType =
      type === null ? null : /charset\s*=\s*["']?([\w.:-]+)/i.exec(type);
    let head = "";
    for (let i = 0; i < Math.min(bytes.length, 64); i++)
      head += String.fromCharCode(bytes[i]);
    const fromRule = /^@charset\s+"([^"]+)"/.exec(head);
    return decodeText(bytes, fromType?.[1] ?? fromRule?.[1] ?? "utf-8").replace(
      /^\ufeff/,
      "",
    );
  } catch {
    if (dl.stopped) throw new Stopped();
    return null;
  }
}

/** The addresses a sheet's @imports name, made absolute against the sheet's. */
function importsOf(text: string, base: string): string[] {
  const out: string[] = [];
  const re = /@import\s+(?:url\(\s*(["']?)(.*?)\1\s*\)|(["'])(.*?)\3)/gi;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const url = resolveRef(base, m[2] ?? m[4] ?? "");
    if (url !== null) out.push(url);
  }
  return out;
}

/** The page's style sheets: <style> and <link rel=stylesheet> in the page's order, and their @imports (a few levels of them), got all at once, but for those in `texts`. */
export async function loadSheets(
  document: DefaultTreeAdapterTypes.Document,
  base: string,
  dl: Download,
  texts: Map<string, string | null>,
  who: Asker,
): Promise<{ sheets: StyleSheets; sources: SheetSource[] }> {
  const t0 = now();
  type Source = {
    text: string | null;
    url: string;
    media: string;
    /** The shadow tree's it's in. */
    scope: Element | null;
  };
  const sources: Source[] = [];
  const walk = (n: DefaultTreeAdapterTypes.ParentNode) => {
    for (const c of n.childNodes) {
      if (!("tagName" in c)) continue;
      const media = c.attrs.find((a) => a.name === "media")?.value ?? "";
      if (c.tagName === "style")
        sources.push({ text: textOf(c), url: base, media, scope: scopeOf(c) });
      else if (c.tagName === "link") {
        const rel = (c.attrs.find((a) => a.name === "rel")?.value ?? "")
          .toLowerCase()
          .split(/\s+/);
        const href = c.attrs.find((a) => a.name === "href")?.value ?? null;
        const url = href === null ? null : resolveRef(base, href);
        // Alternate style sheets aren't used unless chosen; ones only for print aren't fetched.
        if (
          rel.includes("stylesheet") &&
          !rel.includes("alternate") &&
          url !== null &&
          (media.includes("(") || mediaMatches(media, { width: 800 }))
        )
          sources.push({ text: null, url, media, scope: scopeOf(c) });
      }
      if (c.tagName !== "template" && c.tagName !== "svg") walk(c);
    }
  };
  walk(document);
  // What's fetched is kept by address (a sheet a page names twice is got once).
  const fetchAll = async (urls: string[]) => {
    const todo = [...new Set(urls)]
      .filter((u) => !texts.has(u))
      .slice(0, Math.max(0, MAX_SHEETS - texts.size));
    const got = await Promise.all(todo.map((u) => getSheet(u, dl, who)));
    todo.forEach((u, i) => texts.set(u, got[i]));
    return todo;
  };
  await fetchAll(sources.flatMap((s) => (s.text === null ? [s.url] : [])));
  let from: { text: string | null; url: string }[] = sources.map((s) => ({
    text: s.text ?? texts.get(s.url) ?? null,
    url: s.url,
  }));
  for (let depth = 0; depth < 4 && from.length > 0; depth++) {
    const done = await fetchAll(
      from.flatMap((s) => (s.text === null ? [] : importsOf(s.text, s.url))),
    );
    from = done.map((u) => ({ text: texts.get(u) ?? null, url: u }));
  }
  if (dl.stopped) throw new Stopped();
  const tp = now();
  const sheets = new StyleSheets();
  const imported = (href: string, sheetBase: string) => {
    const url = resolveRef(sheetBase, href);
    const text = url === null ? null : (texts.get(url) ?? null);
    return url === null || text === null ? null : { text, url };
  };
  const used: SheetSource[] = [];
  for (const s of sources) {
    const text = s.text ?? texts.get(s.url) ?? null;
    if (text === null) continue;
    const media = s.media.trim() === "" ? [] : [s.media];
    const host = worldId(s.scope);
    used.push({ text, url: s.url, media, ...(host === null ? {} : { host }) });
    sheets.scope = s.scope;
    sheets.add(text, s.url, media, imported);
  }
  let size = 0;
  for (const t of texts.values()) size += t?.length ?? 0;
  for (const s of sources) size += s.text?.length ?? 0;
  note(
    `style sheets: ${sources.length} (${texts.size} fetched), ${size} chars; fetched in ${round(tp - t0)} ms, parsed in ${round(now() - tp)} ms`,
  );
  return { sheets, sources: used };
}

/** Link or picture address `ref` on a page at `base`, made absolute; null for one IE won't go to (javascript:, mailto:, ...). */
export function resolveRef(base: string, ref: string): string | null {
  const r = ref.trim();
  if (r === "" || r.startsWith("#"))
    return r === "" ? null : base.replace(/#.*$/, "") + r;
  // A picture in the address itself is that.
  if (/^data:image\//i.test(r)) return r;
  if (/^[a-z][a-z0-9+.-]*:/i.test(r) && !/^https?:/i.test(r)) return null;
  const hash = r.indexOf("#");
  const path = hash >= 0 ? r.slice(0, hash) : r;
  const frag = hash >= 0 ? r.slice(hash) : "";
  try {
    return (
      formatUrl(
        resolveUrl(parseUrl(base), path === "" ? parseUrl(base).path : path),
      ) + frag
    );
  } catch {
    return null;
  }
}

/** Gets and decodes a picture. */
export async function loadPicture(
  url: string,
  dl: Download,
  who: Asker,
): Promise<Surface> {
  const t0 = now();
  if (/^data:/i.test(url)) return readImage(dataBytes(url));
  const opts = {
    headers: HEADERS,
    insecure: true,
    timeout: 20000,
    onSocket: (s: TcpSocket) => dl.watch(s),
  };
  const res = await askFor(url, opts, who);
  if (res.status !== 200) {
    res.close();
    throw new Error(`HTTP ${res.status}`);
  }
  const bytes = await readAll(res.body, MAX_PICTURE, dl);
  const t1 = now();
  const s = await readImage(bytes);
  note(
    `picture ${url}: ${bytes.length} bytes, ${s.width}x${s.height}; got in ${round(t1 - t0)} ms, decoded in ${round(now() - t1)} ms`,
  );
  return s;
}

/** A data: URL's bytes: base64, or percent-encoded (what isn't is taken as UTF-8 text). */
function dataBytes(url: string): Uint8Array {
  const comma = url.indexOf(",");
  if (comma < 0) throw new Error("bad data: URL");
  const head = url.slice(5, comma).toLowerCase();
  const body = url.slice(comma + 1);
  if (head.split(";").includes("base64")) {
    const A =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const clean = body
      .replace(/%2b/gi, "+")
      .replace(/%2f/gi, "/")
      .replace(/%3d/gi, "=")
      .replace(/[^A-Za-z0-9+/]/g, "");
    const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
    let n = 0;
    let acc = 0;
    let bits = 0;
    for (let i = 0; i < clean.length; i++) {
      acc = (acc << 6) | A.indexOf(clean[i]);
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[n++] = (acc >> bits) & 0xff;
      }
    }
    return out.subarray(0, n);
  }
  // Percent escapes are bytes; the rest is text.
  const bytes: number[] = [];
  const text = new TextEncoder();
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "%" && /^[0-9a-f]{2}$/i.test(body.slice(i + 1, i + 3))) {
      bytes.push(parseInt(body.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const cp = body.codePointAt(i) as number;
      if (cp > 0xffff) i++;
      for (const b of text.encode(String.fromCodePoint(cp))) bytes.push(b);
    }
  }
  return new Uint8Array(bytes);
}
