// Another mode, on an HDMI port: everything off, the PLL, everything on
// (display/intel_display.c:1652, intel_ddi.c). The riskiest thing the driver
// does to the display, and nothing else needs it: only with arc.modes=on,
// and only once rehearse() has shown that the PHY is understood.
import type { Mode } from "@/display-adapter";
import type { Monitor, Timing } from "@/hw/display/edid";
import {
  CHICKEN_TRANS,
  DDI_BUF_CTL,
  DDI_CLK_VALFREQ,
  GAMMA_MODE,
  GEN12_DCPR_STATUS_1,
  PIPESRC,
  PIPE_CHICKEN,
  PIPE_CSC_MODE,
  PIPE_MISC,
  PMDEMAND_1,
  PORT_BUF_CTL1,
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
} from "../regs";
import type { Reg } from "../regs";
import { ArcError } from "../types";
import type { Card } from "../types";
import { hideCursor } from "./cursor";
import type { Snapshot } from "./display";
import { DEFAULT_LEVELS, setLevels, startPll, stopPll } from "./phy";
import type { Levels, Pll } from "./phy";
import { hidePlane, vblanks, waitFor } from "./plane";
import { MAX_TMDS_KHZ, MIN_TMDS_KHZ, clockOf } from "./pll";
import { phySelect, portIndex, portSelect } from "./state";
import type { PortName } from "./state";
import { lineTime } from "./watermarks";

// ----------------------------------------------------------- which there are

/** Why a mode isn't offered, or null: over MAX_TMDS_KHZ or below what the PHY can, timed as no picture is, wider or higher than a pipe can be (interlaced ones aren't among an EDID's timings). */
export function modeRefusal(t: Timing): string | null {
  if (t.clock > MAX_TMDS_KHZ) return "too fast: it would be scrambled";
  if (t.clock < MIN_TMDS_KHZ) return "too slow for the PHY";
  // (Linux takes that for a rate of HDMI 2.1's: intel_hdmi_is_frl.)
  if (Math.abs(t.clock - 300000) <= 1) return "300 MHz means something else";
  if (
    !(t.width <= t.hsyncStart && t.hsyncStart < t.hsyncEnd) ||
    !(t.height <= t.vsyncStart && t.vsyncStart < t.vsyncEnd) ||
    t.hsyncEnd > t.htotal ||
    t.vsyncEnd > t.vtotal
  )
    return "its sync isn't in its blanking";
  // intel_cpu_transcoder_mode_valid, intel_mode_valid: display/intel_display.c:8214, 8167.
  if (t.width < 64 || t.htotal - t.width < 32 || t.vtotal - t.height < 5)
    return "too little blanking";
  if (t.width > 5120 || t.height > 4096 || t.htotal > 16384 || t.vtotal > 8192)
    return "too big";
  if (Math.ceil((t.htotal * 1000) / t.clock) > 64) return "its lines take long";
  return null;
}

const timing = (
  clock: number,
  h: readonly [number, number, number, number],
  v: readonly [number, number, number, number],
  sync: string,
): Timing => ({
  clock,
  width: h[0],
  hsyncStart: h[1],
  hsyncEnd: h[2],
  htotal: h[3],
  height: v[0],
  vsyncStart: v[1],
  vsyncEnd: v[2],
  vtotal: v[3],
  hsyncPositive: sync[0] === "+",
  vsyncPositive: sync[1] === "+",
});
/** The timings at 60 Hz of sizes an EDID only names (VESA's Display Monitor Timings, and CTA-861's), with CTA's code where they have one. */
const STANDARD = (): readonly {
  readonly t: Timing;
  readonly vic: number;
}[] => [
  {
    t: timing(25175, [640, 656, 752, 800], [480, 490, 492, 525], "--"),
    vic: 1,
  },
  {
    t: timing(40000, [800, 840, 968, 1056], [600, 601, 605, 628], "++"),
    vic: 0,
  },
  {
    t: timing(65000, [1024, 1048, 1184, 1344], [768, 771, 777, 806], "--"),
    vic: 0,
  },
  {
    t: timing(74250, [1280, 1390, 1430, 1650], [720, 725, 730, 750], "++"),
    vic: 4,
  },
  {
    t: timing(83500, [1280, 1352, 1480, 1680], [800, 803, 809, 831], "-+"),
    vic: 0,
  },
  {
    t: timing(108000, [1280, 1376, 1488, 1800], [960, 961, 964, 1000], "++"),
    vic: 0,
  },
  {
    t: timing(108000, [1280, 1328, 1440, 1688], [1024, 1025, 1028, 1066], "++"),
    vic: 0,
  },
  {
    t: timing(106500, [1440, 1520, 1672, 1904], [900, 903, 909, 934], "-+"),
    vic: 0,
  },
  {
    t: timing(108000, [1600, 1624, 1704, 1800], [900, 901, 904, 1000], "++"),
    vic: 0,
  },
  {
    t: timing(146250, [1680, 1784, 1960, 2240], [1050, 1053, 1059, 1089], "-+"),
    vic: 0,
  },
  {
    t: timing(148500, [1920, 2008, 2052, 2200], [1080, 1084, 1089, 1125], "++"),
    vic: 16,
  },
];
/** For the tests. */
export const standardTimings = (): readonly Timing[] =>
  STANDARD().map((s) => s.t);

