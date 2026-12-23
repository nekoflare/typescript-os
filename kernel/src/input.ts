// Keyboard and mouse for the framebuffer UI: turns the input drivers' events
// (src/hw/input/inputdev.ts: key codes, pointer moves and positions) into what
// react-fb dispatches (KeyboardEvent-like keys with modifiers, repeated
// while held; the one pointer, with its cursor drawn), and the Host that
// runs the event loop in real time.
import { agentNextTimer, irqWait, timeNow } from "jsos:intrinsics";
import { pointerAt, screen } from "./fb";
import type { Host } from "./globals";
import {
  inputPending,
  pollInput,
  setInputSink,
  setLeds,
} from "./hw/input/inputdev";
import type { InputEvent } from "./hw/input/inputdev";
import { dispatch, interruptsRunning } from "./hw/irq/irq";
import { nextTimer, runTimers } from "./hw/wait";
import {
  NUMPAD_NAV,
  REPEAT_DELAY,
  REPEAT_EVERY,
  US,
  compose,
  currentLayout,
  levelOf,
} from "./keyboard";
import { dispatchKey, dispatchPointer } from "./react-fb";
import type { KeyInfo } from "./react-fb";
import { useSystem } from "./store";

const NAMED: Record<string, string> = {
  NumpadEnter: "Enter",
  ShiftLeft: "Shift",
  ShiftRight: "Shift",
  ControlLeft: "Control",
  ControlRight: "Control",
  AltLeft: "Alt",
  AltRight: "Alt",
  MetaLeft: "Meta",
  MetaRight: "Meta",
};

type Modifier = "shift" | "ctrl" | "alt" | "altGr" | "meta";
const mods = {
  shift: 0,
  ctrl: 0,
  alt: 0,
  altGr: 0,
  meta: 0,
  capsLock: false,
  numLock: true,
  scrollLock: false,
};
/** What each modifier held down is (the right Alt's depends on the layout it went down with). */
const heldMods = new Map<string, Modifier>();

/**
 * KeyboardEvent.key for `code` with the modifiers held now, in the current
 * layout (./keyboard.ts): "Dead" for a dead key, "Unidentified" for one that
 * types nothing. With Ctrl, Alt or Meta, a key that would type what isn't
 * ASCII is US's, so that shortcuts are there in every layout (Ctrl+C in
 * Russian's).
 */
export function keyFor(code: string): string {
  const layout = currentLayout();
  if (code === "AltRight" && layout.altGr) return "AltGraph";
  if (!mods.numLock && NUMPAD_NAV[code] !== undefined) return NUMPAD_NAV[code];
  if (code.startsWith("Numpad") && code.length === 7) return code[6]; // Numpad0-9
  const shift = mods.shift > 0;
  const l = levelOf(layout, code, shift, mods.altGr > 0, mods.capsLock);
  if (l === undefined) return NAMED[code] ?? code; // Enter, Backspace, ArrowUp, F1, ... are their own names
  if (
    (mods.ctrl > 0 || mods.alt > 0 || mods.meta > 0) &&
    (typeof l !== "string" || l.charCodeAt(0) > 0x7e)
  ) {
    const us = levelOf(US, code, shift, false, mods.capsLock);
    if (typeof us === "string") return us;
  }
  return l === null ? "Unidentified" : typeof l === "string" ? l : "Dead";
}

function modifier(code: string): Modifier | null {
  if (code.startsWith("Shift")) return "shift";
  if (code.startsWith("Control")) return "ctrl";
  if (code === "AltRight" && currentLayout().altGr) return "altGr";
  if (code.startsWith("Alt")) return "alt";
  if (code.startsWith("Meta")) return "meta";
  return null;
}

