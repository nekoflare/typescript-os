// Loops whose last thing is a break for some lanes, on the simulated EU: their
// `while` goes by that one's flag, which nobody has made for lanes that come
// there by a `continue`. Programs made at random have continues before such an
// end, in ifs and with loops in between that have their own, and every lane
// has to come to what ../../../src/gfx/xe2/ir.ts says it does.
//
//   node tests/xe2/select/loops.test.mjs [HOW MANY [SEED]]     (from kernel/)
//
// SHOW=1 in the environment prints the first that's wrong.
import { counting, load, random } from "../load.mjs";

const t = await load(`
  export * as ir from "./src/gfx/xe2/ir";
  export { samplersOf, surfacesOf } from "./src/gfx/xe2/compiled";
  export { select } from "./src/gfx/xe2/select";
  export { optimize } from "./src/gfx/xe2/optimize";
  export { uniformity } from "./src/gfx/xe2/optimize/uniform";
  export { factsOf } from "./src/gfx/xe2/messages/payload";
  export { allocate } from "./src/gfx/xe2/registers";
  export { addWaits } from "./src/gfx/xe2/waits";
  export { avoidFaults } from "./src/gfx/xe2/workarounds";
  export { encode } from "./src/gfx/xe2/encode";
  export { runThread } from "./tests/xe2/eu";
  export { run } from "./tests/xe2/program";
  export { differs } from "./tests/xe2/world";`);
const { ok, done } = counting("loops");
const { Builder, float, u32 } = t.ir;

/** What compile.ts does, for a program that no text was of: instructions, and what runs. */
function compiled(p) {
  const code = t.select(p);
  const { insts } = code;
  const statistics = t.allocate(code, 128, true);
  t.avoidFaults(code);
  t.addWaits(code, "needed");
  const real = code.insts.filter((i) => i.op !== "do");
  const shader = {
    ...{ stage: p.stage, entryPoint: p.entryPoint, code: t.encode(code.insts) },
    ...{ surfaces: t.surfacesOf(p), samplers: t.samplersOf(p), scratch: 0 },
    ...{ start: code.payload.start, ...t.factsOf(p), statistics, text: null },
    lines: Uint16Array.from(real, (i) => i.line),
  };
  return { insts, shader };
}

/** A vertex shader, whose lanes are given any numbers and give some back. */
function program(name, count, body) {
  const each = (list, make) => list.map((comp) => make(comp));
  const all = Array.from({ length: count }, (_, comp) => comp);
  const p = {
    ...{ stage: "vertex", entryPoint: name, bindings: [], cells: [] },
    ...{ stacks: [], body: [], next: 0 },
    inputs: each(all, (comp) => ({
      ...{ kind: "attribute", location: 0, comp, type: "u32" },
    })),
    outputs: [
      ...each([0, 1, 2, 3], (comp) => ({
        kind: "position",
        comp,
        type: "f32",
      })),
      ...each(all, (comp) => ({
        ...{ kind: "varying", location: 0, comp, type: "u32" },
      })),
    ],
  };
  const b = new Builder(p, p.body);
  b.line = 1;
  const given = all.map((input) => {
    const dst = b.temp("u32");
    b.push({ k: "input", dst, input, line: 1 });
    return dst;
  });
  const values = body(b, given);
  const position = [0, 0, 0, 1].map((x) => float(x));
  b.push({
    k: "finish",
    alive: null,
    outputs: [...position, ...values],
    line: 9,
  });
  t.ir.verify(p, name);
  return p;
}
/** Runs it for 16 lanes, against what it's meant to do: what's wrong, or null. */
function wrongOf(p, lanes) {
  const world = {
    ...{ buffers: new Map(), textures: new Map() },
    samplers: new Map(),
  };
  const given = lanes.map((g) => (x) => g[x.comp]);
  const { shader } = compiled(p);
  const ran = t.runThread(shader, p.outputs, world, given, { most: 2e5 });
  const [fault] = [...ran.faults, ...ran.hazards];
  if (fault !== undefined) return `at ${fault.at}: ${fault.what}`;
  for (let i = 0; i < given.length; i++) {
    const right = t.run(p, world, given[i]);
    const d = t.differs(p.outputs, right, ran.results[i], 0);
    if (d !== null) return `lane ${i}: ${d}`;
  }
  return null;
}

