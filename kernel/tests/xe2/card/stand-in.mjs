// The stand-in's card (stand-in.c): runs what's in a file of memory on the
// simulated card, and puts what came of it back into the file.
//
//   XE2_STAND_IN_ABOUT=JOB.json node stand-in.mjs FILE
import fs from "node:fs";
import { carryCopies, memoryOf, readJob } from "./job.mjs";

const file = process.argv[2];
const { engine, batch, pieces } = readJob(file);
const memory = memoryOf(pieces);
if (engine === "copy") carryCopies(batch, memory);
else await draw();
const f = fs.openSync(file, "r+");
for (const p of pieces) fs.writeSync(f, p.bytes, 0, p.size, p.from);
fs.closeSync(f);

/** (What draws takes a while to load.) */
async function draw() {
  const { carryOut, shaderOf } = await import("./prove.mjs");
  const { shaders, by } = JSON.parse(
    fs.readFileSync(process.env.XE2_STAND_IN_ABOUT, "utf8"),
  );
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
}