const refresh = (t: Timing): number => (t.clock * 1000) / (t.htotal * t.vtotal);
/** Whether they're the same but for the clock, which may be a little off. */
export const sameTiming = (a: Timing, b: Timing): boolean =>
  a.width === b.width &&
  a.height === b.height &&
  a.htotal === b.htotal &&
  a.vtotal === b.vtotal &&
  a.hsyncStart === b.hsyncStart &&
  a.hsyncEnd === b.hsyncEnd &&
  a.vsyncStart === b.vsyncStart &&
  a.vsyncEnd === b.vsyncEnd &&
  Math.abs(a.clock - b.clock) <= b.clock * 0.02;

export type Offer = { readonly mode: Mode; readonly timing: Timing };
/**
 * What `m` can show, smallest first, one timing for each size: the one it's
 * in for the size it's in (`now`), else of its own the one nearest to
 * 60 Hz, else the standard one if it names the size.
 */
export function offers(m: Monitor | undefined, now: Timing): Offer[] {
  const out: Offer[] = [];
  const add = (t: Timing): void => {
    if (
      out.some(
        (o) => o.timing.width === t.width && o.timing.height === t.height,
      )
    )
      return;
    out.push({
      mode: { width: t.width, height: t.height, bpp: 32 },
      timing: t,
    });
  };
  add(now);
  const own = (m?.timings ?? []).filter((t) => modeRefusal(t) === null);
  for (const t of [...own].sort(
    (a, b) => Math.abs(refresh(a) - 60) - Math.abs(refresh(b) - 60),
  ))
    add(t);
  for (const { t } of STANDARD())
    if (m?.sizes.some((s) => s.width === t.width && s.height === t.height))
      add(t);
  // (A desktop on less than that is of no use.)
  return out
    .filter(
      (o) => o.timing === now || (o.mode.width >= 640 && o.mode.height >= 480),
    )
    .sort(
      (a, b) => a.mode.width * a.mode.height - b.mode.width * b.mode.height,
    );
}

// ---------------------------------------------------- what the monitor's told

/** As HDMI, with an AVI infoframe (its 8 words), or as DVI, which has none. */
export type Signal = {
  readonly hdmi: boolean;
  readonly avi: readonly number[];
};
const DVI: Signal = { hdmi: false, avi: [] };
/** The most a DVI link carries: display/intel_hdmi.c's hdmi_port_clock_limit. */
const DVI_KHZ = 165000;

/**
 * How a monitor is spoken to so that its colors are right: all values from 0
 * to 255 are used here. Over HDMI some timings mean 16 to 235 unless it's
 * said otherwise, which only a monitor that lets it be chosen heeds
 * (`selectable`); the others are sent DVI, where it's always the whole range.
 */
export function signalFor(t: Timing, m: Monitor | undefined): Signal {
  if (m?.hdmi !== true) return DVI;
  if (m.selectableRange !== true && t.clock <= DVI_KHZ) return DVI;
  const vic = STANDARD().find((s) => sameTiming(s.t, t))?.vic ?? 0;
  return { hdmi: true, avi: aviInfoframe(t, vic, m.selectableRange === true) };
}

