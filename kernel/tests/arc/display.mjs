// The simulated card's display: power wells, one lit pipe as the firmware
// left it, planes and pointers that change at a vblank, the monitor's DDC,
// and a port with its PHY and PLL, with the order Linux keeps to (v7.3's
// drivers/gpu/drm/i915/display, display 14.01). What it shows is worked out
// from the registers, the GGTT and what's in the memory chips: picture().
import { PAGE, hex, whole } from "./machine.mjs";
import { ONES, field } from "./card.mjs";
import { Ddc, MODES, edid, timing } from "./monitor.mjs";

const bit = (n) => 2 ** n;
const PIPES = ["A", "B", "C", "D"];
/** xe2hpd's C20 words for 148.5 MHz, worked out by hand from intel_c20_compute_hdmi_tmds_pll (intel_cx0_phy.c:2378): tx, cmn, mpllb. */
export const WORDS_148500 = {
  tx: [0xbe88, 0x9800, 0x0000],
  cmn: [0x0500, 0x0005, 0x0000, 0x0000],
  mpllb: [
    0x409a, 0x7d20, 0xca06, 0xbe40, 0, 0, 0x2200, 0x0001, 0x5800, 0x0000,
    0x0001,
  ],
};
/** intel_cx0_phy_regs.h:326-333: a word's address is these less its number. */
const SRAM = {
  A: { tx: 0xcf5e, cmn: 0xce8e, mpllb: 0xccc2 },
  B: { tx: 0xcf5a, cmn: 0xce89, mpllb: 0xccb6 },
};

/** intel_c20pll_calc_port_clock (intel_cx0_phy.c:2074), for MPLLB: kHz. */
export function c20Clock(tx, mpllb) {
  const round = (n, d) => Math.floor((n + Math.floor(d / 2)) / d);
  const enabled = field(mpllb[6], 13, 13);
  const frac = enabled ? mpllb[8] + round(mpllb[9], mpllb[7] || 1) : 0;
  const multiplier = mpllb[0] & 0xfff;
  const txDiv = field(mpllb[0], 15, 13);
  const ref = round(38400 * 2, 2 ** field(mpllb[6], 12, 10));
  const vco = round(
    Math.floor((ref * (multiplier * 2 ** 15 + frac)) / 2 ** 17),
    10,
  );
  return Math.floor(Math.floor((vco * 2) / 2 ** txDiv) / 2 ** (tx[0] & 7));
}

export class Display {
  constructor(card, o) {
    this.card = card;
    this.m = card.m;
    const pipe = o.pipe ?? 0;
    const port = o.port ?? 2;
    /** What the firmware shows; `flags`: its GGTT entries' other bits (guess: PAT 0). */
    this.boot = {
      pipe,
      port,
      ggtt: o.pictureGgtt ?? 0,
      vram: o.pictureVram ?? 0,
      width: 1920,
      height: 1080,
      stride: 1920 * 4,
      size: Math.ceil((1920 * 4 * 1080) / PAGE) * PAGE,
      flags: { lo: 3, hi: 0 },
    };
    this.pipes = PIPES.map((name, i) => ({
      i,
      name,
      /** Its transcoder runs: since when, with which timing. */
      since: null,
      timing: null,
      frames: 0,
      plane: null,
      cursor: null,
      armed: { plane: null, cursor: null },
      latch: null,
      irqs: 0,
      /** What IIR has behind what it says, and what of it was read. */
      second: 0,
      known: 0,
      /** How many blanks there were when that was last looked at. */
      counted: 0,
      seen: [],
    }));
    this.monitor = o.edid ?? edid(o.monitor);
    this.underrunsSeen = 0;
    this.flips = 0;
    this.interrupting = false;
    this.power();
    for (const p of this.pipes) this.pipeRegs(p);
    this.ports = [0, 1, 2, 3].map((i) => this.portRegs(i));
    this.gmbus();
    this.others();
    this.firmware();
  }
  reg(at, name, v = 0, o = {}) {
    return this.card.reg(at, name, v, o);
  }
  get(at) {
    return this.card.regs.get(at).value;
  }

  // ----------------------------------------------------------------- power

  wellOn(i) {
    return field(this.get(0x45404), 2 * i, 2 * i) === 1;
  }
  power() {
    // intel_display_regs.h:2374: 2i is a well's state (in both), 2i + 1 asks for it.
    const update = () => {
      const asked = [0x45400, 0x45404].map((a) => this.get(a));
      let states = 0;
      for (const i of [0, 1, 5, 6, 7, 8])
        if (asked.some((v) => field(v, 2 * i + 1, 2 * i + 1) === 1))
          states += bit(2 * i);
      for (const i of [5, 6, 7, 8])
        if (
          field(states, 2 * i, 2 * i) === 0 &&
          this.pipes[i - 5].since !== null
        )
          this.m.fail(`pipe ${PIPES[i - 5]}'s power goes off while it runs`);
      const others = 0x2aaaa;
      asked.forEach((v, k) =>
        this.card.poke([0x45400, 0x45404][k], (v & others) + states),
      );
      let fuses = bit(31) + bit(27);
      for (const i of [0, 1, 5, 6, 7, 8])
        if (field(states, 2 * i, 2 * i) === 1) fuses += bit(27 - (i + 1));
      this.card.poke(0x42000, fuses);
    };
    this.updateWells = update;
    this.reg(0x45400, "HSW_PWR_WELL_CTL1");
    this.reg(0x45404, "HSW_PWR_WELL_CTL2", 0, {
      bits: 0x2a80a,
      write: () => void this.m.later(0.015, update),
    });
    this.reg(0x42000, "SKL_FUSE_STATUS");
    // (3 and 1:0: deeper sleep, in which the PHYs can't be spoken to.)
    this.reg(0x45504, "DC_STATE_EN", 0, { bits: 0x0030000b });
    this.reg(0x46408, "HSW_NDE_RSTWRN_OPT", 0x10, { bits: 0x50 });
    this.reg(0x46548, "CLKGATE_DIS_DSSDSC", 0, { bits: 0xaa000000 });
    // intel_display_power.c:1880.
    this.reg(0x42084, "CHICKEN_MISC_2", bit(27) + bit(13), {
      bits: 0x08000001,
    });
    // Pipes C and D aren't fused off (guess).
    this.reg(0x51000, "SKL_DFSM", 0);
    this.reg(0x51004, "SKL_DSSM", 2 * bit(29));
    // 652.8 MHz: xe2hpd_cdclk_table (intel_cdclk.c:1517): 34 x 38.4 MHz, halved.
    this.reg(0x46070, "BXT_DE_PLL_ENABLE", 0xc0000022);
    this.reg(0x46000, "CDCLK_CTL", 0x00380518);
    this.reg(0x46008, "CDCLK_SQUASH_CTL", 0x8f00ffff);
  }

  // ----------------------------------------------------------------- pipes

