// Reading and writing the card's registers (regs/ has what they are). What
// a definition doesn't allow never reaches the card; there's no other way to
// BAR 0's registers in the driver, so the table is the list of all it can do.
import { irqEnable, physRead, physWrite, timeNow } from "jsos:intrinsics";
import { dmaBarrier } from "@/hw/dma";
import { sleep } from "@/hw/wait";
import { steeringOf } from "./gt";
import { hex8 } from "./log";
import {
  ALL,
  GU_CNTL,
  MTL_MCR_SELECTOR,
  POWER_WELLS,
  STEER_SEMAPHORE,
  VF_CAP_REG,
  table,
} from "./regs";
import type { Reg } from "./regs";
import { ArcError } from "./types";
import type { Halves, Level, Log, Registers, Topology } from "./types";

const RANK: Readonly<Record<Level, number>> = { look: 0, display: 1, gpu: 2 };
/** MTL_MCR_SELECTOR's: writes go to all copies, which it's left at. */
const MULTICAST = 0x80000000;
/** How long the steering semaphore may take, µs. Linux waits 10 and goes on without it (xe/xe_gt_mcr.c:713); as this doesn't, it waits longer. */
const SEMAPHORE_US = 100;
/** The most writes in one together(). */
const TOGETHER = 64;
/** The longest spin(), µs. */
const SPIN_US = 5000;

const u32 = (v: number): boolean => Number.isInteger(v) && v >= 0 && v <= ALL;

/** Whose pipe a register is of (0 to 3), by its offset, or null: those are there only while that pipe's power well is on. */
export function pipeOf(at: number): number | null {
  // Transcoders, planes and pointers; scalers; the pipes' interrupts.
  if (at >= 0x60000 && at < 0x64000) return (at - 0x60000) >>> 12;
  if (at >= 0x70000 && at < 0x74000) return (at - 0x70000) >>> 12;
  if (at >= 0x68000 && at < 0x6a000) return (at - 0x68000) >>> 11;
  if (at >= 0x44400 && at < 0x44440) return (at - 0x44400) >>> 4;
  return null;
}

/** "PLANE_SURF_A 7019c" */
const named = (r: Reg): string => `${r.name} ${r.at.toString(16)}`;

class Opened implements Registers {
  readonly held = new Set<"gt" | "render">();
  gone = false;
  /** Why nothing is touched any more (closeRegisters). */
  closed: string | null = null;
  /** Whether reads and writes are logged (logRegisters), and how many quietly() are under way. */
  loud = true;
  private quiet = 0;
  /** What pipeAwake() and steerBy() said. */
  pipes: { readonly wells: number } | null = null;
  topology: Topology | null = null;
  coresAGroup: number | undefined = undefined;
  /** together()'s: what was written, for the log after, and what wasn't let. */
  private readonly batch = {
    on: false,
    n: 0,
    registers: new Array<Reg>(TOGETHER).fill(VF_CAP_REG),
    values: new Float64Array(TOGETHER),
    refused: null as string | null,
  };

  constructor(
    private readonly base: number,
    readonly level: Level,
    private readonly log: Log,
  ) {}

  // ------------------------------------------------------------ the rules

  /** Why `r` can't be touched, or null. */
  private untouchable(r: Reg): string | null {
    if (this.closed !== null) return this.closed;
    if (table.get(r.at) !== r) return "it isn't in the table";
    if (r === STEER_SEMAPHORE || r === MTL_MCR_SELECTOR)
      return "steering is registers.ts's alone";
    if (r.needs !== "nothing" && !this.held.has(r.needs))
      return `the ${r.needs} domain isn't held awake`;
    if (r.steered && this.batch.on) return "it's steered, which may wait";
    const pipe = pipeOf(r.at);
    if (pipe !== null) {
      if (this.pipes === null) return "no pipe is known to be on";
      if (((this.pipes.wells >>> (POWER_WELLS.A + pipe)) & 1) === 0)
        return `pipe ${"ABCD"[pipe]}'s power is off`;
    }
    return null;
  }

  /** Why `bits` of it can't be changed (`value`: with that written; null: not known yet), or null. */
  private unwritable(
    r: Reg,
    bits: number,
    value: number | null,
  ): string | null {
    const why = this.untouchable(r);
    if (why !== null) return why;
    if (r.write === null) return "nobody writes it";
    if (r.drain) return "it only takes drain()";
    if (RANK[r.write] > RANK[this.level])
      return `not at arc=${this.level}, only from ${r.write} on`;
    if (!u32(bits) || (value !== null && !u32(value)))
      return `${value} isn't 32 bits`;
    // (No bit operator gives an unsigned number, hence >>> 0.)
    if ((bits & ~r.bits) >>> 0 !== 0)
      return `bits ${hex8(bits & ~r.bits)} aren't ours`;
    if (value !== null && r.only !== null && !r.only.includes(value))
      return `${hex8(value)} isn't one of its values`;
    return null;
  }

