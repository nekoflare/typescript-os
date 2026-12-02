import { print } from "jsos:intrinsics";

// The strings and the substitutions, unconverted.
function show(strings, ...subs) {
  return JSON.stringify(strings) + " " + JSON.stringify(strings.raw) + " " + subs.length + " " + subs.map((s) => typeof s).join();
}
print(show`a${1}b${{}}c`);
print(show``);
print(show`${"x"}`);
print(show`line\n\u0041 \x41 ${2}\``);

// Invalid escapes are undefined, cooked, and kept raw.
function cooked(strings) {
  return String(strings[0]) + " " + strings.raw[0];
}
print(cooked`\unicode`);
print(cooked`\xg`);
print(cooked`\01`);

// The strings array: frozen, with a frozen non-enumerable `raw`, and the
// same object each time a site runs (but another for another site).
function same(strings) {
  return strings;
}
const sites = [];
for (let i = 0; i < 3; i++) sites.push(same`x${i}y`);
print((sites[0] === sites[1]) + " " + (sites[1] === sites[2]) + " " + (same`x${0}y` === sites[0]));
const s = sites[0];
print(Array.isArray(s) + " " + Object.isFrozen(s) + " " + Object.isFrozen(s.raw) + " " + s.length);
print(JSON.stringify(Object.getOwnPropertyDescriptor(s, "raw").enumerable) + " " + Object.keys(s));
function makeSite() {
  return same`in a function`;
}
print(makeSite() === makeSite());

// String.raw-like tags.
function raw(strings, ...subs) {
  let out = strings.raw[0];
  for (let i = 0; i < subs.length; i++) out += subs[i] + strings.raw[i + 1];
  return out;
}
print(raw`C:\new\table ${1 + 1} \u{41}`);

// `this` as for a call: a member tag gets its object.
const obj = {
  prefix: ">",
  tag(strings, v) {
    return this.prefix + strings[0] + v + strings[1];
  },
};
print(obj.tag`a${1}b`);
print(obj["tag"]`c${2}d`);
const free = obj.tag;
try {
  free`e${3}f`;
} catch (e) {
  print(e instanceof TypeError);
}

// The tag is evaluated before the substitutions, and a tag that returns a
// tag can be applied again.
const order = [];
function chain(strings, ...subs) {
  order.push(strings[0] + subs.join());
  return chain;
}
chain`a${order.push("sub")}``b`;
print(order.join(" "));

// Not a function.
const notFn = 1;
try {
  notFn`x`;
} catch (e) {
  print(e.constructor.name + ": " + e.message);
}

// Class members and private methods as tags.
class Html {
  #escape(s) {
    return String(s).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]);
  }
  render(strings, ...subs) {
    return strings.reduce((acc, str, i) => acc + this.#escape(subs[i - 1]) + str);
  }
  page(user) {
    return this.render`<p>${user}</p>`;
  }
}
print(new Html().page("<b>&</b>"));

// Tags in a generator and an async function.
function* gen() {
  yield show`${yield 1}`;
}
const g = gen();
g.next();
print(g.next("in").value);
(async () => {
  print(show`${await Promise.resolve(5)} after await`);
})();

// String.raw.
print(String.raw`a\n${1}\u{41}${2}`);
print(String.raw({ raw: ["x", "y", "z"] }, 1, 2, 3));
print(String.raw({ raw: "abc" }, "-", "+") + " " + String.raw({ raw: [] }, 1) + "|" + String.raw.length);
try {
  String.raw();
} catch (e) {
  print(e.message);
}
