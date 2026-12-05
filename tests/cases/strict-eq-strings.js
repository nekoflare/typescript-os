import { print } from "jsos:intrinsics";
const p = (...xs) => print(xs.join(" "));

// === and !== on strings: literals (interned), built ones (not), of one
// length or another, Latin-1 or not; and other cells.
const lit = ["b", "ab", "abc", "é", "€", "a€", ""];
const built = ["b", "a" + "b", ["a", "b", "c"].join(""), String.fromCharCode(233), String.fromCharCode(8364), "a" + String.fromCharCode(8364), "x".slice(1)];
const out = [];
for (let i = 0; i < lit.length; i++)
  for (let j = 0; j < built.length; j++) {
    out.push(lit[i] === built[j] ? 1 : 0, built[i] === built[j] ? 1 : 0, lit[i] !== built[j] ? 1 : 0, lit[i] === lit[j] ? 1 : 0);
  }
p(out.join(""));
const o = {}, sym = Symbol("s"), big = 10n ** 20n;
const vals = [o, {}, sym, Symbol("s"), big, 10n ** 20n, "o", 1, NaN, null, undefined];
const m = [];
for (const a of vals) for (const b of vals) m.push(a === b ? 1 : 0, a !== b ? 1 : 0);
p(m.join(""));
const keys = Object.keys({ ab: 1, abc: 2 });
p(keys[0] === "a" + "b", keys[1] === "abc", keys[0] === keys[1], keys[0] !== "ab");
