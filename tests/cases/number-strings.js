import { print } from "jsos:intrinsics";
const p = (...xs) => print(xs.join(" "));

// Numbers made strings: small integers (which have strings of their own),
// whole numbers up to 2^53 and past it, fractions, -0 and the rest.
let s = "";
for (let i = 0; i < 300; i++) s += String(i) + "," + (i + "") + ";";
p(s.length, s.slice(0, 40), s.slice(-48));
p(String(-0), String(0.5), String(255.5), String(-1), String(-255), String(256), String(1e21), String(1e20));
p(String(2 ** 53), String(2 ** 53 + 2), String(2 ** 53 - 1), String(123456789012), String(4294967295));
p("n" + 7 === "n7", String(7) === "7", (7).toString(), `${200}`, [0, 1, 255].join("-"));
const o = {};
for (let i = 0; i < 260; i++) o["k" + i] = i;
p(Object.keys(o).slice(250).join());

// Array.prototype.push: arrays as they come, frozen and sealed ones, and
// array-likes.
const a = [1, 2, 3];
p(a.push(4, 5), a.push(), a.length, a.join());
const holes = [, 1];
p(holes.push(2), holes.length, 0 in holes, holes[2]);
try { Object.freeze([1]).push(2); } catch (e) { p(e.constructor.name, e.message); }
try { Object.preventExtensions([1]).push(2); } catch (e) { p(e.constructor.name, e.message); }
const sealed = Object.seal([1]);
try { sealed.push(2); } catch (e) { p(e.constructor.name, e.message, sealed.length); }
const like = { length: 2, 0: "a", 1: "b" };
p(Array.prototype.push.call(like, "c"), like.length, like[2]);
class Stack extends Array {}
const st = new Stack();
p(st.push(1, 2), st.length, st instanceof Stack);
