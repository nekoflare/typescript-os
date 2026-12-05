import { print } from "jsos:intrinsics";
const p = (...xs) => print(xs.join(" "));

// `length` and `name` at one site, read from objects that have them as
// properties (their own, or a prototype's) and from those that have them
// as they are (functions, arrays, strings, typed arrays), while what they
// mean changes.
class Q { constructor(n) { this.n = n; } get length() { return this.n; } get name() { return "q" + this.n; } }
const proto = { get length() { return 7; }, name: "p" };
const objs = [new Q(1), new Q(2), Object.create(proto), { length: 3, name: "own" }, function f(a, b) {}, [1, 2], "str", new Uint8Array(4)];
const read = (o) => o.length + ":" + o.name;
for (let r = 0; r < 3; r++) p(objs.map(read).join(" "));
Object.defineProperty(Q.prototype, "length", { get() { return -1; } });
p(read(new Q(5)), read(objs[0]));
proto.name = "p2";
p(read(objs[2]));
delete Q.prototype.name;
p(read(objs[1]));
