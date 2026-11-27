import { print } from "jsos:intrinsics";

let counter = 0;
const step = 5;
function tick() {
  counter += step;
  return counter;
}
function shadow(counter) {
  return counter * 2;
}
function readVar() {
  return late;
}
print(readVar());
var late = 7;
print(tick());
print(tick());
print(counter);
print(shadow(1));
print(readVar());
{
  let counter = 100;
  print(counter);
  print(tick());
}
