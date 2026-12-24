// The display, taken over from the firmware without going black, and given
// back (`arc=display`). What draws the desktop, fb.c, writes the surface
// that's scanned out itself, at `gpu` as at `display`: the engines have no
// part in it, so that whatever becomes of them, the screen goes on.
//
// The steps, in their order, are what arc.ts calls: snapshot(), watchPipe(),
// holdWells(), takeDisplay() and surface(), firstFlip(), registerAdapter(),
// givePointer(), readEdid(), rehearse(), and registerAdapter() again with
// `modes`. Whatever of them changes what agent 0 was told tells it.
import { deviceMemory, fbEdid, fbPanicScreen, timeNow } from "jsos:intrinsics";
import { displayModesChanged, registerDisplayAdapter } from "@/display-adapter";
import type {
  DisplayAdapter,
  Framebuffer,
  HardwareCursor,
  Mode,
} from "@/display-adapter";
import { driverLog } from "@/hw/driverlog";
import { removeDevice } from "@/hw/device";
import type { Device } from "@/hw/device";
import { addMonitor, monitorName, parseEdid } from "@/hw/display/edid";
import type { Monitor, Timing } from "@/hw/display/edid";
import { sleep } from "@/hw/wait";
import { STEPS } from "../arc";
import { flushL2, l2On } from "../cache";
import { hex8 } from "../log";
import {
  CHICKEN_MISC_2,
  CHICKEN_TRANS,
  CLKGATE_DIS_DSSDSC,
  CURBASE,
  CURCNTR,
  CURPOS,
  CUR_BUF_CFG,
  CUR_WM,
  CUR_WM_TRANS,
  DC_STATE_EN,
  DDI_CLK_VALFREQ,
  DE_PIPE_IER,
  DE_PIPE_IIR,
  DE_PIPE_IMR,
  GAMMA_MODE,
  HSW_NDE_RSTWRN_OPT,
  HSW_PWR_WELL_CTL2,
  PIPESRC,
  PIPE_CHICKEN,
  PIPE_CSC_MODE,
  PIPE_MISC,
  PLANE_BUF_CFG,
  PLANE_COLOR_CTL,
  PLANE_CTL,
  PLANE_CUS_CTL,
  PLANE_KEYMAX,
  PLANE_KEYMSK,
  PLANE_KEYVAL,
  PLANE_OFFSET,
  PLANE_POS,
  PLANE_SIZE,
  PLANE_STRIDE,
  PLANE_SURF,
  PLANE_WM,
  PLANE_WM_TRANS,
  PMDEMAND_1,
  PORT_BUF_CTL1,
  PORT_BUF_CTL2,
  PORT_BUF_CTL3,
  PORT_CLOCK_CTL,
  PORT_MSGBUS_TIMER,
  SDEISR,
  TRANSCONF,
  TRANS_CLK_SEL,
  TRANS_DDI_FUNC_CTL,
  TRANS_DDI_FUNC_CTL2,
  TRANS_HBLANK,
  TRANS_HSYNC,
  TRANS_HTOTAL,
  TRANS_MULT,
  TRANS_SET_CONTEXT_LATENCY,
  TRANS_VBLANK,
  TRANS_VRR_CTL,
  TRANS_VSYNC,
  TRANS_VSYNCSHIFT,
  TRANS_VTOTAL,
  VIDEO_DIP_AVI_DATA,
  VIDEO_DIP_CTL,
  VIDEO_DIP_GCP,
  WM_LINETIME,
  XE2_GLOBAL_INVAL,
} from "../regs";
import type { Reg } from "../regs";
import { ArcError } from "../types";
import type { Block, Card, Mapped } from "../types";
import { Blanks, Pace } from "./blanks";
import { hideCursor, makeCursor } from "./cursor";
import type { Pointer } from "./cursor";
import { drawNumber } from "./digits";
import { readEdid } from "./gmbus";
import {
  demand,
  modeRefusal,
  offers,
  pipeDown,
  pipeUp,
  pipeUpAsBefore,
  portRegisters,
  signalFor,
} from "./mode";
import type { Offer, Signal } from "./mode";
import { DEFAULT_LEVELS, readLevels, readPll } from "./phy";
import type { Levels, Pll } from "./phy";
import {
  SHOW,
  beforeVblank,
  flipPlane,
  live,
  planeSize,
  planeStride,
  programPlane,
  shown,
  vblanks,
} from "./plane";
import { clockOf, describeWords, pllFor } from "./pll";
import { describeTiming, portIndex, refusal } from "./state";
import type { DisplayState, PortName } from "./state";
import { rateOf, sameTiming } from "./timings";
import { troubles } from "./underruns";
import {
  allocate,
  allocateWhole,
  bufferConfig,
  readLatencies,
} from "./watermarks";
import type { Allocation, Latencies } from "./watermarks";

/** Pixels in video memory that a plane can show: XRGB8888, linear, `stride` bytes a row (a multiple of 64). */
export type Surface = {
  readonly block: Block;
  readonly mapped: Mapped;
  readonly width: number;
  readonly height: number;
  readonly stride: number;
};

/** A picture that the GPU draws into, as a surface is. */
export type Picture = Omit<Surface, "block">;