/** hdmi_avi_infoframe_pack, as intel_write_infoframe lays it out: byte 3 is the hardware's (display/intel_hdmi.c:633). */
export function aviInfoframe(
  t: Timing,
  vic: number,
  selectable: boolean,
): number[] {
  const b = new Uint8Array(32);
  b.set([0x82, 2, 13]);
  // RGB, the active format is given, underscanned.
  b[5] = 0x10 | 2;
  // The picture's shape (4:3, 16:9, or not said); the active format is the same.
  const shape = t.width / t.height;
  const aspect =
    Math.abs(shape - 16 / 9) < 0.01
      ? 2
      : Math.abs(shape - 4 / 3) < 0.01
        ? 1
        : 0;
  b[6] = (aspect << 4) | 8;
  // The whole range.
  b[7] = selectable ? 2 << 2 : 0;
  b[8] = vic;
  b[4] = (256 - (b.reduce((a, v) => a + v, 0) % 256)) % 256;
  return Array.from(
    { length: 8 },
    (_, i) =>
      b[i * 4]! +
      b[i * 4 + 1]! * 2 ** 8 +
      b[i * 4 + 2]! * 2 ** 16 +
      b[i * 4 + 3]! * 2 ** 24,
  );
}

// ------------------------------------------------------------------ off

const ON = 0x80000000;
const RUNS = 0x40000000;
/** Of VIDEO_DIP_CTL: all packets there are but the AVI one, and that. */
const DIP_OTHERS = 0x10910111;
const DIP_AVI = 1 << 12;
/** PORT_BUF_CTL1's: the link between the pipes and the port; the port's idle. */
const LINK = 1 << 29;
const LINKED = 1 << 28;
const IDLE = 1 << 7;
const WIDTH = 0xe;
const FOUR_LANES = 3 << 1;
const REVERSED = 1 << 16;
/** CHICKEN_TRANS's: HSW_FRAME_START_DELAY, FECSTALL_DIS_DPTSTREAM_DPTTG, DP_FEC_BS_JITTER_WA, DP_DSC_INSERT_SF_AT_EOL_WA. */
const FRAME_START = 0x18000000;
const FEC_STALL = 1 << 23;
const FEC_JITTER = 1 << 15;
const DSC_END_OF_LINE = 1 << 4;
/** PIPE_CHICKEN's (icl_set_pipe_chicken, display/intel_display.c:676). */
const PIPE_BITS = 0x40008080;

/**
 * Planes, pipe, port and PLL off: hsw_crtc_disable, display/intel_display.c:1770.
 * With `anyway`, for getting out of a mode that failed half way, what doesn't
 * go off in time is only logged, as Linux does.
 */
export async function pipeDown(
  card: Card,
  pipe: number,
  port: PortName,
  anyway = false,
): Promise<void> {
  const { regs, log } = card;
  const i = portIndex(port);
  const step = async (what: string, f: () => unknown): Promise<void> => {
    try {
      await f();
    } catch (e) {
      if (regs.gone || !anyway) throw e;
      log.say(`${what}: ${(e as Error).message}`);
    }
  };
  log.say("down: planes, pipe, port, PLL");
  await step("planes off", async () => {
    hideCursor(card, pipe);
    hidePlane(card, pipe);
    await vblanks(card, pipe, 2);
  });
  await step("pipe off", async () => {
    regs.modify(TRANSCONF[pipe]!, ON, 0);
    regs.modify(CHICKEN_TRANS[pipe]!, FEC_STALL, 0);
    await regs.wait(TRANSCONF[pipe]!, RUNS, 0, 100);
  });
  regs.write(TRANS_VRR_CTL[pipe]!, 0);
  regs.write(TRANS_DDI_FUNC_CTL2[pipe]!, 0);
  // On, the port, and what it speaks.
  regs.modify(TRANS_DDI_FUNC_CTL[pipe]!, 0xff000000, 0);
  regs.modify(VIDEO_DIP_CTL[pipe]!, DIP_OTHERS + DIP_AVI, 0);
  await step("port off", async () => {
    regs.modify(DDI_BUF_CTL[i]!, ON, 0);
    await regs.wait(PORT_BUF_CTL1[i]!, IDLE, IDLE, 10);
  });
  await step("link off", async () => {
    regs.modify(PORT_BUF_CTL1[i]!, LINK, 0);
    await regs.wait(PORT_BUF_CTL1[i]!, LINKED, 0, 0.1);
  });
  regs.write(TRANS_CLK_SEL[pipe]!, 0);
  await step("PLL off", () => stopPll(card, port));
}

// ------------------------------------------------------------------- on

/** What a mode is, as registers' values. */
type Values = {
  readonly kHz: number;
  readonly func: number;
  readonly func2: number;
  readonly vrr: number;
  readonly source: number;
  readonly misc: number;
  /** The pipe's gamma table and color conversion: 0 is neither. The firmware may have one that makes the range a TV's. */
  readonly gamma: number;
  readonly csc: number;
  /** TRANS_*, in the order they're written. */
  readonly timings: readonly (readonly [readonly Reg[], number])[];
  readonly mult: number;
  readonly line: number;
  readonly dip: number;
  readonly avi: readonly number[];
  readonly gcp: number | null;
};

