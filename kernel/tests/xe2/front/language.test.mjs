// front/, beyond what the desktop's shaders have: every operator and function
// of WGSL's that it takes, arrays and vectors indexed as they run, pointers,
// jumps out of everything; then programs made up at random. What the Program
// comes to (program.ts) has to be what the text says (javascript.ts). Last,
// what it refuses, and what it folds.
//
//   node tests/xe2/front/language.test.mjs [SEED] [PROGRAMS]   (from kernel/)
//
// SHOW=1 shows the source and the program of what fails.
import { counting, load, random } from "../load.mjs";

const t = await load(`
  export { check } from "./src/gfx/virgl/wgsl-check";
  export { lower } from "./src/gfx/xe2/front";
  export { bitsOf, each, floatOf, verify, print } from "./src/gfx/xe2/ir";
  export { run } from "./tests/xe2/program";
  export { differs } from "./tests/xe2/world";
  export { meaning } from "./tests/xe2/front/javascript";`);
const { check, lower, bitsOf, verify, print, run, differs, meaning } = t;
const { ok, done } = counting("language");
const seed = Number(process.argv[2] ?? 1);
const PROGRAMS = Number(process.argv[3] ?? 60);

const next = random(seed);
const below = (n) => Math.floor(next() * n);
const pick = (list) => list[below(list.length)];

const world = {
  buffers: new Map([
    [
      "0.0",
      Uint32Array.from({ length: 64 }, (_, i) =>
        i < 32 ? bitsOf(i * 0.75 - 9) : (i * 2654435761) >>> 0,
      ),
    ],
    ["0.1", Uint32Array.from({ length: 96 }, (_, i) => (i * 40503) >>> 3)],
  ]),
  textures: new Map(),
  samplers: new Map(),
};
/** What each shader here begins with: numbers of each kind, x and u wild, i and f small. */
const HEAD = `
struct Item { a: vec3f, b: f32, c: array<vec4i, 3>, d: mat3x3f, e: u32 }
struct Uniform { m: mat4x4f, v: array<vec4f, 4>, x: vec4u }
@group(0) @binding(0) var<uniform> uni: Uniform;
@group(0) @binding(1) var<storage, read> items: array<Item>;
struct In {
  @location(0) @interpolate(flat) x: vec4i,
  @location(1) @interpolate(flat) u: vec4u,
  @location(2) @interpolate(flat) i: vec4i,
  @location(3) @interpolate(flat) f: vec4f,
  @location(4) @interpolate(flat) g: vec4f,
}
`;
const WILD = [0, 1, 2, 31, 32, 33, 0x7fffffff, 0x80000000, 0xffffffff];
const wild = () => (next() < 0.4 ? pick(WILD) : Math.floor(next() * 2 ** 32));
const lane = () => {
  const all = [
    [0, 1, 2, 3].map(wild),
    [0, 1, 2, 3].map(wild),
    [0, 1, 2, 3].map(() => (below(9) - 4) >>> 0),
    [0, 1, 2, 3].map(() =>
      bitsOf(next() < 0.2 ? below(5) - 2 : next() * 8 - 4),
    ),
    [0, 1, 2, 3].map(() => bitsOf(next())),
  ];
  return (i) => all[i.location][i.comp];
};

function same(what, source, lanes, within = 1e-4, samples = 1) {
  let p = null;
  let why = "";
  try {
    const module = check(source);
    p = lower(module, "main", samples);
    verify(p, "front");
    const means = meaning(module, "main", { samples });
    for (let n = 0; n < lanes && why === ""; n++) {
      const given = lane();
      const right = means(world, given);
      why =
        differs(p.outputs, run(p, world, given), right.result, within) ?? "";
    }
  } catch (e) {
    why = `${e.stack}`.split("\n").slice(0, 4).join("\n");
  }
  if (!ok(why === "", `${what}: ${why}`) && process.env.SHOW)
    console.log(source, p === null ? "" : print(p));
  return p;
}
/** An expression of `k` (In), of n components of a type. */
const TYPES = { f: "f32", i: "i32", u: "u32", b: "bool" };
function expression(type, n, text, { before = "", lanes = 40, within } = {}) {
  const wide = n === 1 ? TYPES[type] : `vec${n}<${TYPES[type]}>`;
  const out = type === "f" ? "f32" : "u32";
  const comps = [0, 1, 2, 3].map((c) => {
    if (c >= n) return "0";
    const v = n === 1 ? "r" : `r[${c}]`;
    if (type === "b") return `select(0u, 1u, ${v})`;
    return type === "i" ? `bitcast<u32>(${v})` : v;
  });
  const source = `${HEAD}${before}
@fragment fn main(k: In) -> @location(0) vec4<${out}> {
  let r: ${wide} = ${text};
  return vec4<${out}>(${comps.join(", ")});
}`;
  return same(text, source, lanes, within);
}