/** Whether it's as big as the screen. */
const fits = (p: Picture, s: Surface): boolean =>
  p.width === s.width && p.height === s.height;

/** What every register that `display` may write was before it wrote any. */
export type Snapshot = {
  readonly registers: ReadonlyMap<Reg, number>;
  readonly state: DisplayState;
};

/** Each pipe's that `display` may write, but for the interrupts'. */
const OF_PIPE: readonly (readonly Reg[])[] = [
  TRANS_DDI_FUNC_CTL,
  TRANS_DDI_FUNC_CTL2,
  TRANSCONF,
  TRANS_CLK_SEL,
  TRANS_HTOTAL,
  TRANS_HBLANK,
  TRANS_HSYNC,
  TRANS_VTOTAL,
  TRANS_VBLANK,
  TRANS_VSYNC,
  PIPESRC,
  TRANS_VSYNCSHIFT,
  TRANS_MULT,
  TRANS_SET_CONTEXT_LATENCY,
  TRANS_VRR_CTL,
  CHICKEN_TRANS,
  PIPE_MISC,
  PIPE_CHICKEN,
  GAMMA_MODE,
  PIPE_CSC_MODE,
  VIDEO_DIP_CTL,
  ...VIDEO_DIP_AVI_DATA,
  VIDEO_DIP_GCP,
  WM_LINETIME,
  PLANE_CTL,
  PLANE_STRIDE,
  PLANE_POS,
  PLANE_SIZE,
  PLANE_KEYVAL,
  PLANE_KEYMSK,
  PLANE_SURF,
  PLANE_KEYMAX,
  PLANE_OFFSET,
  PLANE_CUS_CTL,
  PLANE_COLOR_CTL,
  ...PLANE_WM,
  PLANE_WM_TRANS,
  PLANE_BUF_CFG,
  CURCNTR,
  CURBASE,
  CURPOS,
  ...CUR_WM,
  CUR_WM_TRANS,
  CUR_BUF_CFG,
];
/** Those of the plane's that restore() writes before the two that arm, in this order. */
const OF_PLANE: readonly (readonly Reg[])[] = [
  PLANE_STRIDE,
  PLANE_POS,
  PLANE_SIZE,
  PLANE_KEYVAL,
  PLANE_KEYMSK,
  PLANE_KEYMAX,
  PLANE_OFFSET,
  PLANE_CUS_CTL,
  PLANE_COLOR_CTL,
  ...PLANE_WM,
  PLANE_WM_TRANS,
  PLANE_BUF_CFG,
];

/** Step `snapshot`: only reads. Throws with refusal()'s why. */
export function snapshot(card: Card, s: DisplayState): Snapshot {
  const why = refusal(s);
  if (why !== null) throw new ArcError(`the display is left alone: ${why}`);
  const { pipe } = s;
  const port = portIndex(s.port!);
  const list: readonly Reg[] = [
    HSW_PWR_WELL_CTL2,
    DC_STATE_EN,
    HSW_NDE_RSTWRN_OPT,
    CLKGATE_DIS_DSSDSC,
    CHICKEN_MISC_2,
    PMDEMAND_1,
    ...[DE_PIPE_IMR, DE_PIPE_IER, DE_PIPE_IIR].map((l) => l[pipe]!),
    ...OF_PIPE.map((l) => l[pipe]!),
    ...portRegisters(s.port!),
    ...[PORT_BUF_CTL2, PORT_BUF_CTL3, PORT_CLOCK_CTL].map((l) => l[port]!),
    ...PORT_MSGBUS_TIMER.map((l) => l[port]!),
  ];
  const registers = new Map<Reg, number>();
  for (const r of list) registers.set(r, card.regs.read(r));
  return { registers, state: s };
}

