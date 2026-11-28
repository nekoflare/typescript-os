// The desktop shell: React on the framebuffer, with the keyboard and mouse.
// Booted normally it runs forever in real time; with -fw_cfg opt/jsos/script
// (make test) it runs ./script on the virtual clock and returns, checking
// every repaint.
import { bootOption, fbCursor, print } from "jsos:intrinsics";
import { screen } from "../fb";
import { powerOff } from "../hw/power";
import { runEventLoop, setHost } from "../globals";
import { machineHost } from "../input";
import { render } from "../react-fb";
import type { Problem, Root } from "../react-fb";
import { Shell } from "./desktop";
import { log } from "./log";
import { runScript } from "./script";
import { recordFrame } from "./stats";
import { DEFAULT_THEME, PALETTES } from "./theme";

function describeProblem(p: Problem): string {
  if (p.kind === "stale") return `frame ${p.frame} left ${p.pixels} stale pixels in ${p.w}x${p.h} at ${p.x},${p.y}`;
  const sides = (["left", "top", "right", "bottom"] as const).filter((s) => p[s] > 0).map((s) => `${p[s]} px ${s}`);
  return `frame ${p.frame}: a ${p.box.w}x${p.box.h} box in ${p.where} sticks out ${sides.join(", ")}`;
}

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
  // Checking every frame's repaint against a full one is slow, so only the
  // scripted boot does it, or one with -fw_cfg opt/jsos/verify.
  const verify = scripted || bootOption("verify") !== undefined;
  root = render(<Shell width={s.width} height={s.height} onShutdown={onShutdown} />, {
    background: PALETTES[DEFAULT_THEME.look].crust,
    onFrame: (st) => recordFrame(st, s.width * s.height),
    verify: verify ? (p) => log("render", describeProblem(p)) : undefined,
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
