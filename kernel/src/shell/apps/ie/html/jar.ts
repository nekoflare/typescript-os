// Cookies (RFC 6265, and what browsers have made of it since: 6265bis).
// What a site gives is kept here, and sent back to that site alone, by
// whoever asks for something of it: a request says who that is (Asker), as
// it's what SameSite goes by, and as what a site keeps while it's in
// another's page (a frame of its, a picture) is kept apart for each site
// it's in, so that nobody's followed from one to the next. Which hosts are
// one site is the Public Suffix List's to say (tldts).
import { getDomain, getPublicSuffix } from "tldts";

/** An address, taken apart (as http.ts does). */
export type Url = { scheme: string; host: string; port: number; path: string };

/**
 * Who asks for something: `from`, the origin of the page that does (null:
 * whoever's at the window, who typed it), and `above`, those of the pages
 * that's in, the outermost last. `nav`: it's to be a page itself, in a
 * frame in `above`'s, or in the window where there's none.
 */
export type Asker = { from: string | null; above: string[]; nav?: boolean };

export type Cookie = {
  name: string;
  value: string;
  domain: string;
  /** For that host alone, not those under it. */
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: "none" | "lax" | "strict";
  /** When it's over (ms); null: with the session. */
  expires: number | null;
  created: number;
  used: number;
  /** The site it's kept apart for ("": it was the site's own page). */
  within: string;
};

const NAME_VALUE_MAX = 4096;
const ATTRIBUTE_MAX = 1024;
const SITE_MAX = 180;
const COOKIES_MAX = 3000;
/** The longest one's kept: 400 days. */
const AGE_MAX = 400 * 86400_000;
/** The most that's saved, in characters. */
export const SAVED_MAX = 1 << 20;

const LISTS = { allowPrivateDomains: true };
/** The site a host is of: its registrable domain, or itself where there's none (an address, "localhost"). */
export const siteOf = (host: string): string => getDomain(host, LISTS) ?? host;

