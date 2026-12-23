// The desktop shell: React on the framebuffer, with the keyboard and mouse.
// Booted normally it runs forever in real time; with -fw_cfg opt/jsos/script
// (make test) it runs ./script on the virtual clock and returns, checking
// every repaint.
import {
  bootOption,
  gcStats,
  print,
  profileDump,
  profileStart,
} from "jsos:intrinsics";
import { screen } from "@/fb";
import {
  autoScale,
  findMode,
  followedMode,
  sameMode,
  setDisplayMode,
  setDisplayScale,
  usableScale,
  useDisplay,
} from "@/display";
import type { Mode } from "@/display";
import { onPowerButton } from "@/hw/acpi/events";
import { runEventLoop, setHost } from "@/globals";
import { machineHost } from "@/input";
import { render } from "@/react-fb";
import type { Problem, Root } from "@/react-fb";
import { findAccount } from "@/accounts";
import { waitFor } from "@/hw/wait";
import { endFiles, shutDown } from "@/shutdown";
import { logOff, logOn, onSession, useSession } from "@/session";
import { whenShutdown } from "@/posix/service";
import { startPrograms } from "./programs";
import { CrashGuard } from "./crash";
import { Shell } from "./desktop";
import { Logon } from "./logon";
import type { End } from "./logon";
import { loadSettings, sessionTheme } from "./settings";
import { log } from "./log";
import { runScript } from "./script";
import { recordFrame } from "./stats";
import { addSpans, clock, report, span } from "@/profile";
import { PALETTES } from "./theme";

function describeProblem(p: Problem): string {
  if (p.kind === "stale")
    return `frame ${p.frame} left ${p.pixels} stale pixels in ${p.w}x${p.h} at ${p.x},${p.y}`;
  const sides = (["left", "top", "right", "bottom"] as const)
    .filter((s) => p[s] > 0)
    .map((s) => `${p[s]} px ${s}`);
  return `frame ${p.frame}: a ${p.box.w}x${p.box.h} box in ${p.where} sticks out ${sides.join(", ")}`;
}

/** The display is as who logs on left it, or (who never changed it) as it was at first: in the mode its adapter prefers by now, where it followed that. */
function keepDisplay(first: Mode, scale: number): void {
  const followed = followedMode() !== undefined;
  onSession({
    begin: async (user) => {
      const v = await loadSettings("display", user);
      const o =
        v !== null && typeof v === "object"
          ? (v as { scale?: unknown; mode?: unknown })
          : {};
      const { adapter } = useDisplay.getState();
      const m = o.mode as Mode | null | undefined;
      const found =
        adapter !== null && m !== null && typeof m === "object"
          ? findMode(adapter.modes, m)
          : undefined;
      const mode =
        found !== undefined
          ? found
          : ((followed ? adapter?.preferred : followedMode()) ??
            findMode(adapter?.modes ?? [], first) ??
            first);
      if (
        !sameMode(mode, useDisplay.getState().mode) &&
        !usableScale(mode, useDisplay.getState().scale)
      )
        setDisplayScale(100);
      if (!sameMode(mode, useDisplay.getState().mode)) setDisplayMode(mode);
      // (Not one that would leave too small a desktop to undo it in.)
      const p = typeof o.scale === "number" ? o.scale : scale;
      if (
        p !== useDisplay.getState().scale &&
        p >= 100 &&
        usableScale(useDisplay.getState().mode, p)
      )
        setDisplayScale(p);
    },
  });
}

