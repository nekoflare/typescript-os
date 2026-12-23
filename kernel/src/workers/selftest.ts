// The agents self-test's worker (src/agents.ts): computes without ever
// giving the CPU up and sends the message's `echo` back, writes into
// shared memory, throws, or hangs.
import { timeNow } from "jsos:intrinsics";

type Command =
  | { cmd: "compute"; ms: number; echo: unknown }
  | { cmd: "share"; ints: Int32Array }
  | { cmd: "throw" }
  | { cmd: "hang" };

onmessage = (e: MessageEvent<Command>) => {
  const c = e.data;
  if (c.cmd === "compute") {
    const end = timeNow() + c.ms;
    while (timeNow() < end) {}
    postMessage({ echo: c.echo });
  } else if (c.cmd === "share") {
    c.ints[0] += 41;
    postMessage({ shared: c.ints[0] });
  } else if (c.cmd === "throw") {
    throw new Error("thrown on purpose");
  } else {
    for (;;) {}
  }
};
