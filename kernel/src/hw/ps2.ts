// The PS/2 controller (i8042), its keyboard and mouse, as two drivers
// (device.ts): the keyboard's device (ACPI's PNP0303) brings the
// controller up on its two port ranges (data, then status/command) and
// takes its interrupt; the mouse's (PNP0F13) adds the mouse port's. Interrupts run service(), which
// reads every byte the controller has and decodes it: keys (scancode set
// 1, which the controller translates to) into KeyboardEvent.code names,
// mouse packets (with a wheel if the IntelliMouse knock works) into
// pointer positions. QEMU's vmmouse, if present, gives absolute positions
// instead. The events go out through inputdev.ts.
import { timeNow } from "jsos:intrinsics";
import { screen } from "../fb";
import { registerDriver } from "./device";
import type { Device, Driver, DriverInstance, IoPorts } from "./device";
import { addInputSource, emitInput } from "./inputdev";
import type { InputEvent } from "./inputdev";
import { interruptsRunning } from "./irq";
import { vmmouseActive, vmmouseInit, vmmouseRead } from "./vmmouse";

const OUTPUT_FULL = 0x01;
const INPUT_FULL = 0x02;
const FROM_MOUSE = 0x20;

export type Ps2Event = InputEvent;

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

/** The next byte from the controller, or -1 after `ms` without one. */
function readData(ms = 50): number {
  const until = timeNow() + ms;
  while (timeNow() < until) if ((inStatus() & OUTPUT_FULL) !== 0) return inData();
  return -1;
}

function command(c: number): void {
  waitInputClear();
  (statusPort as IoPorts).out8(0, c);
}

function writeData(b: number): void {
  waitInputClear();
  (dataPort as IoPorts).out8(0, b);
}

/** A byte to the mouse; its answer (0xfa: acknowledged). */
function mouseCommand(b: number): number {
  command(0xd4);
  writeData(b);
  return readData();
}

// ---------------------------------------------------------------- keyboard

// Scancode set 1 to KeyboardEvent.code; E0-prefixed codes separately.
const KEYS: (string | undefined)[] = [
  undefined, "Escape", "Digit1", "Digit2", "Digit3", "Digit4", "Digit5", "Digit6", "Digit7", "Digit8", "Digit9", "Digit0", "Minus", "Equal", "Backspace", "Tab",
  "KeyQ", "KeyW", "KeyE", "KeyR", "KeyT", "KeyY", "KeyU", "KeyI", "KeyO", "KeyP", "BracketLeft", "BracketRight", "Enter", "ControlLeft", "KeyA", "KeyS",
  "KeyD", "KeyF", "KeyG", "KeyH", "KeyJ", "KeyK", "KeyL", "Semicolon", "Quote", "Backquote", "ShiftLeft", "Backslash", "KeyZ", "KeyX", "KeyC", "KeyV",
  "KeyB", "KeyN", "KeyM", "Comma", "Period", "Slash", "ShiftRight", "NumpadMultiply", "AltLeft", "Space", "CapsLock", "F1", "F2", "F3", "F4", "F5",
  "F6", "F7", "F8", "F9", "F10", "NumLock", "ScrollLock", "Numpad7", "Numpad8", "Numpad9", "NumpadSubtract", "Numpad4", "Numpad5", "Numpad6", "NumpadAdd", "Numpad1",
  "Numpad2", "Numpad3", "Numpad0", "NumpadDecimal", undefined, undefined, "IntlBackslash", "F11", "F12",
];
const E0_KEYS: Record<number, string> = {
  0x1c: "NumpadEnter", 0x1d: "ControlRight", 0x35: "NumpadDivide", 0x38: "AltRight", 0x47: "Home", 0x48: "ArrowUp",
  0x49: "PageUp", 0x4b: "ArrowLeft", 0x4d: "ArrowRight", 0x4f: "End", 0x50: "ArrowDown", 0x51: "PageDown",
  0x52: "Insert", 0x53: "Delete", 0x5b: "MetaLeft", 0x5c: "MetaRight", 0x5d: "ContextMenu",
};

