// Batches of every kind of draw of ours: @/gfx's HAL, its rays and its
// triangles' rays, and the compositor, draw what they do on the device
// (src/gfx/xe2/device.ts), with a GPU that has memory but draws nothing
// (gpu.mjs) and, for the shaders, Mesa's code (mesa.mjs). Each batch goes
// through Mesa's decoder, and what that reads is judged (judge.mjs). All of
// the pipelines there are have to have been drawn with in the end.
//
// It doesn't say that the pictures are right: only the card does.
//
//   [OURS=1] [SHOW=1] node tests/xe2/state/batches.test.mjs     (from kernel/)
//
// OURS: with our compiler's code instead (src/gfx/xe2/compile.ts). SHOW: what
// was drawn, too.
import { counting, load, random } from "../load.mjs";
import { Gpu } from "./gpu.mjs";
import { judge, parse } from "./judge.mjs";
import { compile, decode, there } from "./mesa.mjs";

if (!there) {
  console.log("batches: skipped, Mesa's tools aren't built (YARDSTICK.md)");
  process.exit(0);
}
const g = await load(`
  export { createDevice } from "./src/gfx/xe2/device";
  export { compileShader, parseWgsl } from "./src/gfx/xe2/compile";
  export { HalDevice } from "./src/gfx/hal";
  export { GpuCompositor } from "./src/compositor/gpu";
  export * from "./src/gfx/context";
  export * from "./src/gfx/math";
  export * from "./src/gfx/triangles";
  export { RaytracingAccelerationStructure } from "./src/gfx/rays";
  export { pipelines } from "./tests/xe2/yardstick/corpus";`);
const { ok, done } = counting("batches");
const compiler = process.env.OURS
  ? (code, entryPoint, samples) =>
      g.compileShader(g.parseWgsl(code), entryPoint, { samples, check: true })
  : compile;

/** Pairs of entry points that were drawn with, and with how many samples. */
const drawn = new Set();
/** A device, whose GPU takes a while for everything. */
async function open(seed) {
  const next = random(seed);
  const gpu = new Gpu(() => Math.floor(next() * 4));
  const shaders = [];
  let batches = 0;
  let last = [];
  gpu.onBatch = (at) => {
    batches++;
    last = parse(decode(gpu.pieces(at)));
    for (const d of judge(last, gpu, shaders).flat()) drawn.add(d);
  };
  const made = await g.createDevice(gpu, gpu.reach, {}, (...a) => {
    const s = compiler(...a);
    shaders.push(s);
    return s;
  });
  return {
    ...{ gpu, shaders },
    ...made,
    get batches() {
      return batches;
    },
    get last() {
      return last;
    },
    /** What went wrong until now, for a scene. */
    fine(name) {
      const wrong = gpu.faults.splice(0);
      ok(wrong.length === 0, () => `${name}: ${wrong.join("\n")}`);
      return wrong.length === 0;
    },
  };
}
const surface = (width, height) => ({
  width,
  height,
  pixels: new Uint32Array(width * height),
});

// ---------------------------------------------------------------- the HAL

const d = await open(1);
const HAL = new g.HalDevice({}, d.device, d.device);
async function scene(name, frames, size = [320, 240]) {
  const to = surface(...size);
  for (const draw of frames) {
    const c = new g.DeviceContext(...size);
    draw(c);
    try {
      await HAL.Present(c, to);
      ok(true);
    } catch (e) {
      ok(false, `${name}: ${e.message}`);
    }
  }
  if (!d.fine(name)) done();
}

