// Powering off, the ACPI way (uACPI's uacpi_prepare_for_sleep_state and
// uacpi_enter_sleep_state for S5): \_S5 gives SLP_TYPa/b, \_PTS(5) tells
// the firmware what's coming, \_SI._SST(0) turns the status light off; then
// with interrupts off, WAK_STS cleared and every event disabled, SLP_TYP is
// written to the PM1 control registers, then SLP_TYP with SLP_EN (in two
// writes: some firmware can't take both at once). Then QEMU's
// isa-debug-exit, for tests, and a halt if nothing worked. On aarch64
// it's PSCI's SYSTEM_OFF and SYSTEM_RESET (when there's no ACPI).
import {
  halt,
  irqEnable,
  physRead,
  physWrite,
  print,
  psciCall,
  timeNow,
} from "jsos:intrinsics";
import { acpi } from "./acpi/acpi";
import type { Gas } from "./acpi/acpi";
import { aml, amlInt, evaluate, sleepType } from "./acpi/aml";
import {
  clearWakeStatus,
  disableAllEvents,
  enableAcpiMode,
} from "./acpi/events";
import { inw, mapPhysRegister, outb, outw } from "./io";
import { waitFor } from "./wait";

const downHooks: (() => Promise<void> | null)[] = [];
let going = false;
/** `before` runs, and what it returns is waited for (up to 5 s in all), before every power off and restart; null: nothing to wait for. */
export function onPowerDown(before: () => Promise<void> | null): void {
  downHooks.push(before);
}
/** Runs what must happen before the power goes (disks' caches written back). */
function powerDown(): void {
  if (going) return;
  going = true;
  const waits: Promise<unknown>[] = [];
  for (const h of downHooks) {
    const p = h();
    if (p !== null)
      waits.push(
        p.catch((e) =>
          print(`power down: ${e instanceof Error ? e.message : e}`),
        ),
      );
  }
  if (waits.length && !waitFor(Promise.all(waits), 5000))
    print("power down: gave up waiting after 5 s");
}

const SLP_EN = 1 << 13;
const SLP_TYP = 7 << 10;

function read16(r: Gas): number {
  return r.space === "io" ? inw(r.address) : physRead(r.address, 16);
}
function write16(r: Gas, v: number): void {
  if (r.space === "io") outw(r.address, v);
  else physWrite(r.address, 16, v);
}

// Runs \name(arg) if the namespace has it.
function callIfThere(path: string, arg: number): void {
  const it = aml();
  if (it !== null && it.find(path) !== null) evaluate(path, [amlInt(arg)]);
}

const PSCI_SYSTEM_OFF = 0x84000008;
const PSCI_SYSTEM_RESET = 0x84000009;

// aarch64: a PSCI call that shouldn't return; prints why it did.
function psci(fn: number, what: string): void {
  if (__JSOS_ARCH__ !== "aarch64") return;
  irqEnable(false);
  const r = psciCall(fn, 0, 0, 0);
  print(
    r === -1
      ? `psci: no ${what} (no PSCI, or not supported)`
      : `psci: ${what} returned ${r}`,
  );
}

/** Turns the machine off. */
export function powerOff(): never {
  powerDown();
  const a = acpi();
  if (__JSOS_ARCH__ === "aarch64" && a === null) {
    psci(PSCI_SYSTEM_OFF, "SYSTEM_OFF");
    return halt();
  }
  const f = a ? a.fadt : null;
  const types = sleepType(5);
  if (f && f.pm1aControl && types !== null) {
    print(`acpi: entering S5 (SLP_TYP ${types[0]}/${types[1]})`);
    callIfThere("\\_PTS", 5);
    callIfThere("\\_SI_._SST", 0);
    const regs: [Gas, number][] = [[f.pm1aControl, types[0]]];
    if (f.pm1bControl) regs.push([f.pm1bControl, types[1]]);
    for (const [r] of regs) if (r.space !== "io") mapPhysRegister(r.address, 2);
    enableAcpiMode(f);
    irqEnable(false);
    clearWakeStatus();
    disableAllEvents();
    const values = regs.map(
      ([r, type]) => (read16(r) & ~(SLP_TYP | SLP_EN)) | (type << 10),
    );
    for (let i = 0; i < regs.length; i++) write16(regs[i][0], values[i]);
    for (let i = 0; i < regs.length; i++)
      write16(regs[i][0], values[i] | SLP_EN);
    // Still here: slow firmware, maybe. Give it a second, then once more.
    const until = timeNow() + 1000;
    while (timeNow() < until) {}
    for (let i = 0; i < regs.length; i++)
      write16(regs[i][0], values[i] | SLP_EN);
    print("acpi: S5 didn't take");
  } else
    print(
      `acpi: can't enter S5 (${types === null ? "no \\_S5" : "no PM1 control register"})`,
    );
  if (__JSOS_ARCH__ === "x86_64") outb(0xf4, 0); // isa-debug-exit
  return halt();
}

/**
 * Restarts the machine: the FADT's reset register if it has one, then the
 * 8042's reset line, then the PCI reset control register (0xCF9: a full
 * reset), then a halt if nothing worked.
 */
export function reboot(): never {
  powerDown();
  if (__JSOS_ARCH__ === "aarch64" && acpi() === null)
    psci(PSCI_SYSTEM_RESET, "SYSTEM_RESET");
  const a = acpi();
  const r = a && a.fadt ? a.fadt.resetRegister : null;
  irqEnable(false);
  if (r !== null && a !== null && a.fadt !== null) {
    print("acpi: reset register");
    if (r.space === "io") outb(r.address, a.fadt.resetValue);
    else if (r.space === "memory") {
      mapPhysRegister(r.address, 1);
      physWrite(r.address, 8, a.fadt.resetValue);
    }
  }
  if (__JSOS_ARCH__ === "x86_64") {
    outb(0x64, 0xfe);
    outb(0xcf9, 0x02);
    outb(0xcf9, 0x06);
  }
  print("reboot didn't take");
  return halt();
}
