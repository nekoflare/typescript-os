import { print } from "jsos:intrinsics";

let sum = 0;
for (let i = 0; i < 10; i++) {
  if (i === 5) continue;
  if (i === 8) break;
  sum += i;
}
print(sum);

let i = 0;
while (true) {
  i++;
  if (i >= 3) break;
}
print(i);

let n = 0;
do { n = n + 10; } while (n < 25);
print(n);

{
  let i = 100; // shadows the outer `i`
  print(i);
}
print(i);

print(0 || 5);
print(1 && 0);
print(null ?? 7);
print(0 ?? 7);
print(true ? 1 : 2);
print(!0);
print(null);
print(void 1);
