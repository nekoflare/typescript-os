// Keyboard and mouse for the framebuffer UI: turns the machine's raw events
// (inputPoll: key codes, pointer positions) into what react-fb dispatches
// (KeyboardEvent-like keys with modifiers; the pointer, with its cursor
// drawn), and the Host that runs the event loop in real time.
import { fbCursor, inputPoll, inputWait, irqWait, timeNow } from "jsos:intrinsics";
import type { Host } from "./globals";
import { inb, outb } from "./hw/io";
import { dispatch, interruptsRunning, onIsaIrq } from "./hw/irq";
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

// Turns on the i8042's interrupts (keyboard IRQ 1, mouse IRQ 12): its
// configuration byte, bits 0 and 1. platform/input.c still reads the bytes;
// the interrupts only wake the event loop.
function enablePs2Interrupts(): void {
  const wait = (bit: number, set: boolean) => {
    for (let i = 0; i < 100000 && ((inb(0x64) & bit) !== 0) !== set; i++) {}
  };
  wait(2, false);
  outb(0x64, 0x20); // read the configuration byte
  wait(1, true);
  const config = inb(0x60);
  wait(2, false);
  outb(0x64, 0x60); // write it
  wait(2, false);
  outb(0x60, config | 3);
}

let idle = 0;

/** Milliseconds the CPU has spent halted, waiting for something to do. */
export function idleTime(): number {
  return idle;
}

/**
 * The event loop's Host: the TSC's clock, and input from PS/2 / vmmouse into
 * react-fb. With interrupts running it halts while there's nothing to do
 * (keyboard and mouse interrupts and the LAPIC timer wake it); without, it
 * polls.
 */
export function machineHost(): Host {
  const irqs = interruptsRunning();
  if (irqs) {
    onIsaIrq(1, "keyboard", () => {});
    onIsaIrq(12, "mouse", () => {});
    enablePs2Interrupts();
  }
  return {
    now: timeNow,
    poll() {
      dispatch();
      for (let e = inputPoll(); e !== undefined; e = inputPoll()) {
        if (e.type === "pointer") {
          fbCursor(e.x, e.y);
          dispatchPointer(e.x, e.y, e.buttons, e.wheel);
        } else {
          dispatchKey(e.down, keyInfo(e.code, e.down));
        }
      }
    },
    wait: irqs
      ? (until: number) => {
          const t = timeNow();
          irqWait(until);
          idle += timeNow() - t;
        }
      : inputWait,
  };
}
