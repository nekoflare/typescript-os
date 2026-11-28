import { print } from "jsos:intrinsics";

// Error objects and their prototype chains.
const e = new Error("message here");
print(e.message);
print(e.name);
print(String(e));
print(e.toString());
print("" + e);
print(`${e}`);
print(e instanceof Error);
print(e.constructor === Error);
print(Object.getPrototypeOf(e) === Error.prototype);
print(typeof e);
print(typeof Error);

// Without a message, and with non-string messages.
print(String(new Error()));
print(new Error().message === "");
print(String(new Error(undefined)));
print(new Error(42).message === "42");
print(String(new Error(null)));
print(String(new Error({ toString: () => "custom" })));

// Calling Error without `new` also makes an error.
const called = Error("called");
print(called instanceof Error);
print(String(called));
print(String(TypeError("called type")));

// `message` is an own non-enumerable property, absent if undefined was passed.
print(Object.keys(e).length);
print(e.hasOwnProperty("message"));
print(new Error().hasOwnProperty("message"));
print(e.propertyIsEnumerable("message"));
for (const k in e) print("enumerable: " + k);

// Error.prototype.
print(Error.prototype.name);
print(Error.prototype.message === "");
print(Error.prototype.toString.call({ name: "N", message: "M" }));
print(Error.prototype.toString.call({ name: "", message: "M" }));
print(Error.prototype.toString.call({ name: "N", message: "" }));
print(Error.prototype.toString.call({}));
print(Error.length);
print(Error.name);

// The native error types.
const types = [TypeError, RangeError, ReferenceError, SyntaxError, EvalError, URIError];
for (let i = 0; i < types.length; i++) {
  const T = types[i];
  const err = new T("m" + i);
  print(
    [
      T.name,
      String(err),
      err instanceof T,
      err instanceof Error,
      err.constructor === T,
      err.name,
      T.prototype.name,
      Object.getPrototypeOf(T.prototype) === Error.prototype,
      T.prototype.hasOwnProperty("toString"),
      T.length,
    ].join(" "),
  );
}
print(new TypeError("x") instanceof RangeError);

// `cause`.
const withCause = new Error("outer", { cause: "inner" });
print(withCause.cause);
print(withCause.hasOwnProperty("cause"));
print(new Error("no cause").hasOwnProperty("cause"));
print(new Error("x", {}).hasOwnProperty("cause"));
print(new Error("x", { cause: undefined }).hasOwnProperty("cause"));
print(new RangeError("r", { cause: 1 }).cause);

// Errors can be changed like any object.
const changed = new Error("before");
changed.message = "after";
changed.name = "Custom";
print(String(changed));
changed.extra = 1;
print(Object.keys(changed).join(","));

// A custom error type built on Error.prototype.
function MyError(message) {
  this.message = message;
}
MyError.prototype = Object.create(Error.prototype);
MyError.prototype.constructor = MyError;
MyError.prototype.name = "MyError";
try {
  throw new MyError("custom failure");
} catch (err) {
  print(String(err));
  print(err instanceof MyError);
  print(err instanceof Error);
}

// A class whose instances delegate to Error.prototype.
class Failure {
  constructor(code) {
    this.code = code;
    this.message = "code " + code;
  }
}
Object.setPrototypeOf(Failure.prototype, Error.prototype);
Failure.prototype.name = "Failure";
try {
  throw new Failure(7);
} catch (err) {
  print(String(err) + " " + err.code + " " + (err instanceof Error));
}

// Error constructors as values.
const makers = [Error, TypeError];
print(makers.map((M) => String(new M("as value"))).join(" | "));
print(String(Reflect_like(TypeError, "via helper")));
function Reflect_like(C, msg) {
  return new C(msg);
}
