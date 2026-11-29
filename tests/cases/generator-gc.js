// Generators and the collector: suspended frames hold what they need,
// abandoned ones go, many and long-lived ones work.
import { gc, print } from "jsos:intrinsics";

function* holder(i) {
  const data = { id: i, list: new Array(30).fill(i) };
  yield data.id;
  yield data.list[29];
  return data.list.length;
}
const live = [];
for (let i = 0; i < 2000; i++) {
  const g = holder(i);
  g.next();
  live.push(g);
}
gc();
for (let i = 0; i < 100; i++) new Array(1000).fill("garbage");
gc();
let ok = 0;
for (let i = 0; i < live.length; i++) if (live[i].next().value === i && live[i].next().value === 30) ok++;
print(`suspended generators kept their data: ${ok} of 2000`);

// Abandoned generators, never finished.
for (let i = 0; i < 5000; i++) {
  const g = holder(i);
  g.next();
}
gc();

// One generator yielding a million times, collecting along the way.
function* many() {
  for (let i = 0; i < 1000000; i++) yield i;
}
let sum = 0;
let n = 0;
for (const v of many()) {
  sum += v;
  if (++n % 250000 === 0) gc();
}
print(`a million yields: ${sum}`);

// Deep delegation chains.
function* chain(depth) {
  if (depth === 0) {
    yield "bottom";
    return 0;
  }
  return 1 + (yield* chain(depth - 1));
}
const ch = chain(500);
print(`yield* 500 deep: ${ch.next().value}, ${ch.next().value}`);

// Many generators interleaved.
const gens = [];
for (let i = 0; i < 1000; i++) gens.push((function* (k) {
  let acc = 0;
  for (let j = 0; j < 20; j++) acc += (yield acc) ?? k;
  return acc;
})(i));
for (const g of gens) g.next();
let results = 0;
for (let round = 0; round < 20; round++) {
  for (const g of gens) {
    const r = g.next(1);
    if (r.done) results += r.value;
  }
  if (round % 5 === 0) gc();
}
print(`interleaved generators: ${results}`);
