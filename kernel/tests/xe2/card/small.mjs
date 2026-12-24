// Small shaders, and what they're drawn with: for the first steps on the card
// (steps.mjs), each of which has one thing more than those before it. What
// they come to is put in targets of whole numbers, so that nothing is rounded
// on the way out. None has a loop but those whose turns are written down.
//
// `run` draws one on a device (src/gfx/xe2/device.ts), as one frame.
import { random } from "../load.mjs";

/** A triangle over everything, and the pixel's number for `f`. */
const ALL = `
@vertex fn v(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.5, 1.0);
}`;
const TARGET = 0x15; // copied from, sampled, drawn to
const NONE = { x0: 0, y0: 0, x1: 0, y1: 0 };

/** Gives the GPU what was encoded, and reads nothing back: whoever records the batch sees to that. */
export const submit = (device, encoder, texture, times = null) =>
  device.Submit(encoder, texture, NONE, new Uint32Array(0), times);

const target = (device, [width, height], format, sampleCount = 1) =>
  device.createTexture({
    ...{ size: [width, height], format, sampleCount, usage: TARGET },
  });
function buffer(device, data) {
  const b = device.createBuffer({ size: data.byteLength, usage: 0 });
  device.queue.writeBuffer(b, 0, data);
  return b;
}

/** One draw onto targets of these formats: `bind` has the entries of group 0, `more` what else a pass or a pipeline has. */
async function draw(
  device,
  code,
  {
    size = [16, 16],
    formats = ["rgba32uint"],
    bind = () => [],
    count = 3,
    load = "load",
  } = {},
) {
  const module = device.createShaderModule({ code });
  const targets = formats.map((format) => target(device, size, format));
  const pipeline = device.createRenderPipeline({
    layout: "auto",
    vertex: { module, entryPoint: "v" },
    fragment: {
      ...{ module, entryPoint: "f" },
      targets: formats.map((format) => ({ format })),
    },
  });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginRenderPass({
    colorAttachments: targets.map((t) => ({
      ...{ view: t.createView(), loadOp: load, storeOp: "store" },
      clearValue: [0.25, 0.5, 0.75, 1],
    })),
  });
  pass.setPipeline(pipeline);
  const entries = bind(device);
  if (entries.length > 0)
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: entries.map((resource, binding) => ({ binding, resource })),
      }),
    );
  pass.draw(count);
  pass.end();
  await submit(device, encoder, targets[0]);
}

// ---------------------------------------------------------------- 2: one that ends at once

export const SMALLEST = [
  {
    name: "one number",
    run: (d) =>
      draw(
        d,
        `${ALL}
@fragment fn f() -> @location(0) vec4u { return vec4u(1u, 2u, 3u, 0xdecade5u); }`,
        { size: [8, 8] },
      ),
  },
  {
    name: "a cleared picture",
    run: async (d) => {
      const t = target(d, [16, 16], "bgra8unorm");
      const encoder = d.createCommandEncoder();
      encoder
        .beginRenderPass({
          colorAttachments: [
            {
              ...{ view: t.createView(), loadOp: "clear", storeOp: "store" },
              clearValue: [0.2, 0.4, 0.6, 1],
            },
          ],
        })
        .end();
      await submit(d, encoder, t);
    },
  },
  {
    name: "each pixel's place",
    ulps: [0, 0, 2, 2],
    run: (d) =>
      draw(
        d,
        `${ALL}
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  return vec4u(bitcast<u32>(p.x), bitcast<u32>(p.y), bitcast<u32>(p.z), bitcast<u32>(p.w));
}`,
        { size: [40, 24] },
      ),
  },
];

// ---------------------------------------------------------------- 3: arithmetic

