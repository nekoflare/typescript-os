import { bootOption, print } from "jsos:intrinsics";
import { startAccounts } from "./accounts";
import { agentSelfTest } from "./agents";
import { startConfig } from "./config";
import { startDeviceNodes } from "./devnodes";
import { firstBoot } from "./firstboot";
import { hasUserland, startFilesystem } from "./fs/service";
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
import { startRamfb } from "./hw/display/ramfb";
import { firmwareMonitor } from "./display";
import { waitFor } from "./hw/wait";
import { startBrowserSound } from "./aud/browser";
import { flushAudioLog, startAudio } from "./aud/mixer";
import { flushDiskLog } from "./block/disk";
import { startBlock } from "./block";
import { partitionsSettled } from "./block/partition";
import { startKeptDisk } from "./block/kept";
import { blockSelfTest } from "./block/selftest";
import { dhcpSettled, startDhcp } from "./net/dhcp";
import { settled6 } from "./net/ip6";
import { flushNetLog, startNet } from "./net/stack";
import { startTcp } from "./net/tcp";
import { desktop } from "./shell";
import { registerKernelDrivers } from "./drivers";
import { startDriverFiles } from "./loader/loader";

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
// The network stack takes every NIC its driver adds; DHCP configures them.
// TCP is a protocol on it (sockets, net/socket.ts, are the apps' side).
startNet();
startTcp();
startDhcp();
// The audio stack takes every PCM output its driver adds (a mixer each;
// streams, aud/stream.ts, are the apps' side).
startAudio();
if (__JSOS_ARCH__ === "web") startBrowserSound();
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
// Files, which an agent of their own has, and what they say of the system and of who
// there is: the root is on what the command line (root=) says, or (on the web) on the disk
// the browser keeps, or in memory.
let kept: string | null = null;
if (__JSOS_ARCH__ === "web")
  waitFor(
    startKeptDisk().then(
      (root) => (kept = root),
      (e: unknown) => print(`disk: ${e instanceof Error ? e.message : e}`),
    ),
    5000,
  );
if (
  !waitFor(
    startFilesystem(bootOption("root") ?? kept).then(() =>
      Promise.all([startAccounts(), startConfig(), startDeviceNodes()]),
    ),
    20000,
  )
)
  print("the filesystem didn't start");
// The drivers that are files, for the devices that have none yet.
if (__JSOS_ARCH__ === "x86_64") {
  waitFor(startDriverFiles(), 5000);
  if (!settleDevices(10000))
    print("devices: some drivers are still being loaded or starting");
}
// A system's first boot has its packages configured, while the desktop starts. (Not on
// the web: what that writes is mostly on /usr, which can't be written there.)
if (__JSOS_ARCH__ !== "web" && hasUserland()) void firstBoot();
// And the network has its addresses (or the first try gave up).
waitFor(dhcpSettled(), 5000);
// IPv6's come a second or two later, while the desktop starts; the scripted
// session, whose log is compared, has them first.
if (bootOption("script") !== undefined) waitFor(settled6(), 5000);
flushNetLog();
flushAudioLog();
flushDiskLog();
let blockLines: string[] = ["block: the self-test didn't finish"];
waitFor(
  blockSelfTest().then((lines) => (blockLines = lines)),
  2000,
);
for (const line of blockLines) print(line);
// QEMU's ramfb, when nothing gave a framebuffer (aarch64 virt by the Linux
// protocol); limine.conf's size.
const ramfb = startRamfb(1280, 800);
if (ramfb !== null) print(ramfb);
// The monitor, as the firmware saw it, where no display driver read it.
const monitor = firmwareMonitor();
if (monitor !== null) print(monitor);
// Last: interactive, it never returns.
desktop();
