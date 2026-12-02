// Agents: a self-test at boot of the scheduler (platform/agent.c) and of
// workers (globals.ts): one that computes is preempted for the main
// program, messages are structured clones both ways (SharedArrayBuffers'
// memory shared), an exception a worker
// doesn't catch reaches its creator, and terminate() ends one that hangs.
import { agentsQuiet } from "jsos:intrinsics";
import { sleep, waitFor } from "./hw/wait";

/** Something of every kind a structured clone keeps. */
function sample(): Record<string, unknown> {
  const buffer = new ArrayBuffer(8);
  const o: Record<string, unknown> = {
    s: "héllo ☃ 😀",
    a: [1, , "x", undefined, null, true],
    m: new Map([["k", new Set([1, 2])]]),
    f: new Float64Array([1.5, NaN, -0]),
    views: [new Uint8Array(buffer, 0, 4), new DataView(buffer, 4, 4)],
    e: new TypeError("t"),
    r: /a+b/gi,
  };
  o.self = o;
  return o;
}

function intact(c: Record<string, any>): boolean {
  const a = c.a as unknown[];
  return (
    c.s === "héllo ☃ 😀" &&
    a.length === 6 &&
    !(1 in a) &&
    a[2] === "x" &&
    3 in a &&
    a[3] === undefined &&
    a[4] === null &&
    a[5] === true &&
    c.m instanceof Map &&
    c.m.get("k") instanceof Set &&
    c.m.get("k").has(2) &&
    c.f instanceof Float64Array &&
    c.f[0] === 1.5 &&
    Number.isNaN(c.f[1]) &&
    Object.is(c.f[2], -0) &&
    c.views[0] instanceof Uint8Array &&
    c.views[1] instanceof DataView &&
    c.views[0].buffer === c.views[1].buffer &&
    c.views[1].byteOffset === 4 &&
    c.e instanceof TypeError &&
    c.e.message === "t" &&
    c.r instanceof RegExp &&
    c.r.source === "a+b" &&
    c.r.flags === "gi" &&
    c.self === c
  );
}

export function agentSelfTest(): string[] {
  const out: string[] = [];
  const worker = new Worker(new URL("./workers/selftest.ts", import.meta.url));

  // The worker computes for 50 ms; the main program sleeps 5 ms meanwhile.
  let reply: { echo: Record<string, unknown> } | null = null;
  const replied = new Promise<void>((resolve) => {
    worker.onmessage = (e) => {
      reply = e.data;
      resolve();
    };
  });
  worker.postMessage({ cmd: "compute", ms: 50, echo: sample() });
  waitFor(sleep(5), 1000);
  const early = reply === null;
  waitFor(replied, 2000);
  const got = reply as { echo: Record<string, unknown> } | null;
  if (got === null) return [...out, "agents: the worker never replied"];
  out.push(
    early
      ? "agents: the main program ran while a worker computed"
      : "agents: the worker wasn't preempted",
  );
  out.push(
    `agents: a structured clone came back ${intact(got.echo) ? "intact" : "CHANGED"}`,
  );

  // Shared memory: the worker adds 41 to what's there, in place.
  const ints = new Int32Array(new SharedArrayBuffer(16));
  ints[0] = 1;
  let shared = -1;
  const wrote = new Promise<void>((resolve) => {
    worker.onmessage = (e) => {
      shared = e.data.shared;
      resolve();
    };
  });
  worker.postMessage({ cmd: "share", ints });
  waitFor(wrote, 2000);
  out.push(
    shared === 42 && ints[0] === 42
      ? "agents: a worker wrote into shared memory"
      : `agents: shared memory isn't (${shared}, ${ints[0]})`,
  );

  // React in the worker, drawn into a surface in shared memory.
  const W = 200;
  const H = 30;
  const surface = new Uint32Array(new SharedArrayBuffer(W * H * 4));
  let frame: number[] | null = null;
  const drew = new Promise<void>((resolve) => {
    worker.onmessage = (e) => {
      frame = e.data.frame;
      resolve();
    };
  });
  worker.postMessage({ cmd: "render", pixels: surface, width: W, height: H });
  waitFor(drew, 5000);
  let light = 0;
  for (let i = 0; i < W * H; i++) if ((surface[i] & 0xff) > 0xc0) light++;
  const f = frame as number[] | null;
  out.push(
    f !== null && surface[0] === 0xff204080 && light > 50
      ? `agents: a worker rendered React into shared memory (frame ${f.join(",")})`
      : `agents: a worker's React frame is wrong (${f}, ${(surface[0] >>> 0).toString(16)}, ${light} light pixels)`,
  );

  let error = "";
  const failed = new Promise<void>((resolve) => {
    worker.onerror = (e) => {
      error = e.message;
      e.preventDefault();
      resolve();
    };
  });
  worker.postMessage({ cmd: "throw" });
  waitFor(failed, 2000);
  out.push(
    `agents: a worker's exception reached its creator: ${error || "NOT"}`,
  );

  worker.postMessage({ cmd: "hang" });
  waitFor(sleep(5), 1000);
  worker.terminate();
  out.push(
    agentsQuiet()
      ? "agents: terminated a worker stuck in a loop"
      : "agents: a terminated worker still runs",
  );
  return out;
}