const WIDTH = 32;
/** Operands for each pixel: a and b of any bits, x and y floats of all signs from 2^-7 to 2^8, n its number. */
const operands = (body, before = "") => `${ALL}
fn mixed(n: u32) -> u32 {
  var h = n * 2654435769u + 0x7f4a7c15u;
  h = (h ^ (h >> 15u)) * 0x85ebca6bu;
  h = (h ^ (h >> 13u)) * 0xc2b2ae35u;
  return h ^ (h >> 16u);
}
fn float(h: u32) -> f32 {
  return bitcast<f32>((h & 0x807fffffu) | ((120u + ((h >> 23u) & 15u)) << 23u));
}
fn u(v: f32) -> u32 { return bitcast<u32>(v); }
fn s(v: i32) -> u32 { return bitcast<u32>(v); }
${before}
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  let n = u32(p.y) * ${WIDTH}u + u32(p.x);
  let a = mixed(n);
  let b = mixed(n + 1000003u);
  let i = bitcast<i32>(a);
  let j = bitcast<i32>(b);
  let x = float(a);
  let y = float(b);
${body}
}`;
/** `ulps`: how many floats beside the exact one each of the four may be; 0 for whole numbers. */
const sum = (name, ulps, body, before) => ({
  ...{ name, ulps },
  run: (d) => draw(d, operands(body, before), { size: [WIDTH, 16] }),
});
export const ARITHMETIC = [
  sum(
    "whole numbers",
    [0, 0, 0, 0],
    "return vec4u(a + b, a - b, a * b, s(-i));",
  ),
  sum(
    "shifts",
    [0, 0, 0, 0],
    "return vec4u(a << (b & 31u), a >> (b & 31u), s(i >> (b & 31u)), a ^ b);",
  ),
  sum(
    "bits",
    [0, 0, 0, 0],
    "return vec4u(a & b, a | b, ~a, (a & 0xffffu) * (b >> 16u));",
  ),
  sum(
    "the greater and the less",
    [0, 0, 0, 0],
    "return vec4u(max(a, b), min(a, b), s(max(i, j)), s(min(i, j)));",
  ),
  sum(
    "comparisons",
    [0, 0, 0, 0],
    `return vec4u(select(1u, 2u, a < b), select(3u, 4u, i < j), select(5u, 6u, x < y),
    select(7u, 8u, x > 0.0 && (y > 0.0 || a > b)));`,
  ),
  sum(
    "division by what's known",
    [0, 0, 0, 0],
    "return vec4u(a / 10u, a % 10u, s(i / 7), s(i % 7));",
  ),
  sum(
    "floats",
    [0, 0, 0, 1],
    "return vec4u(u(x + y), u(x - y), u(x * y), u(x * y + 0.5));",
  ),
  sum(
    "what's left of bits and floats",
    [0, 0, 1, 0],
    "return vec4u(reverseBits(a), s(~i), u(fract(x)), u(clamp(y, -2.0, 3.0)));",
  ),
  sum(
    "floats cut to size",
    [0, 0, 0, 0],
    "return vec4u(u(floor(x)), u(trunc(x)), u(abs(x)), u(max(x, y)));",
  ),
  sum(
    "from one kind to another",
    [0, 0, 0, 0],
    "return vec4u(u(f32(i >> 8u)), u(f32(a >> 8u)), s(i32(x)), u32(abs(x)));",
  ),
  sum(
    "branches",
    [0, 0, 0, 0],
    `var r = 1u;
  if (a > b) {
    r = a >> 3u;
    if ((a & 1u) == 0u) { r += 5u; } else if ((b & 1u) == 0u) { r ^= b; }
  } else if ((b & 7u) == 3u) { r = b + 9u; }
  return vec4u(r, r * 3u, n, 7u);`,
  ),
  sum(
    "a loop of eight turns",
    [0, 0, 0, 0],
    `var r = a;
  var turns = 0u;
  for (var k = 0u; k < 8u; k++) {
    if ((r & 3u) == 0u) { r = r >> 2u; continue; }
    if ((r & 0xffu) == 0x55u) { break; }
    r = r * 5u + k;
    turns++;
  }
  return vec4u(r, turns, n, a);`,
  ),
];
/** How exact the math unit is: what's off by a little more than is let pass here is a wrong number, and no danger. */
const exact = [
  sum(
    "the math unit",
    [2, 2, 3, 4],
    "return vec4u(u(1.0 / x), u(sqrt(abs(x))), u(inverseSqrt(abs(x))), u(x / y));",
  ),
  // (Of these it's how far they are off that counts, not how many floats.)
  {
    ...sum(
      "the math unit's curves",
      null,
      "return vec4u(u(sin(x * 0.02)), u(cos(x * 0.02)), u(exp(x * 0.01)), u(pow(abs(x), 0.4) * 0.1));",
    ),
    within: 1e-4,
  },
  {
    // optimize/divide.ts needs math.inv to be off by no more than one float
    // for whole numbers up to 2^24. How far it's off is what this is for, for
    // 16384 of them: more than 1 is no fault of anything that's run here, but
    // nothing may be divided that way then.
    name: "one over whole numbers",
    ulps: [4, 4, 4, 4],
    run: (d) =>
      draw(
        d,
        `${ALL}
fn over(n: u32) -> u32 { return bitcast<u32>(1.0 / f32(n)); }
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  let n = u32(p.y) * 64u + u32(p.x);
  return vec4u(over(n + 1u), over(n * 3u + 4099u), over(n * 1021u + 20011u), over(16777216u - n));
}`,
        { size: [64, 64] },
      ),
  },
];

