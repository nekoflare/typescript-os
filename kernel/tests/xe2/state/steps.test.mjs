// Shaders compiled a step at a time (src/gfx/xe2/steps.ts): it's the same code
// as at once, several may be on their way together, the agent has its turn in
// between, and @/gfx's HAL waits for all that a frame is drawn with before it
// records any of it: so nothing's left to compile while it does.
//
//   node tests/xe2/state/steps.test.mjs     (from kernel/)
import { counting, load, random } from "../load.mjs";
import { Gpu } from "./gpu.mjs";

const g = await load(`
  export { createDevice } from "./src/gfx/xe2/device";
  export { atOnce } from "./src/gfx/xe2/steps";
  export { compileInSteps, compileShader } from "./src/gfx/xe2/compile";
  export { HalDevice } from "./src/gfx/hal";
  export * from "./src/gfx/context";
  export * from "./src/gfx/triangles";
  export { MatrixLookAtRH, MatrixTranslation } from "./src/gfx/math";
  export { RaytracingAccelerationStructure } from "./src/gfx/rays";
  export { shaders } from "./tests/xe2/shaders";
  export { cube } from "./tests/xe2/scenes";`);
const { ok, done } = counting("steps");
const same = (a, b) =>
  a.code.length === b.code.length && a.code.every((x, i) => x === b.code[i]);

// Three at a time, a step of any of them.
{
  const next = random(5);
  const all = g.shaders().filter((s) => !s.name.startsWith("triangles1"));
  const under = [];
  let most = 0;
  while (all.length + under.length > 0) {
    while (under.length < 3 && all.length > 0) {
      const s = all.shift();
      const { module, entryPoint, samples } = s;
      under.push({
        s,
        steps: g.compileInSteps(module, entryPoint, { samples }),
        count: 0,
      });
    }
    const n = Math.floor(next() * under.length);
    const { s, steps } = under[n];
    under[n].count++;
    const { done: over, value } = steps.next();
    if (!over) continue;
    most = Math.max(most, under[n].count);
    under.splice(n, 1);
    const { module, entryPoint, samples } = s;
    const right = g.compileShader(module, entryPoint, { samples });
    ok(same(value, right), `${s.name} (${samples}) is another in steps`);
  }
  ok(most > 20, `${most} steps at most`);
}

