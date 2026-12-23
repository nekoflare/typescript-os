// select/, by what its instructions come to on the simulated EU (eu/), with
// registers, waits and words as the compiler makes them: random programs
// (../optimize/random.ts, as vertex shaders, whose lanes can be given
// anything), optimized or not, against what ir.ts says they mean; and the
// desktop's shaders, against what their text says (judge/).
//
//   node tests/xe2/select/select.test.mjs [HOW MANY [SEED]]     (from kernel/)
//
// SHOW=1 in the environment prints the first that's wrong.
import { counting, load, random } from "../load.mjs";

const t = await load(`
  export * as ir from "./src/gfx/xe2/ir";
  export { compileShader } from "./src/gfx/xe2/compile";
  export { samplersOf, surfacesOf } from "./src/gfx/xe2/compiled";
  export { optimize } from "./src/gfx/xe2/optimize";
  export { uniformity } from "./src/gfx/xe2/optimize/uniform";
  export { select } from "./src/gfx/xe2/select";
  export { factsOf } from "./src/gfx/xe2/messages/payload";
  export { allocate } from "./src/gfx/xe2/registers";
  export { addWaits } from "./src/gfx/xe2/waits";
  export { encode, refuses, text } from "./src/gfx/xe2/encode";
  export { program, world, given } from "./tests/xe2/optimize/random";
  export { runThread } from "./tests/xe2/eu";
  export { run } from "./tests/xe2/program";
  export { differs } from "./tests/xe2/world";
  export { shaders } from "./tests/xe2/shaders";
  export { scenes } from "./tests/xe2/scenes";
  export { compared } from "./tests/xe2/compared";`);
const { ok, done } = counting("select");

/** A program as a vertex shader: what it was given is attributes, what it gave varyings. */
function asVertex(p) {
  p.stage = "vertex";
  p.inputs = p.inputs.map((x) => ({
    ...{ kind: "attribute", location: x.location, comp: x.comp },
    type: x.type,
  }));
  const position = [0, 1, 2, 3].map((comp) => ({
    ...{ kind: "position", comp },
    type: "f32",
  }));
  const varyings = p.outputs.map((o, comp) => ({
    ...{ kind: "varying", location: 0, comp },
    type: o.type,
  }));
  p.outputs = [...position, ...varyings];
  const end = p.body[p.body.length - 1];
  end.alive = null;
  end.outputs = [...position.map(() => t.ir.float(0)), ...end.outputs];
  return p;
}
/** What compile.ts does, for a program that no text was of. */
function compiled(program) {
  const code = t.select(program);
  for (const i of code.insts) {
    const why = t.refuses(i);
    if (why !== null) throw new Error(`line ${i.line}, ${i.op}: ${why}`);
  }
  const statistics = t.allocate(code, 128, true);
  t.addWaits(code, "needed");
  const words = t.encode(code.insts);
  const real = code.insts.filter((i) => i.op !== "do");
  const scratch = code.scratch;
  return {
    stage: program.stage,
    entryPoint: program.entryPoint,
    code: words,
    surfaces: t.surfacesOf(program),
    samplers: t.samplersOf(program),
    scratch:
      scratch === 0 ? 0 : Math.max(1024, 2 ** Math.ceil(Math.log2(scratch))),
    start: code.payload.start,
    ...t.factsOf(program),
    lines: Uint16Array.from(real, (i) => i.line),
    statistics,
    text: t.text(real, words),
  };
}

const [many = 400, first = 1] = process.argv.slice(2).map(Number);
let instructions = 0;
for (let seed = first; seed < first + many; seed++)
  for (const kind of ["all", "whole", "cells"])
    for (const optimized of [false, true]) {
      const r = random(seed * 2 + 1e6);
      const around = t.world(r, kind);
      const lanes = Array.from({ length: 16 }, () => t.given(r, kind));
      // (The same number, asked for as an attribute.)
      const given = lanes.map(
        (g) => (x) => g({ ...x, kind: "varying", how: "flat" }),
      );
      const make = () => asVertex(t.program(random(seed), kind));
      const before = make();
      const p = make();
      // (By logarithms pow isn't exact any more.)
      let pow = false;
      t.ir.each(p.body, (n) => (pow ||= n.op === "fpow"));
      if (pow && !optimized) continue;
      if (optimized) {
        t.optimize(p, { exact: kind !== "whole" });
        t.uniformity(p);
      }
      const what = `${kind} ${seed}${optimized ? ", optimized" : ""}`;
      let shader = null;
      let wrong = null;
      try {
        shader = compiled(p);
        instructions += shader.lines.length;
        const ran = t.runThread(shader, p.outputs, around, given);
        const [fault] = [...ran.faults, ...ran.hazards];
        if (fault !== undefined)
          wrong = `at ${fault.at}, line ${fault.line}: ${fault.what}`;
        for (let i = 0; i < 16 && wrong === null; i++) {
          const right = t.run(before, around, given[i]);
          const d = t.differs(p.outputs, right, ran.results[i], 0);
          if (d !== null) wrong = `lane ${i}: ${d}`;
        }
      } catch (e) {
        wrong = e.stack;
      }
      if (ok(wrong === null, () => `${what}: ${wrong}`)) continue;
      if (!process.env.SHOW) continue;
      console.log(t.ir.print(p), shader?.text);
      process.exit(1);
    }