// ---------------------------------------------------------------- operators

for (const [type, a, b] of [
  ["i", "k.x", "k.x.yzwx"],
  ["u", "k.u", "k.u.yzwx"],
  // (Of whole multiples % may be off by one: a / b is a * (1 / b).)
  ["f", "k.f", "(k.g.yzwx * 3.0 + 0.1)"],
]) {
  for (const op of ["+", "-", "*", "/", "%"]) {
    expression(type, 4, `${a} ${op} ${b}`);
    expression(type, 3, `${a}.x ${op} ${b}.xyz`);
    expression(type, 2, `${a}.xy ${op} ${b}.x`);
    expression(type, 1, `${a}.x ${op} 7`);
    expression(type, 1, `7 ${op} ${a}.x`);
    expression(type, 1, `${a}.y ${op} 8`);
  }
  for (const op of ["==", "!=", "<", "<=", ">", ">="]) {
    expression("b", 4, `${a} ${op} ${b}`);
    expression(
      "b",
      4,
      `${type === "f" ? "floor(k.f) " : "k.i "}${op}${type === "f" ? " vec4f(0.0)" : " k.i.yxwz"}`,
    );
  }
}
for (const [type, a, b] of [
  ["i", "k.x", "k.x.yzwx"],
  ["u", "k.u", "k.u.yzwx"],
]) {
  for (const op of ["&", "|", "^"]) expression(type, 4, `${a} ${op} ${b}`);
  for (const op of ["<<", ">>"]) {
    expression(type, 4, `${a} ${op} k.u`);
    expression(type, 1, `${a}.x ${op} 5`);
  }
  expression(type, 4, `~${a}`);
}
expression("i", 1, "k.x.x / -1");
expression("i", 1, "k.x.x % -1");
expression("i", 1, "k.x.x / 0x7fffffff");
expression("i", 4, "-k.x");
expression("f", 4, "-k.f");
expression("b", 4, "!(k.f < k.g)");
expression("b", 1, "(k.i.x < 0) == (k.i.y < 0)");
expression("b", 1, "(k.i.x < 0) != (k.i.y < 0)");
expression("b", 4, "(k.f < k.g) & (k.i < k.i.yzwx)");
expression("b", 4, "(k.f < k.g) | (k.i < k.i.yzwx)");
expression("b", 1, "k.i.x < 0 && k.i.y < 0 || k.i.z < 0");

// Between types.
for (const [to, from] of [
  ["f", "k.x"],
  ["f", "k.u"],
  ["u", "k.f * 1e9"],
  ["i", "k.f * 1e9"],
  ["u", "k.x"],
  ["i", "k.u"],
  ["b", "k.i"],
  ["b", "floor(k.f)"],
  ["f", "(k.i < vec4i(0))"],
  ["u", "(k.i < vec4i(0))"],
])
  expression(to, 4, `vec4<${TYPES[to]}>(${from})`, { within: 0 });
expression("u", 4, "bitcast<vec4u>(k.f)");
expression("f", 4, "bitcast<vec4f>(bitcast<vec4i>(k.f) + 1)");

// Matrices, from a buffer and made here.
expression("f", 4, "uni.m * k.f");
expression("f", 4, "k.f * uni.m");
expression("f", 4, "(uni.m * uni.m)[k.i.x & 3]", { within: 1e-3 });
expression("f", 2, "mat3x2f(k.f.xy, k.g.xy, k.f.zw) * k.g.xyz");
expression("f", 3, "k.g.xy * mat3x2f(k.f.xy, k.g.xy, k.f.zw)");
expression(
  "f",
  2,
  "(mat2x2f(k.f.xy, k.f.zw) * 3.0 * mat2x2f(k.g.xy, k.g.zw))[1]",
);

