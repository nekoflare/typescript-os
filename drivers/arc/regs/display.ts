// The display's registers (../display/). Those of a pipe are there only while
// its power well is on (POWER_WELLS): state.ts looks before it reads one.
// Pipes and transcoders are the same four here, A to D, 0x1000 apart but
// where said; ports are TC1 to TC4, as all of this card's outputs are (its
// PHYs are of one kind, C20: display/intel_cx0_phy.c:38).
import { ALL, each, reg } from "./reg";
import type { Reg } from "./reg";

type Options = Partial<Omit<Reg, "name" | "at" | "from">>;
const PIPES = ["A", "B", "C", "D"];
const PORTS = ["TC1", "TC2", "TC3", "TC4"];
/** Pipe A's to D's. */
const pipes = (
  name: string,
  a: number,
  from: string,
  o?: Options,
  step = 0x1000,
) => each(`${name}_#`, a, step, 4, from, o, PIPES);
/** Ports TC1's to TC4's. */
const ports = (
  name: string,
  tc1: number,
  step: number,
  from: string,
  o?: Options,
) => each(`${name}_#`, tc1, step, 4, from, o, PORTS);
/** Several of each pipe's, 4 bytes apart (watermarks' levels): [level][pipe]. */
const levels = (
  name: string,
  a: number,
  n: number,
  from: string,
  o?: Options,
) =>
  Array.from({ length: n }, (_, i) => pipes(`${name}${i}`, a + i * 4, from, o));

/** Anybody's from `display` on, all of it. */
const all = { write: "display", bits: ALL } as const;
const some = (bits: number) => ({ write: "display", bits }) as const;

// ------------------------------------------------- what's there, and power

/** Pipes fused off: 30 A, 21 B, 28 C, 22 D. */
export const SKL_DFSM = reg(
  "SKL_DFSM",
  0x51000,
  "display/intel_display_regs.h:1753",
);
/** 31:29 the crystal: 2 is 38.4 MHz. */
export const SKL_DSSM = reg(
  "SKL_DSSM",
  0x51004,
  "display/intel_display_regs.h:1781",
);
/** Power wells, by their place in the registers below: 2i is a well's state, 2i + 1 asks for it (display/intel_display_regs.h:2395). */
export const POWER_WELLS = { PW1: 0, PW2: 1, A: 5, B: 6, C: 7, D: 8 } as const;
/** What the firmware asked for, and what the driver does. */
export const HSW_PWR_WELL_CTL1 = reg(
  "HSW_PWR_WELL_CTL1",
  0x45400,
  "display/intel_display_regs.h:2374",
);
export const HSW_PWR_WELL_CTL2 = reg(
  "HSW_PWR_WELL_CTL2",
  0x45404,
  "display/intel_display_regs.h:2375",
  some(0x0002a80a),
);
/** 27 - n: well n - 1's fuses are read. */
export const SKL_FUSE_STATUS = reg(
  "SKL_FUSE_STATUS",
  0x42000,
  "display/intel_display_regs.h:2479",
);
/** Off: the display's deeper sleep (3, 1:0), and what holds the PHYs (21, 20). */
export const DC_STATE_EN = reg(
  "DC_STATE_EN",
  0x45504,
  "display/intel_display_regs.h:3076",
  some(0x0030000b),
);
/** 4 and 6 on. */
export const HSW_NDE_RSTWRN_OPT = reg(
  "HSW_NDE_RSTWRN_OPT",
  0x46408,
  "display/intel_display_regs.h:1737",
  some(0x50),
);
/** 31, 29, 27, 25 (pipes D to A) off once a pipe's well is on (22021048059). */
export const CLKGATE_DIS_DSSDSC = reg(
  "CLKGATE_DIS_DSSDSC",
  0x46548,
  "display/intel_display_regs.h:2464",
  some(0xaa000000),
);
/** 27 off and 0 on, before a plane or pointer is turned on. (What Linux does: `intel_de_rmw(display, CHICKEN_MISC_2, BIT(27), 1)`.) */
export const CHICKEN_MISC_2 = reg(
  "CHICKEN_MISC_2",
  0x42084,
  "display/intel_display_regs.h:1638",
  some(0x08000001),
);

