// The agents self-test's worker (src/agents.ts): computes without ever
// giving the CPU up and sends the message's `echo` back, writes into
// shared memory, renders React into it, throws, or hangs.
import { timeNow } from "jsos:intrinsics";
import { createElement } from "react";
import { newScreen } from "@/fb";
import { Text, View, render } from "@/react-fb";

type Command =
  | { cmd: "compute"; ms: number; echo: unknown }
  | { cmd: "share"; ints: Int32Array }
  | { cmd: "render"; pixels: Uint32Array; width: number; height: number }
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
  } else if (c.cmd === "render") {
    // React, laid out and drawn here, into the creator's memory.
    const screen = newScreen(
      { pixels: c.pixels, width: c.width, height: c.height },
      {
        present: (x0, y0, x1, y1) => postMessage({ frame: [x0, y0, x1, y1] }),
        cursor() {},
      },
    );
    render(
      createElement(
        View,
        { style: { flexGrow: 1, backgroundColor: 0x204080, padding: 4 } },
        createElement(
          Text,
          { style: { color: 0xffffff } },
          "Hello from a worker",
        ),
      ),
      { screen },
    );
  } else if (c.cmd === "throw") {
    throw new Error("thrown on purpose");
  } else {
    for (;;) {}
  }
};
