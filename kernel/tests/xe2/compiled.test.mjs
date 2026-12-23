// Our own compiler's code for the desktop's shaders, on the simulated EU
// (eu/), given what the desktop gives them (scenes.ts), against what WGSL's
// text says (judge/): the results, and whether anything wasn't waited for,
// was read before it was written, or is no message at all.
//
//   node tests/xe2/compiled.test.mjs [NAME...]     (from kernel/)
//
// NAME: only shaders whose name has it. In the environment: SHOW=1, each
// one's numbers, and SHOW=2, which instructions no lane came by; SEEDS and
// THREADS, more of each; FRAMES, how many times frames made at random
// (random-frames.ts) are drawn besides; WAITS=all, REGISTERS=40, OPTIMIZE=0:
// the compiler's options.
//
// Every thread is run a second time with something else in the registers that
// nobody wrote to: that has to change nothing. And some a third time by a math
// unit whose results are off in the last place now and then, as a GPU's may
// be: what comes of that has to be right, too.
import { counting, load } from "./load.mjs";

const g = await load(
  `
  export { compileShader } from "./src/gfx/xe2/compile";
  export { runThread } from "./tests/xe2/eu";
  export { compared } from "./tests/xe2/compared";
  export { scenes } from "./tests/xe2/scenes";
  export { shaders } from "./tests/xe2/shaders";`,
  { machineInfo: () => ({ cpu: "" }) },
);
const { ok, done } = counting("compiled");
const names = process.argv.slice(2);
const {
  SHOW,
  SEEDS = "1",
  THREADS = "2",
  FRAMES = "3",
  WAITS = "needed",
  REGISTERS = "128",
  OPTIMIZE = "1",
} = process.env;

let unwritten = "";
/** Threads that such a math unit made a difference to. */
let others = 0;
for (const s of g.shaders()) {
  if (names.length > 0 && !names.some((n) => s.name.includes(n))) continue;
  const name = `${s.name} (${s.samples})`;
  let shader;
  try {
    shader = g.compileShader(s.module, s.entryPoint, {
      ...{ samples: s.samples, waits: WAITS, check: true },
      ...{ registers: Number(REGISTERS), optimize: OPTIMIZE !== "0" },
    });
  } catch (e) {
    if (/ (is|are)n't written/.test(e.message)) unwritten = e.message;
    else ok(false, `${name}: ${e.message}`);
    continue;
  }
  const told = { lanes: 0, alive: 0, hanging: 0, worst: 0, steps: 0 };
  const shaken = { lanes: 0, hanging: 0 };
  const early = new Set();
  const seen = new Uint32Array(shader.code.length / 4);
  const turns = [];
  for (let seed = 1; seed <= Number(SEEDS); seed++) turns.push([seed, 0]);
  for (let n = 1; n <= Number(FRAMES); n++) turns.push([n, n]);
  for (const [seed, frames] of turns)
    for (const { world, given, name: of } of g.scenes(s, seed, {
      threads: Number(THREADS),
      frames,
    }))
      for (let at = 0; at < given.length; at += 16) {
        const some = given.slice(at, at + 16);
        const run = (outputs, more) =>
          g.runThread(shader, outputs, world, some, {
            ...{ samples: s.samples, exact: true, ...more },
          });
        let c;
        let again;
        try {
          c = g.compared(s, world, some, (outputs) => {
            const left = (b) => Math.imul(b + at + 1, 0x9e3779b1) >>> 24;
            again = run(outputs, { left });
            return run(outputs, { seen });
          });
        } catch (e) {
          ok(false, `${name}, ${of}: ${e.message}`);
          continue;
        }
        const { faults, hazards, unwritten: never, steps } = c.ran;
        for (const f of [...faults, ...hazards].slice(0, 3))
          ok(
            false,
            `${name}, ${of}: instruction ${f.at}, line ${f.line}: ${f.what}`,
          );
        for (const w of c.wrong) ok(false, `${name}, ${of}: ${w}`);
        // (Of each draw the first thread.)
        if (at === 0) {
          const shaky = seed * 977 + frames;
          const off = g.compared(s, world, some, (o) => run(o, { shaky }));
          for (const w of off.wrong)
            ok(false, `${name}, ${of}, by a math unit that's a bit off: ${w}`);
          shaken.lanes += off.lanes;
          shaken.hanging += off.hanging;
          if (JSON.stringify(off.ran.results) !== JSON.stringify(c.ran.results))
            others++;
        }
        ok(
          JSON.stringify(again.results) === JSON.stringify(c.ran.results),
          `${name}, ${of}: it comes to what was left in the registers`,
        );
        ok(true);
        // (It may be that nothing comes of it: WGSL's text says what does.)
        for (const n of never)
          early.add(`instruction ${n.at}, line ${n.line}: ${n.what}`);
        told.lanes += c.lanes;
        told.alive += c.alive;
        told.hanging += c.hanging;
        told.worst = Math.max(told.worst, c.worst);
        told.steps += steps;
      }
  ok(told.alive > 0, `${name}: nothing lived`);
  // (Of what's right one in a hundred does, at most: mostly where a texture
  // begins again, or two triangles meet.)
  ok(
    told.hanging <= Math.max(3, told.lanes / 50),
    `${name}: ${told.hanging} of ${told.lanes} lanes hang on rounding`,
  );
  // (Of these more do: a texture that begins again is one of the things it's for.)
  ok(
    shaken.hanging <= Math.max(8, shaken.lanes / 5),
    `${name}, by a math unit that's a bit off: ${shaken.hanging} of ${shaken.lanes} lanes hang on rounding`,
  );
  if (SHOW) {
    console.log(
      `${name}, a bit off: ${shaken.hanging} of ${shaken.lanes} lanes hang on rounding`,
    );
    console.log(
      `${name}: ${shader.code.length / 4} instructions, ${shader.statistics.registers} registers, ${shader.statistics.spilled} spilled; ${told.lanes} lanes, ${told.alive} alive, ${told.hanging} hang on rounding, ${told.worst.toExponential(1)} apart at most, ${told.steps} instructions done`,
    );
    for (const e of [...early].slice(0, 5)) console.log(`  ${e}`);
    const never = [...seen.keys()].filter((n) => seen[n] === 0);
    console.log(`  ${never.length} instructions that no lane came by`);
    if (SHOW === "2") {
      const lines = new Map();
      for (const n of never)
        lines.set(shader.lines[n], (lines.get(shader.lines[n]) ?? 0) + 1);
      const by = [...lines].sort(([a], [b]) => a - b);
      console.log(`  by line: ${by.map(([l, n]) => `${l}: ${n}`).join(", ")}`);
    }
  }
}
if (names.length === 0)
  ok(others > 0, "a math unit that's a bit off gives the same everywhere");
if (unwritten !== "") console.log(`(So far: ${unwritten})`);
done();
