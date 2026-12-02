// What a driver asks of the power graph for its device, by the names its
// device tree node gives them: clocks by `clock-names` (or index), supplies
// by their property's prefix (`vdd` for `vdd-supply`), power domains and
// resets by theirs. In a driver's agent it's asked of agent 0 (dt.ts),
// which keeps the graph; asking is asynchronous, so a driver does it in its
// `ready`, before it touches the hardware:
//
//   probe(dev) {
//     const p = powerOf(dev);
//     return { ready: p.set({ clocks: { core: { on: true, hz: { min: 48e6, max: 48e6 } } } }).then(() => start()) };
//   }
//
// What a device wants is replaced by each `set` (null: not wanted any
// more), and let go of when its driver lets it go. A driver that can stop
// using a clock or supply for a while (a display, a UART mid-transfer) says
// `quiesce: true` of it and gives an `onQuiesce`: it's asked before
// anything stops, glitches or changes rate under it, and told after.
import type { Device } from "@/hw/device";
import { ask, handle, isDriverAgent } from "@/hw/link";
import type { ClockWant, DomainWant, RailWant, ResetWant } from "./model";

/** What changes under a device being quiesced, by its node's names: a clock stopping, glitching or changing rate, a supply going off or changing voltage. */
export type DtChange = {
  name: string;
  kind: "clock" | "supply";
  what: "stop" | "glitch" | "rate" | "value" | "off";
  before: number;
  after: number;
};

/**
 * What a driver does when what its device uses is about to change under it
 * (for what it wanted with `quiesce: true`): stop using it (a display stops
 * scanning out, a UART drains), then start again, at the new rates. A throw
 * (or a promise that rejects) refuses: the change is given up, where it is.
 */
export type Quiescer = {
  quiesce(changes: DtChange[]): void | Promise<void>;
  /** `aborted`: given up, so not everything in `changes` happened (nor maybe any of it). */
  resume(changes: DtChange[], aborted: boolean): void | Promise<void>;
};

const quiescers = new Map<string, Quiescer>();
let answering = false;

/** Agent 0's: the quiescer a device of its own has. */
export function quiescerOf(path: string): Quiescer | undefined {
  return quiescers.get(path);
}

export type DtWants = {
  clocks?: Record<string, Omit<ClockWant, "kind"> | null>;
  supplies?: Record<string, Omit<RailWant, "kind"> | null>;
  domains?: Record<string, Omit<DomainWant, "kind"> | null>;
  resets?: Record<string, Omit<ResetWant, "kind"> | null>;
};

/** Agent 0's own (dt.ts). */
export type LocalPower = {
  set(dev: Device, w: DtWants): Promise<void>;
  plan(dev: Device, w: DtWants): string;
  up(dev: Device): Promise<void>;
  release(dev: Device): Promise<void>;
};

let local: LocalPower | null = null;
export function setLocalPower(l: LocalPower): void {
  local = l;
}

export type DevicePower = {
  /** Wants these (replacing what it wanted of them); a refusal is thrown, with why. */
  set(w: DtWants): Promise<void>;
  /** What `set(w)` would do, or why it can't, as text; does nothing. */
  plan(w: DtWants): Promise<string>;
  /** Everything the device names that has a provider on: clocks, supplies, domains; resets released. */
  up(): Promise<void>;
  /** Wants nothing any more. */
  release(): Promise<void>;
  /** What to do around changes to what it wanted with `quiesce: true` (null: nothing; such changes then just happen). */
  onQuiesce(q: Quiescer | null): void;
};

function onQuiesce(path: string, q: Quiescer | null): void {
  if (q === null) quiescers.delete(path);
  else quiescers.set(path, q);
  if (!isDriverAgent() || answering) return;
  answering = true;
  handle("pwr.quiesce", (from, p: string, changes: DtChange[]) => {
    if (from !== 0) throw new Error("only agent 0 quiesces");
    return quiescers.get(p)?.quiesce(changes);
  });
  handle(
    "pwr.resume",
    (from, p: string, changes: DtChange[], aborted: boolean) => {
      if (from !== 0) throw new Error("only agent 0 resumes");
      return quiescers.get(p)?.resume(changes, aborted);
    },
  );
}

function here(): LocalPower {
  if (local === null) throw new Error("the power graph isn't started");
  return local;
}

export function powerOf(dev: Device): DevicePower {
  const path = dev.path();
  if (isDriverAgent())
    return {
      set: (w) => ask(0, "pwr.set", path, w).then(() => {}),
      plan: (w) => ask(0, "pwr.plan", path, w) as Promise<string>,
      up: () => ask(0, "pwr.up", path).then(() => {}),
      release: () => ask(0, "pwr.release", path).then(() => {}),
      onQuiesce: (q) => onQuiesce(path, q),
    };
  return {
    set: (w) => here().set(dev, w),
    plan: async (w) => here().plan(dev, w),
    up: () => here().up(dev),
    release: () => here().release(dev),
    onQuiesce: (q) => onQuiesce(path, q),
  };
}
