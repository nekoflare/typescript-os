// The main GT, before its engines: waking it, what its fuses say, steering,
// and its workarounds. The media GT isn't touched (Linux runs without it,
// too: xe/xe_pci.c:926).
import { invalidateDirectly } from "./cache";
import { hex8 } from "./log";
import { steerBy } from "./registers";
import {
  CCCHKNREG1,
  COMPUTE_DSS,
  FORCEWAKE_ACK_GT_MTL,
  FORCEWAKE_ACK_RENDER,
  FORCEWAKE_GT,
  FORCEWAKE_RENDER,
  FUSE2,
  GDRST,
  GEOMETRY_DSS,
  GRDOM_FULL,
  GRDOM_GUC,
  L3SQCREG2,
  L3SQCREG3,
  LSC_CHICKEN_BIT_0_UDW,
  LSN_VC_REG2,
  MIRROR_FUSE3,
  RPM_CONFIG0,
  SLEEP,
  STATELESS_COMPRESSION_CTRL,
  WAKE,
  XEHP_FUSE4,
  XEHP_L3SQCREG5,
  XELP_EU_ENABLE,
} from "./regs";
import type { Reg } from "./regs";
import { ArcError } from "./types";
import type { Card, Registers, Topology } from "./types";

/** How long a domain may take to wake: xe/xe_force_wake.c:17. */
const WAKE_MS = 50;
const DOMAINS = [
  { name: "gt", request: FORCEWAKE_GT, ack: FORCEWAKE_ACK_GT_MTL },
  { name: "render", request: FORCEWAKE_RENDER, ack: FORCEWAKE_ACK_RENDER },
] as const;

/**
 * Step `wake`: forcewake, GT then Render, each acknowledged within 50 ms
 * (all ones is a failure), and held until giveUp() or release(): nothing
 * sleeps under us, at the cost of some idle power. From then on the GGTT's
 * TLB can be told (cache.ts invalidateDirectly), which this sets.
 */
export async function wake(card: Card): Promise<void> {
  const { regs, log, ggtt } = card;
  // What the firmware left awake (bit 0 is who asks as an operating system).
  for (const d of DOMAINS) {
    regs.read(d.request);
    regs.read(d.ack);
  }
  try {
    for (const d of DOMAINS) {
      regs.write(d.request, WAKE);
      const ack = await regs.wait(d.ack, 1, 1, WAKE_MS);
      if (ack === 0xffffffff)
        throw new ArcError(`${d.ack.name} reads as all ones`);
      regs.held.add(d.name);
    }
  } catch (e) {
    if (!regs.gone) release(regs);
    throw e;
  }
  ggtt.invalidate = () => invalidateDirectly(card);
  log.say("the GT and its render domain are awake, and stay so");
}

/** Both domains may sleep again; doesn't wait. */
export function release(regs: Registers): void {
  regs.held.clear();
  // Render first, as it's inside the other.
  regs.write(FORCEWAKE_RENDER, SLEEP);
  regs.write(FORCEWAKE_GT, SLEEP);
}

const ones = (v: number): number => {
  let n = 0;
  for (let x = v >>> 0; x !== 0; x &= x - 1) n++;
  return n;
};
/** The lowest bit that's set, of words one after another; -1: none is. */
function first(words: Uint32Array): number {
  for (let i = 0; i < words.length; i++)
    if (words[i] !== 0) return i * 32 + 31 - Math.clz32(words[i] & -words[i]);
  return -1;
}
const count = (words: Uint32Array): number =>
  words.reduce((n, w) => n + ones(w), 0);

/** The crystal, by RPM_CONFIG0's 5:3 (xe/xe_gt_clock.c:23). */
const CRYSTAL = [24000000, 19200000, 38400000, 25000000];