export interface Display {
  readonly timing: Timing;
  /** As its EDID says: the firmware's, until readEdid() has read it. */
  monitor: Monitor | undefined;
  /** The pipe's vertical blanks: by its interrupt from the step `interrupts` on. */
  readonly blanks: Blanks;
  /** Step `surface`: video memory far from the firmware's picture, cleared (and two words read back), and new GGTT entries for it. */
  surface(width: number, height: number): Surface;
  /** The screen shows it from the next vblank on. Resolves when SURFLIVE says so; throws after 100 ms. */
  flip(s: Surface): Promise<void>;
  /**
   * Step `pointer`, after `adapter`: the plane is made smaller, the pointer
   * gets what that leaves of the display's buffer, and is shown, clear, for
   * 10 frames. If all's well agent 0 is told that there's one. If it isn't,
   * the plane has its whole part again, and this throws: the desktop goes on
   * drawing its pointer itself.
   */
  givePointer(): Promise<void>;
  /** The pointer, once the step `pointer` gave it room in the display's buffer. */
  readonly cursor: HardwareCursor | null;
  /** GMBUS, the lit port's pin: null if nobody answers (`monitor` is then what the firmware read). Agent 0 is told whose it is. */
  readEdid(): Promise<Uint8Array | null>;
  /** Step `phy`: the PLL the firmware set is read over the message bus, and the clock its words make compared with the mode's, within 0.5 % (the words themselves may be others than ours). Nothing's written but messages that read. */
  rehearse(): Promise<void>;
  /** Another mode (`arc.modes=on`, only after rehearse()): off, the PLL, and on again. If it fails, what was is set again, and it throws; if that does too, it says so. */
  setMode(t: Timing): Promise<Surface>;
  /**
   * What a client drew (native.ts) is shown instead of the surface that fb.c
   * draws into: whoever composites the desktop's, a frame after another.
   * Resolves once it's scanned out and what was before isn't: a vblank later
   * at the most. One that hasn't the mode's size (any more) is passed over.
   * While a mode is changed nothing's shown: the last that came until it's
   * there, or the one before is there again, is shown then. Throws if it
   * isn't there in 100 ms, or the display isn't the driver's any more.
   */
  showPicture(p: Picture): Promise<void>;
  /** fb.c's surface again, if one of a client's is there. Doesn't wait. */
  hidePicture(): void;
  /** Resolves once those addresses aren't scanned out, nor will be. */
  forget(m: Mapped): Promise<void>;
  /**
   * The firmware's picture again: pointer off, the plane's registers as they
   * were, PLANE_SURF last. Doesn't wait (5 ms at the most, for a vblank to
   * pass). After another mode was set that stays, as going back takes
   * waiting, and shows as much of the picture as there's room for. Whoever
   * draws has to be told (handBack), or the screen stands still.
   */
  restore(): void;
  /**
   * For fbPanicScreen: the writes after which `s` is what's shown, with no
   * pointer over it, and (once l2On) those that empty the L2, first.
   */
  panicWrites(s: Surface): Float64Array;
  /** "1920x1080 at 60 Hz", and what went wrong since it's the driver's. */
  status(): string;
}

/** How often it's looked whether the monitor is still there, and whether anything went wrong, ms. */
const LOOK_MS = 2000;
/** How many times what went wrong is logged, once the steps are over. */
const LOGGED = 10;
const FILE = "drivers/arc/arc.ts";
const NAME = "Intel Arc B580 Graphics";

class Taken implements Display {
  timing: Timing;
  monitor: Monitor | undefined = undefined;
  readonly blanks: Blanks;
  private readonly pipe: number;
  private readonly port: PortName;
  /** What the plane shows, and with what of the display's buffer; null: the firmware's picture, as far as is known. */
  private current: Surface | null = null;
  /** A client's that's shown instead, for now: also while a mode is changed, after which it's there again. */
  private guest: Picture | null = null;
  private guests = 0;
  private readonly pace: Pace;
  /** The plane was written to: whatever came of it, restore() has something to put back. */
  private touched = false;
  private room: Allocation;
  /** What the firmware's plane had of it. */
  private readonly firmwares: Allocation;
  private latencies: Latencies | null = null;
  private pointer: Pointer | null = null;
  /** The firmware's PLL and levels, once rehearsed. */
  private pll: Pll | null = null;
  private levels: Levels = DEFAULT_LEVELS;
  /** How the monitor's spoken to, once that's the driver's; null: as the firmware does. */
  private signal: Signal | null = null;
  /** The mode the firmware set, which there's always a way back to. */
  private firmware: Timing;
  private readonly bySize = new Map<string, Surface>();
  private adapter: DisplayAdapter | null = null;
  private withModes = false;
  private offered: Offer[] = [];
  private node: Device | null = null;
  /** Steps or a mode are at it, and see to what goes wrong themselves. */
  private busy = 0;
  /** A mode is being changed, and the plane was off for it: what a client showed isn't looked at any more. */
  private dark = false;
  private setting: Promise<unknown> = Promise.resolve();
  private over = false;
  private wrong = 0;
  private away = false;
  /** The mode that's being set, from when the one before is off until it's there. */
  private half: Timing | null = null;
  private panicFlushes = false;

  constructor(
    private readonly card: Card,
    s: DisplayState,
    private readonly was: Snapshot,
  ) {
    if (s.port === null) throw new ArcError("the port isn't known");
    this.pipe = s.pipe;
    this.port = s.port;
    this.timing = this.firmware = s.timing;
    this.blanks = new Blanks(card, s.pipe, () => this.timing);
    this.pace = new Pace(card, s.pipe, this.blanks);
    const v = (l: readonly Reg[]): number => was.registers.get(l[s.pipe]!) ?? 0;
    this.firmwares = {
      first: s.buffer[0],
      end: s.buffer[1],
      levels: PLANE_WM.map(v),
      transition: v(PLANE_WM_TRANS),
    };
    this.room = this.firmwares;
  }

  get cursor(): HardwareCursor | null {
    return this.pointer;
  }

  status(): string {
    return (
      describeTiming(this.timing) +
      (this.away ? ", no monitor" : "") +
      (this.wrong > 0 ? `, trouble ${this.wrong} times` : "")
    );
  }

  // ------------------------------------------------------------- surfaces

