// The driver's agent among others: the rig's kernel has nobody to write to.
// Its driver's agent has, from link() on: `peers`, by its machine, whose case
// says what `post` does with what the driver writes, and gives what others
// write to `hears`. The bundle is the rig's, made with the first machine, and
// loaded anew for each.
import fs from "fs";
import os from "os";
import path from "path";
import { boot } from "./rig.mjs";

let linked = false;
export const peers = (globalThis.__arcpeers = {
  hears: null,
  post: () => true,
});
export async function link() {
  if (linked) return;
  await boot({});
  const file = path.join(os.tmpdir(), `jsos-arctest-${process.pid}.mjs`);
  let s = fs.readFileSync(file, "utf8");
  for (const [from, to] of [
    [
      /^var onPeer = \(\) => \{\n\};$/m,
      "var onPeer = (f) => void (globalThis.__arcpeers.hears = f);",
    ],
    [
      /^var postPeer = \(\) => \{\n\};$/m,
      "var postPeer = (...a) => globalThis.__arcpeers.post(...a);",
    ],
  ]) {
    if (!from.test(s)) throw new Error("the rig's bundle isn't as it was");
    s = s.replace(from, to);
  }
  fs.writeFileSync(file, s);
  linked = true;
}