/** Tracks the modifiers and describes the key, as react-fb wants it (`repeat`: a held key's repeat). */
export function keyInfo(code: string, down: boolean, repeat = false): KeyInfo {
  const m = down ? modifier(code) : heldMods.get(code);
  if (m !== null && m !== undefined && !(down && heldMods.has(code))) {
    mods[m] = Math.max(0, mods[m] + (down ? 1 : -1));
    if (down) heldMods.set(code, m);
    else heldMods.delete(code);
  }
  if (
    down &&
    (code === "CapsLock" || code === "NumLock" || code === "ScrollLock")
  ) {
    if (code === "CapsLock") mods.capsLock = !mods.capsLock;
    else if (code === "NumLock") mods.numLock = !mods.numLock;
    else mods.scrollLock = !mods.scrollLock;
    if (!repeat)
      setLeds({
        numLock: mods.numLock,
        capsLock: mods.capsLock,
        scrollLock: mods.scrollLock,
      });
  }
  return {
    code,
    key: keyFor(code),
    shiftKey: mods.shift > 0,
    ctrlKey: mods.ctrl > 0,
    altKey: mods.alt > 0,
    metaKey: mods.meta > 0,
    altGraph: mods.altGr > 0,
    capsLock: mods.capsLock,
    numLock: mods.numLock,
    repeat,
  };
}

// A dead key's accent waits for the next key that types something: it goes
// on that, or both are typed (the accent first, as a key of its own). Keys
// that type nothing (Escape, the arrows) drop it; modifiers don't.
let dead: { code: string; accent: string } | null = null;

const types = (key: string): boolean => [...key].length === 1;

function typed(info: KeyInfo): void {
  if (info.key === "Dead") {
    const accent = deadAccent(info.code);
    if (accent === null) return dispatchKey(true, info);
    if (dead === null) {
      dead = { code: info.code, accent };
      return dispatchKey(true, info);
    }
    // A second: the accent by itself if it's the same one, else both.
    const first = dead;
    dead = null;
    return typeOut(
      info,
      compose(currentLayout(), first.accent, accent),
      first.code,
    );
  }
  if (dead === null || modifier(info.code) !== null)
    return dispatchKey(true, info);
  const d = dead;
  dead = null;
  if (!types(info.key) || info.ctrlKey || info.altKey || info.metaKey)
    return dispatchKey(true, info);
  typeOut(info, compose(currentLayout(), d.accent, info.key), d.code);
}

/** The accent of the dead key `code` is, with what's held now (null: it isn't one). */
function deadAccent(code: string): string | null {
  const l = levelOf(
    currentLayout(),
    code,
    mods.shift > 0,
    mods.altGr > 0,
    mods.capsLock,
  );
  return l !== null && typeof l === "object" ? l.dead : null;
}

/** Key `info` typing `text`: one character, or an accent and then one (`extra`, of the dead key's `code`). */
function typeOut(info: KeyInfo, text: string, code = info.code): void {
  const chars = [...text];
  if (chars.length === 2) {
    const accent: KeyInfo = { ...info, code, key: chars[0], extra: true };
    dispatchKey(true, accent);
    dispatchKey(false, accent);
  }
  dispatchKey(true, { ...info, key: chars[chars.length - 1] });
}

// Held keys repeat, the last one pressed only. Modifiers, locks and dead keys don't.
const held = new Set<string>();
let repeating: string | null = null;
let repeatTimer: number | undefined = undefined;

function noRepeat(code: string, key: string): boolean {
  return (
    modifier(code) !== null ||
    code === "CapsLock" ||
    code === "NumLock" ||
    code === "ScrollLock" ||
    key === "Dead"
  );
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
    const info = keyInfo(code, true);
    typed(info);
    // (What it did may have waited for a driver's agent, whose news were delivered meanwhile: its release.)
    if (!held.has(code) || noRepeat(code, info.key)) return;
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
  if (useSystem.getState().pointerVisible) pointerAt(pointer.x, pointer.y);
  else pointerAt();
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
 * Hands the input drivers' events (hw/input/inputdev.ts) to react-fb, keeping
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
 * one, bound at boot: drivers/ps2/) into react-fb. With interrupts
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
    // The web's input is news from the page (platform/web/page.ts), a
    // message; the browser waits for it (globals.ts Host).
    wait:
      __JSOS_ARCH__ === "web"
        ? (until: number) => agentNextTimer(Math.min(until, nextTimer()))
        : irqs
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
