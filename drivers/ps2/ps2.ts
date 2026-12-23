// The PS/2 controller (i8042), its keyboard and mouse, as two drivers
// (device.ts). Whichever device has its two port ranges (data, then
// status/command) brings the controller up, both ports off: the keyboard's
// (ACPI's PNP0303), or the mouse's (PNP0F13) on a machine without one.
// Each driver then turns its own port on, once it has its interrupt.
// Interrupts run service(), which reads every byte the controller has and
// decodes it: keys (scancode set 1, which the controller translates to) into
// KeyboardEvent.code names, mouse packets (with a wheel if the IntelliMouse
// knock works) into relative moves. QEMU's vmmouse, if present, gives
// absolute positions instead. The events go out through
// hw/input/inputdev.ts.
//
// The controller has one output buffer for both ports and its own answers.
// A byte nobody reads there holds everything else back, so a port is only
// on while its interrupt is; and whatever waits for an answer looks whose
// each byte is, and decodes those that aren't it.
import { print, timeNow } from "jsos:intrinsics";
import type { Device, Driver, DriverInstance, IoPorts } from "@/hw/device";
import { addInputSource, emitInput } from "@/hw/input/inputdev";
import type { InputEvent } from "@/hw/input/inputdev";
import { interruptsRunning } from "@/hw/irq/irq";
import { timer } from "@/hw/wait";
import {
  vmmouseActive,
  vmmouseInit,
  vmmouseRead,
  vmmouseStop,
} from "./vmmouse";

const OUTPUT_FULL = 0x01;
const INPUT_FULL = 0x02;
const FROM_MOUSE = 0x20;

export type Ps2Event = InputEvent;

/** What was decoded and not yet given on, oldest first. */
let events: Ps2Event[] = [];

// ---------------------------------------------------------------- the controller

// Its ports: data, and status (read) / command (write). One controller.
let dataPort: IoPorts | null = null;
let statusPort: IoPorts | null = null;

function inStatus(): number {
  return (statusPort as IoPorts).in8(0);
}

function inData(): number {
  return (dataPort as IoPorts).in8(0);
}

function waitInputClear(): void {
  for (let i = 0; i < 100000 && (inStatus() & INPUT_FULL) !== 0; i++) {}
}

/** The next byte from the controller, and whether it's the mouse's; null after `ms` without one. */
function readByte(ms: number): { byte: number; mouse: boolean } | null {
  const until = timeNow() + ms;
  for (;;) {
    // (Before the last look, as this agent may not have run for a while.)
    const late = timeNow() >= until;
    const s = inStatus();
    if ((s & OUTPUT_FULL) !== 0)
      return { byte: inData(), mouse: (s & FROM_MOUSE) !== 0 };
    if (late) return null;
  }
}

function command(c: number): void {
  waitInputClear();
  (statusPort as IoPorts).out8(0, c);
}

function writeData(b: number): void {
  waitInputClear();
  (dataPort as IoPorts).out8(0, b);
}

// The configuration byte. It's read once, with the ports off, since a key's
// or the mouse's byte may come before the answer; then this is what it is.
const KEYBOARD_IRQ = 0x01;
const MOUSE_IRQ = 0x02;
const KEYBOARD_OFF = 0x10;
const MOUSE_OFF = 0x20;
const TRANSLATE = 0x40;
let config = 0;

function configure(c: number): void {
  config = c;
  command(0x60);
  writeData(c);
}

/** Turns the keyboard's or the mouse's port on or off, which the controller notes in the configuration itself. */
function port(which: "keyboard" | "mouse", on: boolean): void {
  if (which === "mouse") command(on ? 0xa8 : 0xa7);
  else command(on ? 0xae : 0xad);
  const bit = which === "mouse" ? MOUSE_OFF : KEYBOARD_OFF;
  config = on ? config & ~bit : config | bit;
}