// ---------------------------------------------------------------- functions

for (const name of ["abs", "sign", "floor", "ceil", "trunc", "round", "fract"])
  for (const v of ["k.f", "k.f * 0.5", "floor(k.f) + 0.5"])
    expression("f", 4, `${name}(${v})`);
for (const name of [
  "sin cos tan atan exp exp2 saturate radians degrees sqrt",
].flatMap((x) => x.split(" ")))
  expression("f", 4, `${name}(${name === "sqrt" ? "abs(k.f)" : "k.f"})`, {
    within: 1e-3,
  });
for (const name of ["log", "log2", "inverseSqrt"])
  expression("f", 4, `${name}(abs(k.f) + 0.1)`);
expression("f", 4, "asin(k.g * 2.0 - 1.0)", { within: 1e-3 });
expression("f", 4, "acos(k.g * 2.0 - 1.0)", { within: 1e-3 });
expression("f", 4, "atan2(k.f, k.f.yzwx)", { within: 1e-3 });
expression("f", 4, "atan2(k.f, vec4f(0.0, 1.0, -1.0, -0.5))", { within: 1e-3 });
expression("f", 4, "pow(k.g, k.f)", { within: 1e-3 });
expression("f", 4, "step(k.f, k.g)");
expression("f", 4, "fma(k.f, k.g, k.f.wzyx)");
expression("f", 4, "smoothstep(vec4f(-1.0), vec4f(2.0), k.f)");
expression("f", 4, "mix(k.f, k.f.yzwx, k.g)");
expression("f", 4, "mix(k.f, k.f.yzwx, k.g.x)");
for (const [type, v] of [
  ["f", "k.f"],
  ["i", "k.x"],
  ["u", "k.u"],
]) {
  for (const name of ["min", "max"])
    expression(type, 4, `${name}(${v}, ${v}.yzwx)`);
  expression(
    type,
    4,
    `clamp(${v}, min(${v}.y, ${v}.z) * vec4<${TYPES[type]}>(1), max(${v}.y, ${v}.z) * vec4<${TYPES[type]}>(1))`,
  );
  expression(type, 1, `dot(${v}, ${v}.yzwx)`);
  expression(type, 4, `select(${v}, ${v}.wzyx, k.i < vec4i(0))`);
  expression(type, 4, `select(${v}, ${v}.wzyx, k.i.x < 0)`);
}
expression("f", 4, "clamp(k.f, vec4f(0.0), vec4f(1.0))");
expression("i", 4, "abs(k.x)");
expression("u", 4, "abs(k.u)");
expression("i", 4, "sign(k.i)");
expression("f", 1, "length(k.f)");
expression("f", 1, "length(k.f.x)");
expression("f", 1, "distance(k.f.xyz, k.g.xyz)");
expression("f", 3, "normalize(k.f.xyz + 9.0)");
expression("f", 3, "cross(k.f.xyz, k.g.xyz)");
expression("f", 3, "reflect(k.f.xyz, k.g.xyz)", { within: 1e-3 });
expression("f", 3, "faceForward(k.f.xyz, k.g.xyz, k.f.zwx)");
expression("b", 1, "all(k.i.xy < vec2i(1))");
expression("b", 1, "any(k.i < vec4i(-2))");
expression("u", 4, "countOneBits(k.u)");
expression("i", 4, "reverseBits(k.x)");
for (const v of ["k.x", "k.u"])
  for (const [from, n] of [
    ["k.u.x & 31", "k.u.y & 31"],
    ["k.u.x", "k.u.y"],
    ["8", "8"],
    ["0", "32"],
    ["32", "1"],
  ])
    expression(v === "k.x" ? "i" : "u", 4, `extractBits(${v}, ${from}, ${n})`);
expression("f", 4, "unpack4x8unorm(k.u.x)");
expression("f", 4, "unpack4x8snorm(k.u.x)");
expression("u", 1, "pack4x8unorm(k.f)");

// ---------------------------------------------------------------- places

