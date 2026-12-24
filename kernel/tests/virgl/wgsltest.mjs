// The compiler of @/gfx's shaders for virgl (src/gfx/virgl/wgsl.ts, WGSL to
// TGSI), on the host's GPU through virglrenderer's test server (vtest.ts):
// what fragment shaders come to for some hundred inputs, a pixel each, has to
// be what JavaScript says they do. First expressions and WGSL's functions,
// then programs made up at random (loops, jumps, calls, arrays), then what's
// between a pipeline's stages, targets and textures. Last, every entry point
// of @/gfx's own shaders has to be one that virglrenderer and the host's
// compiler take, and draw with.
//
//   node tests/virgl/wgsltest.mjs [SEED] [PROGRAMS]     (from kernel/)
//
// SHOW=1 in the environment shows the TGSI of what fails. With
// LIBGL_ALWAYS_SOFTWARE=1 the host's CPU draws (llvmpipe): what fails on the
// GPU only is its compiler's fault, as program 123 of seed 2 is on Intel's
// with Mesa 26.2.6. (llvmpipe has faults of its own in the pipeline's part.)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";

const seed = Number(process.argv[2] ?? 1);
const PROGRAMS = Number(process.argv[3] ?? 60);

const out = path.join(os.tmpdir(), `jsos-wgsltest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export { parseWgsl, compileShader, WgslError } from "./src/gfx/virgl/wgsl";
      export { openVtest } from "./tests/virgl/vtest";
      export * as hal from "./src/gfx/hal";
      export * as rays from "./src/gfx/hal-rays";
      export * as triangles from "./src/gfx/hal-triangles";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "error",
  alias: { "@": path.resolve("src") },
  define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
  plugins: [
    {
      name: "the shaders",
      setup(b) {
        // (They needn't be exported there.)
        const names = {
          "hal.ts": ["SHADER"],
          "hal-rays.ts": ["SHADER"],
          "hal-triangles.ts": ["shade", "SHOW"],
        };
        b.onLoad({ filter: /src\/gfx\/hal(-rays|-triangles)?\.ts$/ }, (a) => {
          let contents = fs.readFileSync(a.path, "utf8");
          for (const name of names[path.basename(a.path)])
            if (!contents.includes(`export const ${name} `))
              contents += `\nexport { ${name} };`;
          return { contents, loader: "ts" };
        });
      },
    },
  ],
});
const { parseWgsl, compileShader, WgslError, openVtest, hal, rays, triangles } =
  await import(out);
fs.unlinkSync(out);

let failures = 0;
let checks = 0;
function fail(message) {
  failures++;
  console.log(`FAIL: ${message}`);
}
function random(state) {
  let s = state >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

// ---------------------------------------------------------------- the GPU

let gpu;
try {
  gpu = await openVtest();
} catch (e) {
  console.log(`no GPU to test on: ${e.message}`);
  process.exit(0);
}

const FORMATS = {
  rgba32float: { format: 31, bytes: 16 },
  rgba32uint: { format: 196, bytes: 16 },
  rgba32sint: { format: 200, bytes: 16 },
  rgba16float: { format: 94, bytes: 8 },
  rg16uint: { format: 186, bytes: 4 },
  bgra8unorm: { format: 1, bytes: 4 },
  r8unorm: { format: 64, bytes: 1 },
  depth32float: { format: 18, bytes: 4 },
};
const [BLEND, RASTERIZER, DSA, SHADER, ELEMENTS, VIEW, SAMPLER, SURFACE] = [
  1, 2, 3, 4, 5, 6, 7, 8,
];
const STAGES = { vertex: 0, fragment: 1 };
const words = (...f) => [...new Uint32Array(new Float32Array(f).buffer)];

let handles = 0;
let stream = [];
const say = (command, kind, ...w) =>
  stream.push((command | (kind << 8) | (w.length << 16)) >>> 0, ...w);
function make(kind, ...w) {
  const h = ++handles;
  say(1, kind, h, ...w);
  return h;
}
const flush = () => {
  if (stream.length > 0) gpu.submit(Uint32Array.from(stream));
  stream = [];
};

function shader(c) {
  const text = new TextEncoder().encode(`${c.text}\0`);
  const h = ++handles;
  const most = 60000 * 4;
  for (let at = 0; at < text.length; at += most) {
    const part = new Uint8Array(
      Math.ceil(Math.min(most, text.length - at) / 4) * 4,
    );
    part.set(text.subarray(at, at + most));
    const place = at === 0 ? text.length : (at | 0x80000000) >>> 0;
    const w = [...new Uint32Array(part.buffer)];
    say(1, SHADER, h, STAGES[c.stage], place, c.tokens, 0, ...w);
    flush();
  }
  return h;
}

function buffer(bind, data) {
  const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const memory = gpu.memory(bytes.length);
  memory.bytes.set(bytes);
  const width = bytes.length;
  const r = gpu.create(
    {
      target: 0,
      format: 64,
      bind,
      width,
      height: 1,
      depth: 1,
      layers: 1,
      lastLevel: 0,
      samples: 0,
    },
    memory,
  );
  const box = { x: 0, y: 0, z: 0, w: width, h: 1, d: 1 };
  gpu.upload(r, { level: 0, box, offset: 0, stride: 0, layerStride: 0 });
  return { r, size: width };
}
/** A texture, of `data`'s pixels if there are any. */
function texture(format, width, height, samples = 0, data = null) {
  const { format: f, bytes } = FORMATS[format];
  const memory = gpu.memory(width * height * bytes);
  const r = gpu.create(
    {
      target: 2,
      format: f,
      bind: format === "depth32float" ? 1 : 10,
      width,
      height,
      depth: 1,
      layers: 1,
      lastLevel: 0,
      samples,
    },
    samples > 0 ? undefined : memory,
  );
  const t = { r, format, width, height, samples, memory };
  if (data !== null) {
    memory.bytes.set(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
    gpu.upload(r, whole(t));
  }
  return t;
}
const whole = (t) => ({
  level: 0,
  box: { x: 0, y: 0, z: 0, w: t.width, h: t.height, d: 1 },
  offset: 0,
  stride: t.width * FORMATS[t.format].bytes,
  layerStride: 0,
});
async function read(t, View) {
  flush();
  await gpu.download(t.r, whole(t));
  const { buffer: b } = t.memory.bytes;
  return new View(
    b,
    0,
    (t.width * t.height * FORMATS[t.format].bytes) / View.BYTES_PER_ELEMENT,
  );
}

const shaders = new Map();
/** An entry point's shader, compiled once. */
function compiled(module, entry) {
  const key = `${module.id} ${entry}`;
  let s = shaders.get(key);
  if (s === undefined) {
    const c = compileShader(module.m, entry);
    shaders.set(key, (s = { c, h: shader(c) }));
  }
  return s;
}
let modules = 0;
const parsed = (code) => ({ id: ++modules, m: parseWgsl(code), code });

/**
 * Draws: `module` and its entry points, the textures drawn into, and what's
 * bound, by "group.binding". A viewport as Gallium's drivers have it for a
 * picture whose first row is its top.
 */
function draw({
  module,
  vertex,
  fragment,
  targets,
  bound = {},
  count = 3,
  first = 0,
  instances = 1,
  instance = 0,
  attributes = [],
  clear = [0, 0, 0, 0],
  depth = null,
  ccw = true,
}) {
  const shapes = [
    compiled(vertex?.module ?? module, vertex?.entry ?? vertex),
    compiled(module, fragment),
  ];
  const [t] = targets;
  const surface = (x) => make(SURFACE, x.r, FORMATS[x.format].format, 0, 0);
  const zsurf = depth === null ? 0 : surface(depth);
  say(5, 0, targets.length, zsurf, ...targets.map(surface));
  say(
    4,
    0,
    0,
    ...words(t.width / 2, -t.height / 2, 1, t.width / 2, t.height / 2, 0),
  );
  if (clear !== null) {
    // (Each kind of target takes its colors as what they are.)
    const integers = t.format.endsWith("int");
    const color = integers ? clear : words(...clear);
    say(
      7,
      0,
      (4 * (2 ** targets.length - 1)) | (depth !== null ? 1 : 0),
      ...color,
      0,
      0,
      0,
    );
  }
  say(2, BLEND, make(BLEND, 0, 0, ...new Array(8).fill((15 << 27) >>> 0)));
  // (Reversed: what's greater is nearer.)
  say(2, DSA, make(DSA, depth === null ? 0 : 1 | 2 | (4 << 2), 0, 0, 0));
  // depth_clip, clip_halfz, flatshade_first, front_ccw, multisample, half_pixel_center
  const raster =
    (1 << 1) |
    (1 << 2) |
    (1 << 4) |
    ((ccw ? 1 : 0) << 15) |
    (1 << 25) |
    (1 << 29);
  say(
    2,
    RASTERIZER,
    make(RASTERIZER, raster, ...words(1), 0, 0, ...words(1), 0, 0, 0),
  );
  const elements = [];
  attributes.forEach((a, i) => {
    elements.push(0, 0, i, a.format);
  });
  say(2, ELEMENTS, make(ELEMENTS, ...elements));
  if (attributes.length > 0)
    say(
      6,
      0,
      ...attributes.flatMap((a) => [a.stride, 0, buffer(16, a.data).r]),
    );
  for (const { c, h } of shapes) {
    const stage = STAGES[c.stage];
    say(31, 0, h, stage);
    for (const b of c.bindings) {
      const what = bound[`${b.group}.${b.binding}`];
      if (what === undefined)
        throw new Error(`nothing's bound to ${b.group}.${b.binding}`);
      if (b.kind === "uniform") {
        const { r, size } = (what.uniform ??= buffer(64, what.data));
        say(27, 0, stage, b.slot, 0, size, r);
      } else if (b.kind === "storage") {
        const { r, size } = (what.storage ??= buffer(1 << 14, what.data));
        say(34, 0, stage, b.slot, 0, size, r);
      } else if (b.kind === "texture") {
        const f = FORMATS[what.format].format;
        const view = make(
          VIEW,
          what.r,
          (f | (2 << 24)) >>> 0,
          0,
          0,
          0 | (1 << 3) | (2 << 6) | (3 << 9),
        );
        say(10, 0, stage, b.slot, view);
        // (One that's only loaded from needs a sampler, too: GL has no texels of integers for one that's smooth, as it is without.)
        sampler(stage, b.slot, false);
      } else for (const slot of b.textures) sampler(stage, slot, what.smooth);
    }
  }
  say(8, 0, first, count, 4, 0, instances, 0, instance, 0, 0, 0, 0xffffffff, 0);
  flush();
}

