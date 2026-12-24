// Intel's Arc B580 (Battlemage G21, PCI 8086:e20b): what the card is, its
// display, and its engines. After Linux's drivers xe and i915 (NOTICES.md),
// and only for exactly this card: graphics 20.01, media 13.01, display 14.01.
//
// How far it goes is the boot option `arc` (each has those before it):
//
//   arc=off       nothing: the bootloader's screen, as without a driver
//   arc=look      the default. It only reads: what the card is, and what the
//                 firmware has the display do. (Agent 0 has sized its BARs by
//                 then, as it does every device's: hw/pci/pci.ts.)
//   arc=display   a picture of its own instead of the firmware's, the pointer,
//                 the monitor's EDID
//   arc=gpu       GuC, address spaces, the copy and render engines, and DRM's
//                 `xe` for programs (posix/drm/xe.ts)
//
//   arc.until=STEP   ends after that step, and keeps what there is
//   arc.modes=on     the monitor's other modes can be set
//   arc.slpc=on      GuC has the GT's clock
//   arc.nolog=on     goes on where the log can't be kept
//
// A value it doesn't know counts as `look`, and the log says so.
//
// It goes by steps (STEPS), each of which says in the log what it does before
// it does it, and is on the disk by then: the last line is where it stopped,
// if the machine did. If anything reads as it shouldn't, the driver stops
// there, says so, and leaves what works as it is: first the bootloader's
// picture, then its own.
//
// Never written, nor code that could: the card's flash, fuses, voltages,
// power, thermal and clock limits, its fan; BARs aren't resized and the
// function isn't reset (that wipes video memory, and the picture with it).
// What can be written is what regs/ says may be.
import { bootOption, fbEdid, timeNow } from "jsos:intrinsics";
import { bootFramebuffer } from "@/display-adapter";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { monitorName, parseEdid } from "@/hw/display/edid";
import { COMMAND_BUS_MASTER, pciCommand } from "@/hw/pci/pci";
import { sleep } from "@/hw/wait";
import { factsOf, makeSensors } from "./about";
import type { Known } from "./about";
import { hostL2, l2On, programCaches, readCcsBase } from "./cache";
import { openCopier } from "./copy";
import type { Copier } from "./copy";
import {
  firstFlip,
  handBack,
  registerAdapter,
  snapshot,
  takeDisplay,
} from "./display/display";
import type { Display, Snapshot, Surface } from "./display/display";
import {
  describeTiming,
  lookAtDisplay,
  provePicture,
  refusals,
} from "./display/state";
import type { DisplayState } from "./display/state";
import { watchPipe } from "./display/underruns";
import { holdWells } from "./display/wells";
import { computeMode, enginesOf, setUpEngines } from "./engines";
import type { Engine } from "./engines";
import { makeGgtt } from "./ggtt";
import { recordGoldens } from "./golden";
import {
  coresAGroup,
  endGt,
  gtWorkarounds,
  readTopology,
  release,
  wake,
} from "./gt";
import { GUC_FILE, findGuc } from "./guc/file";
import type { GucFile } from "./guc/file";
import { firstLoad, fullLoad, giveGoldens, tableEntries } from "./guc/guc";
import type { Guc, SavedRegister } from "./guc/guc";
import { startSlpc } from "./guc/slpc";
import { startInterrupts, stopInterrupts } from "./irq";
import { openLog } from "./log";
import {
  clearErrors,
  health,
  isAlive,
  lookAtHealth,
  lookAtMemory,
  lookAtPci,
  stillThere,
} from "./look";
import { serveNative } from "./native";
import { pcodeReady } from "./pcode";
import { makeGpu } from "./queue";
import type { Gpu } from "./queue";
import {
  closeRegisters,
  logRegisters,
  openRegisters,
  pipeAwake,
  steerBy,
} from "./registers";
import {
  emptyJobs,
  reachMemory,
  testCopies,
  testInterrupts,
  testRender,
} from "./selftest";
import { ArcError, LEVELS } from "./types";
import type { BootPicture, Card, Facts, Level, Log, Registers } from "./types";
import { makeVram } from "./vram";

