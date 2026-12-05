import { print } from "jsos:intrinsics";
const p = (...xs) => print(xs.join(" "));

// Top-level consts of functions are called directly, and compiled in place
// where they're small; a function one of them is given is too.
function early() { return twice(3); }
function earlyInLoop() { let s = 0; for (let i = 0; i < 3; i++) s += twice(i); return s; }  // compiled in place
try { early(); } catch (e) { p(e.constructor.name, e.message); }  // before its declaration ran
try { earlyInLoop(); } catch (e) { p(e.constructor.name, e.message); }
const twice = (x) => x * 2;
p(early(), earlyInLoop(), twice(), twice("ab"));
const add = function (a, b) { return a + b; };
const apply = (f, a, b) => f(a, b);
const applyLoop = (f, n) => { let s = 0; for (let i = 0; i < n; i++) s = apply(f, s, i); return s; };
p(applyLoop(add, 10), applyLoop((a, b) => `${a}${b}`, 4), apply(Math.max, 3, 9));
let counter = 0;
const bump = () => ++counter;  // a module variable, through the closure
for (let i = 0; i < 5; i++) bump();
p(counter, apply(bump, 0, 0), counter);
const named = function fact(n) { return n <= 1 ? 1 : n * fact(n - 1); };  // its own name inside
p(named(6));
const usesArgs = function () { return arguments.length; };
const usesThis = function () { return this === undefined; };
p(usesArgs(1, 2, 3), usesThis(), usesThis.call(7));
const gen = function* () { yield 1; yield 2; };
const later = async () => 5;
p([...gen()], typeof later().then);
const thrower = (m) => { throw new TypeError(m); };
try { apply(thrower, "no", 0); } catch (e) { p(e.constructor.name, e.message); }
const deep = (n) => (n === 0 ? 0 : 1 + deep(n - 1));  // recursion: inlined once at most
p(deep(50));
const pick = (o, k) => o[k];
const objs = [{ v: "a" }, { v: "b" }, { w: 1 }];
let hits = 0;
for (let i = 0; i < 30; i++) if (apply(pick, objs[i % 3], "v") === "b") hits++;
p(hits, String(pick(objs[2], "v")), twice.name, add.name, apply.length);
