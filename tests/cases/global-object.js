import { print } from "jsos:intrinsics";

// The global object: unbound names are its properties.
print(typeof globalThis + " " + (globalThis.globalThis === globalThis) + " " + (globalThis instanceof Object));
print(typeof notDefinedAnywhere + " " + typeof globalThis.notDefinedAnywhere);
print((globalThis.Map === Map) + " " + (globalThis.Object === Object) + " " + (globalThis.RegExp === RegExp));
print(globalThis.undefined + " " + globalThis.NaN + " " + globalThis.Infinity);

// Properties added later are visible as names, also from functions compiled
// before them.
function readAnswer() {
  return typeof answer === "undefined" ? "none" : answer;
}
print(readAnswer());
globalThis.answer = 42;
print(answer + " " + typeof answer + " " + readAnswer());
answer = 43;
answer += 1;
answer++;
print(globalThis.answer + " " + answer);
print(delete globalThis.answer);
print(typeof answer + " " + readAnswer());

// Getters, and calling a function stored on the global object.
Object.defineProperty(globalThis, "computed", { get: () => "got", configurable: true });
print(computed);
globalThis.greet = function (who) {
  return "hi " + who + " " + (this === undefined);
};
print(greet("you"));

// Browser code reads the global object as `window`; react-dom checks it.
globalThis.window = globalThis;
print(typeof window + " " + (window.window === window) + " " + typeof window.document);
const canUseDOM = typeof window !== "undefined" && typeof window.document !== "undefined";
print(canUseDOM);

// Local bindings shadow global properties; top-level declarations in a
// module aren't global properties.
const shadowed = "local";
globalThis.shadowed = "global";
print(shadowed + " " + globalThis.shadowed);
let topLevel = 1;
print(globalThis.topLevel);
print(Object.keys(globalThis).includes("Map") + " " + Object.keys(globalThis).includes("greet"));

// Reading or assigning a name that is nowhere: ReferenceError.
try {
  print(nope);
} catch (e) {
  print(e);
}
try {
  nope = 1;
} catch (e) {
  print(e + " " + typeof nope);
}
