import { print } from "jsos:intrinsics";
print(["points runs"].join(" "));
function makePoint(x, y) {
  return { x, y };
}
function readX(o) {
  return o.x;
}
export { makePoint, readX };
