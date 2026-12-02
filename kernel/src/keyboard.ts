// Keyboard layouts: what keys type. Keys are named as KeyboardEvent.code
// names them, where they are on the keyboard. US's layout is built in; the
// others are files (/usr/share/tsos/keyboard/ID.json, and anybody's own in
// ~/.config/tsos/keyboard/: shell/layouts.ts reads them), each a JSON
// object like this:
//
//   { "name": "Finnish", "short": "FI",
//     "keys": { "Digit2": ["2", "\"", "@"], "Equal": [{ "dead": "´" }, { "dead": "`" }], ... },
//     "compose": { "'c": "ç" } }
//
// `keys` has what a key types with nothing held, with Shift, with AltGr
// (the right Alt) and with AltGr and Shift: a character, a dead key, or null
// for nothing; a key with only one types it with Shift too. Keys a layout
// doesn't have are US's. Caps Lock shifts the keys whose shifted character
// is their own in upper case. A dead key puts its accent on the next
// character, if Unicode has the two as one (or `compose` says what they
// are); else both are typed. A layout with anything on AltGr's levels has
// AltGr, and then the right Alt isn't Alt.

/** What a key types at one of its levels. */
export type Level = string | { dead: string } | null;

export type Layout = {
  id: string;
  name: string;
  /** Its name in short, for the taskbar ("FI"). */
  short: string;
  /** Levels by KeyboardEvent.code: plain, Shift, AltGr, AltGr+Shift. */
  keys: Record<string, Level[]>;
  /** A dead key's character and the next one, to what they type, where that isn't what Unicode composes. */
  compose: Record<string, string>;
  /** Whether the right Alt is AltGr. */
  altGr: boolean;
};

/** Layouts' names and short names, for choosing among them. */
export type LayoutInfo = Pick<Layout, "id" | "name" | "short">;

const US_KEYS: Record<string, Level[]> = {
  Backquote: ["`", "~"],
  Minus: ["-", "_"],
  Equal: ["=", "+"],
  BracketLeft: ["[", "{"],
  BracketRight: ["]", "}"],
  Backslash: ["\\", "|"],
  Semicolon: [";", ":"],
  Quote: ["'", '"'],
  Comma: [",", "<"],
  Period: [".", ">"],
  Slash: ["/", "?"],
  Space: [" ", " "],
  IntlBackslash: ["\\", "|"],
  Digit1: ["1", "!"],
  Digit2: ["2", "@"],
  Digit3: ["3", "#"],
  Digit4: ["4", "$"],
  Digit5: ["5", "%"],
  Digit6: ["6", "^"],
  Digit7: ["7", "&"],
  Digit8: ["8", "*"],
  Digit9: ["9", "("],
  Digit0: ["0", ")"],
  NumpadDivide: ["/", "/"],
  NumpadMultiply: ["*", "*"],
  NumpadSubtract: ["-", "-"],
  NumpadAdd: ["+", "+"],
  NumpadDecimal: [".", "."],
};
for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ")
  US_KEYS[`Key${c}`] = [c.toLowerCase(), c];

export const US: Layout = {
  id: "us",
  name: "English (US)",
  short: "US",
  keys: US_KEYS,
  compose: {},
  altGr: false,
};

/** What the keypad's keys are with Num Lock off. */
export const NUMPAD_NAV: Record<string, string> = {
  Numpad0: "Insert",
  Numpad1: "End",
  Numpad2: "ArrowDown",
  Numpad3: "PageDown",
  Numpad4: "ArrowLeft",
  Numpad5: "Clear",
  Numpad6: "ArrowRight",
  Numpad7: "Home",
  Numpad8: "ArrowUp",
  Numpad9: "PageUp",
  NumpadDecimal: "Delete",
};

/** A held key repeats after so many ms, every so many (PS/2's default typematic; Windows' are close). */
export const REPEAT_DELAY = 500;
export const REPEAT_EVERY = 92;

/** Dead keys' accents, and the combining marks they put on characters. */
export const DEAD: Record<string, string> = {
  "´": "\u0301",
  "'": "\u0301",
  "`": "\u0300",
  "^": "\u0302",
  "~": "\u0303",
  "¨": "\u0308",
  '"': "\u0308",
  "°": "\u030a",
  "¸": "\u0327",
  ˇ: "\u030c",
  "˘": "\u0306",
  "˛": "\u0328",
  "˙": "\u0307",
  "˝": "\u030b",
  "¯": "\u0304",
};

// ------------------------------------------------------------ files

/** How big a layout's file may be (bytes), and how many keys and compositions it may have. */
export const LAYOUT_FILE_MAX = 1 << 16;
const COMPOSE_MAX = 512;

const oneCharacter = (s: unknown): s is string =>
  typeof s === "string" &&
  s.length > 0 &&
  [...s].length === 1 &&
  s >= " " &&
  s !== "\x7f";