  /** A refusal: before the card has seen anything of it. */
  private refuse(what: string, r: Reg, why: string): never {
    if (this.gone) throw new ArcError("the card is gone", true);
    throw new ArcError(`${what} ${named(r)} refused: ${why}`);
  }

  /** For whatever read as all ones: if GU_CNTL does too, nothing is there. */
  private look(v: number, r: Reg): number {
    if (v !== ALL || this.gone) return v;
    if (r !== GU_CNTL && physRead(this.base + GU_CNTL.at, 32) !== ALL) return v;
    this.gone = true;
    this.closed = "the card is gone";
    throw new ArcError(
      `${named(r)} reads as all ones, and so does GU_CNTL: the card is gone`,
      true,
    );
  }

  private get logging(): boolean {
    return this.loud && this.quiet === 0;
  }

  // ---------------------------------------------------------- the card's side

  /**
   * A steered register read or written, with the semaphore taken and given
   * back (xe/xe_gt_mcr.c rw_with_mcr_steering). Interrupts are off for the
   * few µs it takes: GuC waits for the semaphore, too. `copy` null: a write
   * to all copies, for which the selector is right as it was left.
   */
  private steered(
    r: Reg,
    copy: { group: number; instance: number } | null,
    value: number,
  ): number {
    const semaphore = this.base + STEER_SEMAPHORE.at;
    const at = this.base + r.at;
    let taken = 0;
    let v = 0;
    irqEnable(false);
    const start = timeNow();
    // (It's looked at once more after the time is up. `n`: whatever the clock does.)
    let late = false;
    for (let n = 0; n < SEMAPHORE_US * 100; n++) {
      taken = physRead(semaphore, 32);
      if ((taken & 1) !== 0 || late) break;
      late = (timeNow() - start) * 1000 > SEMAPHORE_US;
    }
    if ((taken & 1) !== 0 && taken !== ALL) {
      if (copy === null) physWrite(at, 32, value);
      else {
        physWrite(
          this.base + MTL_MCR_SELECTOR.at,
          32,
          MULTICAST + copy.group * 256 + copy.instance,
        );
        v = physRead(at, 32);
      }
      physWrite(semaphore, 32, 1);
    }
    irqEnable(true);
    this.look(taken, STEER_SEMAPHORE);
    if (taken === ALL || (taken & 1) === 0)
      throw new ArcError(
        `the steering semaphore (${named(STEER_SEMAPHORE)}) reads ${hex8(taken)} after ${SEMAPHORE_US} µs: ${r.name} wasn't touched`,
      );
    return v;
  }

  /** The copy of a steered one that's read. */
  private copyOf(r: Reg): { group: number; instance: number } {
    const s = steeringOf(this.topology, r, this.coresAGroup);
    if (s === null)
      throw new ArcError(
        `${named(r)} refused: ${this.topology === null ? "which copy of it is there isn't known yet" : "it's in no steering table"}`,
      );
    return s;
  }

  private get32(r: Reg): number {
    return this.look(
      r.steered
        ? this.steered(r, this.copyOf(r), 0)
        : physRead(this.base + r.at, 32),
      r,
    );
  }

  /** Writes `value`, which has been allowed; `mask`: of what's then read back, the bits that should be `expect`. */
  private put(r: Reg, value: number, expect: number, mask: number): void {
    const b = this.batch;
    if (b.on) {
      b.registers[b.n] = r;
      b.values[b.n++] = value;
      physWrite(this.base + r.at, 32, value);
      return;
    }
    const log = this.logging;
    if (log)
      this.log.say(
        `w ${named(r)} ${r.touchy ? "?" : hex8(this.get32(r))} > ${hex8(value)}`,
      );
    if (r.steered) this.steered(r, null, value);
    else physWrite(this.base + r.at, 32, value);
    if (!log || r.touchy) return;
    const now = this.get32(r);
    if (((now ^ expect) & mask) !== 0)
      this.log.say(`= ${named(r)} ${hex8(now)}`);
  }

  /** Whether a write may be made: throws if not, or in together() keeps why for after it. */
  private allowed(r: Reg, bits: number, value: number | null): boolean {
    const b = this.batch;
    if (b.refused !== null) return false;
    const why =
      this.unwritable(r, bits, value) ??
      (b.on && b.n === TOGETHER ? "too many writes together" : null);
    if (why === null) return true;
    if (!b.on) this.refuse("a write of", r, why);
    b.refused = `a write of ${named(r)} refused: ${why}`;
    return false;
  }

