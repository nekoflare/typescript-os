import { print } from "jsos:intrinsics";

function name(n) {
  switch (n) {
    case 1: return 10;
    case 2:
    case 3: return 23;
    default: return -1;
    case 4: return 40;
  }
}
print(name(1));
print(name(2));
print(name(3));
print(name(4));
print(name(5));

function fall(n) {
  let r = 0;
  switch (n) {
    default: r = r + 1000;
    case 1: r = r + 1;
    case 2: r = r + 2; break;
    case 3: r = r + 3;
  }
  return r;
}
print(fall(1));
print(fall(2));
print(fall(3));
print(fall(9));

// No match and no default.
let hit = false;
switch (7) { case 1: hit = true; }
print(hit);

// Tests are evaluated in order and only until one matches.
function probe(n) {
  let c = 0;
  switch (n) {
    case bump(1): c = 1; break;
    case bump(2): c = 2; break;
    case bump(3): c = 3; break;
  }
  return c;
}
let count = 0;
function bump(v) { count = count + 1; return v; }
print(probe(2));
print(count);

// Strict equality: true does not match 1.
switch (true) { case 1: print(1); break; default: print(0); }

// continue inside switch targets the loop.
let s = 0;
for (let i = 0; i < 5; i++) {
  switch (i) {
    case 2: continue;
    case 4: break;
    default: s = s + i;
  }
  s = s + 100;
}
print(s);

// Case bodies share a scope.
switch (1) {
  case 1: let y = 5;
  case 2: print(y);
}
