// `arc=look`: what plain reads say of the card. Nothing here writes, to
// registers or to configuration space (so not dev.pciEnable() either: a card
// whose memory isn't decoded is one this stops at).
import type { Device } from "@/hw/device";
import { hex, mapPhysRegister } from "@/hw/io";
import { bridgesAbove } from "@/hw/pci/bridges";
import {
  CAP_MSI,
  COMMAND_BUS_MASTER,
  COMMAND_MEMORY,
  findCapability,
  pciBar,
} from "@/hw/pci/pci";
import { hex8 } from "./log";
import {
  BMG_PACKAGE_TEMPERATURE,
  BMG_VRAM_TEMPERATURE,
  BMG_VRAM_TEMPERATURE_N,
  DEV_ERR_STAT_CORRECTABLE,
  DEV_ERR_STAT_FATAL,
  DEV_ERR_STAT_NONFATAL,
  DSMBASE,
  GFX_MSTR_IRQ,
  GMD_ID,
  GMD_ID_DISPLAY,
  GMD_ID_MEDIA,
  GSMBASE,
  GT0_PERF_LIMIT_REASONS,
  GU_CNTL,
  MTL_GT_RPA_FREQUENCY,
  MTL_GT_RPE_FREQUENCY,
  MTL_MIRROR_TARGET_WP1,
  MTL_RP_STATE_CAP,
  PCODE_SCRATCH0,
  PLANE_CTL,
  PLANE_SIZE,
  PLANE_STRIDE,
  PLANE_SURF,
  SG_TILE_ADDR_RANGE,
  STOLEN_RESERVED,
  VF_CAP_REG,
} from "./regs";
import type { Reg } from "./regs";
import { ArcError } from "./types";
import type { BootPicture, Card, Facts, Halves, Log, Registers } from "./types";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const TWO_32 = 4294967296;
const PAGE = 4096;
/** BAR 0: registers, 4 MiB that aren't anything, and the GGTT's 8 MiB (xe/xe_mmio.c:96). */
export const BAR0_SIZE = 16 * MIB;
/** PCI's power management capability: its second word has the power state, 1:0. */
const CAP_PM = 0x01;

/** `v`'s bits high to low. */
const field = (v: number, high: number, low: number): number =>
  Math.floor((v >>> 0) / 2 ** low) % 2 ** (high - low + 1);

/** A 64-bit register that's an address: exact, as they're all below 2^53. */
const whole = (h: Halves): number => h.hi * TWO_32 + h.lo;

/**
 * Step `pci`: the IDs, the command register, the power state (D0), BAR 0
 * (16 MiB at least) and BAR 2 by pciBar(), which gives numbers only: BAR 2
 * is never mapped as a whole. Logs the command registers of the bridges
 * above it, too (@/hw/pci/bridges). Returns BAR 0's address, mapped.
 */