/** Step `fuses`: throws unless it's a card as it's sold (FUSE2 bit 2), with cores and L3 nodes. Steered registers are read by them from then on. */
export function readTopology(card: Card): Topology {
  const { regs, log } = card;
  if ((regs.read(FUSE2) & (1 << 2)) === 0)
    throw new ArcError("it isn't a card as it's sold (FUSE2)");
  // xe/xe_gt_topology.c:211
  const geometry = Uint32Array.from(GEOMETRY_DSS, (r) => regs.read(r));
  const compute = Uint32Array.from(COMPUTE_DSS, (r) => regs.read(r));
  const eus = regs.read(XELP_EU_ENABLE);
  const l3 = regs.read(MIRROR_FUSE3);
  const nodes = l3 >>> 16;
  const banks = (l3 >>> 4) & 0xf;
  const ccs = (regs.read(XEHP_FUSE4) >>> 16) & 0xf;
  const clock = regs.read(RPM_CONFIG0);
  const crystal = CRYSTAL[(clock >>> 3) & 7];
  const t: Topology = {
    geometry,
    compute,
    eus,
    nodes,
    banks,
    ccs,
    // How far it's divided: 3 less 2:1.
    clockHz:
      crystal === undefined
        ? 0
        : Math.floor(crystal / 2 ** (3 - ((clock >>> 1) & 3))),
  };
  log.say(
    `${count(geometry)} cores draw, ${count(compute)} compute, ${ones(eus)} EUs in each; L3 ${ones(nodes)} nodes of ${ones(banks)} banks; compute engines ${ccs.toString(2).padStart(4, "0")}; timestamps at ${t.clockHz / 1e6} MHz`,
  );
  if (count(geometry) === 0 || count(compute) === 0 || eus === 0)
    throw new ArcError("no cores");
  if (nodes === 0 || banks === 0) throw new ArcError("no L3");
  if (t.clockHz === 0) throw new ArcError("a crystal that isn't known");
  steerBy(regs, t);
  return t;
}

/** Ranges of steered registers, by whose copies there are: xe/xe_gt_mcr.c:115 and 206 to 280, in the order it looks (xe_gt_types.h, enum xe_steering_type). */
const STEERING: readonly {
  readonly of: "bank" | "node" | "core" | "memory" | "any";
  readonly ranges: readonly (readonly [number, number])[];
}[] = [
  { of: "bank", ranges: [[0xb100, 0xb3ff]] },
  {
    of: "node",
    ranges: [
      [0xb000, 0xb0ff],
      [0xd880, 0xd8ff],
    ],
  },
  {
    of: "core",
    ranges: [
      [0x5200, 0x52ff],
      [0x5500, 0x7fff],
      [0x8140, 0x815f],
      [0x94d0, 0x955f],
      [0x9680, 0x96ff],
      [0xd800, 0xd87f],
      [0xdc00, 0xdcff],
      [0xde00, 0xe8ff],
      [0xe980, 0xe9ff],
      [0x13000, 0x133ff],
    ],
  },
  {
    of: "memory",
    ranges: [
      [0xb00, 0xbff],
      [0x1000, 0x1fff],
    ],
  },
  {
    of: "any",
    ranges: [
      [0x4000, 0x4aff],
      [0x8700, 0x887f],
      [0xc800, 0xcfff],
      [0xdd00, 0xddff],
      [0xe900, 0xe97f],
      [0xf000, 0xffff],
      [0x13400, 0x135ff],
    ],
  },
];
/** Cores to a group, while GuC's table hasn't said it (xe/xe_gt_mcr.c:407). */
const CORES_A_GROUP = 4;

/**
 * The copy of a steered register that's sure to be there: xe/xe_gt_mcr.c's
 * tables for 20.01, looked through in its order. Four cores to a group,
 * until GuC's table says it (`t.coresAGroup`). Null: it isn't in any, or its
 * copies are known only by the fuses, which haven't been read (`t` null).
 */
export function steeringOf(
  t: Topology | null,
  r: Reg,
  coresAGroup = t?.coresAGroup ?? CORES_A_GROUP,
): { group: number; instance: number } | null {
  const of = STEERING.find((s) =>
    s.ranges.some(([from, to]) => r.at >= from && r.at <= to),
  )?.of;
  if (of === undefined) return null;
  if (of === "any") return { group: 0, instance: 0 };
  if (t === null) return null;
  if (of === "core") {
    // The first that's there of either kind (init_steering_dss).
    const g = first(t.geometry);
    const c = first(t.compute);
    const core = g < 0 ? c : c < 0 ? g : Math.min(g, c);
    return {
      group: Math.floor(core / coresAGroup),
      instance: core % coresAGroup,
    };
  }
  const node = first(Uint32Array.of(t.nodes));
  if (of === "bank")
    return { group: node, instance: first(Uint32Array.of(t.banks)) };
  return { group: node >> 1, instance: node & 1 };
}

