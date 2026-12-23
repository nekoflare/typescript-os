// A port's PHY (C20, always both lanes), whose registers are reached by
// messages (display/intel_cx0_phy.c). A message bus reset follows every
// message, as Linux does on this version. The log has a line for each
// message, or for what several are for, not for each register they take.
import { hex8 } from "../log";
import {
  DDI_BUF_CTL,
  DDI_CLK_VALFREQ,
  PORT_BUF_CTL1,
  PORT_BUF_CTL2,
  PORT_BUF_CTL3,
  PORT_CLOCK_CTL,
  PORT_M2P_MSGBUS_CTL,
  PORT_MSGBUS_TIMER,
  PORT_P2M_MSGBUS_STATUS,
} from "../regs";
import type { Reg } from "../regs";
import { ArcError } from "../types";
import type { Card } from "../types";
import { waitFor } from "./plane";
import { describeWords } from "./pll";
import type { PllWords } from "./pll";
import { portIndex } from "./state";
import type { PortName } from "./state";

type Lane = 0 | 1;
const LANES: readonly Lane[] = [0, 1];

// PORT_M2P_MSGBUS_CTL's.
const PENDING = 0x80000000;
const WRITE = 1; // 30:27: WRITE_UNCOMMITTED
const WRITE_COMMITTED = 2;
const READ = 3;
const RESET = 1 << 15;
// PORT_P2M_MSGBUS_STATUS's.
const ANSWER = 0x80000000;
const ERROR = 1 << 15;
const READ_ACK = 4;
const WRITE_ACK = 5;
/** XELPDP_MSGBUS_TIMEOUT_MS. */
const MESSAGE_US = 1000;
/** XELPDP_PORT_MSGBUS_TIMER_VAL. */
const TIMER = 0xa000;

// The PHY's own registers: display/intel_cx0_phy_regs.h:283.
const WR_ADDRESS_L = 0xc02;
const WR_ADDRESS_H = 0xc03;
const WR_DATA_L = 0xc04;
const WR_DATA_H = 0xc05;
const RD_ADDRESS_L = 0xc06;
const RD_ADDRESS_H = 0xc07;
const RD_DATA_L = 0xc08;
const RD_DATA_H = 0xc09;
const SERDES_RATE = 0xd00;
const HDMI_RATE = 0xd01;
const CUSTOM_WIDTH = 0xd02;
/** PHY_C10_VDR_OVRD: levels are those of LEVELS below, for transmitters 1 and 2. */
const OVERRIDE = 0xd71;
const LEVELS = 0xd80;
/** Of SERDES_RATE: which context is in use (1: B); and what it's not for TMDS (FRL, DisplayPort and its rate). */
const CONTEXT = 1;
const NOT_TMDS = 0xde;
/** Where word 0 of a context is in the PHY's memory, the others below it (_XE2HPD_C20_A_TX_CNTX_CFG and so on, :324): [A, B]. */
const TX = [0xcf5e, 0xcf5a];
const CMN = [0xce8e, 0xce89];
const MPLLB = [0xccc2, 0xccb6];

/** Whatever's logged of it, `f` is a few messages at once: they take µs. */
class Bus {
  private readonly regs;
  constructor(
    private readonly card: Card,
    private readonly port: PortName,
  ) {
    this.regs = card.regs;
  }
  private of(list: readonly Reg[]): Reg {
    return list[portIndex(this.port)]!;
  }

  /** intel_cx0_program_msgbus_timer: before the first message, reads too. */
  begin(): void {
    for (const lane of LANES)
      this.regs.modify(this.of(PORT_MSGBUS_TIMER[lane]), 0xffffff, TIMER);
  }

  private clearAnswer(lane: Lane): void {
    const r = this.of(PORT_P2M_MSGBUS_STATUS[lane]);
    this.regs.write(r, (this.regs.read(r) | ANSWER | ERROR) >>> 0);
  }
  /** intel_cx0_bus_reset */
  private reset(lane: Lane): void {
    const r = this.of(PORT_M2P_MSGBUS_CTL[lane]);
    this.regs.write(r, RESET);
    this.regs.spin(r, RESET, 0, MESSAGE_US);
    this.clearAnswer(lane);
  }