export async function lookAtPci(
  dev: Device,
  log: Log,
): Promise<{ bar0: number; bar2: { address: number; size: number } }> {
  const f = dev.pci;
  if (f === null) throw new ArcError(`${dev.path()} isn't a PCI function`);
  const c = f.config;
  const ids = c.u32(0);
  log.say(
    `${dev.path()}: ${hex8(ids)}, revision ${hex(f.revision)}, subsystem ${hex(f.subsystemVendor, 4)}:${hex(f.subsystemId, 4)}`,
  );
  if (ids === 0xffffffff)
    throw new ArcError("its configuration space reads as all ones", true);
  if (ids !== 0xe20b8086) throw new ArcError("it isn't an Arc B580");

  const command = c.u16(4);
  log.say(
    `command ${hex(command, 4)} (memory ${command & COMMAND_MEMORY ? "on" : "off"}, bus master ${command & COMMAND_BUS_MASTER ? "on" : "off"}), status ${hex(c.u16(6), 4)}`,
  );
  const pm = findCapability(f, CAP_PM);
  if (pm === null) log.say("no power management capability");
  else {
    const state = c.u16(pm.offset + 4);
    log.say(`power state D${state & 3} (${hex(state, 4)})`);
    if ((state & 3) !== 0)
      throw new ArcError(`it's asleep (D${state & 3}), not in D0`);
  }
  if (findCapability(f, CAP_MSI) === null) log.say("no MSI capability");
  try {
    for (const b of await bridgesAbove(dev))
      log.say(`the bridge ${b.address} above it: command ${hex(b.before, 4)}`);
  } catch (e) {
    // (Only the step `dma` needs them.)
    log.say(`the bridges above it: ${e instanceof Error ? e.message : e}`);
  }

  const bar0 = pciBar(f, 0);
  const bar2 = pciBar(f, 2);
  for (const [i, b] of [
    [0, bar0],
    [2, bar2],
  ] as const)
    log.say(
      b === null
        ? `BAR ${i}: none`
        : `BAR ${i}: ${b.kind} at ${hex(b.address)}, ${b.size / MIB} MiB`,
    );
  if (bar0 === null || bar0.kind !== "memory" || bar0.size < BAR0_SIZE)
    throw new ArcError("BAR 0 isn't 16 MiB of memory");
  if (bar2 === null || bar2.kind !== "memory")
    throw new ArcError("BAR 2 isn't memory");
  if (bar0.address === 0 || bar2.address === 0)
    throw new ArcError("a BAR has no address");
  if ((command & COMMAND_MEMORY) === 0)
    throw new ArcError("its memory isn't decoded: the firmware left it off");
  mapPhysRegister(bar0.address, BAR0_SIZE);
  return {
    bar0: bar0.address,
    bar2: { address: bar2.address, size: bar2.size },
  };
}

/** "20.01 A0", from a GMD_ID: steppings are four to a letter (xe/xe_step.c:240). */
export function describeIp(id: number): string {
  const revision = field(id, 5, 0);
  return `${field(id, 31, 22)}.${String(field(id, 21, 14)).padStart(2, "0")} ${String.fromCharCode(65 + (revision >>> 2))}${revision & 3}`;
}

/** Whether a GMD_ID is of that version. */
const isIp = (id: number, major: number, minor: number): boolean =>
  field(id, 31, 22) === major && field(id, 21, 14) === minor;

/** GFX_MSTR_IRQ's bits of errors, and where each says whose they are: xe/regs/xe_irq_regs.h:20. */
export const ERRORS = [
  { bit: 26, kind: "correctable", reg: DEV_ERR_STAT_CORRECTABLE },
  { bit: 27, kind: "nonfatal", reg: DEV_ERR_STAT_NONFATAL },
  { bit: 28, kind: "fatal", reg: DEV_ERR_STAT_FATAL },
] as const;
/** In those registers: the card's own firmware's (xe/regs/xe_hw_error_regs.h, XE_CSC_ERROR). */
const FIRMWARE_ERROR = 17;

/**
 * What errors GFX_MSTR_IRQ says there were: all of them for the log; the
 * card's own firmware's, after which only the power off helps, if any;
 * whether one is fatal; and what's in which register. Only reads.
 */
export function errorsIn(
  regs: Registers,
  master: number,
): {
  all: string[];
  firmwares: string | null;
  fatal: boolean;
  latched: [Reg, number][];
} {
  const all: string[] = [];
  const latched: [Reg, number][] = [];
  let ofFirmware: string | null = null;
  let fatal = false;
  for (const { bit, kind, reg } of ERRORS) {
    if (field(master, bit, bit) === 0) continue;
    const from = regs.read(reg);
    const firmwares = field(from, FIRMWARE_ERROR, FIRMWARE_ERROR) === 1;
    const line = `a ${kind} hardware error (${reg.name} ${hex8(from)}${firmwares ? ": the card's firmware's" : ""})`;
    all.push(line);
    latched.push([reg, from]);
    if (firmwares) ofFirmware = line;
    if (kind === "fatal") fatal = true;
  }
  return { all, firmwares: ofFirmware, fatal, latched };
}

/**
 * Before anything of `display`'s: errors from before the driver, which stay
 * until somebody clears them, are logged and cleared, as Linux does on this
 * card without a word (xe/xe_hw_error.c process_hw_errors). Nothing is
 * written if there are none.
 */
