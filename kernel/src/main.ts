// The kernel's entry point: platform/boot.c calls this once the CPU, the
// serial port and the heap are set up.
import { gc, print } from "jsos:intrinsics";

function fib(n: number): number {
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

// Garbage: each round builds a ~2 KB string and drops it, so the GC has to
// collect many times while `banner` (a root in jsos_roots) must survive.
function churn(rounds: number): number {
  let total = 0;
  for (let i = 0; i < rounds; i++) {
    let s = "";
    for (let j = 0; j < 200; j++) s += "x" + j;
    if (s !== "") total++;
  }
  return total;
}

let banner = "Hello from " + "TypeScript!";
print(banner);
print(`fib(20) = ${fib(20)}, 0.1 + 0.2 = ${0.1 + 0.2}`);
print(`churned ${churn(20000)} strings`);
gc();
print(banner);