// ------------------------------------------ the display's clock: only read

export const BXT_DE_PLL_ENABLE = reg(
  "BXT_DE_PLL_ENABLE",
  0x46070,
  "display/intel_display_regs.h:3067",
);
export const CDCLK_CTL = reg(
  "CDCLK_CTL",
  0x46000,
  "display/intel_display_regs.h:2774",
);
export const CDCLK_SQUASH_CTL = reg(
  "CDCLK_SQUASH_CTL",
  0x46008,
  "display/intel_display_regs.h:2799",
);

// ------------------------------------------- pipes, transcoders, timings

const mode = all;
/** 31 on, 30:27 the port + 1, 26:24 what it speaks, 22:20 depth, 17 and 16 sync's signs, 3:1 lanes. */
export const TRANS_DDI_FUNC_CTL = pipes(
  "TRANS_DDI_FUNC_CTL",
  0x60400,
  "display/intel_display_regs.h:2484",
  mode,
);
export const TRANS_DDI_FUNC_CTL2 = pipes(
  "TRANS_DDI_FUNC_CTL2",
  0x60404,
  "display/intel_display_regs.h:2542",
  mode,
);
/** 31 on, 30 it runs. */
export const TRANSCONF = pipes(
  "TRANSCONF",
  0x70008,
  "display/intel_display_regs.h:869",
  mode,
);
/** 31:28 the PHY + 1. */
export const TRANS_CLK_SEL = pipes(
  "TRANS_CLK_SEL",
  0x46140,
  "display/intel_display_regs.h:2724",
  mode,
  4,
);
/** 31:16 the end - 1, 15:0 the start - 1. */
export const TRANS_HTOTAL = pipes(
  "TRANS_HTOTAL",
  0x60000,
  "display/intel_display_regs.h:485",
  mode,
);
export const TRANS_HBLANK = pipes(
  "TRANS_HBLANK",
  0x60004,
  "display/intel_display_regs.h:493",
  mode,
);
export const TRANS_HSYNC = pipes(
  "TRANS_HSYNC",
  0x60008,
  "display/intel_display_regs.h:501",
  mode,
);
export const TRANS_VTOTAL = pipes(
  "TRANS_VTOTAL",
  0x6000c,
  "display/intel_display_regs.h:509",
  mode,
);
export const TRANS_VBLANK = pipes(
  "TRANS_VBLANK",
  0x60010,
  "display/intel_display_regs.h:517",
  mode,
);
export const TRANS_VSYNC = pipes(
  "TRANS_VSYNC",
  0x60014,
  "display/intel_display_regs.h:525",
  mode,
);
/** 31:16 width - 1, 15:0 height - 1. */
export const PIPESRC = pipes(
  "PIPESRC",
  0x6001c,
  "display/intel_display_regs.h:533",
  mode,
);
export const TRANS_VSYNCSHIFT = pipes(
  "TRANS_VSYNCSHIFT",
  0x60028,
  "display/intel_display_regs.h:545",
  mode,
);
export const TRANS_MULT = pipes(
  "TRANS_MULT",
  0x6002c,
  "display/intel_display_regs.h:549",
  mode,
);
export const TRANS_SET_CONTEXT_LATENCY = pipes(
  "TRANS_SET_CONTEXT_LATENCY",
  0x6007c,
  "display/intel_display_regs.h:2742",
  mode,
);
export const TRANS_VRR_CTL = pipes(
  "TRANS_VRR_CTL",
  0x60420,
  "display/intel_vrr_regs.h:78",
  mode,
);
/** 28:27 (when a frame starts), 23 and 4 (DisplayPort's) off, 15 on. */
export const CHICKEN_TRANS = pipes(
  "CHICKEN_TRANS",
  0x604e0,
  "display/intel_display_regs.h:1691",
  some(0x18808010),
);
export const PIPE_MISC = pipes(
  "PIPE_MISC",
  0x70030,
  "display/intel_display_regs.h:984",
  mode,
);
/** 7, 15 and 30 on. */
export const PIPE_CHICKEN = pipes(
  "PIPE_CHICKEN",
  0x70038,
  "display/intel_display_regs.h:1788",
  some(0x40008080),
);
/** 31 and 30: a table before and after the color conversion. */
export const GAMMA_MODE = pipes(
  "GAMMA_MODE",
  0x4a480,
  "display/intel_color_regs.h:71",
  mode,
  0x800,
);
/** 31: colors are converted; 30: and once more, on their way out, as for a TV's range. */
export const PIPE_CSC_MODE = pipes(
  "PIPE_CSC_MODE",
  0x49028,
  "display/intel_color_regs.h:92",
  mode,
  0x100,
);
/** The line that's shown, and how many frames were. */
export const PIPEDSL = pipes(
  "PIPEDSL",
  0x70000,
  "display/intel_display_regs.h:864",
);
export const PIPE_FRMCOUNT = pipes(
  "PIPE_FRMCOUNT",
  0x70040,
  "display/intel_display_regs.h:1104",
);
/** 31: a scaler's on, which stops us. */
export const PS_CTRL_1 = pipes(
  "PS_CTRL_1",
  0x68180,
  "display/intel_display_regs.h:1207",
  {},
  0x800,
);
export const PS_CTRL_2 = pipes(
  "PS_CTRL_2",
  0x68280,
  "display/intel_display_regs.h:1208",
  {},
  0x800,
);

