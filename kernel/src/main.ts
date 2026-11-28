import { gc, print } from "jsos:intrinsics";
import { clsxDemo } from "./clsx-demo";
import { acpi, describeAcpi } from "./hw/acpi";
import { describeInterrupts, selfTest, startInterrupts } from "./hw/irq";
import { describePci, pciDevices } from "./hw/pci";
import { mittDemo } from "./mitt-demo";
import { reactDemo } from "./react-demo";
import { desktop } from "./shell";
import { tinyqueueDemo } from "./tinyqueue-demo";

function fib(n: number): number {
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

// Allocates and drops lots of strings so the GC has to collect.
function churn(rounds: number): number {
  let total = 0;
  for (let i = 0; i < rounds; i++) {
    let s = "";
    for (let j = 0; j < 200; j++) s += "x" + j;
    if (s.length > 0) total++;
  }
  return total;
}

let banner = "Hello from " + "TypeScript!";
print(banner);
print(`fib(20) = ${fib(20)}, 0.1 + 0.2 = ${0.1 + 0.2}`);
clsxDemo();
mittDemo();
tinyqueueDemo();
reactDemo();
print(`churned ${churn(20000)} strings`);
gc();
print(banner);
const tables = acpi();
for (const line of tables ? describeAcpi(tables) : ["no ACPI"]) print(line);
for (const f of pciDevices()) print(`PCI ${describePci(f)}`);
if (startInterrupts()) {
  for (const line of describeInterrupts()) print(line);
  print(`interrupts: self-IPI ${selfTest() ? "delivered and dispatched" : "LOST"}`);
} else print("interrupts: no APIC");
// Last: interactive, it never returns.
desktop();