  pipeRegs(p) {
    const { m } = this;
    const base = p.i * 0x1000;
    const gate = () =>
      this.wellOn(5 + p.i) ? null : `pipe ${p.name}'s power well is off`;
    const reg = (at, name, v = 0, o = {}) =>
      this.reg(at, `${name}(${p.name})`, v, { gate, ...o });
    const mine = { bits: ONES };
    // What Linux sets while the transcoder's off only (hsw_configure_cpu_transcoder).
    const still = (name) => ({
      bits: ONES,
      write: (v, old) => {
        if (v !== old && p.since !== null)
          m.fail(`${name}(${p.name}) is changed while the transcoder runs`);
      },
    });
    for (const [at, name] of [
      [0x60000, "TRANS_HTOTAL"],
      [0x60004, "TRANS_HBLANK"],
      [0x60008, "TRANS_HSYNC"],
      [0x6000c, "TRANS_VTOTAL"],
      [0x60010, "TRANS_VBLANK"],
      [0x60014, "TRANS_VSYNC"],
      [0x6001c, "PIPESRC"],
      [0x60028, "TRANS_VSYNCSHIFT"],
      [0x6002c, "TRANS_MULT"],
      [0x6007c, "TRANS_SET_CONTEXT_LATENCY"],
      [0x60420, "TRANS_VRR_CTL"],
      [0x60404, "TRANS_DDI_FUNC_CTL2"],
    ])
      reg(at + base, name, 0, still(name));
    // intel_hdmi.c, hsw_set_infoframes: assert_hdmi_transcoder_func_disabled.
    const frames = (name) => ({
      bits: ONES,
      write: (v, old) => {
        if (v !== old && v !== 0 && this.get(0x60400 + base) >= bit(31))
          m.fail(
            `${name}(${p.name}) is written while the transcoder's function is on`,
          );
      },
    });
    reg(0x60200 + base, "VIDEO_DIP_CTL", 0, frames("VIDEO_DIP_CTL"));
    reg(0x60210 + base, "VIDEO_DIP_GCP", 0, frames("VIDEO_DIP_GCP"));
    for (let i = 0; i < 8; i++)
      reg(
        0x60220 + base + i * 4,
        `VIDEO_DIP_AVI_DATA(${i})`,
        0,
        frames("VIDEO_DIP_AVI_DATA"),
      );
    reg(0x604e0 + base, "CHICKEN_TRANS", bit(23), { bits: 0x18808010 });
    reg(0x46140 + p.i * 4, "TRANS_CLK_SEL", 0, {
      ...mine,
      write: (v) => {
        if (v === 0 && this.get(0x60400 + base) >= bit(31))
          m.fail(
            `TRANS_CLK_SEL(${p.name}) is cleared while the transcoder's function is on`,
          );
        const port = this.ports.find((q) => v === (q.i + 6) * bit(28));
        if (v !== 0 && port === undefined)
          m.fail(
            `TRANS_CLK_SEL(${p.name}) is ${hex(v)}: no PHY of this card's`,
          );
        if (v !== 0 && port !== undefined && !port.locked)
          m.fail(
            `TRANS_CLK_SEL(${p.name}) is of a port whose PLL isn't locked`,
          );
      },
    });
    reg(0x60400 + base, "TRANS_DDI_FUNC_CTL", 0, {
      ...mine,
      write: (v, old) => {
        if (v >= bit(31) && old < bit(31) && this.get(0x46140 + p.i * 4) === 0)
          m.fail(
            `TRANS_DDI_FUNC_CTL(${p.name}) is on, and the transcoder has no clock`,
          );
        if (v < bit(31) && old >= bit(31) && p.since !== null)
          m.fail(
            `TRANS_DDI_FUNC_CTL(${p.name}) goes off while the transcoder runs`,
          );
      },
    });
    reg(0x70008 + base, "TRANSCONF", 0, {
      ...mine,
      write: (v, old) => {
        if (v >= bit(31) && old < bit(31)) this.startPipe(p);
        else if (v < bit(31) && old >= bit(31)) this.stopPipe(p);
        return (v & ~bit(30)) + (old & bit(30));
      },
    });
    reg(0x70030 + base, "PIPE_MISC", 0, mine);
    reg(0x4a480 + p.i * 0x800, "GAMMA_MODE", 0, mine);
    reg(0x49028 + p.i * 0x100, "PIPE_CSC_MODE", 0, mine);
    reg(0x70038 + base, "PIPE_CHICKEN", 0, { bits: 0x40008080 });
    reg(0x7003c + base, "PIPE_MBUS_DBOX_CTL", 0x4040);
    reg(0x70000 + base, "PIPEDSL", 0, { read: () => this.scanline(p) });
    reg(0x70040 + base, "PIPE_FRMCOUNT", 0, { read: () => this.frameCount(p) });
    reg(0x68180 + p.i * 0x800, "PS_CTRL_1");
    reg(0x68280 + p.i * 0x800, "PS_CTRL_2");
    reg(0x45270 + p.i * 4, "WM_LINETIME", 0, mine);

    // Plane 1: skl_universal_plane.c:1500. Taken by PLANE_SURF, shown from the vblank on.
    this.planeRegs = [
      0x70180, 0x70188, 0x7018c, 0x70190, 0x70194, 0x70198, 0x701a0, 0x701a4,
      0x701c8, 0x701cc, 0x7027c, 0x70268,
    ];
    const names = [
      "PLANE_CTL",
      "PLANE_STRIDE",
      "PLANE_POS",
      "PLANE_SIZE",
      "PLANE_KEYVAL",
      "PLANE_KEYMSK",
      "PLANE_KEYMAX",
      "PLANE_OFFSET",
      "PLANE_CUS_CTL",
      "PLANE_COLOR_CTL",
      "PLANE_BUF_CFG",
      "PLANE_WM_TRANS",
    ];
    this.planeRegs.forEach((at, i) => reg(at + base, names[i], 0, mine));
    for (let l = 0; l < 8; l++)
      reg(0x70240 + base + l * 4, `PLANE_WM_${l}`, 0, mine);
    reg(0x7019c + base, "PLANE_SURF", 0, {
      ...mine,
      write: (v) => this.arm(p, "plane", v),
    });
    reg(0x701ac + base, "PLANE_SURFLIVE", 0, {
      read: () =>
        this.card.faults.surfLiveOdd && this.flips > 0
          ? 0xfffff000
          : (p.plane?.surface ?? 0),
    });
    for (const n of [2, 3, 4, 5])
      reg(0x70080 + n * 0x100 + base, `PLANE_CTL_${n}`);

    // The pointer: intel_cursor.c:652-720: whatever's written but CURBASE takes back what CURBASE armed.
    const takeBack = () => void (p.armed.cursor = null);
    reg(0x70080 + base, "CURCNTR", 0, { ...mine, write: takeBack });
    reg(0x70088 + base, "CURPOS", 0, { ...mine, write: takeBack });
    for (let l = 0; l < 8; l++)
      reg(0x70140 + base + l * 4, `CUR_WM_${l}`, 0, mine);
    reg(0x70168 + base, "CUR_WM_TRANS", 0, mine);
    reg(0x7017c + base, "CUR_BUF_CFG", 0, mine);
    reg(0x70084 + base, "CURBASE", 0, {
      ...mine,
      write: (v) => this.arm(p, "cursor", v),
    });
    reg(0x700ac + base, "CURSURFLIVE", 0, {
      read: () => p.cursor?.surface ?? 0,
    });

    // What happened: intel_display_regs.h:1398, gen8 kind: IIR has what IMR
    // lets, and keeps a second of a kind behind the first (irq_reset, intel_display_irq.c:43).
    const irq = 0x44400 + p.i * 0x10;
    const troubles = bit(31) + bit(11) + bit(7);
    reg(irq, "GEN8_DE_PIPE_ISR", 0, { read: () => p.irqs });
    reg(irq + 4, "GEN8_DE_PIPE_IMR", ONES, {
      ...mine,
      write: (v, old) => {
        const others = ((v ^ old) & ~(troubles + bit(0))) >>> 0;
        if (others !== 0)
          m.fail(`GEN8_DE_PIPE_IMR(${p.name}): ${hex(others)} change, too`);
        this.passed(p);
        m.later(0, () => this.schedule(p));
      },
    });
    reg(irq + 8, "GEN8_DE_PIPE_IIR", 0, {
      ...mine,
      read: () => {
        this.passed(p);
        const v = this.get(irq + 8);
        p.known = (p.known | v) >>> 0;
        return v;
      },
      write: (v) => {
        this.passed(p);
        const old = this.get(irq + 8);
        const unseen = (v & old & troubles & ~p.known) >>> 0;
        if (unseen !== 0)
          m.fail(
            `GEN8_DE_PIPE_IIR(${p.name}): ${hex(unseen)} is cleared, and nobody saw it`,
          );
        const again = (p.second & v) >>> 0;
        p.second = (p.second & ~v) >>> 0;
        p.known = (p.known & ~v) >>> 0;
        const now = ((old & ~v) | again) >>> 0;
        if (again !== 0) m.later(0, () => this.raise());
        return now;
      },
    });
    // (Linux lets more; what's let and nobody acknowledges comes for ever.)
    reg(irq + 12, "GEN8_DE_PIPE_IER", 0, {
      ...mine,
      only: [0, 1],
      write: () =>
        void m.later(0, () => {
          this.raise();
          this.schedule(p);
        }),
    });
  }
  /** Something of a pipe's happened (0 a vertical blank began, 31 it ran out of pixels, 7 and 11 plane 1's and the pointer's memory faults): IIR keeps it if IMR lets it. */
  happened(p, n) {
    const irq = 0x44400 + p.i * 0x10;
    if (field(this.get(irq + 4), n, n) !== 0) return;
    const had = this.get(irq + 8);
    if (field(had, n, n) === 1) {
      p.second = (p.second | bit(n)) >>> 0;
      return;
    }
    this.card.poke(irq + 8, (had | bit(n)) >>> 0);
    this.raise();
  }
  /** The blanks since that was last looked at are in IIR, if they're let: they aren't events of their own where nobody hears of them. */
  passed(p) {
    if (p.since === null) return;
    const ms = this.frameMs(p);
    const n = Math.floor((this.m.now - p.since + ms - this.blankAt(p)) / ms);
    const more = n - p.counted;
    p.counted = n;
    for (let i = 0; i < Math.min(2, more); i++) this.happened(p, 0);
  }
  /** Whether they interrupt. */
  tells(p) {
    const irq = 0x44400 + p.i * 0x10;
    return (this.get(irq + 4) & 1) === 0 && (this.get(irq + 12) & 1) === 1;
  }
  /** The lower bits of DISPLAY_INT_CTL: whose IIR has something that its IER lets (:1539). */
  raised() {
    let v = this.card.faults.displayOthers;
    for (const p of this.pipes) {
      const irq = 0x44400 + p.i * 0x10;
      if ((this.get(irq + 8) & this.get(irq + 12)) !== 0) v += bit(16 + p.i);
    }
    return v;
  }
  /** Those are the card's to tell, while the display's interrupts are on: again whenever they're turned on (gen11_display_irq_handler, :1614). */
  raise() {
    if (!this.interrupting || this.raised() === 0) return;
    const { blanks } = this.card.faults;
    if (blanks === "never") return;
    if (typeof blanks === "number")
      this.m.later(blanks, () => this.card.displays());
    else this.card.displays();
    // (Another message, which has nothing to say.)
    if (blanks === "twice") this.m.later(0.03, () => this.card.send());
  }

