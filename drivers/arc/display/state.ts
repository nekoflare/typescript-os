// What the display is doing, as its registers say, all by reads: which pipe
// is lit, by which port, in which mode, from what memory. The firmware set
// it up; at `display` the driver changes only what it must of it.
import { timeNow } from "jsos:intrinsics";
import type { Timing } from "@/hw/display/edid";
import { PTE_PRESENT, PTE_VRAM, readEntry } from "../ggtt";
import { hex8 } from "../log";
import { pipeAwake } from "../registers";
import {
  BXT_DE_PLL_ENABLE,
  CDCLK_CTL,
  CDCLK_SQUASH_CTL,
  CUR_BUF_CFG,
  CURCNTR,
  DBUF_CTL,
  DDI_BUF_CTL,
  DDI_CLK_VALFREQ,
  DISP_ARB_CTL2,
  GAMMA_MODE,
  GU_CNTL_PROTECTED,
  HSW_PWR_WELL_CTL1,
  HSW_PWR_WELL_CTL2,
  MBUS_CTL,
  MTL_LATENCY,
  MTL_LATENCY_SAGV,
  MTL_MEM_SS_INFO_GLOBAL,
  OTHER_PLANES,
  PIPEDSL,
  PIPESRC,
  PIPE_FRMCOUNT,
  PIPE_CSC_MODE,
  PIPE_MBUS_DBOX_CTL,
  PIPE_MISC,
  PLANE_BUF_CFG,
  PLANE_COLOR_CTL,
  PLANE_CTL,
  PLANE_OFFSET,
  PLANE_POS,
  PLANE_SIZE,
  PLANE_STRIDE,
  PLANE_SURF,
  PLANE_SURFLIVE,
  PLANE_WM,
  PMDEMAND_0,
  PMDEMAND_1,
  PORT_BUF_CTL1,
  PORT_BUF_CTL2,
  PORT_CLOCK_CTL,
  POWER_WELLS,
  PS_CTRL_1,
  PS_CTRL_2,
  SDEISR,
  SKL_DFSM,
  SKL_DSSM,
  SKL_FUSE_STATUS,
  SOUTH_CHICKEN1,
  TRANSCONF,
  TRANS_CLK_SEL,
  TRANS_DDI_FUNC_CTL,
  TRANS_HBLANK,
  TRANS_HSYNC,
  TRANS_HTOTAL,
  TRANS_SET_CONTEXT_LATENCY,
  TRANS_VBLANK,
  TRANS_VRR_CTL,
  TRANS_VSYNC,
  TRANS_VTOTAL,
  VIDEO_DIP_AVI_DATA,
  VIDEO_DIP_CTL,
} from "../regs";
import type { Reg } from "../regs";
import { ArcError } from "../types";
import type { BootPicture, Halves, Log, Registers } from "../types";

export type PortName = "TC1" | "TC2" | "TC3" | "TC4";
export const PORT_NAMES: readonly PortName[] = ["TC1", "TC2", "TC3", "TC4"];
/** Their DDC's pin, for GMBUS0. */
export const DDC_PIN: Readonly<Record<PortName, number>> = {
  TC1: 9,
  TC2: 10,
  TC3: 11,
  TC4: 12,
};
/** A port's place in the registers' lists. */
export const portIndex = (p: PortName): number => PORT_NAMES.indexOf(p);
/** TC1's number among the ports, as TRANS_DDI_FUNC_CTL has it (less 1): PORT_TC1, display/intel_display_limits.h:105. */
const PORT_TC1 = 3;
/** And among the PHYs, as TRANS_CLK_SEL has it (less 1): PHY_F, by intel_port_to_phy, display/intel_display.c:1884. */
const PHY_TC1 = 5;
export const pipeName = (pipe: number): string => "ABCD"[pipe]!;
/** What TRANS_DDI_FUNC_CTL's 30:27 and TRANS_CLK_SEL's 31:28 say for a port. */
export const portSelect = (p: PortName): number => portIndex(p) + PORT_TC1 + 1;
export const phySelect = (p: PortName): number => portIndex(p) + PHY_TC1 + 1;

