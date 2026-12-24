// Small loops in which lanes go every way there is, from WGSL's text to
// machine code: what the simulated EU (eu/) comes to for each lane has to be
// what the text says (front/javascript.ts). The programs are made at random
// of few variables and few values, so that both sides of an `if` often do
// the same, and are full of breaks, continues and returns, in ifs in ifs:
// what goes wrong only where some lanes wait for others is found so. (When it
// was made there were two such faults, which 37 of the first 800 met: lanes
// left a loop by a flag that wasn't theirs, and a set was moved past a break.)
//
//   node tests/xe2/jumps.test.mjs [PROGRAMS [SEED]]     (from kernel/)
//
// SHOW=1 in the environment prints each that's wrong.
import { counting, load, random } from "./load.mjs";

const { check, compileShader, differs, meaning, runThread } = await load(`
  export { check } from "./src/gfx/virgl/wgsl-check";
  export { compileShader } from "./src/gfx/xe2/compile";
  export { differs } from "./tests/xe2/world";
  export { runThread } from "./tests/xe2/eu";
  export { meaning } from "./tests/xe2/front/javascript";`);
const { ok, done } = counting("jumps");
const [PROGRAMS = 800, FIRST = 1] = process.argv.slice(2).map(Number);

/** x and y are each lane's own, small numbers; n counts turns. */
const HEAD = `
struct Uniform { n: vec4i }
@group(0) @binding(0) var<uniform> all: Uniform;
struct Out { @builtin(position) p: vec4f, @location(0) @interpolate(flat) a: vec4i }
`;
const main = (body, more = "") => `${HEAD}${more}
@vertex fn main(@location(0) x: vec4i, @location(1) y: vec4i) -> Out {
${body}}`;
const world = {
  buffers: new Map([["0.0", Uint32Array.of(3, 5, 1, 2)]]),
  textures: new Map(),
  samplers: new Map(),
};

/** What of the compiler's options a program is tried with, besides none. */
const OPTIONS = [
  { registers: 12 },
  { turns: null },
  { optimize: false },
  { waits: "all" },
];

function tried(name, source, next, options) {
  const lanes = Array.from({ length: 16 }, () =>
    Array.from({ length: 8 }, () => Math.floor(next() * 7) - 2),
  );
  const given = lanes.map((l) => (i) => l[i.location * 4 + i.comp] >>> 0);
  let why = null;
  try {
    const module = check(source);
    const means = meaning(module, "main", { most: 3000 });
    const right = given.map((g) => means(world, g));
    const { outputs } = right[0];
    const shader = compileShader(module, "main", { check: true, ...options });
    const ran = runThread(shader, outputs, world, given);
    const [f] = [...ran.faults, ...ran.hazards];
    if (f !== undefined) why = `instruction ${f.at}, line ${f.line}: ${f.what}`;
    ran.results.forEach((is, lane) => {
      const d = differs(outputs, is, right[lane].result, 0);
      if (d !== null) why ??= `lane ${lane} (${lanes[lane]}): ${d}`;
    });
  } catch (e) {
    why = e.message;
  }
  const told = JSON.stringify(options);
  if (!ok(why === null, () => `${name}, ${told}: ${why}`) && process.env.SHOW)
    console.log(source);
}

// ---------------------------------------------------------------- at random

