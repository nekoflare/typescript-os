// Keyboard and mouse for the framebuffer UI: turns the machine's raw events
// (inputPoll: key codes, pointer positions) into what react-fb dispatches
// (KeyboardEvent-like keys with modifiers; the pointer, with its cursor
// drawn), and the Host that runs the event loop in real time.
import { fbCursor, inputPoll, inputWait, timeNow } from "jsos:intrinsics";
import type { Host } from "./globals";
import { dispatchKey, dispatchPointer } from "./react-fb";
import type { KeyInfo } from "./react-fb";

// US layout: what printable keys type, unshifted and shifted.
const PRINTABLE: Record<string, [string, string]> = {
  Backquote: ["`", "~"], Minus: ["-", "_"], Equal: ["=", "+"], BracketLeft: ["[", "{"], BracketRight: ["]", "}"],
  Backslash: ["\\", "|"], Semicolon: [";", ":"], Quote: ["'", '"'], Comma: [",", "<"], Period: [".", ">"],
  Slash: ["/", "?"], Space: [" ", " "], IntlBackslash: ["\\", "|"],
  Digit1: ["1", "!"], Digit2: ["2", "@"], Digit3: ["3", "#"], Digit4: ["4", "$"], Digit5: ["5", "%"],
  Digit6: ["6", "^"], Digit7: ["7", "&"], Digit8: ["8", "*"], Digit9: ["9", "("], Digit0: ["0", ")"],
  NumpadDivide: ["/", "/"], NumpadMultiply: ["*", "*"], NumpadSubtract: ["-", "-"], NumpadAdd: ["+", "+"],
  NumpadDecimal: [".", "."],
};
const NAMED: Record<string, string> = {
  NumpadEnter: "Enter", ShiftLeft: "Shift", ShiftRight: "Shift", ControlLeft: "Control", ControlRight: "Control",
  AltLeft: "Alt", AltRight: "Alt", MetaLeft: "Meta", MetaRight: "Meta",
};

const mods = { shift: 0, ctrl: 0, alt: 0, meta: 0, capsLock: false };

/** KeyboardEvent.key for `code` with the modifiers held now. */
export function keyFor(code: string): string {
  const shift = mods.shift > 0;
  if (code.startsWith("Key") && code.length === 4) {
    const c = code[3];
    return shift !== mods.capsLock ? c : c.toLowerCase();
  }
  if (code.startsWith("Numpad") && code.length === 7) return code[6]; // Numpad0-9 (Num Lock on)
  const p = PRINTABLE[code];
  if (p !== undefined) return shift ? p[1] : p[0];
  return NAMED[code] ?? code; // Enter, Backspace, ArrowUp, F1, ... are their own names
}

function modifier(code: string): "shift" | "ctrl" | "alt" | "meta" | null {
  if (code.startsWith("Shift")) return "shift";
  if (code.startsWith("Control")) return "ctrl";
  if (code.startsWith("Alt")) return "alt";
  if (code.startsWith("Meta")) return "meta";
  return null;
}

/** Tracks the modifiers and describes the key, as react-fb wants it. */
export function keyInfo(code: string, down: boolean): KeyInfo {
  const m = modifier(code);
  if (m !== null) mods[m] = Math.max(0, mods[m] + (down ? 1 : -1));
  if (code === "CapsLock" && down) mods.capsLock = !mods.capsLock;
  return {
    code,
    key: keyFor(code),
    shiftKey: mods.shift > 0,
    ctrlKey: mods.ctrl > 0,
    altKey: mods.alt > 0,
    metaKey: mods.meta > 0,
  };
}

/** The event loop's Host: the TSC's clock, and input from PS/2 / vmmouse into react-fb. */
export function machineHost(): Host {
  return {
    now: timeNow,
    poll() {
      for (let e = inputPoll(); e !== undefined; e = inputPoll()) {
        if (e.type === "pointer") {
          fbCursor(e.x, e.y);
          dispatchPointer(e.x, e.y, e.buttons, e.wheel);
        } else {
          dispatchKey(e.down, keyInfo(e.code, e.down));
        }
      }
    },
    wait: inputWait,
  };
}