const both = (upper: number, lower: number): number =>
  (upper - 1) * 65536 + lower - 1;

/** intel_ddi_transcoder_func_reg_val_get, intel_set_transcoder_timings, bdw_set_pipe_misc. */
export function valuesFor(port: PortName, t: Timing, s: Signal): Values {
  return {
    kHz: t.clock,
    func:
      ON +
      portSelect(port) * 2 ** 27 +
      (s.hdmi ? 0 : 1 << 24) +
      (t.vsyncPositive ? 1 << 17 : 0) +
      (t.hsyncPositive ? 1 << 16 : 0) +
      FOUR_LANES,
    func2: 0,
    vrr: 0,
    source: both(t.width, t.height),
    // 8 bits a color; PIPE_MISC_HDR_MODE_PRECISION, PIPE_MISC_PIXEL_ROUNDING_TRUNC.
    misc: (1 << 23) + (1 << 8),
    gamma: 0,
    csc: 0,
    timings: [
      [TRANS_SET_CONTEXT_LATENCY, 0],
      [TRANS_VSYNCSHIFT, 0],
      [TRANS_HTOTAL, both(t.htotal, t.width)],
      [TRANS_HBLANK, both(t.htotal, t.width)],
      [TRANS_HSYNC, both(t.hsyncEnd, t.hsyncStart)],
      [TRANS_VTOTAL, both(t.vtotal, t.height)],
      // (Its start isn't used any more: TRANS_SET_CONTEXT_LATENCY.)
      [TRANS_VBLANK, both(t.vtotal, 1)],
      [TRANS_VSYNC, both(t.vsyncEnd, t.vsyncStart)],
    ],
    mult: 0,
    line: lineTime(t),
    dip: s.hdmi ? DIP_AVI : 0,
    avi: s.avi,
    gcp: null,
  };
}

/** The firmware's own, from before anything was changed. */
function valuesBefore(was: Snapshot, pipe: number, pll: Pll): Values {
  const v = (list: readonly Reg[]): number => {
    const value = was.registers.get(list[pipe]!);
    if (value === undefined)
      throw new Error(`arc: ${list[pipe]!.name} isn't in the snapshot`);
    return value;
  };
  return {
    kHz: clockOf(pll.words),
    func: v(TRANS_DDI_FUNC_CTL),
    func2: v(TRANS_DDI_FUNC_CTL2),
    vrr: v(TRANS_VRR_CTL),
    source: v(PIPESRC),
    misc: v(PIPE_MISC),
    gamma: v(GAMMA_MODE),
    csc: v(PIPE_CSC_MODE),
    timings: [
      TRANS_SET_CONTEXT_LATENCY,
      TRANS_VSYNCSHIFT,
      TRANS_HTOTAL,
      TRANS_HBLANK,
      TRANS_HSYNC,
      TRANS_VTOTAL,
      TRANS_VBLANK,
      TRANS_VSYNC,
    ].map((r) => [r, v(r)] as const),
    mult: v(TRANS_MULT),
    line: v(WM_LINETIME),
    dip: v(VIDEO_DIP_CTL),
    avi: VIDEO_DIP_AVI_DATA.map(v),
    gcp: v(VIDEO_DIP_GCP),
  };
}

/**
 * Before a mode is changed, while the one before is still on: the power
 * controller is asked for the port's clock (intel_pmdemand_program_params,
 * display/intel_pmdemand.c:520), and only that part of PMDEMAND_1 changes. It's
 * only ever raised: Linux lowers it after, which saves power at the most.
 */
export async function demand(card: Card, kHz: number): Promise<void> {
  const { regs } = card;
  const mhz = Math.ceil(kHz / 1000);
  if (mhz <= ((regs.read(PMDEMAND_1) >>> 8) & 0x7ff)) return;
  await regs.wait(PMDEMAND_1, ON, 0, 10);
  await regs.wait(GEN12_DCPR_STATUS_1, 1 << 26, 0, 10);
  regs.modify(PMDEMAND_1, 0x7ff00, mhz << 8);
  regs.modify(PMDEMAND_1, 0, ON);
  await regs.wait(PMDEMAND_1, ON, 0, 10);
}

