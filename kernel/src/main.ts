// The kernel's start, in agent 0. This is the first stage: the machine (ACPI,
// interrupts, power, the buses), the disks and the files on them, and what
// loads the kernel's libraries from there. The second is system.ts: the
// network, sound, the desktop and the apps, parts of which are such
// libraries, so nothing here imports any of it but by later.ts.
import { bootOption, fbMessage, print } from "jsos:intrinsics";
import { agentSelfTest } from "./agents";
import { rootSettled, startFilesystem } from "./fs/service";
import { acpi, describeAcpi } from "./hw/acpi/acpi";
import { opsLine, startAml } from "./hw/acpi/aml";
import { settleDevices } from "./hw/device";
import { startDevices } from "./hw/enumerate";
import { startEvents } from "./hw/acpi/events";
import { startThermal } from "./hw/acpi/thermal";
import { startPowerSupplies } from "./hw/acpi/battery";
import { describeInterrupts, selfTest } from "./hw/irq/irq";
import { startGic } from "./hw/irq/aarch64/gic";
import { startEiointc } from "./hw/irq/loongarch64/eiointc";
import { startInterrupts } from "./hw/irq/x86_64/apic";
import { describePci, pciDevices } from "./hw/pci/pci";
import { registerPciHosts } from "./hw/pci/pcihost";
import { describePower, startPower } from "./hw/pwr/dt";
import { registerPowerDrivers } from "./hw/pwr/drivers";
import { waitFor } from "./hw/wait";
import { startBlock } from "./block";
import { partitionsSettled } from "./block/partition";
import { startKeptDisk } from "./block/kept";
import { registerKernelDrivers } from "./drivers";
import { startLibraries, whatIsRead } from "./loader/loader";
import { system as builtIn, later } from "./later";
import type { System } from "./later";

const tables = acpi();
for (const line of tables ? describeAcpi(tables) : ["no ACPI"]) print(line);
for (const f of pciDevices()) print(`PCI ${describePci(f)}`);
if (tables) {
  for (const line of startAml()) print(line);
  // Timings vary: not in the scripted (compared) boot log.
  if (bootOption("script") === undefined) print(opsLine());
}
// The interrupt controllers (PIC, LAPIC, I/O APIC) are x86's.
if (__JSOS_ARCH__ === "x86_64" && startInterrupts()) {
  for (const line of describeInterrupts()) print(line);
  print(
    `interrupts: self-IPI ${selfTest() ? "delivered and dispatched" : "LOST"}`,
  );
  for (const line of agentSelfTest()) print(line);
  if (tables) for (const line of startEvents()) print(line);
} else if (__JSOS_ARCH__ === "aarch64" && startGic()) {
  // The GIC and the generic timer are the platform's (platform/aarch64/gic.c).
  for (const line of describeInterrupts()) print(line);
  print(
    `interrupts: a pending SPI ${selfTest() ? "delivered and dispatched" : "LOST"}`,
  );
  for (const line of agentSelfTest()) print(line);
} else if (__JSOS_ARCH__ === "loongarch64" && startEiointc()) {
  // The EIOINTC and the CPU's timer are the platform's (platform/loongarch64/eiointc.c).
  for (const line of describeInterrupts()) print(line);
  print(
    `interrupts: a PCH-MSI message ${selfTest() ? "delivered and dispatched" : "LOST"}`,
  );
  for (const line of agentSelfTest()) print(line);
} else
  print(
    __JSOS_ARCH__ === "x86_64"
      ? "interrupts: no APIC"
      : __JSOS_ARCH__ === "aarch64"
        ? "interrupts: no GIC"
        : __JSOS_ARCH__ === "loongarch64"
          ? "interrupts: no EIOINTC"
          : `interrupts: none on ${__JSOS_ARCH__} yet`,
  );
