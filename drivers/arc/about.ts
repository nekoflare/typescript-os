// What the card is and what's measured of it, for people (@/hw/facts: GPU
// Info shows it). Each fact is what a register, a fuse, GuC's table of the
// hardware or its firmware's file says, or is counted from that; what isn't
// known yet is left out, so there are more of them the further the driver
// goes (arc=). Only plain reads, at any time.
import { timeNow } from "jsos:intrinsics";
import type { Fact, Sensor } from "@/hw/facts";
import { tableEntries } from "./guc/guc";
import type { GucFile } from "./guc/file";
import { describeIp, memorySize } from "./look";
import type { Gpu } from "./queue";
import {
  BMG_PACKAGE_TEMPERATURE,
  BMG_VRAM_TEMPERATURE,
  BMG_VRAM_TEMPERATURE_N,
  MTL_MIRROR_TARGET_WP1,
  MTL_RP_STATE_CAP,
  SG_TILE_ADDR_RANGE,
} from "./regs";
import type { Card, Facts, Registers, Topology } from "./types";

/** What the driver has found and made so far. */
export type Known = {
  readonly regs: Registers;
  readonly alive: Pick<Facts, "graphics" | "media" | "displayIp"> | null;
  readonly bar2: { readonly size: number } | null;
  readonly card: Card | null;
  readonly table: Uint8Array | null;
  readonly file: GucFile | null;
  readonly gpu: Gpu | null;
};

/** Numbers of entries of GuC's table (Mesa's src/intel/dev/intel_hwconfig_types.h). */
const MEMORY_TYPE = 11;
const THREADS = 15;
const RAY_STACKS = 46;
const L3_BANK_KB = 64;
const PIXELS_A_SLICE = 66;
const LOCAL_KB = 73;
/** What a type of memory is called, and how wide one of its channels is; not known: 0. */
const MEMORY: readonly (readonly [string, number])[] = [
  ["LPDDR4", 0],
  ["LPDDR5", 0],
  ["HBM2", 0],
  ["HBM2e", 0],
  // Each chip has two channels of 16 bits (JESD250).
  ["GDDR6", 16],
];

const ones = (v: number): number => {
  let n = 0;
  for (let x = v >>> 0; x !== 0; x &= x - 1) n++;
  return n;
};
/** Of the GT's clocks: 50/3 MHz each (look.ts mhz). */
const hz = (raw: number): number => (raw * 50e6) / 3;

/** Which cores there are, whatever they do. */
function coresOf(t: Topology): number[] {
  const all: number[] = [];
  for (let i = 0; i < t.geometry.length * 32; i++)
    if ((((t.geometry[i >>> 5] | t.compute[i >>> 5]) >>> (i & 31)) & 1) === 1)
      all.push(i);
  return all;
}

export function factsOf(k: Known): Fact[] {
  const { regs, alive, bar2, card, file } = k;
  const out: Fact[] = [];
  const add = (
    name: string,
    value: string | number | undefined,
    unit?: Fact["unit"],
  ): void => {
    if (value !== undefined && value !== 0) out.push({ name, value, unit });
  };
  const table = k.table === null ? null : tableEntries(k.table);
  const said = (n: number): number => table?.get(n)?.[0] ?? 0;

  // (The driver is for this one alone, and has seen to that: isAlive.)
  if (alive !== null) add("Architecture", "Xe2 (Battlemage)");
  const t = card?.topology ?? null;
  if (t !== null) {
    const cores = coresOf(t);
    add("Xe-Cores", cores.length);
    add("Vector Engines", cores.length * ones(t.eus));
    const slices =
      t.coresAGroup === undefined
        ? 0
        : new Set(cores.map((c) => Math.floor(c / t.coresAGroup!))).size;
    add("Render Slices", slices);
    // Each core has a unit of its own, and so the table a number of stacks for each.
    if (said(RAY_STACKS) > 0) add("Ray Tracing Units", cores.length);
    add("ROPs", slices * said(PIXELS_A_SLICE));
    // (Its registers call it L3.)
    const banks = ones(t.nodes) * ones(t.banks);
    add("L2 Cache", banks * said(L3_BANK_KB) * 1024, "B");
  }

  const memory = memorySize(regs.read(SG_TILE_ADDR_RANGE));
  add("Memory Size", memory, "B");
  const [type, width] =
    table?.has(MEMORY_TYPE) === true ? (MEMORY[said(MEMORY_TYPE)] ?? []) : [];
  add("Memory Type", type);
  // Each channel has a thermometer; 0: there's no such channel, or it doesn't
  // say. One that's missed shows, as each has a power of two of the memory:
  // then nothing's known of the width.
  const channels = BMG_VRAM_TEMPERATURE_N.filter((r) => regs.read(r) !== 0);
  if (Number.isInteger(Math.log2(memory / channels.length)))
    add("Bus Width", channels.length * (width ?? 0), "bit");
  if (memory > 0 && bar2 !== null)
    add("Resizable BAR", bar2.size >= memory ? "On" : "Off");
  if (file !== null) add("Firmware", `GuC ${file.version.join(".")}`);

  if (alive !== null) {
    add("Graphics IP", describeIp(alive.graphics));
    add("Media IP", describeIp(alive.media));
    add("Display IP", describeIp(alive.displayIp));
  }
  add("Threads per vector engine", said(THREADS));
  add("Local memory per core", said(LOCAL_KB) * 1024, "B");
  add("Ray stacks per core", said(RAY_STACKS));
  add("Timestamp clock", t?.clockHz, "Hz");
  return out;
}

/** The load is the mean since it was last asked for; after longer than this (ms) it isn't said, but begins anew. */
const LOAD_MS = 5000;

/** `sensorsOf` of one card: it remembers what the engines had worked when it was last asked. */
export function makeSensors(): (k: Known) => Sensor[] {
  let last: { at: number; ticks: ReadonlyMap<unknown, number> } | null = null;

  /** Of the engine that had the most to do, in percent. */
  const load = (g: Gpu): number | null => {
    const now = timeNow();
    const ticks = new Map<unknown, number>(g.worked());
    const was = last;
    last = { at: now, ticks };
    const second = g.card.topology?.clockHz ?? 0;
    if (was === null || now - was.at > LOAD_MS || now <= was.at || second === 0)
      return null;
    const all = ((now - was.at) / 1000) * second;
    const most = Math.max(
      0,
      ...[...ticks].map(([e, n]) => n - (was.ticks.get(e) ?? 0)),
    );
    return Math.min(100, (most / all) * 100);
  };

  return ({ regs, card, gpu }) => {
    const clock = regs.read(MTL_MIRROR_TARGET_WP1) & 0x1ff;
    const highest = regs.read(MTL_RP_STATE_CAP) & 0x1ff;
    const out: Sensor[] = [
      // (0: it's asleep.)
      { name: "GPU Clock", unit: "Hz", value: hz(clock), most: hz(highest) },
    ];
    if (gpu !== null && gpu.lost === null)
      out.push({ name: "GPU Load", unit: "%", value: load(gpu), most: 100 });
    out.push(
      {
        name: "GPU Temperature",
        unit: "°C",
        value: regs.read(BMG_PACKAGE_TEMPERATURE) & 0xff,
      },
      {
        name: "Memory Temperature",
        unit: "°C",
        value: regs.read(BMG_VRAM_TEMPERATURE) & 0xff,
      },
    );
    if (card !== null)
      out.push({
        name: "Memory Used",
        unit: "B",
        value: card.vram.limit - card.vram.free,
        most: card.facts.vram,
      });
    return out;
  };
}