  /** __intel_cx0_read_once and __intel_cx0_write_once: what a read gives. */
  private once(what: number, lane: Lane, address: number, data: number) {
    const m2p = this.of(PORT_M2P_MSGBUS_CTL[lane]);
    const p2m = this.of(PORT_P2M_MSGBUS_STATUS[lane]);
    this.regs.spin(m2p, PENDING, 0, MESSAGE_US);
    this.clearAnswer(lane);
    this.regs.write(m2p, PENDING + what * 2 ** 27 + data * 65536 + address);
    if (what !== READ) this.regs.spin(m2p, PENDING, 0, MESSAGE_US);
    let v: number;
    if (what === WRITE) v = this.regs.read(p2m);
    else v = this.regs.spin(p2m, ANSWER, ANSWER, MESSAGE_US);
    if ((v & ERROR) !== 0) throw new ArcError(`it says ${hex8(v)}, an error`);
    if (what !== WRITE) {
      const answered = (v >>> 27) & 15;
      if (answered !== (what === READ ? READ_ACK : WRITE_ACK))
        throw new ArcError(`it says ${hex8(v)}, to something else`);
    }
    this.clearAnswer(lane);
    this.reset(lane);
    return (v >>> 16) & 0xff;
  }

  /** Three tries, the bus reset between. */
  private message(
    what: number,
    lane: Lane,
    address: number,
    data: number,
  ): number {
    let why = "";
    for (let tries = 0; tries < 3; tries++) {
      try {
        return this.regs.quietly(() => this.once(what, lane, address, data));
      } catch (e) {
        if (this.regs.gone) throw e;
        why = (e as Error).message;
        try {
          this.regs.quietly(() => this.reset(lane));
        } catch (late) {
          if (this.regs.gone) throw late;
          why += `; and its reset: ${(late as Error).message}`;
        }
      }
    }
    throw new ArcError(
      `${this.port}'s PHY, lane ${lane}: ${what === READ ? "reading" : "writing"} ${address.toString(16)} failed three times: ${why}`,
    );
  }

  read(lane: Lane, address: number): number {
    return this.message(READ, lane, address, 0);
  }
  write(lane: Lane, address: number, v: number, committed: boolean): void {
    this.message(committed ? WRITE_COMMITTED : WRITE, lane, address, v);
  }
  /** intel_cx0_rmw, on those lanes. */
  modify(
    lanes: readonly Lane[],
    address: number,
    clear: number,
    set: number,
  ): void {
    for (const lane of lanes) {
      const old = this.read(lane, address);
      const v = (old & ~clear) | set;
      this.card.log.say(
        `PHY lane ${lane} ${address.toString(16)} ${old.toString(16).padStart(2, "0")}` +
          (v === old
            ? ", as it should be"
            : ` > ${v.toString(16).padStart(2, "0")}`),
      );
      if (v !== old) this.write(lane, address, v, true);
    }
  }

  /** A word of the PHY's memory (intel_c20_sram_read), of lane 0. */
  load(address: number): number {
    this.write(0, RD_ADDRESS_H, address >>> 8, false);
    this.write(0, RD_ADDRESS_L, address & 0xff, true);
    return this.read(0, RD_DATA_H) * 256 + this.read(0, RD_DATA_L);
  }
  /** intel_c20_sram_write */
  store(address: number, v: number): void {
    this.write(0, WR_ADDRESS_H, address >>> 8, false);
    this.write(0, WR_ADDRESS_L, address & 0xff, false);
    this.write(0, WR_DATA_H, v >>> 8, false);
    this.write(0, WR_DATA_L, v & 0xff, true);
  }
}

/** One of a lane's own registers, 8 bits: three tries, 1 ms each. */
export async function readPhy(
  card: Card,
  port: PortName,
  lane: 0 | 1,
  address: number,
): Promise<number> {
  const bus = new Bus(card, port);
  bus.begin();
  return bus.read(lane, address);
}

