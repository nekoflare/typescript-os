// The judge (index.ts) and the scenes it draws for the others (../scenes.ts):
// pictures by the HAL's shaders, worked out from their text, against those of
// the HEL, which has the same written down another time, for the CPU; and
// small shaders whose results are known.
//
//   node tests/xe2/judge/judge.test.mjs [FOLDER]     (from kernel/)
//
// FOLDER: where pictures go (.ppm), to be looked at.
import fs from "node:fs";
import path from "node:path";
import { counting, load } from "../load.mjs";

const folder = process.argv[2] ?? null;
const g = await load(
  `
  export * from "./tests/xe2/scenes";
  export { judge, interfaceOf } from "./tests/xe2/judge";
  export { check } from "./src/gfx/virgl/wgsl-check";
  export { HelDevice } from "./src/gfx/hel";
  export { shaders } from "./tests/xe2/shaders";`,
  { machineInfo: () => ({ cpu: "" }) },
);
const { ok, done } = counting("judge");

const save = (name, width, pixels) => {
  if (folder === null) return;
  const rgb = Buffer.alloc(pixels.length * 3);
  pixels.forEach((p, i) => rgb.writeUIntBE(p & 0xffffff, i * 3, 3));
  const head = `P6 ${width} ${pixels.length / width} 255\n`;
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, `${name}.ppm`),
    Buffer.concat([Buffer.from(head), rgb]),
  );
};

// ---------------------------------------------------------------- small ones

const floats = new Float32Array(1);
const words = new Uint32Array(floats.buffer);
const bits = (x) => ((floats[0] = x), words[0]);
const float = (b) => ((words[0] = b), floats[0]);
const nothing = {
  buffers: new Map(),
  textures: new Map(),
  samplers: new Map(),
};
/** What an expression of x (f32: 2.5), i (i32: -7) and u (u32: 0x80000005) comes to. */
const value = (type, expression, before = "", world = nothing) => {
  const module = g.check(`${before}
    @fragment fn f(@location(0) @interpolate(flat) x: f32, @location(1) @interpolate(flat) i: i32,
      @location(2) @interpolate(flat) u: u32) -> @location(0) ${type} { return ${expression}; }`);
  const given = ({ location }) => [bits(2.5), -7 >>> 0, 0x80000005][location];
  const { result, outputs } = g.judge(module, "f", world, given);
  return result.outputs.map((b, n) =>
    outputs[n].type === "f32"
      ? float(b)
      : outputs[n].type === "i32"
        ? b | 0
        : b,
  );
};
const is = (type, expression, wanted, before, world) => {
  const got = value(type, expression, before, world);
  ok(
    got.length === wanted.length &&
      got.every((v, n) => Object.is(v, wanted[n])),
    () => `${expression}: ${got}, not ${wanted}`,
  );
};
is("f32", "x + 0.1", [Math.fround(2.5 + Math.fround(0.1))]);
is("f32", "round(x) + round(x + 1.0)", [6]);
is("f32", "-x % 2.0", [-0.5]);
is("i32", "i / 2", [-3]);
is("i32", "i % 4", [-3]);
is("i32", "i >> 1", [-4]);
is("u32", "u >> 1", [0x40000002]);
is("u32", "u * 3u", [0x8000000f]);
is("i32", "i / (i + 7)", [-7]);
is("u32", "u32(-x)", [0]);
is("i32", "i32(x * 1e20)", [2147483647]);
is("f32", "f32(u)", [2147483648]);
is("u32", "reverseBits(u) + countOneBits(u)", [0xa0000001 + 3]);
is("i32", "extractBits(i, 1, 3) + firstLeadingBit(i)", [-4 + 2]);
is("u32", "bitcast<u32>(x)", [bits(2.5)]);
is("vec2f", "vec2f(x, 1.0).yx * 2.0", [2, 5]);
is("vec2f", "mat2x2f(1.0, 2.0, 3.0, 4.0) * vec2f(x, 1.0)", [5.5, 9]);
is("vec2f", "vec2f(x, 1.0) * mat2x2f(1.0, 2.0, 3.0, 4.0)", [4.5, 11.5]);
is("vec3f", "cross(vec3f(x, 0.0, 0.0), vec3f(0.0, 2.0, 0.0))", [0, 0, 5]);
is(
  "vec2f",
  "select(vec2f(x), vec2f(1.0), vec2f(x, 0.0) > vec2f(1.0))",
  [1, 2.5],
);
is("u32", "pack4x8unorm(vec4f(0.0, 1.0, 0.5, x))", [0xff80ff00]);
is(
  "f32",
  "g(3) + p",
  [14],
  `var<private> p = 1.0;
   fn add(a: ptr<function, array<f32, 4>>, n: i32) { (*a)[n] += f32(n); p += 1.0; }
   fn g(n: i32) -> f32 {
     var a: array<f32, 4>;
     for (var k = 0; k < 9; k++) {
       if (k == 1) { continue; }
       if (k > n) { break; }
       add(&a, k); add(&a, n);
     }
     var sum = 0.0;
     loop { sum += a[0] + a[2] + a[3]; break; }
     return sum - p;
   }`,
);
is(
  "vec2f",
  "vec2f(b.list[u - 0x80000004].w, b.m[1].x) + s[i + 8]",
  [7 + 21, 10 + 22],
  `struct B { a: vec3f, w: f32, m: mat2x2f }
   struct C { list: array<vec4f, 2>, m: mat2x2f }
   @group(0) @binding(0) var<uniform> b: C;
   @group(0) @binding(1) var<storage, read> s: array<vec2f>;`,
  {
    ...nothing,
    buffers: new Map([
      ["0.0", Uint32Array.from({ length: 12 }, (_, n) => bits(n))],
      ["0.1", Uint32Array.from({ length: 4 }, (_, n) => bits(19 + n))],
    ]),
  },
);