/** The only clock the display of this card runs at, kHz: xe2hpd_cdclk_table, display/intel_cdclk.c:1517. */
export const CDCLK_KHZ = 652800;
/** GU_CNTL_PROTECTED's: there's a display (DEPRESENT). */
const DISPLAY_PRESENT = 0x200;
/** SKL_DFSM's: that pipe is fused off. */
const PIPE_FUSED_OFF = [1 << 30, 1 << 21, 1 << 28, 1 << 22];
const ON = 0x80000000;
const RUNS = 0x40000000;
/** PLANE_CTL's: what says that a picture is anything but plain XRGB8888: format (27:23), color key, order, decompression, tiling, mirrored, rotated. */
const PLANE_ODD = 0x0ff09d13;
const PLANE_XRGB8888 = 0x04000000;
/** PLANE_CTL's 12:10. */
const PLANE_TILED = 0x1c00;

export type DisplayState = {
  /** The wells that are on: bits of POWER_WELLS' places. */
  wells: number;
  /** The one lit pipe, 0 to 3. */
  readonly pipe: number;
  /** Its port, or null: another than TC1 to TC4. */
  readonly port: PortName | null;
  readonly protocol: "hdmi" | "dvi" | "dp" | "other";
  /** As it's timed: `clock` is worked out from the time frames take, so roughly right only (0.1 %, and more if this CPU had other things to do). */
  readonly timing: Timing;
  /** The picture's, as plane 1 has it. */
  readonly width: number;
  readonly height: number;
  /** Plane 1's. */
  readonly surface: number;
  readonly stride: number;
  readonly linear: boolean;
  /** XRGB8888, the right way round, with nothing done to it. */
  readonly plain: boolean;
  readonly offset: number;
  /** Where it's on the screen: 0 is the upper left corner. */
  readonly position: number;
  /** Blocks of the display's buffer it has: [first, end). */
  readonly buffer: readonly [number, number];
  readonly scaler: boolean;
  readonly otherPlanes: boolean;
  readonly pointer: boolean;
  /** Its lines are scrambled (over 340 MHz), or deeper than 8 bits: what the driver doesn't do. */
  readonly fancy: boolean;
  /** kHz: 652800 is the only one it may have. */
  readonly cdclk: number;
};

/** "1920x1080 at 60 Hz" */
export function describeTiming(t: Timing): string {
  const hz = (t.clock * 1000) / (t.htotal * t.vtotal);
  return `${t.width}x${t.height} at ${hz.toFixed(hz % 1 < 0.05 || hz % 1 > 0.95 ? 0 : 1)} Hz`;
}

/** Which wells are on, of a control register's value: 2i is well i's state. */
export function wellsOf(control: number): number {
  let on = 0;
  for (const i of Object.values(POWER_WELLS))
    if (Math.floor(control / 4 ** i) % 2 === 1) on |= 1 << i;
  return on;
}
const wellNames = (wells: number): string =>
  Object.entries(POWER_WELLS)
    .filter(([, i]) => (wells >>> i) & 1)
    .map(([n]) => n)
    .join(", ") || "none";

/** The display's clock in kHz, as bxt_get_cdclk has it (display/intel_cdclk.c:1784). */
export function cdclkOf(pll: number, control: number, squash: number): number {
  const ref = 38400;
  if (pll >>> 30 !== 3) return ref / 2; // it's off, or not locked: the crystal's
  const vco = (pll & 0xff) * ref;
  const div = [2, 3, 4, 8][(control >>> 22) & 3]!;
  if (squash < ON) return Math.round(vco / div);
  const size = ((squash >>> 24) & 15) + 1;
  let ones = 0;
  for (let w = (squash & 0xffff) >>> (16 - size); w !== 0; w >>>= 1)
    ones += w & 1;
  return Math.round((ones * vco) / (size * div));
}

/** ms a frame takes (the middle one of a few, as others may have this CPU in between), or null: it stands still. */
function frameTime(regs: Registers, pipe: number): number | null {
  const took: number[] = [];
  regs.quietly(() => {
    const start = timeNow();
    let last = regs.read(PIPE_FRMCOUNT[pipe]!);
    let since = -1;
    while (took.length < 7 && timeNow() - start < 500) {
      const n = regs.read(PIPE_FRMCOUNT[pipe]!);
      if (n === last) continue;
      const t = timeNow();
      if (since >= 0 && n === (last + 1) % 2 ** 32) took.push(t - since);
      since = t;
      last = n;
    }
  });
  if (took.length === 0) return null;
  took.sort((a, b) => a - b);
  return took[took.length >> 1]!;
}

