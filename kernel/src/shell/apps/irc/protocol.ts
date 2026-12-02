// IRC's wire format (RFC 1459, 2812): a line's prefix, command and
// parameters; names compared as the server says (rfc1459 casemapping:
// []\~ are {}|^'s capitals); CTCP's \x01-quoted requests; and mIRC's
// formatting codes (^B bold, ^K colors, ^U underline, ^R reverse, ^O plain)
// as runs to draw.

export type Message = {
  /** nick!user@host, or a server's name ("" if none). */
  prefix: string;
  nick: string;
  /** user@host, "" for a server. */
  address: string;
  command: string;
  params: string[];
};

export function parseLine(line: string): Message | null {
  let i = 0;
  let prefix = "";
  // IRCv3 tags (@a=b;c ...) aren't asked for; skip them if a server sends any.
  if (line.startsWith("@")) {
    const sp = line.indexOf(" ");
    if (sp < 0) return null;
    i = sp + 1;
    while (line[i] === " ") i++;
  }
  if (line[i] === ":") {
    const sp = line.indexOf(" ", i);
    if (sp < 0) return null;
    prefix = line.slice(i + 1, sp);
    i = sp + 1;
  }
  const params: string[] = [];
  let command = "";
  while (i < line.length) {
    while (line[i] === " ") i++;
    if (i >= line.length) break;
    if (command !== "" && line[i] === ":") {
      params.push(line.slice(i + 1));
      break;
    }
    let sp = line.indexOf(" ", i);
    if (sp < 0) sp = line.length;
    const word = line.slice(i, sp);
    if (command === "") command = word.toUpperCase();
    else params.push(word);
    i = sp;
  }
  if (command === "") return null;
  const bang = prefix.indexOf("!");
  const nick =
    bang >= 0
      ? prefix.slice(0, bang)
      : prefix.includes(".") && !prefix.includes("@")
        ? prefix
        : prefix.split("@")[0];
  const address = bang >= 0 ? prefix.slice(bang + 1) : "";
  return { prefix, nick, address, command, params };
}

/** IRC's lowercase (rfc1459). */
export function lc(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 65 && c <= 90) out += String.fromCharCode(c + 32);
    else if (c === 91) out += "{";
    else if (c === 93) out += "}";
    else if (c === 92) out += "|";
    else if (c === 126) out += "^";
    else out += s[i];
  }
  return out;
}

export const sameName = (a: string, b: string): boolean => lc(a) === lc(b);

/** Whether a name is a channel's (by the prefixes the server allows). */
export const isChannel = (s: string, types = "#&+!"): boolean =>
  s.length > 1 && types.includes(s[0]);

// ---- bytes on the wire

const utf8 = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/** A line's bytes as text: UTF-8 if it is, else as Latin-1 (what mIRC's time sent). */
export function decodeLine(b: Uint8Array): string {
  try {
    return utf8.decode(b);
  } catch {
    let s = "";
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
    return s;
  }
}
export const encodeLine = (s: string): Uint8Array => encoder.encode(s);

// ---- CTCP

export const CTCP = "\x01";
export function ctcpOf(text: string): { cmd: string; args: string } | null {
  if (text.length < 2 || text[0] !== CTCP) return null;
  const body = text.slice(1, text.endsWith(CTCP) ? -1 : undefined);
  const sp = body.indexOf(" ");
  return sp < 0
    ? { cmd: body.toUpperCase(), args: "" }
    : { cmd: body.slice(0, sp).toUpperCase(), args: body.slice(sp + 1) };
}

// ---- modes

/**
 * A mode change's parts: each sign and letter, with the parameter it takes
 * (`withArg`: letters that always take one; `setArg`: only when set).
 */
export function splitModes(
  modes: string,
  args: string[],
  withArg: string,
  setArg: string,
): { on: boolean; mode: string; arg: string | null }[] {
  const out: { on: boolean; mode: string; arg: string | null }[] = [];
  let on = true;
  let a = 0;
  for (const m of modes) {
    if (m === "+" || m === "-") on = m === "+";
    else {
      const takes = withArg.includes(m) || (on && setArg.includes(m));
      out.push({ on, mode: m, arg: takes ? (args[a++] ?? null) : null });
    }
  }
  return out;
}

// ---- mIRC's colors and formatting codes

/** mIRC's 16 colors. */
export const PALETTE = [
  0xffffff, 0x000000, 0x00007f, 0x009300, 0xff0000, 0x7f0000, 0x9c009c,
  0xfc7f00, 0xffff00, 0x00fc00, 0x009393, 0x00ffff, 0x0000fc, 0xff00ff,
  0x7f7f7f, 0xd2d2d2,
];

