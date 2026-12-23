// The simulated EU (index.ts) by itself: instructions whose results are
// known, control flow, and above all that it finds what's wrong, as nobody
// else would before the card does: waits that are missing, registers nobody
// wrote, payloads that aren't any.
//
//   node tests/xe2/eu/eu.test.mjs     (from kernel/)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { counting, load } from "../load.mjs";

const g = await load(
  `
  export * from "./src/gfx/xe2/machine";
  export { instruction } from "./src/gfx/xe2/emit";
  export { encode, decode, shown } from "./src/gfx/xe2/encode";
  export { toWords } from "./src/gfx/xe2/encode/words";
  export { runThread } from "./tests/xe2/eu";
  export { mesaShader } from "./tests/xe2/eu/mesa";
  export { scenes } from "./tests/xe2/scenes";
  export { interfaceOf } from "./tests/xe2/judge";
  export { shaders } from "./tests/xe2/shaders";`,
  { machineInfo: () => ({ cpu: "" }) },
);
const { ok, done } = counting("eu");
const { grf, imm, scalar, to, as, negated, absolute, nothing } = g;

const floats = new Float32Array(1);
const words = new Uint32Array(floats.buffer);
const bits = (x) => ((floats[0] = x), words[0]);
const f = (x) => imm("f", bits(x));

// ---------------------------------------------------------------- a thread

const ALL = { distance: 1, pipe: "A", token: 0, mode: "" };
const at = (distance, pipe = "") => ({ distance, pipe, token: 0, mode: "" });
const token = (n, mode) => ({ distance: 0, pipe: "", token: n, mode });
const i = (op, dst, src, more = {}) => {
  const made = g.instruction(op, dst === null ? null : to(dst), src, more);
  return Object.assign(made, { wait: more.wait ?? ALL }, more.rest ?? {});
};
const ONE = { exec: 1, noMask: true };
/** Four registers to the target, and the end. */
const finish = (first, wait = ALL, more = {}) =>
  i("sendc", nothing(), [grf(first, "ud"), nothing()], {
    wait,
    send: {
      ...{ sfid: 5, desc: 0x08031000, descFrom: null },
      ...{ ex: 0, exFrom: null, exExtra: 0, bindless: false },
      ...{ lengths: [4, 0, 0], eot: true, pure: false, what: "" },
      ...more,
    },
  });
/** A block of 16 words of a buffer, or a word for each lane. */
const loaded = (dst, address, block, wait, more = {}) =>
  i("send", grf(dst, "ud"), [grf(address, "ud"), nothing()], {
    ...(block ? ONE : {}),
    wait,
    send: {
      ...{ sfid: 15, desc: block ? 0x6210d500 : 0x62100500, descFrom: null },
      ...{ ex: 0x01000000, exFrom: null, exExtra: 0, bindless: false },
      ...{ lengths: [1, 0, 1], eot: false, pure: true, what: "" },
      ...more,
    },
  });
const world = {
  buffers: new Map([
    ["0.0", Uint32Array.from({ length: 64 }, (_, n) => 100 + n)],
  ]),
  textures: new Map(),
  samplers: new Map(),
};
const outputs = [0, 1, 2, 3].map((comp) => ({
  ...{ kind: "color", location: 0, comp, type: "u32" },
}));
/** Words, of what encode() wouldn't take as well: the EU has to see that by itself. */
function unrefused(insts) {
  const words = new Uint32Array(insts.length * 4);
  insts.forEach((x, n) => g.toWords(x, words.subarray(n * 4, n * 4 + 4)));
  return words;
}
/**
 * r1 has x, r2 y, both floats, of pixels 0 to 3 by 0 to 3; r20 to r23 are
 * what's told of each lane at the end.
 */
