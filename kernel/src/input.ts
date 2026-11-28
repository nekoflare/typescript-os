// Keyboard and mouse for the framebuffer UI: turns the PS/2 driver's events
// (src/hw/ps2.ts: key codes, pointer positions) into what react-fb dispatches
// (KeyboardEvent-like keys with modifiers; the pointer, with its cursor
// drawn), and the Host that runs the event loop in real time.
import { fbCursor, irqWait, print, timeNow } from "jsos:intrinsics";
import { screen } from "./fb";
import type { Host } from "./globals";
import { dispatch, interruptsRunning, onIsaIrq } from "./hw/irq";
import { ps2EnableInterrupts, ps2Init, ps2Pending, ps2Service } from "./hw/ps2";
import type { Ps2Event } from "./hw/ps2";
import { dispatchKey, dispatchPointer } from "./react-fb";
import type { KeyInfo } from "./react-fb";
import { useSystem } from "./store";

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

let idle = 0;

/** Milliseconds the CPU has spent halted, waiting for something to do. */
export function idleTime(): number {
  return idle;
}

let inputAt = 0;

/** When the last keyboard or mouse event came, in milliseconds since boot (0: none yet). */
export function lastInput(): number {
  return inputAt;
}

/** Where the pointer is, drawn there while the store says it is visible. */
const pointer = { x: 0, y: 0 };

function drawPointer(): void {
  if (useSystem.getState().pointerVisible) fbCursor(pointer.x, pointer.y);
  else fbCursor();
}

/** Hands PS/2 (and vmmouse) events to react-fb, drawing the pointer. */
function deliver(events: Ps2Event[]): void {
  if (events.length > 0) inputAt = timeNow();
  for (const e of events) {
    if (e.type === "pointer") {
      pointer.x = e.x;
      pointer.y = e.y;
      drawPointer();
      dispatchPointer(e.x, e.y, e.buttons, e.wheel);
    } else {
      dispatchKey(e.down, keyInfo(e.code, e.down));
    }
  }
}

/**
 * The event loop's Host: the TSC's clock, and the keyboard and mouse
 * (src/hw/ps2.ts) into react-fb. With interrupts running, their interrupts
 * deliver input and the loop halts while there's nothing to do (they and
 * the LAPIC timer wake it); without, it polls the controller.
 */
export function machineHost(): Host {
  const s = screen();
  // PS/2 and vmmouse are x86's: elsewhere there is no input yet.
  const ps2 =
    __JSOS_ARCH__ === "x86_64" ? ps2Init(s ? s.width : 1, s ? s.height : 1) : { present: false, wheel: false, vmmouse: false };
  // The pointer starts in the middle of the screen.
  if (s) {
    pointer.x = s.width >> 1;
    pointer.y = s.height >> 1;
    drawPointer();
    useSystem.subscribe((st, prev) => {
      if (st.pointerVisible !== prev.pointerVisible) drawPointer();
    });
  }
  print(ps2.present ? `ps2: keyboard and mouse${ps2.wheel ? " (wheel)" : ""}${ps2.vmmouse ? ", vmmouse" : ""}` : "ps2: no controller");
  const irqs = interruptsRunning();
  if (__JSOS_ARCH__ === "x86_64" && irqs && ps2.present) {
    const service = () => deliver(ps2Service());
    onIsaIrq(1, "keyboard", service);
    onIsaIrq(12, "mouse", service);
    ps2EnableInterrupts();
    service(); // anything that came before: its interrupt edge has passed
  }
  return {
    now: timeNow,
    poll() {
      if (irqs) dispatch();
      else if (__JSOS_ARCH__ === "x86_64") deliver(ps2Service());
    },
    wait: irqs
      ? (until: number) => {
          const t = timeNow();
          irqWait(until);
          idle += timeNow() - t;
        }
      : (until: number) => {
          while (timeNow() < until && !(__JSOS_ARCH__ === "x86_64" && ps2Pending())) {}
        },
  };
}
