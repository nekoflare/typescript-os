// Keyboard and mouse for the framebuffer UI: turns the input drivers' events
// (src/hw/inputdev.ts: key codes, pointer moves and positions) into what
// react-fb dispatches (KeyboardEvent-like keys with modifiers, repeated
// while held; the one pointer, with its cursor drawn), and the Host that
// runs the event loop in real time.
import { fbCursor, irqWait, timeNow } from "jsos:intrinsics";
import { screen } from "./fb";
import type { Host } from "./globals";
import { inputPending, pollInput, setInputSink, setLeds } from "./hw/inputdev";
import type { InputEvent } from "./hw/inputdev";
import { dispatch, interruptsRunning } from "./hw/irq";
import { nextTimer, runTimers } from "./hw/wait";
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

const mods = { shift: 0, ctrl: 0, alt: 0, meta: 0, capsLock: false, numLock: true, scrollLock: false };

// With Num Lock off, the keypad moves the cursor.
const NUMPAD_NAV: Record<string, string> = {
  Numpad0: "Insert", Numpad1: "End", Numpad2: "ArrowDown", Numpad3: "PageDown", Numpad4: "ArrowLeft",
  Numpad5: "Clear", Numpad6: "ArrowRight", Numpad7: "Home", Numpad8: "ArrowUp", Numpad9: "PageUp", NumpadDecimal: "Delete",
};

/** KeyboardEvent.key for `code` with the modifiers held now. */
export function keyFor(code: string): string {
  const shift = mods.shift > 0;
  if (code.startsWith("Key") && code.length === 4) {
    const c = code[3];
    return shift !== mods.capsLock ? c : c.toLowerCase();
  }
  if (!mods.numLock && NUMPAD_NAV[code] !== undefined) return NUMPAD_NAV[code];
  if (code.startsWith("Numpad") && code.length === 7) return code[6]; // Numpad0-9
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

/** Tracks the modifiers and describes the key, as react-fb wants it (`repeat`: a held key's repeat). */
export function keyInfo(code: string, down: boolean, repeat = false): KeyInfo {
  const m = modifier(code);
  if (m !== null) mods[m] = Math.max(0, mods[m] + (down ? 1 : -1));
  if (down && (code === "CapsLock" || code === "NumLock" || code === "ScrollLock")) {
    if (code === "CapsLock") mods.capsLock = !mods.capsLock;
    else if (code === "NumLock") mods.numLock = !mods.numLock;
    else mods.scrollLock = !mods.scrollLock;
    if (!repeat) setLeds({ numLock: mods.numLock, capsLock: mods.capsLock, scrollLock: mods.scrollLock });
  }
  return {
    code,
    key: keyFor(code),
    shiftKey: mods.shift > 0,
    ctrlKey: mods.ctrl > 0,
    altKey: mods.alt > 0,
    metaKey: mods.meta > 0,
    repeat,
  };
}

// Held keys repeat after REPEAT_DELAY ms, every REPEAT_EVERY ms (PS/2's
// default typematic: 500 ms, about 10.9 a second; Windows' are close),
// the last one pressed only. Modifiers and locks don't.
const REPEAT_DELAY = 500;
const REPEAT_EVERY = 92;
const held = new Set<string>();
let repeating: string | null = null;
let repeatTimer: number | undefined = undefined;

function noRepeat(code: string): boolean {
  return modifier(code) !== null || code === "CapsLock" || code === "NumLock" || code === "ScrollLock";
}

function stopRepeat(): void {
  clearTimeout(repeatTimer);
  repeatTimer = undefined;
  repeating = null;
}

function key(code: string, down: boolean): void {
  if (down) {
    if (held.has(code)) return; // the keyboard's own repeat
    held.add(code);
    dispatchKey(true, keyInfo(code, true));
    if (noRepeat(code)) return;
    stopRepeat();
    repeating = code;
    const tick = (): void => {
      repeatTimer = setTimeout(tick, REPEAT_EVERY);
      dispatchKey(true, keyInfo(code, true, true));
    };
    repeatTimer = setTimeout(tick, REPEAT_DELAY);
  } else {
    if (!held.delete(code)) return; // up without down: pressed before we looked
    if (repeating === code) stopRepeat();
    dispatchKey(false, keyInfo(code, false));
  }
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

/** Where the pointer is, drawn there while the store says it is visible, and its buttons. */
const pointer = { x: 0, y: 0, buttons: 0 };

function drawPointer(): void {
  if (useSystem.getState().pointerVisible) fbCursor(pointer.x, pointer.y);
  else fbCursor();
}

/** Keeps the pointer on a screen whose size changed (a new display mode: ./display). */
export function clampPointer(): void {
  const s = screen();
  if (s === null) return;
  pointer.x = Math.max(0, Math.min(s.width - 1, pointer.x));
  pointer.y = Math.max(0, Math.min(s.height - 1, pointer.y));
  drawPointer();
}

/**
 * Hands the input drivers' events (hw/inputdev.ts) to react-fb, keeping
 * the pointer on the screen and drawing it. Moves with the same buttons
 * and no wheel merge: only where the pointer ends up matters.
 */
function deliver(events: InputEvent[]): void {
  if (events.length > 0) inputAt = timeNow();
  const s = screen();
  const w = s ? Math.max(1, s.width) : 1;
  const h = s ? Math.max(1, s.height) : 1;
  let moved = false;
  const send = (wheel: number): void => {
    drawPointer();
    dispatchPointer(pointer.x, pointer.y, pointer.buttons, wheel);
    moved = false;
  };
  for (const e of events) {
    if (e.type === "key") {
      if (moved) send(0);
      key(e.code, e.down);
      continue;
    }
    const x = e.type === "move" ? pointer.x + e.dx : Math.floor(e.x * w);
    const y = e.type === "move" ? pointer.y + e.dy : Math.floor(e.y * h);
    const nx = Math.max(0, Math.min(w - 1, x));
    const ny = Math.max(0, Math.min(h - 1, y));
    if (nx !== pointer.x || ny !== pointer.y) moved = true;
    pointer.x = nx;
    pointer.y = ny;
    if (e.buttons !== pointer.buttons || e.wheel !== 0) {
      pointer.buttons = e.buttons;
      send(e.wheel);
    }
  }
  if (moved) send(0);
}

/**
 * The event loop's Host: the TSC's clock, and the input drivers (the PS/2
 * one, bound at boot: src/hw/ps2.ts) into react-fb. With interrupts
 * running, their interrupts deliver input and the loop halts while there's
 * nothing to do (they and the LAPIC timer wake it); without, it polls them.
 * Drivers' sleeps (hw/wait.ts) are resolved here too.
 */
export function machineHost(): Host {
  const s = screen();
  // The pointer starts in the middle of the screen.
  if (s) {
    pointer.x = s.width >> 1;
    pointer.y = s.height >> 1;
    drawPointer();
    useSystem.subscribe((st, prev) => {
      if (st.pointerVisible !== prev.pointerVisible) drawPointer();
    });
  }
  setInputSink(deliver);
  const irqs = interruptsRunning();
  return {
    now: timeNow,
    poll() {
      if (irqs) dispatch();
      else pollInput();
      runTimers();
    },
    // Drivers' sleeps (hw/wait.ts) wake it too.
    wait: irqs
      ? (until: number) => {
          const t = timeNow();
          irqWait(Math.min(until, nextTimer()));
          idle += timeNow() - t;
        }
      : (until: number) => {
          const end = Math.min(until, nextTimer());
          while (timeNow() < end && !inputPending()) {}
        },
  };
}