let e0 = false;
let skip = 0; // Pause sends E1 1D 45 E1 9D C5: skipped

function keyboardByte(b: number, out: Ps2Event[]): void {
  if (skip > 0) {
    skip--;
    return;
  }
  if (b === 0xe0) {
    e0 = true;
    return;
  }
  if (b === 0xe1) {
    skip = 5;
    return;
  }
  const prefixed = e0;
  e0 = false;
  const sc = b & 0x7f;
  if (prefixed && (sc === 0x2a || sc === 0x36)) return; // fake shifts around some E0 keys
  const code = prefixed ? E0_KEYS[sc] : KEYS[sc];
  if (code !== undefined) out.push({ type: "key", code, down: (b & 0x80) === 0 });
}

// ---------------------------------------------------------------- mouse

let packet: number[] = [];
let packetSize = 3; // 4 with a wheel
let screenW = 1;
let screenH = 1;
const pointer = { x: 0, y: 0, buttons: 0 };

function pointerEvent(x: number, y: number, buttons: number, wheel: number, out: Ps2Event[]): void {
  x = Math.max(0, Math.min(screenW - 1, x));
  y = Math.max(0, Math.min(screenH - 1, y));
  if (x === pointer.x && y === pointer.y && buttons === pointer.buttons && wheel === 0) return;
  pointer.x = x;
  pointer.y = y;
  pointer.buttons = buttons;
  // Consecutive moves with the same buttons merge: only the latest matters.
  const last = out.length ? out[out.length - 1] : undefined;
  if (wheel === 0 && last !== undefined && last.type === "pointer" && last.buttons === buttons && last.wheel === 0) {
    last.x = x;
    last.y = y;
    return;
  }
  out.push({ type: "pointer", x, y, buttons, wheel });
}

// With vmmouse on, QEMU still sends PS/2 packets: empty ones to say vmmouse
// has data, and relative motion from frontends that only have that (the
// monitor's mouse_move). Their motion counts; their buttons don't.
function mouseByte(b: number, out: Ps2Event[]): void {
  if (packet.length === 0 && (b & 0x08) === 0) return; // not a packet's first byte: resync
  packet.push(b);
  if (packet.length < packetSize) return;
  const [flags, x, y, z] = packet;
  packet = [];
  if ((flags & 0xc0) !== 0) return; // overflow
  const dx = x - ((flags << 4) & 0x100);
  const dy = y - ((flags << 3) & 0x100);
  const wheel = packetSize === 4 ? ((z << 28) >> 28) : 0; // a signed nibble
  if (vmmouseActive()) {
    if (dx !== 0 || dy !== 0) pointerEvent(pointer.x + dx, pointer.y - dy, pointer.buttons, 0, out);
    return;
  }
  pointerEvent(pointer.x + dx, pointer.y - dy, flags & 7, wheel, out);
}

// ---------------------------------------------------------------- the drivers

const state = { up: false, keyboard: false, mouse: false, wheel: false, vmmouse: false };
/** A mouse device that came before the keyboard's brought the controller up. */
let waitingMouse: Device | null = null;

/** Ports off, flushed, translation on, interrupts off, the keyboard port on. False if nothing answers. */
function initController(data: IoPorts, status: IoPorts): boolean {
  dataPort = data;
  statusPort = status;
  const s = screen();
  screenW = s ? Math.max(1, s.width) : 1;
  screenH = s ? Math.max(1, s.height) : 1;
  pointer.x = Math.floor(screenW / 2);
  pointer.y = Math.floor(screenH / 2);
  command(0xad); // keyboard port off
  command(0xa7); // mouse port off
  for (let i = 0; i < 64 && (inStatus() & OUTPUT_FULL) !== 0; i++) inData();
  command(0x20); // read the configuration byte
  const config = readData();
  if (config < 0) return false;
  command(0x60); // interrupts off, both clocks on, translation on
  writeData((config & ~0x33) | 0x40);
  command(0xae); // keyboard port on
  return true;
}