// ---------------------------------------------------- HDMI's infoframes

export const VIDEO_DIP_CTL = pipes(
  "VIDEO_DIP_CTL",
  0x60200,
  "display/intel_display_regs.h:2170",
  mode,
);
/** AVI's, 8 words: [word][pipe]. */
export const VIDEO_DIP_AVI_DATA = levels(
  "VIDEO_DIP_AVI_DATA",
  0x60220,
  8,
  "display/intel_display_regs.h:2174",
  mode,
);
export const VIDEO_DIP_GCP = pipes(
  "VIDEO_DIP_GCP",
  0x60210,
  "display/intel_display_regs.h:2215",
  mode,
);

// -------------------------------------------------- plane 1, the screen's

/** 31 on, 27:23 the format, 20 red and blue swapped, 12:10 tiling (0: none). Armed by PLANE_SURF. */
export const PLANE_CTL = pipes(
  "PLANE_CTL",
  0x70180,
  "display/skl_universal_plane_regs.h:31",
  all,
);
/** 11:0, in 64 bytes. */
export const PLANE_STRIDE = pipes(
  "PLANE_STRIDE",
  0x70188,
  "display/skl_universal_plane_regs.h:102",
  all,
);
export const PLANE_POS = pipes(
  "PLANE_POS",
  0x7018c,
  "display/skl_universal_plane_regs.h:112",
  all,
);
/** 31:16 height - 1, 15:0 width - 1. */
export const PLANE_SIZE = pipes(
  "PLANE_SIZE",
  0x70190,
  "display/skl_universal_plane_regs.h:124",
  all,
);
export const PLANE_KEYVAL = pipes(
  "PLANE_KEYVAL",
  0x70194,
  "display/skl_universal_plane_regs.h:136",
  all,
);
export const PLANE_KEYMSK = pipes(
  "PLANE_KEYMSK",
  0x70198,
  "display/skl_universal_plane_regs.h:144",
  all,
);
/** 31:12 where the picture is, in the GGTT. Written last: it arms the rest, from the next vblank on. */
export const PLANE_SURF = pipes(
  "PLANE_SURF",
  0x7019c,
  "display/skl_universal_plane_regs.h:153",
  all,
);
export const PLANE_KEYMAX = pipes(
  "PLANE_KEYMAX",
  0x701a0,
  "display/skl_universal_plane_regs.h:164",
  all,
);
export const PLANE_OFFSET = pipes(
  "PLANE_OFFSET",
  0x701a4,
  "display/skl_universal_plane_regs.h:174",
  all,
);
/** What's scanned out now. */
export const PLANE_SURFLIVE = pipes(
  "PLANE_SURFLIVE",
  0x701ac,
  "display/skl_universal_plane_regs.h:186",
);
export const PLANE_CUS_CTL = pipes(
  "PLANE_CUS_CTL",
  0x701c8,
  "display/skl_universal_plane_regs.h:221",
  all,
);
export const PLANE_COLOR_CTL = pipes(
  "PLANE_COLOR_CTL",
  0x701cc,
  "display/skl_universal_plane_regs.h:245",
  all,
);
/** 31 on, 26:14 lines, 12:0 blocks: [level][pipe]. (A discrete card has 8 levels, the last two unused; elsewhere they're SAGV's: display/skl_watermark.c:3315.) */
export const PLANE_WM = levels(
  "PLANE_WM",
  0x70240,
  8,
  "display/skl_universal_plane_regs.h:431",
  all,
);
export const PLANE_WM_TRANS = pipes(
  "PLANE_WM_TRANS",
  0x70268,
  "display/skl_universal_plane_regs.h:460",
  all,
);
/** 27:16 the last block of the display's buffer it has, 11:0 the first. Two planes' must never overlap. */
export const PLANE_BUF_CFG = pipes(
  "PLANE_BUF_CFG",
  0x7027c,
  "display/skl_universal_plane_regs.h:485",
  all,
);
/** Planes 2 to 5, which have to be off: [plane - 2][pipe]. */
export const OTHER_PLANES = [2, 3, 4, 5].map((n) =>
  pipes(
    `PLANE${n}_CTL`,
    0x70080 + n * 0x100,
    "display/skl_universal_plane_regs.h:32",
  ),
);

