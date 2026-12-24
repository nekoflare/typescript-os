// What caches what: the page attribute table (PAT) and MOCS, which say what
// an index of theirs means; where compression's state is; and the L2 that,
// from step `l2` on, is between the CPU and video memory.
import {
  GLOBAL_MOCS,
  PAT_ATS,
  PAT_INDEX,
  PAT_PTA,
  PVC_GUC_TLB_INV_DESC0,
  PVC_GUC_TLB_INV_DESC1,
  VF_CAP_REG,
  XE2_FLAT_CCS_BASE_RANGE_LOWER,
  XE2_FLAT_CCS_BASE_RANGE_UPPER,
  XE2_GAMREQSTRM_CTRL,
  XE2_GLOBAL_INVAL,
  XEHPC_L3CLOS_MASK3,
} from "./regs";
import type { Reg } from "./regs";
import { ArcError } from "./types";
import type { Card } from "./types";
import { ccsSize } from "./vram";

/** PAT's indices, as xe/xe_pat.c's xe2_pat_table has them. */
export const PAT_CACHED = 2;
export const PAT_UNCACHED = 3;
/** Uncached, and what's compressed is read as it was: how video memory that programs may have compressed is copied from. */
export const PAT_UNCACHED_COMPRESSED = 12;
/** Those programs may bind with: 0 to 27, but not 16 to 19. */
export const patAllowed = (index: number): boolean =>
  Number.isInteger(index) &&
  index >= 0 &&
  index < 28 &&
  !(index >= 16 && index < 20);
/** MOCS's: uncached, and written back. */
export const MOCS_UNCACHED = 3;
export const MOCS_CACHED = 4;

// An entry of PAT's (xe/xe_pat.c:30): 10 isn't promoted, 9 compressed, 7:6
// the L3's class, 5:4 what the L3 does (0 write-back, 1 the same, flushed for
// the display, 3 uncached), 3:2 what the L4 does (0 write-back, 1
// write-through, 3 uncached), 1:0 coherent with the CPU (2 one way, 3 both).
const PAT_COMPRESSED = 0x200;
/** xe/xe_pat.c:155, xe2_pat_table. 16 to 19 are reserved, and 28 to 31 not there (Wa_16023588340 has their class of the L3). */
// prettier-ignore
const PAT: readonly number[] = [
  0x00c, 0x00e, 0x00f, 0x03c, 0x032, 0x03e, 0x41c, 0x033,
  0x030, 0x20c, 0x230, 0x61c, 0x23c, 0x000, 0x200, 0x614,
  0x000, 0x000, 0x000, 0x000, 0x04c, 0x24c, 0x04e, 0x04f,
  0x08c, 0x28c, 0x08e, 0x08f,
];
/** xe/xe_pat.c:226: for PCIe's address translation, and for page tables. */
const PAT_FOR_ATS = 0x00f;
const PAT_FOR_TABLES = 0x00c;
/** What PAT_ATS keeps of what's written: how it's coherent, and not what the L4 does. The real card reads 0x3 after Linux's 0xf. */
const PAT_ATS_KEEPS = 0x003;
/** Whether the machine's memory, which its CPUs cache, may be mapped with it: it's coherent with them (as Linux wants of a program's own memory: xe/xe_vm.c:3732), and not compressed, whose state only video memory has. */
export const patCoherent = (index: number): boolean =>
  patAllowed(index) &&
  (PAT[index]! & 2) !== 0 &&
  (PAT[index]! & PAT_COMPRESSED) === 0;

/** xe/xe_mocs.c:522, xe2_mocs_table: 0 as PAT says, 1 L3 only, 2 L4 only, 3 uncached, 4 both. Those that aren't in it are as 4 is. */
const MOCS: readonly number[] = [0x00c, 0x10c, 0x130, 0x13c, 0x100];

const hex = (n: number): string => `0x${n.toString(16)}`;

/** Step `pat`: PAT's 28 entries, its two others, and MOCS's 16, read back. Before GuC is first loaded, as its own reads go by MOCS. */
export function programCaches(card: Card): void {
  const { regs, log } = card;
  const all: [Reg, number][] = [
    ...PAT_INDEX.map((r, i): [Reg, number] => [r, PAT[i]!]),
    [PAT_ATS, PAT_FOR_ATS],
    [PAT_PTA, PAT_FOR_TABLES],
    ...GLOBAL_MOCS.map((r, i): [Reg, number] => [
      r,
      MOCS[i] ?? MOCS[MOCS_CACHED]!,
    ]),
  ];
  for (const [r, value] of all) regs.write(r, value);
  const wrong: string[] = [];
  for (const [r, value] of all) {
    const is = regs.read(r);
    const kept = r === PAT_ATS ? PAT_ATS_KEEPS : 0xffffffff;
    if (((is ^ value) & kept) !== 0)
      wrong.push(`${r.name} ${hex(is)}, not ${hex(value)}`);
  }
  if (wrong.length > 0)
    throw new ArcError(
      `${wrong.length} of ${all.length} don't read back: ${wrong.slice(0, 4).join("; ")}`,
    );
  card.ggtt.patReady = true;
  log.say(`${all.length} entries of PAT and MOCS read back as written`);
}