const low = (v: number): number => (v & 0xffff) + 1;
const high = (v: number): number => (v >>> 16) + 1;

/** Step `picture`: only registers of pipes whose well is on are read. Throws unless exactly one pipe is lit. */
export function lookAtDisplay(regs: Registers, log: Log): DisplayState {
  if ((regs.read(GU_CNTL_PROTECTED) & DISPLAY_PRESENT) === 0)
    throw new ArcError("GU_CNTL_PROTECTED says the card has no display");
  const fused = regs.read(SKL_DFSM);
  const strap = regs.read(SKL_DSSM);
  const asked = regs.read(HSW_PWR_WELL_CTL1);
  const ours = regs.read(HSW_PWR_WELL_CTL2);
  regs.read(SKL_FUSE_STATUS);
  // (Both have the wells' state; who asked is what differs.)
  const wells = wellsOf(asked) | wellsOf(ours);
  log.say(`power: ${wellNames(wells)}`);
  if (((wells >>> POWER_WELLS.PW1) & 1) === 0)
    throw new ArcError("the display's power is off (PW1)");
  pipeAwake(regs, { wells });

  const cdclk = cdclkOf(
    regs.read(BXT_DE_PLL_ENABLE),
    regs.read(CDCLK_CTL),
    regs.read(CDCLK_SQUASH_CTL),
  );
  log.say(
    `the display's clock: ${cdclk / 1000} MHz${strap >>> 29 === 2 ? "" : ", of a crystal that isn't 38.4 MHz"}`,
  );

  const lit: number[] = [];
  for (let p = 0; p < 4; p++) {
    if (((wells >>> (POWER_WELLS.A + p)) & 1) === 0) continue;
    if ((fused & PIPE_FUSED_OFF[p]!) !== 0) continue;
    const f = regs.read(TRANS_DDI_FUNC_CTL[p]!);
    const c = regs.read(TRANSCONF[p]!);
    if (f >= ON && c >= ON && (c & RUNS) !== 0) lit.push(p);
  }
  if (lit.length !== 1)
    throw new ArcError(
      lit.length === 0
        ? "no pipe is lit: the monitor is on something else, or off"
        : `pipes ${lit.map(pipeName).join(" and ")} are lit: this only knows one`,
    );
  const pipe = lit[0]!;
  const read = (list: readonly Reg[]): number => regs.read(list[pipe]!);

  // The port, and the mode.
  const func = regs.quietly(() => read(TRANS_DDI_FUNC_CTL));
  const select = (func >>> 27) & 15;
  const port = PORT_NAMES[select - PORT_TC1 - 1] ?? null;
  const protocol = (["hdmi", "dvi", "dp", "dp"] as const)[(func >>> 24) & 7];
  const clkSel = read(TRANS_CLK_SEL);
  if (port !== null && clkSel >>> 28 !== phySelect(port))
    log.say(`(its clock is of PHY ${(clkSel >>> 28) - 1}, not the port's?)`);
  const h = read(TRANS_HTOTAL);
  read(TRANS_HBLANK);
  const hs = read(TRANS_HSYNC);
  const v = read(TRANS_VTOTAL);
  read(TRANS_VBLANK);
  const vs = read(TRANS_VSYNC);
  const source = read(PIPESRC);
  read(PIPE_MISC);
  read(GAMMA_MODE);
  read(PIPE_CSC_MODE);
  read(TRANS_SET_CONTEXT_LATENCY);
  read(TRANS_VRR_CTL);
  const scaler = read(PS_CTRL_1) >= ON || read(PS_CTRL_2) >= ON;
  read(VIDEO_DIP_CTL);
  for (const word of VIDEO_DIP_AVI_DATA.slice(0, 5)) read(word);

  // Plane 1.
  const ctl = read(PLANE_CTL);
  if (ctl < ON) throw new ArcError("the lit pipe's first plane is off");
  const stride = (read(PLANE_STRIDE) & 0xfff) * 64;
  const position = read(PLANE_POS);
  const size = read(PLANE_SIZE);
  const surface = Math.floor(read(PLANE_SURF) / 4096) * 4096;
  const live = Math.floor(read(PLANE_SURFLIVE) / 4096) * 4096;
  const offset = read(PLANE_OFFSET);
  read(PLANE_COLOR_CTL);
  const cfg = read(PLANE_BUF_CFG);
  for (const level of PLANE_WM) read(level);
  const last = (cfg >>> 16) & 0x1fff;
  const buffer = [cfg & 0x1fff, last === 0 ? 0 : last + 1] as const;
  let otherPlanes = false;
  for (const plane of OTHER_PLANES) if (read(plane) >= ON) otherPlanes = true;
  const pointer = (read(CURCNTR) & 0x27) !== 0;
  read(CUR_BUF_CFG);
  if (live !== surface)
    throw new ArcError(
      `PLANE_SURFLIVE is ${hex8(live)}, not PLANE_SURF's: who's flipping?`,
    );

  // For the log alone: what the later steps go by.
  for (const r of [
    ...DBUF_CTL,
    MBUS_CTL,
    DISP_ARB_CTL2,
    ...MTL_LATENCY,
    MTL_LATENCY_SAGV,
    MTL_MEM_SS_INFO_GLOBAL,
    PMDEMAND_0,
    PMDEMAND_1,
    SDEISR,
    SOUTH_CHICKEN1,
  ])
    regs.read(r);
  read(PIPE_MBUS_DBOX_CTL);
  if (port !== null)
    for (const list of [
      PORT_CLOCK_CTL,
      PORT_BUF_CTL1,
      PORT_BUF_CTL2,
      DDI_BUF_CTL,
      DDI_CLK_VALFREQ,
    ])
      regs.read(list[portIndex(port)]!);

  // Whether it moves, and how fast.
  const line = read(PIPEDSL) & 0xfffff;
  const ms = frameTime(regs, pipe);
  if (ms === null)
    throw new ArcError(
      `pipe ${pipeName(pipe)} is on, but no frame passes (line ${line})`,
    );
  const timing: Timing = {
    clock: Math.round((high(h) * high(v)) / ms),
    width: low(h),
    hsyncStart: low(hs),
    hsyncEnd: high(hs),
    htotal: high(h),
    height: low(v),
    vsyncStart: low(vs),
    vsyncEnd: high(vs),
    vtotal: high(v),
    hsyncPositive: (func & 0x10000) !== 0,
    vsyncPositive: (func & 0x20000) !== 0,
  };
  const s: DisplayState = {
    wells,
    pipe,
    port,
    protocol: protocol ?? "other",
    timing,
    width: low(size),
    height: high(size),
    surface,
    stride,
    linear: (ctl & PLANE_TILED) === 0,
    plain: (ctl & PLANE_ODD) >>> 0 === PLANE_XRGB8888,
    offset,
    position,
    buffer,
    scaler,
    otherPlanes,
    pointer,
    fancy: (func & 0x007000d1) !== 0,
    cdclk,
  };
  pipeAwake(regs, s);
  log.say(
    `pipe ${pipeName(pipe)} shows ${describeTiming(timing)} (${(timing.clock / 1000).toFixed(2)} MHz) by ${s.protocol} on ${port ?? `port ${select - 1}`}` +
      (high(source) === s.width && low(source) === s.height
        ? ""
        : `, from ${high(source)}x${low(source)}`),
  );
  log.say(
    `its picture: ${s.width}x${s.height}, ${stride} bytes a row, at ${hex8(surface)} of the GGTT, blocks ${buffer[0]} to ${buffer[1] - 1} of the buffer`,
  );
  return s;
}