export type Step = {
  readonly name: string;
  readonly level: Level;
  /** Whether it writes anything to the card (openLog's `writes`). */
  readonly writes: boolean;
  /** Its failure isn't the end: it's logged, and the next one comes. */
  readonly optional?: boolean;
  /** Only with that option on. */
  readonly option?: "arc.modes" | "arc.slpc";
};
const look = (name: string, o: Partial<Step> = {}): Step => ({
  name,
  level: "look",
  writes: false,
  ...o,
});
const display = (name: string, o: Partial<Step> = {}): Step => ({
  name,
  level: "display",
  writes: true,
  ...o,
});
const gpu = (name: string, o: Partial<Step> = {}): Step => ({
  name,
  level: "gpu",
  writes: true,
  ...o,
});

/** All there are, in their order; a step's number in the log is its place here, from 1. */
export const STEPS: readonly Step[] = [
  look("pci"), //          look.ts lookAtPci
  look("alive"), //        look.ts isAlive
  look("memory"), //       look.ts lookAtMemory
  look("picture"), //      display/state.ts lookAtDisplay
  look("proof"), //        display/state.ts provePicture
  look("health", { optional: true }), // look.ts health, and the firmware's EDID

  display("snapshot", { writes: false }), // display/display.ts snapshot
  display("underruns"), // display/underruns.ts watchPipe
  display("wells"), //     display/wells.ts holdWells
  display("surface"), //   Display.surface
  display("flip"), //      display/display.ts firstFlip
  display("adapter"), //   display/display.ts registerAdapter
  display("pointer", { optional: true }), // display/cursor.ts makeCursor
  display("edid", { optional: true }), //   Display.readEdid
  display("phy", { optional: true }), //    Display.rehearse
  display("modes", { optional: true, option: "arc.modes" }), // the adapter's, from the EDID

  gpu("firmware", { writes: false }), // guc/file.ts findGuc
  gpu("pcode"), //         pcode.ts pcodeReady
  gpu("wake"), //          gt.ts wake
  gpu("fuses"), //         gt.ts readTopology
  gpu("ccs"), //           cache.ts readCcsBase
  gpu("pat"), //           cache.ts programCaches
  gpu("l2"), //            cache.ts hostL2
  gpu("scratch"), //       Ggtt.fillScratch
  gpu("workarounds"), //   gt.ts gtWorkarounds
  gpu("engines"), //       engines.ts setUpEngines
  gpu("guc-first"), //     guc/guc.ts firstLoad
  gpu("guc"), //           guc/guc.ts fullLoad, then computeMode
  gpu("slpc", { optional: true, option: "arc.slpc" }), // guc/slpc.ts startSlpc
  gpu("empty"), //         selftest.ts emptyJobs
  gpu("dma"), //           selftest.ts reachMemory
  gpu("goldens"), //       golden.ts recordGoldens, guc giveGoldens
  gpu("copies"), //        copy.ts openCopier, selftest.ts testCopies
  gpu("render"), //        selftest.ts testRender
  gpu("interrupts", { optional: true }), // irq.ts, selftest.ts testInterrupts, display/blanks.ts
  gpu("native"), //        native.ts serveNative
];

export type Options = {
  readonly level: Level | "off";
  /** A step's name, or null: all of the level's. */
  readonly until: string | null;
  readonly modes: boolean;
  readonly slpc: boolean;
  readonly nolog: boolean;
  /** What was asked for that there isn't, for the log. */
  readonly unknown: readonly string[];
};

/** `option` is bootOption: what's given to a test is a test's. */
export function readOptions(
  option: (name: string) => string | undefined,
): Options {
  const unknown: string[] = [];
  const read = <T>(
    name: string,
    otherwise: T,
    values: Readonly<Record<string, T>>,
    ifUnknown: T,
  ): T => {
    const v = option(name)?.trim().toLowerCase();
    if (v === undefined) return otherwise;
    if (Object.hasOwn(values, v)) return values[v];
    unknown.push(`${name}=${v}`);
    return ifUnknown;
  };
  const flag = (name: string): boolean =>
    read(name, false, { on: true, off: false }, false);
  let level = read<Options["level"]>(
    "arc",
    "look",
    { off: "off", look: "look", display: "display", gpu: "gpu" },
    "look",
  );
  const steps = Object.fromEntries(STEPS.map((s) => [s.name, s.name]));
  const until = read<string | null>("arc.until", null, steps, "");
  // Who wanted it to end somewhere doesn't want it to go all the way.
  if (until === "" && level !== "off") level = "look";
  return {
    level,
    until: until === "" ? null : until,
    modes: flag("arc.modes"),
    slpc: flag("arc.slpc"),
    nolog: flag("arc.nolog"),
    unknown,
  };
}