  surface(width: number, height: number): Surface {
    const { vram, ggtt, log } = this.card;
    const stride = Math.ceil((width * 4) / 64) * 64;
    const what = `the screen, ${width}x${height}`;
    const block = vram.take(stride * height, 65536, what);
    const words = vram.words(block);
    // Whether what's written there is there: one word at each end.
    const ends = [0, words.length - 1];
    const probe = [0x5a00a5ff, 0xc3003c01];
    ends.forEach((i, n) => (words[i] = probe[n]!));
    this.card.regs.post();
    ends.forEach((i, n) => {
      const is = words[i]! >>> 0;
      if (is !== probe[n])
        throw new ArcError(
          `video memory at 0x${(block.at + i * 4).toString(16)} reads ${hex8(is)}, not ${hex8(probe[n]!)}`,
        );
    });
    vram.clear(block);
    log.say(
      `${what}, ${stride} bytes a row: video memory 0x${block.at.toString(16)}`,
    );
    const mapped = ggtt.map(
      [{ at: block.at, size: block.size, system: false }],
      "display",
      what,
    );
    const s = { block, mapped, width, height, stride };
    this.bySize.set(`${width}x${height}`, s);
    return s;
  }
  /** One of that size, which is kept: fb.c may still draw into an earlier one. */
  private surfaceFor(t: Timing): Surface {
    return (
      this.bySize.get(`${t.width}x${t.height}`) ??
      this.surface(t.width, t.height)
    );
  }

  /** `s` with `a`, and it's been shown. */
  private async show(s: Surface, a: Allocation): Promise<void> {
    const { card, pipe } = this;
    // What the CPU drew has to be where the display reads.
    flushL2(card);
    card.regs.post();
    this.touched = true;
    if (this.adapter === null) this.tellPanic();
    programPlane(card, pipe, s, a);
    await shown(card, pipe, s.mapped.at);
    this.current = s;
    this.room = a;
    this.tellPanic();
  }
  async flip(s: Surface): Promise<void> {
    await this.show(s, this.room);
  }

  // ------------------------------------------------------- clients' pictures

  async showPicture(p: Picture): Promise<void> {
    const { card, pipe, current } = this;
    if (this.over || current === null)
      throw new ArcError("the display isn't the driver's any more");
    if (this.busy === 0 && !fits(p, current)) return;
    if (this.guests++ === 0)
      card.log.say(
        "the screen is composited by the GPU, a picture after another",
      );
    this.guest = p;
    // (Else once the mode is there: again().)
    const now = this.busy === 0;
    if (now) this.flipTo(p);
    const early = now ? this.blanks.untilBlank() : 0;
    // Until it's on the screen, or something else is. A mode that's changed
    // takes the plane off, and then this one never is: what was there before
    // isn't looked at once it's dark. (As long as that takes, and the pipe
    // may stand still by then, it's no reason to say that anything failed.)
    const over = (): boolean =>
      this.dark ||
      (this.busy === 0 &&
        (this.guest !== p || live(card, pipe) === p.mapped.at));
    if (await this.blanks.until(over, 100)) {
      if (now && !this.dark && this.guest === p) this.pace.shown(early);
    } else if (this.busy === 0)
      throw new ArcError("a picture isn't shown within 100 ms");
  }
  private flipTo(p: Picture): void {
    const { card, pipe } = this;
    // What was drawn has to be where the display reads.
    flushL2(card);
    if (l2On(card) !== this.panicFlushes) this.tellPanic();
    flipPlane(card, pipe, p);
  }
  /** Once a mode was changed, or it didn't take: the client's picture, if it has the size that the screen has now. (Its client may know of nothing.) */
  private again(): void {
    const { card, guest, current } = this;
    if (guest === null || current === null) return;
    if (this.over || card.regs.gone) return;
    if (this.half === null && fits(guest, current)) this.flipTo(guest);
    else this.guest = null;
  }
  hidePicture(): void {
    const { card, pipe, current } = this;
    if (this.guest === null || current === null) return;
    this.guest = null;
    // While a mode is changed the plane is off, and has no part of the
    // display's buffer; `current` is there after it.
    if (this.busy > 0 || this.over || card.regs.gone) return;
    flushL2(card);
    flipPlane(card, pipe, current);
  }
  async forget(m: Mapped): Promise<void> {
    const { card, pipe } = this;
    if (this.guest?.mapped.at === m.at) this.hidePicture();
    if (!(await this.blanks.until(() => live(card, pipe) !== m.at, 100)))
      throw new ArcError("a picture is still shown after 100 ms");
  }

  /** `n` frames without trouble, or an ArcError. */
  async watch(n: number, what: string): Promise<void> {
    for (let i = 0; i < n; i++) {
      await vblanks(this.card, this.pipe, 1);
      const t = troubles(this.card, this.pipe);
      if (t !== null)
        throw new ArcError(`${what}: ${t} within ${i + 1} frames`);
    }
    this.card.log.say(`${n} frames, and nothing went wrong`);
  }

  // --------------------------------------------------------------- pointer

  private split(t: Timing, width: number) {
    this.latencies ??= readLatencies(this.card.regs);
    const [first, end] = this.was.state.buffer;
    return allocate(t, width, this.latencies, first, end);
  }