function thread(
  insts,
  { end = finish(20), covered = 0xffff, more = {}, unchecked = false } = {},
) {
  const shader = {
    ...{
      stage: "fragment",
      entryPoint: "test",
      code: unchecked ? unrefused([...insts, end]) : g.encode([...insts, end]),
    },
    surfaces: [
      { kind: "target", index: 0 },
      { kind: "uniform", group: 0, binding: 0 },
    ],
    ...{ samplers: [], scratch: 0, start: 3, vertex: null },
    fragment: {
      ...{ perspective: true, linear: false, depth: false, w: false },
      inputs: [{ location: 0, flat: false }],
      ...{ kills: false, sampleMask: false, targets: 1 },
    },
    ...{ lines: new Uint16Array(999), text: null },
    statistics: { registers: 0, spilled: 0 },
    ...more,
  };
  const given = Array.from({ length: 16 }, (_, lane) => {
    if ((covered & (1 << lane)) === 0) return null;
    const x = (lane & 1) + 2 * ((lane >> 2) & 1);
    const y = ((lane >> 1) & 1) + 2 * (lane >> 3);
    return ({ kind, comp }) => {
      if (kind === "position") return bits([x + 0.5, y + 0.5, 0, 1][comp]);
      return bits([x, y, 0, 0][comp]);
    };
  });
  return g.runThread(shader, outputs, world, given);
}
const clean = (r) => [...r.faults, ...r.hazards, ...r.unwritten];

// ---------------------------------------------------------------- instructions

const [x, y] = [grf(1, "f"), grf(2, "f")];
const NUMBER = grf(10, "d");
/** r10 has a lane's number (d), from r1 and r2 as they come: x + 4 * y. */
const setup = [
  i("mov", grf(11, "d"), [x]),
  i("mov", grf(12, "d"), [y]),
  i("shl", grf(12, "d"), [grf(12, "d"), imm("d", 2)]),
  i("add", NUMBER, [grf(11, "d"), grf(12, "d")]),
];
const numberOf = (lane) =>
  (lane & 1) +
  2 * ((lane >> 2) & 1) +
  4 * (((lane >> 1) & 1) + 2 * (lane >> 3));

/** What a few instructions make of a lane's number, in r20 (or what `type` says it's of). */
function gives(what, insts, wanted, options) {
  const zero = [21, 22, 23].map((r) => i("mov", grf(r, "ud"), [imm("ud", 0)]));
  let r;
  try {
    r = thread([...setup, ...zero, ...insts], options);
  } catch (e) {
    return ok(false, `${what}: ${e.message}`);
  }
  for (const w of clean(r)) ok(false, `${what}: ${w.at}: ${w.what}`);
  r.results.forEach(({ alive, outputs: [got] }, lane) => {
    if (!alive) return;
    const right = wanted(numberOf(lane), lane) >>> 0;
    ok(got === right, () => `${what}, lane ${lane}: ${got}, not ${right}`);
  });
}
const OUT = grf(20, "ud");
const int = (n) => imm("d", n);
const one = (op, src, wanted, more = {}) =>
  gives(op, [i(op, more.dst ?? OUT, src, more)], wanted, more.options);