/** The PLL as it's set: its words, and whether the port's lanes are the other way round. */
export type Pll = { readonly words: PllWords; readonly reversed: boolean };

/** Whether the port's lanes are the other way round, as the firmware has it. */
export const isReversed = (card: Card, port: PortName): boolean =>
  (card.regs.read(DDI_BUF_CTL[portIndex(port)]!) & 0x10000) !== 0;

/** Step `phy`: the words of the context that's in use (0xd00 bit 0 says which), and what's in PORT_CLOCK_CTL (intel_c20pll_readout_hw_state, :2701). */
export async function readPll(card: Card, port: PortName): Promise<Pll> {
  const { regs, log } = card;
  const reversed = isReversed(card, port);
  const clock = regs.read(PORT_CLOCK_CTL[portIndex(port)]!);
  const lane = reversed ? 1 : 0;
  if (((clock >>> (31 - 4 * lane)) & 1) === 0)
    throw new ArcError(`${port}'s PLL isn't asked for (${hex8(clock)})`);
  if (((clock >>> (30 - 4 * lane)) & 1) === 0)
    throw new ArcError(`${port}'s PLL isn't locked (${hex8(clock)})`);
  const bus = new Bus(card, port);
  bus.begin();
  const rate = bus.read(0, SERDES_RATE);
  const b = rate & CONTEXT;
  log.say(
    `PHY lane 0: d00 ${rate.toString(16)}, d01 ${bus.read(0, HDMI_RATE).toString(16)}, d02 ${bus.read(0, CUSTOM_WIDTH).toString(16)}: context ${b === 1 ? "B" : "A"}`,
  );
  const words = (at: readonly number[], n: number): number[] =>
    Array.from({ length: n }, (_, i) => bus.load(at[b]! - i));
  const pll = {
    words: { tx: words(TX, 3), cmn: words(CMN, 4), mpllb: words(MPLLB, 11) },
    reversed,
  };
  log.say(describeWords(pll.words));
  return pll;
}

/** The transmitters' levels, of each of the four: before the edge, the swing, and after it. */
export type Levels = readonly (readonly [number, number, number])[];
/** Linux's for TMDS, where the card's BIOS says nothing else: _mtl_c20_trans_hdmi's first, display/intel_ddi_buf_trans.c:1095. */
export const DEFAULT_LEVELS: Levels = [
  [0, 48, 0],
  [0, 48, 0],
  [0, 48, 0],
  [0, 48, 0],
];
/** Where transmitter `n`'s are: PHY_CX0_VDROVRD_CTL, display/intel_cx0_phy_regs.h:272. */
const levelAt = (n: number): [Lane, number] => {
  const lane = (n >> 1) as Lane;
  return [lane, LEVELS + (lane ^ (n & 1)) * 0x10];
};

/** Those the firmware set, which are this card's own (Linux has them from its BIOS's tables); null if it set none. */
export async function readLevels(
  card: Card,
  port: PortName,
): Promise<Levels | null> {
  const bus = new Bus(card, port);
  bus.begin();
  const on = LANES.map((l) => bus.read(l, OVERRIDE));
  const levels = [0, 1, 2, 3].map((n) => {
    const [lane, at] = levelAt(n);
    return [0, 1, 2].map((i) => bus.read(lane, at + i) & 0x3f) as [
      number,
      number,
      number,
    ];
  });
  const set = on.every((v) => (v & 5) === 5) && levels.every((l) => l[1] >= 16);
  card.log.say(
    `PHY levels ${levels.map((l) => l.join("/")).join(" ")}, d71 ${on.map((v) => v.toString(16)).join(" ")}${set ? "" : ": not the firmware's"}`,
  );
  return set ? levels : null;
}

// What follows writes the PHY: mode.ts's alone, behind arc.modes=on.

export async function writePhy(
  card: Card,
  port: PortName,
  lane: 0 | 1,
  address: number,
  value: number,
  committed: boolean,
): Promise<void> {
  const bus = new Bus(card, port);
  bus.begin();
  card.log.say(
    `PHY lane ${lane} ${address.toString(16)} > ${value.toString(16)}`,
  );
  bus.write(lane, address, value, committed);
}