/** Clamped to its edge; smooth or not, and no mipmaps. */
function sampler(stage, slot, smooth) {
  const s =
    2 |
    (2 << 3) |
    (2 << 6) |
    ((smooth ? 1 : 0) << 9) |
    (2 << 11) |
    ((smooth ? 1 : 0) << 13);
  say(18, 0, stage, slot, make(SAMPLER, s, 0, 0, 0, 0, 0, 0, 0));
}

let complained = 0;
/** What the server has complained of since. */
async function complaints() {
  await gpu.finished();
  const all = gpu.complaints;
  const now = all.slice(complained);
  complained = all.length;
  // (What it says of itself isn't of a shader.)
  return now
    .split("\n")
    .filter(
      (l) => /error|fail|illegal|invalid|warn/i.test(l) && !/fence/.test(l),
    )
    .join("\n");
}

// ---------------------------------------------------------------- expressions

const W = 16;
const N = W * W;
const next = random(seed);
const floats = new Float32Array(N * 8);
const signed = new Int32Array(N * 8);
for (let i = 0; i < floats.length; i++) {
  const size = [1, 10, 1000][Math.floor(next() * 3)];
  floats[i] = (next() * 2 - 1) * size;
  // (Some whole ones, and some that are the same as others.)
  if (next() < 0.1) floats[i] = Math.round(floats[i]);
  if (next() < 0.1) floats[i] = 0;
  const bits = Math.floor(next() * 32);
  signed[i] = (next() * 2 ** 32) >>> bits;
  if (next() < 0.5) signed[i] = -signed[i];
  if (next() < 0.1)
    signed[i] = [0, -1, 1, -2147483648, 2147483647][Math.floor(next() * 5)];
}
const COMMON = `
struct Inputs { scale: vec4f, m: mat4x4f, m3: mat3x3f, list: array<vec4f, 4>, n: i32, k: u32, two: vec2f, three: vec3f, last: f32 }
@group(0) @binding(0) var<uniform> c: Inputs;
@group(0) @binding(1) var<storage, read> floats: array<vec4f>;
@group(0) @binding(2) var<storage, read> ints: array<vec4i>;
@group(0) @binding(3) var<storage, read> words: array<u32>;
struct Mixed { a: vec3f, b: f32, c: vec2f, d: u32, e: i32, f: array<vec2f, 2> }
@group(0) @binding(4) var<storage, read> mixed: array<Mixed>;
@vertex fn whole(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32(i & 1) * 4.0 - 1.0, f32(i >> 1) * 4.0 - 1.0, 0.0, 1.0);
}
`;
const inputs = new ArrayBuffer(16 + 64 + 48 + 64 + 8 + 8 + 8 + 8 + 16);
const uniform = {
  scale: [1, 2, 3, 4],
  m: Array.from({ length: 16 }, (_, i) => (i * 7) % 5),
  m3: [2, 0, 1, 0, 3, 1, 1, 1, 5],
  list: Array.from({ length: 16 }, (_, i) => i + 0.5),
  n: -7,
  k: 11,
  two: [0.25, 0.75],
  three: [5, 6, 7],
  last: 8,
};
{
  const f = new Float32Array(inputs);
  f.set(uniform.scale, 0);
  f.set(uniform.m, 4);
  for (let i = 0; i < 3; i++)
    f.set(uniform.m3.slice(i * 3, i * 3 + 3), 20 + i * 4);
  f.set(uniform.list, 32);
  new Int32Array(inputs)[48] = uniform.n;
  new Uint32Array(inputs)[49] = uniform.k;
  f.set(uniform.two, 50);
  f.set(uniform.three, 52);
  f[55] = uniform.last;
}
// Mixed is 48 bytes: a at 0, b 12, c 16, d 24, e 28, f 32.
const mixed = new ArrayBuffer(48 * N);
{
  const f = new Float32Array(mixed);
  const u = new Uint32Array(mixed);
  for (let i = 0; i < N; i++) {
    for (let k = 0; k < 12; k++) f[i * 12 + k] = i * 100 + k;
    u[i * 12 + 6] = i * 3;
    u[i * 12 + 7] = -i;
  }
}
const bound = {
  "0.0": { data: new Uint8Array(inputs) },
  0.1: { data: floats },
  0.2: { data: signed },
  0.3: { data: new Uint32Array(signed.buffer) },
  0.4: { data: new Uint8Array(mixed) },
};

const wholeModule = parsed(COMMON);
/** What a fragment shader's body comes to for every pixel: four words each. `a`, `b` are vectors of floats, `i`, `j` of integers and `u`, `v` of unsigned ones. */
async function run(name, body, more = "") {
  const module = parsed(`${COMMON}${more}
@fragment fn main(@builtin(position) place: vec4f) -> @location(0) vec4u {
  let at = u32(place.y) * ${W} + u32(place.x);
  let a = floats[at]; let b = floats[at + ${N}];
  let i = ints[at]; let j = ints[at + ${N}];
  let u = vec4u(i); let v = vec4u(j);
  ${body}
}`);
  const t = texture("rgba32uint", W, W);
  draw({
    module,
    vertex: { module: wholeModule, entry: "whole" },
    fragment: "main",
    targets: [t],
    bound,
  });
  const got = (await read(t, Uint32Array)).slice();
  const wrong = await complaints();
  gpu.destroy(t.r);
  if (wrong !== "") {
    fail(`${name}: ${wrong.slice(0, 1000)}`);
    if (process.env.SHOW) console.log(shaders.get(`${module.id} main`).c.text);
  }
  return { got, module };
}
const f32 = Math.fround;
const asFloats = (u) => new Float32Array(u.buffer, u.byteOffset, u.length);
const asInts = (u) => new Int32Array(u.buffer, u.byteOffset, u.length);
const vec = (all, at) => all.subarray(at * 4, at * 4 + 4);
/** What the inputs are at a pixel. */
const at = (p) => {
  const u = new Uint32Array(signed.buffer);
  return {
    p,
    a: vec(floats, p),
    b: vec(floats, p + N),
    i: vec(signed, p),
    j: vec(signed, p + N),
    u: vec(u, p),
    v: vec(u, p + N),
  };
};
const near = (x, y, tolerance) =>
  Object.is(x, y) ||
  x === y ||
  (x !== x && y !== y) ||
  Math.abs(x - y) <= tolerance * Math.max(1e-3, Math.abs(x), Math.abs(y));

/**
 * An expression of a type ("f", "i", "u" or "b" of `n`) and what it is in
 * JavaScript: `of` is given the inputs. Null, or null for a component: it
 * needn't be anything.
 */
async function expect(type, n, text, of, tolerance = 2e-6, more = "") {
  checks++;
  const kind =
    type === "f" ? "f32" : type === "i" ? "i32" : type === "u" ? "u32" : "bool";
  const t = n === 1 ? kind : `vec${n}<${kind}>`;
  const bits =
    type === "b"
      ? `select(${n === 1 ? "0u" : `vec${n}u(0)`}, ${n === 1 ? "1u" : `vec${n}u(1)`}, r)`
      : `bitcast<${n === 1 ? "u32" : `vec${n}u`}>(r)`;
  const filled = n === 4 ? bits : `vec4u(${bits}${", 0".repeat(4 - n)})`;
  const { got, module } = await run(
    text,
    `let r: ${t} = ${text};\n  return ${filled};`,
    more,
  );
  const values =
    type === "f" ? asFloats(got) : type === "i" ? asInts(got) : got;
  for (let p = 0; p < N; p++) {
    const w = at(p);
    let wanted = of(w);
    if (wanted === null) continue;
    if (typeof wanted === "number" || typeof wanted === "boolean")
      wanted = [wanted];
    const ok = [...wanted].every((x, k) => {
      if (x === null) return true;
      const y = values[p * 4 + k];
      if (type === "f") return near(f32(x), y, tolerance);
      return Number(x) === y;
    });
    if (ok) continue;
    fail(
      `${text}: ${[...values.subarray(p * 4, p * 4 + n)]}, not ${[...wanted]} (a ${w.a} b ${w.b} i ${w.i} j ${w.j})`,
    );
    if (process.env.SHOW) console.log(shaders.get(`${module.id} main`).c.text);
    return;
  }
}
const each = (x, f) => [...x].map(f);
const dot = (x, y, n = x.length) => {
  let s = 0;
  for (let k = 0; k < n; k++) s += x[k] * y[k];
  return s;
};
const reverse = (x) => {
  let r = 0;
  for (let k = 0; k < 32; k++) if ((x >>> k) & 1) r |= 1 << (31 - k);
  return r >>> 0;
};
const divided = (x, y) => (y === 0 ? x : y === -1 ? -x | 0 : Math.trunc(x / y));
const left = (x, y) => (y === 0 || y === -1 ? 0 : (x % y) | 0);

