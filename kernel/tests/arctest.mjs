// Intel's Arc B580 on the host: the driver (drivers/arc) against a simulated
// card (tests/arc/), which is made after Linux's driver, not after ours, and
// is stricter than the hardware: what it doesn't know, or Linux wouldn't do,
// it fails at. Time is virtual. Cases are in tests/arc/cases/, a file for
// each part, and use tests/arc/rig.mjs.
//
//   node tests/arctest.mjs [WORDS OF A CASE'S NAME] [-v] [-t]     (from kernel/; -v prints the driver's log, -t what each case took)
//   SHARE=2/4 node tests/arctest.mjs     the second of four parts: all four can run side by side
import fs from "fs";
import { runCases } from "./arc/rig.mjs";

const cases = new URL("./arc/cases/", import.meta.url);
for (const f of fs.readdirSync(cases).sort())
  if (f.endsWith(".mjs")) await import(new URL(f, cases));
const words = process.argv.slice(2).filter((a) => !a.startsWith("-"));
process.exitCode = (await runCases(words.join(" "))) ? 0 : 1;
