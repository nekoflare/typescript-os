// Our own compiler's code for the desktop's shaders, on the simulated EU
// (eu/), given what the desktop gives them (scenes.ts), against what WGSL's
// text says (judge/): the results, and whether anything wasn't waited for,
// was read before it was written, or is no message at all.
//
//   node tests/xe2/compiled.test.mjs [NAME...]     (from kernel/)
//
// NAME: only shaders whose name has it. In the environment: SHOW=1, each
// one's numbers; SEEDS and THREADS, more of each; WAITS=all, REGISTERS=40,
// OPTIMIZE=0: the compiler's options. As long as a part of the compiler isn't
// written there's nothing to be tried.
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
  WAITS = "needed",
  REGISTERS = "128",
  OPTIMIZE = "1",
} = process.env;

let unwritten = "";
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
  const early = new Set();
  for (let seed = 1; seed <= Number(SEEDS); seed++)
    for (const { world, given, name: of } of g.scenes(s, seed, {
      threads: Number(THREADS),
    }))
      for (let at = 0; at < given.length; at += 16) {
        const some = given.slice(at, at + 16);
        let c;
        try {
          c = g.compared(s, world, some, (outputs) =>
            g.runThread(shader, outputs, world, some, {
              ...{ samples: s.samples, exact: true },
            }),
          );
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
  if (SHOW) {
    console.log(
      `${name}: ${shader.code.length / 4} instructions, ${shader.statistics.registers} registers, ${shader.statistics.spilled} spilled; ${told.lanes} lanes, ${told.alive} alive, ${told.hanging} hang on rounding, ${told.worst.toExponential(1)} apart at most, ${told.steps} instructions done`,
    );
    for (const e of [...early].slice(0, 5)) console.log(`  ${e}`);
  }
}
if (unwritten !== "") console.log(`(So far: ${unwritten})`);
done();
