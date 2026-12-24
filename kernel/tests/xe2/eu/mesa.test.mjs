// The simulated EU (index.ts) is tried with what's known to be right: Mesa's
// code for the desktop's shaders, by both of its compilers, given what the
// desktop gives them (../scenes.ts). It has to compute what WGSL's text says
// (../judge/), and nobody may have forgotten to wait for anything. Only then
// is the EU of any use to tell whether our own compiler's code is right.
//
//   node tests/xe2/eu/mesa.test.mjs [NAME...]     (from kernel/)
//
// NAME: only shaders whose name has it. SEEDS, THREADS in the environment:
// more of each; FRAMES: frames made at random as well. SHOW=1: each shader's numbers. Mesa's code is what the
// yardstick leaves in out-pull (../YARDSTICK.md); without it there's nothing
// to be tried.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { counting, load } from "../load.mjs";

const mesa =
  process.env.XE2_MESA ??
  path.join(os.homedir(), ".cache/jsos-staged/xe2-mesa");
const from = path.join(mesa, "out-pull");
if (!fs.existsSync(path.join(from, "table.txt"))) {
  console.log(`eu/mesa: skipped, as ${from} has nothing (../YARDSTICK.md)`);
  process.exit(0);
}
const g = await load(
  `
  export { runThread } from "./tests/xe2/eu";
  export { decode } from "./src/gfx/xe2/encode";
  export { mesaShader } from "./tests/xe2/eu/mesa";
  export { compared } from "./tests/xe2/compared";
  export { scenes } from "./tests/xe2/scenes";
  export { shaders } from "./tests/xe2/shaders";
  export { glsl } from "./tests/xe2/yardstick/glsl";`,
  { machineInfo: () => ({ cpu: "" }) },
);
const { ok, done } = counting("eu/mesa");
const names = process.argv.slice(2);
const seeds = Number(process.env.SEEDS ?? 1);
const threads = Number(process.env.THREADS ?? 2);
const turns = [
  ...Array.from({ length: seeds }, (_, n) => [n + 1, 0]),
  ...Array.from({ length: Number(process.env.FRAMES ?? 0) }, (_, n) => [
    n + 1,
    n + 1,
  ]),
];

/** GLSL, without the numbers in its types' names: they're of all that's in a module, whoever uses it. */
function plain(text) {
  const names = new Map();
  return text.replace(/\b(S_\w+?)_\d+\b/g, (all, name) => {
    if (!names.has(all)) names.set(all, `${name}_${names.size}`);
    return names.get(all);
  });
}
/** All pipelines of the yardstick's. Mesa compiles a pair of shaders together, so that code is of use only where both are the same. */
const pipelines = fs
  .readdirSync(from)
  .filter((f) => f.endsWith(".pipeline.json"))
  .map((f) => ({
    ...JSON.parse(fs.readFileSync(path.join(from, f), "utf8")),
    slots: JSON.parse(
      fs.readFileSync(path.join(from, f.replace("pipeline", "jay")), "utf8"),
    ).vs.vue_slots.length,
    // What Mesa was given: both entry points, and what they need.
    texts: ["vert", "frag"].map((stage) =>
      plain(
        fs.readFileSync(
          path.join(from, f.replace(/pipeline\.json$/, stage)),
          "utf8",
        ),
      ),
    ),
  }));

/** What Mesa's vertex shaders don't give, by location and component: its linker saw that it's always 1, and told the fragment shader. */
const LINKED = { "hal-lit": "0.3" };

/** A stage of a pipeline by one of Mesa's compilers, and its own constant arrays, if it has any in memory. */
function read(s, name, by) {
  const short = s.stage === "vertex" ? "vs" : "fs";
  const file = path.join(from, `${name}.${by}`);
  const about = JSON.parse(fs.readFileSync(`${file}.json`, "utf8"))[short];
  const code = fs.readFileSync(`${file}.${short}.code`);
  const own = `${file}.${short}.constants`;
  return {
    shader: g.mesaShader(s.stage, s.entryPoint, about, code),
    constants: fs.existsSync(own)
      ? new Uint32Array(Uint8Array.from(fs.readFileSync(own)).buffer)
      : null,
  };
}

/**
 * jay leaves out what it has no doubts about, and we do: it never waits for
 * a0; and after an `if` without an else, or a loop, it takes everything from
 * inside for done, though nobody jumped there. brw waits in both. So with
 * jay's code that's only counted, and harms nothing; anything else it didn't
 * wait for would be a mistake of ours.
 */
const insts = new Map();
function afterBlock(shader, at) {
  if (!insts.has(shader)) insts.set(shader, g.decode(shader.code).insts);
  return insts
    .get(shader)
    .slice(Math.max(0, at - 12), at)
    .some((i) => i.op === "endif" || i.op === "while");
}