export function desktop(): void {
  const s = screen();
  if (s === null) {
    print("no framebuffer, so no desktop");
    return;
  }
  const scripted = bootOption("script") !== undefined;
  // -fw_cfg opt/jsos/mode=WIDTHxHEIGHTxBPP: start in that mode, if the display adapter has it.
  const wanted = /^(\d+)x(\d+)x(\d+)$/.exec(bootOption("mode") ?? "");
  if (wanted !== null) {
    const m: Mode = {
      width: Number(wanted[1]),
      height: Number(wanted[2]),
      bpp: Number(wanted[3]),
    };
    const { adapter } = useDisplay.getState();
    const found = adapter === null ? undefined : findMode(adapter.modes, m);
    if (found !== undefined) setDisplayMode(found);
  }
  // The UI scale: -fw_cfg opt/jsos/scale=PERCENT, else what Display
  // Properties saved of who logs on (with the mode it saved), else by the
  // screen's shape.
  const asked = Number(bootOption("scale") ?? NaN);
  if (asked >= 100) setDisplayScale(asked);
  else {
    setDisplayScale(
      autoScale(
        useDisplay.getState().mode.width,
        useDisplay.getState().mode.height,
        useDisplay.getState().monitor,
      ),
    );
    if (!scripted)
      keepDisplay(useDisplay.getState().mode, useDisplay.getState().scale);
  }
  print(
    `--- TypeScriptOS desktop (${scripted ? "scripted" : "interactive"}) ---`,
  );
  // -fw_cfg opt/jsos/logon=NAME: who's logged on from the start (they must have no password); the scripted session is the first person's.
  const logon = bootOption("logon") ?? (scripted ? "user" : undefined);
  if (logon !== undefined && findAccount(logon)?.password === "none")
    waitFor(logOn(logon), 5000);
  void startPrograms();
  let root: Root | null = null;
  const onEnd = (what: End) => {
    log(
      "shell",
      what === "shutdown"
        ? "shutting down"
        : what === "restart"
          ? "restarting"
          : "logging off",
    );
    if (what === "logoff") void logOff();
    else if (scripted) {
      if (root !== null) root.unmount();
    } else shutDown(what === "restart");
  };
  // The power button shuts down the way the start menu does; programs can, too.
  if (!scripted) onPowerButton(() => onEnd("shutdown"));
  whenShutdown(shutDown);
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
  // Exceptions get Windows 9x's blue error screen. The desktop is the
  // screen's size, which a new display mode (Display Properties) changes.
  // Nobody's is the logon screen; a session's is its own, and goes with it.
  const Sized = () => {
    const { width, height } = useDisplay((d) => d.size);
    const number = useSession((s) => s.number);
    const someone = useSession((s) => s.user !== null);
    return (
      <CrashGuard width={width} height={height}>
        {someone ? (
          <Shell
            key={number}
            width={width}
            height={height}
            onEnd={onEnd}
            saverAfter={scripted ? undefined : 120000}
          />
        ) : (
          <Logon
            key={number}
            width={width}
            height={height}
            theme={sessionTheme()}
            onShutdown={() => onEnd("shutdown")}
          />
        )}
      </CrashGuard>
    );
  };
  const fbScreen = s;
  root = render(<Sized />, {
    background: PALETTES[sessionTheme().look].crust,
    onFrame: (st) => recordFrame(st, fbScreen.width * fbScreen.height),
    verify: verify ? (p) => log("render", describeProblem(p)) : undefined,
  });
  // The root's box follows the screen to its new size, repainted whole.
  useDisplay.subscribe((d, prev) => {
    if (root !== null && (d.size !== prev.size || d.mode.bpp !== prev.mode.bpp))
      root.resize({
        pixels: fbScreen.pixels,
        width: fbScreen.width,
        height: fbScreen.height,
      });
  });
  if (scripted) {
    // Unmounting stops the clock and the other timers, so the loop can end.
    runScript(() => {
      // What the session wrote to disks goes to them, as at shutdown.
      waitFor(endFiles(), 5000);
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
        log(
          "perf",
          `gc: ${n} collections, ${gc.fullCollections - gc0.fullCollections} of them full`,
        );
        log(
          "perf",
          `gc heap: ${mib(gc.live)} MiB live (${mib(gc.peakLive)} at most), ${mib(gc.heap)} MiB from the platform`,
        );
        profileDump();
      }
    });
    runEventLoop();
    return;
  }
  setHost(machineHost());
  runEventLoop();
}