// ---------------------------------------------------------------- 4: memory

/** The same for each draw, whoever's code it's with. */
let next = random(20);
const again = (run) => (d) => ((next = random(21)), run(d));
const WORDS = Uint32Array.from({ length: 1024 }, () =>
  Math.floor(next() * 2 ** 32),
);
const FLOATS = Float32Array.from({ length: 1024 }, () =>
  Math.fround(next() * 8 - 4),
);
const inPixel = `
fn number(p: vec4f) -> u32 { return u32(p.y) * 16u + u32(p.x); }`;
/** A chain in a buffer: from each word on it's some steps to a 0, each of which has a few of its own. */
const CHAIN = Uint32Array.from({ length: 1024 }, (_, i) =>
  i < 16 ? 0 : Math.floor(next() * i * 0.8),
);
const MANY = Array.from({ length: 140 }, (_, i) => i);
const inMemory = [
  {
    name: "a uniform",
    run: (d) =>
      draw(
        d,
        `${ALL}
struct All { a: vec4u, b: vec4u, c: vec4f }
@group(0) @binding(0) var<uniform> all: All;
@fragment fn f() -> @location(0) vec4u {
  return vec4u(all.a.x, all.b.w, bitcast<u32>(all.c.y), all.a.z + all.b.y);
}`,
        { bind: (d) => [{ buffer: buffer(d, WORDS.slice(0, 12)) }] },
      ),
  },
  {
    name: "words from a buffer",
    run: (d) =>
      draw(
        d,
        `${ALL}${inPixel}
@group(0) @binding(0) var<storage, read> words: array<u32>;
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  let n = number(p);
  return vec4u(words[n], words[(n * 37u) & 1023u], words[1023u - n], words[words[n] & 1023u]);
}`,
        { bind: (d) => [{ buffer: buffer(d, WORDS) }] },
      ),
  },
  {
    name: "vectors from a buffer",
    run: (d) =>
      draw(
        d,
        `${ALL}${inPixel}
@group(0) @binding(0) var<storage, read> four: array<vec4f>;
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  return bitcast<vec4u>(four[(number(p) * 13u) & 255u]);
}`,
        { bind: (d) => [{ buffer: buffer(d, FLOATS) }] },
      ),
  },
  {
    name: "beyond a buffer's end",
    // (Mesa's compiler was told that nobody does that.)
    ours: true,
    run: (d) =>
      draw(
        d,
        `${ALL}${inPixel}
@group(0) @binding(0) var<storage, read> words: array<u32>;
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  let n = number(p);
  return vec4u(words[n], words[n + 64u], words[n * 4096u], n);
}`,
        { bind: (d) => [{ buffer: buffer(d, WORDS.slice(0, 100)) }] },
      ),
  },
  {
    name: "a stack in scratch memory",
    run: (d) =>
      draw(
        d,
        `${ALL}${inPixel}
@group(0) @binding(0) var<storage, read> words: array<u32>;
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  let n = number(p);
  var stack: array<vec2f, 34>;
  for (var k = 0u; k < 34u; k++) { stack[(k * 7u + n) % 34u] = vec2f(f32(k), f32(n + k)); }
  let at = words[n] % 34u;
  let other = words[n + 256u] % 34u;
  return vec4u(bitcast<vec2u>(stack[at]), bitcast<vec2u>(stack[other]));
}`,
        { bind: (d) => [{ buffer: buffer(d, WORDS) }] },
      ),
  },
  {
    // As trace() goes through a tree, but where it ends is plain to see.
    name: "a way through a buffer, loops in it",
    run: (d) =>
      draw(
        d,
        `${ALL}${inPixel}
@group(0) @binding(0) var<storage, read> links: array<u32>;
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  var at = 1023u - number(p) * 3u;
  var steps = 0u;
  var sum = 0u;
  loop {
    at = links[at];
    if (at == 0u) { break; }
    steps++;
    if ((at & 3u) == 1u) { continue; }
    var k = at & 7u;
    while (k != 0u) {
      k--;
      if ((links[k + at] & 1u) == 1u) { continue; }
      if (k == 5u) { break; }
      sum += links[at + k];
    }
    sum = sum * 3u + at;
  }
  return vec4u(at, steps, sum, number(p));
}`,
        { bind: (d) => [{ buffer: buffer(d, CHAIN) }] },
      ),
  },
  {
    // More than a thread has registers for: some wait in scratch memory.
    name: "more values than registers",
    run: (d) =>
      draw(
        d,
        `${ALL}${inPixel}
@group(0) @binding(0) var<storage, read> words: array<u32>;
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  let n = number(p);
${MANY.map((i) => `  let w${i} = words[n + ${i * 5}u];`).join("\n")}
  var one = n;
  var other = 7u;
${MANY.map((i) => `  one = one * 5u + w${(i * 53) % 140};`).join("\n")}
${MANY.map((i) => `  other = (other ^ w${(i * 89 + 11) % 140}) * 3u;`).join("\n")}
  return vec4u(one, other, w0, w139);
}`,
        { bind: (d) => [{ buffer: buffer(d, WORDS) }] },
      ),
  },
  {
    name: "vertices and what's between them",
    // (Interpolated: not to the last bit.)
    within: 2e-3,
    run: async (d) => {
      // Squares, each of two triangles that lean away from the eye.
      const corners = [];
      const indices = [];
      for (let n = 0; n < 60; n++) {
        const [x, y] = [(n % 10) / 5 - 1, Math.floor(n / 10) / 3 - 1];
        for (let k = 0; k < 4; k++) {
          const w = 1 + ((n * 7 + k * 3) % 5) / 4;
          const at = [x + (k & 1) * 0.2, y + (k >> 1) / 3];
          corners.push(at[0] * w, at[1] * w, 0.25 * w, w);
          corners.push(next(), next() * 3, n + 0.5, k);
        }
        indices.push(...[0, 1, 2, 2, 1, 3].map((i) => n * 4 + i));
      }
      const module = d.createShaderModule({
        code: `
struct Corner {
  @builtin(position) at: vec4f,
  @location(0) near: vec2f,
  @location(1) @interpolate(flat) which: vec2f,
}
@vertex fn v(@location(0) at: vec4f, @location(1) more: vec4f) -> Corner {
  return Corner(at, more.xy, more.zw);
}
@fragment fn f(k: Corner) -> @location(0) vec4u {
  return vec4u(bitcast<vec2u>(k.near), bitcast<u32>(k.which.x), bitcast<u32>(k.at.w));
}`,
      });
      const t = target(d, [80, 48], "rgba32uint");
      const pipeline = d.createRenderPipeline({
        layout: "auto",
        vertex: {
          ...{ module, entryPoint: "v" },
          buffers: [
            {
              arrayStride: 32,
              attributes: [0, 1].map((n) => ({
                ...{ shaderLocation: n, offset: n * 16, format: "float32x4" },
              })),
            },
          ],
        },
        fragment: {
          ...{ module, entryPoint: "f", targets: [{ format: "rgba32uint" }] },
        },
      });
      const encoder = d.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          { view: t.createView(), loadOp: "load", storeOp: "store" },
        ],
      });
      pass.setPipeline(pipeline);
      pass.setVertexBuffer(0, buffer(d, new Float32Array(corners)));
      pass.setIndexBuffer(buffer(d, new Uint32Array(indices)), "uint32");
      pass.drawIndexed(indices.length);
      pass.end();
      await submit(d, encoder, t);
    },
  },
];