// ---------------------------------------------------------------- pictures

/** How far apart two pictures are, a square of pixels' mean against the other's: 0 to 255. */
function apart(a, b, width, block) {
  const height = a.length / width;
  let sum = 0;
  let n = 0;
  for (let y = 0; y + block <= height; y += block)
    for (let x = 0; x + block <= width; x += block)
      for (const shift of [0, 8, 16]) {
        let d = 0;
        for (let k = 0; k < block * block; k++) {
          const at = (y + Math.floor(k / block)) * width + x + (k % block);
          d += ((a[at] >>> shift) & 255) - ((b[at] >>> shift) & 255);
        }
        sum += Math.abs(d) / (block * block);
        n++;
      }
  return sum / n;
}
const hel = new g.HelDevice();
for (const f of g.frames()) {
  const start = performance.now();
  const { hal, gpu } = g.judgeHal();
  const a = await g.drawnBy(hal, f);
  const took = performance.now() - start;
  const b = await g.drawnBy(hel, f);
  save(`${f.name}-judge`, a.width, a.pixels);
  save(`${f.name}-hel`, b.width, b.pixels);
  const far = apart(a.pixels, b.pixels, a.width, 4);
  // (The HEL has fewer rays, sees no bounced light, and smooths nothing.)
  const most = f.name.startsWith("triangles") ? 30 : 12;
  ok(far < most, `${f.name}: ${far.toFixed(1)} apart`);
  console.log(
    `${f.name}: ${far.toFixed(1)} apart, ${gpu.drawn.length} draws, ${took.toFixed(0)} ms`,
  );
}
const { screen, gpu } = g.composited();
save("windows", 56, screen);
console.log(`windows: ${gpu.drawn.length} draws`);

// ---------------------------------------------------------------- every shader has something

for (const s of g.shaders()) {
  const list = g.scenes(s, 1);
  let lives = 0;
  let lanes = 0;
  let outputs = 0;
  let hanging = 0;
  for (const { world, given } of list)
    for (const lane of given) {
      if (lane === null) continue;
      lanes++;
      const { result } = g.judge(s.module, s.entryPoint, world, lane, s);
      if (!result.alive) continue;
      lives++;
      outputs = result.outputs.length;
      const other = g.judge(s.module, s.entryPoint, world, lane, {
        ...{ samples: s.samples, shaky: 5 },
      });
      if (
        result.outputs.some(
          (x, n) => Math.abs(float(x) - float(other.result.outputs[n])) > 1e-3,
        )
      )
        hanging++;
    }
  ok(lives > 0 && outputs > 0, `${s.name}: nothing lives of ${lanes}`);
  if (process.env.SHOW)
    console.log(
      `${s.name} (${s.samples}): ${list.length} scenes, ${lanes} lanes, ${lives} alive, ${hanging} hang on rounding`,
    );
}
done();