  async givePointer(): Promise<void> {
    const { card, pipe, current } = this;
    const { log } = card;
    if (this.pointer !== null) return;
    if (current === null) throw new ArcError("the screen isn't the driver's");
    const whole = this.room;
    const { plane, pointer } = this.split(this.timing, current.width);
    this.busy++;
    try {
      let made: Pointer | null = null;
      try {
        log.say(
          `blocks ${plane.first} to ${plane.end - 1} for the picture, ${pointer.first} to ${pointer.end - 1} for the pointer`,
        );
        await this.show(current, plane);
        await vblanks(card, pipe, 2);
        await this.watch(5, "with less of the display's buffer");
        made = makeCursor(card, pipe, pointer);
        log.say("the pointer is on, and clear");
        // A clear one: nothing's to be seen, but it's fetched as any is.
        made.image(new Uint32Array(1), 1, 1, 0, 0);
        made.move(0, 0);
        await this.watch(10, "with a pointer");
        made.move();
      } catch (e) {
        if (card.regs.gone || this.over) throw e;
        if (made !== null) made.pause();
        else hideCursor(card, pipe);
        await vblanks(card, pipe, 2);
        await this.show(current, whole);
        throw e;
      }
      this.pointer = made;
    } finally {
      this.busy--;
    }
    this.tell();
  }

  // --------------------------------------------------------------- monitor

  async readEdid(): Promise<Uint8Array | null> {
    const bytes = await readEdid(this.card, this.port);
    const from = bytes ?? fbEdid();
    if (from === undefined) return null;
    const m = parseEdid(from);
    if (m === null) throw new ArcError("what the monitor says is no EDID");
    this.setMonitor(m);
    this.card.log.say(
      `${monitorName(m)} (${m.manufacturer}), ${m.widthMm}x${m.heightMm} mm, ${m.hdmi === true ? "HDMI" : "DVI"}, ${m.timings?.length ?? 0} timings${bytes === null ? ", as the firmware read it" : ""}`,
    );
    return bytes;
  }

  private setMonitor(m: Monitor): void {
    this.monitor = m;
    // The clock it's really in: what was measured is a little off.
    if (this.signal === null) {
      const t = m.timings?.find((t) => sameTiming(t, this.timing));
      if (t !== undefined) {
        this.card.log.say(
          `the mode is the monitor's own, of ${t.clock} kHz (measured: ${this.timing.clock})`,
        );
        this.timing = { ...this.timing, clock: t.clock };
        this.firmware = this.timing;
      }
    }
    if (this.node !== null) removeDevice(this.node);
    this.node = addMonitor(this.card.dev, m);
    this.tell();
  }

