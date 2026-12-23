// Powering off, the ACPI way (uACPI's uacpi_prepare_for_sleep_state and
// uacpi_enter_sleep_state for S5): \_S5 gives SLP_TYPa/b, \_PTS(5) tells
// the firmware what's coming, \_SI._SST(0) turns the status light off; then
// with interrupts off, WAK_STS cleared and every event disabled, SLP_TYP is
// written to the PM1 control registers, then SLP_TYP with SLP_EN (in two
// writes: some firmware can't take both at once). A hardware-reduced
// machine has no PM1: WAK_STS is cleared in its sleep status register, and
// SLP_TYP and SLP_EN written to its sleep control register at once
// (uACPI's enter_sleep_state_hw_reduced). Then QEMU's
// isa-debug-exit, for tests, and a halt if nothing worked. On aarch64
// it's PSCI's SYSTEM_OFF and SYSTEM_RESET (when there's no ACPI), and on a
// machine a device tree describes without either, its syscon-poweroff and
// syscon-reboot (QEMU's loongarch64 virt).
import {
  asm,
  irqEnable,
  physRead,
  physWrite,
  print,
  timeNow,
} from "jsos:intrinsics";
import { acpi } from "./acpi/acpi";
import { fdt, fdtRegs } from "./fdt";
import type { FdtNode } from "./fdt";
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
/** How long they're waited for, all together: what the one that needs longest says. */
let downMs = 0;
/** `before` runs, and what it returns is waited for (up to `ms`), before every power off and restart; null: nothing to wait for. */
export function onPowerDown(
  before: () => Promise<void> | null,
  ms = 5000,
): void {
  downHooks.push(before);
  downMs = Math.max(downMs, ms);
}
let last: () => void = () => {};
/** `f` runs after all that, right before the machine goes off or starts again: devices end what they do by themselves. */
export function onPowerOff(f: () => void): void {
  last = f;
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
  if (waits.length && !waitFor(Promise.all(waits), downMs))
    print(`power down: gave up waiting after ${downMs / 1000} s`);
  last();
}

const SLP_EN = 1 << 13;
const SLP_TYP = 7 << 10;
// The sleep control and status registers' (hardware-reduced).
const SLP_CNT_TYP_SHIFT = 2;
const SLP_CNT_TYP = 7 << SLP_CNT_TYP_SHIFT;
const SLP_CNT_EN = 1 << 5;
const SLP_STS_WAK = 1 << 7;

function write8(r: Gas, v: number): void {
  if (r.space === "io") outb(r.address, v);
  else if (r.space === "memory") {
    mapPhysRegister(r.address, 1);
    physWrite(r.address, 8, v);
  }
}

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

// Stops the CPU, with interrupts off, for good.
function halt(): never {
  for (;;) {
    if (__JSOS_ARCH__ === "x86_64") asm.volatile("cli\n\thlt");
    else if (__JSOS_ARCH__ === "aarch64")
      asm.volatile("msr daifset, #0xf\n\twfi");
    else if (__JSOS_ARCH__ === "loongarch64")
      // CRMD.IE off (CSRXCHG sets the mask's bits to the value's), then idle.
      asm.volatile("csrxchg %[ie], %[mask], 0x0\n\tidle 0", {
        inout: { ie: ["+r", "u64", 0] },
        in: { mask: ["r", "u64", 4] },
        clobber: ["memory"],
      });
  }
}

const PSCI_SYSTEM_OFF = 0x84000008;
const PSCI_SYSTEM_RESET = 0x84000009;