/** `anyway`: as waitFor() has it. hsw_crtc_enable, display/intel_display.c:1652, with intel_ddi_pre_enable_hdmi and intel_ddi_enable_hdmi, display/intel_ddi.c:2993, 3417. */
async function bringUp(
  card: Card,
  pipe: number,
  port: PortName,
  v: Values,
  pll: Pll,
  levels: Levels,
  anyway: boolean,
): Promise<void> {
  const { regs } = card;
  const i = portIndex(port);
  const w = (list: readonly Reg[], value: number): void =>
    regs.write(list[pipe]!, value);
  await startPll(card, port, v.kHz, pll.words, pll.reversed, anyway);
  w(TRANS_CLK_SEL, phySelect(port) * 2 ** 28);

  // The infoframes, while the port's function is off (hsw_set_infoframes, hsw_write_infoframe).
  regs.modify(VIDEO_DIP_CTL[pipe]!, DIP_OTHERS + DIP_AVI, 0);
  if (v.gcp !== null) w(VIDEO_DIP_GCP, v.gcp);
  if (v.avi.length > 0)
    VIDEO_DIP_AVI_DATA.forEach((r, n) => w(r, v.avi[n] ?? 0));
  regs.modify(VIDEO_DIP_CTL[pipe]!, 0, v.dip & (DIP_OTHERS + DIP_AVI));

  w(PIPESRC, v.source);
  w(PIPE_MISC, v.misc);
  for (const [r, value] of v.timings) w(r, value);
  w(TRANS_MULT, v.mult);
  regs.modify(CHICKEN_TRANS[pipe]!, FRAME_START, 0);
  w(TRANSCONF, 0);
  w(WM_LINETIME, v.line);
  regs.modify(PIPE_CHICKEN[pipe]!, 0, PIPE_BITS);
  // (icl_color_commit_arm, display/intel_color.c:1160.)
  w(GAMMA_MODE, v.gamma);
  w(PIPE_CSC_MODE, v.csc);

  w(TRANS_DDI_FUNC_CTL2, v.func2);
  w(TRANS_DDI_FUNC_CTL, v.func);
  w(TRANS_VRR_CTL, v.vrr);
  regs.modify(CHICKEN_TRANS[pipe]!, DSC_END_OF_LINE, FEC_JITTER);
  w(TRANSCONF, ON);

  // The link, the transmitters' levels, and the port itself.
  regs.modify(PORT_BUF_CTL1[i]!, 0, LINK);
  await waitFor(card, anyway, PORT_BUF_CTL1[i]!, LINKED, LINKED, 0.1);
  await setLevels(card, port, levels);
  const reversed = pll.reversed ? REVERSED : 0;
  regs.modify(PORT_BUF_CTL1[i]!, WIDTH + REVERSED, FOUR_LANES + reversed);
  regs.write(DDI_BUF_CTL[i]!, ON + FOUR_LANES + reversed);
  await waitFor(card, anyway, PORT_BUF_CTL1[i]!, IDLE, 0, 10);
  await waitFor(card, anyway, TRANSCONF[pipe]!, RUNS, RUNS, 100);
  await vblanks(card, pipe, 2);
}

/** And on, but no plane yet; after demand(). */
export async function pipeUp(
  card: Card,
  pipe: number,
  port: PortName,
  t: Timing,
  pll: Pll,
  signal: Signal,
  levels: Levels = DEFAULT_LEVELS,
  anyway = false,
): Promise<void> {
  const why = modeRefusal(t);
  if (why !== null) throw new ArcError(why);
  card.log.say(
    `up: ${t.width}x${t.height}, ${t.clock} kHz, as ${signal.hdmi ? "HDMI" : "DVI"}`,
  );
  await bringUp(
    card,
    pipe,
    port,
    valuesFor(port, t, signal),
    pll,
    levels,
    anyway,
  );
}

/** pipeUp with the snapshot's registers and the PLL's words that were read. */
export async function pipeUpAsBefore(
  card: Card,
  was: Snapshot,
  pll: Pll,
  levels: Levels = DEFAULT_LEVELS,
  anyway = false,
): Promise<void> {
  const { pipe, port } = was.state;
  if (port === null) throw new ArcError("the firmware's port isn't known");
  card.log.say("up: as the firmware had it");
  await bringUp(
    card,
    pipe,
    port,
    valuesBefore(was, pipe, pll),
    pll,
    levels,
    anyway,
  );
}

/** The registers of a port that valuesBefore doesn't have, for the snapshot. */
export const portRegisters = (port: PortName): readonly Reg[] =>
  [DDI_BUF_CTL, DDI_CLK_VALFREQ, PORT_BUF_CTL1].map((l) => l[portIndex(port)]!);
