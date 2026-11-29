import { print } from "jsos:intrinsics";

// Member access: a?.b, a?.[k], and what follows the ?. is skipped.
const o = { a: { b: 1, list: [10, 20] }, f() { return this.a.b; } };
const nul = null;
let und;
print(o?.a.b);
print(nul?.a);
print(und?.a.b.c.d);
print(o.missing?.b.c);
print(o?.a.list?.[1]);
print(nul?.[0]);

// Calls: f?.(), o.m?.() keeps `this`, a?.m() skips the call and its arguments.
print(o.f?.());
print(o.nope?.());
let ran = 0;
const side = () => ++ran;
print(nul?.m(side()));
print(o.nope?.(side()));
print(ran);
const fn = (x) => x * 2;
print(fn?.(21));

// Short circuiting covers the whole chain, but not past parentheses.
try {
  print((nul?.a).b);
} catch (e) {
  print(e instanceof TypeError);
}

// Only null and undefined stop a chain: 0, "" and false don't.
print((0)?.toString());
print(""?.length);
print(false?.valueOf());

// With ?? and in conditions; evaluated once.
let n = 0;
const get = () => (n++, { v: 5 });
print(get()?.v ?? "none");
print(n);
print(nul?.v ?? "none");
const input = [{ attack: true }, undefined];
for (let i = 0; i < 3; i++) print(input[i]?.attack ?? false);
if (o?.a?.b === 1) print("yes");

// Nested chains and calls in the middle.
const tree = { kids: [{ name: "x", kid: null }] };
print(tree.kids[0]?.kid?.name);
print(tree.kids.find((k) => k.name === "x")?.name);
print(tree.kids.find((k) => k.name === "y")?.name);
print(typeof nul?.a);