console.log(`(random: ${instructions} instructions)`);

// What's rare in those: a value that's made in a cell's register may not be
// there before its time.
const { Builder, u32 } = t.ir;
function little(name, body) {
  const p = {
    ...{ stage: "vertex", entryPoint: name, bindings: [], cells: [] },
    ...{ stacks: [], body: [], next: 0 },
    inputs: [{ kind: "attribute", location: 0, comp: 0, type: "u32" }],
    outputs: [
      ...[0, 1, 2, 3].map((comp) => ({ kind: "position", comp, type: "f32" })),
      { kind: "varying", location: 0, comp: 0, type: "u32" },
    ],
  };
  const b = new Builder(p, p.body);
  const x = b.temp("u32");
  b.push({ k: "input", dst: x, input: 0, line: 1 });
  const position = [0, 0, 0, 1].map((v) => t.ir.float(v));
  const outputs = [...position, body(b, x)];
  b.push({ k: "finish", alive: null, outputs, line: 9 });
  t.ir.verify(p, name);
  const world = {
    buffers: new Map(),
    textures: new Map(),
    samplers: new Map(),
  };
  const given = Array.from({ length: 16 }, (_, i) => () => i);
  const ran = t.runThread(compiled(p), p.outputs, world, given);
  given.forEach((g, i) => {
    const d = t.differs(p.outputs, t.run(p, world, g), ran.results[i], 0);
    ok(d === null, () => `${name}, lane ${i}: ${d}`);
  });
}
little("left before it's set", (b, x) => {
  const [c, i] = [b.cell("u32", "c"), b.cell("u32", "i")];
  b.set(c, u32(100));
  b.set(i, u32(0));
  b.loop(() => {
    const now = b.get(i);
    const v = b.op("imul", [b.op("iadd", [now, x]), u32(7)]);
    b.if(b.op("uge", [now, x]), () => b.push({ k: "break", line: 2 }));
    b.set(c, v);
    b.set(i, b.op("iadd", [now, u32(1)]));
  });
  return b.get(c);
});
little("set to something else before", (b, x) => {
  const c = b.cell("u32", "c");
  const v = b.op("imul", [x, u32(7)]);
  b.set(c, x);
  b.set(c, v);
  return b.get(c);
});

let lanes = 0;
let hanging = 0;
console.log("shader                       code  registers  spilled  plainly");
for (const s of t.shaders()) {
  const { module, entryPoint, samples } = s;
  const name = `${s.name} (${samples})`;
  const [good, plain] = [true, false].map((optimize) =>
    t.compileShader(module, entryPoint, { samples, optimize, check: true }),
  );
  const { registers, spilled } = good.statistics;
  console.log(
    name.padEnd(28),
    String(good.lines.length).padStart(4),
    String(registers).padStart(10),
    String(spilled).padStart(8),
    String(plain.lines.length).padStart(8),
  );
  ok(good.lines.length <= plain.lines.length, `${name} is worse`);
  for (const { name: scene, world, given } of t.scenes(s, 3, {
    most: 4,
    threads: 2,
  }))
    for (let i = 0; i < given.length; i += 16)
      for (const shader of [good, plain]) {
        const what = `${name}, ${scene}${shader === good ? "" : ", plainly"}`;
        const thread = given.slice(i, i + 16);
        let c;
        try {
          c = t.compared(s, world, thread, (outputs) =>
            t.runThread(shader, outputs, world, thread, {
              samples,
              exact: true,
            }),
          );
        } catch (e) {
          ok(false, `${what}: ${e.stack}`);
          continue;
        }
        lanes += c.lanes;
        hanging += c.hanging;
        const [fault] = [...c.ran.faults, ...c.ran.hazards];
        ok(fault === undefined, () => `${what}: ${JSON.stringify(fault)}`);
        ok(c.wrong.length === 0, () => `${what}: ${c.wrong[0]}`);
      }
}
console.log(`${lanes} lanes, ${hanging} hang on rounding`);
ok(hanging <= lanes / 50, `${hanging} of ${lanes} lanes hang on rounding`);
done();