one("add", [NUMBER, int(-9)], (n) => n - 9, { dst: grf(20, "d") });
one("add", [negated(NUMBER), int(4)], (n) => 4 - n, { dst: grf(20, "d") });
one("add", [absolute(grf(1, "f")), f(0.5)], (n) => bits((n & 3) + 0.5), {
  dst: grf(20, "f"),
});
one("mov", [negated(x)], (n) => -(n & 3), { dst: grf(20, "d") });
one("mov", [negated(x)], () => 0, { dst: OUT });
one("mul", [x, y], (n) => bits((n & 3) * (n >> 2)), { dst: grf(20, "f") });
one("mul", [NUMBER, imm("w", 0xffff)], (n) => -n, { dst: grf(20, "d") });
one("mad", [y, x, x], (n) => bits((n & 3) ** 2 + (n >> 2)), {
  dst: grf(20, "f"),
});
one("add3", [NUMBER, NUMBER, NUMBER], (n) => 3 * n, { dst: grf(20, "d") });
one("and", [NUMBER, negated(NUMBER)], () => 0);
one("not", [NUMBER], (n) => ~n);
one("shr", [as(NUMBER, "ud"), imm("ud", 33)], (n) => n >> 1);
one("asr", [negated(NUMBER), int(1)], (n) => -n >> 1, { dst: grf(20, "d") });
one("bfrev", [as(NUMBER, "ud")], (n) =>
  parseInt(n.toString(2).padStart(32, "0").split("").reverse().join(""), 2),
);
one(
  "cbit",
  [as(NUMBER, "ud")],
  (n) => n.toString(2).replaceAll("0", "").length,
);
one("fbl", [as(NUMBER, "ud")], (n) => (n === 0 ? -1 : Math.log2(n & -n)));
one("lzd", [as(NUMBER, "ud")], (n) => Math.clz32(n));
one(
  "bfe",
  [imm("uw", 2), as(grf(11, "d"), "ud"), as(NUMBER, "ud")],
  (n) => (n >> (n & 3)) & 3,
);
one(
  "bfn",
  [as(NUMBER, "ud"), as(NUMBER, "ud"), as(grf(11, "ud"), "ud")],
  (n) => (n & n) ^ (n & 3),
  {
    // a & b, or not both but c: any table at all, worked out bit by bit below.
    rest: { table: 0x78 },
  },
);
one("rndd", [negated(x)], (n) => bits(-(n & 3)), { dst: grf(20, "f") });
one("math", [x], (n) => bits(1 / (n & 3)), { dst: grf(20, "f"), math: "inv" });
one("sel", [NUMBER, int(5)], (n) => Math.max(n, 5), {
  ...{ dst: grf(20, "d"), condition: "ge" },
});
one("sel", [NUMBER, int(5)], (n) => Math.min(n, 5), {
  ...{ dst: grf(20, "d"), condition: "l" },
});
gives(
  "a small number for each lane",
  [
    i("mov", grf(14, "uw"), [imm("uv", 0x76543210)], { exec: 8, noMask: true }),
    i("mov", grf(14, "uw", 16), [imm("uv", 0xfedcba98)], {
      ...{ exec: 8, noMask: true },
    }),
    i("mov", OUT, [grf(14, "uw")]),
  ],
  (_, lane) => lane,
);
gives(
  "halves of registers",
  [
    i("mov", OUT, [imm("ud", 0x10002)]),
    i(
      "mov",
      { ...to(grf(20, "uw", 2)), hstride: 2 },
      [{ ...grf(10, "uw"), vstride: 2 }],
      { rest: { dst: { ...to(grf(20, "uw", 2)), hstride: 2 } } },
    ),
  ],
  (n) => n * 65536 + 2,
);
const big = 0x9e3779b9 | 0;
gives(
  "macl",
  [
    i("mul", g.accumulator(0, "d"), [NUMBER, imm("uw", big & 0xffff)]),
    i("macl", grf(20, "d"), [NUMBER, int(big)]),
  ],
  (n) => Math.imul(n, big),
);
gives(
  "mach",
  [
    i("mul", g.accumulator(0, "ud"), [
      as(NUMBER, "ud"),
      imm("uw", big & 0xffff),
    ]),
    i("mach", OUT, [as(NUMBER, "ud"), imm("ud", big)]),
  ],
  (n) => Number((BigInt(n) * BigInt(big >>> 0)) >> 32n),
);
const flagged = (flag, inverse = false, how = "normal") => ({
  predicate: { flag, inverse, how },
});
gives(
  "cmp and predicates",
  [
    i("mov", OUT, [imm("ud", 7)]),
    i("cmp", nothing("d"), [NUMBER, int(5)], { condition: "g", flag: 3 }),
    i("mov", grf(20, "d"), [NUMBER], flagged(3)),
    i("sel", grf(20, "d"), [grf(20, "d"), int(1)], flagged(3)),
    i("add", grf(20, "d"), [grf(20, "d"), int(100)], flagged(3, true)),
  ],
  (n) => (n > 5 ? n : 101),
);
gives(
  "uniform values",
  [
    i("mov", grf(15, "ud", 12), [imm("ud", 77)], ONE),
    i("mov", OUT, [scalar(grf(15, "ud", 12))]),
  ],
  () => 77,
);

// ---------------------------------------------------------------- control flow

const bare = (op, more) => i(op, null, [], more);
/** Lanes loop as often as their number says, some leave early, some leave turns out. */
const looping = [
  i("mov", grf(15, "d"), [int(0)]),
  i("mov", grf(20, "d"), [int(0)]),
  bare("do"),
  i("cmp", nothing("d"), [grf(15, "d"), NUMBER], { condition: "ge", flag: 0 }),
  bare("break", flagged(0)),
  i("add", grf(15, "d"), [grf(15, "d"), int(1)]),
  i("cmp", nothing("d"), [grf(15, "d"), int(3)], { condition: "z", flag: 1 }),
  bare("if", flagged(1)),
  bare("cont"),
  bare("else"),
  i("cmp", nothing("d"), [grf(15, "d"), int(9)], { condition: "z", flag: 2 }),
  bare("break", flagged(2)),
  bare("endif"),
  i("add", grf(20, "d"), [grf(20, "d"), grf(15, "d")]),
  bare("while"),
  i("add", grf(20, "d"), [grf(20, "d"), int(1000)]),
];
const summed = (n) => {
  let sum = 0;
  for (let k = 0; k < n;) {
    k++;
    if (k === 3) continue;
    if (k === 9) break;
    sum += k;
  }
  return sum + 1000;
};
gives("a loop", looping, summed);
gives("a loop of a few", looping, summed, { covered: 0x0c24 });
{
  const r = thread([...setup, ...looping], { covered: 0x0c24 });
  ok(
    r.results.every((o, lane) => o.alive === ((0x0c24 >> lane) & 1) > 0),
    "pixels that aren't covered are drawn",
  );
}

