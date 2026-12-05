import { print } from "jsos:intrinsics";
const p = (...xs) => print(xs.join(" "));

// Sites that see objects of several kinds in turn (the runtime keeps what
// caches were filled with, by shape, prototype and key, for when one misses),
// while what they read changes.
class Add { constructor(a, b) { this.a = a; this.b = b; } eval() { return this.a.eval() + this.b.eval(); } get kind() { return "add"; } }
class Mul { constructor(a, b) { this.a = a; this.b = b; } eval() { return this.a.eval() * this.b.eval(); } get kind() { return "mul"; } }
class Num { constructor(v) { this.v = v; } eval() { return this.v; } get kind() { return "num"; } }
class Big extends Num { eval() { return super.eval() * 100; } }
const tree = new Add(new Mul(new Num(2), new Big(3)), new Add(new Num(4), new Mul(new Num(5), new Num(6))));
const nodes = [tree, tree.a, tree.a.a, tree.a.b, tree.b, tree.b.a, tree.b.b];
const evalAll = () => nodes.map((n) => n.eval()).join();
const kinds = () => nodes.map((n) => n.kind).join();
const missing = () => nodes.map((n) => String(n.nothing)).join();
for (let i = 0; i < 3; i++) p(evalAll(), kinds(), missing());
Mul.prototype.eval = function () { return -1; };  // replaced: a value, the shape stays
p(evalAll());
delete Mul.prototype.eval;  // gone: n.eval is undefined for a Mul
try { p(evalAll()); } catch (e) { p(e.constructor.name); }
Mul.prototype.eval = function () { return this.a.eval() - this.b.eval(); };
p(evalAll());
Object.setPrototypeOf(tree.a.a, Big.prototype);  // a Num becomes a Big
p(evalAll(), kinds());
Object.defineProperty(Num.prototype, "kind", { get() { return "NUM"; } });
p(kinds());
Num.prototype.nothing = "now something";
p(missing());
const lengths = [new Uint8Array(3), [1, 2], "abcd", new Float64Array(5), { length: 9 }];
for (let i = 0; i < 2; i++) p(lengths.map((x) => x.length).join());
// More kinds at one site than the table has room for, read twice over.
const many = Array.from({ length: 700 }, (_, i) => {
  const o = Object.create({ [`m${i % 7}`]: i, get g() { return i; } });
  o[`own${i % 13}`] = i;
  return o;
});
let sum = 0;
for (let r = 0; r < 2; r++) for (const o of many) sum += o.g + (o.m3 ?? 0) + (o.own5 ?? 0);
p(sum);
