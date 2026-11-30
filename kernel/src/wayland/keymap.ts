// The keyboard, as clients see it: evdev's key codes, and the desktop's layout
// (../keyboard.ts) as an XKB keymap.
import { NUMPAD_NAV, PRINTABLE } from "../keyboard";

/** evdev's codes of the keys, by KeyboardEvent.code. */
export const KEYS: Record<string, number> = {
  Escape: 1, Digit1: 2, Digit2: 3, Digit3: 4, Digit4: 5, Digit5: 6, Digit6: 7, Digit7: 8, Digit8: 9, Digit9: 10, Digit0: 11, Minus: 12, Equal: 13, Backspace: 14, Tab: 15,
  KeyQ: 16, KeyW: 17, KeyE: 18, KeyR: 19, KeyT: 20, KeyY: 21, KeyU: 22, KeyI: 23, KeyO: 24, KeyP: 25, BracketLeft: 26, BracketRight: 27, Enter: 28, ControlLeft: 29,
  KeyA: 30, KeyS: 31, KeyD: 32, KeyF: 33, KeyG: 34, KeyH: 35, KeyJ: 36, KeyK: 37, KeyL: 38, Semicolon: 39, Quote: 40, Backquote: 41, ShiftLeft: 42, Backslash: 43,
  KeyZ: 44, KeyX: 45, KeyC: 46, KeyV: 47, KeyB: 48, KeyN: 49, KeyM: 50, Comma: 51, Period: 52, Slash: 53, ShiftRight: 54, NumpadMultiply: 55, AltLeft: 56, Space: 57, CapsLock: 58,
  F1: 59, F2: 60, F3: 61, F4: 62, F5: 63, F6: 64, F7: 65, F8: 66, F9: 67, F10: 68, NumLock: 69, ScrollLock: 70,
  Numpad7: 71, Numpad8: 72, Numpad9: 73, NumpadSubtract: 74, Numpad4: 75, Numpad5: 76, Numpad6: 77, NumpadAdd: 78, Numpad1: 79, Numpad2: 80, Numpad3: 81, Numpad0: 82, NumpadDecimal: 83,
  IntlBackslash: 86, F11: 87, F12: 88, NumpadEnter: 96, ControlRight: 97, NumpadDivide: 98, PrintScreen: 99, AltRight: 100, Home: 102, ArrowUp: 103, PageUp: 104, ArrowLeft: 105, ArrowRight: 106,
  End: 107, ArrowDown: 108, PageDown: 109, Insert: 110, Delete: 111, Pause: 119, MetaLeft: 125, MetaRight: 126, ContextMenu: 127,
};

/** evdev's button codes, by the bits of MouseEvent.buttons. */
export const BUTTONS = [0x110, 0x111, 0x112];

/** The modifiers' bits, in the order XKB has its real ones. */
export const MODS = { Shift: 1, Lock: 2, Control: 4, Mod1: 8, Mod2: 16, Mod4: 64 };

/** Keysyms of keys that type nothing, or the control characters they're named after. */
const NAMED: Record<string, string> = {
  Escape: "Escape", Backspace: "BackSpace", Tab: "Tab", Enter: "Return", ControlLeft: "Control_L", ControlRight: "Control_R", ShiftLeft: "Shift_L", ShiftRight: "Shift_R",
  AltLeft: "Alt_L", AltRight: "Alt_R", MetaLeft: "Super_L", MetaRight: "Super_R", ContextMenu: "Menu", CapsLock: "Caps_Lock", NumLock: "Num_Lock", ScrollLock: "Scroll_Lock",
  PrintScreen: "Print", Pause: "Pause", Home: "Home", End: "End", PageUp: "Prior", PageDown: "Next", Insert: "Insert", Delete: "Delete",
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", NumpadEnter: "KP_Enter", NumpadAdd: "KP_Add", NumpadSubtract: "KP_Subtract", NumpadMultiply: "KP_Multiply", NumpadDivide: "KP_Divide",
};
const KEYPAD: Record<string, string> = {
  Insert: "KP_Insert", End: "KP_End", ArrowDown: "KP_Down", PageDown: "KP_Next", ArrowLeft: "KP_Left", Clear: "KP_Begin", ArrowRight: "KP_Right", Home: "KP_Home", ArrowUp: "KP_Up", PageUp: "KP_Prior",
  Delete: "KP_Delete",
};
const keysym = (c: string): string => `0x${c.charCodeAt(0).toString(16)}`;

function symbols(code: string): string[] {
  const named = NAMED[code];
  if (named !== undefined) return [named];
  if (code in NUMPAD_NAV) return [KEYPAD[NUMPAD_NAV[code]], code === "NumpadDecimal" ? "KP_Decimal" : `KP_${code[6]}`];
  if (/^Key[A-Z]$/.test(code)) return [keysym(code[3].toLowerCase()), keysym(code[3])];
  if (/^F\d+$/.test(code)) return [code];
  const p = PRINTABLE[code];
  return p[0] === p[1] ? [keysym(p[0])] : [keysym(p[0]), keysym(p[1])];
}

/** The whole keymap. (XKB's key codes are evdev's, plus 8.) */
export function keymap(): string {
  const keys = Object.entries(KEYS);
  const codes = keys.map(([, n]) => `  <K${n}> = ${n + 8};`).join("\n");
  const type = (code: string, s: string[]): string => (/^Key[A-Z]$/.test(code) ? "ALPHABETIC" : code in NUMPAD_NAV ? "KEYPAD" : s.length === 2 ? "TWO_LEVEL" : "ONE_LEVEL");
  const syms = keys
    .map(([code, n]) => {
      const s = symbols(code);
      return `  key <K${n}> { type = "${type(code, s)}", symbols[Group1] = [ ${s.join(", ")} ] };`;
    })
    .join("\n");
  const modifier = (name: string, ...codes: string[]): string => `  modifier_map ${name} { ${codes.map((c) => `<K${KEYS[c]}>`).join(", ")} };`;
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
  virtual_modifiers NumLock, Alt, Super;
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
};
xkb_compatibility "tsos" {
  virtual_modifiers NumLock, Alt, Super;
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
  indicator "Caps Lock" { whichModState = locked; modifiers = Lock; };
  indicator "Num Lock" { whichModState = locked; modifiers = NumLock; };
};
xkb_symbols "tsos" {
  name[Group1] = "English (US)";
${syms}
${modifier("Shift", "ShiftLeft", "ShiftRight")}
${modifier("Lock", "CapsLock")}
${modifier("Control", "ControlLeft", "ControlRight")}
${modifier("Mod1", "AltLeft", "AltRight")}
${modifier("Mod2", "NumLock")}
${modifier("Mod4", "MetaLeft", "MetaRight")}
};
};
`;
}