let lanes = 0;
let steps = 0;
let loose = 0;
let a0 = 0;
let early = 0;
for (const s of g.shaders()) {
  if (names.length > 0 && !names.some((n) => s.name.includes(n))) continue;
  const same = (p) =>
    [p.vertex, p.fragment].every(
      (entry, n) =>
        s.module.functions.has(entry) &&
        plain(g.glsl(s.source, entry).code) === p.texts[n],
    );
  const mine = pipelines
    .filter(
      (p) =>
        p[s.stage] === s.entryPoint &&
        (s.stage === "vertex" || p.samples === s.samples) &&
        same(p),
    )
    .sort((a, b) => b.slots - a.slots);
  if (!ok(mine.length > 0, `${s.name}: the yardstick hasn't got it as it is`))
    continue;
  for (const by of ["jay", "brw"]) {
    // Of a vertex shader that one with the most outputs; else what it's drawn with.
    const codes = new Map();
    const codeFor = (scene) => {
      const p =
        s.stage === "vertex"
          ? mine[0]
          : mine.find((p) => p.vertex === scene.vertex);
      if (!codes.has(p.name)) codes.set(p.name, read(s, p.name, by));
      return codes.get(p.name);
    };
    const told = {
      lanes: 0,
      alive: 0,
      hanging: 0,
      worst: 0,
      steps: 0,
      unwritten: new Set(),
      early: new Set(),
      a0: new Set(),
    };
    for (const [seed, frames] of turns)
      for (const scene of g.scenes(s, seed, { threads, frames })) {
        const { shader, constants } = codeFor(scene);
        const world =
          constants === null
            ? scene.world
            : {
                ...scene.world,
                buffers: new Map([
                  ...scene.world.buffers,
                  ["1000.0", constants],
                ]),
              };
        for (let at = 0; at < scene.given.length; at += 16) {
          const given = scene.given.slice(at, at + 16);
          const c = g.compared(
            s,
            world,
            given,
            (outputs) =>
              g.runThread(shader, outputs, world, given, {
                ...{ samples: s.samples, exact: true },
                ...{ brw: by === "brw", trusted: by === "jay" },
              }),
            { without: (o) => LINKED[s.name] === `${o.location}.${o.comp}` },
          );
          const what = `${s.name} (${s.samples}) by ${by}, ${scene.name}`;
          // (The yardstick has a mask in it where there's one sample, which
          // WGSL lets it have and the hardware doesn't. It's good that it's seen.)
          const faults = c.ran.faults.filter(
            (f) =>
              s.name !== "triangles1-first" ||
              f.what !== "a sample mask for a target with one sample",
          );
          if (s.name === "triangles1-first")
            ok(
              faults.length < c.ran.faults.length,
              `${what}: its mask isn't seen`,
            );
          for (const f of faults.slice(0, 3))
            ok(false, `${what}: instruction ${f.at}: ${f.what}`);
          // brw waits for all that has to be waited for; of jay's code see below.
          for (const h of c.ran.hazards)
            if (by === "brw")
              ok(false, `${what}: instruction ${h.at}: ${h.what}`);
            else if (h.what.startsWith("its descriptor")) told.a0.add(h.at);
            else {
              told.early.add(`${scene.vertex} ${h.at}`);
              ok(
                afterBlock(shader, h.at),
                `${what}: instruction ${h.at}: ${h.what}`,
              );
            }
          for (const w of c.wrong) ok(false, `${what}: ${w}`);
          ok(true);
          told.lanes += c.lanes;
          told.alive += c.alive;
          told.hanging += c.hanging;
          told.worst = Math.max(told.worst, c.worst);
          told.steps += c.ran.steps;
          for (const u of c.ran.unwritten)
            told.unwritten.add(`${u.at} ${u.what}`);
        }
      }
    lanes += told.lanes;
    steps += told.steps;
    loose += told.hanging;
    ok(told.alive > 0, `${s.name} by ${by}: nothing lived`);
    a0 += told.a0.size;
    early += told.early.size;
    if (process.env.SHOW)
      console.log(
        `${s.name} (${s.samples}) by ${by}: ${told.lanes} lanes, ${told.alive} alive, ${told.hanging} hang on rounding, ${told.worst.toExponential(1)} apart at most, ${told.steps} instructions, ${told.unwritten.size} read what isn't there${told.unwritten.size > 0 ? ` (${[...told.unwritten][0]})` : ""}`,
      );
  }
}
console.log(
  `${lanes} lanes, ${loose} of which hang on how it's rounded; ${steps} instructions; jay doesn't wait for a0 at ${a0}, nor after blocks at ${early}`,
);
done();