// A PSCI function (with no arguments) through the conduit the device
// tree's PSCI node names (by compatible, as Linux finds it: arm,psci-1.0 or
// arm,psci-0.2; 0.1's arm,psci alone has other function IDs and no
// SYSTEM_OFF, so it counts as none) as its method: hvc under a hypervisor
// such as QEMU's virt, smc to the secure firmware (Qualcomm's, the
// Raspberry Pi's TF-A). Its w0, or -1 (NOT_SUPPORTED) without PSCI. SMCCC
// 1.0 lets the callee clobber x4-x17.
function psciCall(fn: number): number {
  if (__JSOS_ARCH__ !== "aarch64") return -1;
  const t = fdt();
  const find = (x: FdtNode): FdtNode | null => {
    const c = x.strings("compatible");
    if (c.includes("arm,psci-1.0") || c.includes("arm,psci-0.2")) return x;
    for (const child of x.children) {
      const found = find(child);
      if (found !== null) return found;
    }
    return null;
  };
  const node = t === null ? null : find(t.root);
  const method = node === null ? "" : node.strings("method")[0];
  if (method === "hvc")
    return asm.volatile("hvc #0", {
      inout: {
        x0: ["+{w0}", "i32", fn],
        x1: ["+{x1}", "u64", 0],
        x2: ["+{x2}", "u64", 0],
        x3: ["+{x3}", "u64", 0],
      },
      clobber: [
        "x4",
        "x5",
        "x6",
        "x7",
        "x8",
        "x9",
        "x10",
        "x11",
        "x12",
        "x13",
        "x14",
        "x15",
        "x16",
        "x17",
        "memory",
      ],
    }).x0;
  if (method === "smc")
    return asm.volatile("smc #0", {
      inout: {
        x0: ["+{w0}", "i32", fn],
        x1: ["+{x1}", "u64", 0],
        x2: ["+{x2}", "u64", 0],
        x3: ["+{x3}", "u64", 0],
      },
      clobber: [
        "x4",
        "x5",
        "x6",
        "x7",
        "x8",
        "x9",
        "x10",
        "x11",
        "x12",
        "x13",
        "x14",
        "x15",
        "x16",
        "x17",
        "memory",
      ],
    }).x0;
  return -1;
}

// aarch64: a PSCI call that shouldn't return; prints why it did.
function psci(fn: number, what: string): void {
  if (__JSOS_ARCH__ !== "aarch64") return;
  irqEnable(false);
  const r = psciCall(fn);
  print(
    r === -1
      ? `psci: no ${what} (no PSCI, or not supported)`
      : `psci: ${what} returned ${r}`,
  );
}

// The device tree's syscon-poweroff or syscon-reboot: `value` written,
// under `mask`, to the register at `offset` of the regmap (a syscon node) it
// names, as wide as its reg-io-width. Prints why there was none to write.
function syscon(compatible: string): void {
  const t = fdt();
  const find = (x: FdtNode): FdtNode | null => {
    if (x.enabled() && x.strings("compatible").indexOf(compatible) >= 0)
      return x;
    for (const c of x.children) {
      const found = find(c);
      if (found !== null) return found;
    }
    return null;
  };
  const node = t === null ? null : find(t.root);
  const map =
    node === null ? undefined : t?.phandles.get(node.u32("regmap") ?? -1);
  const reg = map === undefined ? undefined : fdtRegs(map)[0];
  if (
    node === null ||
    map === undefined ||
    reg === undefined ||
    reg.kind !== "mem"
  ) {
    print(`${compatible}: none in the device tree`);
    return;
  }
  const at = reg.base + (node.u32("offset") ?? 0);
  const value = node.u32("value") ?? 0;
  const mask = node.u32("mask") ?? 0xffffffff;
  const width = map.u32("reg-io-width") === 1 ? 8 : 32;
  irqEnable(false);
  mapPhysRegister(at, width / 8);
  const old = mask === 0xffffffff ? 0 : physRead(at, width);
  physWrite(at, width, ((old & ~mask) | (value & mask)) >>> 0);
  const until = timeNow() + 1000;
  while (timeNow() < until) {}
  print(`${compatible}: it didn't take`);
}

/** Turns the machine off. */
export function powerOff(): never {
  powerDown();
  const a = acpi();
  if (__JSOS_ARCH__ === "aarch64" && a === null) {
    psci(PSCI_SYSTEM_OFF, "SYSTEM_OFF");
    return halt();
  }
  if (__JSOS_ARCH__ === "loongarch64" && a === null) {
    syscon("syscon-poweroff");
    return halt();
  }
  const f = a ? a.fadt : null;
  const types = sleepType(5);
  if (
    f &&
    f.hardwareReduced &&
    f.sleepControl &&
    f.sleepStatus &&
    types !== null
  ) {
    print(`acpi: entering S5 (SLP_TYP ${types[0]}, hardware-reduced)`);
    callIfThere("\\_PTS", 5);
    callIfThere("\\_SI_._SST", 0);
    irqEnable(false);
    write8(f.sleepStatus, SLP_STS_WAK);
    write8(
      f.sleepControl,
      ((types[0] << SLP_CNT_TYP_SHIFT) & SLP_CNT_TYP) | SLP_CNT_EN,
    );
    const until = timeNow() + 1000;
    while (timeNow() < until) {}
    print("acpi: S5 didn't take");
  } else if (f && f.pm1aControl && types !== null) {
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
      `acpi: can't enter S5 (${types === null ? "no \\_S5" : f?.hardwareReduced ? "no sleep control and status registers" : "no PM1 control register"})`,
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
  if (__JSOS_ARCH__ === "loongarch64" && acpi() === null)
    syscon("syscon-reboot");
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