/** Decodes what the controller has, and what it gets within `ms` of the last byte. */
function decodeAll(ms = 0): void {
  for (let n = 0; n < 64; n++) {
    const r = readByte(ms);
    if (r === null) return;
    if (r.mouse) mouseByte(r.byte);
    else keyboardByte(r.byte);
  }
}

/** The mouse's next byte within `ms`, or -1; keys meanwhile are decoded. */
function mouseAnswer(ms = 200): number {
  const until = timeNow() + ms;
  for (;;) {
    const r = readByte(until - timeNow());
    if (r === null) return -1;
    if (r.mouse) return r.byte;
    keyboardByte(r.byte);
  }
}

/** A byte to the mouse: whether it acknowledged it. */
function mouseCommand(b: number): boolean {
  let answer = 0xfe;
  // (0xfe: it didn't get it whole.)
  for (let tries = 0; tries < 3 && answer === 0xfe; tries++) {
    command(0xd4);
    writeData(b);
    answer = mouseAnswer();
  }
  return answer === 0xfa;
}

// ---------------------------------------------------------------- keyboard

// Scancode set 1 to KeyboardEvent.code; E0-prefixed codes separately.
const KEYS: (string | undefined)[] = [
  undefined,
  "Escape",
  "Digit1",
  "Digit2",
  "Digit3",
  "Digit4",
  "Digit5",
  "Digit6",
  "Digit7",
  "Digit8",
  "Digit9",
  "Digit0",
  "Minus",
  "Equal",
  "Backspace",
  "Tab",
  "KeyQ",
  "KeyW",
  "KeyE",
  "KeyR",
  "KeyT",
  "KeyY",
  "KeyU",
  "KeyI",
  "KeyO",
  "KeyP",
  "BracketLeft",
  "BracketRight",
  "Enter",
  "ControlLeft",
  "KeyA",
  "KeyS",
  "KeyD",
  "KeyF",
  "KeyG",
  "KeyH",
  "KeyJ",
  "KeyK",
  "KeyL",
  "Semicolon",
  "Quote",
  "Backquote",
  "ShiftLeft",
  "Backslash",
  "KeyZ",
  "KeyX",
  "KeyC",
  "KeyV",
  "KeyB",
  "KeyN",
  "KeyM",
  "Comma",
  "Period",
  "Slash",
  "ShiftRight",
  "NumpadMultiply",
  "AltLeft",
  "Space",
  "CapsLock",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "NumLock",
  "ScrollLock",
  "Numpad7",
  "Numpad8",
  "Numpad9",
  "NumpadSubtract",
  "Numpad4",
  "Numpad5",
  "Numpad6",
  "NumpadAdd",
  "Numpad1",
  "Numpad2",
  "Numpad3",
  "Numpad0",
  "NumpadDecimal",
  undefined,
  undefined,
  "IntlBackslash",
  "F11",
  "F12",
];
// (0x54 is PrintScreen with Alt.)
const MORE_KEYS: Record<number, string> = {
  0x54: "PrintScreen",
  0x59: "NumpadEqual",
  0x64: "F13",
  0x65: "F14",
  0x66: "F15",
  0x67: "F16",
  0x68: "F17",
  0x69: "F18",
  0x6a: "F19",
  0x6b: "F20",
  0x6c: "F21",
  0x6d: "F22",
  0x6e: "F23",
  0x70: "KanaMode",
  0x73: "IntlRo",
  0x76: "F24",
  0x79: "Convert",
  0x7b: "NonConvert",
  0x7d: "IntlYen",
  0x7e: "NumpadComma",
};
const E0_KEYS: Record<number, string> = {
  0x10: "MediaTrackPrevious",
  0x19: "MediaTrackNext",
  0x1c: "NumpadEnter",
  0x1d: "ControlRight",
  0x20: "AudioVolumeMute",
  0x22: "MediaPlayPause",
  0x24: "MediaStop",
  0x2e: "AudioVolumeDown",
  0x30: "AudioVolumeUp",
  0x35: "NumpadDivide",
  0x37: "PrintScreen",
  0x38: "AltRight",
  0x46: "Pause", // with Ctrl
  0x47: "Home",
  0x48: "ArrowUp",
  0x49: "PageUp",
  0x4b: "ArrowLeft",
  0x4d: "ArrowRight",
  0x4f: "End",
  0x50: "ArrowDown",
  0x51: "PageDown",
  0x52: "Insert",
  0x53: "Delete",
  0x5b: "MetaLeft",
  0x5c: "MetaRight",
  0x5d: "ContextMenu",
};