export function clearErrors(regs: Registers, log: Log): void {
  const master = regs.read(GFX_MSTR_IRQ);
  const { all, latched } = errorsIn(regs, master);
  if (all.length === 0) return;
  log.say(`from before, and cleared: ${all.join("; ")}`);
  for (const [r, v] of latched) if (v !== 0) regs.write(r, v);
  regs.write(GFX_MSTR_IRQ, master & (7 << 26));
}

/**
 * Step `alive`: VF_CAP_REG, PCODE_SCRATCH0, GU_CNTL, the three GMD_IDs,
 * GFX_MSTR_IRQ and, if that says there were errors, DEV_ERR_STAT_*. Throws
 * unless it's graphics 20.01, media 13.01 and display 14.01 with video
 * memory initialized. Errors are logged, and none is cleared (clearErrors
 * does): they may be old, and Linux goes on with them. The card's own
 * firmware's (bit 17) is what's returned: `display` and `gpu` don't begin
 * with it.
 */
export function isAlive(
  regs: Registers,
  log: Log,
): Pick<Facts, "graphics" | "media" | "displayIp"> & { errors: string | null } {
  if ((regs.read(VF_CAP_REG) & 1) !== 0)
    throw new ArcError("it says it's a virtual function");
  const boot = field(regs.read(PCODE_SCRATCH0), 3, 1);
  if (boot === 4 || boot === 7)
    throw new ArcError(
      `the card's own boot failed (${boot === 4 ? "critical" : "not critical"}: BOOT_STATUS ${boot})`,
    );
  const gu = regs.read(GU_CNTL);
  if (field(gu, 31, 31) === 1) throw new ArcError("a reset of it is under way");
  if (field(gu, 7, 7) === 0)
    throw new ArcError("its video memory isn't initialized");

  const graphics = regs.read(GMD_ID);
  const media = regs.read(GMD_ID_MEDIA);
  const displayIp = regs.read(GMD_ID_DISPLAY);
  log.say(
    `graphics ${describeIp(graphics)}, media ${describeIp(media)}, display ${describeIp(displayIp)}`,
  );
  if (!isIp(graphics, 20, 1) || !isIp(media, 13, 1) || !isIp(displayIp, 14, 1))
    throw new ArcError(
      "it should be graphics 20.01, media 13.01, display 14.01",
    );

  const { all, firmwares } = errorsIn(regs, regs.read(GFX_MSTR_IRQ));
  for (const e of all) log.say(e);
  return {
    graphics,
    media,
    displayIp,
    errors:
      firmwares === null ? null : `${firmwares}: only the power off can help`,
  };
}

/** Bytes of video memory there are, by SG_TILE_ADDR_RANGE. */
export const memorySize = (range: number): number => field(range, 17, 8) * GIB;

/** Step `memory`: SG_TILE_ADDR_RANGE, GSMBASE, DSMBASE, STOLEN_RESERVED. Throws unless it begins at 0, both bases are inside it, and BAR 2 has all of it. */
export function lookAtMemory(
  regs: Registers,
  log: Log,
  bar2: { size: number },
): Pick<Facts, "vram" | "gsm" | "dsm" | "wopcm"> {
  const range = regs.read(SG_TILE_ADDR_RANGE);
  const vram = memorySize(range);
  const from = field(range, 7, 1) * GIB;
  const gsm = whole(regs.read64(GSMBASE));
  // (Its lower 20 bits are something else.)
  const dsmbase = whole(regs.read64(DSMBASE));
  const dsm = dsmbase - (dsmbase % MIB);
  // xe/xe_ttm_stolen_mgr.c:46
  const code = field(regs.read64(STOLEN_RESERVED).lo, 9, 7);
  const wopcm =
    code <= 3
      ? 2 ** code * MIB
      : code === 5 || code === 6
        ? 2 ** (code - 1) * MIB
        : 0;
  log.say(
    `${vram / GIB} GiB from ${hex(from)}; the GGTT's own memory from ${hex(gsm)}, stolen from ${hex(dsm)}, WOPCM ${wopcm === 0 ? `of unknown size (${code})` : `${wopcm / MIB} MiB`}`,
  );
  if (vram === 0) throw new ArcError("it says it has no video memory");
  if (from !== 0) throw new ArcError("its video memory doesn't begin at 0");
  // (Compression's state, a 512th, and usable memory are below it.)
  if (!(gsm > vram / 2 && gsm < vram))
    throw new ArcError(`GSMBASE ${hex(gsm)} makes no sense`);
  if (!(dsm > vram / 2 && dsm < vram))
    throw new ArcError(`DSMBASE ${hex(dsm)} makes no sense`);
  if (bar2.size < vram)
    throw new ArcError(
      `BAR 2 has only ${bar2.size / MIB} MiB of it: "resizable BAR" is off in the firmware's setup`,
    );
  log.say(
    `compression's state is from ${hex(gsm - vram / 512)} on at the latest (an estimate)`,
  );
  return { vram, gsm, dsm, wopcm };
}

