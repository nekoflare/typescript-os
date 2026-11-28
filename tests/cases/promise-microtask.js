// queueMicrotask: order, nesting, interplay with promise jobs, bad arguments.
import { print } from "jsos:intrinsics";

print(`typeof queueMicrotask: ${typeof queueMicrotask}, length ${queueMicrotask.length}, name ${queueMicrotask.name}`);
print(`returns ${queueMicrotask(() => print("first microtask"))}`);

// FIFO, and a microtask queued by a microtask runs after those already queued.
queueMicrotask(() => {
  print("second");
  queueMicrotask(() => print("queued by second"));
});
queueMicrotask(() => print("third"));

// The callback gets no arguments and undefined as this.
queueMicrotask(function (...a) {
  print(`callback: ${a.length} arguments, this ${this}`);
});

// Promise jobs and microtasks interleave in queueing order.
Promise.resolve().then(() => print("promise job 1"));
queueMicrotask(() => print("microtask after promise job 1"));
Promise.resolve().then(() => {
  print("promise job 2");
  queueMicrotask(() => print("microtask from promise job 2"));
});

// A long nested sequence: each level queues the next.
let depth = 0;
const nest = () => {
  depth++;
  if (depth < 1000) queueMicrotask(nest);
  else print(`nested ${depth} levels deep`);
};
queueMicrotask(nest);

// Many at once.
let count = 0;
for (let i = 0; i < 5000; i++) queueMicrotask(() => count++);
queueMicrotask(() => print(`5000 queued at once ran: ${count}`));

// Bad arguments, as node reports them.
for (const bad of [undefined, null, 1, "abc", true, {}, [], new Map(), Symbol("s"), "x".repeat(40), -0, 1.5]) {
  try {
    queueMicrotask(bad);
  } catch (e) {
    print(`${e.name} ${e.code} ${e.message}`);
    print(`  ${String(e)} keys: ${Object.keys(e).join(",")} instanceof TypeError: ${e instanceof TypeError}`);
  }
}
print("end of script");
