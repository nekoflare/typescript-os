// Async functions and the collector: what only a suspended frame holds must
// survive collections, and many frames, deep chains and long loops work.
import { gc, print } from "jsos:intrinsics";

const tick = (v) => Promise.resolve(v);

// Objects only a suspended frame refers to.
async function holder(i) {
  const big = { id: i, data: new Array(50).fill(i), nested: { label: `obj ${i}` } };
  await null;
  await null;
  return big.data[49] === i && big.nested.label === `obj ${i}` ? 1 : 0;
}
const holders = [];
for (let i = 0; i < 2000; i++) holders.push(holder(i));
gc();
for (let i = 0; i < 100; i++) new Array(1000).fill("garbage");
gc();

// Frames waiting on a gate, collected meanwhile.
let open;
const gate = new Promise((r) => (open = r));
let woke = 0;
async function sleeper(i) {
  const mine = `sleeper ${i}`;
  const v = await gate;
  if (mine === `sleeper ${i}` && v === "go") woke++;
}
for (let i = 0; i < 3000; i++) sleeper(i);
gc();

// Deep async recursion: each level suspended until the one below finishes.
async function deep(n) {
  await null;
  if (n === 0) return 0;
  return 1 + (await deep(n - 1));
}

// A long loop of awaits in one frame, collecting now and then.
async function longLoop(n) {
  let sum = 0;
  const keep = { values: [] };
  for (let i = 0; i < n; i++) {
    sum += await tick(i);
    if (i % 997 === 0) {
      keep.values.push(i);
      gc();
    }
  }
  return `${sum} ${keep.values.length}`;
}

// Frames that become garbage while suspended (their promise never settles).
async function abandoned() {
  const payload = new Array(100).fill("abandoned");
  await new Promise(() => {});
  return payload.length;
}
for (let i = 0; i < 2000; i++) abandoned();
gc();

(async () => {
  const done = await Promise.all(holders);
  print(`held objects survived: ${done.reduce((a, b) => a + b, 0)} of 2000`);
  open("go");
  await tick();
  await tick();
  print(`sleepers woke: ${woke} of 3000`);
  print(`deep(3000) = ${await deep(3000)}`);
  print(`long loop: ${await longLoop(100000)}`);
  gc();
  // Concurrency: many frames interleaving, collecting as they go.
  let finished = 0;
  const worker = async (id) => {
    let acc = 0;
    for (let i = 0; i < 50; i++) {
      acc += (await tick(id)) - id + 1;
      if (i === 25 && id % 100 === 0) gc();
    }
    if (acc === 50) finished++;
  };
  const all = [];
  for (let id = 0; id < 1000; id++) all.push(worker(id));
  await Promise.all(all);
  print(`interleaved workers finished: ${finished} of 1000`);
})();
print("end of script");