let e0 = false;
let skip = 0; // what's left of Pause's E1 1D 45 E1 9D C5
/** The keys reported down. */
const down = new Set<string>();

function key(code: string, isDown: boolean): void {
  if (isDown) down.add(code);
  else down.delete(code);
  events.push({ type: "key", code, down: isDown });
}

/** The keyboard won't say any more that the keys held were released. */
function releaseKeys(): void {
  for (const code of [...down]) key(code, false);
  e0 = false;
  skip = 0;
}

function keyboardByte(b: number): void {
  if (skip > 0) {
    skip--;
    return;
  }
  if (b === 0xe0) {
    e0 = true;
    return;
  }
  if (b === 0xe1) {
    // Sent whole as it's pressed, and nothing as it's released.
    skip = 5;
    key("Pause", true);
    key("Pause", false);
    return;
  }
  const prefixed = e0;
  e0 = false;
  // The keyboard reset (plugged in again: 0xaa, ShiftLeft's release too), or lost some keys.
  if (
    b === 0x00 ||
    b === 0xff ||
    (b === 0xaa && !prefixed && !down.has("ShiftLeft"))
  )
    return releaseKeys();
  const sc = b & 0x7f;
  if (prefixed && (sc === 0x2a || sc === 0x36)) return; // fake shifts around some E0 keys
  const code = prefixed ? E0_KEYS[sc] : (KEYS[sc] ?? MORE_KEYS[sc]);
  if (code !== undefined) key(code, (b & 0x80) === 0);
}

// ---------------------------------------------------------------- mouse

let packet: number[] = [];
let packetSize = 3; // 4 with a wheel
/** The buttons last reported, by PS/2 or vmmouse. */
let buttons = 0;
/** Of vmmouse's positions, those whose notice hasn't come. */
let notices = 0;

/** What vmmouse has. */
function positions(): void {
  for (const p of vmmouseRead()) {
    notices++;
    buttons = p.buttons;
    events.push({ type: "position", ...p });
  }
}

// With vmmouse on, QEMU still sends PS/2 packets: a notice that vmmouse has a
// position, which is a move of 1 to the right (several may come as one move),
// and relative motion from frontends that only have that (the monitor's
// mouse_move). Their motion counts; their buttons don't.
function mouseByte(b: number): void {
  if (packet.length === 0 && (b & 0x08) === 0) return; // not a packet's first byte: resync
  packet.push(b);
  if (packet.length < packetSize) return;
  const [flags, x, y, z] = packet;
  packet = [];
  // (The overflow bits, 6 and 7, only say that it moved further than that.)
  let dx = x - ((flags << 4) & 0x100);
  const dy = y - ((flags << 3) & 0x100);
  if (vmmouseActive()) {
    positions();
    const n = Math.min(notices, Math.max(0, dx));
    notices -= n;
    dx -= n;
    if (dx !== 0 || dy !== 0)
      events.push({ type: "move", dx, dy: -dy, buttons, wheel: 0 });
    return;
  }
  const wheel = packetSize === 4 ? (z << 24) >> 24 : 0; // a signed byte
  if (dx === 0 && dy === 0 && wheel === 0 && (flags & 7) === buttons) return;
  buttons = flags & 7;
  events.push({ type: "move", dx, dy: -dy, buttons, wheel });
}

