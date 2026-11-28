import { print } from "jsos:intrinsics";

// JSON.stringify
print(JSON.stringify({ a: 1, b: "two", c: [true, false, null], d: { e: -0, f: 1.5e300 } }));
print(JSON.stringify([undefined, function () {}, Symbol("s"), NaN, Infinity, -Infinity]));
print(JSON.stringify({ u: undefined, f() {}, s: Symbol("s"), n: null }));
print(JSON.stringify("quote \" backslash \\ \b\f\n\r\t \u0001 \u001f \ud800 \udc00 😀 é"));
print(JSON.stringify(undefined) + " " + JSON.stringify(() => 1) + " " + JSON.stringify(Symbol()));
print(JSON.stringify(42) + " " + JSON.stringify(true) + " " + JSON.stringify(null) + " " + JSON.stringify("s"));
print(JSON.stringify({ 2: "b", 1: "a", z: 1, y: 2 }));
print(JSON.stringify([], null, 2) + JSON.stringify({}, null, 2));
print(JSON.stringify({ a: [1, { b: 2 }, []], c: {} }, null, 2));
print(JSON.stringify([1, [2, [3]]], null, "--"));
print(JSON.stringify({ a: 1 }, null, 20));
print(JSON.stringify({ a: 1 }, null, "abcdefghijklmnop"));
print(JSON.stringify({ a: 1 }, null, 0) + JSON.stringify({ a: 1 }, null, ""));
print(JSON.stringify({ a: 1, b: { a: 2, c: 3 }, c: 4 }, ["a", "b", "a"]));
print(JSON.stringify({ 1: "one", 2: "two" }, [1]));
print(JSON.stringify({ a: 1, b: "x", c: [1, 2] }, (k, v) => (typeof v === "number" ? v * 10 : v)));
print(JSON.stringify({ a: 1, b: 2 }, function (k, v) { return k === "b" ? undefined : v; }));
const keys = [];
JSON.stringify({ a: { b: 1 }, c: [5] }, function (k, v) { keys.push(JSON.stringify(k) + (this === undefined ? "" : ":" + typeof this)); return v; });
print(keys.join(" "));
print(JSON.stringify({ toJSON(key) { return "key=" + key; } }));
print(JSON.stringify({ x: { toJSON(key) { return [key, 1]; } } }));
class Point { constructor(x, y) { this.x = x; this.y = y; } toJSON() { return `${this.x},${this.y}`; } }
print(JSON.stringify([new Point(1, 2)]));
const big = []; for (let i = 0; i < 1000; i++) big.push(i);
print(JSON.stringify(big).length);
const self = {}; self.self = self;
try { JSON.stringify(self); } catch (e) { print(String(e)); }
const deep = { x: { y: [1, {}] } }; deep.x.y[1].z = deep.x;
try { JSON.stringify(deep); } catch (e) { print(String(e)); }
class Foo {} const foo = new Foo(); foo.q = [foo];
try { JSON.stringify(foo); } catch (e) { print(String(e)); }
const shared = { s: 1 };
print(JSON.stringify([shared, shared]));

// JSON.parse
print(JSON.stringify(JSON.parse(' { "a" : [1, -2.5e3, 0, -0, 1E2, 0.125], "b": {"c": null, "d": true, "e": false}, "s": "x\\ny\\u0041\\"\\\\\\/\\b\\f\\r\\t" } ')));
print(1 / JSON.parse("-0") + " " + JSON.parse("123456789012345678901234567890") + " " + JSON.parse("5e-324"));
print(JSON.parse('"\\ud83d\\ude00"') === "😀");
print(JSON.parse('"é ü"') + " " + JSON.parse('"中"'));
print(Object.keys(JSON.parse('{"b": 1, "a": 2, "1": 3, "b": 4}')).join() + " " + JSON.parse('{"b": 1, "b": 4}').b);
const proto = JSON.parse('{"__proto__": 1}');
print(Object.keys(proto).join() + " " + (Object.getPrototypeOf(proto) === Object.prototype));
print(JSON.parse("[]").length + " " + Object.keys(JSON.parse("{}")).length + " " + JSON.parse(" \t\r\n 7 \n"));
print(JSON.parse(1) + " " + JSON.parse(null) + " " + JSON.parse(true));
print(JSON.stringify(JSON.parse('{"a": [1, 2, {"b": 3}], "c": 4}', (k, v) => (typeof v === "number" ? v + 1 : v))));
print(JSON.stringify(JSON.parse('{"a": 1, "b": 2, "c": [1, 2, 3]}', (k, v) => (v === 2 ? undefined : v))));
const order = [];
JSON.parse('{"a": {"b": 1}, "c": [2]}', (k, v) => { order.push(k); return v; });
print(order.join("|"));
const errors = ["", "{a", "[1 2]", "[1,]", '{"a" 1}', '{"a":1 "b"}', "tru", "x", '"abc', '"a\u0001"', '"\\x"', '"\\u12g4"', "-", "1e", "1.", "1 2",
  "[1] x", "undefined", "[object Object]", "NaN", "Infinity", "abcdefghijklmnopqrstuvwxyz", '{"aaaaaaaaaaaaaaa": 1, bbbbbbbbbbbbbbbb}', "[\n1,\n  x]", "01", "-01",
  '{"a":1,}', "  ", "[1,", "{", '{"a"', '{"a":', '{"a":1', "trux", '"\\', "[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,x]", "[1, 2, 3, 4, 5, 6, 7, x, 8]",
  "xyyyyyyyyyyyyyyyyyyy", "xyyyyyyyyyyyyyyyyyyyy", "  1", "[-]", "1.x", "1e+"];
for (const s of errors) {
  try { JSON.parse(s); print("parsed " + s); } catch (e) { print(String(e)); }
}
print(String(JSON) + " " + JSON.parse.length + " " + JSON.stringify.length);

// Array.prototype.flat / flatMap, Object.fromEntries
print(JSON.stringify([1, [2, [3, [4]]], , 5].flat()));
print(JSON.stringify([1, [2, [3, [4]]]].flat(2)) + JSON.stringify([1, [2, [3, [4]]]].flat(Infinity)) + JSON.stringify([[1], [2]].flat(0)) + JSON.stringify([[1]].flat(-1)));
print(JSON.stringify([1, 2, 3].flatMap((x, i) => [x, i * 10])) + JSON.stringify([1, 2].flatMap((x) => [[x]])) + JSON.stringify(["a b", "c"].flatMap((s) => s.split(" "))));
try { [1].flatMap(1); } catch (e) { print(String(e)); }
print(JSON.stringify(Object.fromEntries([["a", 1], ["b", [2]], [3, "three"]])));
print(JSON.stringify(Object.fromEntries(new Map([["x", 1], ["y", 2]]))));
try { Object.fromEntries([1]); } catch (e) { print(String(e)); }