// ---------------------------------------------------------------- 5: textures

const PIXEL = {
  ...{ r8unorm: 1, bgra8unorm: 4, rg16uint: 4 },
  ...{ rgba16float: 8, rgba32uint: 16, rgba32float: 16 },
};
/** A texture with something in it: of floats, only what's a number. */
function filled(d, [w, h], format) {
  const pixel = PIXEL[format];
  const data = Uint8Array.from({ length: w * h * pixel }, (_, i) =>
    format === "rgba16float" && i % 2 === 1
      ? 0x30 + Math.floor(next() * 16)
      : format === "rgba32float" && i % 4 === 3
        ? 0x3e + Math.floor(next() * 3)
        : Math.floor(next() * 256),
  );
  const texture = d.createTexture({ size: [w, h], format, usage: 6 });
  d.queue.writeTexture({ texture }, data, { bytesPerRow: w * pixel }, [w, h]);
  return texture.createView();
}
const read = (format, type, how) => ({
  name: `texels of ${format}`,
  run: (d) =>
    draw(
      d,
      `${ALL}
@group(0) @binding(0) var t: texture_2d<${type}>;
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  return ${how}(textureLoad(t, vec2i(p.xy), 0));
}`,
      { size: [37, 21], bind: (d) => [filled(d, [37, 21], format)] },
    ),
});
const sampled = (filter, format) => ({
  name: `${filter} samples of ${format}`,
  // (Between texels the hardware goes by 256ths of one.)
  within: filter === "linear" ? 6e-3 : 1e-6,
  run: (d) =>
    draw(
      d,
      `${ALL}
@group(0) @binding(0) var t: texture_2d<f32>;
@group(0) @binding(1) var by: sampler;
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  return bitcast<vec4u>(textureSampleLevel(t, by, (p.xy - 6.3) * vec2f(0.0291, 0.0377), 0.0));
}`,
      {
        size: [48, 40],
        bind: (d) => [
          filled(d, [19, 13], format),
          d.createSampler({ magFilter: filter, minFilter: filter }),
        ],
      },
    ),
});
const WRITTEN = {
  r8unorm: "f32",
  bgra8unorm: "f32",
  rg16uint: "u32",
  rgba16float: "f32",
  rgba32uint: "u32",
  rgba32float: "f32",
};
const ofTextures = [
  read("bgra8unorm", "f32", "bitcast<vec4u>"),
  read("r8unorm", "f32", "bitcast<vec4u>"),
  read("rgba16float", "f32", "bitcast<vec4u>"),
  read("rgba32float", "f32", "bitcast<vec4u>"),
  read("rg16uint", "u32", ""),
  read("rgba32uint", "u32", ""),
  sampled("nearest", "bgra8unorm"),
  sampled("linear", "bgra8unorm"),
  sampled("linear", "r8unorm"),
  {
    name: "how large one is",
    run: (d) =>
      draw(
        d,
        `${ALL}
@group(0) @binding(0) var t: texture_2d<f32>;
@fragment fn f() -> @location(0) vec4u { return vec4u(textureDimensions(t), 1u, 2u); }`,
        { size: [8, 8], bind: (d) => [filled(d, [123, 45], "r8unorm")] },
      ),
  },
  ...Object.entries(WRITTEN).map(([format, type]) => ({
    name: `drawn to ${format}`,
    run: (d) =>
      draw(
        d,
        `${ALL}
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4${type[0]} {
  return ${type === "f32" ? "vec4f(p.x / 40.0, p.y / 30.0, 1.0 - p.x / 50.0, 0.7)" : "vec4u(vec2u(p.xy) * 1000u, 7u, u32(p.x) << 20u)"};
}`,
        { size: [40, 24], formats: [format] },
      ),
  })),
  {
    name: "three targets at once",
    run: (d) =>
      draw(
        d,
        `${ALL}
struct Three { @location(0) a: vec4u, @location(1) b: vec4f, @location(2) c: vec4f }
@fragment fn f(@builtin(position) p: vec4f) -> Three {
  return Three(vec4u(vec2u(p.xy), 3u, 4u), vec4f(p.xy / 40.0, 0.5, 1.0), p * 0.25);
}`,
        {
          size: [40, 24],
          formats: ["rgba32uint", "bgra8unorm", "rgba16float"],
        },
      ),
  },
  {
    name: "drawn, and read by the next pass",
    run: async (d) => {
      const size = [40, 24];
      const module = d.createShaderModule({
        code: `${ALL}
@group(0) @binding(0) var t: texture_2d<f32>;
@fragment fn first(@builtin(position) p: vec4f) -> @location(0) vec4f {
  return vec4f(p.x / 40.0, p.y / 24.0, 0.25, 1.0);
}
@fragment fn second(@builtin(position) p: vec4f) -> @location(0) vec4u {
  return bitcast<vec4u>(textureLoad(t, vec2i(i32(p.y), i32(p.x) >> 1u), 0));
}`,
      });
      const [a, b] = [
        target(d, size, "rgba16float"),
        target(d, size, "rgba32uint"),
      ];
      const encoder = d.createCommandEncoder();
      for (const [t, entryPoint, format] of [
        [a, "first", "rgba16float"],
        [b, "second", "rgba32uint"],
      ]) {
        const pipeline = d.createRenderPipeline({
          layout: "auto",
          vertex: { module, entryPoint: "v" },
          fragment: { module, entryPoint, targets: [{ format }] },
        });
        const pass = encoder.beginRenderPass({
          colorAttachments: [
            { view: t.createView(), loadOp: "load", storeOp: "store" },
          ],
        });
        pass.setPipeline(pipeline);
        if (t === b)
          pass.setBindGroup(
            0,
            d.createBindGroup({
              layout: pipeline.getBindGroupLayout(0),
              entries: [{ binding: 0, resource: a.createView() }],
            }),
          );
        pass.draw(3);
        pass.end();
      }
      await submit(d, encoder, b);
    },
  },
  ...[1, 4].map((count) => ({
    name: `depth and blending, ${count === 1 ? "one sample" : "four samples and their mean"}`,
    run: async (d) => {
      const size = [40, 24];
      const module = d.createShaderModule({
        code: `
struct Corner { @builtin(position) at: vec4f, @location(0) @interpolate(flat) color: vec4f }
@vertex fn v(@builtin(vertex_index) i: u32, @builtin(instance_index) n: u32) -> Corner {
  let k = f32(n);
  let x = select(-0.9 + k * 0.2, 0.7 + k * 0.05, (i & 1u) == 1u);
  let y = select(-0.8 + k * 0.1, 0.9 - k * 0.15, i >= 2u);
  return Corner(vec4f(x, y, 0.2 + 0.15 * f32((n * 3u) & 3u), 1.0),
    vec4f(k * 0.25, 1.0 - k * 0.2, 0.5, 0.6));
}
@fragment fn f(k: Corner) -> @location(0) vec4f { return k.color; }`,
      });
      const shown = target(d, size, "bgra8unorm");
      const drawn = count === 1 ? shown : target(d, size, "bgra8unorm", count);
      const depth = target(d, size, "depth32float", count);
      const over = { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" };
      const pipeline = d.createRenderPipeline({
        layout: "auto",
        vertex: { module, entryPoint: "v" },
        fragment: {
          ...{ module, entryPoint: "f" },
          targets: [
            {
              format: "bgra8unorm",
              blend: { color: over, alpha: { ...over, srcFactor: "one" } },
            },
          ],
        },
        primitive: { topology: "triangle-strip" },
        depthStencil: {
          ...{ format: "depth32float", depthWriteEnabled: true },
          depthCompare: "greater",
        },
        multisample: { count },
      });
      const encoder = d.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            ...{ view: drawn.createView(), loadOp: "clear", storeOp: "store" },
            clearValue: [0.1, 0.2, 0.3, 1],
            ...(count > 1 && { resolveTarget: shown.createView() }),
          },
        ],
        depthStencilAttachment: {
          ...{ view: depth.createView(), depthClearValue: 0 },
          ...{ depthLoadOp: "clear", depthStoreOp: "discard" },
        },
      });
      pass.setPipeline(pipeline);
      pass.draw(4, 4);
      pass.end();
      await submit(d, encoder, shown);
    },
  })),
];

const fresh = (all) => all.map((s) => ({ ...s, run: again(s.run) }));
/** Formats and ways that rays have nothing of; the exact ones, too, are for later. */
const OTHERS = /r8unorm|texels of bgra|samples of|how large/;
export const MEMORY = fresh(inMemory);
export const TEXTURES = fresh(ofTextures.filter((s) => !OTHERS.test(s.name)));
export const REST = [
  ...fresh(ofTextures.filter((s) => OTHERS.test(s.name))),
  ...exact,
];
