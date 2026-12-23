// The worker of the self-test of drawing (src/agents.ts, drawingSelfTest):
// React, laid out and drawn here, into its creator's memory.
import { createElement } from "react";
import { newScreen } from "@/fb";
import { Text, View, render } from "@/react-fb";

type Surface = { pixels: Uint32Array; width: number; height: number };

onmessage = (e: MessageEvent<Surface>) => {
  const screen = newScreen(e.data, {
    present: (x0, y0, x1, y1) => postMessage({ frame: [x0, y0, x1, y1] }),
    cursor() {},
  });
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
};
