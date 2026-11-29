import { print } from "jsos:intrinsics";
// Reassigned after export: importers must call whatever it holds now.
function current() {
  return "first";
}
function swap() {
  current = () => "second";
}
export { current, swap };