// PORT_BUF_CTL1's, 2's and 3's, and PORT_CLOCK_CTL's.
const PHY_READY = 1 << 24; // XELPDP_PORT_BUF_SOC_PHY_READY
const REVERSED = 1 << 16;
const PIPE_RESET = 0xc0000000; // lanes 0's and 1's
const IN_RESET = 0x30000000; // XELPDP_LANE_PHY_CURRENT_STATUS
const POWERDOWN_UPDATE = 0x03000000;
const POWERDOWN_STATES = 0x00ff0000;
/** XELPDP_P2_STATE_READY (and _RESET), XELPDP_P4PG_STATE_DISABLE. */
const P2 = 2;
const P4_GATED = 0xc;
const pllRequest = (lane: Lane): number => 2 ** (31 - 4 * lane);
const pllAck = (lane: Lane): number => 2 ** (30 - 4 * lane);
const refRequest = (lane: Lane): number => 2 ** (29 - 4 * lane);
const refAck = (lane: Lane): number => 2 ** (28 - 4 * lane);
const ofBoth = (f: (lane: Lane) => number): number => f(0) + f(1);
const CLOCK_SELECT = 0xf000;
const MAX_PCLK = 0x8000;
const UNGATED = 1 << 10; // XELPDP_FORWARD_CLOCK_UNGATE
const LANE1_CLOCK = 1 << 8; // XELPDP_LANE1_PHY_CLOCK_SELECT
const SPREAD = 3; // XELPDP_SSC_ENABLE_PLLA, _PLLB

/** intel_cx0_powerdown_change_sequence (:2980), both lanes. */
async function powerdown(
  card: Card,
  port: PortName,
  state: number,
  anyway = false,
): Promise<void> {
  const { regs } = card;
  const i = portIndex(port);
  const ctl2 = PORT_BUF_CTL2[i]!;
  regs.modify(ctl2, POWERDOWN_STATES, state * 0x110000);
  for (const lane of LANES)
    await waitFor(card, anyway, PORT_M2P_MSGBUS_CTL[lane][i]!, PENDING, 0, 1);
  regs.modify(ctl2, 0, POWERDOWN_UPDATE);
  await waitFor(card, anyway, ctl2, POWERDOWN_UPDATE, 0, 2);
}

/** The PLL off (intel_cx0pll_disable, :3493), and on with those words (intel_cx0pll_enable, :3171). */
export async function stopPll(card: Card, port: PortName): Promise<void> {
  const { regs } = card;
  const i = portIndex(port);
  const clock = PORT_CLOCK_CTL[i]!;
  new Bus(card, port).begin();
  await powerdown(card, port, P4_GATED);
  regs.modify(clock, ofBoth(pllRequest) + ofBoth(refRequest), 0);
  regs.write(DDI_CLK_VALFREQ[i]!, 0);
  // (Linux: 20 µs.)
  await regs.wait(clock, ofBoth(pllAck) + ofBoth(refAck), 0, 0.1);
  regs.modify(clock, CLOCK_SELECT, 0);
  regs.modify(clock, UNGATED, 0);
}

/** intel_cx0_phy_lane_reset (:3054) */
async function resetLanes(
  card: Card,
  port: PortName,
  clocked: Lane,
  anyway: boolean,
): Promise<void> {
  const { regs } = card;
  const i = portIndex(port);
  const ctl2 = PORT_BUF_CTL2[i]!;
  const clock = PORT_CLOCK_CTL[i]!;
  await waitFor(card, anyway, PORT_BUF_CTL1[i]!, PHY_READY, PHY_READY, 0.1);
  regs.modify(ctl2, 0, PIPE_RESET);
  // (Linux: 10 µs, and the reference clock's, too.)
  await waitFor(card, anyway, ctl2, IN_RESET, IN_RESET, 0.1);
  regs.modify(clock, ofBoth(refRequest), refRequest(clocked));
  await waitFor(card, anyway, clock, ofBoth(refAck), refAck(clocked), 0.1);
  await powerdown(card, port, P2, anyway);
  // intel_cx0_setup_powerdown: P2 is ready, P0 active, no delay between lanes.
  regs.modify(ctl2, 0xf0, P2 * 16);
  regs.modify(PORT_BUF_CTL3[i]!, 0xff0f, 0);
  regs.modify(ctl2, PIPE_RESET, 0);
  await waitFor(card, anyway, ctl2, IN_RESET, 0, 15);
}

