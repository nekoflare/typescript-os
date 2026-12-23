// Programs made by hand (samples.ts), run as ir.ts says they're meant
// (program.ts), against the same in JavaScript; and what verify() finds.
import { counting, load } from "./load.mjs";

const { samples, run, ir } = await load(`
  export { samples } from "./tests/xe2/samples";
  export { run } from "./tests/xe2/program";
  export * as ir from "./src/gfx/xe2/ir";`);
const { ok, done } = counting("program");
const { bitsOf, floatOf } = ir;

const [whole, copy, sums, stacked] = samples();
const world = { buffers: new Map(), textures: new Map(), samplers: new Map() };

for (let i = 0; i < 3; i++) {
  const { outputs } = run(whole, world, () => i);
  const [x, y] = [(i & 1) * 2, (i >> 1) * 2];
  ok(
    outputs.map(floatOf).join() === [x * 2 - 1, 1 - y * 2, 0, 1, x, y].join(),
    `whole ${i}`,
  );
}

const texels = new Uint32Array(4 * 4 * 4);
for (let i = 0; i < 64; i++) texels[i] = bitsOf(i / 64);
world.textures.set("1.1", {
  width: 4,
  height: 4,
  samples: 1,
  scalar: "f32",
  texels,
});
world.samplers.set("1.0", { linear: true });
{
  const at = (u, v) =>
    run(copy, world, (x) => bitsOf(x.comp === 0 ? u : v)).outputs.map(floatOf);
  ok(at(0.375, 0.125)[0] === 4 / 64, "copy: a texel's middle");
  ok(at(0.25, 0.125)[1] === 3 / 64, "copy: between two");
  ok(at(2, 2)[2] === 62 / 64 && at(0, 0)[3] === 1, "copy: beyond the edges");
}

const N = 9;
const storage = new Uint32Array(400);
for (let i = 0; i < 400; i++) storage[i] = bitsOf((i * 37) % 11);
world.buffers.set("0.0", Uint32Array.of(0, N, 0, 0));
world.buffers.set("0.1", storage);
for (let x = 0; x < 16; x++)
  for (let y = 0; y < 9; y++) {
    let sum = 0;
    let i = 0;
    for (; i < N; i++) {
      if (((x + i) & 1) === 0) continue;
      const at = (y * 3 + i) * 4;
      sum += floatOf(storage[at]) * floatOf(storage[at + 3]);
      if (sum > 100) break;
    }
    const r = run(sums, world, (k) => bitsOf((k.comp === 0 ? x : y) + 0.5));
    const right =
      x % 7 === 0
        ? !r.alive
        : r.alive &&
          floatOf(r.outputs[0]) === sum &&
          floatOf(r.outputs[1]) === Math.fround(Math.sqrt(sum)) &&
          floatOf(r.outputs[2]) === i;
    ok(right, () => `sums ${x}, ${y}: ${r.outputs.map(floatOf)}, not ${sum}`);
  }

for (let n = 0; n < 32; n++) {
  let sum = 0;
  for (let i = n - 1; i >= 0; i--) sum = ((sum << 1) + i * i) ^ i ^ n;
  const { outputs } = run(stacked, world, () => bitsOf(n + 0.5));
  ok(outputs[0] === sum >>> 0 && outputs[1] === n, `stacked ${n}`);
}

// What isn't a program.
const refused = (what, change) => {
  const p = samples()[2];
  change(p);
  let said = "";
  try {
    ir.verify(p, "test");
  } catch (e) {
    said = e.name;
  }
  ok(said === "CompilerError", `${what} wasn't found`);
};
refused("a missing end", (p) => p.body.pop());
refused("a wrong type", (p) => {
  p.body.find((n) => n.k === "set").value = ir.float(1);
});
refused("a value from inside a block", (p) => {
  const inner = p.body.find((n) => n.k === "loop").body[0].dst;
  p.body[p.body.length - 1].outputs[0] = { ...inner, type: "f32" };
});
refused("a second value", (p) => p.body.splice(3, 0, p.body[2]));
refused("a break in no loop", (p) => p.body.unshift({ k: "break", line: 1 }));
for (const p of samples())
  ok(ir.print(p).includes(p.entryPoint), "it isn't shown");

// Every operation has a meaning, and the types it says.
const LETTERS = {
  f: "f32",
  i: "i32",
  u: "u32",
  b: "bool",
  n: "i32",
  "*": "u32",
};
for (const [op, types] of Object.entries(ir.OPS)) {
  if (op === "bits") continue;
  const [takes, gives] = types.split(":");
  const args = [...takes].map((t) => LETTERS[t]);
  ok(ir.mistyped(op, LETTERS[gives], args) === null, `${op}'s types`);
  const ones = args.map((t) => ir.constant(t, 1).bits);
  const x = ir.evaluate(op, ones);
  ok(x === x >>> 0, () => `${op} of ones is ${x}`);
}
const is = (op, args, right) => {
  const x = ir.evaluate(op, args);
  ok(x === right >>> 0, () => `${op}(${args}) is ${x}, not ${right}`);
};
is("ubfe", [0xabcd1234, 8, 8], 0x12);
is("ibfe", [0xabcd1234, 24, 8], 0xffffffab);
is("ubfe", [0xabcd1234, 0, 32], 0xabcd1234);
is("bitrev", [1], 0x80000000);
is("popcount", [0xf0f00001], 9);
is("f2u", [bitsOf(-3)], 0);
is("f2i", [bitsOf(3e9)], 0x7fffffff);
is("f2i", [bitsOf(NaN)], 0);
is("fround", [bitsOf(2.5)], bitsOf(2));
is("asr", [0x80000000, 4], 0xf8000000);
is("ilt", [0xffffffff, 0], 0xffffffff);
is("ult", [0xffffffff, 0], 0);
is("idiv", [-7 >>> 0, 2], -3);
is("irem", [-7 >>> 0, 2], -1);
is("umulh", [0xffffffff, 0xffffffff], 0xfffffffe);
is("umulh", [0x12345678, 0x9abcdef0], 0x0b00ea4e);
is("fmin", [bitsOf(NaN), bitsOf(1)], bitsOf(1));
done();
