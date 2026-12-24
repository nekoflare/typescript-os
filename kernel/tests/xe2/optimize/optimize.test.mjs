// optimize/ against random programs (random.ts), those made by hand
// (samples.ts), and the desktop's shaders: before and after, and after each
// pass, they do the same; and what's said to be uniform is (lanes.ts).
//
//   node tests/xe2/optimize/optimize.test.mjs [HOW MANY [SEED]]
import { counting, load, random } from "../load.mjs";

const {
  differs,
  divide,
  given,
  ir,
  optimize,
  program,
  run,
  runLanes,
  samples,
  uniformity,
  world,
} = await load(`
  export * as ir from "./src/gfx/xe2/ir";
  export { optimize } from "./src/gfx/xe2/optimize";
  export { divide } from "./src/gfx/xe2/optimize/divide";
  export { uniformity } from "./src/gfx/xe2/optimize/uniform";
  export { program, world, given } from "./tests/xe2/optimize/random";
  export { runLanes } from "./tests/xe2/optimize/lanes";
  export { samples } from "./tests/xe2/samples";
  export { differs } from "./tests/xe2/world";
  export { run } from "./tests/xe2/program";`);
const { ok, done } = counting("optimize");
const { Builder, print, verify } = ir;

const count = (p) => {
  let n = 0;
  ir.each(p.body, () => n++);
  return n;
};
/** Null, or the first pass after which it isn't the same any more, and how. */
function wrong(make, how, around, lanes) {
  const before = make();
  verify(before, "random");
  const right = lanes.map((g) => run(before, around, g));
  const against = (p, what) => {
    try {
      verify(p, what);
      for (let i = 0; i < lanes.length; i++) {
        const is = run(p, around, lanes[i]);
        const d = differs(p.outputs, right[i], is, how.exact ? 0 : how.within);
        if (d !== null) return `${what}, lane ${i}: ${d}`;
      }
    } catch (e) {
      return `${what}: ${e.stack}`;
    }
    return null;
  };
  const together = (p, what) => {
    uniformity(p);
    try {
      const all = runLanes(p, around, lanes);
      for (let i = 0; i < lanes.length; i++) {
        const alone = run(p, around, lanes[i]);
        const d = differs(p.outputs, alone, all[i], 0);
        if (d !== null) return `${what}, together, lane ${i}: ${d}`;
      }
    } catch (e) {
      return `${what}, together: ${e.message}`;
    }
    return null;
  };
  const plain = together(make(), "as it was");
  if (plain !== null) return plain;
  const p = make();
  let found = null;
  let passes = 0;
  try {
    optimize(p, {
      exact: how.exact,
      watch: (pass) => (found ??= against(p, `${pass} (${++passes})`)),
    });
  } catch (e) {
    return e.stack;
  }
  found ??= against(p, "optimize") ?? together(p, "optimize");
  how.sizes?.push([count(before), count(p)]);
  return found;
}

const [many = 1500, first = 1] = process.argv.slice(2).map(Number);
const sizes = [];
for (let seed = first; seed < first + many; seed++)
  for (const kind of ["all", "whole", "cells"]) {
    const r = random(seed * 2 + 1e6);
    const around = world(r, kind);
    const lanes = Array.from({ length: 8 }, () => given(r, kind));
    const how = { exact: kind !== "whole", within: 0, sizes };
    const make = () => program(random(seed), kind);
    const what = wrong(make, how, around, lanes);
    if (!ok(what === null, () => `${kind} ${seed}: ${what}`))
      if (process.env.SHOW) {
        console.log(print(make()));
        process.exit(1);
      }
  }
const sum = (i) => sizes.reduce((n, s) => n + s[i], 0);
console.log(`(random: ${sum(0)} nodes, ${sum(1)} after)`);

