// The keyboard, as clients see it: evdev's key codes, and the desktop's layout
// (../keyboard.ts) as an XKB keymap, which they're sent again when it changes.
import { NUMPAD_NAV, capital } from "@/keyboard";
import type { Layout, Level } from "@/keyboard";

/** evdev's codes of the keys, by KeyboardEvent.code. */
export const KEYS: Record<string, number> = {
  Escape: 1,
  Digit1: 2,
  Digit2: 3,
  Digit3: 4,
  Digit4: 5,
  Digit5: 6,
  Digit6: 7,
  Digit7: 8,
  Digit8: 9,
  Digit9: 10,
  Digit0: 11,
  Minus: 12,
  Equal: 13,
  Backspace: 14,
  Tab: 15,
  KeyQ: 16,
  KeyW: 17,
  KeyE: 18,
  KeyR: 19,
  KeyT: 20,
  KeyY: 21,
  KeyU: 22,
  KeyI: 23,
  KeyO: 24,
  KeyP: 25,
  BracketLeft: 26,
  BracketRight: 27,
  Enter: 28,
  ControlLeft: 29,
  KeyA: 30,
  KeyS: 31,
  KeyD: 32,
  KeyF: 33,
  KeyG: 34,
  KeyH: 35,
  KeyJ: 36,
  KeyK: 37,
  KeyL: 38,
  Semicolon: 39,
  Quote: 40,
  Backquote: 41,
  ShiftLeft: 42,
  Backslash: 43,
  KeyZ: 44,
  KeyX: 45,
  KeyC: 46,
  KeyV: 47,
  KeyB: 48,
  KeyN: 49,
  KeyM: 50,
  Comma: 51,
  Period: 52,
  Slash: 53,
  ShiftRight: 54,
  NumpadMultiply: 55,
  AltLeft: 56,
  Space: 57,
  CapsLock: 58,
  F1: 59,
  F2: 60,
  F3: 61,
  F4: 62,
  F5: 63,
  F6: 64,
  F7: 65,
  F8: 66,
  F9: 67,
  F10: 68,
  NumLock: 69,
  ScrollLock: 70,
  Numpad7: 71,
  Numpad8: 72,
  Numpad9: 73,
  NumpadSubtract: 74,
  Numpad4: 75,
  Numpad5: 76,
  Numpad6: 77,
  NumpadAdd: 78,
  Numpad1: 79,
  Numpad2: 80,
  Numpad3: 81,
  Numpad0: 82,
  NumpadDecimal: 83,
  IntlBackslash: 86,
  F11: 87,
  F12: 88,
  NumpadEnter: 96,
  ControlRight: 97,
  NumpadDivide: 98,
  PrintScreen: 99,
  AltRight: 100,
  Home: 102,
  ArrowUp: 103,
  PageUp: 104,
  ArrowLeft: 105,
  ArrowRight: 106,
  End: 107,
  ArrowDown: 108,
  PageDown: 109,
  Insert: 110,
  Delete: 111,
  Pause: 119,
  MetaLeft: 125,
  MetaRight: 126,
  ContextMenu: 127,
};

/** evdev's button codes, by the bits of MouseEvent.buttons. */
export const BUTTONS = [0x110, 0x111, 0x112];

/** The modifiers' bits, in the order XKB has its real ones. */
export const MODS = {
  Shift: 1,
  Lock: 2,
  Control: 4,
  Mod1: 8,
  Mod2: 16,
  Mod4: 64,
  Mod5: 128,
};