  // ------------------------------------------------------------- what's used

  read(r: Reg): number {
    const why = this.untouchable(r) ?? (r.wide ? "it has 64 bits" : null);
    if (why !== null) this.refuse("a read of", r, why);
    const v = this.get32(r);
    if (!this.batch.on && this.logging)
      this.log.say(`r ${named(r)} = ${hex8(v)}`);
    return v;
  }

  read64(r: Reg): Halves {
    const why = this.untouchable(r) ?? (r.wide ? null : "it has 32 bits");
    if (why !== null) this.refuse("a read of", r, why);
    const at = this.base + r.at;
    let hi = this.look(physRead(at + 4, 32), r);
    for (let tries = 0; tries < 10; tries++) {
      const lo = physRead(at, 32);
      const again = this.look(physRead(at + 4, 32), r);
      if (again === hi) {
        if (this.logging)
          this.log.say(`r ${named(r)} = ${hex8(hi)}_${hex8(lo)}`);
        return { lo, hi };
      }
      hi = again;
    }
    throw new ArcError(`${named(r)}: its upper half doesn't stay the same`);
  }

  readAt(r: Reg, group: number, instance: number): number {
    const why =
      this.untouchable(r) ??
      (!r.steered
        ? "it isn't steered"
        : !(group >= 0 && group < 32 && instance >= 0 && instance < 16)
          ? `there's no copy ${group}, ${instance}`
          : null);
    if (why !== null) this.refuse("a read of", r, why);
    const v = this.look(this.steered(r, { group, instance }, 0), r);
    if (this.logging)
      this.log.say(`r ${named(r)}[${group},${instance}] = ${hex8(v)}`);
    return v;
  }

  write(r: Reg, value: number): void {
    // (~0 and the like are negative.)
    const v = value >>> 0;
    if (v !== value && (value | 0) !== value)
      this.refuse("a write of", r, `${value} isn't 32 bits`);
    if (r.masked) this.refuse("a write of", r, "it's masked: masked()");
    if (this.allowed(r, ALL, v)) this.put(r, v, v, ALL);
  }

  modify(r: Reg, clear: number, set: number): number {
    if (r.masked) this.refuse("a write of", r, "it's masked: masked()");
    const bits = (clear | set) >>> 0;
    // (Before it's read, and whether or not it will be another.)
    if (!this.allowed(r, bits, null)) return 0;
    const old = this.get32(r);
    const value = ((old & ~clear) | set) >>> 0;
    if (this.allowed(r, bits, value)) {
      if (value !== old) this.put(r, value, value, bits);
      else if (!this.batch.on && this.logging)
        this.log.say(`r ${named(r)} = ${hex8(old)}, as it should be`);
    }
    return old;
  }

  masked(r: Reg, bits: number, value: number): void {
    const why = !r.masked
      ? "it isn't masked"
      : !(bits > 0 && bits <= 0xffff) || (value & ~bits) !== 0
        ? `${hex8(value)} in ${hex8(bits)} is no value and mask`
        : null;
    if (why !== null) this.refuse("a write of", r, why);
    const v = bits * 0x10000 + value;
    if (this.allowed(r, bits, v)) this.put(r, v, value, bits);
  }

  drain(r: Reg): void {
    const why =
      this.untouchable(r) ??
      (!r.drain || r.write === null
        ? "it isn't one to drain by"
        : RANK[r.write] > RANK[this.level]
          ? `not at arc=${this.level}`
          : null);
    if (why !== null) this.refuse("a write of", r, why);
    if (!this.batch.on && this.logging)
      this.log.say(`w ${named(r)} > 00000000, which it ignores`);
    physWrite(this.base + r.at, 32, 0);
  }

  post(): void {
    dmaBarrier();
    this.drain(VF_CAP_REG);
  }

  /** What wait() and spin() say of how it went. */
  private waited(
    r: Reg,
    mask: number,
    value: number,
    v: number,
    ms: number,
    done: boolean,
  ): number {
    const t = ms < 10 ? ms.toFixed(1) : ms.toFixed(0);
    if (done) {
      if (this.logging)
        this.log.say(
          `. ${named(r)} & ${hex8(mask)} = ${value.toString(16)} after ${t} ms`,
        );
      return v;
    }
    throw new ArcError(
      `${named(r)} is ${hex8(v)} after ${t} ms: ${hex8(mask)} of it should be ${value.toString(16)}`,
    );
  }
  private waitable(r: Reg): void {
    const why =
      this.untouchable(r) ??
      (this.batch.on
        ? "nothing waits in together()"
        : r.touchy
          ? "reading it changes it"
          : null);
    if (why !== null) this.refuse("a wait for", r, why);
  }