/** Of GuC's table of the hardware (hwconfig): how many slices there might be, and cores in all (xe/xe_gt_mcr.c:387). */
const MAX_SLICES = 1;
const MAX_CORES = 70;

/** How many cores are to a group, for steering, by GuC's table (guc.ts tableEntries; xe/xe_gt_mcr.c dss_per_group); null: it doesn't say. */
export function coresAGroup(
  table: ReadonlyMap<number, readonly number[]>,
): number | null {
  const slices = table.get(MAX_SLICES)?.[0] ?? 0;
  const cores = table.get(MAX_CORES)?.[0] ?? 0;
  const n = slices === 0 ? 0 : Math.ceil(cores / slices);
  // (An instance is 0 to 15.)
  return n >= 1 && n <= 16 ? n : null;
}

/** What's set, of which register, and Linux's name for why. */
type Workaround = {
  readonly why: string;
  readonly reg: Reg;
  readonly clear: number;
  readonly set: number;
};
const GT_WORKAROUNDS: readonly Workaround[] = [
  // xe/xe_wa.c:255, gt_was. The five weights of LSN_VC_REG2 are 1.
  { why: "16025250150", reg: LSN_VC_REG2, clear: 0xfffff000, set: 0x11111000 },
  {
    why: "16025250150",
    reg: LSC_CHICKEN_BIT_0_UDW,
    clear: 0,
    set: 1 << 8,
  },
  // xe/xe_tuning.c:35, gt_tunings.
  { why: "L3 cache", reg: XEHP_L3SQCREG5, clear: 0x3ff, set: 0x7f },
  {
    why: "compression overfetch",
    reg: CCCHKNREG1,
    clear: 1 << 18,
    set: 1 << 23,
  },
  {
    why: "partial write overfetch",
    reg: L3SQCREG3,
    clear: 0,
    set: 1 << 28,
  },
  {
    why: "L2 overfetch of what's compressible",
    reg: L3SQCREG2,
    clear: 0,
    set: 1 << 20,
  },
  {
    why: "no format for stateless compression",
    reg: STATELESS_COMPRESSION_CTRL,
    clear: 0xf,
    set: 0,
  },
];

/**
 * Step `workarounds`: xe/xe_wa.c's gt_was and xe/xe_tuning.c's gt_tunings
 * for 20.01, each read back at a copy that's there. One that doesn't stay is
 * logged (Linux doesn't look); if none does, writes don't arrive, and that
 * throws.
 */
export function gtWorkarounds(card: Card): void {
  const { regs, log } = card;
  let stayed = 0;
  for (const { why, reg, clear, set } of GT_WORKAROUNDS) {
    log.say(`${why}:`);
    regs.modify(reg, clear, set);
    const now = regs.quietly(() => regs.read(reg));
    if (((now & (clear | set)) ^ set) >>> 0 === 0) stayed++;
    else log.say(`it didn't stay: ${reg.name} is ${hex8(now)}`);
  }
  if (stayed === 0) throw new ArcError("nothing that's written stays");
  log.say(`${stayed} of ${GT_WORKAROUNDS.length} are as they should be`);
}

/**
 * The end of the engines, for this boot: GDRST's whole GT, 10 ms at most,
 * without waiting otherwise, so that remove() and a power down can. All that
 * runs on the GT is over then, GuC too; nothing is set up again, as in this
 * version what's lost stays lost. The display goes on. False if it can't be
 * known to be over: what the card might write stays taken then. Never throws.
 */
export function endGt(regs: Registers): boolean {
  // Before `wake` nothing of ours runs there.
  if (!regs.held.has("gt")) return !regs.gone;
  try {
    // (One that doesn't end, this or GuC's alone, isn't begun again.)
    regs.spin(GDRST, GRDOM_FULL + GRDOM_GUC, 0, 5000);
    regs.write(GDRST, GRDOM_FULL);
    regs.spin(GDRST, GRDOM_FULL, 0, 5000);
    return true;
  } catch {
    return false;
  }
}
