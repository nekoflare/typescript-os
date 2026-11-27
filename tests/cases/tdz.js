import { print } from "jsos:intrinsics";

// Reading a top-level `let` from a function after it is initialised is fine.
let ready = 1;
function read() { return ready; }
print(read());

// A block's `let` shadows the outer one for the whole block.
let x = 1;
{
  let x = 2;
  print(x);
}
print(x);

// `switch` cases share a scope; a case may use a `let` from an earlier case
// it fell through from.
switch (1) {
  case 1:
    let s = 5;
  case 2:
    print(s);
}

debugger;
print(0);
