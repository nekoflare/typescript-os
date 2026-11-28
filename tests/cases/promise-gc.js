// Promises and the collector: pending promises, their reactions, queued
// jobs and resolving functions must survive collections that happen while
// they wait, and long chains must not grow the stack.
import { gc, print } from "jsos:intrinsics";

// Pending promises reachable only through their resolving functions.
const resolvers = [];
const results = [];
for (let i = 0; i < 2000; i++) {
  new Promise((res) => resolvers.push(res)).then((v) => results.push(v * 2));
}
gc();
resolvers.forEach((res, i) => res(i));
gc();
Promise.resolve()
  .then(() => gc())
  .then(() => {
    let ok = results.length === 2000;
    for (let i = 0; i < 2000; i++) if (results[i] !== i * 2) ok = false;
    print(`2000 pending promises survived collections: ${ok}`);
  });

// Reactions whose only reference is the promise they're waiting on.
let fromReactions = 0;
{
  let release;
  const gate = new Promise((r) => (release = r));
  for (let i = 0; i < 1000; i++) gate.then(() => fromReactions++);
  gc();
  release();
}
Promise.resolve().then(() => {}).then(() => print(`1000 reactions on one promise ran: ${fromReactions}`));

// Jobs queued, then a collection before they run, with garbage made in between.
let jobsRan = 0;
for (let i = 0; i < 3000; i++) {
  Promise.resolve({ i, payload: new Array(20).fill(i) }).then((o) => {
    if (o.payload[19] === o.i) jobsRan++;
  });
}
for (let i = 0; i < 200; i++) new Array(1000).fill("garbage");
gc();
Promise.resolve().then(() => {}).then(() => print(`3000 queued jobs with their values: ${jobsRan}`));

// A long chain: built all at once, resolved later.
let head;
let tail = new Promise((r) => (head = r));
for (let i = 0; i < 20000; i++) tail = tail.then((v) => v + 1);
tail.then((v) => print(`a 20000-long chain gives ${v}`));
gc();
head(0);

// A promise resolved through 5000 nested promises.
let nested = Promise.resolve("bottom");
for (let i = 0; i < 5000; i++) {
  const inner = nested;
  nested = new Promise((r) => r(inner));
}
nested.then((v) => print(`resolved through 5000 nested promises: ${v}`));

// Thenables collected while their then job is queued.
let thenableHits = 0;
for (let i = 0; i < 500; i++) {
  Promise.resolve({
    then(res) {
      res(i);
    },
  }).then(() => thenableHits++);
}
gc();

// Promise.all over many promises that settle over many ticks, collecting as it goes.
const many = [];
for (let i = 0; i < 2000; i++) {
  let p = Promise.resolve(i);
  for (let k = 0; k < i % 5; k++) p = p.then((v) => v);
  many.push(p);
}
Promise.all(many).then((v) => {
  gc();
  let sum = 0;
  for (const x of v) sum += x;
  print(`Promise.all of 2000: sum ${sum}, thenables ${thenableHits}`);
});
for (let i = 0; i < 50; i++) Promise.resolve().then(() => gc());
print("end of script");