  /**
   * Whether the monitor's there, and whether anything went wrong, now and
   * then (nothing interrupts at `display`). SDEISR may say it upside down
   * (SOUTH_CHICKEN1), so what it says now, when there's one, is "there".
   */
  private async look(): Promise<void> {
    const { card, pipe } = this;
    const { regs, log } = card;
    const bit = 1 << (24 + portIndex(this.port));
    const read = (): number => regs.quietly(() => regs.read(SDEISR)) & bit;
    try {
      const there = read();
      while (!this.over) {
        await sleep(LOOK_MS);
        if (this.over) return;
        if (this.busy > 0) continue;
        const t = troubles(card, pipe);
        if (t !== null && this.wrong++ < LOGGED) log.say(`display: ${t}`);
        const away = read() !== there;
        if (away === this.away) continue;
        // It may only bounce, or be another's short pulse.
        await sleep(100);
        if (this.over || (read() !== there) !== away) continue;
        this.away = away;
        log.say(
          `display: the monitor on ${this.port} is ${away ? "gone" : "there again"}`,
        );
        if (away) continue;
        await sleep(500);
        try {
          await this.readEdid();
        } catch (e) {
          if (regs.gone || this.over) return;
          log.say(`display: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      // The card's gone, or the driver let go of it: whoever did that says so.
      if (!regs.gone && !this.over)
        log.say(`display: ${(e as Error).message}: it isn't looked after`);
    }
  }

  // ------------------------------------------------------------------ PHY

  async rehearse(): Promise<void> {
    const { card, port } = this;
    const { log } = card;
    const pll = await readPll(card, port);
    const clock = clockOf(pll.words);
    const asked = card.regs.read(DDI_CLK_VALFREQ[portIndex(port)]!);
    log.say(
      `those words make ${clock} kHz; the mode has ${this.timing.clock}, DDI_CLK_VALFREQ says ${asked}`,
    );
    if (Math.abs(clock - this.timing.clock) > this.timing.clock * 0.005)
      throw new ArcError(
        "the PLL isn't understood: its clock isn't the mode's",
      );
    log.say(`ours for it: ${describeWords(pllFor(this.timing.clock))}`);
    this.levels = (await readLevels(card, port)) ?? DEFAULT_LEVELS;
    this.pll = pll;
  }

  /**
   * The display's buffer shared out for a picture that wide in mode `t`. In
   * the firmware's own mode what the firmware had will do, if Linux's sums
   * want more.
   */
  private roomFor(
    t: Timing,
    width: number,
  ): { plane: Allocation; pointer: Allocation | null } {
    if (this.pointer !== null) return this.split(t, width);
    this.latencies ??= readLatencies(this.card.regs);
    const { buffer, timing, width: theirs } = this.was.state;
    try {
      return {
        plane: allocateWhole(t, width, this.latencies, buffer[0], buffer[1]),
        pointer: null,
      };
    } catch (e) {
      if (width !== theirs || !sameTiming(t, timing)) throw e;
      return { plane: this.firmwares, pointer: null };
    }
  }

  setMode(t: Timing): Promise<Surface> {
    // One after another.
    const done = this.setting.then(() => this.change(t));
    this.setting = done.catch(() => {});
    return done;
  }

  private async change(t: Timing): Promise<Surface> {
    const { card, pipe, port, pll, current } = this;
    const { log, regs } = card;
    if (this.over) throw new ArcError("the display was given back");
    if (pll === null || current === null)
      throw new ArcError("the PHY isn't known to be understood");
    // All that can be known before is worked out before.
    const why = modeRefusal(t);
    if (why !== null) throw new ArcError(why);
    const words = pllFor(t.clock);
    const signal = signalFor(t, this.monitor);
    const to = this.surfaceFor(t);
    const rooms = this.roomFor(t, to.width);
    // For the way back, too: once the picture's gone it'd be too late.
    const roomsBack = this.roomFor(this.timing, current.width);
    const picture = async (s: Surface, r: typeof rooms): Promise<void> => {
      await this.show(s, r.plane);
      await vblanks(card, pipe, 2);
      if (r.pointer !== null) this.pointer?.resume(r.pointer);
    };
    const before = { timing: this.timing, signal: this.signal };
    // What can fail while the picture's still there does.
    await demand(card, t.clock);
    this.alive();
    this.busy++;
    this.pointer?.pause();
    try {
      try {
        await pipeDown(card, pipe, port);
        this.dark = true;
        // (Whoever waits for a picture's blank needn't any more.)
        this.blanks.wake();
        this.alive();
        const ours = { words, reversed: pll.reversed };
        this.half = t;
        await pipeUp(card, pipe, port, t, ours, signal, this.levels);
        this.alive();
        await picture(to, rooms);
        troubles(card, pipe); // what turning it on left
        await this.watch(10, describeTiming(t));
        this.timing = t;
        this.signal = signal;
        this.half = null;
        log.say(`${describeTiming(t)} is set`);
        return to;
      } catch (e) {
        this.dark = true;
        this.blanks.wake();
        if (regs.gone || this.over) throw e;
        const what = `${describeTiming(t)} didn't take: ${(e as Error).message}`;
        log.say(`${what}. Going back to ${describeTiming(before.timing)}`);
        for (let tries = 1; ; tries++)
          try {
            this.pointer?.pause();
            // (From the second time on as Linux does it: what doesn't answer in
            // time is told, and passed over.)
            await this.upAgain(before, pll, tries > 1);
            await picture(current, roomsBack);
            this.half = null;
            break;
          } catch (again) {
            if (regs.gone || this.over) throw again;
            const still = `${describeTiming(before.timing)} can't be set again: ${(again as Error).message}`;
            if (tries === 3) throw new ArcError(`${what}. And ${still}`);
            log.say(`${still}. Once more`);
          }
        troubles(card, pipe);
        log.say(`${describeTiming(before.timing)} is there again`);
        throw new ArcError(what);
      }
    } finally {
      this.busy--;
      this.dark = false;
      this.again();
    }
  }
  /** Out of a mode that failed half way, into the one before it. */
  private async upAgain(
    before: { timing: Timing; signal: Signal | null },
    pll: Pll,
    anyway: boolean,
  ): Promise<void> {
    const { card, pipe, port, was, levels } = this;
    const { timing, signal } = before;
    await pipeDown(card, pipe, port, true);
    this.alive();
    this.half = timing;
    if (signal === null) await pipeUpAsBefore(card, was, pll, levels, anyway);
    else {
      const ours = { words: pllFor(timing.clock), reversed: pll.reversed };
      await pipeUp(card, pipe, port, timing, ours, signal, levels, anyway);
    }
    this.alive();
  }
  /** Whether it's still the driver's: a mode takes long. */
  private alive(): void {
    if (this.over) throw new ArcError("the display was given back meanwhile");
  }

  // --------------------------------------------------------------- agent 0

  private framebuffer(s: Surface): Framebuffer {
    return {
      address: this.card.facts.bar2.address + s.block.at,
      pitch: s.stride,
    };
  }

  /** Agent 0 is told of the adapter, or of what's new of it. */
  register(modes: boolean): void {
    this.withModes ||= modes;
    this.tell(true);
  }
  private tell(first = false): void {
    const { current, timing } = this;
    if (current === null || this.over || (this.adapter === null && !first))
      return;
    const now = (): Mode => ({
      width: this.current!.width,
      height: this.current!.height,
      bpp: 32,
      rate: rateOf(this.timing),
    });
    this.offered = this.withModes
      ? offers(this.monitor, timing, this.firmware)
      : [];
    const modes = this.withModes ? this.offered.map((o) => o.mode) : [now()];
    const old = this.adapter;
    const cursor = this.guarded();
    if (old !== null && (old.cursor === undefined) === (cursor === undefined)) {
      // (Without `preferred`: the display would follow to it by itself.)
      old.modes = modes;
      old.monitor = this.monitor;
      displayModesChanged(old, modes, undefined, this.monitor);
      return;
    }
    const a: DisplayAdapter = {
      name: NAME,
      file: FILE,
      modes,
      monitor: this.monitor,
      set: async (m) => {
        const same = now();
        const rate = m.rate ?? same.rate;
        if (
          m.width === same.width &&
          m.height === same.height &&
          rate === same.rate
        )
          return m.bpp === 32 ? this.framebuffer(this.current!) : null;
        const o = this.offered.find(
          ({ mode }) =>
            mode.width === m.width &&
            mode.height === m.height &&
            mode.bpp === m.bpp &&
            (m.rate === undefined || mode.rate === m.rate),
        );
        if (o === undefined) return null;
        try {
          return this.framebuffer(await this.setMode(o.timing));
        } catch (e) {
          this.card.log.say(`display: ${(e as Error).message}`);
          return null;
        }
      },
    };
    if (cursor !== undefined) a.cursor = cursor;
    if (this.card.regs.level === "gpu")
      a.flush = () => {
        if (this.over || this.card.regs.gone) return;
        flushL2(this.card);
        // From step `l2` on the panic screen has to, too.
        if (l2On(this.card) !== this.panicFlushes) this.tellPanic();
      };
    this.adapter = a;
    registerDisplayAdapter(a, now(), this.framebuffer(current));
    this.tellPanic();
    if (old === null) void this.look();
  }
  /** The pointer for agent 0, whose messages may come when it's all over. */
  private guarded(): HardwareCursor | undefined {
    const p = this.pointer;
    if (p === null) return undefined;
    const may = (): boolean => !this.over && !this.card.regs.gone;
    return {
      size: p.size,
      image: (px, w, h, hx, hy) => {
        if (may()) p.image(px, w, h, hx, hy);
      },
      move: (x, y) => {
        if (may()) p.move(x, y);
      },
    };
  }

  // ----------------------------------------------------- the panic screen

  panicWrites(s: Surface): Float64Array {
    const { card, pipe } = this;
    const address = card.facts.bar0;
    const out: number[] = [];
    const put = (r: Reg, v: number): void =>
      void out.push(0, address + r.at, v);
    if (l2On(card)) {
      put(XE2_GLOBAL_INVAL, 1);
      out.push(1, address + XE2_GLOBAL_INVAL.at, 1);
    }
    put(CURCNTR[pipe]!, 0);
    put(CURPOS[pipe]!, 0);
    put(CURBASE[pipe]!, 0);
    put(PLANE_STRIDE[pipe]!, planeStride(s));
    put(PLANE_POS[pipe]!, 0);
    put(PLANE_SIZE[pipe]!, planeSize(s));
    put(PLANE_OFFSET[pipe]!, 0);
    put(PLANE_CTL[pipe]!, SHOW);
    put(PLANE_SURF[pipe]!, s.mapped.at);
    return Float64Array.from(out);
  }
  /** The writes that put the firmware's picture back, with no pointer over it, all from the snapshot. */
  private firmwareWrites(): Float64Array {
    const { card, pipe, was } = this;
    const out: number[] = [];
    const put = (l: readonly Reg[], v: number): void =>
      void out.push(0, card.facts.bar0 + l[pipe]!.at, v);
    for (const l of [CURCNTR, CURPOS, CURBASE]) put(l, 0);
    for (const l of [...OF_PLANE, PLANE_CTL, PLANE_SURF])
      put(l, was.registers.get(l[pipe]!) ?? 0);
    return Float64Array.from(out);
  }
  private tellPanic(): void {
    if (this.over) return;
    this.panicFlushes = l2On(this.card);
    let writes: Float64Array;
    // Until agent 0 is told of our surface, fb.c draws into the firmware's picture.
    if (this.adapter === null) writes = this.firmwareWrites();
    else if (this.current !== null) writes = this.panicWrites(this.current);
    else return;
    if (!fbPanicScreen(writes))
      this.card.log.say("display: the panic screen doesn't take its writes");
  }

  // ------------------------------------------------------------------ back

  restore(): void {
    if (this.over) return;
    this.over = true;
    const { card } = this;
    if (!this.touched || card.regs.gone) return;
    try {
      this.putBack();
      // (With an adapter, its writes go when agent 0 has another: handBack.)
      if (this.adapter === null) fbPanicScreen();
    } catch (e) {
      // (Whoever takes the driver away has more to do.)
      card.log.say(`display: it can't be given back: ${(e as Error).message}`);
    }
  }
  private putBack(): void {
    const { card, pipe, was } = this;
    const { regs } = card;
    const v = (l: readonly Reg[]): number => was.registers.get(l[pipe]!) ?? 0;
    // The pointer first: its part of the display's buffer is the plane's again.
    hideCursor(card, pipe);
    for (const l of OF_PLANE) regs.write(l[pipe]!, v(l));
    if (this.half !== null)
      card.log.say(
        "display: a mode was being set, so the screen may stay dark",
      );
    if (this.signal !== null || this.half !== null) {
      const { width, height } = this.back();
      regs.write(PLANE_SIZE[pipe]!, planeSize({ width, height }));
      const [first, end] = was.state.buffer;
      try {
        const a = allocateWhole(
          this.half ?? this.timing,
          width,
          (this.latencies ??= readLatencies(regs)),
          first,
          end,
        );
        PLANE_WM.forEach((l, i) => regs.write(l[pipe]!, a.levels[i] ?? 0));
        regs.write(PLANE_WM_TRANS[pipe]!, a.transition);
        regs.write(PLANE_BUF_CFG[pipe]!, bufferConfig(a));
      } catch (e) {
        // A picture that may flicker is better than none: the firmware's own share stays.
        card.log.say(`display: ${(e as Error).message}`);
      }
    }
    beforeVblank(card, pipe);
    regs.together(() => {
      regs.write(PLANE_CTL[pipe]!, v(PLANE_CTL));
      regs.write(PLANE_SURF[pipe]!, v(PLANE_SURF));
    });
  }
  /** How much of the firmware's picture there's room for. */
  private back(): { width: number; height: number } {
    const { boot } = this.card.facts;
    const now = this.half ?? this.timing;
    return {
      width: Math.min(boot.width, now.width),
      height: Math.min(boot.height, now.height),
    };
  }

  handBack(): void {
    if (!this.over) this.restore();
    if (this.adapter === null) return;
    this.adapter = null;
    fbPanicScreen();
    const { boot, bar2 } = this.card.facts;
    const now: Mode = {
      ...this.back(),
      bpp: 32,
      rate: rateOf(this.half ?? this.timing),
    };
    const fb = { address: bar2.address + boot.vram, pitch: boot.stride };
    registerDisplayAdapter(
      {
        name: NAME,
        file: FILE,
        modes: [now],
        monitor: this.monitor,
        set: (m) =>
          m.width === now.width && m.height === now.height && m.bpp === 32
            ? fb
            : null,
      },
      now,
      fb,
    );
  }
}

/** Steps `wells` on: `was` is what restore() goes back to. */
export function takeDisplay(
  card: Card,
  s: DisplayState,
  was: Snapshot,
): Display {
  return new Taken(card, s, was);
}

/** What's in the firmware's picture, drawn into `s`, a few rows at a time as reading it is slow. Whether that could be done. */
async function copyPicture(card: Card, s: Surface): Promise<boolean> {
  const { boot, bar2 } = card.facts;
  const size = Math.ceil(boot.size / 4096) * 4096;
  const from = deviceMemory(bar2.address + boot.vram, size);
  if (from === undefined) return false;
  const to = card.vram.bytes(s.block);
  const row = Math.min(boot.width, s.width) * 4;
  const rows = Math.min(boot.height, s.height);
  for (let y = 0; y < rows; y++) {
    to.set(from.subarray(y * boot.stride, y * boot.stride + row), y * s.stride);
    if (y % 32 === 31) await sleep(0);
  }
  return true;
}

/**
 * Step `flip`: the picture that's shown is copied into `s` (from BAR 2, once,
 * though that's slow), with the step's number drawn into a corner by digits
 * of its own, and it's flipped to. So a boot that ends here shows the
 * desktop's boot with a number, not black. No underrun or fault for 10
 * frames, or restore() and a throw. With `back`, as arc.until=flip has it,
 * it goes back by itself after 10 s, in which the log, that fb.c still draws
 * into the firmware's picture, is copied into ours every second.
 */
export async function firstFlip(
  card: Card,
  d: Display,
  s: Surface,
  back: boolean,
): Promise<void> {
  const { log, facts } = card;
  if (!(await copyPicture(card, s)))
    log.say(
      "the picture there is can't be read: ours is black but for a number",
    );
  const number = (): void =>
    drawNumber(
      card.vram.words(s.block),
      s,
      STEPS.findIndex((x) => x.name === "flip") + 1,
    );
  number();
  const { pipe } = facts.boot;
  troubles(card, pipe);
  try {
    await d.flip(s);
    await (d as Taken).watch(10, "with a surface of ours");
  } catch (e) {
    if (!card.regs.gone) {
      log.say("back to the firmware's picture");
      d.restore();
    }
    throw e;
  }
  if (!back) return;
  log.say("it stays for 10 s, and then the firmware's picture is there again");
  // (That it worked is on the disk before anything else can go wrong.)
  await driverLog("arc")
    .kept()
    .catch(() => {});
  const until = timeNow() + 10000;
  while (timeNow() < until && !card.regs.gone) {
    if (await copyPicture(card, s)) {
      number();
      card.regs.post();
    }
    await sleep(Math.max(0, Math.min(1000, until - timeNow())));
  }
  d.restore();
  await shown(card, pipe, facts.boot.surface);
  log.say("the firmware's picture is there again");
}

/**
 * Step `adapter`: registers `s` with @/display, in the mode it's in (that
 * one only, and without `preferred`, as logging on would change to it; with
 * the monitor's others once `modes`, for which it's called again), and gives
 * fbPanicScreen its writes. At `gpu` it has a flush() from the start, which
 * is flushL2 (nothing until step `l2`): whether there's one can't change
 * later. From then on the monitor is looked after: whether it's there, and
 * which.
 */
export function registerAdapter(
  card: Card,
  d: Display,
  s: Surface,
  modes: boolean,
): void {
  void card;
  void s; // (it's what d shows)
  (d as Taken).register(modes);
}

/** After a restore() that came after registerAdapter(): an adapter whose framebuffer is the firmware's picture, with no pointer, and no writes for the panic screen any more. What's drawn from then on is seen. */
export function handBack(card: Card, d: Display): void {
  void card;
  (d as Taken).handBack();
}
