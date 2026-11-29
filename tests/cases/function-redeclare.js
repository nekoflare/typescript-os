// Function declarations of a name already in the scope: the last one wins,
// over an earlier function, a var or a parameter (as minifiers emit them).
import { print } from "jsos:intrinsics";

function twice() {
  print(q());
  function q() {
    return "first";
  }
  function q() {
    return "second";
  }
  return q;
}
print(twice()());

function overVar() {
  print(typeof v);
  var v = 1;
  function v() {}
  return v;
}
print(overVar());

function overParam(p) {
  return typeof p;
  function p() {}
}
print(overParam(5));

function captured() {
  const get = () => k();
  function k() {
    return 1;
  }
  function k() {
    return 2;
  }
  return get();
}
print(captured());