// Floats.
await expect("f", 4, "a + b", ({ a, b }) => each(a, (x, k) => x + b[k]));
await expect(
  "f",
  4,
  "a - b * 2",
  ({ a, b }) => each(a, (x, k) => f32(x - f32(b[k] * 2))),
  1e-5,
);
await expect("f", 3, "a.zxy * b.x", ({ a, b }) => [
  a[2] * b[0],
  a[0] * b[0],
  a[1] * b[0],
]);
await expect("f", 2, "1.0 / a.yw", ({ a }) =>
  [1 / a[1], 1 / a[3]].map((x) => (Number.isFinite(x) ? x : null)),
);
await expect("f", 4, "a / b", ({ a, b }) =>
  each(a, (x, k) => (b[k] === 0 ? null : x / b[k])),
);
await expect("f", 4, "-a", ({ a }) => each(a, (x) => -x));
await expect(
  "f",
  1,
  "a.x - -(b.y - a.z)",
  ({ a, b }) => a[0] + (b[1] - a[2]),
  1e-4,
);
await expect("f", 4, "a % 3.0", ({ a }) => each(a, (x) => x % 3), 1e-2);
await expect("f", 4, "abs(a) + sign(b)", ({ a, b }) =>
  each(a, (x, k) => Math.abs(x) + Math.sign(b[k])),
);
await expect("f", 4, "floor(a) + ceil(b)", ({ a, b }) =>
  each(a, (x, k) => Math.floor(x) + Math.ceil(b[k])),
);
await expect(
  "f",
  4,
  "trunc(a) - fract(b)",
  ({ a, b }) => each(a, (x, k) => Math.trunc(x) - f32(b[k] - Math.floor(b[k]))),
  1e-4,
);
await expect("f", 4, "round(a)", ({ a }) =>
  each(a, (x) =>
    Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x),
  ),
);
await expect("f", 4, "round(vec4f(0.5, 1.5, 2.5, -0.5) + 0.0 * a)", () => [
  0, 2, 2, 0,
]);
await expect("f", 4, "min(a, b) * max(a, vec4f(1.0))", ({ a, b }) =>
  each(a, (x, k) => Math.min(x, b[k]) * Math.max(x, 1)),
);
await expect("f", 3, "clamp(a.xyz, vec3f(-1.0), c.three)", ({ a }) =>
  each(a.subarray(0, 3), (x, k) => Math.min(Math.max(x, -1), uniform.three[k])),
);
await expect("f", 4, "saturate(a)", ({ a }) =>
  each(a, (x) => Math.min(Math.max(x, 0), 1)),
);
await expect(
  "f",
  4,
  "mix(a, b, 0.25)",
  ({ a, b }) =>
    each(a, (x, k) =>
      Math.abs(x) > 100 || Math.abs(b[k]) > 100 ? null : x * 0.75 + b[k] * 0.25,
    ),
  1e-4,
);
await expect(
  "f",
  4,
  "mix(a, b, c.list[0] / 4.0)",
  ({ a, b }) =>
    each(a, (x, k) => {
      const t = (k + 0.5) / 4;
      return Math.abs(x) > 100 || Math.abs(b[k]) > 100
        ? null
        : x * (1 - t) + b[k] * t;
    }),
  1e-2,
);
await expect("f", 4, "step(a, b)", ({ a, b }) =>
  each(a, (x, k) => (x <= b[k] ? 1 : 0)),
);
await expect(
  "f",
  4,
  "smoothstep(vec4f(-2.0), c.scale, a)",
  ({ a }) =>
    each(a, (x, k) => {
      const t = Math.min(Math.max((x + 2) / (k + 3), 0), 1);
      return t * t * (3 - 2 * t);
    }),
  1e-4,
);
await expect(
  "f",
  4,
  "fma(a, b, c.scale)",
  ({ a, b }) => each(a, (x, k) => x * b[k] + k + 1),
  1e-3,
);
await expect("f", 4, "sqrt(abs(a))", ({ a }) =>
  each(a, (x) => Math.sqrt(Math.abs(x))),
);
await expect(
  "f",
  2,
  "inverseSqrt(abs(a.zw) + 1.0)",
  ({ a }) => [2, 3].map((k) => 1 / Math.sqrt(Math.abs(a[k]) + 1)),
  1e-5,
);
await expect(
  "f",
  4,
  "vec4f(sin(a.xy), cos(b.wz))",
  ({ a, b }) =>
    [a[0], a[1], b[3], b[2]].map((x, k) =>
      Math.abs(x) > 50 ? null : k < 2 ? Math.sin(x) : Math.cos(x),
    ),
  2e-2,
);
await expect(
  "f",
  1,
  "tan(a.x * 0.001)",
  ({ a }) => Math.tan(a[0] * 0.001),
  1e-3,
);
await expect(
  "f",
  4,
  "atan2(a, b)",
  ({ a, b }) =>
    each(a, (x, k) => (x === 0 && b[k] <= 0 ? null : Math.atan2(x, b[k]))),
  1e-5,
);
await expect(
  "f",
  3,
  "atan(a.xyz)",
  ({ a }) => each(a.subarray(0, 3), Math.atan),
  1e-5,
);
await expect(
  "f",
  1,
  "asin(clamp(a.x, -1.0, 1.0)) + acos(clamp(b.x, -1.0, 1.0))",
  ({ a, b }) =>
    Math.asin(Math.min(Math.max(a[0], -1), 1)) +
    Math.acos(Math.min(Math.max(b[0], -1), 1)),
  1e-3,
);
await expect(
  "f",
  2,
  "exp(a.xy * 0.01) + exp2(b.xy * 0.01)",
  ({ a, b }) => [0, 1].map((k) => Math.exp(a[k] * 0.01) + 2 ** (b[k] * 0.01)),
  1e-4,
);
await expect(
  "f",
  2,
  "log(abs(a.xy) + 2.0) + log2(abs(b.xy) + 2.0)",
  ({ a, b }) =>
    [0, 1].map(
      (k) => Math.log(Math.abs(a[k]) + 2) + Math.log2(Math.abs(b[k]) + 2),
    ),
  1e-4,
);
await expect(
  "f",
  3,
  "pow(abs(a.xyz) + 1.0, vec3f(2.0, 0.5, 1.5))",
  ({ a }) => [2, 0.5, 1.5].map((y, k) => (Math.abs(a[k]) + 1) ** y),
  1e-3,
);
await expect(
  "f",
  4,
  "radians(a) + degrees(b * 0.01)",
  ({ a, b }) => each(a, (x, k) => (x * Math.PI) / 180 + (b[k] * 1.8) / Math.PI),
  1e-3,
);
await expect("f", 1, "dot(a, b)", ({ a, b }) => dot(a, b), 1e-2);
await expect(
  "f",
  1,
  "dot(a.xy, b.zw) + dot(a.xyz, c.three)",
  ({ a, b }) => a[0] * b[2] + a[1] * b[3] + dot(a, uniform.three, 3),
  1e-2,
);
await expect(
  "f",
  1,
  "length(a.xyz) + length(b.xy) + length(a.w)",
  ({ a, b }) =>
    Math.hypot(a[0], a[1], a[2]) + Math.hypot(b[0], b[1]) + Math.abs(a[3]),
  1e-5,
);
await expect(
  "f",
  1,
  "distance(a.xyz, b.xyz)",
  ({ a, b }) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]),
  1e-4,
);
await expect(
  "f",
  3,
  "normalize(a.xyz + vec3f(0.0, 0.0, 3000.0))",
  ({ a }) => {
    const v = [a[0], a[1], a[2] + 3000];
    const l = Math.hypot(...v);
    return v.map((x) => x / l);
  },
  1e-3,
);
await expect(
  "f",
  3,
  "cross(a.xyz, b.xyz)",
  ({ a, b }) =>
    [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ].map((x, k) =>
      Math.abs(x) < 0.01 * Math.abs(a[(k + 1) % 3] * b[(k + 2) % 3]) ? null : x,
    ),
  1e-3,
);
await expect(
  "f",
  3,
  "reflect(a.xyz, vec3f(0.6, 0.0, 0.8))",
  ({ a }) => {
    const n = [0.6, 0, 0.8];
    const d = dot(a, n, 3);
    return n.map((x, k) =>
      Math.abs(a[k] - 2 * d * x) < 0.01 * Math.abs(a[k])
        ? null
        : a[k] - 2 * d * x,
    );
  },
  1e-3,
);
await expect(
  "f",
  3,
  "faceForward(a.xyz, vec3f(1.0, 0.0, 0.0), b.xyz)",
  ({ a, b }) => each(a.subarray(0, 3), (x) => (b[0] < 0 ? x : -x)),
);
// Vectors of parts, and what's of no type yet.
await expect("f", 4, "vec4f(a.xy, b.x, 1)", ({ a, b }) => [
  a[0],
  a[1],
  b[0],
  1,
]);
await expect("f", 4, "vec4f(1, a.yzw)", ({ a }) => [1, a[1], a[2], a[3]]);
await expect("f", 4, "vec4f(a.w, vec2f(b.z, a.y), a.x).wzyx", ({ a, b }) => [
  a[0],
  a[1],
  b[2],
  a[3],
]);
await expect("f", 3, "vec3f(a.z, a.y, a.x)", ({ a }) => [a[2], a[1], a[0]]);
await expect("f", 3, "vec3(a.x + 1, 2, 3.5)", ({ a }) => [a[0] + 1, 2, 3.5]);
await expect("f", 2, "vec2(1, 2) * 1.5 + vec2f(a.x)", ({ a }) => [
  1.5 + a[0],
  3 + a[0],
]);
await expect("f", 4, "a.rgba.bgra", ({ a }) => [a[2], a[1], a[0], a[3]]);
// Matrices.
await expect(
  "f",
  4,
  "c.m * a",
  ({ a }) =>
    [0, 1, 2, 3].map((r) =>
      dot(
        [0, 1, 2, 3].map((k) => uniform.m[k * 4 + r]),
        a,
      ),
    ),
  1e-2,
);
await expect(
  "f",
  4,
  "a * c.m",
  ({ a }) => [0, 1, 2, 3].map((k) => dot(uniform.m.slice(k * 4, k * 4 + 4), a)),
  1e-2,
);
await expect(
  "f",
  3,
  "c.m3 * a.xyz",
  ({ a }) =>
    [0, 1, 2].map((r) =>
      dot(
        [0, 1, 2].map((k) => uniform.m3[k * 3 + r]),
        a,
        3,
      ),
    ),
  1e-2,
);
await expect("f", 3, "(c.m3 * c.m3)[2] + c.m[i32(at & 3)].xyz", ({ p }) =>
  [0, 1, 2].map(
    (r) =>
      dot(
        [0, 1, 2].map((k) => uniform.m3[k * 3 + r]),
        uniform.m3.slice(6),
      ) + uniform.m[(p & 3) * 4 + r],
  ),
);
// Uniforms and storage.
await expect(
  "f",
  4,
  "vec4f(c.two, c.three.z, c.last) + f32(c.n) + f32(c.k)",
  () => [4.25, 4.75, 11, 12],
);
await expect("f", 4, "c.list[at & 3] + c.list[3]", ({ p }) =>
  [0, 1, 2, 3].map((k) => (p & 3) * 4 + k + 0.5 + 12.5 + k),
);
await expect(
  "f",
  1,
  "c.list[at & 3][(at >> 2) & 3]",
  ({ p }) => (p & 3) * 4 + ((p >> 2) & 3) + 0.5,
);
await expect(
  "f",
  1,
  "floats[at / 2][at % 4]",
  ({ p }) => floats[(p >> 1) * 4 + (p % 4)],
);
await expect("u", 2, "vec2u(words[at * 3 + 1], words[2])", ({ p }) => [
  signed[p * 3 + 1] >>> 0,
  signed[2] >>> 0,
]);
await expect("f", 4, "vec4f(mixed[at].a, mixed[at].b)", ({ p }) =>
  [0, 1, 2, 3].map((k) => p * 100 + k),
);
await expect(
  "f",
  4,
  "vec4f(mixed[at].c, f32(mixed[at].d), f32(mixed[at].e))",
  ({ p }) => [p * 100 + 4, p * 100 + 5, p * 3, -p],
);
await expect("f", 4, "vec4f(mixed[at].f[1], mixed[at].f[at & 1])", ({ p }) =>
  [10, 11, 8 + (p & 1) * 2, 9 + (p & 1) * 2].map((k) => p * 100 + k),
);
await expect(
  "f",
  4,
  "of(mixed[at])",
  ({ p }) => [p * 100 + 2, p * 100 + 3, p * 100 + 5 + p * 3, p * 100 + 11 - p],
  2e-6,
  "fn of(m: Mixed) -> vec4f { return vec4f(m.a.z, m.b, m.c.y + f32(m.d), m.f[1].y + f32(m.e)); }",
);