/** The driver of one card, from its probe on. */
export interface Arc extends DriverInstance {
  /** "Arc B580, 12 GB, 38 °C, 1920x1080 at 60 Hz, GuC 70.72.1", or which step stopped it and why. */
  status(): string;
  /**
   * With `log=SECONDS`, once all steps are done: the boot waits, and they can
   * be photographed. Without, once `display`'s are: `gpu`'s go on behind the
   * desktop, and are read in /var/log/arc.log.
   */
  readonly ready: Promise<void>;
  /**
   * Neither waits for a message, and each is done before it returns, as
   * nobody waits for a driver there: clients are told, nothing is submitted
   * any more, interrupts off, endGt() (10 ms at most), bus mastering off, the
   * firmware's picture again (restore) and handBack(). Never a reset of the
   * function.
   */
  remove(): void;
  powerDown(): void;
}

/** What the steps have found and made so far, for those after them. */
type Run = {
  readonly dev: Device;
  readonly options: Options;
  readonly log: Log;
  /** From `pci` on. */
  bars: Awaited<ReturnType<typeof lookAtPci>> | null;
  regs: Registers | null;
  alive: ReturnType<typeof isAlive> | null;
  memory: ReturnType<typeof lookAtMemory> | null;
  state: DisplayState | null;
  boot: BootPicture | null;
  /** From the first step of `display` on. */
  card: Card | null;
  was: Snapshot | null;
  display: Display | null;
  surface: Surface | null;
  /** Whether the screen shows ours, and whether @/display knows of it. */
  flipped: boolean;
  registered: boolean;
  file: GucFile | null;
  engines: readonly Engine[];
  saved: ReadonlyMap<Engine, readonly SavedRegister[]>;
  table: Uint8Array | null;
  guc: Guc | null;
  gpu: Gpu | null;
  copier: Copier | null;
  /** serveNative's: there's no GPU any more. */
  unserve: ((why: string) => void) | null;
  /** The engines' end, whatever ends them (endEngines). */
  lose: (why: string) => void;
};

/** What a step before has made. */
function made<T>(what: T | null): T {
  if (what === null) throw new Error("arc: a step before it wasn't done");
  return what;
}

const why = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** How often status() looks at the card's temperature, ms. */
const HEALTH_MS = 10000;

/** What each step does (STEPS); what it returns is for its line in the log. */
export const BODIES: Readonly<
  Record<string, (r: Run) => Promise<string | void> | string | void>