/** The mouse won't say any more that the buttons held were released. */
function releaseButtons(): void {
  if (buttons === 0) return;
  buttons = 0;
  events.push({ type: "move", dx: 0, dy: 0, buttons, wheel: 0 });
}

/**
 * Starts the mouse: its defaults, its wheel knocked on, reporting on. The
 * first command's answer may be among movements (firmware may have left it
 * reporting), and a late one would be taken for the next command's: so that
 * one stops them, and what comes is dropped until nothing does.
 */
function startMouse(): void {
  state.wheel = false;
  // Again without the knock, if an answer to that wasn't what it should be.
  for (const knock of [true, false]) {
    state.answers = false;
    command(0xd4);
    writeData(0xf6);
    let b = mouseAnswer();
    for (let n = 0; n < 64 && b >= 0; n++) {
      if (b === 0xfa) state.answers = true;
      b = mouseAnswer(20);
    }
    packet = [];
    if (!state.answers) return; // none, or it says so when it comes (packetLate)
    // The IntelliMouse knock: sample rates 200, 100, 80 turn the wheel on.
    const known =
      (!knock || [0xf3, 200, 0xf3, 100, 0xf3, 80].every(mouseCommand)) &&
      mouseCommand(0xf2);
    const id = known ? mouseAnswer() : -1;
    packetSize = id === 3 ? 4 : 3;
    state.wheel = id === 3;
    state.answers = mouseCommand(0xf4); // reporting on
    if (state.answers && id >= 0) return;
  }
}

/** Runs out when the rest of a packet doesn't come: its bytes are a few ms apart. */
let rest: ReturnType<typeof timer> | null = null;

function awaitRest(): void {
  rest?.cancel();
  rest = null;
  if (packet.length === 0 || !state.mouse) return;
  rest = timer(50);
  void rest.done.then(packetLate);
}

/** What came isn't a packet: one that lost a byte, or a mouse that reset (plugged in again), which says 0xaa, 0 and has to be started again. */
function packetLate(): void {
  const reset = packet.length === 2 && packet[0] === 0xaa && packet[1] === 0;
  packet = [];
  if (!reset) return;
  releaseButtons();
  startMouse();
  serviceAndEmit();
}

// ---------------------------------------------------------------- the drivers

const state = {
  up: false,
  /** Bound, with their ports on. */
  keyboard: false,
  mouse: false,
  /** The mouse was there when it was last started. */
  answers: false,
  wheel: false,
  vmmouse: false,
};
/** The mouse's device, which may have come before the controller was up. */
let mouseDevice: Device | null = null;
/** Why it couldn't be attached then. */
let mouseProblem: string | null = null;

/** Brings the controller up on `dev`'s ports, unless it is: ports and interrupts off, translation on. False if `dev` has none or nothing answers. */
function bringUp(dev: Device): boolean {
  if (state.up) return true;
  dataPort = dev.io(0);
  statusPort = dev.io(1);
  if (dataPort === null || statusPort === null) return false;
  if (inStatus() === 0xff) return false; // nothing there
  port("keyboard", false);
  port("mouse", false);
  // What came before, and what was on its way.
  let left = 64;
  while (left > 0 && readByte(2) !== null) left--;
  if (left === 0) return false;
  command(0x20);
  const c = readByte(200);
  if (c === null) return false;
  configure(
    (c.byte & ~(KEYBOARD_IRQ | MOUSE_IRQ)) |
      KEYBOARD_OFF |
      MOUSE_OFF |
      TRANSLATE,
  );
  state.up = true;
  addInputSource({
    name: "PS/2",
    poll: service,
    pending: () => (inStatus() & OUTPUT_FULL) !== 0,
  });
  return true;
}