// Integers.
await expect("i", 4, "i + j * 3", ({ i, j }) =>
  each(i, (x, k) => (x + Math.imul(j[k], 3)) | 0),
);
await expect("i", 4, "i - j", ({ i, j }) => each(i, (x, k) => (x - j[k]) | 0));
await expect("i", 2, "-i.yx - 5", ({ i }) => [
  (-i[1] - 5) | 0,
  (-i[0] - 5) | 0,
]);
await expect("i", 4, "i / j", ({ i, j }) =>
  each(i, (x, k) => divided(x, j[k])),
);
await expect("i", 4, "i % j", ({ i, j }) => each(i, (x, k) => left(x, j[k])));
await expect("i", 4, "i / 7 + i % 7", ({ i }) =>
  each(i, (x) => Math.trunc(x / 7) + (x % 7)),
);
await expect("i", 4, "i % 8", ({ i }) => each(i, (x) => (x % 8) | 0));
await expect("u", 4, "u / v", ({ u, v }) =>
  each(u, (x, k) => (v[k] === 0 ? x : Math.floor(x / v[k]))),
);
await expect("u", 4, "u % v", ({ u, v }) =>
  each(u, (x, k) => (v[k] === 0 ? 0 : x % v[k])),
);
await expect("u", 4, "u / 5 + u % 8", ({ u }) =>
  each(u, (x) => (Math.floor(x / 5) + (x % 8)) >>> 0),
);
await expect("u", 4, "u * v - 1", ({ u, v }) =>
  each(u, (x, k) => (Math.imul(x, v[k]) - 1) >>> 0),
);
await expect("u", 4, "(u & v) | (u ^ vec4u(0xff00ff))", ({ u, v }) =>
  each(u, (x, k) => ((x & v[k]) | (x ^ 0xff00ff)) >>> 0),
);
await expect("u", 4, "~u", ({ u }) => each(u, (x) => ~x >>> 0));
await expect("u", 3, "~u.yzw", ({ u }) => [1, 2, 3].map((k) => ~u[k] >>> 0));
await expect("i", 4, "~i << (v & vec4u(31))", ({ i, v }) =>
  each(i, (x, k) => ~x << (v[k] & 31)),
);
await expect("i", 4, "i >> v", ({ i, v }) =>
  each(i, (x, k) => x >> (v[k] & 31)),
);
await expect("u", 4, "u >> v", ({ u, v }) =>
  each(u, (x, k) => x >>> (v[k] & 31)),
);
await expect("i", 1, "1 << u.x", ({ u }) => 1 << (u[0] & 31));
await expect("u", 1, "1u << (at & 31)", ({ p }) => (1 << (p & 31)) >>> 0);
await expect("i", 4, "abs(i) + sign(j)", ({ i, j }) =>
  each(i, (x, k) => ((x < 0 ? -x : x) + Math.sign(j[k])) | 0),
);
await expect("i", 4, "min(i, j) ^ max(i, vec4i(3))", ({ i, j }) =>
  each(i, (x, k) => Math.min(x, j[k]) ^ Math.max(x, 3)),
);
await expect("u", 4, "clamp(u, vec4u(5), v | vec4u(5))", ({ u, v }) =>
  each(u, (x, k) => Math.min(Math.max(x, 5), (v[k] | 5) >>> 0)),
);
await expect(
  "i",
  1,
  "dot(i.xyz, j.xyz)",
  ({ i, j }) =>
    (Math.imul(i[0], j[0]) + Math.imul(i[1], j[1]) + Math.imul(i[2], j[2])) | 0,
);
await expect("u", 4, "countOneBits(u)", ({ u }) =>
  each(u, (x) => x.toString(2).replaceAll("0", "").length),
);
await expect("u", 4, "reverseBits(u)", ({ u }) => each(u, reverse));
await expect(
  "u",
  2,
  "vec2u(firstTrailingBit(u.y), firstLeadingBit(u.y))",
  ({ u }) =>
    u[1] === 0
      ? [0xffffffff, 0xffffffff]
      : [31 - Math.clz32(u[1] & -u[1]), 31 - Math.clz32(u[1])],
);
await expect("u", 4, "extractBits(u, 5, 9)", ({ u }) =>
  each(u, (x) => (x >>> 5) & 511),
);
await expect("i", 1, "extractBits(i.z, 3, 6)", ({ i }) => (i[2] << 23) >> 26);
await expect(
  "u",
  1,
  "insertBits(u.w, v.y, 4, 8)",
  ({ u, v }) => ((u[3] & ~0xff0) | ((v[1] & 255) << 4)) >>> 0,
);
await expect("f", 4, "unpack4x8unorm(u.y)", ({ u }) =>
  [0, 8, 16, 24].map((k) => ((u[1] >>> k) & 255) / 255),
);
await expect("f", 3, "unpack4x8unorm(u.y).zyx", ({ u }) =>
  [16, 8, 0].map((k) => ((u[1] >>> k) & 255) / 255),
);
await expect("f", 4, "unpack4x8snorm(u.y)", ({ u }) =>
  [24, 16, 8, 0].map((k) => Math.max(((u[1] << k) >> 24) / 127, -1)),
);
await expect("u", 1, "pack4x8unorm(a)", ({ a }) => {
  let r = 0;
  each(
    a,
    (x, k) =>
      (r |= Math.floor(0.5 + 255 * Math.min(Math.max(x, 0), 1)) << (8 * k)),
  );
  return r >>> 0;
});