> = {
  async pci(r) {
    r.bars = await lookAtPci(r.dev, r.log);
    const level = r.options.level;
    r.regs = openRegisters(
      r.bars.bar0,
      level === "off" ? "look" : level,
      r.log,
    );
  },
  alive(r) {
    r.alive = isAlive(made(r.regs), r.log);
    if (r.alive.errors !== null)
      return `but it had ${r.alive.errors}: it's only looked at`;
  },
  memory(r) {
    r.memory = lookAtMemory(made(r.regs), r.log, made(r.bars).bar2);
  },
  picture(r) {
    const regs = made(r.regs);
    r.state = lookAtDisplay(regs, r.log);
    pipeAwake(regs, r.state);
    const s = r.state;
    return `pipe ${"ABCD"[s.pipe]}, ${s.protocol} on ${s.port ?? "another port"}, ${describeTiming(s.timing)}`;
  },
  proof(r) {
    const bars = made(r.bars);
    r.boot = provePicture(
      made(r.state),
      bars.bar0,
      bars.bar2,
      bootFramebuffer(),
      r.dev.path(),
      r.log,
    );
    return "the picture is where the bootloader says";
  },
  health(r) {
    const regs = made(r.regs);
    lookAtHealth(regs, r.log);
    const edid = fbEdid();
    const m = edid === undefined ? null : parseEdid(edid);
    r.log.say(
      m === null
        ? "the firmware gave no EDID"
        : `the monitor, as the firmware read it: ${monitorName(m)} (${m.manufacturer}), ${m.sizes.map((s) => `${s.width}x${s.height}`).join(" ")}`,
    );
    // (Before a boot is spent on it.)
    const { errors } = made(r.alive);
    const no = refusals(made(r.state));
    if (errors !== null) no.unshift(`it had ${errors}`);
    r.log.say(
      no.length === 0
        ? "arc=display can take this display over"
        : `arc=display would leave this display alone: ${no.join("; ")}`,
    );
    return health(regs);
  },

  snapshot(r) {
    r.was = snapshot(made(r.card), made(r.state));
  },
  underruns(r) {
    clearErrors(made(r.regs), r.log);
    watchPipe(made(r.card), made(r.state).pipe);
  },
  wells: (r) => holdWells(made(r.card), made(r.state)),
  surface(r) {
    const s = made(r.state);
    r.display = takeDisplay(made(r.card), s, made(r.was));
    r.surface = r.display.surface(s.width, s.height);
  },
  async flip(r) {
    // (Whatever happens in it, it's to be put back; it does so itself, too.)
    r.flipped = true;
    const back = r.options.until === "flip";
    await firstFlip(made(r.card), made(r.display), made(r.surface), back);
    if (!back) return;
    r.flipped = false;
    return "and back again";
  },
  adapter(r) {
    registerAdapter(made(r.card), made(r.display), made(r.surface), false);
    r.registered = true;
  },
  pointer: (r) => made(r.display).givePointer(),
  async edid(r) {
    const d = made(r.display);
    if ((await d.readEdid()) === null)
      throw new ArcError("the monitor doesn't answer");
    const m = d.monitor;
    if (m === undefined) throw new ArcError("what it answers isn't an EDID");
    return `${monitorName(m)} (${m.manufacturer}), ${m.timings?.length ?? 0} modes with timings`;
  },
  phy: (r) => made(r.display).rehearse(),
  modes(r) {
    registerAdapter(made(r.card), made(r.display), made(r.surface), true);
  },

  async firmware(r) {
    r.file = await findGuc(made(r.card));
  },
  pcode: (r) => pcodeReady(made(r.card)),
  wake(r) {
    // The firmware may have left it on: until the step `dma` nothing that goes
    // wrong with the engines can reach the machine's memory.
    const f = made(r.dev.pci);
    const was = pciCommand(f, 0, COMMAND_BUS_MASTER);
    const now = f.config.u16(4);
    r.log.say(
      `not a bus master until \`dma\`: command ${was.toString(16)} > ${now.toString(16)}`,
    );
    if ((now & COMMAND_BUS_MASTER) !== 0)
      throw new ArcError("it stays a bus master");
    return wake(made(r.card));
  },
  fuses(r) {
    const card = made(r.card);
    card.topology = readTopology(card);
  },
  ccs(r) {
    return `compression's state is from 0x${readCcsBase(made(r.card)).toString(16)} on`;
  },
  pat(r) {
    programCaches(made(r.card));
  },
  l2(r) {
    hostL2(made(r.card));
  },
  scratch(r) {
    made(r.card).ggtt.fillScratch();
  },
  workarounds(r) {
    gtWorkarounds(made(r.card));
  },
  engines(r) {
    const card = made(r.card);
    r.engines = enginesOf(made(card.topology).ccs);
    r.saved = setUpEngines(card, r.engines);
    return r.engines.map((e) => e.name).join(", ");
  },
  async "guc-first"(r) {
    const card = made(r.card);
    r.table = await firstLoad(card, made(r.file));
    // How cores are steered to was a guess until now (xe/xe_gt_mcr.c:372).
    const n = coresAGroup(tableEntries(r.table));
    if (n === null)
      r.log.say("its table doesn't say how many cores a group has");
    else {
      r.log.say(`${n} cores to a group`);
      card.topology = { ...made(card.topology), coresAGroup: n };
      steerBy(card.regs, card.topology);
      // What was read back, and what GuC is given of it, went by 4.
      if (n !== 4) r.saved = setUpEngines(card, r.engines);
    }
    return `it runs, and its table has ${r.table.length} bytes`;
  },
  async guc(r) {
    const card = made(r.card);
    r.guc = await fullLoad(
      card,
      made(r.file),
      r.engines,
      r.saved,
      made(r.table),
      r.options.slpc,
    );
    computeMode(card);
    r.gpu = makeGpu(card, r.guc, r.engines);
    // (That's makeGpu's giveUp(), which calls it, too, when it's given up
    // for another reason.)
    const told = r.guc.onLost;
    r.guc.onLost = (what) => {
      told(what);
      r.lose(what);
    };
  },
  slpc: (r) => startSlpc(made(r.card), made(r.guc)),
  empty: (r) => emptyJobs(made(r.gpu)),
  dma: (r) => reachMemory(made(r.gpu)),
  async goldens(r) {
    const g = made(r.gpu);
    g.goldens = await recordGoldens(g);
    giveGoldens(made(r.guc), g.goldens);
  },
  async copies(r) {
    const g = made(r.gpu);
    r.copier = await openCopier(g);
    g.copier = r.copier;
    await testCopies(g, r.copier);
  },
  render: (r) => testRender(made(r.gpu)),
  async interrupts(r) {
    const card = made(r.card);
    const g = made(r.gpu);
    const guc = made(r.guc);
    const { blanks } = made(r.display);
    startInterrupts(card, {
      engine: () => g.completed(),
      guc: () => guc.poll(),
      display: () => blanks.interrupt(),
      off() {
        g.interrupts = false;
        blanks.stop();
      },
      gone: r.lose,
    });
    let came = false;
    try {
      came = await testInterrupts(g);
    } finally {
      if (!came) {
        g.interrupts = false;
        stopInterrupts(card);
      }
    }
    if (came) await blanks.start();
    return came ? "they come" : "none came: it goes on polling";
  },
  native(r) {
    r.unserve = serveNative(made(r.gpu), r.registered ? r.display : null);
  },
};

