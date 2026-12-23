// The POSIX agent's module (service.ts starts it), but on the web. All it does is
// import() what the agent is, agent.ts: that and what only it needs (the POSIX
// kernel, Wayland's server) can be a part of the kernel that's loaded when it's
// used, as it's of no use without a userland (kernel/libraries.json: psxcore).
// What comes until it's there is kept for it.
import type { FromPosix } from "./protocol";

const early: MessageEvent[] = [];
onmessage = (e) => void early.push(e);

import("./agent").then(
  () => {
    // (It has put its own there.)
    for (const e of early) self.onmessage?.(e);
  },
  (e: unknown) => {
    // (Why a library can't be had is the cause of import()'s own error.)
    const why = e instanceof Error && e.cause instanceof Error ? e.cause : e;
    postMessage({
      type: "missing",
      why: why instanceof Error ? why.message : String(why),
    } satisfies FromPosix);
  },
);