// ----------------------------------------------------------- the pointer

/** 5:0 the mode: 0 off, 0x27, 0x22 and 0x23 are 64, 128 and 256 pixels of ARGB. */
export const CURCNTR = pipes(
  "CURCNTR",
  0x70080,
  "display/intel_cursor_regs.h:11",
  all,
);
/** 31:12 where its picture is, in the GGTT. Written last, whatever changed: it arms the rest. */
export const CURBASE = pipes(
  "CURBASE",
  0x70084,
  "display/intel_cursor_regs.h:43",
  all,
);
/** Sign and magnitude: 31 and 30:16 y, 15 and 14:0 x. */
export const CURPOS = pipes(
  "CURPOS",
  0x70088,
  "display/intel_cursor_regs.h:46",
  all,
);
export const CURSURFLIVE = pipes(
  "CURSURFLIVE",
  0x700ac,
  "display/intel_cursor_regs.h:74",
);
/** As the plane's: [level][pipe]. */
export const CUR_WM = levels(
  "CUR_WM",
  0x70140,
  8,
  "display/intel_cursor_regs.h:78",
  all,
);
export const CUR_WM_TRANS = pipes(
  "CUR_WM_TRANS",
  0x70168,
  "display/intel_cursor_regs.h:94",
  all,
);
export const CUR_BUF_CFG = pipes(
  "CUR_BUF_CFG",
  0x7017c,
  "display/intel_cursor_regs.h:98",
  all,
);

// ------------------------------------ the display's buffer, and latencies

/** 31 asked for, 30 on: its four slices. Only read. */
export const DBUF_CTL = [
  reg("DBUF_CTL_S0", 0x45008, "display/skl_watermark_regs.h:56"),
  reg("DBUF_CTL_S1", 0x44fe8, "display/skl_watermark_regs.h:57"),
  reg("DBUF_CTL_S2", 0x44300, "display/skl_watermark_regs.h:58"),
  reg("DBUF_CTL_S3", 0x44304, "display/skl_watermark_regs.h:59"),
] as const;
export const MBUS_CTL = reg(
  "MBUS_CTL",
  0x4438c,
  "display/skl_watermark_regs.h:35",
);
export const PIPE_MBUS_DBOX_CTL = pipes(
  "PIPE_MBUS_DBOX_CTL",
  0x7003c,
  "display/skl_watermark_regs.h:11",
);
/** Bit 3: IPC, whose transition watermarks ours aren't. */
export const DISP_ARB_CTL2 = reg(
  "DISP_ARB_CTL2",
  0x45004,
  "display/intel_display_regs.h:1714",
);
/** Two levels each: 12:0 the even one's, 28:16 the odd one's, in µs. */
export const MTL_LATENCY = [
  reg("MTL_LATENCY_LP0_LP1", 0x45780, "display/skl_watermark_regs.h:74"),
  reg("MTL_LATENCY_LP2_LP3", 0x45784, "display/skl_watermark_regs.h:75"),
  reg("MTL_LATENCY_LP4_LP5", 0x45788, "display/skl_watermark_regs.h:76"),
] as const;
export const MTL_LATENCY_SAGV = reg(
  "MTL_LATENCY_SAGV",
  0x4578c,
  "display/skl_watermark_regs.h:80",
);
/** 8:0 a line's time, in 1/8 µs. */
export const WM_LINETIME = pipes(
  "WM_LINETIME",
  0x45270,
  "display/intel_display_regs.h:3104",
  all,
  4,
);
export const MTL_MEM_SS_INFO_GLOBAL = reg(
  "MTL_MEM_SS_INFO_GLOBAL",
  0x45700,
  "display/intel_display_regs.h:3245",
);