const knot = g.CreateTorusKnot();
const ball = g.CreateSphere();
const mesh = (c) => {
  c.SetLight({ Direction: [-1, -1, -1], Ambient: 0.2 });
  c.SetTransform("WORLD", g.MatrixRotationAxis([0, 1, 0], 0.6));
  c.SetMaterial({ Diffuse: 0x30a0f0 });
  c.DrawIndexedPrimitive(knot);
  c.SetTransform("WORLD", g.MatrixTranslation(0.9, 0.6, 0.3));
  c.SetMaterial({ Diffuse: 0xf06020, Specular: 1, Power: 10 });
  c.DrawIndexedPrimitive(ball);
};
const video = (() => {
  const [Width, Height] = [160, 121];
  const half = [81, 61];
  const Pitch = [192, 96, 96];
  const Offset = [0, 192 * Height, 192 * Height + 96 * half[1]];
  const Bits = new Uint8Array(Offset[2] + 96 * half[1]).fill(100);
  return { Format: "I420", Width, Height, Bits, Offset, Pitch, Version: 1 };
})();
const picture = (Width, Height) => ({
  Format: "B8G8R8A8",
  Width,
  Height,
  Bits: new Uint32Array(Width * Height).fill(0x80ff00ff),
  Version: 1,
});
await scene("meshes, onto which more is drawn", [
  (c) => {
    c.Clear(0x102040);
    mesh(c);
  },
  (c) => {
    c.SetTransform("WORLD", g.MatrixTranslation(-0.5, -0.4, 0));
    c.DrawIndexedPrimitive(ball);
    c.ColorFill(100, 100, 30, 30, 0xffffff, 0.5);
  },
  () => {},
]);
await scene("flat", [
  (c) => {
    c.Clear(0x406080);
    c.ColorFill(20, 10, 200, 100, 0xff0000, 1, 0x00ff00);
    c.DrawTriangle(10, 200, 300, 20, 280, 230, 0xffff00, 0.5);
    c.DrawLine(5, 5, 315, 235, 0xffffff, 3);
  },
]);
// The judge itself: a batch that lacks a command, or has another in its
// place, isn't let through.
{
  const { last, gpu, shaders } = d;
  const refused = (batch) => {
    try {
      judge(batch, gpu, shaders);
      return false;
    } catch {
      return true;
    }
  };
  ok(!refused(last), "a batch isn't as it was");
  const names = new Set(last.map((c) => c.name));
  for (const name of names)
    // (Of these there's more than one, or they do no harm.)
    if (
      !/^(PIPE_CONTROL|MI_STORE_REGISTER_MEM|3DPRIMITIVE|3DSTATE_VERTEX_BUFFERS|3DSTATE_SAMPLER_\w+)$/.test(
        name,
      )
    )
      ok(
        refused(last.filter((c) => c.name !== name)),
        `a batch without ${name} is let through`,
      );
  ok(
    refused(last.filter((c) => c.name !== "PIPE_CONTROL")),
    "nothing's written back, and that's let through",
  );
  for (const [name, field, by] of [
    ["3DSTATE_VS", "Dispatch GRF Start Register For URB Data", 1],
    ["3DSTATE_VS", "Kernel Start Pointer", 64],
    ["3DSTATE_VS", "Vertex URB Entry Read Length", 1],
    ["3DSTATE_PS", "Dispatch GRF Start Register For Constant/Setup Data 0", 1],
    ["3DSTATE_PS", "Binding Table Entry Count", 1],
    ["3DSTATE_SBE", "Vertex URB Entry Read Offset", 1],
    ["3DSTATE_SBE", "Constant Interpolation Enable", 1],
    ["3DSTATE_MULTISAMPLE", "Number of Multisamples", 1],
    ["3DSTATE_SCISSOR_STATE_POINTERS", "Scissor Rect Pointer", 2 ** 20],
    ["3DSTATE_BINDING_TABLE_POINTERS_PS", "Pointer to PS Binding Table", 4096],
    ["3DSTATE_VERTEX_BUFFERS", "Buffer Size", -4000],
    ["STATE_BASE_ADDRESS", "Surface State Base Address", 4096],
    [
      ...[
        "3DSTATE_BINDING_TABLE_POOL_ALLOC",
        "Binding Table Pool Base Address",
      ],
      4096,
    ],
    [
      ...["3DSTATE_BINDING_TABLE_POOL_ALLOC", "Binding Table Pool Buffer Size"],
      -1000,
    ],
    ["3DPRIMITIVE", "Vertex Count Per Instance", 100000],
  ]) {
    const other = last.map((c) => {
      if (c.name !== name || typeof c.fields[field] !== "number") return c;
      const value = c.fields[field] + by;
      return { ...c, fields: { ...c.fields, [field]: value } };
    });
    ok(refused(other), `${name}'s ${field} may be anything`);
  }
}
// Nor one where what was drawn is read, and nothing's written after it was
// written back (between passes): that needs one with several passes.
const unwritten = (batch) =>
  batch.map((c) =>
    c.name === "PIPE_CONTROL" && c.fields["Stall At Pixel Scoreboard"]
      ? { ...c, fields: { ...c.fields, "Post Sync Operation": "No Write" } }
      : c,
  );