/** A device and a HAL, and what's compiled when. */
async function open() {
  const gpu = new Gpu(() => 0);
  let batches = 0;
  gpu.onBatch = () => batches++;
  const { device } = await g.createDevice(gpu, gpu.reach, { turns: 5000 });
  /** Entry points that were asked for while a frame was recorded, but for the device's own. */
  const late = [];
  let waiting = 0;
  const { steps, compiled } = device;
  device.steps = (code, entryPoint, samples) => {
    const own = /\bfn (clear|resolve)\(/.test(code);
    if (waiting === 0 && !own) late.push(`${entryPoint} ${samples}`);
    return steps.call(device, code, entryPoint, samples);
  };
  device.compiled = async (pipelines) => {
    waiting++;
    try {
      await compiled.call(device, pipelines);
    } finally {
      waiting--;
    }
  };
  const hal = new g.HalDevice({}, device, device);
  return { device, hal, late, batches: () => batches };
}
const surface = (width, height) => ({
  width,
  height,
  pixels: new Uint32Array(width * height),
});
const frame = (draw) => {
  const c = new g.DeviceContext(96, 64);
  c.Clear(0);
  draw(c);
  return c;
};

// ---------------------------------------------------------------- every kind of command

const textures = new g.TextureTable();
const BRICKS = textures.Add(8, 8, new Uint32Array(64).fill(0xffc06040));
const wall = (mirror) => {
  const s = new g.TriangleAccelerationStructure();
  const rest = [0, 0, 64, 0, 0, 64, mirror, 0];
  s.Build(
    new Float32Array([0, 0, 0, BRICKS, 90, 0, 0, 0, 0, 0, 90, 0, ...rest]),
  );
  return s;
};
const traced = (SampleCount, GlobalIllumination, mirror) => (c) =>
  c.DispatchTriangleRays({
    ...{ Level: wall(mirror), Things: wall(0), Textures: textures },
    ...{ Ambient: new Float32Array([0.2]), Lights: [] },
    Sun: { Direction: [0, -1, 0], Color: [1, 1, 1] },
    ...{ Sky: BRICKS, Exposure: 1, Time: 0, SampleCount, GlobalIllumination },
  });
const picture = (Format) => ({
  ...{ Format, Width: 16, Height: 16, Version: 1 },
  ...{ Offset: [0, 256, 320], Pitch: [16, 8, 8] },
  Bits: Format === "I420" ? new Uint8Array(384) : new Uint32Array(256),
});
const balls = new g.RaytracingAccelerationStructure();
balls.Build([
  { From: [0, 0, 0], To: [1, 0, 0], Radius: 1, Color: 1, Reflectivity: 0 },
]);
const kinds = {
  flat: (c) => c.ColorFill(1, 1, 9, 9, 0xffffff),
  mesh: (c) => c.DrawIndexedPrimitive(g.cube()),
  video: (c) => c.StretchRect(picture("I420"), 0, 0, 20, 20),
  picture: (c) => c.StretchRect(picture("B8G8R8A8"), 0, 0, 20, 20),
  rays: (c) => c.DispatchRays({ Scene: balls, Sky: [0, 1] }),
};
for (const samples of [1, 4])
  for (const bounces of [false, true])
    for (const mirror of [0, 0.5])
      kinds[`triangles ${samples} ${bounces} ${mirror}`] = traced(
        ...[samples, bounces, mirror],
      );
for (const [name, draw] of Object.entries(kinds)) {
  // (A device of its own for each: one before it may have needed the same.)
  const d = await open();
  let turns = 0;
  const timer = setInterval(() => turns++, 0);
  try {
    await d.hal.Present(frame(draw), surface(96, 64));
  } catch (e) {
    ok(false, `${name}: ${e.stack}`);
  }
  clearInterval(timer);
  ok(d.batches() === 1, `${name}: ${d.batches()} batches`);
  ok(d.late.length === 0, `${name}: compiled while it's drawn: ${d.late}`);
  if (name === "triangles 4 true 0.5")
    ok(turns > 5, `${name}: the agent had ${turns} turns`);
  d.hal.Release();
}

// ---------------------------------------------------------------- what comes in between

// It's released while it compiles: whoever waits hears of it, and nothing's drawn.
{
  const d = await open();
  let why = "";
  const wait = d.hal
    .Present(frame(kinds["triangles 4 true 0.5"]), surface(96, 64))
    .catch((e) => (why = e.message));
  await new Promise((r) => setTimeout(r, 0));
  d.hal.Release();
  await wait;
  ok(/destroyed|released/.test(why), `released: "${why}"`);
  ok(d.batches() === 0, "released, and it's drawn all the same");
}
// The same pipelines are asked for twice, and one is drawn with meanwhile.
{
  const d = await open();
  const pipelines = [d.hal.litPipeline, d.hal.flatPipeline];
  const both = [d.device.compiled(pipelines), d.device.compiled(pipelines)];
  const first = d.hal.litPipeline.state;
  await Promise.all(both);
  ok(d.hal.litPipeline.state === first, "a pipeline was made twice");
  d.hal.Release();
}
// A shader that can't be compiled: the frame isn't there, and it's said why.
{
  const gpu = new Gpu(() => 0);
  const { device } = await g.createDevice(gpu, gpu.reach, {}, () => {
    throw new Error("not that one");
  });
  const hal = new g.HalDevice({}, device, device);
  let why = "";
  await hal
    .Present(frame(kinds.flat), surface(96, 64))
    .catch((e) => (why = e.message));
  ok(why === "not that one", `it can't be compiled: "${why}"`);
}
done();