/**
 * Step `ccs`: where compression's state begins. What the registers say, times
 * the number of L3 nodes, and rounded DOWN to 2 MiB: rounded up, it would be
 * given out. Throws unless base + size / 512 is at most GSMBASE; lowers
 * vram.limit if it has to.
 */
export function readCcsBase(card: Card): number {
  const { regs, facts, topology, vram, log } = card;
  if (topology === null) throw new Error("arc: ccs before fuses");
  let nodes = 0;
  for (let n = topology.nodes; n !== 0; n >>>= 1) nodes += n & 1;
  const lower = regs.read(XE2_FLAT_CCS_BASE_RANGE_LOWER);
  const upper = regs.read(XE2_FLAT_CCS_BASE_RANGE_UPPER);
  const base = ((upper & 0xff) * 2 ** 32 + ((lower & ~63) >>> 0)) * nodes;
  const end = base + ccsSize(facts.vram);
  log.say(
    `compression's state: ${nodes} nodes, ${hex(base)} to ${hex(end)}; GSMBASE ${hex(facts.gsm)}, the driver's end ${hex(vram.limit)}`,
  );
  // Programs' compressed memory needs it, and every card has it on (Linux
  // goes on without: xe/xe_device.c:852).
  if ((lower & 1) === 0) throw new ArcError("compression is off");
  if (!(base > 0 && end <= facts.gsm))
    throw new ArcError(
      `compression's state can't be at ${hex(base)}: GSMBASE is ${hex(facts.gsm)}`,
    );
  const rounded = Math.floor(base / 2 ** 21) * 2 ** 21;
  if (rounded < vram.limit) vram.lower(rounded);
  return rounded;
}

/** Of each card that hostL2 was begun for: how many flushes didn't end in time, and whether the log says so. */
const l2 = new WeakMap<Card, { late: number; said: boolean }>();

/**
 * Step `l2` (Wa_16023588340, xe/xe_gt.c:108): from here on what the CPU
 * writes to video memory may stay in the L2, which the display doesn't see.
 * So whatever's shown and written by the CPU needs flushL2 after: fb.c's
 * drawing (the adapter's flush()), a surface before it's flipped to, the
 * pointer's image before CURBASE, the panic screen (Display.panicWrites).
 */
export function hostL2(card: Card): void {
  const { regs, log } = card;
  // Before the first write: if the step fails half way, flushes are needed
  // all the same.
  l2.set(card, { late: 0, said: false });
  const bit = 1 << 6; // CG_DIS_CNTLBUS
  regs.modify(XE2_GAMREQSTRM_CTRL, 0, bit);
  regs.write(XEHPC_L3CLOS_MASK3, 0xf);
  const ctrl = regs.read(XE2_GAMREQSTRM_CTRL);
  const mask = regs.read(XEHPC_L3CLOS_MASK3);
  if ((ctrl & bit) === 0)
    throw new ArcError(`the L2 isn't set up: ${hex(ctrl)} without bit 6`);
  // (Linux only writes it, so whether it can be read is nobody's word.)
  if ((mask & 0xf) !== 0xf)
    log.say(`${XEHPC_L3CLOS_MASK3.name} reads ${hex(mask)}, not 0xf`);
  flushL2(card);
  if (l2.get(card)!.late > 0)
    throw new ArcError("the L2 isn't written back within 1 ms");
}
/** Whether hostL2 was done. */
export function l2On(card: Card): boolean {
  return l2.has(card);
}
/**
 * What the CPU wrote is in video memory (post()), XE2_GLOBAL_INVAL = 1, and
 * 1 ms at most until it's 0. Nothing before hostL2, nor once the GT may
 * sleep. It never throws, as it's called by whoever draws. One that doesn't
 * end in time is told once, and the next is tried all the same, as Linux does
 * (xe/xe_device.c:1279): without them old spots would stay for good.
 */
export function flushL2(card: Card): void {
  const state = l2.get(card);
  const { regs, log } = card;
  if (state === undefined) return;
  if (regs.gone || !regs.held.has("gt")) return;
  try {
    regs.quietly(() => {
      regs.post();
      regs.write(XE2_GLOBAL_INVAL, 1);
      regs.spin(XE2_GLOBAL_INVAL, 1, 0, 1000);
    });
  } catch (e) {
    state.late++;
    if (state.said) return;
    state.said = true;
    log.say(
      `the L2 wasn't written back in time, and the picture may have old spots: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** The GGTT's TLB, told by registers (xe/xe_guc_tlb_inval.c:80): VF_CAP_REG read, DESC1, then DESC0. For before GuC hears; there's no word when it's done. */
export async function invalidateDirectly(card: Card): Promise<void> {
  const { regs } = card;
  regs.quietly(() => {
    regs.read(VF_CAP_REG);
    regs.write(PVC_GUC_TLB_INV_DESC1, 0x40);
    regs.write(PVC_GUC_TLB_INV_DESC0, 1);
  });
}