/** Sets the configuration byte's interrupt bits (keyboard: bit 0, mouse: bit 1) for the ports in use. */
function setInterrupts(): void {
  command(0x20);
  const config = readData();
  if (config < 0) return;
  command(0x60);
  writeData((config & ~3) | (state.keyboard ? 1 : 0) | (state.mouse ? 2 : 0));
}

/** The mouse port on, the mouse reset and its wheel knocked on, vmmouse if there is one. */
function initMouse(): void {
  command(0xa8); // mouse port on
  mouseCommand(0xf6); // defaults
  // The IntelliMouse knock: sample rates 200, 100, 80 turn the wheel on.
  const knock = [0xf3, 200, 0xf3, 100, 0xf3, 80].every((b) => mouseCommand(b) === 0xfa);
  packetSize = knock && mouseCommand(0xf2) === 0xfa && readData() === 3 ? 4 : 3;
  mouseCommand(0xf4); // reporting on
  state.wheel = packetSize === 4;
  state.vmmouse = vmmouseInit();
}

function serviceAndEmit(): void {
  emitInput(service());
}

// The mouse port on `dev`'s interrupt `irq`: the controller must be up.
function attachMouse(dev: Device, irq: number): void {
  initMouse();
  if (interruptsRunning()) dev.irq(irq, "mouse", serviceAndEmit);
  state.mouse = true;
  setInterrupts();
  serviceAndEmit();
}

const mouseStatus = () => (state.mouse ? `mouse${state.wheel ? " (wheel)" : ""}${state.vmmouse ? ", vmmouse" : ""}` : "waiting for the controller");

/** Registers the keyboard's and the mouse's drivers (x86's: main.ts calls it behind an __JSOS_ARCH__ check). */
export function registerPs2(): void {
  registerDriver(keyboardDriver);
  registerDriver(mouseDriver);
}

const keyboardDriver: Driver = {
  name: "i8042",
  matches: [{ acpi: "PNP0303" }, { acpi: "PNP030B" }, { acpi: "PNP0320" }],
  probe(dev): DriverInstance | null {
    if (state.up) return null; // one controller
    const data = dev.io(0);
    const status = dev.io(1);
    if (data === null || status === null) return null;
    if (!initController(data, status)) return null;
    state.up = true;
    if (interruptsRunning()) dev.irq(0, "keyboard", serviceAndEmit);
    state.keyboard = true;
    addInputSource({ name: "PS/2", poll: service, pending: () => (inStatus() & OUTPUT_FULL) !== 0 });
    if (waitingMouse !== null) attachMouse(waitingMouse, 0);
    waitingMouse = null;
    setInterrupts();
    serviceAndEmit(); // anything that came before: its interrupt edge has passed
    return { status: () => "keyboard" };
  },
};

const mouseDriver: Driver = {
  name: "i8042-mouse",
  matches: [{ acpi: "PNP0F13" }, { acpi: "PNP0F03" }, { acpi: "PNP0F0E" }, { acpi: "PNP0F12" }],
  probe(dev): DriverInstance | null {
    if (state.mouse || waitingMouse !== null) return null;
    if (state.up) attachMouse(dev, 0);
    else waitingMouse = dev;
    return { status: mouseStatus };
  },
};

/** Reads and decodes everything the controller has: the events, oldest first. */
function service(): Ps2Event[] {
  const out: Ps2Event[] = [];
  if (!state.up) return out;
  let mouse = false;
  for (let n = 0; n < 64; n++) {
    const s = inStatus();
    if ((s & OUTPUT_FULL) === 0) break;
    const b = inData();
    if ((s & FROM_MOUSE) !== 0) {
      mouse = true;
      mouseByte(b, out);
    } else keyboardByte(b, out);
  }
  if (mouse && vmmouseActive()) {
    for (const p of vmmouseRead(screenW, screenH)) pointerEvent(p.x, p.y, p.buttons, p.wheel, out);
  }
  return out;
}