  /** The timing in a pipe's registers. */
  timingOf(p) {
    const at = (r) => this.get(r + p.i * 0x1000);
    const low = (v) => (v & 0xffff) + 1;
    const high = (v) => (v >>> 16) + 1;
    return {
      width: low(at(0x60000)),
      htotal: high(at(0x60000)),
      hsyncStart: low(at(0x60008)),
      hsyncEnd: high(at(0x60008)),
      height: low(at(0x6000c)),
      vtotal: high(at(0x6000c)),
      blank: low(at(0x60010)),
      vsyncStart: low(at(0x60014)),
      vsyncEnd: high(at(0x60014)),
    };
  }
  /** intel_enable_transcoder, and what has to be so before it: hsw_crtc_enable, intel_ddi_pre_enable_hdmi, intel_ddi_enable. */
  startPipe(p) {
    const wrong = (why) =>
      this.m.fail(`transcoder ${p.name} is turned on, and ${why}`);
    if (p.plane !== null || p.cursor !== null)
      wrong("a plane or the pointer is on");
    const func = this.get(0x60400 + p.i * 0x1000);
    if (func < bit(31)) wrong("its function (TRANS_DDI_FUNC_CTL) is off");
    const port = this.ports.find((q) => q.i + 4 === field(func, 30, 27));
    if (port === undefined) wrong("its function is of no port of this card's");
    if (port !== undefined && !port.locked)
      wrong("the port's PLL isn't locked");
    if (this.get(0x46140 + p.i * 4) !== ((port?.i ?? 0) + 6) * bit(28))
      wrong("its clock (TRANS_CLK_SEL) isn't the port's");
    const t = this.timingOf(p);
    if (
      !(
        t.width >= 64 &&
        t.width <= t.hsyncStart &&
        t.hsyncStart < t.hsyncEnd &&
        t.hsyncEnd <= t.htotal
      ) ||
      !(
        t.height >= 64 &&
        t.height <= t.vsyncStart &&
        t.vsyncStart < t.vsyncEnd &&
        t.vsyncEnd <= t.vtotal
      )
    )
      wrong(`its timing makes no sense: ${JSON.stringify(t)}`);
    const source = this.get(0x6001c + p.i * 0x1000);
    if ((source >>> 16) + 1 !== t.width || (source & 0xffff) + 1 !== t.height)
      wrong("PIPESRC isn't its timing's size, with no scaler");
    if (this.card.faults.pipeStuck) return;
    this.m.later(0.2, () => this.runPipe(p, t, port?.clock ?? 0));
  }
  runPipe(p, t, clock) {
    p.timing = t;
    p.clock = clock;
    p.since = this.m.now;
    p.frames = p.counted = 0;
    p.port = this.ports.find(
      (q) => q.i + 4 === field(this.get(0x60400 + p.i * 0x1000), 30, 27),
    );
    const at = 0x70008 + p.i * 0x1000;
    this.card.poke(at, (this.get(at) | bit(30)) >>> 0);
    if (p.latch !== null) this.m.cancel(p.latch);
    p.latch = null;
    this.schedule(p);
  }
  stopPipe(p) {
    if (p.plane !== null || p.cursor !== null)
      this.m.fail(
        `transcoder ${p.name} is turned off, and a plane or the pointer is on`,
      );
    // It ends with the frame.
    this.m.later(this.untilBlank(p) + 0.05, () => {
      p.since = null;
      const at = 0x70008 + p.i * 0x1000;
      this.card.poke(at, this.get(at) & ~bit(30));
    });
  }
  /** ms a frame, and a line, take. */
  frameMs(p) {
    return p.clock > 0 ? (p.timing.htotal * p.timing.vtotal) / p.clock : 16;
  }
  into(p) {
    return (this.m.now - p.since) % this.frameMs(p);
  }
  scanline(p) {
    if (p.since === null) return 0;
    const n = p.timing.vtotal;
    const line = Math.floor((this.into(p) / this.frameMs(p)) * n);
    // (It counts one behind, intel_vblank.c:195.)
    return (line - 1 + n) % n;
  }
  frameCount(p) {
    if (p.since === null) return 0;
    const ms = this.frameMs(p);
    return Math.floor((this.m.now - p.since + ms - this.blankAt(p)) / ms);
  }
  blankAt(p) {
    return (this.frameMs(p) * p.timing.height) / p.timing.vtotal;
  }
  untilBlank(p) {
    const ms = this.frameMs(p);
    const left = this.blankAt(p) - this.into(p);
    return left > 1e-6 ? left : left + ms;
  }