// Buffers, by everything that finds a way in them.
expression("f", 4, "uni.v[k.i.x & 3]");
expression("f", 1, "uni.v[k.i.x & 3][k.i.y & 3]");
expression("f", 2, "uni.v[k.i.x & 3].wy");
expression("f", 1, "uni.m[k.i.x & 3][2]");
expression("u", 4, "uni.x.wwxy", { within: 0 });
expression("u", 1, "items[k.i.x & 1].e");
expression("i", 3, "items[k.i.x & 1].c[k.i.y & 1].zxz");
expression("i", 1, "items[1].c[k.i.y & 1][k.u.x % 4]");
expression("u", 3, "bitcast<vec3u>(items[k.i.x & 1].d[k.i.y & 1])");
expression("u", 4, "bitcast<vec4u>(vec4f(items[1].a, items[k.i.x & 1].b))");
expression("u", 1, "whole(items[k.i.x & 1], k.u.y % 3)", {
  before: `fn whole(i: Item, n: u32) -> u32 {
    return i.e + bitcast<u32>(i.c[n].y) + bitcast<u32>(i.d[2][n]) + bitcast<u32>(i.b);
  }`,
});
// Values that have no place: chosen of a few, and of more.
expression("i", 1, "k.x[k.u.x & 3]");
expression("i", 1, "k.x.yzw[k.u.x % 3]");
expression("i", 1, "array(k.x.x, 5, k.x.y, 7, k.x.z)[k.u.x % 5]");
expression("i", 2, "TABLE[k.u.x % 10]", {
  before: `const TABLE = array(${Array.from({ length: 10 }, (_, i) => `vec2i(${i}, ${i * i})`).join()});`,
});

const body = (text, out = "vec4u") =>
  `${HEAD}${text.replace("MAIN", `@fragment fn main(k: In) -> @location(0) ${out}`)}`;