const [small, large] = [picture(16, 9), picture(200, 150)];
const stretch = (c) => {
  c.Clear(0x202020);
  c.StretchRect(video, 0, 0, 320, 240);
  c.StretchRect(large, 200, 20, 100, 75);
  c.StretchRect(small, 30, 60, 160, 90);
};
await scene("pictures", [
  stretch,
  (c) => {
    video.Version++;
    large.Version++;
    stretch(c);
  },
]);
await scene("another size", [mesh, stretch], [641, 479]);

const balls = new g.RaytracingAccelerationStructure();
balls.Build(
  [0, 1, 2].map((i) => ({
    From: [i - 1, 0, 0],
    To: [i, 0.5, i],
    Radius: 0.3 + i / 5,
    Color: 0xff4040,
    Reflectivity: 0.4 * i,
  })),
);
for (const SampleCount of [1, 4])
  await scene(`rays, ${SampleCount}`, [
    (c) => {
      c.Clear(0);
      c.SetLight({ Direction: [-1, -2, -1], Ambient: 0.3 });
      c.SetTransform(
        "VIEW",
        g.MatrixLookAtRH([1, 1.5, 5], [0, 0.3, 0], [0, 1, 0]),
      );
      c.DispatchRays({
        Scene: balls,
        SampleCount,
        Sky: [0x4070c0, 0xc0d8f0],
        Floor: { Height: -1, Colors: [0x303030, 0xd0d0d0], Reflectivity: 0.2 },
      });
      c.ColorFill(0, 0, 20, 20, 0xffff00);
    },
  ]);

// ---------------------------------------------------------------- triangles

const textures = new g.TextureTable();
const plain = (w, h, color) => new Uint32Array(w * h).fill(color);
const BRICKS = textures.Add(64, 64, plain(64, 64, 0xffc06040));
const HOLES = textures.Add(16, 16, plain(16, 16, 0));
const SKY = textures.Add(256, 128, plain(256, 128, 0xff4060dc));
/** Corners as triangles.ts has them: a rectangle is two. */
function walls(all) {
  const out = [];
  for (const [p, u, v, texture, flags, mirror] of all) {
    const q = p.map((x, i) => x + u[i] + v[i]);
    const neg = (a) => a.map((x) => -x);
    const rest = [0, 0, 64, 0, 0, 64, mirror, 0];
    out.push(...p, texture, ...u, flags, ...v, 0, ...rest);
    out.push(...q, texture, ...neg(u), flags, ...neg(v), 0, ...rest);
  }
  const s = new g.TriangleAccelerationStructure();
  s.Build(new Float32Array(out));
  return s;
}
const level = walls([
  [[0, 0, 0], [256, 0, 0], [0, 0, 256], BRICKS, 0, 0.4],
  [[0, 128, 0], [256, 0, 0], [0, 0, 256], SKY, g.SKY, 0],
  [[0, 128, 0], [256, 0, 0], [0, -128, 0], BRICKS, 0, 0],
  [[0, 128, 0], [0, 0, 256], [0, -128, 0], BRICKS, 0, 0],
]);
const things = walls([
  [[60, 70, 90], [50, 0, 0], [0, -70, 0], HOLES, g.MASKED | g.ROUND, 0],
  [[150, 60, 60], [40, 0, 20], [0, -60, 0], BRICKS, g.FUZZ, 0],
]);
const lamp = (Position, Color) => ({ Position, Radius: 6, Color, Range: 260 });
const traced = (more) => (c) => {
  c.Clear(0x000000);
  c.SetTransform(
    "VIEW",
    g.MatrixLookAtRH([128, 60, 240], [120, 50, 0], [0, 1, 0]),
  );
  c.SetTransform(
    "PROJECTION",
    g.MatrixPerspectiveFovRH(1.2, c.Width / c.Height, 1),
  );
  c.DispatchTriangleRays({
    Level: level,
    Things: things,
    Textures: textures,
    Ambient: new Float32Array([0.12, 0.3]),
    Lights: [
      lamp([60, 100, 120], [1.2, 1, 0.7]),
      lamp([210, 60, 125], [0, 1, 1]),
    ],
    Sun: { Direction: [-0.4, -1, -0.3], Color: [0.9, 0.8, 0.6] },
    Sky: SKY,
    Exposure: 1.4,
    Time: 0,
    ...more,
  });
};
for (const SampleCount of [1, 4])
  for (const GlobalIllumination of [false, true])
    await scene(`triangles, ${SampleCount}`, [
      traced({ SampleCount, GlobalIllumination }),
      traced({ SampleCount, GlobalIllumination, Time: 1 }),
    ]);