  // ------------------------------------------------------- planes, at a vblank

  arm(p, what, surface) {
    const base = p.i * 0x1000;
    const at = (r) => this.get(r + base);
    p.armed[what] =
      what === "plane"
        ? {
            surface: surface - (surface % PAGE),
            control: at(0x70180),
            stride: (at(0x70188) & 0xfff) * 64,
            position: at(0x7018c),
            width: (at(0x70190) & 0xffff) + 1,
            height: (at(0x70190) >>> 16) + 1,
            offset: at(0x701a4),
            color: at(0x701cc),
            buffer: at(0x7027c),
            levels: [0, 1, 2, 3, 4, 5, 6, 7].map((l) => at(0x70240 + l * 4)),
          }
        : {
            surface: surface - (surface % PAGE),
            control: at(0x70080),
            position: at(0x70088),
            buffer: at(0x7017c),
            levels: [0, 1, 2, 3, 4, 5, 6, 7].map((l) => at(0x70140 + l * 4)),
          };
    if (surface % PAGE !== 0 && (surface & 0xffa) !== 0)
      this.m.fail(
        `${what} ${p.name}: the surface ${hex(surface)} isn't a page's address`,
      );
    this.schedule(p);
  }
  /** The next vertical blank, if anybody minds: what was armed is latched, and then it interrupts (intel_vblank.c:21). */
  schedule(p) {
    if (p.since === null || p.latch !== null) return;
    const armed = () => p.armed.plane !== null || p.armed.cursor !== null;
    if (!armed() && !this.tells(p)) return;
    p.latch = this.m.later(this.untilBlank(p), () => {
      p.latch = null;
      if (p.since === null || this.card.isGone) return;
      if (armed() && !this.card.faults.flipStuck) this.vblank(p);
      // (A moment later, so that it's counted whatever rounding does.)
      this.m.later(1e-5, () => {
        if (p.since === null) return;
        this.passed(p);
        if (this.card.faults.blanks === "twice" && this.tells(p))
          this.happened(p, 0);
        this.schedule(p);
      });
    });
  }
  /** What was armed is shown from here on. */
  vblank(p) {
    const { plane, cursor } = p.armed;
    p.armed = { plane: null, cursor: null };
    const wasOff = [p.plane === null, p.cursor === null];
    if (plane !== null) {
      this.flips++;
      p.plane = plane.control >= bit(31) ? plane : null;
      p.planeBuffer = plane.buffer;
    }
    if (cursor !== null) {
      p.cursor = (cursor.control & 0x27) !== 0 ? cursor : null;
      p.cursorBuffer = cursor.buffer;
    }
    if ((wasOff[0] && p.plane !== null) || (wasOff[1] && p.cursor !== null))
      if ((this.get(0x42084) & bit(27)) !== 0)
        this.m.fail(
          "a plane or pointer goes on, and CHICKEN_MISC_2 still has bit 27",
        );
    if (plane !== null && p.plane !== null) this.checkPlane(p);
    if (cursor !== null && p.cursor !== null) this.checkCursor(p);
    this.checkBuffers();
    if (this.card.faults.underruns) this.underrun(p, null);
    p.seen.push({
      at: this.m.now,
      plane: p.plane?.surface ?? null,
      cursor: p.cursor?.position ?? null,
      flips: this.flips,
    });
    if (p.seen.length > 1000) p.seen.shift();
  }
  underrun(p, why) {
    this.underrunsSeen++;
    this.happened(p, 31);
    if (why !== null) this.m.fail(`pipe ${p.name} runs out of pixels: ${why}`);
  }
  checkPlane(p) {
    const s = p.plane;
    const wrong = (why) => this.m.fail(`plane 1 of pipe ${p.name}: ${why}`);
    // PLANE_CTL (skl_universal_plane_regs.h:38): XRGB8888, linear, nothing else.
    if (field(s.control, 27, 23) !== 8)
      wrong(`format ${field(s.control, 27, 23)} isn't XRGB8888`);
    if ((s.control & 0x7070fd13) !== 0)
      wrong(`PLANE_CTL ${hex(s.control)} says more than linear XRGB8888`);
    if (s.stride < s.width * 4)
      wrong(`${s.stride} bytes a row for ${s.width} pixels`);
    if (
      s.position !== 0 ||
      s.width !== p.timing.width ||
      s.height !== p.timing.height
    )
      wrong(
        `${s.width}x${s.height} at ${hex(s.position)} on ${p.timing.width}x${p.timing.height}`,
      );
    this.scanned(p, "plane", s.surface, s.stride * s.height, 7);
    this.checkLevels(p, "the plane", s, s.width);
  }
  checkCursor(p) {
    const c = p.cursor;
    const size = { 0x27: 64, 0x22: 128, 0x23: 256 }[c.control & 0x27];
    if (size === undefined || (c.control & ~0x27) >>> 0 !== 0)
      return this.m.fail(
        `the pointer of pipe ${p.name}: CURCNTR is ${hex(c.control)}`,
      );
    c.size = size;
    this.scanned(p, "cursor", c.surface, size * size * 4, 11);
    this.checkLevels(p, "the pointer", c, size);
  }
  /** Every page of it is there, and in video memory. */
  scanned(p, what, ggtt, size, faultBit) {
    const { memory } = this.card;
    for (let a = ggtt; a < ggtt + size; a += PAGE) {
      const e = (a / PAGE) * 2;
      const lo = memory.entries[e] ?? 0;
      if ((lo & 3) === 3) continue;
      this.happened(p, faultBit);
      return this.m.fail(
        `the ${what} of pipe ${p.name} scans the GGTT at ${hex(a, 8)}: ${lo & 1 ? "the machine's memory" : "nothing"} is there`,
      );
    }
    if (!memory.entriesThere)
      this.m.fail(
        `the ${what} of pipe ${p.name} scans the GGTT, whose entries were written and not drained`,
      );
  }
  /** [first, end) of a BUF_CFG; an end of 0: nothing. */
  room(v) {
    const last = field(v ?? 0, 28, 16);
    return last === 0 ? [0, 0] : [field(v, 12, 0), last + 1];
  }
  checkBuffers() {
    const all = [];
    for (const p of this.pipes) {
      if (p.plane !== null)
        all.push([`plane 1 of pipe ${p.name}`, ...this.room(p.planeBuffer)]);
      if (p.cursor !== null)
        all.push([
          `the pointer of pipe ${p.name}`,
          ...this.room(p.cursorBuffer),
        ]);
    }
    for (const [what, from, end] of all) {
      if (end <= from)
        this.m.fail(`${what} is on, and has no part of the display's buffer`);
      if (end > 4096)
        this.m.fail(`${what} has blocks ${from} to ${end}: there are 4096`);
      for (const [other, a, b] of all)
        if (other !== what && what < other && from < b && a < end)
          this.m.fail(
            `${what} and ${other} have blocks of the display's buffer in common`,
          );
    }
  }
  /** What skl_compute_plane_wm (skl_watermark.c:1809) has at least, for XRGB8888 and linear: [blocks, lines]. */
  leastWatermark(p, width, latency) {
    const t = p.timing;
    const rate = p.clock;
    const perLine = Math.ceil((width * 4) / 512) + 1;
    const lineUs = (t.htotal * 1000) / rate;
    const one = (latency * rate * 4) / (1000 * 512) + 1;
    const two = Math.ceil((latency * rate) / (t.htotal * 1000)) * perLine;
    const chosen = latency >= Math.ceil(lineUs) ? two : one;
    return [
      Math.max(Math.ceil(chosen) + 1, perLine),
      Math.ceil(chosen / perLine),
    ];
  }
  latencies() {
    const raw = [0x45780, 0x45784, 0x45788].flatMap((a) => [
      this.get(a) & 0x1fff,
      field(this.get(a), 28, 16),
    ]);
    // (WaWmMemoryReadLatency: 6 more, where level 0 says 0.)
    return raw.map((v) =>
      raw[0] === 0 && (v > 0 || v === raw[0]) ? v + 6 : v,
    );
  }
  checkLevels(p, what, s, width) {
    if (p.clock === 0) return;
    const [from, end] = this.room(s.buffer);
    if (s.levels[0] < bit(31))
      return this.underrun(p, `${what}'s watermark 0 is off`);
    this.latencies().forEach((latency, l) => {
      const v = s.levels[l];
      if (v < bit(31)) return;
      const [blocks, lines] = this.leastWatermark(p, width, latency);
      const has = [field(v, 11, 0), field(v, 26, 14)];
      if (latency === 0 && l > 0)
        this.m.fail(
          `${what}'s watermark ${l} is on, and that level isn't there`,
        );
      if (has[0] < blocks || has[1] < lines)
        this.underrun(
          p,
          `${what}'s watermark ${l} is ${has} (blocks, lines): ${blocks},${lines} are needed`,
        );
      if (has[0] >= end - from)
        this.underrun(
          p,
          `${what}'s watermark ${l} is ${has[0]} blocks of ${end - from}`,
        );
    });
  }
  /** Whether the display has that page of the GGTT: as what (for the GGTT, which mustn't change it then). */
  uses(page) {
    const at = page * PAGE;
    for (const p of this.pipes)
      for (const [what, s] of [
        ["scans it out", p.plane],
        ["is about to scan it out", p.armed.plane],
      ])
        if (
          s !== null &&
          s.control >= bit(31) &&
          at >= s.surface &&
          at < s.surface + s.stride * s.height
        )
          return `plane 1 of pipe ${p.name} ${what}`;
    for (const p of this.pipes)
      if (
        p.cursor !== null &&
        at >= p.cursor.surface &&
        at < p.cursor.surface + 256 * 1024
      )
        return at < p.cursor.surface + p.cursor.size ** 2 * 4
          ? `pipe ${p.name} shows a pointer from it`
          : null;
    return null;
  }

