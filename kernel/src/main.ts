import { bootOption, print } from "jsos:intrinsics";
import { startAccounts } from "./accounts";
import { agentSelfTest } from "./agents";
import { startConfig } from "./config";
import { startFilesystem } from "./fs/service";
import { acpi, describeAcpi } from "./hw/acpi";
import { opsLine, startAml } from "./hw/aml";
import { settleDevices } from "./hw/device";
import { startDevices } from "./hw/enumerate";
import { startEvents } from "./hw/events";
import { describeInterrupts, selfTest, startGic, startInterrupts } from "./hw/irq";
import { describePci, pciDevices } from "./hw/pci";
import { registerE1000 } from "./hw/e1000";
import { registerFwCfg } from "./hw/fwcfg";
import { registerGpioKeys } from "./hw/gpio";
import { registerBochsDisplay } from "./hw/bochs";
import { registerPciHosts } from "./hw/pcihost";
import { registerPl061 } from "./hw/pl061";
import { startRamfb } from "./hw/ramfb";
import { registerHda } from "./hw/hda";
import { registerPs2 } from "./hw/ps2";
import { waitFor } from "./hw/wait";
import { flushAudioLog, startAudio } from "./aud/mixer";
import { flushDiskLog } from "./block/disk";
import { startBlock } from "./block";
import { registerAhci } from "./block/ata/ahci";
import { partitionsSettled } from "./block/partition";
import { automount, serveDisks } from "./block/serve";
import { blockSelfTest } from "./block/selftest";
import { dhcpSettled, startDhcp } from "./net/dhcp";
import { flushNetLog, startNet } from "./net/stack";
import { startTcp } from "./net/tcp";
import { desktop } from "./shell";
import { registerHid } from "./usb/hid";
import { registerHub } from "./usb/hub";
import { registerXhci } from "./usb/xhci";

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
  print(`interrupts: self-IPI ${selfTest() ? "delivered and dispatched" : "LOST"}`);
  for (const line of agentSelfTest()) print(line);
  if (tables) for (const line of startEvents()) print(line);
} else if (__JSOS_ARCH__ === "aarch64" && startGic()) {
  // The GIC and the generic timer are the platform's (platform/aarch64/gic.c).
  for (const line of describeInterrupts()) print(line);
  print(`interrupts: a pending SPI ${selfTest() ? "delivered and dispatched" : "LOST"}`);
  for (const line of agentSelfTest()) print(line);
} else print(__JSOS_ARCH__ === "x86_64" ? "interrupts: no APIC" : __JSOS_ARCH__ === "aarch64" ? "interrupts: no GIC" : `interrupts: none on ${__JSOS_ARCH__} yet`);
// Files, which an agent of their own has, and what they say of the system and of who there is.
if (!waitFor(startFilesystem().then(() => Promise.all([startAccounts(), startConfig()])), 20000)) print("the filesystem didn't start");
// Drivers, then the devices (ACPI, PCI, device tree) bound to them.
if (__JSOS_ARCH__ === "x86_64") registerPs2();
registerXhci();
registerHid();
registerHub();
// The network stack takes every NIC its driver adds; DHCP configures them.
// TCP is a protocol on it (sockets, net/socket.ts, are the apps' side).
startNet();
startTcp();
startDhcp();
registerE1000();
registerFwCfg();
registerPciHosts();
registerBochsDisplay();
registerPl061();
registerGpioKeys();
// The audio stack takes every PCM output its driver adds (a mixer each;
// streams, aud/stream.ts, are the apps' side).
startAudio();
registerHda();
// The block layer takes every disk its driver adds (and scans it for
// partitions); file systems read and write through it.
startBlock();
serveDisks();
registerAhci();
for (const line of startDevices()) print(line);
// Drivers that start asynchronously (controllers being reset) finish first.
if (!settleDevices(5000)) print("devices: some drivers are still starting");
// And the network has its addresses (or the first try gave up).
waitFor(dhcpSettled(), 5000);
flushNetLog();
flushAudioLog();
// And the disks' partition tables are read.
waitFor(partitionsSettled(), 5000);
flushDiskLog();
let blockLines: string[] = ["block: the self-test didn't finish"];
waitFor(blockSelfTest().then((lines) => (blockLines = lines)), 2000);
for (const line of blockLines) print(line);
// What's on them that can be mounted is, on /mnt.
waitFor(automount(), 5000);
// QEMU's ramfb, when nothing gave a framebuffer (aarch64 virt by the Linux
// protocol); limine.conf's size.
const ramfb = startRamfb(1280, 800);
if (ramfb !== null) print(ramfb);
// Last: interactive, it never returns.
desktop();