const programs = {
  "a vector's component": body(`MAIN {
    var v = k.x; var w = k.u.xyz;
    v[k.u.x & 3] = 5; v[1] += 3; v.z *= 2; w[k.u.y % 3] ^= 9u;
    v[k.u.y & 3] -= v[k.u.z & 3];
    return bitcast<vec4u>(v) + vec4u(w, w[k.u.w % 3]);
  }`),
  "a small array": body(`MAIN {
    var a: array<vec2u, 5>;
    for (var i = 0u; i < 5; i++) { a[i] = vec2u(i, k.u[i & 3]); }
    a[k.u.x % 5].y = 77; a[k.u.y % 5][k.u.z & 1] += 4;
    let b = a; a[2] = vec2u(1, 2);
    return vec4u(a[k.u.w % 5], b[2]);
  }`),
  "a big array": body(`MAIN {
    var a: array<vec3u, 9>;
    for (var i = 0u; i < 7; i++) { a[i] = vec3u(i, k.u[i & 3], i * i); }
    a[k.u.x % 9].y = 77; a[k.u.y % 9][k.u.z % 3] += 4;
    let b = a; a[2] = vec3u(1, 2, 3);
    return vec4u(a[k.u.w % 9], b[2].y + b[k.u.x % 9].z);
  }`),
  "a matrix": body(
    `MAIN {
    var m = uni.m;
    m[k.i.x & 3] = k.f; m[1][k.i.y & 3] = 7.0; m[2].w += 1.0;
    m *= 2.0;
    return m[k.i.z & 3] + m * k.g;
  }`,
    "vec4f",
  ),
  "structures with arrays": body(`
  struct S { n: u32, a: array<vec4u, 4>, b: vec2u, on: bool }
  fn change(s: S, i: u32) -> S { var r = s; r.a[i & 3].z = r.n; r.on = !r.on; r.b = r.a[0].xy; return r; }
  MAIN {
    var all: array<S, 3>;
    all[1] = S(3, array(k.u, k.u.yxwz, vec4u(1), vec4u(2)), k.u.zw, k.i.x < 0);
    let s = change(all[k.u.x % 3], k.u.y);
    all[k.u.y % 3] = s;
    let u = all[k.u.z % 3];
    return u.a[k.u.w & 3] + vec4u(u.b, u.n, select(0u, 1u, u.on));
  }`),
  pointers: body(`
  var<private> p: array<i32, 4>;
  fn add(a: ptr<function, i32>, by: i32) { *a += by; if (by < 0) { return; } *a *= 2; }
  fn swap(a: ptr<function, vec4i>) { let old = (*a).x; (*a).x = (*a)[2]; (*a).z = old; }
  fn fill(a: ptr<function, array<i32, 20>>, n: i32) { for (var i = 0; i < n; i++) { (*a)[i] = i * 3; } }
  fn sums(a: ptr<private, array<i32, 4>>) -> i32 { (*a)[1] += 5; return (*a)[0] + (*a)[1]; }
  MAIN {
    var a = k.i; var n = 4; var big: array<i32, 20>;
    add(&n, k.i.x); swap(&a); fill(&big, 6 + k.i.y);
    var few = array(1, 2, 3);
    let q = &few[k.u.x % 3];
    var i = k.u.x; i++;
    *q += 10; add(q, 3);
    p[0] = n; p[k.u.y & 3] += 2;
    return bitcast<vec4u>(vec4i(a.x + few[0], a.z + few[1] * 9 + few[2], big[k.u.x % 20] + n, sums(&p) + p[1]));
  }`),
  "what's done first": body(`
  var<private> n: u32 = 3u;
  fn more() -> u32 { n = n * 3 + 1; return n; }
  MAIN {
    var a = array(1u, 2u, 3u, 4u);
    let x = n + more() * n;
    a[more() & 3] = more() + n;
    let y = k.i.x < 0 && more() > 0;
    let z = k.i.y < 0 || more() > 0;
    n += more();
    return vec4u(x, a[0] + a[1] * 5 + a[2] * 7 + a[3] * 9, n, select(more(), more() + n, y != z));
  }`),
  "a discard": body(`
  fn maybe(x: i32) -> i32 { if (x > 2) { discard; } return x * 2; }
  MAIN {
    var sum = 0;
    for (var i = 0; i < 6; i++) {
      if (i == k.i.x) { if (k.i.y < 0) { discard; } sum += 100; continue; }
      sum += maybe(k.i.z) + i;
    }
    return vec4u(bitcast<u32>(sum));
  }`),
  "a discard in what may not be wanted": body(`
  fn kill(x: i32) -> u32 { if (x > 2) { discard; } return bitcast<u32>(x * x); }
  fn deeper(x: i32) -> u32 { return kill(x - 1) + 1; }
  MAIN {
    var n = select(5u, kill(k.i.x), k.i.y < 0);
    _ = kill(k.i.z) + 1;
    n += select(deeper(k.i.w), 7u, true);
    return vec4u(n);
  }`),
  "an array that's only named where nobody needs it": body(`
  const DEBUG = false;
  MAIN {
    var a: array<u32, 3>; var b: array<vec2u, 20>;
    if (DEBUG && a[k.u.x % 3] > 0) { return vec4u(0); }
    return vec4u(select(b[k.u.y % 20].x, k.u.z, true), 1, 2, 3);
  }`),
  "a name in continuing that its end goes by": body(`MAIN {
    var n = 0; var s = 0;
    loop {
      if (n == k.i.x) { n += 3; continue; }
      s += n;
      continuing { n++; let z = s * 3 + k.i.y; var more = z & 7; more++; break if n > 6 || more == 4; }
    }
    return vec4u(vec4i(n, s, 0, 0));
  }`),
  "pointers to parts of what a pointer's to": body(`
  struct P { a: i32, b: array<i32, 20>, c: vec3i }
  fn add(p: ptr<function, i32>, by: i32) { *p += by; }
  fn fill(p: ptr<function, array<i32, 20>>, from: i32) { for (var i = 0; i < 20; i++) { (*p)[i] = from + i; } }
  fn all(q: ptr<function, P>, i: u32) {
    fill(&(*q).b, k_of(i)); add(&(*q).a, 5); add(&(*q).b[i % 20], 100);
    let c = &(*q).c; *c = vec3i((*c).yz, 9);
    let one = &(*q).b[(i + 1) % 20]; add(one, 1000);
  }
  fn k_of(i: u32) -> i32 { return i32(i & 15); }
  MAIN {
    var p: array<P, 2>; p[1].c = k.i.xyz;
    all(&p[k.u.x & 1], k.u.y); all(&p[1], k.u.z);
    let q = p[k.u.w & 1];
    return vec4u(vec4i(q.a + q.c.x, q.b[k.u.y % 20], q.b[(k.u.z + 1) % 20], q.c.y * 10 + q.c.z));
  }`),
  "loops of all kinds": body(`MAIN {
    var a = 0; var b = 0; var c = 0;
    loop { a++; if (a == k.i.x) { continue; } b += a; continuing { c++; break if c > 5 + k.i.y; } }
    while (b > 0) { b -= 3; if (b == 7) { break; } if (b % 2 == 0) { if (a > 3) { continue; } a++; } c += b; }
    for (;;) { if (c < 50) { break; } c -= 11; }
    while (false) { c = 0; }
    { let c = a; b += c; }
    return bitcast<vec4u>(vec4i(a, b, c, 0));
  }`),
  "returns out of loops": body(`
  fn find(x: i32) -> i32 {
    for (var i = 0; i < 4; i++) {
      for (var j = 0; j < 4; j++) {
        if (i * j == x) { return i * 10 + j; }
        if (i + j == -x) { break; }
        if (j == 2) { if (i == x) { return -1; } else if (i == 1) { continue; } }
      }
      if (i == x + 5) { return 99; }
    }
    if (x < 0) { if (x == -3) { return 5; } } else { return 6; }
    return 7;
  }
  fn always(x: i32) -> i32 { loop { if (x > 0) { return 1; } if (x < -2) { return 2; } return 3; } }
  fn endless(x: i32) -> i32 {
    var n = x;
    loop { for (var i = 0; i < 3; i++) { if (n > 5) { return n * 10 + i; } n++; } n -= 1; }
  }
  // (Where c is 0, which is only known where it's put, one of the returns isn't there.)
  fn few(x: i32, c: i32) -> i32 {
    var n = x;
    if (x < 1) { if (x == -2) { return 1; } else { if (n < 0) { if (c == 1) { return 2; } } n += 30; } }
    return n;
  }
  MAIN { return bitcast<vec4u>(vec4i(find(k.i.x) + 100 * few(k.i.x, 0), find(k.i.y) + 100 * few(k.i.y, 1), always(k.i.z), find(always(k.i.w)) + 100 * endless(k.i.x))); }`),
};
for (const [what, source] of Object.entries(programs)) same(what, source, 200);

