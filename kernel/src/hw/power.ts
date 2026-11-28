// Powering off, the ACPI way: SLP_TYP (from \_S5) and SLP_EN written to the
// FADT's PM1 control registers. Then QEMU's isa-debug-exit, for tests, and a
// halt if neither worked.
import { halt, physRead, physWrite } from "jsos:intrinsics";
import { acpi } from "./acpi";
import type { Fadt, Gas } from "./acpi";
import { inb, inw, mapPhysRegister, outb, outw } from "./io";

const SCI_EN = 1;
const SLP_EN = 1 << 13;

function read16(r: Gas): number {
  return r.space === "io" ? inw(r.address) : physRead(r.address, 16);
}
function write16(r: Gas, v: number): void {
  if (r.space === "io") outw(r.address, v);
  else physWrite(r.address, 16, v);
}

// Hands power management from the firmware (SMM) to the OS, if it still has it.
function enableAcpi(f: Fadt, pm1a: Gas): void {
  if ((read16(pm1a) & SCI_EN) !== 0 || f.smiCommand === 0 || f.acpiEnable === 0) return;
  outb(f.smiCommand, f.acpiEnable);
  for (let i = 0; i < 1000000 && (read16(pm1a) & SCI_EN) === 0; i++) inb(0x80);
}

/** Turns the machine off. */
export function powerOff(): never {
  const a = acpi();
  const f = a ? a.fadt : null;
  if (a && f && f.pm1aControl && a.s5) {
    const regs: [Gas, number][] = [[f.pm1aControl, a.s5[0]]];
    if (f.pm1bControl) regs.push([f.pm1bControl, a.s5[1]]);
    for (const [r] of regs) if (r.space !== "io") mapPhysRegister(r.address, 2);
    enableAcpi(f, f.pm1aControl);
    for (const [r, type] of regs) write16(r, (read16(r) & ~(7 << 10)) | (type << 10) | SLP_EN);
  }
  outb(0xf4, 0); // isa-debug-exit
  return halt();
}
