// What src/gfx/xe2/workarounds.ts puts between instructions: where it has to
// be something, and nowhere else. (eu/ finds what's left of it in whole
// shaders: compiled.test.mjs.)
import { counting, load } from "./load.mjs";

const g = await load(`
  export * from "./src/gfx/xe2/machine";
  export { ONE, instruction } from "./src/gfx/xe2/emit";
  export { avoidFaults } from "./src/gfx/xe2/workarounds";`);
const { ok, done } = counting("workarounds");
const { grf, scalar, to, accumulator, nothing, imm } = g;
const i = (op, dst, src, more = {}) => g.instruction(op, to(dst), src, more);
const loop = g.instruction("do", null, []);

/** How many are put in, all of them before the last one. */
function tried(what, insts, wanted) {
  const code = { insts };
  g.avoidFaults(code);
  const more = code.insts.length - insts.length;
  ok(more === wanted, `${what}: ${more} more, not ${wanted}`);
  ok(code.insts.at(-1) === insts.at(-1), `${what}: the last isn't the last`);
  if (wanted === 1) {
    const m = code.insts.at(-2);
    ok(
      m.op === "mov" && m.noMask && m.exec === 8 && g.isNothing(m.dst),
      `${what}: it isn't one that does nothing`,
    );
  }
}
const f = (nr, byte = 0) => grf(nr, "f", byte);
const mul = (dst, a, b, more) => i("mul", f(dst), [a, b], more);
const whole = mul(5, f(6), f(4));

tried("one value, then all", [mul(9, f(2), scalar(f(4))), whole], 1);
tried("another value of it", [mul(9, f(2), scalar(f(4, 32))), whole], 1);
tried("it's written between", [mul(4, f(2), scalar(f(4))), whole], 1);
tried("one for one lane", [mul(9, f(2), scalar(f(4, 8)), g.ONE), whole], 1);
tried("mac", [i("mac", f(9), [f(2), scalar(f(4))]), whole], 1);
tried("all, then one value", [whole, mul(9, f(2), scalar(f(4)))], 0);
tried("all, twice", [whole, mul(9, f(2), f(4))], 0);
tried("another register", [mul(9, f(2), scalar(f(3))), whole], 0);
tried("as first factor", [mul(9, scalar(f(4)), f(2)), whole], 0);
tried("an immediate", [mul(9, f(2), imm("f", 0x3f800000)), whole], 0);
tried(
  "something between",
  [mul(9, f(2), scalar(f(4))), i("mov", f(8), [f(7)]), whole],
  0,
);
tried(
  "a loop between, which is nothing",
  [mul(9, f(2), scalar(f(4))), loop, whole],
  1,
);
tried("a sum", [i("add", f(9), [f(2), scalar(f(4))]), whole], 0);
tried(
  "another pipe's",
  [i("mul", grf(9, "d"), [grf(2, "d"), scalar(grf(4, "uw"))]), whole],
  0,
);
// A long product: the first half has the lower words of what the second has whole.
const words = { ...grf(4, "uw"), vstride: 2 };
const low = i("mul", accumulator(0, "d"), [grf(2, "d"), words]);
const high = i("macl", grf(9, "d"), [grf(2, "d"), grf(4, "d")]);
tried("mul and macl", [low, high], 0);
tried(
  "a sum and macl",
  [i("add", grf(8, "d"), [grf(2, "d"), grf(4, "d")]), high],
  1,
);
tried("a copy and macl", [i("mov", grf(8, "d"), [grf(4, "d")]), high], 0);
tried(
  "two halves",
  [i("mach", grf(8, "d"), [grf(2, "d"), scalar(grf(4, "d"))]), high],
  1,
);

/** Where there's a nop then: before which instructions. */
function nops(what, ops, wanted) {
  const code = {
    insts: ops
      .split(" ")
      .map((op) =>
        op === "mov"
          ? i("mov", f(8), [f(7)])
          : g.instruction(op, null, [], { line: 7 }),
      ),
  };
  g.avoidFaults(code);
  const got = code.insts.map((x) => x.op).join(" ");
  ok(got === wanted, `${what}: ${got}`);
}
nops("endif", "do if mov endif while", "do if mov endif nop while");
nops("break", "do mov break while", "do mov break nop while");
nops("cont", "do mov cont while", "do mov cont nop while");
nops("else", "do if mov else endif while", "do if mov else endif nop while");
nops("an inner loop", "do do mov while while", "do do mov while nop while");
nops("nothing in it", "mov do while", "mov do nop while");
nops(
  "something between",
  "do if mov endif mov while",
  "do if mov endif mov while",
);
nops(
  "not a loop's end",
  "do mov while if mov endif",
  "do mov while if mov endif",
);
done();
