// Calls and news between drivers' agents and agent 0 (hw/agent.ts, and
// the layers' halves in drivers' agents: net/nic.ts, aud/pcm.ts,
// block/disk.ts, ...): by name, with structured clones for arguments.
//
//   handle("nic.rx", (from, id, frame) => ...);   // what this agent answers
//   tell(agent, "nic.rx", id, frame);            // news: nothing comes back
//   await ask(agent, "disk.read", id, lba, n);   // a promise of the answer
//   askNow(agent, "pcm.start", [format], 1000);  // waits for it, nothing else running
//
// A handler's throw (or a promise of its that rejects) is the asker's: an
// Error with its message, and `fault` and `lba` if it had them (a block
// layer's BlockError). While askNow waits it does what the agent asked
// sends (calls and news, in order: a driver probing asks agent 0 for its
// interrupts); other agents' messages wait until it's done.
import { timeNow } from "jsos:intrinsics";
import { deserialize } from "@/clone";
import { awaitPeer, onPeer, postPeer } from "@/globals";

const CALL = 40;
const ANSWER = 41;
const NEWS = 42;

type Handler = (from: number, ...args: any[]) => unknown;
type Failure = { message: string; fault?: string; lba?: number };

const handlers = new Map<string, Handler>();
let inDriverAgent = false;

/** Whether this is a driver's agent (hw/driver-agent.ts): the layers' halves here pass what drivers give them on to agent 0. */
export function isDriverAgent(): boolean {
  return inDriverAgent;
}
export function becomeDriverAgent(): void {
  inDriverAgent = true;
}

/** Agent 0: the drivers' agents there are (hw/agent.ts starts them). */
const driverAgents = new Set<number>();
export function addDriverAgent(n: number): void {
  driverAgents.add(n);
}
/** Agent 0: news for every driver's agent. */
export function tellDriverAgents(name: string, ...args: unknown[]): void {
  for (const n of driverAgents) tell(n, name, ...args);
}
/** Agent 0: asks every driver's agent, waiting at most `ms` for each: the answers of those that gave one. */
export function askDriverAgents(
  name: string,
  args: unknown[],
  ms: number,
): unknown[] {
  const out: unknown[] = [];
  for (const n of driverAgents) {
    try {
      out.push(askNow(n, name, args, ms));
    } catch {
      // (Busy, or gone.)
    }
  }
  return out;
}
const asked = new Map<
  number,
  { resolve(v: unknown): void; reject(e: unknown): void }
>();
let nextId = 1;

/** What this agent does when asked `name` (or told it). */
export function handle(name: string, f: Handler): void {
  handlers.set(name, f);
}

/** News for agent `to`: whether there's such an agent. */
export function tell(to: number, name: string, ...args: unknown[]): boolean {
  return postPeer(to, NEWS, [name, args]);
}

/** Asks agent `to`: its answer. */
export function ask(
  to: number,
  name: string,
  ...args: unknown[]
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    asked.set(id, { resolve, reject });
    if (postPeer(to, CALL, [id, name, args])) return;
    asked.delete(id);
    reject(new Error(`${name}: agent ${to} is gone`));
  });
}

function failure(e: unknown): Failure {
  if (!(e instanceof Error)) return { message: String(e) };
  const f: Failure = { message: e.message };
  const x = e as Error & { fault?: unknown; lba?: unknown };
  if (typeof x.fault === "string") f.fault = x.fault;
  if (typeof x.lba === "number") f.lba = x.lba;
  return f;
}

function failed(f: Failure): Error {
  return Object.assign(
    new Error(f.message),
    f.fault !== undefined ? { fault: f.fault } : {},
    f.lba !== undefined ? { lba: f.lba } : {},
  );
}

/**
 * Waits (nothing else of this agent's running) for agent `to`'s answer, at
 * most `ms` milliseconds; throws its throw, or if it doesn't answer. An
 * answer that comes after that is `late`'s (undefined, if it's a throw).
 */
export function askNow(
  to: number,
  name: string,
  args: unknown[],
  ms = Infinity,
  late?: (value: unknown) => void,
): unknown {
  const id = nextId++;
  if (!postPeer(to, CALL, [id, name, args]))
    throw new Error(`${name}: agent ${to} is gone`);
  // (As ask's: what's done meanwhile may ask the same agent and wait, and this answer come then.)
  let answer: (() => unknown) | null = null;
  asked.set(id, {
    resolve: (v) => (answer = () => v),
    reject(e) {
      answer = () => {
        throw e;
      };
    },
  });
  const done = awaitPeer(
    to,
    timeNow() + ms,
    (kind, data) => {
      if (kind === ANSWER) {
        const [aid, how, value] = deserialize(data) as [
          number,
          string,
          unknown,
        ];
        answered(aid, how, value);
        return true;
      }
      if (kind === CALL || kind === NEWS) {
        received(to, kind, data);
        return true;
      }
      return false;
    },
    () => answer !== null,
  );
  if (!done || answer === null) {
    if (late === undefined) asked.delete(id);
    else asked.set(id, { resolve: late, reject: () => late(undefined) });
    throw new Error(`${name}: agent ${to} didn't answer`);
  }
  return (answer as () => unknown)();
}

function answered(id: number, how: string, value: unknown): void {
  const p = asked.get(id);
  if (p === undefined) return; // (asked with askNow, which gave up)
  asked.delete(id);
  if (how === "ok") p.resolve(value);
  else p.reject(failed(value as Failure));
}

function received(from: number, kind: number, data: Uint8Array): void {
  if (kind === NEWS) {
    const [name, args] = deserialize(data) as [string, unknown[]];
    const f = handlers.get(name);
    if (f !== undefined) f(from, ...args);
    return;
  }
  const [id, name, args] = deserialize(data) as [number, string, unknown[]];
  const f = handlers.get(name);
  const answer = (how: string, value: unknown): void =>
    void postPeer(from, ANSWER, [id, how, value]);
  if (f === undefined)
    return answer("error", { message: `nobody here answers ${name}` });
  let r: unknown;
  try {
    r = f(from, ...args);
  } catch (e) {
    return answer("error", failure(e));
  }
  if (r instanceof Promise)
    r.then(
      (v) => answer("ok", v),
      (e) => answer("error", failure(e)),
    );
  else answer("ok", r);
}

onPeer((from, kind, data) => {
  if (kind === ANSWER) {
    const [id, how, value] = deserialize(data) as [number, string, unknown];
    answered(id, how, value);
  } else if (kind === CALL || kind === NEWS) received(from, kind, data);
});