// Conversions.
await expect(
  "f",
  4,
  "vec4f(i) + vec4f(u)",
  ({ i, u }) => each(i, (x, k) => f32(x) + f32(u[k])),
  1e-5,
);
await expect("i", 4, "vec4i(a)", ({ a }) => each(a, Math.trunc));
await expect("u", 4, "vec4u(abs(a))", ({ a }) =>
  each(a, (x) => Math.trunc(Math.abs(x))),
);
await expect("u", 4, "vec4u(i) + vec4u(vec4<bool>(j))", ({ i, j }) =>
  each(i, (x, k) => (x + (j[k] !== 0 ? 1 : 0)) >>> 0),
);
await expect("f", 3, "vec3f(a.xyz > b.xyz)", ({ a, b }) =>
  [0, 1, 2].map((k) => (a[k] > b[k] ? 1 : 0)),
);
await expect("b", 2, "vec2<bool>(a.xy)", ({ a }) => [a[0] !== 0, a[1] !== 0]);
await expect("u", 4, "bitcast<vec4u>(-a)", ({ a }) => [
  ...new Uint32Array(Float32Array.from(each(a, (x) => -x)).buffer),
]);
await expect("f", 1, "bitcast<f32>((u.x & 0x7fffff) | 0x3f800000)", ({ u }) => {
  const w = Uint32Array.of((u[0] & 0x7fffff) | 0x3f800000);
  return new Float32Array(w.buffer)[0];
});
await expect("i", 4, "bitcast<vec4i>(u) + vec4i(v)", ({ u, v }) =>
  each(u, (x, k) => (x + v[k]) | 0),
);

// Truth.
for (const op of ["<", "<=", ">", ">=", "==", "!="]) {
  const js = new Function(
    "x",
    "y",
    `return x ${op}${op.length === 2 && "=!".includes(op[0]) ? "=" : ""} y;`,
  );
  await expect("b", 4, `a ${op} b`, ({ a, b }) =>
    each(a, (x, k) => js(x, b[k])),
  );
  await expect("b", 4, `i ${op} j`, ({ i, j }) =>
    each(i, (x, k) => js(x, j[k])),
  );
  await expect("b", 4, `u ${op} v.yxwz`, ({ u, v }) =>
    each(u, (x, k) => js(x, v[k ^ 1])),
  );
}
await expect(
  "b",
  1,
  "!(a.x < b.x) && (i.x > 0 || u.y == 0)",
  ({ a, b, i, u }) => !(a[0] < b[0]) && (i[0] > 0 || u[1] === 0),
);
await expect(
  "b",
  1,
  "at < 9 || floats[at - 9].x > 0.0 && ints[at].x < 0",
  ({ p }) => p < 9 || (floats[(p - 9) * 4] > 0 && signed[p * 4] < 0),
);
await expect("b", 3, "!(i.xyz == j.xyz) & (a.xyz > b.xyz)", ({ a, b, i, j }) =>
  [0, 1, 2].map((k) => i[k] !== j[k] && a[k] > b[k]),
);
await expect(
  "b",
  2,
  "vec2<bool>(any(a.xyz > b.xyz), all(a > b))",
  ({ a, b }) => [
    [0, 1, 2].some((k) => a[k] > b[k]),
    [0, 1, 2, 3].every((k) => a[k] > b[k]),
  ],
);
await expect("f", 4, "select(a, b, i > j)", ({ a, b, i, j }) =>
  each(a, (x, k) => (i[k] > j[k] ? b[k] : x)),
);
await expect("f", 3, "select(-a.xyz, vec3f(1.0), i.x > 0)", ({ a, i }) =>
  each(a.subarray(0, 3), (x) => (i[0] > 0 ? 1 : -x)),
);
await expect("i", 1, "select(1 << u.x, -8, i.x == 3)", ({ u, i }) =>
  i[0] === 3 ? -8 : 1 << (u[0] & 31),
);

// ---------------------------------------------------------------- variables

/** The same with statements: `body` returns a vec4i, and so does `js`, of the inputs. */
async function program(name, body, js, more = "") {
  checks++;
  const { got, module } = await run(
    name,
    `return bitcast<vec4u>(go(at, a, b, i, j));`,
    `
${more}
fn go(at: u32, a: vec4f, b: vec4f, i: vec4i, j: vec4i) -> vec4i {
${body}
}`,
  );
  const values = asInts(got);
  for (let p = 0; p < N; p++) {
    const wanted = js(at(p));
    if (wanted.every((x, k) => (x | 0) === values[p * 4 + k])) continue;
    fail(`${name}: ${vec(values, p)}, not ${wanted} (at ${p})`);
    if (process.env.SHOW)
      console.log(module.code, shaders.get(`${module.id} main`).c.text);
    return;
  }
}
await program(
  "components",
  `var v = i; v.x += j.y; v.w = v.x ^ v.y; v[1] = 7; v[at & 3] -= 100; let w = v; v.z++; v.x--; return v + w;`,
  ({ i, j, p }) => {
    const v = [...i];
    v[0] = (v[0] + j[1]) | 0;
    v[3] = v[0] ^ v[1];
    v[1] = 7;
    v[p & 3] = (v[p & 3] - 100) | 0;
    const w = v.slice();
    v[2]++;
    v[0]--;
    return v.map((x, k) => (x + w[k]) | 0);
  },
);
await program(
  "swapped",
  `var s = Two(i.x, i.y, vec2i(1, 2)); s = Two(s.b, s.a, s.c.yx); s = Two(s.b, s.c.x, vec2i(s.a, s.c.y));
   var x = i.z; var y = j.z; let t = x; x = y; y = t; return vec4i(s.a ^ x, s.b, s.c.x, s.c.y ^ y);`,
  ({ i, j }) => [i[0] ^ j[2], 2, i[1], 1 ^ i[2]],
  "struct Two { a: i32, b: i32, c: vec2i }",
);
await program(
  "arrays",
  `var list = array<vec2i, 5>(i.xy, i.zw, j.xy, j.zw, vec2i(3));
   list[at % 5].y = 9; list[(at + 1) % 5] = list[at % 5] + 1; list[2].x += 5;
   var none: array<i32, 7>; none[at % 7] = 4;
   let fixed = array(5, 6, 7, 8);
   var both: array<Pair, 3>; both[at % 3] = Pair(vec3i(1, 2, 3), i.x, j.x); both[1].b ^= 8;
   let one = both[(at + 1) % 3]; let two = both[at % 3];
   return vec4i(list[at % 5].y + list[4].x, list[(at + 2) % 5].x, none[3] + fixed[at & 3], one.b + two.a.z + two.b + two.c);`,
  ({ i, j, p }) => {
    const list = [
      [i[0], i[1]],
      [i[2], i[3]],
      [j[0], j[1]],
      [j[2], j[3]],
      [3, 3],
    ];
    list[p % 5][1] = 9;
    list[(p + 1) % 5] = list[p % 5].map((x) => (x + 1) | 0);
    list[2][0] = (list[2][0] + 5) | 0;
    const both = [0, 1, 2].map((k) =>
      k === p % 3 ? [i[0], j[0], 3] : [0, 0, 0],
    );
    both[1][0] ^= 8;
    const two = both[p % 3];
    return [
      list[p % 5][1] + list[4][0],
      list[(p + 2) % 5][0],
      (p % 7 === 3 ? 4 : 0) + 5 + (p & 3),
      both[(p + 1) % 3][0] + two[2] + two[0] + two[1],
    ];
  },
  "struct Pair { a: vec3i, b: i32, c: i32 }",
);
await program(
  "pointers and private variables",
  `calls = i.x; var list: array<i32, 4>; var n = 2; let p = &list;
   fill(&list, &n, i.y); let was = calls + next() * 2; (*p)[1] ^= n;
   let q = &list[at & 3]; *q += 1000;
   return vec4i(list[at & 3], was, list[1] + calls, sum(list));`,
  ({ i, p }) => {
    let calls = i[0];
    const next = () => (calls = (calls + 1) | 0);
    let n = 2;
    const list = [0, 0, 0, 0];
    for (let k = 0; k < 4; k++) {
      list[k] = (i[1] + Math.imul(k, n)) | 0;
      n += next() & 1;
    }
    const was = (calls + next() * 2) | 0;
    list[1] ^= n;
    list[p & 3] = (list[p & 3] + 1000) | 0;
    return [
      list[p & 3],
      was,
      list[1] + calls,
      list.reduce((x, y) => (x + y) | 0, 5),
    ];
  },
  `var<private> calls: i32; var<private> begun = 5;
   fn next() -> i32 { calls++; return calls; }
   fn fill(list: ptr<function, array<i32, 4>>, n: ptr<function, i32>, from_there: i32) {
     for (var k = 0; k < 4; k++) { (*list)[k] = from_there + k * *n; *n += next() & 1; }
   }
   fn sum(list: array<i32, 4>) -> i32 { var s = begun; for (var k = 0; k < 4; k++) { s += list[k]; } return s; }`,
);
await program(
  "names in continuing, and pointers to parts of what a pointer's to",
  `var n = 0; var s = 0;
   loop { if (n == (i.x & 3)) { n += 3; continue; } s += n; continuing { n++; let z = s * 3 + (i.y & 15); break if n > 6 || (z & 7) == 4; } }
   var p: Pair; change(&p, n, j.x & 15);
   return vec4i(n, s, p.a, p.b[1] * 100 + p.b[3]);`,
  ({ i, j }) => {
    let [n, s] = [0, 0];
    for (;;) {
      if (n === (i[0] & 3)) n += 3;
      else s += n;
      n++;
      if (n > 6 || ((s * 3 + (i[1] & 15)) & 7) === 4) break;
    }
    const b = [0, 0, 0, n * 2];
    b[j[0] & 3] += j[0] & 15;
    return [n, s, n, b[1] * 100 + b[3]];
  },
  `struct Pair { a: i32, b: array<i32, 4> }
   fn add(p: ptr<function, i32>, by: i32) { *p += by; }
   fn change(q: ptr<function, Pair>, x: i32, y: i32) {
     add(&(*q).a, x); add(&(*q).b[y & 3], y);
     let last = &(*q).b[3]; add(last, x * 2);
   }`,
);
await program(
  "loops of every kind",
  `var n = 0; var k = 0;
   loop { if (k == 3) { k += 2; continue; } if (k > 9) { break; } n += k; continuing { k++; break if n > 1000; } }
   while (true) { n ^= 5; if (n > i.x) { break; } n += 7919; if (n < 0) { break; } if (n > 200000) { return vec4i(n, 1, 2, 3); } }
   for (;;) { k--; if ((k & 1) == 0) { continue; } if (k < 4) { break; } { let k = 100; n += k; } }
   return vec4i(n, k, search(at), search(at + 1));`,
  ({ i, p }) => {
    let n = 0;
    let k = 0;
    for (;;) {
      if (k === 3) k += 2;
      else {
        if (k > 9) break;
        n += k;
      }
      k++;
      if (n > 1000) break;
    }
    for (;;) {
      n ^= 5;
      if (n > i[0]) break;
      n += 7919;
      if (n > 200000) return [n, 1, 2, 3];
    }
    for (;;) {
      k--;
      if ((k & 1) === 0) continue;
      if (k < 4) break;
      n += 100;
    }
    const search = (x) => {
      for (let a = 0; a < 5; a++)
        for (let b = 0; b < 9; b++) {
          if (((a ^ b) & 3) === 1) continue;
          if (a * 9 + b === x % 41) return a * 10 + b;
        }
      return -1;
    };
    return [n, k, search(p), search(p + 1)];
  },
  `fn search(x: u32) -> i32 {
     for (var a = 0u; a < 5; a++) { for (var b = 0u; b < 9; b++) {
       if (((a ^ b) & 3) == 1) { continue; }
       if (a * 9 + b == x % 41) { return i32(a * 10 + b); }
     } }
     return -1;
   }`,
);