// ---------------------------------------------------------------- what's wrong

/** Something that has to be found, or mustn't: by the words it's told with. */
function finds(what, insts, words, options) {
  const zero = [20, 21, 22, 23].map((r) =>
    i("mov", grf(r, "ud"), [imm("ud", 0)]),
  );
  const r = thread([...zero, ...insts], options);
  const told = clean(r).map((x) => x.what);
  if (words === null) ok(told.length === 0, `${what}: ${told[0]}`);
  else
    ok(
      told.some((t) => t.includes(words)),
      () => `${what} isn't found (${told.join("; ")})`,
    );
}
const NOT = at(0);
const FLOAT = [grf(20, "f"), [x, f(1)]];
const uses = (type, wait) =>
  i("add", grf(21, type), [grf(20, type), imm(type, 1)], { wait });

finds("a read in the same pipe", [i("add", ...FLOAT), uses("f", NOT)], "F@1");
finds("one that waits", [i("add", ...FLOAT), uses("f", at(1, "F"))], null);
finds(
  "one that waits for its own pipe",
  [i("add", ...FLOAT), uses("f", at(1))],
  null,
);
finds("another pipe's", [i("add", ...FLOAT), uses("d", NOT)], "F@1");
finds("the wrong pipe", [i("add", ...FLOAT), uses("d", at(1, "I"))], "F@1");
finds(
  "math's",
  [i("math", grf(20, "f"), [x], { math: "sqrt" }), uses("f", at(1, "F"))],
  "M@1",
);
const others = (n) =>
  Array.from({ length: n }, (_, k) =>
    i("mov", grf(30 + k, "f"), [f(k)], { wait: NOT }),
  );