  // ------------------------------------------------------------- what's seen

  /** The one pipe that's lit, or null. */
  lit() {
    const on = this.pipes.filter((p) => p.since !== null);
    return on.length === 1 ? on[0] : null;
  }
  /** `size` bytes of the GGTT, as the display reads them (or `from` another view of video memory). */
  scan(ggtt, size, from = this.card.memory.shown) {
    const { entries } = this.card.memory;
    const out = new Uint8Array(size);
    for (let off = 0; off < size; off += PAGE) {
      const e = ((ggtt + off) / PAGE) * 2;
      if ((entries[e] & 3) !== 3) continue;
      const at = whole(
        entries[e] - (entries[e] % PAGE),
        entries[e + 1] % 0x100000,
      );
      out.set(from.subarray(at, at + Math.min(PAGE, size - off)), off);
    }
    return out;
  }
  /** What the monitor shows: { width, height, pixels (XRGB8888), pointer }, or null: black. */
  picture() {
    const p = this.lit();
    if (p === null || p.plane === null) return null;
    if (p.port === undefined || !p.port.on) return null;
    const { width, height, stride, surface } = p.plane;
    const bytes = this.scan(surface, stride * height);
    const pixels = new Uint32Array(width * height);
    const rows = new Uint32Array(bytes.buffer);
    for (let y = 0; y < height; y++)
      pixels.set(
        rows.subarray((y * stride) / 4, (y * stride) / 4 + width),
        y * width,
      );
    let pointer = null;
    if (p.cursor !== null) {
      const c = p.cursor;
      const signed = (v) => (v & 0x8000 ? -(v & 0x7fff) : v & 0x7fff);
      pointer = {
        size: c.size,
        x: signed(c.position & 0xffff),
        y: signed(c.position >>> 16),
        pixels: new Uint32Array(this.scan(c.surface, c.size ** 2 * 4).buffer),
      };
    }
    return { width, height, pixels, pointer };
  }
  /** Bytes of what's shown that the CPU wrote and that aren't in the memory chips: the L2 wasn't flushed. */
  behind() {
    let n = 0;
    for (const p of this.pipes)
      for (const [at, size] of [
        p.plane && [p.plane.surface, p.plane.stride * p.plane.height],
        p.cursor && [p.cursor.surface, p.cursor.size ** 2 * 4],
      ].filter(Boolean)) {
        const a = this.scan(at, size);
        const b = this.scan(at, size, this.card.memory.cpu);
        for (let i = 0; i < size; i++) if (a[i] !== b[i]) n++;
      }
    return n;
  }

  // ------------------------------------------------------------- the others

  others() {
    // skl_watermark_regs.h:56: asked for, and on. All four slices (guess).
    for (const [i, at] of [0x45008, 0x44fe8, 0x44300, 0x44304].entries())
      this.reg(at, `DBUF_CTL_S(${i})`, bit(31) + bit(30));
    this.reg(0x4438c, "MBUS_CTL", 0x1c000000);
    this.reg(0x45004, "DISP_ARB_CTL2", 0x8);
    // µs, as the real card has them: Linux 7.3 lists 10 40 130 130 250 250, and a
    // SAGV block time of 200.
    this.reg(0x45780, "MTL_LATENCY_LP0_LP1", (40 << 16) | 10);
    this.reg(0x45784, "MTL_LATENCY_LP2_LP3", (130 << 16) | 130);
    this.reg(0x45788, "MTL_LATENCY_LP4_LP5", (250 << 16) | 250);
    this.reg(0x4578c, "MTL_LATENCY_SAGV", 200);
    this.reg(0x45700, "MTL_MEM_SS_INFO_GLOBAL", 0x36);
    // intel_pmdemand.c: 652 MHz, the port's 149 MHz, one PLL (0's voltage index is a guess).
    this.reg(
      0x45230,
      "PMDEMAND_0",
      (0x100 << 16) | (1 << 12) | (1 << 6) | (3 << 4) | 1,
    );
    this.reg(0x46440, "GEN12_DCPR_STATUS_1", 0);
    this.reg(0x45234, "PMDEMAND_1", (653 << 20) | (149 << 8) | 1, {
      bits: 0x8007ff00,
      write: (v, old) => {
        if (old >= bit(31) || this.get(0x46440) !== 0)
          this.m.fail("PMDEMAND_1 is written while a wish is under way");
        if (v < bit(31)) return;
        this.card.poke(0x46440, bit(26));
        if (this.card.faults.demandStuck) return;
        this.m.later(0.3, () => {
          this.card.poke(0x45234, this.get(0x45234) & 0x7fffffff);
          this.card.poke(0x46440, 0);
          this.demand = field(this.get(0x45234), 18, 8);
        });
      },
    });
    this.demand = 149;
    this.reg(0x44200, "GEN11_DISPLAY_INT_CTL", 0, {
      bits: ONES,
      only: [0, bit(31)],
      read: () => (this.interrupting ? bit(31) : 0) + this.raised(),
      write: (v) => {
        this.interrupting = v !== 0;
        this.raise();
      },
    });
    // Bit 24 + n: a monitor on TC n + 1 (:1893).
    this.reg(0xc4000, "SDEISR", 0, {
      read: () => (this.card.faults.noMonitor ? 0 : bit(24 + this.boot.port)),
    });
    this.reg(0xc2000, "SOUTH_CHICKEN1", 0);
  }