/** What `display` and `gpu` work with, once `look` has found nothing wrong. */
function makeCard(r: Run): Card {
  const f = made(r.dev.pci);
  const regs = made(r.regs);
  const { graphics, media, displayIp } = made(r.alive);
  const boot = made(r.boot);
  const facts: Facts = {
    revision: f.revision,
    subsystem: [f.subsystemVendor, f.subsystemId],
    graphics,
    media,
    displayIp,
    ...made(r.memory),
    ...made(r.bars),
    boot,
  };
  const vram = makeVram(facts, regs);
  // For good: it's what restore() goes back to.
  vram.reserve(boot.vram, boot.size, "the firmware's picture");
  const ggtt = makeGgtt(facts, regs, vram, r.log);
  return { dev: r.dev, log: r.log, regs, facts, vram, ggtt, topology: null };
}

/** Before a level's first step: why it isn't begun, or null. */
function notBegun(r: Run, level: Level): string | null {
  const errors = made(r.alive).errors;
  if (errors !== null) return `it had ${errors}`;
  if (level === "display") {
    r.card = makeCard(r);
    return stillThere(r.card, made(r.boot))
      ? null
      : "the firmware's picture isn't shown any more";
  }
  if (!r.registered) return "the display isn't the driver's";
  const s = made(r.surface);
  const ours: BootPicture = {
    ...made(r.boot),
    surface: s.mapped.at,
    vram: s.block.at,
    size: s.stride * s.height,
    width: s.width,
    height: s.height,
    stride: s.stride,
  };
  return stillThere(made(r.card), ours)
    ? null
    : "the driver's picture isn't shown any more";
}

