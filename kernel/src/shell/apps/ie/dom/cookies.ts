// document.cookie. IE keeps the cookies (../html/jar), and says here what of
// them the page can see; what the page sets is seen at once, and is as IE
// has it once that's heard what it was set to.
import { readCookie } from "../html/jar";
import type { Asker, Cookie, Url } from "../html/jar";

let seen = "";
/** What was set and IE hasn't answered yet (null: what can't be). */
let set: (Cookie | null)[] = [];

export const cookieHost = {
  /** Tells IE of what was set. */
  put: (_text: string): void => {},
  /** Where the page is, as cookies go by it, and who it is (null: nobody's, which has none). */
  page: null as { at: Url; who: Asker } | null,
};

/** What IE says there is, having heard the first `heard` of what was set. */
export function cookiesAre(text: string, heard: number): void {
  seen = text;
  set = set.slice(heard);
}

function check(): { at: Url; who: Asker } {
  const { page } = cookieHost;
  if (page === null)
    throw new DOMException("The page is sandboxed.", "SecurityError");
  return page;
}

export function getCookies(): string {
  check();
  if (set.length === 0) return seen;
  const l = new Map<string, string>();
  if (seen !== "")
    for (const p of seen.split("; ")) {
      const at = p.indexOf("=");
      l.set(at < 0 ? "" : p.slice(0, at), p.slice(at + 1));
    }
  for (const c of set) {
    if (c === null) continue;
    if (c.expires !== null && c.expires <= Date.now()) l.delete(c.name);
    else l.set(c.name, c.value);
  }
  return [...l].map(([k, v]) => (k === "" ? v : `${k}=${v}`)).join("; ");
}

export function setCookie(v: unknown): void {
  const { at, who } = check();
  const text = String(v);
  // (More than any can be: nothing.)
  if (text.length > 16384) return;
  set.push(readCookie(text, at, who, true));
  cookieHost.put(text);
}