/** 50/3 MHz each (xe/xe_guc_pc.c, decode_freq). */
export const mhz = (raw: number): number => Math.round((raw * 50) / 3);

/** Step `health`, and Devices' status: "38 °C, memory 42 °C, asleep" (or "400 MHz"). Plain reads, which never stop anything. */
export function health(regs: Registers): string {
  const get = (f: () => string): string => {
    try {
      return f();
    } catch {
      return "";
    }
  };
  return (
    [
      get(() => `${field(regs.read(BMG_PACKAGE_TEMPERATURE), 7, 0)} °C`),
      get(() => `memory ${field(regs.read(BMG_VRAM_TEMPERATURE), 7, 0)} °C`),
      get(() => {
        const clock = field(regs.read(MTL_MIRROR_TARGET_WP1), 8, 0);
        return clock === 0 ? "asleep" : `${mhz(clock)} MHz`;
      }),
    ]
      .filter((s) => s !== "")
      .join(", ") || "it doesn't answer"
  );
}

/** What else the step `health` says, once: memory's channels, and what the clock may be. */
export function lookAtHealth(regs: Registers, log: Log): void {
  const channels = regs.quietly(() =>
    BMG_VRAM_TEMPERATURE_N.map((r) => regs.read(r)),
  );
  // 30:8 degrees, 31 the sign, 0: there's none (xe/xe_hwmon.c:1020).
  log.say(
    `memory's channels: ${channels
      .map((v) =>
        v === 0
          ? "-"
          : String(field(v, 30, 8) * (field(v, 31, 31) === 1 ? -1 : 1)),
      )
      .join(" ")} °C`,
  );
  const cap = regs.read(MTL_RP_STATE_CAP);
  log.say(
    `the GT's clock: ${mhz(field(cap, 24, 16))} to ${mhz(field(cap, 8, 0))} MHz, ${mhz(field(regs.read(MTL_GT_RPE_FREQUENCY), 8, 0))} the most efficient, ${mhz(field(regs.read(MTL_GT_RPA_FREQUENCY), 8, 0))} to be had now`,
  );
  const held = regs.read(GT0_PERF_LIMIT_REASONS) & 0xde3;
  if (held !== 0) log.say(`it's held back (${hex(held)})`);
}

/** Whether the picture that's scanned out now is still that one: before each level begins, as minutes may have passed. */
export function stillThere(card: Card, boot: BootPicture): boolean {
  const { regs, ggtt } = card;
  const p = boot.pipe;
  const now = {
    on: field(regs.read(PLANE_CTL[p]), 31, 31) === 1,
    surface: field(regs.read(PLANE_SURF[p]), 31, 12) * PAGE,
    stride: field(regs.read(PLANE_STRIDE[p]), 11, 0) * 64,
    width: field(regs.read(PLANE_SIZE[p]), 15, 0) + 1,
    height: field(regs.read(PLANE_SIZE[p]), 31, 16) + 1,
  };
  if (
    !now.on ||
    now.surface !== boot.surface ||
    now.stride !== boot.stride ||
    now.width !== boot.width ||
    now.height !== boot.height
  )
    return false;
  // Its first and last page, where they were (51:12 of an entry, 1:0: it's there, and video memory's).
  const last = Math.ceil(boot.size / PAGE) * PAGE - PAGE;
  return [0, last].every((off) => {
    const e = ggtt.peek(boot.surface + off);
    const at = field(e.hi, 19, 0) * TWO_32 + field(e.lo, 31, 12) * PAGE;
    return (e.lo & 3) === 3 && at === boot.vram + off;
  });
}