// Thermal zones: read, polled where they ask to be, and their Notifies
// (events.ts) acted on; the machine goes off at a critical temperature.
if (tables) for (const line of startThermal()) print(line);
// Batteries, AC adapters and lids: read, and their Notifies printed.
if (tables) for (const line of startPowerSupplies()) print(line);
// (Where the second stage is there from the start, it takes what the drivers add as they do.)
builtIn?.startLayers();
// The block layer takes every disk its driver adds (and scans it for
// partitions); the filesystem's agent reads and writes through it.
startBlock();
// The buses' drivers and the power graph's providers (agent 0's), the
// devices' (each in an agent of its own: hw/agent.ts), then the devices
// (ACPI, PCI, device tree) bound to them, each once what powers it is.
startPower();
registerPciHosts();
registerPowerDrivers();
registerKernelDrivers();
for (const line of startDevices()) print(line);
for (const line of describePower()) print(line);
// Drivers that start asynchronously (controllers being reset) finish first.
if (!settleDevices(5000)) print("devices: some drivers are still starting");
// And the disks' partition tables are read.
waitFor(partitionsSettled(), 5000);
// Files, which an agent of their own has: the root is on what the command
// line (root=) says, or (on the web) on the disk the browser keeps, or in memory.
let kept: string | null = null;
if (__JSOS_ARCH__ === "web")
  waitFor(
    startKeptDisk().then(
      (root) => (kept = root),
      (e: unknown) => print(`disk: ${e instanceof Error ? e.message : e}`),
    ),
    5000,
  );
const root = bootOption("root") ?? kept;
const filesystem = startFilesystem(root);
if (builtIn !== null && !waitFor(filesystem, 20000))
  print("the filesystem didn't start");

/** What's wrong with the kernel's libraries, if anything is. */
let problems: string[] = [];
/**
 * Waits for `p`, however long it takes: a slow disk is no reason to give up.
 * From 5 s on, `what` it's waited for is on the screen, as it changes.
 */
function waitPatiently(p: Promise<unknown>, what: () => string): void {
  const scripted = bootOption("script") !== undefined;
  let shown = "";
  for (let seconds = 1; !waitFor(p, 1000); seconds++) {
    if (seconds < 5) continue;
    const now = what();
    if (now !== shown) fbMessage("TypeScriptOS is starting", now);
    shown = now;
    if (seconds % 10 === 5 && !scripted) print(`system: ${now}`);
  }
}
/** The second stage, once its libraries are loaded; null if it can't be had, which is on the screen then. */
function secondStage(): System | null {
  let noRoot = null as string | null;
  waitPatiently(
    rootSettled().then((why) => (noRoot = why)),
    () => `Waiting for the root${root === null ? "" : `, ${root}`}`,
  );
  if (noRoot !== null) {
    fbMessage(
      "TypeScriptOS can't start",
      `It can't use its root filesystem: ${noRoot}.\n \nParts of the system are files there. What the root is on is said by root= on the kernel's command line (limine.conf).`,
    );
    return null;
  }
  let got: System | null = null;
  let failure = null as { error: unknown } | null;
  const start = async (): Promise<void> => {
    problems = await startLibraries();
    for (const p of problems) print(`system: ${p}`);
    got = await later();
  };
  waitPatiently(
    start().catch((error: unknown) => (failure = { error })),
    () => {
      const file = whatIsRead();
      return file === null ? "Loading the system" : `Reading ${file}`;
    },
  );
  if (failure === null) return got;
  // Nothing's the matter with the files: it's what the second stage threw.
  if (problems.length === 0) throw failure.error;
  fbMessage(
    "TypeScriptOS can't start",
    `${problems.join("\n")}\n \nParts of the system are files in /System32, and it can't go on without these. They're made with the kernel, and have to be those of this one.`,
  );
  return null;
}
const system = builtIn ?? secondStage();
if (system === null) {
  // There's no input. The power button works.
  if (bootOption("script") === undefined)
    for (;;) waitFor(new Promise(() => {}), 1000);
} else {
  if (builtIn === null) system.startLayers();
  if (!waitFor(system.readSystem(), 20000))
    print("the filesystem didn't start");
  system.startSystem(problems);
  // Last: interactive, it never returns.
  system.desktop();
}
