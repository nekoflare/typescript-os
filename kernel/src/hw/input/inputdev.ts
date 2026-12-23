// Between input drivers (usb/hid.ts, and PS/2's: ../../../../drivers/ps2/)
// and what consumes their events (input.ts, which hands them to react-fb):
// drivers register a source and emit events from their interrupt handlers;
// the consumer sets the sink. Events that come before there's a sink are
// dropped (nobody is looking yet). Without interrupts, the consumer polls
// the sources.
//
// Drivers report what their device does, not where the pointer is: a mouse
// moves it (relative), a tablet or vmmouse puts it somewhere (absolute, as
// fractions of the screen). There is one pointer, input.ts's. Keys go down
// once and up once: a keyboard's own repeats (PS/2's typematic) are dropped
// there, and input.ts repeats held keys itself (USB keyboards don't).
//
// Drivers run in agents of their own (hw/agent.ts): there, events go to
// agent 0 as news, and the locks come from it.
import { handle, isDriverAgent, tell, tellDriverAgents } from "@/hw/link";

/**
 * Pointer events' `buttons` are 1 left, 2 right, 4 middle; `wheel` is in
 * notches, positive toward the user (scrolling down); `pan`, a horizontal
 * wheel's (where there's one), in notches too, positive to the right.
 */
export type InputEvent =
  | { type: "key"; code: string; down: boolean }
  /** The pointer moved by (dx, dy), in the device's counts (about pixels), y down. */
  | {
      type: "move";
      dx: number;
      dy: number;
      buttons: number;
      wheel: number;
      pan?: number;
    }
  /** The pointer is at (x, y), fractions of the screen's width and height in [0, 1). */
  | {
      type: "position";
      x: number;
      y: number;
      buttons: number;
      wheel: number;
      pan?: number;
    };

export type InputSource = {
  name: string;
  /** Reads what the device has (for polling): its events. */
  poll(): InputEvent[];
  /** Whether it has something waiting (for polling). */
  pending(): boolean;
};

/** The keyboard lights: what input.ts says the locks are (Compose and Kana: where something says). */
export type Leds = {
  numLock: boolean;
  capsLock: boolean;
  scrollLock: boolean;
  compose?: boolean;
  kana?: boolean;
};

const sources: InputSource[] = [];
let leds: Leds = { numLock: true, capsLock: false, scrollLock: false };
const ledSinks = new Set<(l: Leds) => void>();

/** Keyboard drivers: `f` lights the LEDs, now and whenever the locks change; returns how to stop. */
export function watchLeds(f: (l: Leds) => void): () => void {
  ledSinks.add(f);
  f(leds);
  return () => void ledSinks.delete(f);
}

/** input.ts: the locks changed. */
export function setLeds(l: Leds): void {
  leds = l;
  for (const f of ledSinks) f(l);
  if (!isDriverAgent()) tellDriverAgents("leds", l);
}
let sink: ((events: InputEvent[]) => void) | null = null;

export function addInputSource(s: InputSource): void {
  sources.push(s);
}

export function removeInputSource(s: InputSource): void {
  const i = sources.indexOf(s);
  if (i >= 0) sources.splice(i, 1);
}

export function inputSources(): readonly InputSource[] {
  return sources;
}

/** Where events go from now on. */
export function setInputSink(f: ((events: InputEvent[]) => void) | null): void {
  sink = f;
}

/** Drivers: events to deliver. */
export function emitInput(events: InputEvent[]): void {
  if (!events.length) return;
  if (isDriverAgent()) tell(0, "input", events);
  else if (sink !== null) sink(events);
}

handle("input", (_from, events: InputEvent[]) => emitInput(events));
handle("leds", (_from, l: Leds) => setLeds(l));

/** Polls every source (no interrupts). */
export function pollInput(): void {
  for (const s of sources) emitInput(s.poll());
}

export function inputPending(): boolean {
  return sources.some((s) => s.pending());
}
