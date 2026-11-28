// The desktop shell: React on the framebuffer, with the keyboard and mouse.
// Booted normally it runs forever in real time; with -fw_cfg opt/jsos/script
// (make test) it runs ./script on the virtual clock and returns.
import { bootOption, fbCursor, print } from "jsos:intrinsics";
import { screen } from "../fb";
import { powerOff } from "../hw/power";
import { runEventLoop, setHost } from "../globals";
import { machineHost } from "../input";
import { render } from "../react-fb";
import type { Root } from "../react-fb";
import { Shell } from "./desktop";
import { log } from "./log";
import { runScript } from "./script";
import { recordCommit } from "./stats";
import { C } from "./theme";

export function desktop(): void {
  const s = screen();
  if (s === null) {
    print("no framebuffer, so no desktop");
    return;
  }
  const scripted = bootOption("script") !== undefined;
  print(`--- jsOS desktop (${scripted ? "scripted" : "interactive"}) ---`);
  let root: Root | null = null;
  const onShutdown = () => {
    log("shell", "shutting down");
    if (!scripted) powerOff();
    else if (root !== null) root.unmount();
  };
  root = render(<Shell width={s.width} height={s.height} onShutdown={onShutdown} />, {
    background: C.crust,
    onCommit: (st) => recordCommit(st, s.width * s.height),
  });
  if (scripted) {
    // Unmounting stops the clock and the other timers, so the loop can end.
    runScript(() => {
      if (root !== null) root.unmount();
      log("shell", "script done");
    });
    runEventLoop();
    return;
  }
  fbCursor(s.width >> 1, s.height >> 1);
  setHost(machineHost());
  runEventLoop();
}
