import { print } from "jsos:intrinsics";

// Assigning to a const is only an error when it runs.
const k = 5;
function never() {
  k = 6;
}
if (false) {
  k += 1;
}
for (const i = 0; false; ) {}
print(k);

// Short-circuited logical assignment never stores.
k ||= 100;
const z = null;
z &&= 7;
k ??= 8;
print(k);
print(z);