// An index past the end finds one of the array's own, and writes to nothing else.
for (const n of [4, 9]) {
  const p = lower(
    check(
      body(`MAIN {
      var before = k.u; var a: array<vec2u, ${n}>; var after = k.u;
      for (var i = 0; i < ${n}; i++) { a[i] = vec2u(7, 9); }
      a[k.x.x].x = 7; a[k.u.y] = vec2u(7, 9); before.x += 1; after.y += 1;
      return vec4u(a[k.x.z], before.x - after.x, a[k.u.w][k.u.x]);
    }`),
    ),
    "main",
    1,
  );
  for (let i = 0; i < 60; i++) {
    let out;
    try {
      out = run(p, world, lane()).outputs;
    } catch (e) {
      out = [e.message];
    }
    const [x, y, z, w] = out;
    ok(
      x === 7 && y === 9 && z === 1 && (w === 7 || w === 9),
      `past ${n}: ${out}`,
    );
  }
}

// ---------------------------------------------------------------- at random

/** A program of whole numbers: loops that end, jumps, calls, arrays, pointers. */
function made() {
  let names = 0;
  const functions = [];
  /** `s`: { ints: those that can be read, vars: those that can be written, loop, deep }. */
  const value = (s, deep = 0) => {
    const v = () => value(s, deep + 1);
    if (deep > 2 || next() < 0.35)
      return next() < 0.3 ? `${below(9) - 4}` : pick(s.ints);
    switch (below(12)) {
      case 0:
        return `(${v()} * ${v()})`;
      case 1:
        return `(${v()} ${pick(["/", "%"])} ${v()})`;
      case 2:
        return `small[${v()} & 3]`;
      case 3:
        return `big[${v()} & 15].${pick(["x", "y"])}`;
      case 4:
        return `select(${v()}, ${v()}, ${test(s, deep + 1)})`;
      case 5:
        return `vec3i(${v()}, ${v()}, 4)[(${v()} & 1) + 1]`;
      case 6:
        if (s.calls.length > 0)
          return `${pick(s.calls)}(${v()}, ${v()}, &${pick(s.vars)})`;
      // falls through
      default:
        return `(${v()} ${pick(["+", "-", "^", "&", "|"])} ${v()})`;
    }
  };
  const test = (s, deep = 0) => {
    if (deep < 2 && next() < 0.3)
      return `(${test(s, deep + 1)} ${pick(["&&", "||"])} ${test(s, deep + 1)})`;
    return `(${value(s, 2)} ${pick(["<", ">", "==", "!=", "<=", ">="])} ${value(s, 2)})`;
  };
  const list = (s, n) => {
    const own = { ...s, ints: [...s.ints], vars: [...s.vars] };
    let text = "";
    for (let i = 0; i < n; i++) text += statement(own);
    return text;
  };
  const inside = (s) => list({ ...s, deep: s.deep + 1 }, 1 + below(3));
  const statement = (s) => {
    const deep = s.deep > 3;
    const name = `n${names++}`;
    switch (below(deep ? 7 : 13)) {
      case 0: {
        const text = `let ${name} = ${value(s)};\n`;
        s.ints.push(name);
        return text;
      }
      case 1: {
        const text = `var ${name} = ${value(s)};\n`;
        s.ints.push(name);
        s.vars.push(name);
        return text;
      }
      case 2:
        return `small[${value(s, 1)} & 3] ${pick(["", "+", "^"])}= ${value(s)};\n`;
      case 3:
        return `big[${value(s, 1)} & 15].${pick(["x", "y"])} = ${value(s)};\n`;
      case 4:
        if (s.loop && next() < 0.7)
          return `if ${test(s)} { ${pick(["break", "continue"])}; }\n`;
        return `if ${test(s)} { ${s.leave()} }\n`;
      case 7:
      case 8:
      case 9:
        return `if ${test(s)} {\n${inside(s)}}${next() < 0.5 ? ` else {\n${inside(s)}}` : ""}\n`;
      case 10: {
        const own = { ...s, ints: [...s.ints, name], loop: true };
        return `for (var ${name} = 0; ${name} < ${1 + below(5)}; ${name}++) {\n${inside(own)}}\n`;
      }
      case 11: {
        const own = { ...s, loop: true };
        return `var ${name} = ${1 + below(5)};\nwhile (${name} > 0) {\n${name}--;\n${inside(own)}}\n`;
      }
      case 12: {
        const own = { ...s, loop: true };
        return `var ${name} = 0;\nloop {\n${inside(own)}continuing { ${name}++; ${pick(s.vars)} += 1; break if ${name} > ${below(4)}; }\n}\n`;
      }
      default:
        return `${pick(s.vars)} ${pick(["", "+", "-", "*"])}= ${value(s)};\n`;
    }
  };
  for (let i = 0; i < 3; i++) {
    const name = `f${i}`;
    const s = {
      ints: ["a", "b", "v", "(*p)", "state"],
      vars: ["v", "state"],
      calls: functions.map((f) => f.name),
      loop: false,
      deep: 1,
    };
    s.leave = () =>
      next() < 0.1
        ? "discard;"
        : `return ${value(s, 1).replace(/\b(n\d+)\b/g, "v")};`;
    const text = `fn ${name}(a: i32, b: i32, p: ptr<function, i32>) -> i32 {\nvar v = a;\n*p += b;\n${list(s, 3)}return ${pick(["v", "a - b", "*p", "state"])};\n}\n`;
    functions.push({ name, text });
  }
  const s = {
    ints: ["k.i.x", "k.i.y", "k.x.z", "v", "w", "state"],
    vars: ["v", "w"],
    calls: functions.map((f) => f.name),
    loop: false,
    deep: 0,
    leave: () => pick(["discard;", "return vec4i(v, w, state, 1);"]),
  };
  return `${HEAD}
var<private> state: i32 = 3;
var<private> small: array<i32, 4>;
var<private> big: array<vec2i, 16>;
${functions.map((f) => f.text).join("")}
@fragment fn main(k: In) -> @location(0) vec4i {
var v = k.i.z;
var w = 1;
${list(s, 6)}return vec4i(v, w, state, small[0] ^ small[1] ^ small[2] ^ small[3] ^ big[v & 15].x);
}`;
}
const dividesByZero = (source) => {
  try {
    check(source);
    return false;
  } catch (e) {
    return /a division by 0/.test(e.message);
  }
};
let nodes = 0;
for (let i = 0; i < PROGRAMS; i++) {
  let source = made();
  // (What's constant mustn't be divided by 0.)
  while (dividesByZero(source)) source = made();
  const p = same(`program ${i} of seed ${seed}`, source, 30, 0);
  if (p !== null) t.each(p.body, () => nodes++);
}
if (process.env.SHOW) console.log(`${nodes / PROGRAMS} nodes a program`);

