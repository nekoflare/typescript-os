import { print } from "jsos:intrinsics";
const p = (...xs) => print(xs.join(" "));

// o.push(v) at one site, while what o and o.push are changes: compiled code
// appends to arrays itself, and calls whatever else.
const site = (o, v) => o.push(v);
const show = (o) => (Array.isArray(o) ? `[${o.join()}] ${o.length}` : JSON.stringify(o));
const a = [];
for (let i = 0; i < 40; i++) site(a, i);  // past its storage, more than once
p(show(a), site(a, "x"));
const holes = [, , 3];
holes.length = 5;
p(site(holes, 9), show(holes), 3 in holes, 4 in holes);
for (const o of [Object.freeze([1]), Object.seal([1]), Object.preventExtensions([1])]) {
  try { p(site(o, 2)); } catch (e) { p(e.constructor.name, e.message); }
}
const like = { length: 1, 0: "a", push: Array.prototype.push };
p(site(like, "b"), show(like));
class Stack extends Array {}
const st = new Stack();
for (let i = 0; i < 3; i++) site(st, i);
p(show(st), st instanceof Stack);
const own = [1];
own.push = function (v) { return "own push " + v; };
p(site(own, 2), show(own));
const saved = Array.prototype.push;
Array.prototype.push = function (v) { return "replaced " + v + " " + this.length; };
p(site([1, 2], 3));
Array.prototype.push = saved;
p(site([1, 2], 3));
try { site(null, 1); } catch (e) { p(e.constructor.name); }
try { site({}, 1); } catch (e) { p(e.constructor.name, e.message); }
let pushes = 0;
const counted = [];
Object.defineProperty(counted, "push", { get() { pushes++; return saved; } });
for (let i = 0; i < 3; i++) site(counted, i);
p(pushes, show(counted));
