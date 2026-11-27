import { print } from "jsos:intrinsics";

function count() {
  return arguments.length;
}
print(count());
print(count(1, 2, 3));

function join(sep) {
  let out = "";
  for (let i = 1; i < arguments.length; i++) out += (i > 1 ? sep : "") + arguments[i];
  return out;
}
print(join("-", "a", "b", "c"));
print(join(","));

// Not mapped to parameters (strict mode)
function unmapped(a) {
  a = "changed";
  return arguments[0];
}
print(unmapped("original"));

function writes(a) {
  arguments[0] = "x";
  return a + arguments[0];
}
print(writes("a"));

function kind() {
  return typeof arguments + " " + Array.isArray(arguments) + " " + arguments;
}
print(kind());

// Defaults see `arguments` too
function withDefault(a, b = arguments.length) {
  return b;
}
print(withDefault(1));
print(withDefault(1, 2, 3));

function keys() {
  let out = "";
  for (let k in arguments) out += k;
  return out;
}
print(keys("a", "b", "c"));
