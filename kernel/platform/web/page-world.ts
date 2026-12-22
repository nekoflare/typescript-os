// The worker a web page's scripts run in, in its sandbox (page.ts): given
// its line to Internet Explorer, it becomes the page's world
// (src/shell/apps/ie/dom/world.ts). The page's own workers are started from
// it too, by that, and are told what they are (dom/workers.ts).
import { beginWorker } from "@/shell/apps/ie/dom/workers";
import { begin } from "@/shell/apps/ie/dom/world";

addEventListener(
  "message",
  (e) => {
    const { data } = e as MessageEvent;
    if ("worker" in data) beginWorker(data);
    else begin(data);
  },
  { once: true },
);