await scene("a part", [
  traced({ SampleCount: 4, Dest: { x0: 40, y0: 30, x1: 280, y1: 190 } }),
]);
{
  const batch = unwritten(d.last);
  const passes = batch.filter((c, i) => c !== d.last[i]).length;
  ok(passes > 0, "nothing's written back between passes");
  let why = "";
  try {
    judge(batch, d.gpu, d.shaders);
  } catch (e) {
    why = e.message;
  }
  ok(/caches weren't written back/.test(why), `without a write: "${why}"`);
}

// ---------------------------------------------------------------- the compositor

// Read back, and on the screen, where the driver has that (as with gfx=arc).
for (const onScreen of [false, true]) {
  const c = await open(2);
  const { device, presenter } = c;
  const [width, height] = [640, 400];
  const screen = surface(width, height);
  let lost = null;
  const compositor = new g.GpuCompositor(
    device,
    onScreen
      ? presenter
      : {
          CreateScreen: (w, h) =>
            device.createTexture({
              size: [w, h],
              format: "bgra8unorm",
              usage: 0x15,
            }),
          Show: (encoder, texture, box, times) =>
            device.Submit(encoder, texture, box, screen.pixels, times),
          Hide() {},
        },
    { size: () => screen, lost: (why) => (lost = why), onFrame() {} },
  );
  const glass = {
    ...{ color: 0x74b8fc, alpha: 0.08, afterglow: 0.43, saturation: 1 },
    ...{ blur: 6, streaks: 0.35, radius: 7 },
  };
  const layer = (x, y, w, h, more) => ({
    ...{ key: {}, surface: surface(w, h), rect: { x, y, w, h } },
    ...{ box: { x, y, w, h }, damage: [], opaque: false },
    ...{ glass: null, opacity: 1, motion: null },
    ...more,
  });
  const layers = [
    layer(0, 0, width, height, { opaque: true }),
    layer(60, 50, 320, 220, { glass }),
    layer(200, 120, 340, 220, { glass, opacity: 0.7 }),
  ];
  for (let i = 0; i < 4; i++) {
    compositor.present({ width, height, layers });
    while ((compositor.busy || compositor.waiting) && lost === null)
      await new Promise((r) => setImmediate(r));
    // (What's under it is seen through it, and another part of it is new.)
    const moved = layers[2];
    for (const k of ["rect", "box"])
      moved[k] = { ...moved[k], x: moved[k].x + 9 };
    layers[1].damage = [{ x: 10, y: 10 + i, w: 100, h: 50 }];
  }
  ok(lost === null, () => `the compositor: ${lost}`);
  if (onScreen)
    ok(
      c.gpu.shown?.width === width && c.gpu.shown.height === height,
      () => `on the screen is ${JSON.stringify(c.gpu.shown)}`,
    );
  c.fine("the compositor");
  ok(c.batches >= 4, `the compositor drew ${c.batches} times`);
}

if (process.env.SHOW) console.log([...drawn].join("\n"));
// ---------------------------------------------------------------- all of them

for (const p of g.pipelines()) {
  const key = `${p.vertex} ${p.fragment} ${p.samples}`;
  ok(drawn.has(key), `nothing was drawn with ${p.name} (${key})`);
}
for (const n of [1, 4])
  ok(drawn.has(`everywhere clear ${n}`), `nothing of ${n} samples was cleared`);
ok(drawn.has("everywhere resolve 1"), "nothing was resolved");
done();
