import { bootOption, gc, print } from "jsos:intrinsics";
import { clsxDemo } from "./clsx-demo";
import { acpi, describeAcpi } from "./hw/acpi";
import { opsLine, startAml } from "./hw/aml";
import { startEvents } from "./hw/events";
import { describeInterrupts, selfTest, startInterrupts } from "./hw/irq";
import { describePci, pciDevices } from "./hw/pci";
import { mittDemo } from "./mitt-demo";
import { reactDemo } from "./react-demo";
import { desktop } from "./shell";
import { tinyqueueDemo } from "./tinyqueue-demo";

function fib(n: number): number {
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

let banner = "Hello from " + "TypeScript!";
print(banner);
print(`fib(20) = ${fib(20)}, 0.1 + 0.2 = ${0.1 + 0.2}`);
clsxDemo();
mittDemo();
tinyqueueDemo();
reactDemo();
gc();
print(banner);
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
  if (tables) for (const line of startEvents()) print(line);
} else print(__JSOS_ARCH__ === "x86_64" ? "interrupts: no APIC" : `interrupts: none on ${__JSOS_ARCH__} yet`);
// Last: interactive, it never returns.
desktop();