function made(next) {
  const below = (n) => Math.floor(next() * n);
  const one = (list) => list[below(list.length)];
  const chance = (p) => next() < p;
  let names = 0;
  /** All of it is in a function, which may return from anywhere. */
  const inside = chance(0.35);

  const value = () =>
    one("0 1 1 2 a b c n a+1 b+n a^b x.x all.n.x a*2 c+1".split(" "));
  const own = () => `${one(["x", "x", "y"])}.${one([..."xyzw"])}`;
  const test = () =>
    one([
      `${own()} ${one(["<", ">", "==", "!="])} ${one(["n", "n", "0", "1", "a"])}`,
      `${own()} ${one(["<", ">", "=="])} ${one(["n", "0", "b"])}`,
      `(n & 1) == ${below(2)}`,
      `a ${one(["<", ">", "=="])} ${one(["b", "1", "2"])}`,
      "all.n.x > n",
      "p",
      "!p",
      "p && x.x > n",
      "y.y == n || a > 2",
    ]);
  const set = (of) => `${one(of)} = ${value()};`;
  const jump = (inLoop) => {
    if (!inLoop) return inside ? "return a;" : "a = 1;";
    const jumps = ["break;", "break;", "continue;", "continue;"];
    return one(inside ? [...jumps, "return a * 5 + b;"] : jumps);
  };
  const list = (n, deep, inLoop) =>
    Array.from({ length: n }, () => statement(deep, inLoop));

  function statement(deep, inLoop) {
    const r = next();
    if (r < 0.32) return set(["a", "b", "c"]);
    if (r < 0.38)
      return `p = ${chance(0.5) ? one(["true", "false"]) : test()};`;
    if (r < 0.43) return `s = s * 3 + ${value()};`;
    if (deep <= 0 || r < 0.58)
      return `if (${test()}) { ${chance(0.35) ? set(["a", "b"]) : ""} ${jump(inLoop)} }`;
    if (r > 0.92) return loop(deep - 1);
    // (Now and then both sides set the same.)
    const same = chance(0.4) ? [set(["a", "b", "c"])] : [];
    const side = (leaves) => {
      const all = [...same, ...list(1 + below(3), deep - 1, inLoop)];
      if (chance(0.5)) all.push(all.shift());
      if (chance(leaves)) all.push(jump(inLoop));
      return all.join(" ");
    };
    const then = `if (${test()}) { ${side(0.2)} }`;
    if (same.length === 0 && chance(0.4)) return then;
    return `${then} else { ${side(0.15)} }`;
  }

  /** None has more than eight turns. */
  function loop(deep) {
    const i = `i${names++}`;
    const most = 2 + below(4);
    const body = list(2 + below(3), deep, true).join("\n");
    switch (below(5)) {
      case 0: {
        const end = one([most, "all.n.x", "(x.z & 3)"]);
        return `for (var ${i} = 0; ${i} < ${end}; ${i}++) { n++;\n${body} }`;
      }
      case 1:
        return `var ${i} = 0; while (${i} < ${most}) { ${i}++; n++;\n${body} }`;
      case 2: {
        const more = chance(0.4) ? set(["a", "b"]) : "";
        const or = chance(0.5) ? ` || ${test()}` : "";
        return `var ${i} = 0; loop { n++;\n${body}\ncontinuing { ${i}++; ${more} break if ${i} > ${most}${or}; } }`;
      }
    }
    // One that ends with a break, or with one after a continue.
    const last = chance(0.5)
      ? `if (${test()}) { break; }`
      : `if (${test()}) { continue; } if (${i} > ${most}) { break; }`;
    return `var ${i} = 0; loop { ${i}++; n++; if (${i} > 7) { break; }\n${body}\n${last} }`;
  }

  const body = [
    "var a = 0; var b = 1; var c = 2; var n = 0; var s = 0; var p = false;",
    ...(chance(0.3) ? list(1, 1, false) : []),
    loop(2),
    ...(chance(0.35) ? [loop(1)] : []),
  ].join("\n");
  if (!inside)
    return main(`${body}
return Out(vec4f(), vec4i(a + 7 * select(0, 1, p), b, c, n * 1000 + s));\n`);
  return main(
    "return Out(vec4f(), vec4i(f(x, y), f(y, x), 0, 0));\n",
    `fn f(x: vec4i, y: vec4i) -> i32 {\n${body}
return a + b * 7 + c * 49 + n * 343 + s * 5 + select(0, 1000000, p);\n}`,
  );
}

for (let seed = FIRST; seed < FIRST + PROGRAMS; seed++) {
  const next = random(seed * 6151);
  const source = made(next);
  // (A third of them by one of the others.)
  const options = seed % 3 === 0 ? OPTIONS[(seed / 3) % OPTIONS.length] : {};
  tried(`program ${seed}`, source, next, options);
}

// ---------------------------------------------------------------- by hand

const programs = {
  "a continue, and a break at the end": main(`
  var n = 0;
  loop {
    n++;
    if (x.x > 0) { if (n < 3) { continue; } n += 2; }
    if (n > 5) { break; }
  }
  return Out(vec4f(), vec4i(n, x.yzw));
`),
  "the same on both sides, and a break after one": main(`
  var a = 0; var n = 0;
  while (n < 3) {
    if (x.x > n) { a = 1; if (x.y > n) { break; } } else { a = 1; }
    n++; a = n;
  }
  return Out(vec4f(), vec4i(a, n, x.zw));
`),
  "a counter that's the same for all who are left": main(`
  var c = 0; var d = 0;
  for (var i = 0; i < all.n.y; i++) {
    if (i == x.x) { d = c; break; }
    c += all.n.x;
    if (i == x.y) { continue; }
    d += c;
  }
  return Out(vec4f(), vec4i(c, d, x.zw));
`),
};
for (const [name, source] of Object.entries(programs))
  for (const options of [{}, ...OPTIONS])
    for (let seed = 1; seed <= 4; seed++)
      tried(name, source, random(seed), options);
done();
