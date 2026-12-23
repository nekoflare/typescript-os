// Every test here (*.test.mjs, in folders, too), one after the other:
//
//   node tests/xe2/all.mjs [PART]     (from kernel/)
//
// PART: only those whose path has it. None of them opens a GPU.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { KERNEL } from "./load.mjs";

const here = path.join(KERNEL, "tests/xe2");
const tests = fs
  .readdirSync(here, { recursive: true })
  .filter((f) => f.endsWith(".test.mjs") && f.includes(process.argv[2] ?? ""))
  .sort();
let failed = 0;
for (const t of tests) {
  console.log(`-- ${t}`);
  const { status } = spawnSync("node", [path.join(here, t)], {
    cwd: KERNEL,
    stdio: "inherit",
  });
  if (status !== 0) failed++;
}
console.log(`${tests.length} tests, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