/** The address in an entry: 51:12 of it. */
export const entryAddress = (e: Halves): number =>
  (e.hi & 0xfffff) * 2 ** 32 + Math.floor(e.lo / 4096) * 4096;

/**
 * Step `proof`: every GGTT entry of the picture is there, in video memory
 * and next to the one before, and BAR 2 + the first one's address is where
 * the bootloader says its framebuffer is, in size, stride and owner. That
 * proves the pipe, the BARs, the GGTT and all arithmetic at once; without it
 * nothing goes on.
 */
export function provePicture(
  s: DisplayState,
  bar0: number,
  bar2: { address: number; size: number },
  screen: {
    address: number;
    width: number;
    height: number;
    owner?: string | null;
  } | null,
  path: string,
  log: Log,
): BootPicture {
  const no = (why: string): never => {
    throw new ArcError(`the picture isn't what the bootloader says: ${why}`);
  };
  if (screen === null) return no("it gave no framebuffer");
  if (!s.linear || s.offset !== 0)
    return no("it's tiled, or doesn't begin where its memory does");
  if (s.stride < s.width * 4) no(`${s.stride} bytes a row for ${s.width}`);
  const size = Math.ceil((s.stride * s.height) / 4096) * 4096;
  if (s.surface + size > 2 ** 32) no("it goes past the GGTT's end");

  const first = readEntry(bar0, s.surface);
  const vram = entryAddress(first);
  const flags: Halves = {
    lo: first.lo & 0xfff,
    hi: (first.hi & 0xfff00000) >>> 0,
  };
  const show = (e: Halves): string => `${hex8(e.hi)}_${hex8(e.lo)}`;
  const pages = size / 4096;
  for (let i = 0; i < pages; i++) {
    const e = i === 0 ? first : readEntry(bar0, s.surface + i * 4096);
    if (i === 0 || i === pages - 1)
      log.say(`entry of ${hex8(s.surface + i * 4096)} = ${show(e)}`);
    if ((e.lo & PTE_PRESENT) === 0)
      no(`page ${i} of ${pages} isn't there (${show(e)})`);
    if ((e.lo & PTE_VRAM) === 0)
      no(`page ${i} of ${pages} isn't in video memory (${show(e)})`);
    if (entryAddress(e) !== vram + i * 4096)
      no(`page ${i} of ${pages} isn't next to the one before (${show(e)})`);
    if ((e.lo & 0xfff) !== flags.lo || (e.hi & 0xfff00000) >>> 0 !== flags.hi)
      no(`page ${i} of ${pages} is mapped another way (${show(e)})`);
  }
  const hex = (n: number): string => `0x${n.toString(16)}`;
  log.say(
    `${pages} entries, all in a row: video memory ${hex(vram)}, and with BAR 2 ${hex(bar2.address + vram)}; the bootloader's framebuffer is at ${hex(screen.address)}`,
  );
  if (vram + size > bar2.size) no("it's beyond BAR 2");
  if (bar2.address + vram !== screen.address)
    no(`its memory is at ${hex(bar2.address + vram)}`);
  if (screen.width !== s.width || screen.height !== s.height)
    no(
      `${s.width}x${s.height}, not ${screen.width}x${screen.height} pixels big`,
    );
  if (screen.owner !== undefined && screen.owner !== path)
    no(`the memory is ${screen.owner ?? "RAM"}'s, not ${path}'s`);
  return {
    pipe: s.pipe,
    surface: s.surface,
    vram,
    size,
    width: s.width,
    height: s.height,
    stride: s.stride,
    flags,
  };
}