  /** What the firmware did before anybody looked: a picture on a pipe, by HDMI. */
  firmware() {
    const { boot, card } = this;
    const p = this.pipes[boot.pipe];
    const base = p.i * 0x1000;
    const set = (at, v) => card.poke(at, v);
    set(0x45400, 2 + 8 + bit(2 * (5 + p.i) + 1));
    this.updateWells();
    const t = timing("1920x1080");
    const pair = (hi, lo) => (hi - 1) * 65536 + (lo - 1);
    set(0x60000 + base, pair(t.htotal, t.width));
    set(0x60004 + base, pair(t.htotal, t.width));
    set(0x60008 + base, pair(t.hsyncEnd, t.hsyncStart));
    set(0x6000c + base, pair(t.vtotal, t.height));
    set(0x60010 + base, pair(t.vtotal, t.height));
    set(0x60014 + base, pair(t.vsyncEnd, t.vsyncStart));
    set(0x6001c + base, pair(t.width, t.height));
    // On, this port, HDMI, 8 bits, + and +, four lanes (as intel_ddi_transcoder_func_reg_val_get has it).
    set(0x60400 + base, bit(31) + (boot.port + 4) * bit(27) + 0x30006);
    set(0x46140 + p.i * 4, (boot.port + 6) * bit(28));
    set(0x70008 + base, bit(31) + bit(30));
    // AVI: its header and the first bytes.
    set(0x60200 + base, bit(12));
    [0x000d0282, 0x00102812, 0x00000010, 0, 0].forEach((v, i) =>
      set(0x60220 + base + i * 4, v),
    );
    set(0x45270 + p.i * 4, Math.round((t.htotal * 8000) / t.clock));

    const port = this.ports[boot.port];
    port.start();
    this.runPipe(p, this.timingOf(p), port.clock);
    p.since = this.m.now - 7.3;
    this.m.cancel(p.latch);
    p.latch = null;
    // (As the real card's leaves it: it looks for blanks in IIR.)
    card.poke(0x44404 + p.i * 0x10, 0xf7fffffe);
    this.schedule(p);

    // Its plane, and what the plane has of the buffer (guess).
    set(0x70180 + base, 0x84000000);
    set(0x70188 + base, boot.stride / 64);
    set(0x70190 + base, pair(boot.height, boot.width));
    set(0x701cc + base, 0x2000);
    set(0x7027c + base, 2047 * 65536);
    set(0x70240 + base, bit(31) + 2 * bit(14) + 160);
    set(0x7019c + base, boot.ggtt);
    card.memory.mapBoot(boot.ggtt, boot.vram, boot.size, boot.flags);
    this.arm(p, "plane", boot.ggtt);
    p.plane = p.armed.plane;
    p.planeBuffer = p.plane.buffer;
    p.armed.plane = null;
    // What the bootloader drew there.
    const { cpu, gpu, shown } = card.memory;
    const bytes = new Uint8Array(boot.size);
    const words = new Uint32Array(bytes.buffer);
    for (let i = 0; i < words.length; i++) words[i] = 0x102040 + (i % 1920);
    for (const m of [cpu, gpu, shown]) m.set(bytes, boot.vram);
    this.bootPixels = words.slice(0, 1920 * 1080);
  }

  // ----------------------------------------------------------- DDC (GMBUS)

  /** intel_gmbus.c, intel_gmbus_regs.h: 100 kHz, so four bytes take 0.36 ms. */
  gmbus() {
    const { m } = this;
    const bus = (this.bus = {
      pin: 0,
      active: false,
      ready: false,
      waiting: false,
      nak: false,
      stalled: false,
      left: 0,
      reading: false,
      data: 0,
      held: null,
      event: null,
    });
    const BYTE = 0.09;
    const f = this.card.faults;
    const devices = [9, 10, 11, 12].map((pin, i) => [
      pin,
      i === this.boot.port ? new Ddc(this.monitor) : null,
    ]);
    this.ddc = devices[this.boot.port][1];
    const more = () => {
      const n = Math.min(4, bus.left);
      bus.event = m.later(n * BYTE, () => {
        bus.event = null;
        if (bus.reading) {
          let v = 0;
          for (let i = 0; i < n; i++) {
            let b = bus.device.get();
            if (
              f.badEdid &&
              bus.device.at === 0x50 &&
              bus.device.offset === 0x20
            )
              b ^= 0x40;
            v += b * 2 ** (8 * i);
          }
          bus.data = v;
        } else {
          for (let i = 0; i < n; i++)
            bus.device.put(Math.floor(bus.data / 2 ** (8 * i)) % 256);
        }
        bus.left -= n;
        bus.ready = bus.reading || bus.left > 0;
        if (!bus.reading && bus.left === 0) bus.waiting = true;
      });
    };
    this.reg(0xc5100, "GMBUS0", 0, {
      bits: ONES,
      write: (v) => {
        if ((v & ~0x7ff) !== 0) m.fail(`GMBUS0 is ${hex(v)}`);
        if (field(v, 10, 8) !== 0) m.fail("GMBUS0 asks for more than 100 kHz");
        if (bus.active)
          m.fail(
            "GMBUS0 is written while the bus is busy: a STOP and a wait come first",
          );
        bus.pin = v & 0x1f;
        if (bus.pin !== 0 && !devices.some(([pin]) => pin === bus.pin))
          m.fail(`GMBUS0 chooses pin ${bus.pin}, which this card hasn't got`);
      },
    });
    this.reg(0xc5104, "GMBUS1", 0, {
      bits: ONES,
      write: (v) => {
        if (v >= bit(31)) {
          Object.assign(bus, {
            nak: false,
            ready: false,
            waiting: false,
            active: false,
            left: 0,
          });
          if (bus.event !== null) m.cancel(bus.event);
          bus.event = null;
          return;
        }
        if (v === 0) return;
        if ((v & bit(30)) === 0)
          return m.fail(`GMBUS1 is ${hex(v)}, without SW_RDY`);
        if (bus.pin === 0)
          return m.fail("GMBUS1 begins a cycle, and GMBUS0 has no pin");
        if (bus.nak)
          return m.fail(
            "GMBUS1 begins a cycle, and the last one's NAK isn't cleared",
          );
        if (f.gmbusStuck) return void (bus.active = true);
        const cycle = field(v, 27, 25);
        if (cycle === 4) {
          if (bus.active && !bus.waiting)
            m.fail("GMBUS1 stops in the middle of a cycle");
          bus.device?.stop();
          return void m.later(0.02, () =>
            Object.assign(bus, { active: false, waiting: false }),
          );
        }
        if ((cycle & 1) === 0)
          m.fail(
            `GMBUS1: a cycle of kind ${cycle}, which doesn't wait at its end`,
          );
        if (bus.active && !bus.waiting)
          m.fail("GMBUS1 begins a cycle in the middle of another");
        const addr = field(v, 7, 1);
        const read = (v & 1) === 1;
        Object.assign(bus, {
          active: true,
          waiting: false,
          ready: false,
          left: field(v, 24, 16),
          reading: read,
        });
        const device = f.noMonitor
          ? null
          : devices.find(([pin]) => pin === bus.pin)?.[1];
        const indexed = (cycle & 2) !== 0;
        m.later((indexed ? 3 : 1) * BYTE, () => {
          if (!bus.active) return;
          let there = device != null;
          if (there && indexed) {
            there = device.start(addr, false);
            if (there) device.put(field(v, 15, 8));
          }
          if (there) there = device.start(addr, read);
          if (!there)
            return void Object.assign(bus, { nak: true, active: false });
          bus.device = device;
          if (bus.left === 0) bus.waiting = true;
          else more();
        });
      },
    });
    this.reg(0xc5108, "GMBUS2", 0, {
      read: () =>
        (bus.waiting ? bit(14) : 0) +
        (bus.ready ? bit(11) : 0) +
        (bus.nak ? bit(10) : 0) +
        (bus.active ? bit(9) : 0),
    });
    this.reg(0xc510c, "GMBUS3", 0, {
      bits: ONES,
      read: () => {
        if (!bus.ready || !bus.reading) {
          m.fail("GMBUS3 is read before there's anything");
          return 0;
        }
        bus.ready = false;
        if (bus.left > 0) more();
        else m.later(0.01, () => void (bus.waiting = true));
        return bus.data;
      },
      write: (v) => {
        bus.data = v;
        if (bus.active && !bus.reading && bus.ready) {
          bus.ready = false;
          more();
        }
      },
    });
    this.reg(0xc5110, "GMBUS4", 0, { bits: ONES, only: [0] });
    this.reg(0xc5120, "GMBUS5", 0, { bits: ONES });
  }