export type Run = {
  text: string;
  fg: number;
  bg: number;
  bold: boolean;
  underline: boolean;
};

export const BOLD = "\x02";
export const COLOR = "\x03";
export const PLAIN = "\x0f";
export const REVERSE = "\x16";
export const UNDERLINE = "\x1f";

const digit = (c: string | undefined) =>
  c !== undefined && c >= "0" && c <= "9";

/**
 * Text with formatting codes as runs (colors as palette indices, -1: the
 * line's own). Codes don't show; what's left is what's drawn.
 */
export function runsOf(text: string, fg: number, bg = -1): Run[] {
  const runs: Run[] = [];
  let st = { fg, bg, bold: false, underline: false, reverse: false };
  let buf = "";
  const flush = () => {
    if (buf === "") return;
    const f = st.reverse ? (st.bg < 0 ? 0 : st.bg) : st.fg;
    const b = st.reverse ? st.fg : st.bg;
    runs.push({
      text: buf,
      fg: f,
      bg: b,
      bold: st.bold,
      underline: st.underline,
    });
    buf = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === BOLD || c === UNDERLINE || c === REVERSE || c === PLAIN) {
      flush();
      if (c === BOLD) st.bold = !st.bold;
      else if (c === UNDERLINE) st.underline = !st.underline;
      else if (c === REVERSE) st.reverse = !st.reverse;
      else st = { fg, bg, bold: false, underline: false, reverse: false };
    } else if (c === COLOR) {
      flush();
      let j = i + 1;
      let f = "";
      if (digit(text[j])) {
        f = text[j++];
        if (digit(text[j])) f += text[j++];
      }
      let b = "";
      if (f !== "" && text[j] === "," && digit(text[j + 1])) {
        j++;
        b = text[j++];
        if (digit(text[j])) b += text[j++];
      }
      if (f === "") {
        st.fg = fg;
        st.bg = bg;
      } else {
        st.fg = Number(f) % 16;
        if (b !== "") st.bg = Number(b) % 16;
      }
      i = j - 1;
    } else if (c === "\x07" || c === "\x01") {
      // A bell, or what's left of a CTCP's quoting: not shown.
    } else buf += c === "\t" ? " " : c;
  }
  flush();
  return runs;
}

/** Text without its formatting codes. */
export function strip(text: string): string {
  let s = "";
  for (const r of runsOf(text, 1)) s += r.text;
  return s;
}

// ---- time, as mIRC wrote it

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const two = (n: number) => String(n).padStart(2, "0");

/** "Mon Dec 01 12:34:56" (ctime's, without the year, as mIRC's topic "set by" lines). */
export function ctime(ms: number, year = false): string {
  const d = new Date(ms);
  const s = `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
  return year ? `${s} ${d.getUTCFullYear()}` : s;
}
export function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}
export function hhmmss(ms: number): string {
  const d = new Date(ms);
  return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
}
export function dmy(ms: number): string {
  const d = new Date(ms);
  return `${two(d.getUTCDate())}/${two(d.getUTCMonth() + 1)}/${d.getUTCFullYear() % 100 < 10 ? "0" : ""}${d.getUTCFullYear() % 100}`;
}
/** "5mins 3secs", as idle times were said. */
export function duration(secs: number): string {
  const parts: string[] = [];
  const w = Math.floor(secs / 604800);
  const d = Math.floor((secs % 604800) / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  if (w) parts.push(`${w}wk${w === 1 ? "" : "s"}`);
  if (d) parts.push(`${d}day${d === 1 ? "" : "s"}`);
  if (h) parts.push(`${h}hr${h === 1 ? "" : "s"}`);
  if (m) parts.push(`${m}min${m === 1 ? "" : "s"}`);
  if (s || parts.length === 0) parts.push(`${s}sec${s === 1 ? "" : "s"}`);
  return parts.join(" ");
}

/** A wildcard mask (* and ?) as a test, case as IRC has it. */
export function wildcard(mask: string): (s: string) => boolean {
  let re = "^";
  for (const c of lc(mask))
    re +=
      c === "*"
        ? ".*"
        : c === "?"
          ? "."
          : /[\\^$.|+()[\]{}]/.test(c)
            ? `\\${c}`
            : c;
  const r = new RegExp(`${re}$`);
  return (s: string) => r.test(lc(s));
}
