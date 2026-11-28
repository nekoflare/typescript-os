// The local APIC: the CPU's own interrupt controller. Interrupts from the
// IOAPICs arrive through it, its timer wakes the event loop (TSC-deadline
// mode: one shot at a TSC value, armed by irqWait), and it can interrupt
// itself (a self-IPI: how the interrupt path is tested).
import type { LapicNmi } from "./acpi";
import { Phys, bit, cpuidRegs, rdmsr, wrmsr } from "./io";

const ID = 0x20;
const VERSION = 0x30;
const TPR = 0x80;
const SVR = 0xf0;
const ESR = 0x280;
const ICR_LOW = 0x300;
const ICR_HIGH = 0x310;
const LVT_TIMER = 0x320;
const LVT_LINT0 = 0x350;
const LVT_LINT1 = 0x360;
const LVT_ERROR = 0x370;

const APIC_BASE_MSR = 0x1b;
const MASKED = 1 << 16;

export class LocalApic {
  readonly regs: Phys;
  /** The timer can fire at a TSC value (CPUID.1:ECX.24). */
  readonly tscDeadline: boolean;

  constructor(readonly address: number) {
    this.regs = new Phys(address, 4096, true);
    this.tscDeadline = bit(cpuidRegs(1)[2], 24);
  }
  read(reg: number): number {
    return this.regs.u32(reg);
  }
  write(reg: number, v: number): void {
    this.regs.w32(reg, v);
  }
  id(): number {
    return this.read(ID) >>> 24;
  }
  version(): number {
    return this.read(VERSION) & 0xff;
  }

  /**
   * Turns it on: spurious interrupts on `spurious`, errors on `error`, the
   * timer on `timer` (masked without TSC-deadline mode), LINT0 (the 8259s'
   * virtual wire) masked, and the LINT pins the MADT wires to NMI as NMIs.
   */
  enable(spurious: number, error: number, timer: number, nmis: LapicNmi[], cpuUid: number): void {
    const base = rdmsr(APIC_BASE_MSR);
    if (!bit(base % 4294967296, 11)) wrmsr(APIC_BASE_MSR, base + 2048); // global enable
    this.write(SVR, 0x100 | spurious);
    this.write(TPR, 0);
    this.write(LVT_LINT0, MASKED);
    this.write(LVT_LINT1, MASKED);
    for (const n of nmis) {
      if (n.uid !== 0xff && n.uid !== cpuUid) continue;
      const v = (4 << 8) | (n.polarity === "low" ? 1 << 13 : 0) | (n.trigger === "level" ? 1 << 15 : 0); // NMI delivery
      this.write(n.lint === 0 ? LVT_LINT0 : LVT_LINT1, v);
    }
    this.write(LVT_ERROR, error);
    this.write(LVT_TIMER, this.tscDeadline ? timer | (2 << 17) : MASKED | timer);
    this.write(ESR, 0);
    this.write(ESR, 0);
  }

  /** The error status (written first, as reading it requires). */
  errors(): number {
    this.write(ESR, 0);
    return this.read(ESR);
  }

  /** Interrupts this CPU on `vector`. */
  selfIpi(vector: number): void {
    this.write(ICR_HIGH, 0);
    this.write(ICR_LOW, vector | (1 << 18)); // fixed delivery, destination shorthand "self"
    for (let i = 0; i < 100000 && bit(this.read(ICR_LOW), 12); i++) {} // delivery pending
  }
}
