// The stand-in's card (stand-in.c): runs what's in a file of memory on the
// simulated card, and puts what came of it back into the file.
//
//   XE2_STAND_IN_ABOUT=JOB.json node stand-in.mjs FILE
import fs from "node:fs";
import { memoryOf, readJob } from "./job.mjs";
import { carryOut, shaderOf } from "./prove.mjs";

const file = process.argv[2];
const { batch, pieces } = readJob(file);
const { shaders, by } = JSON.parse(
  fs.readFileSync(process.env.XE2_STAND_IN_ABOUT, "utf8"),
);
const memory = memoryOf(pieces);
const { faults } = carryOut(
  batch,
  () => [
    [batch, memory.at(batch)],
    ...pieces
      .filter(
        (p) =>
          p.size <= 8 * 2 ** 20 &&
          !(batch >= p.address && batch < p.address + p.size),
      )
      .map((p) => [p.address, p.bytes]),
  ],
  memory,
  shaders.map(shaderOf),
  by,
);
if (faults.length > 0) throw new Error(faults.join("\n"));
const f = fs.openSync(file, "r+");
for (const p of pieces) fs.writeSync(f, p.bytes, 0, p.size, p.from);
fs.closeSync(f);