// What's rare in those, and what has to come of some.
const { constant, evaluate, FALSE, float, TRUE, u32 } = ir;
const empty = { buffers: new Map(), textures: new Map(), samplers: new Map() };
/** A vertex's program: `body` is given a Builder and the attribute's value (u32), and gives back what it ends with. */
function made(body) {
  const p = {
    ...{ stage: "vertex", entryPoint: "made", bindings: [], cells: [] },
    ...{ stacks: [], body: [], next: 0 },
    inputs: [{ kind: "attribute", location: 0, comp: 0, type: "u32" }],
    outputs: [{ kind: "varying", location: 0, comp: 0, type: "u32" }],
  };
  const b = new Builder(p, p.body);
  const x = b.temp("u32");
  b.push({ k: "input", dst: x, input: 0, line: 1 });
  const out = body(b, x, p);
  b.push({ k: "finish", alive: null, outputs: [out], line: 9 });
  verify(p, "made");
  return p;
}
const values = [0, 1, 2, 3, 6, 7, 100, 0xffffffff].map((v) => () => v);
/** Tries it, and gives back what it became. */
function tried(name, body, around = empty) {
  const what = wrong(
    () => made(body),
    { exact: true, within: 0 },
    around,
    values,
  );
  ok(what === null, () => `${name}: ${what}`);
  const p = made(body);
  optimize(p);
  uniformity(p);
  return p;
}
const all = (p) => {
  const nodes = [];
  ir.each(p.body, (n) => nodes.push(n));
  return nodes;
};
const has = (p, k) => all(p).filter((n) => n.k === k || n.op === k).length;
const leave = (b, k) => () => b.push({ k, line: b.line });

{
  // Some wait for the next turn while the others leave: what those leave with
  // isn't what the first get.
  const p = tried("a break after a continue", (b, x) => {
    const [i, c] = [b.cell("u32", "i"), b.cell("u32", "c")];
    b.set(i, u32(0));
    b.set(c, u32(9));
    b.loop(() => {
      const now = b.get(i);
      b.set(i, b.op("iadd", [now, u32(1)]));
      b.set(c, now);
      b.if(b.op("ult", [now, b.op("and", [x, u32(3)])]), () =>
        b.push({ k: "continue", line: 2 }),
      );
      b.push({ k: "break", line: 3 });
    });
    return b.get(c);
  });
  ok(!p.cells.some((c) => c.name === "c" && c.uniform), "c is uniform");
}
{
  const p = tried("and, or", (b, x) => {
    const c = b.cell("u32", "c");
    b.set(c, u32(0));
    const [one, two] = [
      b.op("ult", [x, u32(3)]),
      b.op("ine", [b.op("and", [x, u32(1)]), u32(0)]),
    ];
    const add = (v, by) => () =>
      b.if(v, () =>
        b.set(c, b.op("iadd", [b.op("imul", [b.get(c), x]), u32(by)])),
      );
    // (Too much for selects.)
    const more = () => {
      for (let i = 0; i < 8; i++)
        b.set(c, b.op("xor", [b.op("imul", [b.get(c), x]), u32(i + 5)]));
    };
    for (const op of ["band", "bor"])
      b.if(
        b.op(op, [one, two]),
        () => [more, add(one, 1), add(two, 2)].forEach((f) => f()),
        () => [more, add(one, 4), add(two, 8)].forEach((f) => f()),
      );
    return b.get(c);
  });
  ok(has(p, "if") > 0, "and, or: no if is left");
}
{
  // As front/ makes of a function with returns in it.
  const p = tried("a loop of one turn", (b, x) => {
    const r = b.cell("u32", "r");
    b.loop(() => {
      b.if(b.op("ult", [x, u32(2)]), () => {
        b.set(r, u32(5));
        leave(b, "break")();
      });
      const y = b.op("imul", [x, x]);
      b.if(b.op("ult", [y, u32(50)]), () => {
        b.set(r, y);
        leave(b, "break")();
      });
      b.set(r, b.op("iadd", [y, u32(1)]));
      leave(b, "break")();
    });
    return b.get(r);
  });
  ok(has(p, "loop") + has(p, "if") + p.cells.length === 0, "it's still a loop");
}
{
  const p = tried("a continue that counts", (b, x) => {
    const [i, sum] = [b.cell("u32", "i"), b.cell("u32", "sum")];
    b.set(i, u32(0));
    b.set(sum, u32(0));
    b.loop(() => {
      const now = b.get(i);
      b.if(b.op("uge", [now, u32(5)]), leave(b, "break"));
      const next = () => b.set(i, b.op("iadd", [now, u32(1)]));
      b.if(b.op("ieq", [b.op("and", [x, now]), u32(0)]), () => {
        next();
        leave(b, "continue")();
      });
      for (let k = 0; k < 4; k++)
        b.set(sum, b.op("imul", [b.op("xor", [b.get(sum), now]), x]));
      next();
    });
    return b.get(sum);
  });
  const i = p.cells.find((c) => c.name === "i");
  ok(has(p, "continue") === 0 && i?.uniform === true, "i isn't uniform");
  ok(all(p).find((n) => n.k === "loop")?.uniform === true, "nor is the loop");
}
for (const how of ["break", "continue"])
  tried(`the same set on both sides, and a ${how} after one`, (b, x) => {
    const [i, c] = [b.cell("u32", "i"), b.cell("u32", "c")];
    const [last, sum] = [b.cell("u32", "last"), b.cell("u32", "sum")];
    for (const cell of [i, c, last, sum]) b.set(cell, u32(0));
    b.loop(() => {
      const now = b.get(i);
      b.set(last, b.get(c));
      b.if(b.op("uge", [now, u32(3)]), leave(b, "break"));
      b.set(i, b.op("iadd", [now, u32(1)]));
      b.if(
        b.op("ult", [x, u32(7)]),
        () => {
          b.set(c, u32(7));
          b.if(b.op("ult", [now, x]), leave(b, how));
        },
        () => b.set(c, u32(7)),
      );
      b.set(sum, b.op("iadd", [b.op("imul", [b.get(sum), x]), b.get(c)]));
      b.set(c, now);
    });
    const all = b.op("imul", [b.get(sum), u32(100)]);
    return b.op("iadd", [
      b.op("iadd", [b.op("imul", [b.get(last), u32(10)]), b.get(c)]),
      all,
    ]);
  });
