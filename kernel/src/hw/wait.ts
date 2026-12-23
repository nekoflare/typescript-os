// Waiting, for drivers: sleep(ms) is a promise that resolves after `ms`
// milliseconds of real time (the TSC), whatever the event loop's clock
// does: the scripted boot's setTimeout runs on virtual time, but a device
// being reset takes the time it takes. Due sleeps are resolved where
// interrupts are dispatched: the Host's poll (input.ts; a driver's agent's,
// hw/driver-agent.ts) and, at boot,
// waitFor, which runs interrupts, workers' messages and promise jobs until a promise settles
// (drivers' `ready`, before the desktop starts: device.ts settleDevices).
import {
  agentWait,
  irqWait,
  print,
  runMicrotasks,
  timeNow,
} from "jsos:intrinsics";
import { deliverMessages } from "@/globals";
import { dispatch, interruptsRunning } from "./irq/irq";

type Sleeper = { at: number; resolve: () => void };
let sleepers: Sleeper[] = [];

/** Resolves after `ms` milliseconds of real time. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    sleepers.push({ at: timeNow() + Math.max(0, ms), resolve });
  });
}

/**
 * A sleep that can be called off: a timeout that usually isn't needed
 * (`cancel()` takes it out of the list, and `done` then never resolves).
 */
export function timer(ms: number): { done: Promise<void>; cancel(): void } {
  let sleeper: Sleeper | null = null;
  const done = new Promise<void>((resolve) => {
    sleeper = { at: timeNow() + Math.max(0, ms), resolve };
    sleepers.push(sleeper);
  });
  return {
    done,
    cancel: () => {
      const i = sleepers.indexOf(sleeper!);
      if (i >= 0) sleepers.splice(i, 1);
    },
  };
}

/** Resolves the sleeps that are due, in the order they were due. */
export function runTimers(): void {
  if (!sleepers.length) return;
  const now = timeNow();
  const due = sleepers.filter((s) => s.at <= now);
  if (!due.length) return;
  due.sort((a, b) => a.at - b.at);
  sleepers = sleepers.filter((s) => s.at > now);
  for (const s of due) s.resolve();
}

/** When the next sleep is due (Infinity: none). */
export function nextTimer(): number {
  let at = Infinity;
  for (const s of sleepers) if (s.at < at) at = s.at;
  return at;
}

function drain(): void {
  for (;;) {
    try {
      runMicrotasks();
      return;
    } catch (e) {
      print(`Uncaught ${e}`);
    }
  }
}

/**
 * Runs interrupts, sleeps and promise jobs until `p` settles or `ms`
 * milliseconds pass (outside the event loop: at boot). Whether it settled.
 */
export function waitFor(p: Promise<unknown>, ms: number): boolean {
  let done = false;
  const settled = (): void => {
    done = true;
  };
  p.then(settled, settled);
  const until = timeNow() + ms;
  const irqs = interruptsRunning();
  for (;;) {
    if (irqs) dispatch();
    runTimers();
    deliverMessages();
    drain();
    if (done) return true;
    if (timeNow() >= until) return false;
    const next = Math.min(until, nextTimer());
    if (irqs) irqWait(next);
    // The web's agents have no interrupts but messages (the page's input).
    else if (__JSOS_ARCH__ === "web") agentWait(next);
    else while (timeNow() < next) {}
  }
}