/** The PLL on with `words`; `anyway`: as waitFor() has it, and what the PHY was given isn't read back. */
export async function startPll(
  card: Card,
  port: PortName,
  kHz: number,
  words: PllWords,
  reversed: boolean,
  anyway = false,
): Promise<void> {
  const { regs, log } = card;
  const i = portIndex(port);
  const clock = PORT_CLOCK_CTL[i]!;
  const lane: Lane = reversed ? 1 : 0;
  const bus = new Bus(card, port);
  bus.begin();
  log.say(`the PLL at ${kHz} kHz: ${describeWords(words)}`);
  // 1. The clocks' muxes (intel_program_port_clock_ctl, :2933); no spread spectrum.
  regs.modify(PORT_BUF_CTL1[i]!, REVERSED, reversed ? REVERSED : 0);
  regs.modify(
    clock,
    LANE1_CLOCK + UNGATED + CLOCK_SELECT + SPREAD,
    (reversed ? LANE1_CLOCK : 0) + UNGATED + MAX_PCLK,
  );
  // 2, 3. Out of reset, and ready.
  await resetLanes(card, port, lane, anyway);
  await powerdown(card, port, P2, anyway);
  // 5. intel_c20_pll_program (:2828): the context that isn't in use is written, and put in use.
  const b = bus.read(0, SERDES_RATE) & CONTEXT;
  const into = 1 - b;
  log.say(`PHY context ${into === 1 ? "B" : "A"} is written`);
  const store = (at: readonly number[], w: readonly number[]): void =>
    w.forEach((v, n) => bus.store(at[into]! - n, v));
  store(TX, words.tx);
  store(CMN, words.cmn);
  store(MPLLB, words.mpllb);
  // (Linux goes by its messages having been answered. It costs little to look.)
  const back = anyway
    ? []
    : ([
        [TX, words.tx],
        [CMN, words.cmn],
        [MPLLB, words.mpllb],
      ] as const);
  for (const [at, w] of back)
    w.forEach((v, n) => {
      const is = bus.load(at[into]! - n);
      if (is !== v)
        throw new ArcError(
          `the PHY's ${(at[into]! - n).toString(16)} reads ${is.toString(16)}, not ${v.toString(16)}`,
        );
    });
  bus.modify(LANES, CUSTOM_WIDTH, 3, 0);
  bus.modify(LANES, SERDES_RATE, NOT_TMDS, 0);
  bus.modify(LANES, HDMI_RATE, 3, 0);
  bus.modify(LANES, SERDES_RATE, CONTEXT, into);
  // 6. All four transmitters (intel_cx0_program_phy_lane, :3108).
  bus.modify(LANES, 0x402, 1 << 6, 0);
  bus.modify(LANES, 0x602, 1 << 6, 0);
  // 8 to 10.
  regs.write(DDI_CLK_VALFREQ[i]!, kHz);
  regs.modify(clock, ofBoth(pllRequest), pllRequest(lane));
  // (Linux: 3200 µs.)
  await waitFor(card, anyway, clock, ofBoth(pllAck), pllAck(lane), 4);
}

/** The transmitters' levels for TMDS (intel_cx0_phy_set_signal_levels, :479): `levels`, or Linux's (swing 48, no emphasis). */
export async function setLevels(
  card: Card,
  port: PortName,
  levels: Levels = DEFAULT_LEVELS,
): Promise<void> {
  const bus = new Bus(card, port);
  bus.begin();
  levels.forEach((l, n) => {
    const [lane, at] = levelAt(n);
    l.forEach((v, k) => bus.modify([lane], at + k, 0x3f, v));
  });
  bus.modify(LANES, OVERRIDE, 0, 5);
}