tried("the same set on both sides, but not last", (b, x) => {
  const [i, c] = [b.cell("u32", "i"), b.cell("u32", "c")];
  b.set(c, x);
  b.if(
    b.op("ult", [x, u32(4)]),
    () => {
      b.set(c, u32(1));
      b.set(i, u32(0));
      b.loop(() => {
        const now = b.get(i);
        b.if(b.op("uge", [now, x]), leave(b, "break"));
        b.set(c, b.op("iadd", [b.op("imul", [b.get(c), x]), now]));
        b.set(i, b.op("iadd", [now, u32(1)]));
      });
    },
    () => b.set(c, u32(1)),
  );
  return b.get(c);
});
{
  const p = tried("nobody's", (b, x) => {
    const [i, c] = [b.cell("u32", "i"), b.cell("u32", "c")];
    b.set(i, u32(0));
    b.loop(() => {
      b.if(b.op("uge", [b.get(i), u32(9)]), leave(b, "break"));
      b.set(c, b.op("imul", [b.get(i), x]));
      b.set(i, b.op("iadd", [b.get(i), u32(1)]));
    });
    return x;
  });
  ok(all(p).length === 2 && p.cells.length === 0, "it's still there");
}
{
  const buffer = { kind: "uniform", group: 0, binding: 0, name: "u" };
  const around = {
    ...empty,
    buffers: new Map([
      ["0.0", Uint32Array.from({ length: 28 }, (_, i) => i * i)],
    ]),
  };
  const p = tried(
    "a uniform buffer",
    (b, x, p) => {
      const u = { ...buffer, scalar: "f32", multisampled: false, size: 112 };
      p.bindings.push(u);
      let sum = x;
      for (const at of [16, 4, 80, 108, 4]) {
        const dst = b.temp("u32");
        b.push({ k: "load", dst: [dst], binding: u, offset: u32(at), line: 2 });
        sum = b.op("iadd", [b.op("imul", [sum, u32(3)]), dst]);
      }
      return sum;
    },
    around,
  );
  const loads = all(p).filter((n) => n.k === "load");
  ok(
    loads.every((n) => n.offset.bits + 4 * n.dst.length <= 112),
    "it's read beyond its end",
  );
  ok(loads.length === 2, () => `${loads.length} loads`);
}
{
  const p = tried("constants", (b, x) => {
    const y = b.op("iadd", [b.op("iadd", [x, u32(5)]), u32(0xfffffffb)]);
    const z = b.op("select", [TRUE, y, x]);
    const c = b.op("band", [b.op("uge", [z, u32(0)]), b.op("bnot", [FALSE])]);
    return b.op("select", [c, b.op("imul", [z, u32(1)]), u32(7)]);
  });
  ok(all(p).length === 2, () => print(p));
}