finds(
  "too near",
  [i("add", ...FLOAT), ...others(3), uses("f", at(3, "F"))].flat(),
  null,
);
finds(
  "too short a wait",
  [i("add", ...FLOAT), ...others(3), uses("f", at(2, "F"))],
  null,
);
finds(
  "one before a wait",
  [i("add", ...FLOAT), ...others(1), uses("f", at(3, "F"))],
  "F@2",
);
finds("ten back", [i("add", ...FLOAT), ...others(10), uses("f", NOT)], "F@11");
finds("eleven back", [i("add", ...FLOAT), ...others(11), uses("f", NOT)], null);
finds(
  "eleven back, by another pipe",
  [i("add", ...FLOAT), ...others(11), uses("d", NOT)],
  "F@12",
);
finds(
  "written over before it was read",
  [
    i("add", grf(31, "f"), [grf(1, "f"), f(1)]),
    i("mov", grf(1, "d"), [int(1)], { wait: NOT }),
  ],
  "to have read it",
);
finds(
  "a flag of another pipe's",
  [
    i("cmp", nothing("f"), [x, f(1)], { condition: "g", flag: 0 }),
    i("mov", grf(20, "d"), [int(1)], { ...flagged(0), wait: NOT }),
  ],
  "the predicate has to wait for F@1",
);
finds(
  "a flag of the same pipe's",
  [
    i("cmp", nothing("f"), [x, f(1)], { condition: "g", flag: 0 }),
    i("mov", grf(20, "f"), [f(1)], { ...flagged(0), wait: NOT }),
  ],
  null,
);
finds(
  "an accumulator of another pipe's",
  [
    i("mov", g.accumulator(0, "f"), [f(1)]),
    i("mov", grf(20, "d"), [g.accumulator(0, "d")], { wait: NOT }),
  ],
  "F@1",
);
// (r1's first value for all lanes, and then all of r1.)
const one1 = scalar(x);
const twice = [
  i("mul", grf(21, "f"), [y, one1]),
  i("mul", grf(20, "f"), [y, x]),
];
const nop = i("mov", nothing(), [imm("ud", 0)], { exec: 8, noMask: true });
const TAKEN = "second factor";
finds("a second factor that's read otherwise", twice, TAKEN);
finds("that with something between", [twice[0], nop, twice[1]], null);
finds(
  "that with only a sync between",
  [
    twice[0],
    i("sync", null, [nothing()], { ...ONE, sync: "nop", wait: NOT }),
    twice[1],
  ],
  TAKEN,
);
finds("the other way round", [twice[1], twice[0]], null);
finds("the same twice", [twice[1], i("mul", grf(22, "f"), [y, x])], null);
finds(
  "a sum before a product",
  [i("add", grf(21, "f"), [y, one1]), twice[1]],
  null,
);
finds("first factors", [i("mul", grf(21, "f"), [one1, y]), twice[1]], null);
const address = i("mov", grf(40, "ud"), [imm("ud", 4)], ONE);
const SET = { ...at(1, "A"), token: 3, mode: "set" };
finds(
  "a message's result",
  [
    address,
    loaded(41, 40, true, SET),
    i("mov", grf(20, "ud"), [grf(41, "ud")]),
  ],
  "what $3 gives",
);
finds(
  "the wrong token",
  [
    address,
    loaded(41, 40, true, SET),
    i("mov", grf(20, "ud"), [grf(41, "ud")], { wait: token(4, "dst") }),
  ],
  "what $3 gives",
);
finds(
  "the right token",
  [
    address,
    loaded(41, 40, true, SET),
    i("mov", grf(20, "ud"), [grf(41, "ud")], { wait: token(3, "dst") }),
  ],
  null,
);
finds(
  "only its payload",
  [
    address,
    loaded(41, 40, true, SET),
    i("mov", grf(20, "ud"), [grf(41, "ud")], { wait: token(3, "src") }),
  ],
  "what $3 gives",
);
finds(
  "a payload that's written over",
  [address, loaded(41, 40, true, SET), i("mov", grf(40, "ud"), [imm("ud", 0)])],
  "$3 to have read it",
);
finds(
  "one that was read",
  [
    address,
    loaded(41, 40, true, SET),
    i("mov", grf(40, "ud"), [imm("ud", 0)], { wait: token(3, "src") }),
  ],
  null,
);
finds(
  "a payload that isn't there yet",
  [address, loaded(41, 40, true, token(3, "set"))],
  "its payload has to wait for I@1",
);
finds(
  "a token for another",
  [
    address,
    loaded(41, 40, true, SET),
    loaded(42, 40, true, SET),
    i("mov", grf(20, "ud"), [grf(41, "ud")]),
  ],
  null,
);
finds(
  "sync.allwr",
  [
    address,
    loaded(41, 40, true, SET),
    i("sync", null, [imm("ud", 8)], { ...ONE, sync: "allwr", wait: NOT }),
    i("mov", grf(20, "ud"), [grf(41, "ud")]),
  ],
  null,
);
finds(
  "sync.allwr of others",
  [
    address,
    loaded(41, 40, true, SET),
    i("sync", null, [imm("ud", 4)], { ...ONE, sync: "allwr", wait: NOT }),
    i("mov", grf(20, "ud"), [grf(41, "ud")]),
  ],
  "what $3 gives",
);
finds("no token", [address, loaded(41, 40, true, ALL)], "without a token");
finds(
  "a jump, which waits",
  [
    i("cmp", nothing("d"), [as(x, "d"), int(0)], { condition: "l", flag: 0 }),
    i("add", ...FLOAT),
    bare("if", { ...flagged(0), wait: NOT }),
    i("mov", grf(30, "f"), [f(0)]),
    bare("endif", { wait: NOT }),
    uses("f", NOT),
  ],
  null,
);
finds(
  "no jump, which doesn't",
  [
    i("cmp", nothing("d"), [as(x, "d"), int(0)], { condition: "ge", flag: 0 }),
    bare("if", flagged(0)),
    i("add", ...FLOAT),
    bare("endif", { wait: NOT }),
    uses("f", NOT),
  ],
  "F@1",
);

