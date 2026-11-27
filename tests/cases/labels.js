import { print } from "jsos:intrinsics";

let found = 0;
outer: for (let i = 0; i < 10; i++) {
  for (let j = 0; j < 10; j++) {
    if (i * j === 42) {
      found = i * 100 + j;
      break outer;
    }
  }
}
print(found);

let n = 0;
rows: for (let i = 0; i < 4; i++) {
  for (let j = 0; j < 4; j++) {
    if (j > i) continue rows;
    n = n + 1;
  }
}
print(n);

block: {
  print(1);
  if (n > 0) break block;
  print(2);
}
print(3);

a: b: while (true) {
  while (true) {
    break a;
  }
}
print(4);

let k = 0;
outer2: do {
  k++;
  switch (k) {
    case 3: break outer2;
    default: continue outer2;
  }
} while (k < 100);
print(k);