// What's an array like a ray tracer's stack isn't cleared, and no other.
for (const [is, text] of [
  [true, "if (x > 1) { s[n] = x; n++; } if (n > 0) { n--; y = s[n] * 2; }"],
  [
    true,
    "for (var k = 0; k < x; k++) { s[n] = k; n++; } while (n > 0) { n--; let t = s[n]; y += t; }",
  ],
  [false, "s[n] = x; n++; y = s[n];"],
  [false, "s[n] = x; n++; n--; y = s[n + 1];"],
  [false, "s[n] = x; n += 2; n--; y = s[n];"],
  [false, "n = x; n--; y = s[n];"],
  [false, "s[n] = x; n++; n--; y = s[1] + s[n];"],
  [false, "s[n] = x; n++; n--; if (s[n] > 0) { y = 1; }"],
  [false, "s[n] = x; n++; n--; y = s[n]; s[n] += 1;"],
  [false, "let p = &n; *p = 2; s[n] = x; n++; n--; y = s[n];"],
  [false, "let p = &s; s[n] = x; n++; n--; y = s[n] + (*p)[1];"],
  [false, "var o: array<i32, 4>; o[n] = x; n++; s[n] = x; n++; n--; y = s[n];"],
]) {
  checks++;
  const { m } = parsed(
    `fn f(x: i32) -> i32 { var y = 0; var s: array<i32, 4>; var n = 0; ${text} return y; }`,
  );
  const found = m.checked.functions
    .get("f")
    .body.find((b) => b.v?.name === "s");
  if (found.v.stack !== is) fail(`${is ? "no" : "a"} stack: ${text}`);
}

// ---------------------------------------------------------------- programs at random

/** A program of integers in WGSL and in JavaScript: functions that call those before them, with loops that end. */
function madeUp(rnd) {
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const wgsl = [];
  const js = [];
  const functions = [];
  let names = 0;
  let depth = 0;
  // (Each is [WGSL, JavaScript].)
  const both = (f) => [f(0), f(1)];
  const number = () => {
    const n = Math.floor(rnd() * 21) - 10;
    return [`${n < 0 ? `(${n})` : n}`, `(${n})`];
  };
  function value(scope, most) {
    if (most <= 0 || rnd() < 0.25) {
      if (rnd() < 0.3) return number();
      const v = pick(scope.all);
      return [v, v];
    }
    const a = value(scope, most - 1);
    const b = value(scope, most - 1);
    switch (Math.floor(rnd() * 11)) {
      case 0:
        return [`(${a[0]} + ${b[0]})`, `(${a[1]} + ${b[1]} | 0)`];
      case 1:
        return [`(${a[0]} - ${b[0]})`, `(${a[1]} - ${b[1]} | 0)`];
      case 2:
        return [`(${a[0]} * ${b[0]})`, `Math.imul(${a[1]}, ${b[1]})`];
      case 3:
        return [`(${a[0]} ^ ${b[0]})`, `(${a[1]} ^ ${b[1]})`];
      case 4:
        return [
          `(i32(${a[0]}) / i32(${b[0]} | 1))`,
          `divided(${a[1]}, ${b[1]} | 1)`,
        ];
      case 5:
        return [`(${a[0]} >> 3u)`, `(${a[1]} >> 3)`];
      case 6: {
        const t = test(scope, most - 1);
        return [
          `select(i32(${a[0]}), i32(${b[0]}), ${t[0]})`,
          `[${a[1]}, ${b[1]}][Number(${t[1]})]`,
        ];
      }
      case 7:
        return [`list[${a[0]} & 3]`, `list[${a[1]} & 3]`];
      case 8:
        return [
          `max(i32(${a[0]}), i32(${b[0]}))`,
          `Math.max(${a[1]}, ${b[1]})`,
        ];
      case 9: {
        const v = pick(["shared", "list[2]"]);
        return [v, v];
      }
    }
    if (functions.length === 0 || scope.calls <= 0) return a;
    scope.calls--;
    const f = pick(functions);
    return both((k) => `${f}(${a[k]}, ${b[k]})`);
  }
  function test(scope, most) {
    const a = value(scope, most - 1);
    const b = value(scope, most - 1);
    if (most > 0 && rnd() < 0.3) {
      const [x, y] = [test(scope, most - 1), test(scope, most - 1)];
      const op = pick(["&&", "||"]);
      return both((k) => `(${x[k]} ${op} ${y[k]})`);
    }
    const op = pick(["<", ">", "==", "!=", "<=", ">="]);
    return [
      `(i32(${a[0]}) ${op} i32(${b[0]}))`,
      `(${a[1]} ${op}${op === "==" || op === "!=" ? "=" : ""} ${b[1]})`,
    ];
  }
  function put(k, text) {
    (k === 0 ? wgsl : js).push("  ".repeat(depth) + text);
  }
  const all = (texts) => texts.forEach((t, k) => put(k, t));
  function block(scope, loop, statements) {
    const inner = {
      ...scope,
      all: scope.all.slice(),
      vars: scope.vars.slice(),
    };
    depth++;
    for (let i = 0; i < statements; i++) statement(inner, loop);
    scope.calls = inner.calls;
    depth--;
  }
  function statement(scope, loop) {
    const r = rnd();
    if (r < 0.2) {
      const v = `v${names++}`;
      const x = value(scope, 2);
      all([`var ${v}: i32 = ${x[0]};`, `let ${v} = ${x[1]};`]);
      scope.all.push(v);
      scope.vars.push(v);
    } else if (r < 0.28) {
      const v = `v${names++}`;
      const x = value(scope, 2);
      all([`let ${v}: i32 = ${x[0]};`, `const ${v} = ${x[1]};`]);
      scope.all.push(v);
    } else if (r < 0.5) {
      const x = value(scope, 3);
      const to =
        rnd() < 0.7 && scope.vars.length > 0
          ? pick(scope.vars)
          : pick(["shared", `list[${pick(scope.all)} & 3]`]);
      if (rnd() < 0.5) all([`${to} = ${x[0]};`, `${to} = ${x[1]};`]);
      else all([`${to} += ${x[0]};`, `${to} = ${to} + ${x[1]} | 0;`]);
    } else if (r < 0.75 && depth < 6) {
      const t = test(scope, 2);
      all([`if ${t[0]} {`, `if ${t[1]} {`]);
      block(scope, loop, 1 + Math.floor(rnd() * 3));
      if (rnd() < 0.5) {
        all(["} else {", "} else {"]);
        block(scope, loop, 1 + Math.floor(rnd() * 3));
      }
      all(["}", "}"]);
    } else if (r < 0.85 && depth < 5) {
      const v = `k${names++}`;
      const most = 2 + Math.floor(rnd() * 4);
      if (rnd() < 0.5) {
        all([
          `for (var ${v} = 0; ${v} < ${most}; ${v}++) {`,
          `for (let ${v} = 0; ${v} < ${most}; ${v}++) {`,
        ]);
        block(
          { ...scope, all: [...scope.all, v] },
          true,
          2 + Math.floor(rnd() * 3),
        );
        all(["}", "}"]);
      } else {
        all([`var ${v} = 0;`, `let ${v} = 0;`]);
        all([`loop {`, `for (;; ${v}++) {`]);
        all([
          `if (${v} >= ${most}) { break; }`,
          `if (${v} >= ${most}) { break; }`,
        ]);
        block(
          { ...scope, all: [...scope.all, v] },
          true,
          2 + Math.floor(rnd() * 3),
        );
        all([`continuing { ${v}++; } }`, "}"]);
      }
    } else if (r < 0.92 && loop) {
      const t = test(scope, 1);
      const how = pick(["break", "continue"]);
      all([`if ${t[0]} { ${how}; }`, `if ${t[1]} { ${how}; }`]);
    } else {
      const t = test(scope, 1);
      const x = value(scope, 1);
      all([`if ${t[0]} { return ${x[0]}; }`, `if ${t[1]} { return ${x[1]}; }`]);
    }
  }
  const calls = 3;
  for (let f = 0; f < 3; f++) {
    const name = `f${f}`;
    all([`fn ${name}(x: i32, y: i32) -> i32 {`, `function ${name}(x, y) {`]);
    const scope = { all: ["x", "y"], vars: [], calls };
    depth = 1;
    all([
      "var list = array<i32, 4>(x, y, 3, 4);",
      "const list = [x, y, 3, 4];",
    ]);
    const statements = 4 + Math.floor(rnd() * 4);
    for (let i = 0; i < statements; i++) statement(scope, false);
    const x = value(scope, 2);
    all([`return ${x[0]};`, `return ${x[1]};`]);
    depth = 0;
    all(["}", "}"]);
    functions.push(name);
  }
  return {
    wgsl: `var<private> shared: i32 = 1;\n${wgsl.join("\n")}`,
    js: `let shared = 1;\n${js.join("\n")}`,
  };
}
const programs = random(seed * 7919);
let made = 0;
for (let k = 0; k < PROGRAMS; k++) {
  const { wgsl, js } = madeUp(programs);
  const run = new Function(
    "divided",
    `${js}\nreturn (x, y) => { shared = 1; const r = [f2(x, y)]; r.push(shared); r.push(f1(y, x)); r.push(shared); return r; };`,
  )(divided);
  const before = failures;
  await program(
    `program ${k} of seed ${seed}`,
    "let r = f2(i.x, j.x); let s = shared; let t = f1(j.x, i.x); return vec4i(r, s, t, shared);",
    ({ i, j }) => run(i[0], j[0]),
    wgsl,
  );
  if (failures === before) made++;
}