finds(
  "nothing written",
  [i("mov", grf(20, "f"), [grf(90, "f")])],
  "nothing was written to r90.0",
);
finds(
  "not by the lanes that run",
  [
    i("cmp", nothing("f"), [x, f(1)], { condition: "g", flag: 0 }),
    i("mov", grf(90, "f"), [f(1)], flagged(0)),
    i("mov", grf(20, "f"), [grf(90, "f")]),
  ],
  "nothing was written to r90",
);
finds(
  "a slot that has nothing",
  [address, loaded(41, 40, true, SET, { ex: 0x07000000 })],
  "slot 7 has no buffer",
);
finds(
  "a block of each lane's",
  [
    i("mov", grf(40, "ud"), [imm("ud", 0)]),
    loaded(41, 40, false, SET, { desc: 0x6210d500 }),
  ],
  "a block is for one lane",
  { unchecked: true },
);
finds(
  "too few registers",
  [address, loaded(41, 40, true, SET, { desc: 0x6210e500 })],
  "registers come back",
  { unchecked: true },
);
finds("a mask for one sample", [], "a sample mask for a target", {
  unchecked: true,
  end: finish(19, ALL, { desc: 0x0a031000, ex: 0x1000, lengths: [5, 0, 0] }),
});
finds("no end", [], "where nothing is", {
  end: i("mov", grf(20, "ud"), [imm("ud", 0)]),
});
{
  // Beyond a buffer's end is 0; and before that what's in it.
  const r = thread([
    i("mov", grf(40, "ud"), [imm("ud", 200)], ONE),
    loaded(41, 40, true, SET),
    ...[20, 21, 22, 23].map((n, k) =>
      i("mov", grf(n, "ud"), [scalar(grf(41, "ud", 4 * (12 + k)))], {
        wait: token(3, "dst"),
      }),
    ),
  ]);
  ok(
    r.results[5].outputs.join() === "162,163,0,0" && clean(r).length === 0,
    `a block over a buffer's end: ${r.results[5].outputs} ${clean(r)[0]?.what}`,
  );
}

// ---------------------------------------------------------------- waits taken out of Mesa's code

/**
 * jay's code has a wait where there has to be one, and hardly any more (it
 * knows what an earlier one has waited for, which brw doesn't). So with any of
 * them taken out something has to be found. Of shaders without blocks, as
 * waits in one that nobody comes to aren't missed.
 */
const mesa = path.join(
  process.env.XE2_MESA ??
    path.join(os.homedir(), ".cache/jsos-staged/xe2-mesa"),
  "out-pull",
);
if (fs.existsSync(path.join(mesa, "table.txt"))) {
  let taken = 0;
  let found = 0;
  for (const [name, entry, pipeline] of [
    ["compositor", "average", "compositor-average"],
    ["hal", "lit", "hal-shade-lit"],
    ["hal", "video", "hal-video"],
    ["show", "show", "show-show"],
    ["triangles1", "whole_nth", "triangles1-smoothed"],
  ]) {
    const s = g
      .shaders()
      .find((s) => s.name === `${name}-${entry}` && s.entryPoint === entry);
    const short = s.stage === "vertex" ? "vs" : "fs";
    const file = path.join(mesa, `${pipeline}.jay`);
    const about = JSON.parse(fs.readFileSync(`${file}.json`, "utf8"))[short];
    const code = fs.readFileSync(`${file}.${short}.code`);
    const shader = g.mesaShader(s.stage, entry, about, code);
    const { insts } = g.decode(shader.code);
    const list = g.scenes(s, 3, { most: 3, threads: 1 });
    const all = g.interfaceOf(s.module, entry).outputs;
    const run = (code) =>
      list.flatMap(({ world, given }) => {
        const r = g.runThread(
          ...[{ ...shader, code }, all, world, given.slice(0, 16)],
          { samples: s.samples, exact: true, trusted: true },
        );
        return r.hazards;
      });
    ok(run(shader.code).length === 0, `${pipeline}: it waits for all`);
    insts.forEach((x, n) => {
      const { distance, mode } = x.wait;
      if (distance === 0 && mode !== "dst" && mode !== "src") return;
      // (Where the wait is in the first word, and what a message's is without one.)
      const code = shader.code.slice();
      const left = mode === "set" ? 0xc0 | x.wait.token : 0;
      code[n * 4] = (code[n * 4] & ~(0x3ff << 8)) | (left << 8);
      taken++;
      if (run(code).length > 0) found++;
      else if (process.env.SHOW)
        console.log(`not missed: ${pipeline}, ${n}: ${g.shown(x)}`);
    });
  }
  console.log(`${taken} waits taken out, one at a time: ${found} are missed`);
  ok(found > 0.9 * taken, `only ${found} of ${taken} are missed`);
} else console.log("(Mesa's code isn't here: ../YARDSTICK.md)");
done();