// ---------------------------------------------------------------- the pipeline

{
  const mask = body(`
  struct Out { @location(1) b: vec2u, @builtin(sample_mask) m: u32, @location(0) a: vec4f }
  fn out(k: In) -> Out { return Out(k.u.xy, k.u.z, k.g); }
  @fragment fn main(k: In) -> Out { return out(k); }`);
  const one = same("a mask, for one sample", mask, 20);
  const four = same("a mask, for four", mask, 20, 0, 4);
  const kinds = (p) =>
    p?.outputs.map((o) => `${o.kind[0]}${o.location ?? ""}`).join("");
  ok(kinds(one) === "c0c0c0c0c1c1", `one sample's outputs: ${kinds(one)}`);
  ok(kinds(four) === "c0c0c0c0c1c1s", `four samples': ${kinds(four)}`);
  const alive = (p) => p?.body[p.body.length - 1].alive;
  ok(alive(one) !== null && alive(four) === null, "who's alive");
}

/** What's refused, and at which line. */
const refused = (what, line, source, entry = "main") => {
  let said = "nothing";
  try {
    lower(check(source), entry, 1);
  } catch (e) {
    said = `${e.name}: ${e.message}`;
    if (e.name === "WgslError" && (line < 0 || said.includes(`line ${line}: `)))
      said = "";
  }
  ok(said === "", `${what}: ${said}`);
};
const f = "@fragment fn main(@location(0) x: vec2f) -> @location(0) vec4f";
refused("no entry point", -1, "fn main() {}");
refused("another name", -1, `${f} { return x.xyxy; }`, "other");
refused(
  "a pointer to a pointer",
  2,
  `fn g(p: ptr<function, f32>) {\n let q = &p; }\n${f} { return x.xyxy; }`,
);
refused(
  "a pointer to a parameter",
  2,
  `fn g(p: vec2f) {\n let q = &p; }\n${f} { return x.xyxy; }`,
);
refused("a derivative", 2, `${f} {\n return dpdx(x).xyxy; }`);
refused(
  "a bias",
  4,
  `@group(0) @binding(0) var t: texture_2d<f32>;
@group(0) @binding(1) var s: sampler;
${f} {
 return textureSampleBias(t, s, x, 1.0); }`,
);
refused(
  "which side is seen",
  -1,
  "@fragment fn main(@builtin(front_facing) a: bool) -> @location(0) vec4f { return vec4f(f32(a)); }",
);
refused(
  "a depth",
  -1,
  "@fragment fn main() -> @builtin(frag_depth) f32 { return 1.0; }",
);
refused(
  "a vertex that's nowhere",
  -1,
  "@vertex fn main() -> @location(0) vec4f { return vec4f(1.0); }",
);

// What's constant is worked out: nothing's left of an if, nor of a function's index.
{
  const p = expression("f", 2, "spot(2) * SCALE", {
    before: `const SCALE = 2.0;
    fn spot(n: i32) -> vec2f {
      if (n > 7) { return k_never(); }
      var all = array(vec2f(1.0, 2.0), vec2f(3.0, 4.0), vec2f(5.0, 6.0));
      return all[n];
    }
    fn k_never() -> vec2f { return vec2f(0.0); }`,
  });
  const kinds = new Set();
  t.each(p.body, (n) => kinds.add(n.k === "op" ? n.op : n.k));
  for (const k of ["if", "select", "ieq", "ult", "loop"])
    ok(!kinds.has(k), `there's a ${k} left`);
}
done();
