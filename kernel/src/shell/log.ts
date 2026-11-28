// What the shell does, on the serial console (the scripted boot's test checks it).
import { print } from "jsos:intrinsics";

export function log(what: string, message: string): void {
  print(`${what}: ${message}`);
}
