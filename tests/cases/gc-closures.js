import { gc, print } from "jsos:intrinsics";

// Closures, their boxes and environments, bound functions and Maps must
// survive collections while reachable only through each other.
function makeAdders(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push((x) => x + i + "!".repeat(i % 3));
  return out;
}
const registry = new Map();
for (let round = 0; round < 50; round++) {
  const adders = makeAdders(200);
  registry.set("r" + (round % 5), adders);
  let junk = "";
  for (let j = 0; j < 300; j++) junk += j;
  if (round % 10 === 0) gc();
}
gc();
let check = "";
registry.forEach((adders, key) => { check += key + "=" + adders[199](1) + adders[7].call(null, "s") + " "; });
print(check);

function chain(depth) {
  let v = depth;
  if (depth === 0) return () => "bottom";
  const next = chain(depth - 1);
  return () => v + ">" + next();
}
const c = chain(30);
gc();
print(c());
const bound = c.bind(null);
gc();
print(bound().length);