  // ------------------------------------------------------------ a port, its PHY

  /** Port TC(i + 1): intel_ddi.c, intel_cx0_phy.c. */
  portRegs(i) {
    const { m, card } = this;
    const name = `TC${i + 1}`;
    const base = 0x16f200 + i * 0x200;
    const all = { bits: ONES };
    const q = {
      i,
      name,
      locked: false,
      clock: 0,
      /** Its buffer drives the cable. */
      on: false,
      lanes: [new Map(), new Map()],
      sram: new Map(),
      messages: 0,
      busy: [false, false],
      wasReset: [true, true],
      toggles: 0,
    };
    const wrong = (why) => m.fail(`port ${name}: ${why}`);
    const poke = (at, clear, set) =>
      card.poke(at, ((this.get(at) & ~clear) | set) >>> 0);
    const running = () =>
      this.pipes.find((p) => p.since !== null && p.port === q);

    const ddi = 0x64300 + i * 0x100;
    this.reg(ddi, `DDI_BUF_CTL(${name})`, bit(7), {
      ...all,
      write: (v, old) => {
        if (v >= bit(31) && old < bit(31)) {
          if (!q.locked) wrong("its buffer goes on, and its PLL isn't locked");
          if ((this.get(base) & bit(28)) === 0)
            wrong(
              "its buffer goes on, and the link to the pipes (D2D) isn't up",
            );
          if (!running())
            wrong("its buffer goes on, and no transcoder runs for it");
          m.later(0.3, () => {
            poke(base, bit(7), 0);
            poke(ddi, bit(7), 0);
            q.on = true;
          });
        } else if (v < bit(31) && old >= bit(31)) {
          if (running()) wrong("its buffer goes off, and its transcoder runs");
          m.later(0.5, () => {
            poke(base, 0, bit(7));
            poke(ddi, 0, bit(7));
            q.on = false;
          });
        }
      },
    });
    const valfreq = ddi + 0x30;
    this.reg(valfreq, `DDI_CLK_VALFREQ(${name})`, 0, all);
    this.reg(base, `PORT_BUF_CTL1(${name})`, bit(24) + bit(7), {
      // The link, the lanes' order, how wide (:99-115).
      bits: bit(29) + bit(16) + 0xe,
      write: (v, old) => {
        const link = (v & bit(29)) !== 0;
        if (link === ((old & bit(29)) !== 0)) return;
        if (!link && (old & bit(7)) === 0)
          wrong("the link goes down, and its buffer isn't idle");
        if (link && !q.locked)
          wrong("the link goes up, and its PLL isn't locked");
        if (link && this.card.faults.linkQuiet) return;
        m.later(0.02, () => poke(base, link ? 0 : bit(28), link ? bit(28) : 0));
      },
    });
    this.reg(base + 4, `PORT_BUF_CTL2(${name})`, 0, {
      bits: 0xc3ff00f0,
      write: (v, old) => {
        const reset = v >>> 30;
        if (reset !== old >>> 30) {
          if (reset !== 0 && q.locked)
            wrong("its lanes are reset, and its PLL runs");
          m.later(reset !== 0 ? 0.004 : 1.5, () => {
            if (this.get(base + 4) >>> 30 !== reset) return;
            poke(base + 4, 3 * bit(28), reset * bit(28));
            q.reset = reset !== 0;
          });
          if (
            reset === 0 &&
            (this.get(base + 0x60) & bit(28)) === 0 &&
            (this.get(base + 0x60) & bit(24)) === 0
          )
            wrong("its lanes come out of reset, and have no reference clock");
        }
        if ((v & (bit(25) + bit(24))) !== 0) {
          if (q.busy[0] || q.busy[1])
            wrong("its power state is changed in the middle of a message");
          m.later(0.1, () => {
            q.power = field(this.get(base + 4), 23, 20);
            poke(base + 4, bit(25) + bit(24), 0);
          });
        }
      },
    });
    this.reg(base + 8, `PORT_BUF_CTL3(${name})`, 0, { bits: 0xff0f });

    // The message bus of each lane.
    for (const lane of [0, 1]) {
      const ctl = base + 0x40 + lane * 4;
      const status = base + 0x48 + lane * 4;
      const timer = base + 0x58 + lane * 4;
      this.reg(timer, `PORT_MSGBUS_TIMER(${name},${lane})`, 0x100, {
        bits: 0xffffff,
      });
      this.reg(status, `PORT_P2M_MSGBUS_STATUS(${name},${lane})`, 0, {
        ...all,
        // (31 and 15 go by being written.)
        write: (v, old) => (old & ~(v & (bit(31) + bit(15)))) >>> 0,
      });
      this.reg(ctl, `PORT_M2P_MSGBUS_CTL(${name},${lane})`, 0, {
        ...all,
        write: (v) => {
          if (card.faults.phyDeaf) return;
          if ((v & bit(15)) !== 0) {
            q.busy[lane] = false;
            q.wasReset[lane] = true;
            return void m.later(0.003, () => poke(ctl, bit(15), 0));
          }
          if (v < bit(31))
            return wrong(`lane ${lane}'s message ${hex(v)} isn't one`);
          if (q.busy[lane])
            return wrong("a message is sent while another is under way");
          if ((this.get(timer) & 0xffffff) !== 0xa000)
            wrong("a message is sent, and PORT_MSGBUS_TIMER isn't a000");
          if ((this.get(0x45504) & 0xb) !== 0)
            wrong("a message is sent, and DC_STATE_EN lets the display sleep");
          if (this.get(status) >= bit(31))
            wrong("a message is sent, and the last answer wasn't cleared");
          if (!q.wasReset[lane])
            wrong(
              "a message is sent, and the bus wasn't reset after the last (intel_cx0_phy.c:271)",
            );
          q.busy[lane] = true;
          q.wasReset[lane] = false;
          q.messages++;
          const kind = field(v, 30, 27);
          m.later(0.004, () => {
            if (!q.busy[lane]) return;
            q.busy[lane] = false;
            poke(ctl, bit(31), 0);
            const at = v & 0xfff;
            const data = field(v, 23, 16);
            if (kind === 3)
              poke(
                status,
                0x7fff0000,
                bit(31) + 4 * bit(27) + this.phyRead(q, lane, at) * bit(16),
              );
            else if (kind === 1 || kind === 2) {
              this.phyWrite(q, lane, at, data, kind === 2);
              if (kind === 2) poke(status, 0x7fff0000, bit(31) + 5 * bit(27));
            } else wrong(`a message of kind ${kind}`);
          });
        },
      });
    }

    const clockAt = base + 0x60;
    this.reg(clockAt, `PORT_CLOCK_CTL(${name})`, 0, {
      bits: 0xaa000000 + 0xf000 + bit(10) + bit(8) + 3,
      write: (v, old) => {
        const refs = v & (bit(29) + bit(25));
        if (refs !== (old & (bit(29) + bit(25))))
          m.later(0.004, () => poke(clockAt, bit(28) + bit(24), refs >>> 1));
        const pll = (v & (bit(31) + bit(27))) >>> 0;
        if (pll !== (old & (bit(31) + bit(27))) >>> 0) {
          if (pll !== 0) this.lock(q, v);
          else {
            if (q.on) wrong("its PLL goes off, and its buffer is on");
            if (
              this.pipes.some(
                (p) => this.get(0x46140 + p.i * 4) === (i + 6) * bit(28),
              )
            )
              wrong("its PLL goes off, and a transcoder has its clock");
            m.later(0.005, () => {
              q.locked = false;
              poke(clockAt, bit(30) + bit(26), 0);
            });
          }
        }
        if ((v & 0xf000) === 0 && (old & 0xf000) !== 0 && q.locked && pll !== 0)
          wrong("its clock is taken from nothing, and its PLL runs");
      },
    });

    /** As the firmware leaves the lit one: 148.5 MHz, by the words of context A. */
    q.start = () => {
      q.lanes = [new Map([[0xd00, 0]]), new Map([[0xd00, 0]])];
      for (const [kind, words] of Object.entries(WORDS_148500))
        words.forEach((w, n) => q.sram.set(SRAM.A[kind] - n, w));
      card.poke(base, bit(29) + bit(28) + bit(24) + (3 << 1));
      card.poke(base + 4, 0x00220020);
      card.poke(
        clockAt,
        bit(31) + bit(30) + bit(29) + bit(28) + 0x8000 + bit(10),
      );
      card.poke(ddi, bit(31) + (3 << 1));
      card.poke(valfreq, 148500);
      q.power = 2;
      q.reset = false;
      q.locked = q.on = true;
      q.clock = 148500;
    };
    q.clockCtl = clockAt;
    q.valfreq = valfreq;
    return q;
  }
  /** The words of the context that's in use (PHY_C20_VDR_CUSTOM_SERDES_RATE's bit 0: 1 is B). */
  wordsInUse(q) {
    const bank = SRAM[(q.lanes[0].get(0xd00) ?? 0) & 1 ? "B" : "A"];
    const read = (kind, n) =>
      Array.from({ length: n }, (_, i) => q.sram.get(bank[kind] - i));
    return { tx: read("tx", 3), cmn: read("cmn", 4), mpllb: read("mpllb", 11) };
  }
  lock(q, v) {
    const wrong = (why) =>
      this.m.fail(`port ${q.name}: its PLL is asked for, and ${why}`);
    if (field(v, 15, 12) !== 8)
      wrong(`its clock is of kind ${field(v, 15, 12)}, not MAXPCLK (8)`);
    if ((v & bit(10)) === 0) wrong("its clock isn't let through");
    if ((v & (bit(28) + bit(24))) === 0) wrong("it has no reference clock");
    if (q.reset) wrong("its lanes are in reset");
    if (q.power !== 2) wrong(`its lanes' power state is ${q.power}, not 2`);
    const w = this.wordsInUse(q);
    if ([...w.tx, ...w.cmn, ...w.mpllb].includes(undefined))
      return wrong("words of its context were never written");
    const clock = c20Clock(w.tx, w.mpllb);
    // (Its tables' and its formula's differ in tx: intel_c20_hdmi_tmds_tx_cgf_1, intel_cx0_phy.c:2355.)
    const right = WORDS_148500;
    const tx = [right.tx, [right.tx[0], 0x5800, right.tx[2]]];
    if (!tx.some((x) => `${x}` === `${w.tx}`) || `${w.cmn}` !== `${right.cmn}`)
      wrong(
        `its tx and cmn words aren't Linux's for HDMI: ${[...w.tx, ...w.cmn].map((x) => hex(x))}`,
      );
    const said = this.get(q.valfreq);
    if (Math.abs(said - clock) > clock / 1000)
      wrong(`its words make ${clock} kHz, and DDI_CLK_VALFREQ says ${said}`);
    if (this.demand < Math.floor(clock / 1000))
      wrong(
        `${clock} kHz are more than the power controller was told (${this.demand} MHz)`,
      );
    if (this.card.faults.pllStuck) return;
    this.m.later(1, () => {
      if ((this.get(q.clockCtl) & (bit(31) + bit(27))) === 0) return;
      q.locked = true;
      q.clock = clock;
      this.card.poke(
        q.clockCtl,
        (this.get(q.clockCtl) | (field(v, 31, 31) ? bit(30) : bit(26))) >>> 0,
      );
    });
  }
  /** What the driver has of the PHY's own registers: intel_cx0_phy_regs.h:284-314. */
  phyKnown(at) {
    return (
      (at >= 0xc02 && at <= 0xc09) ||
      (at >= 0xd00 && at <= 0xd02) ||
      at === 0x402 ||
      at === 0x602 ||
      at === 0xd71 ||
      (at >= 0xd80 && at <= 0xd82) ||
      (at >= 0xd90 && at <= 0xd92)
    );
  }
  phyRead(q, lane, at) {
    if (!this.phyKnown(at))
      this.m.fail(
        `port ${q.name}: the PHY's ${hex(at)} is read, which isn't known here`,
      );
    const l = q.lanes[lane];
    if (at === 0xc08 || at === 0xc09) {
      const v =
        q.sram.get((l.get(0xc07) ?? 0) * 256 + (l.get(0xc06) ?? 0)) ?? 0;
      return at === 0xc09 ? v >> 8 : v & 0xff;
    }
    return l.get(at) ?? 0;
  }
  phyWrite(q, lane, at, v, committed) {
    if (!this.phyKnown(at) || at === 0xc08 || at === 0xc09)
      return this.m.fail(
        `port ${q.name}: ${hex(v)} is written to the PHY's ${hex(at)}, which isn't known here`,
      );
    const l = q.lanes[lane];
    const was = l.get(at) ?? 0;
    l.set(at, v);
    // The address, H first, then the data, H first, and L is committed: a word of SRAM (:373).
    if (at === 0xc04) {
      if (!committed)
        return this.m.fail(
          `port ${q.name}: a word of the PHY's memory is written, not committed`,
        );
      if (lane !== 0)
        return this.m.fail(`port ${q.name}: a word is written by lane 1`);
      const to = (l.get(0xc03) ?? 0) * 256 + (l.get(0xc02) ?? 0);
      const bank = (l.get(0xd00) ?? 0) & 1 ? "A" : "B";
      const known = Object.entries({ tx: 3, cmn: 4, mpllb: 11 }).some(
        ([kind, n]) => to <= SRAM[bank][kind] && to > SRAM[bank][kind] - n,
      );
      if (!known)
        return this.m.fail(
          `port ${q.name}: the PHY's memory is written at ${hex(to)}, which isn't of the context that's not in use (${bank})`,
        );
      q.sram.set(to, (l.get(0xc05) ?? 0) * 256 + v);
    }
    if (at === 0xd00 && ((v ^ was) & 1) !== 0) {
      if (q.locked)
        this.m.fail(
          `port ${q.name}: the PHY's context is switched while its PLL runs`,
        );
      if (lane === 0) q.toggles++;
    }
    if (at === 0xd00 && (v & 0xc0) !== 0)
      this.m.fail(`port ${q.name}: the PHY is told it's DisplayPort, or FRL`);
  }
}
export { MODES };