// ------------------------- what the display wants of the power controller

/** 14:12 is a voltage's index, so this one is never written. */
export const PMDEMAND_0 = reg(
  "PMDEMAND_0",
  0x45230,
  "display/intel_display_regs.h:1605",
);
/** 31 ask (0 again when it's done), 18:8 the port's clock in MHz: all that's changed of it. */
export const PMDEMAND_1 = reg(
  "PMDEMAND_1",
  0x45234,
  "display/intel_display_regs.h:1605",
  some(0x8007ff00),
);
/** Bit 26: one is under way. */
export const GEN12_DCPR_STATUS_1 = reg(
  "GEN12_DCPR_STATUS_1",
  0x46440,
  "display/intel_display_regs.h:1620",
);

// ------------------------------------------- a port, and its PHY (C20)

/** 31 on, 16 lanes the other way round, 7 idle. */
export const DDI_BUF_CTL = ports(
  "DDI_BUF_CTL",
  0x64300,
  0x100,
  "display/intel_display_regs.h:2601",
  all,
);
/** The clock its pixels need, in kHz. */
export const DDI_CLK_VALFREQ = ports(
  "DDI_CLK_VALFREQ",
  0x64330,
  0x100,
  "display/intel_cx0_phy_regs.h:13",
  all,
);
/** `bits`: those Linux changes, too. */
const phy = (
  name: string,
  tc1: number,
  from: string,
  bits = ALL,
): readonly Reg[] => ports(name, tc1, 0x200, from, some(bits));
/** 29 and 28 the link to the pipes asked for and up, 24 the PHY's ready, 16 lanes reversed, 7 idle, 3:1 width. */
export const PORT_BUF_CTL1 = phy(
  "PORT_BUF_CTL1",
  0x16f200,
  "display/intel_cx0_phy_regs.h:88",
  0x2001000e,
);
/** Resets and power states of the two lanes. */
export const PORT_BUF_CTL2 = phy(
  "PORT_BUF_CTL2",
  0x16f204,
  "display/intel_cx0_phy_regs.h:118",
  0xc3ff00f0,
);
export const PORT_BUF_CTL3 = phy(
  "PORT_BUF_CTL3",
  0x16f208,
  "display/intel_cx0_phy_regs.h:142",
  0xff0f,
);
/** The way to the PHY's own registers, by messages, each lane's: 31 one's under way, 30:27 what, 23:16 data, 15 reset, 11:0 address. */
export const PORT_M2P_MSGBUS_CTL = [
  phy("PORT_M2P_MSGBUS_CTL_LN0", 0x16f240, "display/intel_cx0_phy_regs.h:37"),
  phy("PORT_M2P_MSGBUS_CTL_LN1", 0x16f244, "display/intel_cx0_phy_regs.h:37"),
] as const;
/** Its answers: 31 there's one, 30:27 to what, 23:16 data, 15 an error. What's written goes. */
export const PORT_P2M_MSGBUS_STATUS = [
  phy(
    "PORT_P2M_MSGBUS_STATUS_LN0",
    0x16f248,
    "display/intel_cx0_phy_regs.h:60",
  ),
  phy(
    "PORT_P2M_MSGBUS_STATUS_LN1",
    0x16f24c,
    "display/intel_cx0_phy_regs.h:60",
  ),
] as const;
export const PORT_MSGBUS_TIMER = [
  phy(
    "PORT_MSGBUS_TIMER_LN0",
    0x16f258,
    "display/intel_cx0_phy_regs.h:164",
    0xffffff,
  ),
  phy(
    "PORT_MSGBUS_TIMER_LN1",
    0x16f25c,
    "display/intel_cx0_phy_regs.h:164",
    0xffffff,
  ),
] as const;
/** The PHY's clocks: 31 and 27 a lane's PLL asked for, 30 and 26 there; 29 and 25, 28 and 24 its reference; 15:12 which clock, 10 let through. */
export const PORT_CLOCK_CTL = phy(
  "PORT_CLOCK_CTL",
  0x16f260,
  "display/intel_cx0_phy_regs.h:181",
  0xaa00f503,
);