  async wait(r: Reg, mask: number, value: number, ms: number): Promise<number> {
    this.waitable(r);
    const start = timeNow();
    for (let n = 0; ; n++) {
      // The time is taken first, so that it's looked at once more after it's up,
      // however late this agent had its turn.
      const t = timeNow() - start;
      const v = this.get32(r);
      const done = ((v & mask) ^ value) === 0;
      if (done || t >= ms) return this.waited(r, mask, value, v, t, done);
      // Most of what's waited for takes µs; the rest, ms.
      if (n < 32 && t < 0.1) continue;
      await sleep(Math.min(1, ms - t));
      // It may have been taken away meanwhile.
      this.waitable(r);
    }
  }

  spin(r: Reg, mask: number, value: number, us: number): number {
    this.waitable(r);
    if (!(us <= SPIN_US)) this.refuse("a wait for", r, `${us} µs is too long`);
    const start = timeNow();
    for (let n = 0; ; n++) {
      const t = timeNow() - start;
      const v = this.get32(r);
      const done = ((v & mask) ^ value) === 0;
      // (`n`: whatever the clock does. A read takes longer than 10 ns.)
      if (done || t * 1000 >= us || n > us * 100)
        return this.waited(r, mask, value, v, t, done);
    }
  }

  together(f: () => void): void {
    const b = this.batch;
    if (b.on) return f();
    b.on = true;
    b.n = 0;
    b.refused = null;
    irqEnable(false);
    try {
      f();
    } finally {
      irqEnable(true);
      b.on = false;
      const refused = b.refused;
      b.refused = null;
      if (this.logging)
        for (let i = 0; i < b.n; i++)
          this.log.say(`w ${named(b.registers[i])} > ${hex8(b.values[i])}`);
      if (refused !== null) throw new ArcError(refused);
    }
  }

  quietly<T>(f: () => T): T {
    this.quiet++;
    try {
      return f();
    } finally {
      this.quiet--;
    }
  }
}

/**
 * BAR 0's first 4 MiB. `base` is its physical address, mapped already. Its
 * rules, checked before anything's done:
 *
 * - a write is of a register that may be written at `level` or before, of
 *   its bits, and one of its `only` values if it has some; write() is of
 *   registers all of whose bits are ours;
 * - a register that needs a forcewake domain isn't touched while that isn't
 *   in `held`;
 * - a steered one is only touched with STEER_SEMAPHORE taken (100 µs at the
 *   most), and that's given back whatever happens. If it can't be
 *   had, that's an ArcError: Linux goes on, this doesn't. STEER_SEMAPHORE and
 *   MTL_MCR_SELECTOR are this file's alone;
 * - a pipe's register isn't touched while its power well is off (pipeAwake);
 * - what reads as all ones is looked into: if GU_CNTL does too, the card is
 *   gone (ArcError.gone), and nothing is read or written any more.
 *
 * Log lines (each one register, never while quietly()):
 *   r PLANE_SURF_A 7019c = 00000000
 *   w PLANE_SURF_A 7019c 00000000 > 01000000      (before it's written)
 *   = PLANE_SURF_A 7019c 01000001                 (only if it reads back otherwise)
 *   . DMA_CTRL c314 & 00000001 = 0 after 0.4 ms   (a wait)
 *
 * Those written in together() are logged after it, without what they were;
 * what's refused in it isn't written, nor is anything after it, and that's
 * thrown once interrupts are on again.
 */
export function openRegisters(base: number, level: Level, log: Log): Registers {
  return new Opened(base, level, log);
}

/** From now on a pipe's registers are touched only while `s` (or wells.ts, which changes it) says its well is on. */
export function pipeAwake(
  regs: Registers,
  s: { readonly wells: number },
): void {
  (regs as Opened).pipes = s;
}

/** From now on steered registers are read at a copy that `t` says is there (gt.ts readTopology); `coresAGroup` once GuC's table has said that. */
export function steerBy(
  regs: Registers,
  t: Topology,
  coresAGroup?: number,
): void {
  (regs as Opened).topology = t;
  (regs as Opened).coresAGroup = coresAGroup;
}

/** Whether what's read and written is logged: during the steps, not after them. */
export function logRegisters(regs: Registers, on: boolean): void {
  (regs as Opened).loud = on;
}

/** The driver lets go of the card: whoever still runs (a step that waited) gets an ArcError with `why` for all it does. */
export function closeRegisters(regs: Registers, why: string): void {
  (regs as Opened).closed ??= why;
}
