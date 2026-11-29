import { print, gc } from "jsos:intrinsics";

let a = [1, "two", [3, 4], null, undefined];
print(a.length);
print(a[0] + a[1]);
print(a[2][1]);
print(a[9]);
print(a["1"]);
print(a);
print([]);
print([[1, 2], [3]] + "");
print(String([null, undefined, 1]));

// Holes and length
let h = [1, , 3];
print(h.length);
print(h[1]);
for (let i in h) print("index " + i);
h[6] = 7;
print(h.length);
print(h);
h.length = 2;
print(h);
print(h[2]);
h.length = 4;
print(h + "|" + h.length);

// Growing
let big = [];
for (let i = 0; i < 1000; i++) big[i] = i * 2;
print(big.length + " " + big[999]);
let sum = 0;
for (let i = 0; i < big.length; i++) sum += big[i];
print(sum);

// Named properties on arrays
let named = [1, 2];
named.extra = "yes";
named["1.5"] = "not an index";
print(named.length + " " + named.extra + " " + named["1.5"]);
for (let key in named) print(key);

// Array.isArray, typeof
print(Array.isArray(a));
print(Array.isArray({ length: 0 }));
print(Array.isArray("abc"));
print(typeof a);
print(typeof Array);

// ToPrimitive: arrays join
print([5] * 2);
print([1, 2] + [3]);
print([] == "");
print([0] == false);
print([] + []);
print([10] > [9]);

// Self-referencing arrays join the cycle to ""
let cyc = [1, 2];
cyc[2] = cyc;
print(cyc);

// Strings: length and indexing
let s = "héllo";
print(s.length);
print(s[1]);
print(s[10]);
print("€uro"[0]);
print("".length);
let count = 0;
for (let i in "abc") count++;
print(count);

gc();
print(big[500]);

// Literals of constants come from a table; the rest is stored after
let tab = [1, -2, 0.5, NaN, true, false, null, undefined, , -0];
print(tab.length + " " + tab);
print(Object.is(tab[9], -0) + " " + (8 in tab) + " " + (7 in tab));
let side = 0;
let mixed = [1, 2, (side = 10), 3, "s", 4, side + 1, , 5];
print(mixed.length + " " + mixed + " " + side);
tab.push(11);
tab[20] = 21;
print(tab.length + " " + tab[10] + " " + tab[20]);
let fresh = () => [7, 8, 9, 10];
let f1 = fresh();
f1[0] = 70;
print(f1 + " " + fresh());
gc();
print(tab[0] + tab[1] + " " + mixed[6]);