// Division, by every small constant and some that take 33 bits, and by what
// isn't one.
const divisors = [641, 6700417, 0x7fffffff, 0x80000000, 0x80000001, 0xfffffffe];
for (let d = 1; d < 70; d++) divisors.push(d);
divisors.push(0xffffffff);
const numbers = [
  0, 1, 2, 3, 99, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff,
];
const r = random(7);
for (let i = 0; i < 40; i++) numbers.push(Math.floor(r() * 2 ** 32));
for (const op of ["udiv", "urem", "idiv", "irem"])
  for (const d of divisors) {
    const type = op[0] === "u" ? "u32" : "i32";
    const divided = () =>
      made((b, x) => {
        const n = b.op("bits", [x], type);
        return b.op("bits", [b.op(op, [n, constant(type, d)])], "u32");
      });
    const plain = divided();
    divide(plain);
    const good = divided();
    optimize(good, { exact: true });
    ok(![plain, good].some((p) => has(p, op) > 0), `${op} is still there`);
    // (The divisor from a buffer.)
    const unknown = made((b, x, p) => {
      const u = {
        ...{ kind: "uniform", group: 0, binding: 0, name: "d", size: 4 },
        ...{ scalar: "f32", multisampled: false },
      };
      p.bindings.push(u);
      const by = b.temp(type);
      b.push({ k: "load", dst: [by], binding: u, offset: u32(0), line: 2 });
      return b.op("bits", [b.op(op, [b.op("bits", [x], type), by])], "u32");
    });
    optimize(unknown);
    const around = { ...empty, buffers: new Map([["0.0", Uint32Array.of(d)]]) };
    for (const n of numbers) {
      // (Too big a quotient is nobody's.)
      if (type === "i32" && n === 0x80000000 && d === 0xffffffff) continue;
      const right = evaluate(op, [n, d]);
      for (const p of [plain, good, unknown]) {
        const [is] = run(p, around, () => n).outputs;
        ok(is === right, () => `${op}(${n}, ${d}) is ${is}, not ${right}`);
      }
    }
  }

// pow, by products and by logarithms; with nothing that's exact.
for (const y of [1, 2, 3, 5, 8, 0.5, 60, 2.2]) {
  const body = (b, x) => {
    const base = b.op("fmul", [b.op("u2f", [x]), float(0.01)]);
    return b.op("bits", [b.op("fpow", [base, float(y)])], "u32");
  };
  const p = made(body);
  optimize(p);
  ok(has(p, "fpow") === 0, "fpow is still there");
  for (const n of [0, 1, 7, 50, 99, 100, 130]) {
    const right = Math.fround(n * 0.01) ** y;
    const is = ir.floatOf(run(p, empty, () => n).outputs[0]);
    const near = Math.abs(is - right) <= 2e-5 * Math.max(right, 1e-6);
    ok(near, () => `pow(${n / 100}, ${y}) is ${is}, not ${right}`);
  }
}

// Those made by hand.
const [, , sums, stacked] = samples();
for (const p of [sums, stacked]) optimize(p);
uniformity(sums);
const load1 = all(sums).find((n) => n.k === "load");
ok(
  load1.dst.some((t) => t?.uniform),
  "sums: how many isn't uniform",
);
ok(has(stacked, "continue") === 0, "stacked still has a continue");
done();