// ---------------------------------------------------------------- the pipeline

/** Every pixel of a picture has to be what `of` says. */
async function picture(name, t, View, of, tolerance = 1e-6) {
  checks++;
  const got = await read(t, View);
  const n = got.length / (t.width * t.height);
  const wrong = await complaints();
  if (wrong !== "") return fail(`${name}: ${wrong.slice(0, 1000)}`);
  for (let y = 0; y < t.height; y++)
    for (let x = 0; x < t.width; x++) {
      const there = [
        ...got.subarray((y * t.width + x) * n, (y * t.width + x + 1) * n),
      ];
      const wanted = of(x, y);
      if (
        wanted === null ||
        wanted.every((w, k) => w === null || near(w, there[k], tolerance))
      )
        continue;
      return fail(`${name}: ${there} at ${x}, ${y}, not ${wanted}`);
    }
}

const stages = parsed(`
struct Between {
  @builtin(position) place: vec4f,
  @location(0) smooth_one: vec2f,
  @location(1) @interpolate(flat) which: vec2u,
  @location(2) @interpolate(linear) straight: vec2f,
  @location(5) @interpolate(flat) below: i32,
}
struct Constants { size: vec4f }
@group(0) @binding(2) var<uniform> c: Constants;
@group(1) @binding(0) var<storage, read> offsets: array<vec2f>;

/** A triangle that's over everything, near and far. */
@vertex fn corner(@location(3) at: vec2f, @location(1) depth: f32, @builtin(vertex_index) i: u32, @builtin(instance_index) k: u32) -> Between {
  let w = 1.0 + depth;
  let p = at + offsets[k];
  return Between(vec4f(p * w, 0.5 * w, w), at, vec2u(i, k), at, -i32(k) - 1);
}
@fragment fn only_place(k: Between) -> @location(0) vec4f { return k.place; }
struct Out {
  @location(0) place: vec4f,
  @location(1) which: vec4u,
  @location(2) between: vec4f,
}
@fragment fn all(k: Between, @builtin(front_facing) front: bool) -> Out {
  return Out(k.place, vec4u(k.which, u32(front), u32(-k.below)), vec4f(k.smooth_one, k.straight) * c.size.x);
}
`);
{
  // Three vertices after two that aren't drawn: their number is from the first of all.
  const places = new Float32Array([9, 9, 9, 9, -1, 1, 3, 1, -1, -3]);
  const depths = new Float32Array([0, 0, 0, 1, 3]);
  const [w, h] = [12, 8];
  const targets = [
    texture("rgba32float", w, h),
    texture("rgba32uint", w, h),
    texture("rgba32float", w, h),
  ];
  for (const ccw of [true, false]) {
    draw({
      module: stages,
      vertex: "corner",
      fragment: "all",
      targets,
      first: 2,
      instance: 1,
      ccw,
      bound: {
        0.2: { data: new Float32Array([2, 0, 0, 0]) },
        "1.0": { data: new Float32Array([5, 5, 0, 0]) },
      },
      // (By their locations: 1, then 3.)
      attributes: [
        { format: 28, stride: 4, data: depths },
        { format: 29, stride: 8, data: places },
      ],
    });
    // That triangle's corners go round clockwise as they're seen.
    await picture(
      `integers between stages (front is ${ccw ? "ccw" : "cw"})`,
      targets[1],
      Uint32Array,
      () => [2, 1, ccw ? 0 : 1, 2],
    );
  }
  // The first row is the top's, where y is 1; pixels' middles are at a half.
  const corners = [
    [-1, 1, 1],
    [3, 1, 2],
    [-1, -3, 4],
  ];
  const weights = (x, y) => {
    const [px, py] = [((x + 0.5) / w) * 2 - 1, 1 - ((y + 0.5) / h) * 2];
    const b = (px + 1) / 4;
    const c = (1 - py) / 4;
    return [1 - b - c, b, c];
  };
  const inverse = (x, y) =>
    weights(x, y).reduce((s, q, k) => s + q / corners[k][2], 0);
  await picture(
    "where a pixel is",
    targets[0],
    Float32Array,
    (x, y) => [x + 0.5, y + 0.5, 0.5, inverse(x, y)],
    1e-5,
  );
  const [place] = targets;
  const only = {
    module: stages,
    vertex: "corner",
    fragment: "only_place",
    targets: [place],
    first: 2,
    bound: { "1.0": { data: new Float32Array(4) } },
    attributes: [
      { format: 28, stride: 4, data: depths },
      { format: 29, stride: 8, data: places },
    ],
  };
  draw(only);
  await picture(
    "where a pixel is, and nothing else",
    place,
    Float32Array,
    (x, y) => [x + 0.5, y + 0.5, 0.5, null],
  );
  await picture(
    "what's between corners",
    targets[2],
    Float32Array,
    (x, y) => {
      const q = weights(x, y);
      const seen = [0, 1].map(
        (a) =>
          (2 *
            q.reduce((s, t, k) => s + (t * corners[k][a]) / corners[k][2], 0)) /
          inverse(x, y),
      );
      const straight = [0, 1].map(
        (a) => 2 * q.reduce((s, t, k) => s + t * corners[k][a], 0),
      );
      return [...seen, ...straight];
    },
    1e-4,
  );
}

const samples = parsed(`${COMMON}
struct Met { @location(0) which: vec2u, @builtin(sample_mask) there: u32 }
fn past(x: u32) -> u32 { if (x == 7) { discard; } return x; }
@fragment fn covers(@builtin(position) place: vec4f) -> Met {
  let x = u32(place.x);
  if (x == 5) { discard; }
  _ = past(x) + 1;
  return Met(vec2u(x + 1, u32(place.y)), 1u << (x & 3) | 8u);
}
@fragment fn each_one(@builtin(position) place: vec4f, @builtin(sample_index) i: u32) -> @location(0) vec4f {
  return vec4f(place.xy, f32(i), 1.0);
}
@group(1) @binding(0) var met: texture_multisampled_2d<u32>;
@group(1) @binding(1) var some: texture_multisampled_2d<f32>;
@fragment fn first(@builtin(position) place: vec4f) -> @location(0) vec4u {
  let at = vec2i(place.xy);
  var r = vec4u(0);
  for (var i = 0; i < 4; i++) { r[i] = textureLoad(met, at, i).x * 256 + textureLoad(met, at, i).y; }
  return r;
}
@fragment fn second(@builtin(position) place: vec4f) -> @location(0) vec4f {
  var sum = vec4f(0.0);
  for (var i = 0; i < 4; i++) { let k = textureLoad(some, vec2i(place.xy), i); sum += vec4f(k.xy - place.xy, k.z, 1.0); }
  return sum;
}
@fragment fn deep(@builtin(position) place: vec4f) -> Deep { return Deep(vec4f(place.x), place.x / 16.0); }
struct Deep { @location(0) color: vec4f, @builtin(frag_depth) depth: f32 }
@fragment fn flat_one() -> @location(0) vec4f { return vec4f(-1.0); }
@vertex fn half_deep(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32(i & 1) * 4.0 - 1.0, f32(i >> 1) * 4.0 - 1.0, 0.5, 1.0);
}
`);
{
  const [w, h] = [16, 8];
  const met = texture("rg16uint", w, h, 4);
  const some = texture("rgba32float", w, h, 4);
  draw({
    module: samples,
    vertex: "whole",
    fragment: "covers",
    targets: [met],
  });
  draw({
    module: samples,
    vertex: "whole",
    fragment: "each_one",
    targets: [some],
  });
  const t = texture("rgba32uint", w, h);
  draw({
    module: samples,
    vertex: "whole",
    fragment: "first",
    targets: [t],
    bound: { "1.0": met },
  });
  await picture("a mask of samples", t, Uint32Array, (x, y) =>
    [0, 1, 2, 3].map((k) =>
      x !== 5 && x !== 7 && (k === 3 || k === (x & 3)) ? (x + 1) * 256 + y : 0,
    ),
  );
  const f = texture("rgba32float", w, h);
  draw({
    module: samples,
    vertex: "whole",
    fragment: "second",
    targets: [f],
    bound: { 1.1: some },
  });
  // (Where samples are is even; their numbers are 0 to 3.)
  await picture("a turn for each sample", f, Float32Array, () => [0, 0, 6, 4]);
  const depth = texture("depth32float", w, h);
  draw({
    module: samples,
    vertex: "whole",
    fragment: "deep",
    targets: [f],
    depth,
  });
  draw({
    module: samples,
    vertex: "half_deep",
    fragment: "flat_one",
    targets: [f],
    depth,
    clear: null,
  });
  await picture("depth", f, Float32Array, (x) =>
    new Array(4).fill((x + 0.5) / 16 < 0.5 ? -1 : x + 0.5),
  );
}