/** The interrupts of the ports in use, and no others. */
function setInterrupts(): void {
  configure(
    (config & ~(KEYBOARD_IRQ | MOUSE_IRQ)) |
      (state.keyboard ? KEYBOARD_IRQ : 0) |
      (state.mouse ? MOUSE_IRQ : 0),
  );
}

/** Reads and decodes everything the controller has: the events, oldest first. */
function service(): Ps2Event[] {
  if (state.up) decodeAll();
  awaitRest();
  const out = events;
  events = [];
  return out;
}

function serviceAndEmit(): void {
  emitInput(service());
}

/** The mouse port on, on `dev`'s interrupt (which may throw, with nothing changed), and the mouse; vmmouse if there is one. The controller must be up. */
function attachMouse(dev: Device): void {
  if (interruptsRunning()) dev.irq(0, "mouse", serviceAndEmit);
  state.mouse = true;
  mouseProblem = null;
  port("mouse", true);
  startMouse();
  notices = 0;
  state.vmmouse = vmmouseInit();
  setInterrupts();
  serviceAndEmit();
}

// A device removed is told to be quiet, too: QEMU's controller gives on what
// comes from a port that's off.

function removeMouse(): void {
  mouseDevice = null;
  mouseProblem = null;
  if (!state.mouse) return;
  vmmouseStop();
  command(0xd4);
  writeData(0xf5); // reporting off
  decodeAll(20);
  state.mouse = false;
  port("mouse", false);
  setInterrupts();
  decodeAll(2); // a byte of its left there would hold the keyboard back
  packet = [];
  releaseButtons();
  serviceAndEmit();
}

function removeKeyboard(): void {
  writeData(0xf5); // scanning off
  decodeAll(20);
  state.keyboard = false;
  port("keyboard", false);
  setInterrupts();
  decodeAll(2); // (as the mouse's)
  releaseKeys();
  serviceAndEmit();
}

function mouseStatus(): string {
  if (mouseProblem !== null) return mouseProblem;
  if (!state.mouse) return "waiting for the controller";
  if (!state.answers) return "no mouse answers";
  return `mouse${state.wheel ? " (wheel)" : ""}${state.vmmouse ? ", vmmouse" : ""}`;
}

export const keyboardDriver: Driver = {
  name: "i8042",
  matches: [{ acpi: "PNP0303" }, { acpi: "PNP030B" }, { acpi: "PNP0320" }],
  about: {
    title: "PS/2 Keyboard",
    manufacturer: "(Standard keyboards)",
    class: "Keyboard",
  },
  probe(dev): DriverInstance | null {
    if (state.keyboard || !bringUp(dev)) return null; // one controller
    if (interruptsRunning()) dev.irq(0, "keyboard", serviceAndEmit);
    state.keyboard = true;
    port("keyboard", true);
    writeData(0xf4); // scanning on, if it was removed; its answer (0xfa) is no key
    if (mouseDevice !== null && !state.mouse) {
      try {
        attachMouse(mouseDevice);
      } catch (e) {
        mouseProblem = e instanceof Error ? e.message : String(e);
        print(`i8042-mouse: ${mouseProblem}`);
      }
    }
    setInterrupts();
    serviceAndEmit(); // anything that came before: its interrupt edge has passed
    return { status: () => "keyboard", remove: removeKeyboard };
  },
};

export const mouseDriver: Driver = {
  name: "i8042-mouse",
  matches: [
    { acpi: "PNP0F13" },
    { acpi: "PNP0F03" },
    { acpi: "PNP0F0E" },
    { acpi: "PNP0F12" },
  ],
  about: {
    title: "PS/2 Mouse",
    manufacturer: "(Standard mouse devices)",
    class: "Mouse",
  },
  probe(dev): DriverInstance | null {
    if (mouseDevice !== null) return null;
    if (bringUp(dev)) attachMouse(dev);
    mouseDevice = dev;
    return { status: mouseStatus, remove: removeMouse };
  },
};
