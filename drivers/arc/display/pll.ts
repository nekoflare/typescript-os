// The clock of an HDMI port's PHY (C20's MPLLB), as arithmetic only:
// display/intel_cx0_phy.c's tables and intel_c20_compute_hdmi_tmds_pll
// (:2378), and the other way, intel_c20pll_calc_port_clock (:2074). Its
// 64-bit numbers are doubles here, exact as long as each product is below
// 2^53: where one isn't, it's done in two parts.
import { ArcError } from "../types";

/** The words of a PHY's context: 16 bits each. */
export type PllWords = {
  readonly tx: readonly number[]; // 3
  readonly cmn: readonly number[]; // 4
  readonly mpllb: readonly number[]; // 11
};

/** The highest this driver sets: above it HDMI scrambles, which isn't written. */
export const MAX_TMDS_KHZ = 340000;
/** The lowest a PHY can: display/intel_cx0_phy.c:2391. */
export const MIN_TMDS_KHZ = 25175;

const REFERENCE_KHZ = 38400;
const CMN = [0x0500, 0x0005, 0x0000, 0x0000];

/** mtl_c20_hdmi_tables' (display/intel_cx0_phy.c:1741) for TMDS below MAX_TMDS_KHZ: "the ideal" ones, which go before what's computed. */
const TABLE: readonly { readonly kHz: number; readonly words: PllWords }[] = [
  {
    kHz: 27000,
    words: {
      tx: [0xbe88, 0x9800, 0x0000],
      cmn: CMN,
      mpllb: [
        0xa0e0, 0x7d80, 0x0906, 0xbe40, 0, 0, 0x2200, 0x0001, 0x8000, 0x0000,
        0x0001,
      ],
    },
  },
  {
    kHz: 74250,
    words: {
      tx: [0xbe88, 0x9800, 0x0000],
      cmn: CMN,
      mpllb: [
        0x609a, 0x7d40, 0xca06, 0xbe40, 0, 0, 0x2200, 0x0001, 0x5800, 0x0000,
        0x0001,
      ],
    },
  },
  {
    kHz: 148500,
    words: {
      tx: [0xbe88, 0x9800, 0x0000],
      cmn: CMN,
      mpllb: [
        0x409a, 0x7d20, 0xca06, 0xbe40, 0, 0, 0x2200, 0x0001, 0x5800, 0x0000,
        0x0001,
      ],
    },
  },
];

/** The place of the highest bit of v, which is an integer from 1 to 2^31 on. */
const log2 = (v: number): number => 31 - Math.clz32(v);

/** For a clock in kHz; an ArcError if it's out of reach. */
export function pllFor(kHz: number): PllWords {
  if (!Number.isInteger(kHz) || kHz < MIN_TMDS_KHZ - 1 || kHz > MAX_TMDS_KHZ)
    throw new ArcError(`the PHY can't do ${kHz} kHz`);
  for (const t of TABLE) if (Math.abs(t.kHz - kHz) <= 1) return t.words;
  return computed(Math.max(kHz, MIN_TMDS_KHZ));
}

/** intel_c20_compute_hdmi_tmds_pll, with this card's tx word 1 (tx_misc 0: :2364). */
export function computed(kHz: number): PllWords {
  const datarate = kHz * 10000; // bits a second, 3.4e9 at the most
  const txDivider = log2(Math.floor(9999999999 / datarate));
  const shift = log2(Math.floor((4999999999 * 256) / datarate));
  // Below 5e9 * 256.
  const vco = Math.floor((datarate * 2 ** shift) / 256);
  // (vco << 28) / (38400000 >> 4): 61 bits on the way, so the whole
  // reference clocks first, and what's left over of them after.
  const by = (REFERENCE_KHZ * 1000) / 16;
  const multiplier =
    Math.floor(vco / by) * 2 ** 28 + Math.floor(((vco % by) * 2 ** 28) / by);
  const whole = 2 * Math.floor(multiplier / 2 ** 32);
  const quotient = Math.floor(multiplier / 65536) % 65536;
  const remainder = multiplier % 65536;
  // (min_t(u8, ...): cut to 8 bits before it's compared, as Linux does.)
  const divider =
    Math.floor((vco * 16 + Math.floor(datarate / 2)) / datarate) & 0xff;
  const range = vco <= 3e9 ? 3 : vco <= 3.5e9 ? 2 : vco <= 4e9 ? 1 : 0;
  return {
    tx: [0xbe88, 0x5800, 0x0000],
    cmn: CMN,
    mpllb: [
      (txDivider << 13) | whole,
      (31 << 10) | (1 << 8) | divider,
      (range << 14) | (20 << 7) | 6,
      (2 << 14) | (30 << 7) | 28,
      0,
      0,
      0x2200,
      0xffff,
      quotient,
      remainder,
      1,
    ],
  };
}

const rounded = (a: number, b: number): number => Math.floor((a + b / 2) / b);

/** The clock those words make, in kHz. */
export function clockOf(w: PllWords): number {
  if (w.tx.length !== 3 || w.mpllb.length !== 11)
    throw new ArcError("those aren't a PLL's words");
  if ((w.tx[0]! & 0x80) === 0)
    throw new ArcError(
      "the PHY runs on its other PLL (MPLLA), as HDMI doesn't",
    );
  const m = w.mpllb;
  const fraction =
    (m[6]! & 0x2000) !== 0 && m[7]! !== 0 ? m[8]! + rounded(m[9]!, m[7]!) : 0;
  const ref = rounded(REFERENCE_KHZ * 2, 1 << ((m[6]! >>> 10) & 7));
  const vco = rounded(
    Math.floor((ref * ((m[0]! & 0xfff) * 2 ** 15 + fraction)) / 2 ** 17),
    10,
  );
  return ((vco << 1) >>> (m[0]! >>> 13)) >>> (w.tx[0]! & 7);
}

const word = (v: number): string => v.toString(16).padStart(4, "0");
/** For the log. */
export const describeWords = (w: PllWords): string =>
  `tx ${w.tx.map(word).join(" ")}, cmn ${w.cmn.map(word).join(" ")}, mpllb ${w.mpllb.map(word).join(" ")}`;