/**
 * Why the driver mustn't take this display over, all of it at once, each in
 * plain words (none: it may): the port isn't HDMI's or DVI's on TC1 to TC4,
 * a scaler or another plane is on, the picture isn't plain XRGB8888 that
 * fills the screen, or CDCLK isn't 652.8 MHz.
 */
export function refusals(s: DisplayState): string[] {
  const why: string[] = [];
  if (s.protocol !== "hdmi" && s.protocol !== "dvi")
    why.push(
      `the monitor is on ${s.protocol === "dp" ? "DisplayPort" : "something else than HDMI"}, which this doesn't do`,
    );
  if (s.port === null)
    why.push("the monitor is on none of the ports TC1 to TC4");
  if (s.fancy)
    why.push(
      "the signal is scrambled, or deeper than 8 bits a color, which this doesn't do",
    );
  if (s.scaler)
    why.push(
      "the picture is scaled (is `resolution:` in limine.conf the monitor's own?)",
    );
  if (s.otherPlanes) why.push("more than one plane is on");
  if (!s.linear) why.push("the picture is tiled");
  if (!s.plain) why.push("the picture isn't plain XRGB8888");
  if (s.offset !== 0) why.push("the picture begins inside its memory");
  if (
    s.position !== 0 ||
    s.width !== s.timing.width ||
    s.height !== s.timing.height
  )
    why.push(
      `the picture, ${s.width}x${s.height}, doesn't fill the screen, ${s.timing.width}x${s.timing.height}`,
    );
  if (s.cdclk !== CDCLK_KHZ)
    why.push(
      `the display's clock is ${s.cdclk / 1000} MHz, not ${CDCLK_KHZ / 1000}`,
    );
  if (!(s.buffer[1] > s.buffer[0]))
    why.push("the plane has no part of the display's buffer");
  return why;
}

/** The same as one sentence, or null. */
export function refusal(s: DisplayState): string | null {
  const why = refusals(s);
  return why.length === 0 ? null : why.join("; ");
}