/** Keysyms of keys that type nothing, or the control characters they're named after. */
const NAMED: Record<string, string> = {
  Escape: "Escape",
  Backspace: "BackSpace",
  Tab: "Tab",
  Enter: "Return",
  ControlLeft: "Control_L",
  ControlRight: "Control_R",
  ShiftLeft: "Shift_L",
  ShiftRight: "Shift_R",
  AltLeft: "Alt_L",
  AltRight: "Alt_R",
  MetaLeft: "Super_L",
  MetaRight: "Super_R",
  ContextMenu: "Menu",
  CapsLock: "Caps_Lock",
  NumLock: "Num_Lock",
  ScrollLock: "Scroll_Lock",
  PrintScreen: "Print",
  Pause: "Pause",
  Home: "Home",
  End: "End",
  PageUp: "Prior",
  PageDown: "Next",
  Insert: "Insert",
  Delete: "Delete",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  NumpadEnter: "KP_Enter",
  NumpadAdd: "KP_Add",
  NumpadSubtract: "KP_Subtract",
  NumpadMultiply: "KP_Multiply",
  NumpadDivide: "KP_Divide",
};
const KEYPAD: Record<string, string> = {
  Insert: "KP_Insert",
  End: "KP_End",
  ArrowDown: "KP_Down",
  PageDown: "KP_Next",
  ArrowLeft: "KP_Left",
  Clear: "KP_Begin",
  ArrowRight: "KP_Right",
  Home: "KP_Home",
  ArrowUp: "KP_Up",
  PageUp: "KP_Prior",
  Delete: "KP_Delete",
};
/** Dead keys' keysyms, by their accents (../keyboard.ts's DEAD). */
const DEAD_SYMS: Record<string, string> = {
  "´": "dead_acute",
  "'": "dead_acute",
  "`": "dead_grave",
  "^": "dead_circumflex",
  "~": "dead_tilde",
  "¨": "dead_diaeresis",
  '"': "dead_diaeresis",
  "°": "dead_abovering",
  "¸": "dead_cedilla",
  ˇ: "dead_caron",
  "˘": "dead_breve",
  "˛": "dead_ogonek",
  "˙": "dead_abovedot",
  "˝": "dead_doubleacute",
  "¯": "dead_macron",
};
/** A character's keysym: Latin-1's are their code points, the others U+ theirs. */
function keysym(l: Level): string {
  if (l === null) return "NoSymbol";
  if (typeof l === "object") return DEAD_SYMS[l.dead];
  const c = l.codePointAt(0) as number;
  return (c >= 0x20 && c < 0x7f) || (c >= 0xa0 && c <= 0xff)
    ? `0x${c.toString(16)}`
    : `U${c.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** A key's symbols and their type. */
function symbols(layout: Layout, code: string): [string, string[]] {
  if (code === "AltRight" && layout.altGr)
    return ["ONE_LEVEL", ["ISO_Level3_Shift"]];
  const named = NAMED[code];
  if (named !== undefined) return ["ONE_LEVEL", [named]];
  if (code in NUMPAD_NAV) {
    const decimal =
      layout.keys.NumpadDecimal?.[0] === "," ? "KP_Separator" : "KP_Decimal";
    return [
      "KEYPAD",
      [
        KEYPAD[NUMPAD_NAV[code]],
        code === "NumpadDecimal" ? decimal : `KP_${code[6]}`,
      ],
    ];
  }
  if (/^F\d+$/.test(code)) return ["ONE_LEVEL", [code]];
  const levels = layout.keys[code];
  if (levels === undefined) return ["ONE_LEVEL", ["NoSymbol"]];
  if (levels.length === 1) return ["ONE_LEVEL", [keysym(levels[0])]];
  if (levels.length <= 2)
    return [
      capital(levels, 0) ? "ALPHABETIC" : "TWO_LEVEL",
      levels.map(keysym),
    ];
  const four = [0, 1, 2, 3].map((i) => keysym(levels[i] ?? null));
  return [capital(levels, 0) ? "FOUR_LEVEL_ALPHABETIC" : "FOUR_LEVEL", four];
}

/** The whole keymap, of a layout. (XKB's key codes are evdev's, plus 8.) */
export function keymap(layout: Layout): string {
  const keys = Object.entries(KEYS);
  const codes = keys.map(([, n]) => `  <K${n}> = ${n + 8};`).join("\n");
  const syms = keys
    .map(([code, n]) => {
      const [type, s] = symbols(layout, code);
      return `  key <K${n}> { type = "${type}", symbols[Group1] = [ ${s.join(", ")} ] };`;
    })
    .join("\n");
  const modifier = (name: string, ...codes: string[]): string =>
    `  modifier_map ${name} { ${codes.map((c) => `<K${KEYS[c]}>`).join(", ")} };`;
  return `xkb_keymap {
xkb_keycodes "tsos" {
  minimum = 8;
  maximum = 255;
${codes}
  indicator 1 = "Caps Lock";
  indicator 2 = "Num Lock";
  indicator 3 = "Scroll Lock";
};
xkb_types "tsos" {
  virtual_modifiers NumLock, Alt, Super, LevelThree;
  type "ONE_LEVEL" {
    modifiers = none;
    level_name[1] = "Any";
  };
  type "TWO_LEVEL" {
    modifiers = Shift;
    map[Shift] = 2;
    level_name[1] = "Base";
    level_name[2] = "Shift";
  };
  type "ALPHABETIC" {
    modifiers = Shift+Lock;
    map[Shift] = 2;
    map[Lock] = 2;
    level_name[1] = "Base";
    level_name[2] = "Caps";
  };
  type "KEYPAD" {
    modifiers = Shift+NumLock;
    map[Shift] = 2;
    map[NumLock] = 2;
    level_name[1] = "Base";
    level_name[2] = "Number";
  };
  type "FOUR_LEVEL" {
    modifiers = Shift+LevelThree;
    map[Shift] = 2;
    map[LevelThree] = 3;
    map[Shift+LevelThree] = 4;
    level_name[1] = "Base";
    level_name[2] = "Shift";
    level_name[3] = "AltGr";
    level_name[4] = "Shift AltGr";
  };
  type "FOUR_LEVEL_ALPHABETIC" {
    modifiers = Shift+Lock+LevelThree;
    map[Shift] = 2;
    map[Lock] = 2;
    map[LevelThree] = 3;
    map[Shift+LevelThree] = 4;
    map[Lock+LevelThree] = 3;
    map[Lock+Shift+LevelThree] = 4;
    level_name[1] = "Base";
    level_name[2] = "Caps";
    level_name[3] = "AltGr";
    level_name[4] = "Shift AltGr";
  };
};
xkb_compatibility "tsos" {
  virtual_modifiers NumLock, Alt, Super, LevelThree;
  interpret.useModMapMods = AnyLevel;
  interpret.repeat = False;
  interpret Shift_L+AnyOf(all) { action = SetMods(modifiers=Shift,clearLocks); };
  interpret Shift_R+AnyOf(all) { action = SetMods(modifiers=Shift,clearLocks); };
  interpret Control_L+AnyOf(all) { action = SetMods(modifiers=Control,clearLocks); };
  interpret Control_R+AnyOf(all) { action = SetMods(modifiers=Control,clearLocks); };
  interpret Caps_Lock+AnyOf(all) { action = LockMods(modifiers=Lock); };
  interpret Num_Lock+AnyOf(all) { virtualModifier = NumLock; action = LockMods(modifiers=NumLock); };
  interpret Alt_L+AnyOf(all) { virtualModifier = Alt; action = SetMods(modifiers=Alt,clearLocks); };
  interpret Alt_R+AnyOf(all) { virtualModifier = Alt; action = SetMods(modifiers=Alt,clearLocks); };
  interpret Super_L+AnyOf(all) { virtualModifier = Super; action = SetMods(modifiers=Super,clearLocks); };
  interpret Super_R+AnyOf(all) { virtualModifier = Super; action = SetMods(modifiers=Super,clearLocks); };
  interpret ISO_Level3_Shift+AnyOf(all) { virtualModifier = LevelThree; useModMapMods = level1; action = SetMods(modifiers=LevelThree,clearLocks); };
  indicator "Caps Lock" { whichModState = locked; modifiers = Lock; };
  indicator "Num Lock" { whichModState = locked; modifiers = NumLock; };
};
xkb_symbols "tsos" {
  name[Group1] = ${JSON.stringify(layout.name)};
${syms}
${modifier("Shift", "ShiftLeft", "ShiftRight")}
${modifier("Lock", "CapsLock")}
${modifier("Control", "ControlLeft", "ControlRight")}
${layout.altGr ? `${modifier("Mod1", "AltLeft")}\n${modifier("Mod5", "AltRight")}` : modifier("Mod1", "AltLeft", "AltRight")}
${modifier("Mod2", "NumLock")}
${modifier("Mod4", "MetaLeft", "MetaRight")}
};
};
`;
}