function level(v: unknown, where: string): Level {
  if (v === null || oneCharacter(v)) return v;
  if (typeof v === "object" && !Array.isArray(v)) {
    const dead = (v as { dead?: unknown }).dead;
    if (typeof dead === "string" && DEAD[dead] !== undefined) return { dead };
    throw new Error(
      `${where}: dead keys are one of ${Object.keys(DEAD).join(" ")}`,
    );
  }
  throw new Error(`${where}: not a character, a dead key or null`);
}

/** A layout file's text as a layout (US's keys where it has none), or an error saying what's wrong with it. */
export function parseLayout(id: string, text: string): Layout {
  const f: unknown = JSON.parse(text);
  if (typeof f !== "object" || f === null || Array.isArray(f))
    throw new Error("not a JSON object");
  const { name, short, keys, compose } = f as Record<string, unknown>;
  if (typeof name !== "string" || name.length === 0 || name.length > 64)
    throw new Error("no name (a string of 1 to 64 characters)");
  if (typeof short !== "string" || short.length === 0 || short.length > 4)
    throw new Error("no short name (a string of 1 to 4 characters)");
  if (typeof keys !== "object" || keys === null || Array.isArray(keys))
    throw new Error("no keys (an object)");
  const out: Record<string, Level[]> = { ...US_KEYS };
  let altGr = false;
  for (const [code, levels] of Object.entries(keys)) {
    if (US_KEYS[code] === undefined)
      throw new Error(`${code}: not a key that types something`);
    if (!Array.isArray(levels) || levels.length === 0 || levels.length > 4)
      throw new Error(`${code}: not a list of 1 to 4 levels`);
    const l = levels.map((v, i) => level(v, `${code}[${i}]`));
    if (l.length > 2 && l.slice(2).some((v) => v !== null)) altGr = true;
    out[code] = l;
  }
  const comp: Record<string, string> = {};
  if (compose !== undefined) {
    if (
      typeof compose !== "object" ||
      compose === null ||
      Array.isArray(compose)
    )
      throw new Error("compose: not an object");
    const entries = Object.entries(compose);
    if (entries.length > COMPOSE_MAX)
      throw new Error(`compose: more than ${COMPOSE_MAX}`);
    for (const [from, to] of entries) {
      const pair = [...from];
      if (
        pair.length !== 2 ||
        DEAD[pair[0]] === undefined ||
        !oneCharacter(pair[1]) ||
        !oneCharacter(to)
      )
        throw new Error(
          `compose: ${from}: not a dead key's accent and a character, to a character`,
        );
      comp[from] = to;
    }
  }
  return { id, name, short, keys: out, compose: comp, altGr };
}

/** A layout file's text, as the stock ones are written: a key a line. */
export function layoutText(l: {
  name: string;
  short: string;
  keys: Record<string, Level[]>;
  compose?: Record<string, string>;
}): string {
  const level = (v: Level): string =>
    v !== null && typeof v === "object"
      ? `{ "dead": ${JSON.stringify(v.dead)} }`
      : JSON.stringify(v);
  const keys = Object.entries(l.keys).map(
    ([k, v]) => `  ${JSON.stringify(k)}: [${v.map(level).join(", ")}]`,
  );
  const compose =
    l.compose === undefined
      ? ""
      : `,\n "compose": { ${Object.entries(l.compose)
          .map(([a, b]) => `${JSON.stringify(a)}: ${JSON.stringify(b)}`)
          .join(", ")} }`;
  return `{\n "name": ${JSON.stringify(l.name)},\n "short": ${JSON.stringify(l.short)},\n "keys": {\n${keys.join(",\n")}\n }${compose}\n}\n`;
}

// ------------------------------------------------------------ typing

/** Whether Caps Lock shifts the two levels from `i` (a letter's lower and upper case). */
export function capital(levels: Level[], i: number): boolean {
  const [a, b] = [levels[i], levels[i + 1]];
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    a !== b &&
    a.toUpperCase() === b &&
    b.toLowerCase() === a
  );
}

/** What a key types with these held (undefined: it isn't one that types). */
export function levelOf(
  l: Layout,
  code: string,
  shift: boolean,
  altGr: boolean,
  capsLock: boolean,
): Level | undefined {
  const levels = l.keys[code];
  if (levels === undefined) return undefined;
  if (levels.length === 1 && !altGr) return levels[0];
  const base = altGr && l.altGr ? 2 : 0;
  const up = capsLock && capital(levels, base) ? !shift : shift;
  return levels[base + (up ? 1 : 0)] ?? null;
}

/** What a dead key's accent and the character after it type: one character, or both. */
export function compose(l: Layout, dead: string, c: string): string {
  const own = l.compose[dead + c];
  if (own !== undefined) return own;
  if (c === " " || c === dead) return dead;
  const one = (c + DEAD[dead]).normalize("NFC");
  return [...one].length === 1 ? one : dead + c;
}

// ------------------------------------------------------------ the one in use

let current: Layout = US;
const listeners = new Set<(l: Layout) => void>();

/** The layout keys are typed with. */
export const currentLayout = (): Layout => current;

export function setLayout(l: Layout): void {
  if (l === current) return;
  current = l;
  for (const f of listeners) f(l);
}

/** `f` hears of each change of layout. */
export function onLayout(f: (l: Layout) => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}