/** The steps, one after another. It returns at once: probe() is called by agent 0, which does nothing else until it's answered. */
export function start(dev: Device, o: Options): Arc {
  const number = (name: string): number =>
    STEPS.findIndex((s) => s.name === name) + 1;
  const log = openLog({
    mustKeep: !o.nolog,
    writes: (name) => STEPS.some((s) => s.name === name && s.writes),
    number,
  });
  const r: Run = {
    dev,
    options: o,
    log,
    bars: null,
    regs: null,
    alive: null,
    memory: null,
    state: null,
    boot: null,
    card: null,
    was: null,
    display: null,
    surface: null,
    flipped: false,
    registered: false,
    file: null,
    engines: [],
    saved: new Map(),
    table: null,
    guc: null,
    gpu: null,
    copier: null,
    unserve: null,
    lose: (what) => endEngines(what),
  };
  /** What status() says it's doing, why it stopped, and why the GPU is of no use. */
  let doing = "starting";
  let stopped: string | null = null;
  /** The same with the step's number, for people; what of what's optional failed; and whether arc.until ended it. */
  let stoppedAt = "";
  const failed: string[] = [];
  let reached = false;
  let lost: string | null = null;
  /** It was let go of, or the power goes. */
  let over = false;
  /** Whether any step of `gpu`'s was begun. */
  let engines = false;

  /** `f`, whatever becomes of it: the rest of what ends has to end, too. */
  const surely = (what: string, f: () => void): void => {
    try {
      f();
    } catch (e) {
      log.say(`${what}: ${why(e)}`);
    }
  };

  /** Nothing runs on the GPU any more, for the rest of this boot, and the card doesn't write to memory. The screen stays. Doesn't wait. */
  function endEngines(what: string): void {
    const { regs, card, gpu } = r;
    if (!engines || lost !== null || regs === null || card === null) return;
    lost = what;
    log.say(`the engines end: ${what}`);
    logRegisters(regs, true);
    surely("the display's interrupts", () => r.display?.blanks.stop());
    surely("interrupts", () => stopInterrupts(card));
    surely("jobs", () => {
      if (gpu !== null) gpu.giveUp(what);
      else if (!endGt(regs)) log.say("the GT's reset wasn't done");
    });
    // Only now, as they take their memory back when they hear of it.
    surely("clients", () => r.unserve?.(what));
    surely("bus mastering", () => {
      if (dev.pci !== null) pciCommand(dev.pci, 0, COMMAND_BUS_MASTER);
    });
    // Once the L2 is between the CPU and the screen it's flushed for as long
    // as the screen's ours, which takes the GT awake.
    if (regs.held.size > 0 && !l2On(card))
      surely("the GT", () => release(regs));
    logRegisters(regs, doing !== "");
  }

  /** The firmware's picture, if ours is there. Doesn't wait. */
  const giveBack = (): void => {
    const { card, display } = r;
    if (card === null || display === null) return;
    if (r.flipped) {
      r.flipped = false;
      surely("the firmware's picture", () => display.restore());
    }
    if (r.registered) {
      r.registered = false;
      surely("the desktop's screen", () => handBack(card, display));
    }
  };

  const end = (what: string): void => {
    if (over) return;
    over = true;
    log.say(`the end: ${what}`);
    const { regs } = r;
    if (regs === null) return;
    endEngines(what);
    logRegisters(regs, true);
    giveBack();
    if (regs.held.size > 0) surely("the GT", () => release(regs));
    closeRegisters(regs, what);
  };

  /** One step: whether the next may come. */
  const step = async (s: Step): Promise<boolean> => {
    doing = `step ${s.name}`;
    try {
      await log.step(s.name);
      if (over) return false;
      const result = await BODIES[s.name](r);
      if (over) return false;
      log.ok(typeof result === "string" ? result : undefined);
      return true;
    } catch (e) {
      if (over) return false;
      const gone = r.regs?.gone === true || (e instanceof ArcError && e.gone);
      log.stop(why(e));
      if (!(e instanceof ArcError) && e instanceof Error && e.stack)
        log.say(e.stack.split("\n").slice(0, 6).join(" / "));
      if (s.optional === true && !gone) {
        failed.push(s.name);
        return true;
      }
      stopped = `stopped at ${s.name}: ${why(e)}`;
      stoppedAt = `STOPPED at step ${number(s.name)}, ${s.name}: ${why(e)}`;
      return false;
    }
  };

  const enabled = (s: Step): boolean =>
    s.option === undefined || (s.option === "arc.modes" ? o.modes : o.slpc);

  /** All steps of a level: whether the next level may come. */
  const steps = async (level: Level): Promise<boolean> => {
    const mine = STEPS.filter((s) => s.level === level);
    if (level !== "look") {
      let no: string | null;
      try {
        no = notBegun(r, level);
      } catch (e) {
        no = why(e);
      }
      if (no !== null) {
        stopped = `${level} not begun: ${no}`;
        stoppedAt = `${LEVELS[LEVELS.indexOf(level) - 1]} is done, but ${level} was NOT BEGUN: ${no}`;
        log.stop(`not begun: ${no}`, level);
        return false;
      }
    }
    if (level === "gpu") engines = true;
    for (const s of mine) {
      // (`until` a step that isn't wanted ends there all the same.)
      if (enabled(s) && !(await step(s))) {
        if (over) return false;
        if (level === "gpu") endEngines(stopped ?? "a step failed");
        else if (level === "display") giveBack();
        return false;
      }
      if (over) return false;
      if (o.until === s.name) {
        log.say(`that's all, by arc.until=${s.name}`);
        reached = true;
        return false;
      }
    }
    return true;
  };

  /** What came of it, in a sentence. */
  const outcome = (): string => {
    if (over) return "ended before all steps were done";
    if (stopped !== null) return stoppedAt === "" ? stopped : stoppedAt;
    const done = reached
      ? `done up to the step ${o.until}, as arc.until wants`
      : `${o.level}: done`;
    const no = [
      ...(lost !== null ? [`the engines ended: ${lost}`] : []),
      ...(failed.length > 0
        ? [`these did not work: ${failed.join(", ")}`]
        : []),
      ...(r.alive !== null && r.alive.errors !== null ? [r.alive.errors] : []),
    ];
    if (no.length > 0) return `${done}, but ${no.join("; ")}`;
    if (o.level === "look" && r.state !== null && refusals(r.state).length > 0)
      return `${done}, but arc=display would not take this display: ${refusals(r.state).join("; ")}`;
    return `${done}, and all as expected`;
  };

  let ready: () => void = () => {};
  const isReady = new Promise<void>((done) => (ready = done));
  const waits = bootOption("log") !== undefined;

  const run = async (): Promise<void> => {
    // Once agent 0 has its answer, and hears the log.
    await sleep(0);
    if (o.unknown.length > 0)
      log.say(`${o.unknown.join(", ")}: there's no such thing`);
    log.say(
      `arc=${o.level}${o.until === null ? "" : `, until ${o.until}`}${o.modes ? ", modes" : ""}${o.slpc ? ", slpc" : ""}${o.nolog ? ", whether or not the log is kept" : ""}`,
    );
    for (const level of LEVELS) {
      if (over || o.level === "off") break;
      if (LEVELS.indexOf(level) > LEVELS.indexOf(o.level)) break;
      if (!(await steps(level))) break;
      if (level === "display" && !waits) ready();
    }
    doing = "";
    if (r.regs !== null) logRegisters(r.regs, false);
  };
  run()
    .catch((e: unknown) => {
      stopped = why(e);
      log.stop(stopped);
    })
    .finally(() => {
      log.over(outcome());
      ready();
    });

  /** What's asked of the card for people (about.ts): nothing, once it's let go of or gone. */
  const known = (): Known | null => {
    const { regs, alive, bars, card, table, file, gpu } = r;
    if (regs === null || regs.gone || over) return null;
    // (The file is GuC's version once that runs.)
    const runs = r.guc !== null ? file : null;
    const bar2 = bars?.bar2 ?? null;
    return { regs, alive, bar2, card, table, file: runs, gpu };
  };
  const sensors = makeSensors();

  let healthy = "";
  let looked = -Infinity;
  return {
    ready: isReady,
    facts() {
      const k = known();
      return k === null ? [] : k.regs.quietly(() => factsOf(k));
    },
    sensors() {
      const k = known();
      return k === null ? [] : k.regs.quietly(() => sensors(k));
    },
    status() {
      const { regs, memory, state } = r;
      const parts = ["Arc B580"];
      if (memory !== null) parts.push(`${memory.vram / 2 ** 30} GB`);
      if (regs !== null && !regs.gone && !over && r.alive !== null) {
        const now = timeNow();
        if (now - looked >= HEALTH_MS) {
          looked = now;
          healthy = regs.quietly(() => health(regs));
        }
        parts.push(healthy);
      }
      if (state !== null)
        parts.push(
          r.registered && r.display !== null
            ? r.display.status()
            : describeTiming(state.timing),
        );
      if (r.guc !== null) {
        parts.push(`GuC ${r.guc.file.version.join(".")}`);
        if (!o.slpc) parts.push("slow clock");
      }
      const out = lost ?? r.gpu?.lost ?? null;
      if (over) parts.push("ended");
      else if (stopped !== null) parts.push(stopped);
      else if (out !== null) parts.push(`the GPU is lost: ${out}`);
      else if (doing !== "") parts.push(doing);
      return parts.join(", ");
    },
    remove: () => end("the driver lets go"),
    powerDown: () => end("the power goes"),
  };
}

export const arcDriver: Driver = {
  name: "arc",
  matches: [
    {
      pci: { vendor: 0x8086, device: 0xe20b },
      name: "Intel Arc B580 Graphics",
    },
  ],
  about: {
    title: "Intel Arc Graphics",
    manufacturer: "Intel",
    class: "Display",
    firmware: [GUC_FILE],
  },
  /** Not with arc=off: then it's as if there were no driver. */
  accepts(dev: Device): boolean {
    return dev.pci !== null && readOptions(bootOption).level !== "off";
  },
  probe(dev: Device): DriverInstance | null {
    const o = readOptions(bootOption);
    return dev.pci === null || o.level === "off" ? null : start(dev, o);
  },
};