const leave = (b, k) => () => b.push({ k, line: 1 });

/** Counts cells up and down; goes on in the middle for some; and leaves at the end. */
function made(r) {
  const pick = (list) => list[Math.floor(r() * list.length)];
  const chance = (x) => r() < x;
  return program("made", 3, (b, given) => {
    const cells = given.map((v, i) => {
      const c = b.cell("u32", `c${i}`);
      b.set(c, v);
      return c;
    });
    /** Turns that are left, of all loops: they'd have no end otherwise. */
    const fuel = b.cell("u32", "fuel");
    b.set(fuel, u32(pick([5, 20, 60])));
    const any = () => (chance(0.7) ? b.get(pick(cells)) : u32(pick([1, 3, 6])));
    const test = () => {
      const bits = b.op("and", [any(), u32(pick([1, 3, 6]))]);
      const v = b.op(pick(["ieq", "ine", "ult"]), [bits, u32(pick([0, 1, 2]))]);
      return chance(0.2) ? b.op("bnot", [v]) : v;
    };
    const change = () =>
      b.set(pick(cells), b.op(pick(["iadd", "xor"]), [any(), any()]));
    const loop = (deep) =>
      b.loop(() => {
        const left = b.get(fuel);
        b.if(b.op("ieq", [left, u32(0)]), leave(b, "break"));
        b.set(fuel, b.op("iadd", [left, u32(-1)]));
        const goOn = () =>
          b.if(test(), () => {
            if (chance(0.5)) change();
            leave(b, "continue")();
          });
        for (let n = 1 + Math.floor(r() * 4); n > 0; n--) {
          const what = r();
          if (what < 0.35) change();
          else if (what < 0.6) goOn();
          else if (what < 0.75)
            b.if(test(), () => (chance(0.5) ? goOn() : change()), change);
          else if (what < 0.85) b.if(test(), leave(b, "break"));
          else if (deep < 2) loop(deep + 1);
        }
        const last = test();
        if (chance(0.6)) b.if(last, leave(b, "break"));
        else b.if(last, () => {}, leave(b, "break"));
      });
    loop(0);
    return cells.map((c) => b.get(c));
  });
}

const counted = Array.from({ length: 16 }, (_, i) => [i]);

// Only continues of its own keep a loop from having the short end.
for (const [own, inner] of [
  [false, false],
  [false, true],
  [true, false],
]) {
  const p = program("ends", 1, (b, [x]) => {
    const c = b.cell("u32", "c");
    b.set(c, x);
    const step = (goesOn, most) => {
      b.set(c, b.op("iadd", [b.get(c), u32(1)]));
      const odd = b.op("ine", [b.op("and", [b.get(c), u32(1)]), u32(0)]);
      if (goesOn) b.if(odd, leave(b, "continue"));
      return () => b.if(b.op("uge", [b.get(c), u32(most)]), leave(b, "break"));
    };
    b.loop(() => {
      const end = step(own, 40);
      b.loop(() => step(inner, 20)());
      end();
    });
    return [b.get(c)];
  });
  const { insts } = compiled(p);
  const ends = insts.filter((i) => i.op === "while");
  const short = ends.map((i) => i.predicate !== null);
  const right = JSON.stringify([!inner, !own]);
  ok(JSON.stringify(short) === right, () => `ends: ${short}, not ${right}`);
  const w = wrongOf(p, counted);
  ok(w === null, () => `ends, ${own}, ${inner}: ${w}`);
}

const [many = 400, first = 1] = process.argv.slice(2).map(Number);
for (let seed = first; seed < first + many; seed++)
  for (const optimized of [false, true]) {
    const p = made(random(seed));
    if (optimized) {
      t.optimize(p, { exact: true });
      t.uniformity(p);
    }
    const r = random(seed * 3 + 1);
    const lanes = Array.from({ length: 16 }, () =>
      p.inputs.map(() => Math.floor(r() * 12)),
    );
    let w;
    try {
      w = wrongOf(p, lanes);
    } catch (e) {
      w = e.stack;
    }
    const what = `${seed}${optimized ? ", optimized" : ""}`;
    if (ok(w === null, () => `${what}: ${w}`) || !process.env.SHOW) continue;
    console.log(t.ir.print(p), JSON.stringify(lanes));
    process.exit(1);
  }
done();