/** An origin's scheme and site ("null", nobody's, is nobody else's). */
function schemefulSite(origin: string): string | null {
  const m = /^(https?):\/\/(\[[^\]]*\]|[^:/]+)/.exec(origin);
  return m === null
    ? null
    : `${m[1]}://${siteOf(m[2].replace(/^\[|\]$/g, ""))}`;
}
const siteOfUrl = (u: Url) => `${u.scheme}://${siteOf(u.host)}`;
const bare = (site: string | null) => site?.replace(/^\w+:\/\//, "") ?? "null";

/** Whether a request for `u` comes from another site's page, or one that's in one's. */
const crossSite = (u: Url, who: Asker): boolean =>
  [who.from, ...who.above].some(
    (o) => o !== null && schemefulSite(o) !== siteOfUrl(u),
  );

/** The site what `u` keeps is kept apart for ("": it's not). */
export function withinOf(u: Url, who: Asker): string {
  const pages = who.nav ? who.above : [who.from ?? "null", ...who.above];
  const own = siteOf(u.host);
  return pages.every((o) => bare(schemefulSite(o)) === own)
    ? ""
    : bare(schemefulSite(pages[pages.length - 1]));
}

const isAddress = (host: string): boolean =>
  host.includes(":") || /^\d+(\.\d+){3}$/.test(host);
const under = (host: string, domain: string): boolean =>
  host === domain || (host.endsWith(`.${domain}`) && !isAddress(host));
const pathMatches = (path: string, of: string): boolean =>
  path === of ||
  (path.startsWith(of) && (of.endsWith("/") || path[of.length] === "/"));
const pathOf = (u: Url): string => u.path.replace(/[?#].*$/s, "");

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
/** A date as cookies have them (RFC 6265 5.1.1), in ms; null if it isn't one. */
export function cookieDate(s: string): number | null {
  let time: number[] | null = null;
  let day = 0;
  let month = -1;
  let year = -1;
  for (const t of s.split(/[\t\x20-\x2f\x3b-\x40\x5b-\x60\x7b-\x7e]+/)) {
    const h = /^(\d{1,2}):(\d{1,2}):(\d{1,2})(\D|$)/.exec(t);
    if (time === null && h !== null) time = [+h[1], +h[2], +h[3]];
    else if (day === 0 && /^\d{1,2}(\D|$)/.test(t)) day = parseInt(t, 10);
    else if (month < 0 && MONTHS.includes(t.slice(0, 3).toLowerCase()))
      month = MONTHS.indexOf(t.slice(0, 3).toLowerCase());
    else if (year < 0 && /^\d{2,4}(\D|$)/.test(t)) year = parseInt(t, 10);
  }
  if (year >= 70 && year <= 99) year += 1900;
  else if (year >= 0 && year <= 69) year += 2000;
  if (time === null || day < 1 || day > 31 || month < 0 || year < 1601)
    return null;
  if (time[0] > 23 || time[1] > 59 || time[2] > 59) return null;
  return Date.UTC(year, month, day, time[0], time[1], time[2]);
}

const keyOf = (c: Cookie): string =>
  [c.within, c.domain, c.hostOnly, c.path, c.name].join("\n");
const textOf = (l: Cookie[]): string =>
  l.map((c) => (c.name === "" ? c.value : `${c.name}=${c.value}`)).join("; ");

/** The cookie a Set-Cookie header (or a `script`, by document.cookie) at `u` gives; null for one it can't. */
export function readCookie(
  text: string,
  u: Url,
  who: Asker,
  script: boolean,
): Cookie | null {
  const c = judge(text, u, who, script);
  return typeof c === "string" ? null : c;
}
/** That, or why it can't be. */
function judge(
  text: string,
  u: Url,
  who: Asker,
  script: boolean,
): Cookie | string {
  // (Tabs are let be.)
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(text)) return "it has control characters";
  const [pair, ...rest] = text.split(";");
  const eq = pair.indexOf("=");
  const name = eq < 0 ? "" : pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (name === "" && value === "") return "it's empty";
  if (name.length + value.length > NAME_VALUE_MAX) return "it's too long";
  const attrs = new Map<string, string>();
  for (const a of rest) {
    const at = a.indexOf("=");
    const v = at < 0 ? "" : a.slice(at + 1).trim();
    // (The last one of a name goes.)
    if (v.length <= ATTRIBUTE_MAX)
      attrs.set((at < 0 ? a : a.slice(0, at)).trim().toLowerCase(), v);
  }
  const now = Date.now();
  let expires: number | null = null;
  const age = attrs.get("max-age") ?? "";
  if (/^-?\d+$/.test(age)) expires = now + Number(age) * 1000;
  else if (attrs.has("expires"))
    expires = cookieDate(attrs.get("expires") as string);
  if (expires !== null) expires = Math.min(expires, now + AGE_MAX);

  let domain = (attrs.get("domain") ?? "").toLowerCase().replace(/^\./, "");
  let hostOnly = domain === "";
  if (!hostOnly) {
    if (!under(u.host, domain)) return `it's for ${domain}`;
    // Not for all of "co.uk", unless it's that host itself.
    if (isAddress(domain) || getPublicSuffix(domain, LISTS) === domain) {
      if (domain !== u.host) return `it's for all of ${domain}`;
      hostOnly = true;
    }
  }
  if (hostOnly) domain = u.host;
  let path = attrs.get("path") ?? "";
  const own = !path.startsWith("/");
  if (own) path = pathOf(u).replace(/\/[^/]*$/, "") || "/";

  const secure = attrs.has("secure");
  const httpOnly = attrs.has("httponly");
  const says = attrs.get("samesite")?.toLowerCase();
  const sameSite = says === "none" || says === "strict" ? says : "lax";
  if (secure && u.scheme !== "https")
    return "it's Secure, and this isn't https";
  if (httpOnly && script) return "a script can't set an HttpOnly one";
  if (sameSite === "none" && !secure)
    return "it's SameSite=None, but not Secure";
  const window = who.nav === true && who.above.length === 0;
  if (sameSite !== "none" && !window && crossSite(u, who))
    return `it's SameSite=${sameSite}, and this is in another site's page`;
  // Names that promise something.
  const promised = (name === "" ? value : name).toLowerCase();
  if (/^__(secure|host)-/.test(promised) && (!secure || name === ""))
    return "it hasn't what its name promises";
  if (promised.startsWith("__host-"))
    if (!hostOnly || attrs.has("domain") || own || path !== "/")
      return "it hasn't what its name promises";

  return {
    ...{ name, value, domain, hostOnly, path, secure, httpOnly, sameSite },
    ...{ expires, created: now, used: now, within: withinOf(u, who) },
  };
}

export class Jar {
  private readonly all = new Map<string, Cookie>();
  /** Told when what's in it changed. */
  readonly heard = new Set<() => void>();
  /** Told which cookie of a site's isn't kept, and why. */
  refused = (_name: string, _host: string, _why: string): void => {};

  /** The Cookie header for a request for `u` ("": none). */
  header(u: Url, who: Asker, method: string): string {
    return textOf(this.matching(u, who, method));
  }
  /** document.cookie, for the page at `u`: what isn't HttpOnly. */
  text(u: Url, who: Asker): string {
    return textOf(this.matching(u, who, "GET").filter((c) => !c.httpOnly));
  }

  private matching(u: Url, who: Asker, method: string): Cookie[] {
    const now = Date.now();
    const cross = crossSite(u, who);
    const within = withinOf(u, who);
    const window = who.nav === true && who.above.length === 0;
    const lax = !cross || (window && /^(GET|HEAD)$/.test(method));
    const path = pathOf(u);
    const l = [...this.all.values()].filter(
      (c) =>
        c.within === within &&
        (c.hostOnly ? u.host === c.domain : under(u.host, c.domain)) &&
        pathMatches(path, c.path) &&
        (!c.secure || u.scheme === "https") &&
        (c.expires === null || c.expires > now) &&
        (c.sameSite === "none" || (c.sameSite === "lax" ? lax : !cross)),
    );
    for (const c of l) c.used = now;
    return l.sort(
      (a, b) => b.path.length - a.path.length || a.created - b.created,
    );
  }

  /** Keeps what an answer from `u` gives (its Set-Cookie headers). */
  take(u: Url, headers: [string, string][], who: Asker): void {
    let some = false;
    for (const [k, v] of headers)
      if (k.toLowerCase() === "set-cookie") some = this.put(v, u, who) || some;
    if (some) this.changed();
  }
  /** Keeps what a script of the page at `u` set document.cookie to. */
  set(text: string, u: Url, who: Asker): void {
    if (this.put(text, u, who, true)) this.changed();
  }

  private put(text: string, u: Url, who: Asker, script = false): boolean {
    const c = judge(text, u, who, script);
    if (typeof c === "string") {
      this.refused(text.split(/[=;]/, 1)[0].trim().slice(0, 100), u.host, c);
      return false;
    }
    const { name, domain, path, secure, expires } = c;
    // What came safely isn't put aside by what didn't.
    if (!secure && u.scheme !== "https")
      for (const o of this.all.values())
        if (
          o.secure &&
          o.name === name &&
          o.within === c.within &&
          (under(o.domain, domain) || under(domain, o.domain)) &&
          pathMatches(path, o.path)
        ) {
          this.refused(name, u.host, "there's a Secure one of that name");
          return false;
        }
    const key = keyOf(c);
    const had = this.all.get(key);
    if (had !== undefined) {
      if (had.httpOnly && script) return false;
      c.created = had.created;
    }
    if (expires !== null && expires <= Date.now()) return this.all.delete(key);
    this.all.set(key, c);
    if (had === undefined) this.trim(c);
    return true;
  }

  /** Too many: what's over goes, then what wasn't used for longest. */
  private trim(added: Cookie): void {
    const drop = (l: Cookie[], max: number): void => {
      if (l.length <= max) return;
      const now = Date.now();
      const over = (c: Cookie) => c.expires !== null && c.expires <= now;
      l.sort((a, b) => Number(over(b)) - Number(over(a)) || a.used - b.used);
      for (const c of l.slice(0, l.length - max)) this.all.delete(keyOf(c));
    };
    const site = siteOf(added.domain);
    drop(
      [...this.all.values()].filter(
        (c) => c.within === added.within && siteOf(c.domain) === site,
      ),
      SITE_MAX,
    );
    drop([...this.all.values()], COOKIES_MAX);
  }

  private changed(): void {
    for (const f of this.heard) f();
  }
  clear(): void {
    this.all.clear();
    this.changed();
  }

  /** What outlives the session, to be saved: the last used where it's too much. */
  save(): unknown[] {
    const now = Date.now();
    let size = 0;
    return [...this.all.values()]
      .filter((c) => c.expires !== null && c.expires > now)
      .sort((a, b) => b.used - a.used)
      .filter((c) => (size += JSON.stringify(c).length + 8) < SAVED_MAX / 4);
  }
  /** Puts back what save() gave (what's wrong in it is left out). */
  load(list: unknown): void {
    this.all.clear();
    for (const x of Array.isArray(list) ? list.slice(0, COOKIES_MAX) : []) {
      const c = x as Cookie | null;
      if (typeof c !== "object" || c === null) continue;
      const texts = [c.name, c.value, c.domain, c.path, c.within];
      if (
        !texts.every(
          (t) => typeof t === "string" && !/[\x00-\x08\x0a-\x1f;]/.test(t),
        )
      )
        continue;
      if (![c.expires, c.created, c.used].every(Number.isFinite)) continue;
      const { name, value, domain, path, within, expires, created, used } = c;
      const put: Cookie = {
        ...{ name, value, domain, path, within, expires, created, used },
        hostOnly: c.hostOnly !== false,
        secure: c.secure !== false,
        httpOnly: c.httpOnly !== false,
        sameSite:
          c.sameSite === "none" || c.sameSite === "lax" ? c.sameSite : "strict",
      };
      this.all.set(keyOf(put), put);
    }
    this.changed();
  }
}

/** Who's logged on's (../cookies.ts). */
export const jar = new Jar();