// ------------------------------------------------ the monitors' EDIDs (DDC)

/** 7:0 the pin: 9 to 12 are TC1's to TC4's. */
export const GMBUS0 = reg(
  "GMBUS0",
  0xc5100,
  "display/intel_gmbus_regs.h:30",
  all,
);
export const GMBUS1 = reg(
  "GMBUS1",
  0xc5104,
  "display/intel_gmbus_regs.h:40",
  all,
);
/** 14 waiting, 11 four bytes are there, 10 nobody answered, 9 busy. */
export const GMBUS2 = reg("GMBUS2", 0xc5108, "display/intel_gmbus_regs.h:57");
/** The next four bytes: reading it goes on. */
export const GMBUS3 = reg("GMBUS3", 0xc510c, "display/intel_gmbus_regs.h:67", {
  touchy: true,
});
export const GMBUS4 = reg("GMBUS4", 0xc5110, "display/intel_gmbus_regs.h:70", {
  ...all,
  only: [0],
});
export const GMBUS5 = reg(
  "GMBUS5",
  0xc5120,
  "display/intel_gmbus_regs.h:78",
  all,
);

// ----------------------------------------------------- what went wrong

/** Bits of a pipe's three registers: it ran out of pixels; the screen's or the pointer's address led nowhere; and a vertical blank began, which goes wrong with nobody. */
export const UNDERRUN = 0x80000000;
export const PLANE_FAULT = 1 << 7;
export const CURSOR_FAULT = 1 << 11;
export const VBLANK = 1 << 0;
const watched = UNDERRUN + PLANE_FAULT + CURSOR_FAULT;
/** What's kept off IIR, where 1. */
export const DE_PIPE_IMR = pipes(
  "DE_PIPE_IMR",
  0x44404,
  "display/intel_display_regs.h:1398",
  some(watched + VBLANK),
  0x10,
);
/** What happened, of what IMR lets: stays until it's written. */
export const DE_PIPE_IIR = pipes(
  "DE_PIPE_IIR",
  0x44408,
  "display/intel_display_regs.h:1399",
  all,
  0x10,
);
/** What of that interrupts: nothing, or a blank (../display/blanks.ts). */
export const DE_PIPE_IER = pipes(
  "DE_PIPE_IER",
  0x4440c,
  "display/intel_display_regs.h:1400",
  { ...all, only: [0, VBLANK] },
  0x10,
);
/** 31: the display's interrupts are on. 16 to 19 pipe A's to D's, 20 to 24 the ports', the monitors', others', the south display's and sound's: raised for as long as whatever it is isn't acknowledged. */
export const DISPLAY_INT_CTL = reg(
  "DISPLAY_INT_CTL",
  0x44200,
  "display/intel_display_regs.h:1539",
  { write: "gpu", bits: ALL, only: [0, 0x80000000] },
);
/** Which ports have a monitor, and whether they say so upside down. */
export const SDEISR = reg(
  "SDEISR",
  0xc4000,
  "display/intel_display_regs.h:1909",
);
export const SOUTH_CHICKEN1 = reg(
  "SOUTH_CHICKEN1",
  0xc2000,
  "display/intel_display_regs.h:3123",
);
