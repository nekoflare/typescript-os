// The desktop shell: React on the framebuffer, with the keyboard and mouse.
// Booted normally it runs forever in real time; with -fw_cfg opt/jsos/script
// (make test) it runs ./script on the virtual clock and returns, checking
// every repaint.
import { bootOption, gcStats, print, profileDump, profileStart } from "jsos:intrinsics";
import { screen } from "../fb";
import { useDisplay } from "../display";
import { onPowerButton } from "../hw/events";
import { powerOff } from "../hw/power";
import { runEventLoop, setHost } from "../globals";
import { machineHost } from "../input";
import { render } from "../react-fb";
import type { Problem, Root } from "../react-fb";
import { CrashGuard } from "./crash";
import { Shell } from "./desktop";
import { log } from "./log";
import { runScript } from "./script";
import { recordFrame } from "./stats";
import { addSpans, clock, report, span } from "../profile";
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
  print(`--- TypeScriptOS desktop (${scripted ? "scripted" : "interactive"}) ---`);
  let root: Root | null = null;
  const onShutdown = () => {
    log("shell", "shutting down");
    if (!scripted) powerOff();
    else if (root !== null) root.unmount();
  };
  // The power button shuts down the way the start menu does.
  if (!scripted) onPowerButton(onShutdown);
  // Checking every frame's repaint against a full one is slow, so only the
  // scripted boot does it, or one with -fw_cfg opt/jsos/verify.
  // -fw_cfg opt/jsos/perf (make perf): the scripted session unchecked, timed.
  const perf = bootOption("perf") !== undefined;
  const verify = (scripted && !perf) || bootOption("verify") !== undefined;
  const start = clock();
  const gc0 = gcStats();
  if (perf) profileStart(10000);
  // The screen saver comes on after two minutes without input; not in the
  // scripted session, whose clock is virtual.
  // -fw_cfg opt/jsos/look=classic|original|modern: the look to start in.
  const asked = bootOption("look");
  const look = asked === "classic" || asked === "original" || asked === "modern" ? asked : DEFAULT_THEME.look;
  // Exceptions get Windows 9x's blue error screen. The desktop is the
  // screen's size, which a new display mode (Display Properties) changes.
  const Sized = () => {
    const { width, height } = useDisplay((d) => d.mode);
    return (
      <CrashGuard width={width} height={height}>
        <Shell width={width} height={height} onShutdown={onShutdown} saverAfter={scripted ? undefined : 120000} look={look} />
      </CrashGuard>
    );
  };
  const fbScreen = s;
  root = render(<Sized />, {
    background: PALETTES[look].crust,
    onFrame: (st) => recordFrame(st, fbScreen.width * fbScreen.height),
    verify: verify ? (p) => log("render", describeProblem(p)) : undefined,
  });
  // The root's box follows the screen to its new size, repainted whole.
  useDisplay.subscribe((d, prev) => {
    if (root !== null && (d.mode.width !== prev.mode.width || d.mode.height !== prev.mode.height || d.mode.bpp !== prev.mode.bpp))
      root.resize({ pixels: fbScreen.pixels, width: fbScreen.width, height: fbScreen.height });
  });
  if (scripted) {
    // Unmounting stops the clock and the other timers, so the loop can end.
    runScript(() => {
      if (root !== null) root.unmount();
      log("shell", "script done");
      if (perf) {
        span("session", start);
        // Collections during the session (the maxes may be from boot).
        const gc = gcStats();
        const n = gc.collections - gc0.collections;
        addSpans("gc", gc.pauseMs - gc0.pauseMs, n, gc.maxPauseMs);
        addSpans("gc: sweep", gc.sweepMs - gc0.sweepMs, n, gc.maxSweepMs);
        for (const line of report()) log("perf", line);
        const mib = (b: number) => String(Math.round(b / 10485.76) / 100);
        log("perf", `gc heap: ${mib(gc.live)} MiB live (${mib(gc.peakLive)} at most), ${mib(gc.heap)} MiB from the platform`);
        profileDump();
      }
    });
    runEventLoop();
    return;
  }
  setHost(machineHost());
  runEventLoop();
}
