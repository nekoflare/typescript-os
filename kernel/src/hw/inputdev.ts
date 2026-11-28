// Between input drivers (ps2.ts) and what consumes their events (input.ts,
// which hands them to react-fb): drivers register a source and emit events
// from their interrupt handlers; the consumer sets the sink. Events that
// come before there's a sink are dropped (nobody is looking yet). Without
// interrupts, the consumer polls the sources.

export type InputEvent =
  | { type: "key"; code: string; down: boolean }
  /** An absolute position on the screen (drivers keep the pointer). */
  | { type: "pointer"; x: number; y: number; buttons: number; wheel: number };

export type InputSource = {
  name: string;
  /** Reads what the device has (for polling): its events. */
  poll(): InputEvent[];
  /** Whether it has something waiting (for polling). */
  pending(): boolean;
};

const sources: InputSource[] = [];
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
  if (events.length && sink !== null) sink(events);
}

/** Polls every source (no interrupts). */
export function pollInput(): void {
  for (const s of sources) emitInput(s.poll());
}

export function inputPending(): boolean {
  return sources.some((s) => s.pending());
}