const textures = parsed(`${COMMON}
@group(1) @binding(0) var smoothly: sampler;
@group(1) @binding(1) var sharply: sampler;
@group(1) @binding(2) var one: texture_2d<f32>;
@group(1) @binding(3) var two: texture_2d<f32>;
@group(2) @binding(0) var bits: texture_2d<u32>;
@fragment fn loads(@builtin(position) place: vec4f) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(one));
  let k = textureLoad(one, min(vec2i(place.xy), size - 1), 0);
  return vec4f(k.xy, vec2f(size));
}
@fragment fn samples(@builtin(position) place: vec4f) -> @location(0) vec4f {
  let at = place.xy / vec2f(16.0, 16.0);
  return vec4f(textureSample(one, smoothly, at).x, textureSample(one, sharply, at).x, textureSampleLevel(two, smoothly, at, 0.0).x, textureLoad(one, vec2u(place.xy) / 4, 0).x);
}
@fragment fn more(@builtin(position) place: vec4f) -> @location(0) vec4f {
  let at = place.xy / 16.0;
  let wide = dpdx(place.x * place.y) + fwidth(place.x * 3.0 - place.y);
  return vec4f(textureSampleBias(one, sharply, at, 0.0).x, wide, dpdyFine(place.y * 5.0), f32(textureNumLevels(one)) + f32(textureDimensions(bits, 0).y));
}
@fragment fn both(@builtin(position) place: vec4f) -> @location(0) vec4u {
  return textureLoad(bits, vec2i(place.xy), 0).wzyx + 1;
}
`);
{
  const four = new Float32Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) four.set([i * i, -i, 3, 1], i * 4);
  const bits = new Uint32Array(16 * 16 * 4).map((_, i) =>
    Math.imul(i, 0x9e3779b1),
  );
  const tone = texture("rgba32float", 4, 4, 0, four);
  const bytes = new Uint8Array(4 * 4).map((_, i) => i * 17);
  const two = texture("r8unorm", 4, 4, 0, bytes);
  const bound = {
    "1.0": { smooth: true },
    1.1: { smooth: false },
    1.2: tone,
    1.3: two,
    "2.0": texture("rgba32uint", 16, 16, 0, bits),
  };
  const t = texture("rgba32float", 16, 16);
  draw({
    module: textures,
    vertex: "whole",
    fragment: "loads",
    targets: [t],
    bound,
  });
  await picture("texels", t, Float32Array, (x, y) => {
    const i = Math.min(y, 3) * 4 + Math.min(x, 3);
    return [i * i, -i, 4, 4];
  });
  draw({
    module: textures,
    vertex: "whole",
    fragment: "samples",
    targets: [t],
    bound,
  });
  const smooth = (x, y, of) => {
    const [u, v] = [(x + 0.5) / 4 - 0.5, (y + 0.5) / 4 - 0.5];
    const [a, b] = [Math.floor(u), Math.floor(v)];
    const texel = (i, j) =>
      of(Math.min(Math.max(j, 0), 3) * 4 + Math.min(Math.max(i, 0), 3));
    const row = (j) => texel(a, j) * (1 - (u - a)) + texel(a + 1, j) * (u - a);
    return row(b) * (1 - (v - b)) + row(b + 1) * (v - b);
  };
  await picture(
    "samplers",
    t,
    Float32Array,
    (x, y) => {
      const i = (y >> 2) * 4 + (x >> 2);
      return [
        smooth(x, y, (k) => k * k),
        i * i,
        smooth(x, y, (k) => k / 15),
        i * i,
      ];
    },
    1e-2,
  );
  draw({
    module: textures,
    vertex: "whole",
    fragment: "more",
    targets: [t],
    bound,
  });
  await picture("how fast it changes", t, Float32Array, (x, y) => [
    ((y >> 2) * 4 + (x >> 2)) ** 2,
    null,
    5,
    17,
  ]);
  await picture("and across", t, Float32Array, (x, y) =>
    y & 1 ? null : [null, y + 0.5 + 4, null, null],
  );
  const u = texture("rgba32uint", 16, 16);
  draw({
    module: textures,
    vertex: "whole",
    fragment: "both",
    targets: [u],
    bound,
  });
  await picture("texels of integers", u, Uint32Array, (x, y) =>
    [3, 2, 1, 0].map((k) => (bits[(y * 16 + x) * 4 + k] + 1) >>> 0),
  );
}

// ---------------------------------------------------------------- what isn't taken

for (const [code, wanted] of [
  ["fn f() -> i32 {\n  return 1.5;\n}", "line 2: i32 expected, not float"],
  ["fn f(x: i32) -> f32 {\n\n  return x * 1.5;\n}", "line 3"],
  [
    "fn f(x: i32) -> i32 { switch x { default: { return 1; } } }",
    "switch isn't supported",
  ],
  ["fn f() { let x = nothing; }", "there's no value nothing"],
  [
    "fn f(x: i32) -> i32 { if (x > 0) { return 1; } }",
    "f may end without a value",
  ],
  [
    "fn f(x: i32) -> i32 { return g(x); } fn g(x: i32) -> i32 { return f(x); }",
    "recursion",
  ],
  ["@compute @workgroup_size(1) fn f() {}", "compute shaders aren't supported"],
  ["fn f(x: vec3f) -> f32 { return x.w; }", "vec3<f32> has no .w"],
  ["fn f() { let x = 1; x = 2; }", "x can't be changed"],
  [
    "@group(0) @binding(0) var<storage, read_write> x: array<u32>;",
    "only read",
  ],
  ["fn f() -> f16 { return 1.0h; }", "f16 isn't supported"],
  ["fn f() { let x = 1 +; }", "an expression expected"],
]) {
  checks++;
  try {
    parseWgsl(code);
    fail(`taken: ${code}`);
  } catch (e) {
    if (!(e instanceof WgslError) || !e.message.includes(wanted))
      fail(`${code}: ${e.message}, not ${wanted}`);
  }
}

// ---------------------------------------------------------------- @/gfx's own

let slowest = 0;
let entries = 0;
/** Draws with every fragment shader of a module, which have nothing but zeros to draw. */
async function takes(name, code, vertexOf, samplesOf) {
  let began = performance.now();
  const module = parsed(code);
  let took = performance.now() - began;
  const functions = [...module.m.checked.functions.values()];
  for (const f of functions.filter((f) => f.stage !== "")) {
    began = performance.now();
    compileShader(module.m, f.name);
    took += performance.now() - began;
  }
  slowest = Math.max(slowest, took);
  for (const f of functions.filter((f) => f.stage === "fragment")) {
    checks++;
    entries++;
    const vertex = vertexOf(f.name);
    const all = [compiled(module, vertex), compiled(module, f.name)].flatMap(
      ({ c }) => [...c.bindings],
    );
    const what = {};
    for (const b of all) {
      const key = `${b.group}.${b.binding}`;
      if (b.kind === "texture") {
        const text = compiled(module, f.name).c.text;
        const [, target, type] = new RegExp(
          `SVIEW\\[${b.slot}\\], (\\w+), (\\w+)`,
        ).exec(text);
        const s = target === "2D_MSAA" ? 4 : 0;
        what[key] ??= texture(
          type === "UINT" ? (s > 0 ? "rg16uint" : "rgba32uint") : "rgba32float",
          16,
          16,
          s,
        );
      } else what[key] ??= { data: new Uint8Array(4096), smooth: true };
    }
    const formats = {
      first: ["rg16uint"],
      lamplight: ["rgba32uint"],
      gather: ["rgba16float", "rgba32float"],
    }[f.name] ?? ["rgba16float"];
    draw({
      module,
      vertex,
      fragment: f.name,
      targets: formats.map((x) => texture(x, 16, 16, samplesOf(f.name))),
      bound: what,
      attributes:
        vertex === "lit"
          ? [
              { format: 30, stride: 0, data: new Float32Array(3) },
              { format: 30, stride: 0, data: new Float32Array(3) },
            ]
          : [],
    });
    const wrong = await complaints();
    if (wrong !== "") fail(`${name}'s ${f.name}: ${wrong.slice(0, 2000)}`);
  }
}
const one = {
  shade: "lit",
  video: "box",
  picture: "box",
  rays: "all",
  smoothed: "whole_nth",
  first: "corner",
};
await takes(
  "hal.ts",
  hal.SHADER,
  (f) => one[f],
  () => 0,
);
await takes(
  "hal-rays.ts",
  rays.SHADER,
  (f) => one[f],
  () => 0,
);
await takes(
  "SHOW",
  triangles.SHOW,
  () => "whole",
  () => 0,
);
for (const s of [1, 4])
  await takes(
    `shade(${s})`,
    triangles.shade(s),
    (f) => one[f] ?? "whole",
    (f) => (f === "first" && s > 1 ? 4 : 0),
  );

gpu.close();
console.log(
  `${checks} checks, ${failures} failed: ${made} of ${PROGRAMS} programs, ${entries} of @/gfx's shaders (a module in ${slowest.toFixed()} ms at most)`,
);
process.exit(failures > 0 ? 1 : 0);
