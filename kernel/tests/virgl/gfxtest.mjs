// @/gfx's HAL on virgl (src/gfx/virgl/) against its HEL: frames of every
// kind of command, drawn by the host's GPU through virglrenderer's test
// server (vtest.ts) and by the software rasterizer, have to be the same
// picture, but for what's known to be another (smoothed edges, how many rays
// there are). Then a level of Doom's, ray traced, and how long that takes.
//
//   node tests/virgl/gfxtest.mjs [FOLDER] [FRAMES]     (from kernel/)
//
// FOLDER: where the pictures go, side by side (the HAL's, the HEL's), to be
// looked at. Without a virgl_test_server or a GPU there's nothing to test.
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";

const folder = process.argv[2] ?? null;
const FRAMES = Number(process.argv[3] ?? 100);
if (folder !== null) fs.mkdirSync(folder, { recursive: true });

const out = path.join(os.tmpdir(), `jsos-gfxtest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export * from "./src/gfx/context";
      export * from "./src/gfx/math";
      export * from "./src/gfx/triangles";
      export { RaytracingAccelerationStructure } from "./src/gfx/rays";
      export { HelDevice } from "./src/gfx/hel";
      export { createVirglHal } from "./src/gfx/virgl/hal";
      export { openVtest } from "./tests/virgl/vtest";
      export { DoomScene } from "./src/shell/apps/doom-rt/scene";
      export { loadLauncherResources } from "./src/doom/launcher/session";
      export { createGameHost, feedMenuKey, tickHost, EMPTY_GAME_HOST_INPUT } from "./src/doom/launcher/gameHost";
      export { KEY_ENTER } from "./src/doom/input/keyboard";
      export { parsePlaypal } from "./src/doom/assets/playpal";
      export { LumpLookup } from "./src/doom/wad/lumpLookup";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "error",
  define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
  plugins: [
    {
      name: "stand-ins",
      setup(b) {
        // The kernel's intrinsics, and node's timers and the like. (What
        // else is imported of either does nothing.)
        const all = { intrinsics: "known", globals: "globalThis" };
        b.onResolve({ filter: /^(jsos:intrinsics|[@.]+\/globals)$/ }, (a) => ({
          path: /\w+$/.exec(a.path)[0],
          namespace: "stand-in",
        }));
        b.onLoad({ filter: /.*/, namespace: "stand-in" }, (a) => ({
          contents: `const known = {
              machineInfo: () => ({ cpu: "the host's" }),
              timeNow: () => performance.now(),
              doomWad: () => globalThis.doomWad,
            };
            module.exports = Object.create(
              new Proxy(${all[a.path]}, { get: (o, k) => o[k] ?? (() => 0) }),
            );`,
          loader: "js",
        }));
      },
    },
  ],
});
globalThis.doomWad = new Uint8Array(fs.readFileSync("wads/doom1.wad"));
const g = await import(out);
fs.unlinkSync(out);

let gpu;
try {
  gpu = await g.openVtest();
} catch (e) {
  console.log(`skipped: ${e.message}`);
  process.exit(0);
}

let failures = 0;
function fail(msg) {
  failures++;
  console.log(`FAIL: ${msg}`);
}

// ---------------------------------------------------------------- pictures

const surface = (width, height) => ({
  width,
  height,
  pixels: new Uint32Array(width * height),
});

function crc(b) {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return ~c >>> 0;
}
/** Pictures next to each other. */
function save(name, ...all) {
  if (folder === null) return;
  const { height } = all[0];
  const width = all.reduce((n, s) => n + s.width, 0);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    o++;
    for (const s of all)
      for (let x = 0; x < s.width; x++) {
        const p = s.pixels[y * s.width + x];
        rows[o++] = p >>> 16;
        rows[o++] = p >>> 8;
        rows[o++] = p;
      }
  }
  const chunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length, 0);
    b.write(type, 4, "latin1");
    data.copy(b, 8);
    b.writeUInt32BE(crc(b.subarray(4, 8 + data.length)), 8 + data.length);
    return b;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  fs.writeFileSync(
    path.join(folder, `${name}.png`),
    Buffer.concat([
      Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
      chunk("IHDR", head),
      chunk("IDAT", zlib.deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

/** How far two pictures are apart, each made of the means of blocks of so many pixels: the mean difference of a color, and what part of them differ by more than `much`, all of 255. */
function apart(a, b, block, much) {
  let sum = 0;
  let far = 0;
  let n = 0;
  for (let y = 0; y + block <= a.height; y += block)
    for (let x = 0; x + block <= a.width; x += block) {
      let most = 0;
      for (const shift of [0, 8, 16]) {
        let d = 0;
        for (let i = 0; i < block * block; i++) {
          const at = (y + Math.floor(i / block)) * a.width + x + (i % block);
          d +=
            ((a.pixels[at] >>> shift) & 255) - ((b.pixels[at] >>> shift) & 255);
        }
        d = Math.abs(d) / (block * block);
        sum += d / 3;
        most = Math.max(most, d);
      }
      if (most > much) far++;
      n++;
    }
  return { mean: sum / n, far: far / n };
}

// ---------------------------------------------------------------- the devices

const hal = g.createVirglHal(async () => [
  { Id: "test", open: async () => gpu },
]);
// (The one there is stays open.)
const close = gpu.close.bind(gpu);
gpu.close = () => {};
process.on("exit", close);
const [adapter] = await hal.EnumAdapters();
console.log(
  `${adapter.Description} (${adapter.DriverType}, ${adapter.Vendor}, ${adapter.Architecture}, ${adapter.Driver}${adapter.Software ? ", software" : ""})`,
);
if (adapter.DriverType !== "HAL") {
  console.log(`skipped: ${adapter.Problem}`);
  process.exit(0);
}
// One that can do nothing is there, but isn't drawn with, and says why.
{
  const capabilities = new Uint8Array(308);
  const poor = g.createVirglHal(async () => [
    { Id: "poor", open: async () => ({ capabilities, close() {} }) },
  ]);
  const [a] = await poor.EnumAdapters();
  if (a.DriverType !== "NULL" || a.Problem === null)
    fail(`a GPU without capabilities is ${JSON.stringify(a)}`);
  const made = await poor.CreateDevice(undefined).catch(() => null);
  if (made !== null) fail("a GPU without capabilities makes a device");
}
const HAL = await hal.CreateDevice(undefined);
const HEL = new g.HelDevice();

/** What the server complained of since it was asked last. (Not of fences that were done before it had a file for them, which it doesn't need.) */
function complaints() {
  const all = gpu.complaints
    .split("\n")
    .filter((l) => l !== "" && !/^virgl_fence_set_fd|export fence/.test(l));
  gpu.complaints = "";
  return all.join("\n").slice(0, 2000);
}

/** Frames one after another onto one surface, by both; the last has to be the same. */
async function same(
  name,
  frames,
  { size = [320, 240], block = 1, mean = 1, much = 24, far = 0.02 } = {},
) {
  const [a, b] = [surface(...size), surface(...size)];
  try {
    for (const draw of frames) {
      for (const [device, to] of [
        [HAL, a],
        [HEL, b],
      ]) {
        const context = new g.DeviceContext(...size);
        draw(context);
        await device.Present(context, to);
      }
    }
  } catch (e) {
    // (Which has what the server complained of, a shader's all.)
    fail(`${name}: ${e.stack.slice(0, 2000)}`);
    process.exit(1);
  }
  save(name, a, b);
  const d = apart(a, b, block, much);
  const told = `${name}: ${d.mean.toFixed(2)} apart, ${(d.far * 100).toFixed(2)}% far`;
  if (d.mean > mean || d.far > far) fail(told);
  else console.log(told);
  const said = complaints();
  if (said !== "") fail(`${name}: the server says ${said}`);
  return a;
}

// ---------------------------------------------------------------- rasterized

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
await same(
  "meshes",
  [
    (c) => {
      c.Clear(0x102040);
      mesh(c);
    },
  ],
  { mean: 1.5, far: 0.04 },
);

await same(
  "flat",
  [
    (c) => {
      c.Clear(0x406080);
      c.ColorFill(20, 10, 200, 100, 0xff0000, 1, 0x00ff00);
      c.DrawTriangle(10, 200, 300, 20, 280, 230, 0xffff00, 0.5);
      c.DrawTriangle(300, 20, 10, 200, 40, 30, 0x0000ff, 0.25);
      c.DrawLine(5, 5, 315, 235, 0xffffff, 3);
      c.ColorFill(0, 220, 40, 20, 0xffffff, 0.5);
    },
  ],
  { mean: 1 },
);

const video = (() => {
  const [Width, Height] = [160, 121];
  const half = [81, 61];
  const Pitch = [192, 96, 96];
  const Offset = [0, 192 * Height, 192 * Height + 96 * half[1]];
  const Bits = new Uint8Array(Offset[2] + 96 * half[1]);
  for (let y = 0; y < Height; y++)
    for (let x = 0; x < Width; x++)
      Bits[y * 192 + x] = 16 + ((x + y) * 219) / 281;
  for (let y = 0; y < half[1]; y++)
    for (let x = 0; x < half[0]; x++) {
      Bits[Offset[1] + y * 96 + x] = 40 + x * 2;
      Bits[Offset[2] + y * 96 + x] = 200 - y * 2;
    }
  return { Format: "I420", Width, Height, Bits, Offset, Pitch, Version: 1 };
})();
const picture = {
  Format: "B8G8R8A8",
  Width: 16,
  Height: 9,
  Bits: Uint32Array.from({ length: 144 }, (_, i) =>
    i % 5 === 0
      ? 0x00ffffff
      : ((0x80 << 24) | (i << 16) | ((255 - i) << 8) | ((i * 7) % 256)) >>> 0,
  ),
  Version: 1,
};
// (Large enough to be written by way of memory; and drawn twice, the second time another.)
const large = {
  Format: "B8G8R8A8",
  Width: 200,
  Height: 150,
  Bits: new Uint32Array(200 * 150).fill(0xffff00ff),
  Version: 1,
};
const stretch = (c) => {
  c.Clear(0x202020);
  c.StretchRect(video, 0, 0, 320, 240);
  c.StretchRect(large, 200, 20, 100, 75);
  c.StretchRect(picture, 30, 60, 160, 90);
};
await same(
  "pictures",
  [
    stretch,
    (c) => {
      for (let i = 0; i < large.Bits.length; i++)
        large.Bits[i] =
          (0xff000000 | ((i % 200) << 16) | Math.floor(i / 200)) >>> 0;
      large.Version++;
      video.Bits.fill(90, 0, 192 * 40);
      video.Version++;
      stretch(c);
    },
  ],
  { mean: 1.5, far: 0.03 },
);

// Onto the frame before, whose meshes still hide what's behind them.
await same(
  "onto",
  [
    (c) => {
      c.Clear(0x102040);
      mesh(c);
    },
    (c) => {
      c.SetTransform("WORLD", g.MatrixTranslation(-0.5, -0.4, 0));
      c.SetMaterial({ Diffuse: 0x40f040 });
      c.DrawIndexedPrimitive(ball);
      c.ColorFill(100, 100, 30, 30, 0xffffff, 0.5);
    },
    (c) => c.ColorFill(3, 200, 50, 30, 0xff00ff),
    () => {},
  ],
  { mean: 1.5, far: 0.04 },
);

// ---------------------------------------------------------------- traced

const balls = new g.RaytracingAccelerationStructure();
balls.Build([
  {
    From: [-1, 0, 0],
    To: [1, 0.5, 0],
    Radius: 0.3,
    Color: 0xff4040,
    Reflectivity: 0.1,
  },
  {
    From: [0, 1.2, -1],
    To: [0, 1.2, -1],
    Radius: 0.7,
    Color: 0xe0e0ff,
    Reflectivity: 0.8,
  },
  {
    From: [1.5, -0.4, 1],
    To: [1.5, -0.4, 1],
    Radius: 0.6,
    Color: 0x40ff40,
    Reflectivity: 0.2,
  },
]);
for (const SampleCount of [1, 4])
  await same(
    `rays${SampleCount}`,
    [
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
          Floor: {
            Height: -1,
            Colors: [0x303030, 0xd0d0d0],
            Reflectivity: 0.2,
          },
        });
        c.ColorFill(0, 0, 20, 20, 0xffff00);
      },
    ],
    { block: 8, mean: 6, much: 48, far: 0.08 },
  );

/** A room of triangles with everything there is in it. */
function room() {
  const all = [];
  const add = (
    p,
    u,
    v,
    {
      texture = 0,
      flags = 0,
      emission = 0,
      mirror = 0,
      group = 0,
      across = 64,
      down = 64,
    } = {},
  ) => {
    const q = p.map((x, i) => x + u[i] + v[i]);
    const neg = (a) => a.map((x) => -x);
    all.push(
      ...p,
      texture,
      ...u,
      flags,
      ...v,
      emission,
      0,
      0,
      across,
      0,
      0,
      down,
      mirror,
      group,
    );
    all.push(
      ...q,
      texture,
      ...neg(u),
      flags,
      ...neg(v),
      emission,
      across,
      down,
      0,
      down,
      across,
      0,
      mirror,
      group,
    );
  };
  const done = () => {
    const s = new g.TriangleAccelerationStructure();
    s.Build(new Float32Array(all));
    all.length = 0;
    return s;
  };
  return { add, done };
}
const textures = new g.TextureTable();
const pixels = (w, h, f) =>
  Uint32Array.from(
    { length: w * h },
    (_, i) => f(i % w, Math.floor(i / w)) >>> 0,
  );
const BRICKS = textures.Add(
  64,
  64,
  pixels(64, 64, (x, y) =>
    y % 16 < 2 || (x + (y & 16)) % 32 < 2 ? 0xff808080 : 0xffc06040,
  ),
);
const TILES = textures.Add(
  32,
  32,
  pixels(32, 32, (x, y) => ((x ^ y) & 16 ? 0xffc0c0c0 : 0xff506070)),
);
const HOLES = textures.Add(
  16,
  16,
  pixels(16, 16, (x, y) => (((x >> 2) + (y >> 2)) & 1 ? 0xff20c020 : 0)),
);
const SKY = textures.Add(
  256,
  128,
  pixels(
    256,
    128,
    (x, y) => 0xff000000 | ((40 + y) << 16) | ((80 + y) << 8) | 220,
  ),
);
const level = (() => {
  const { add, done } = room();
  add([0, 0, 0], [256, 0, 0], [0, 0, 256], {
    texture: TILES,
    mirror: 0.4,
    across: 128,
    down: 128,
  });
  add([0, 128, 0], [128, 0, 0], [0, 0, 256], { texture: BRICKS, group: 1 });
  add([128, 128, 0], [128, 0, 0], [0, 0, 256], { texture: SKY, flags: g.SKY });
  add([0, 128, 0], [256, 0, 0], [0, -128, 0], {
    texture: BRICKS,
    across: 256,
    down: 128,
  });
  add([0, 128, 0], [0, 0, 256], [0, -128, 0], {
    texture: BRICKS,
    across: 256,
    down: 128,
    group: 1,
  });
  add([256, 128, 0], [0, 0, 256], [0, -128, 0], {
    texture: BRICKS,
    across: 256,
    down: 128,
  });
  add([0, 128, 256], [256, 0, 0], [0, -128, 0], {
    texture: BRICKS,
    across: 256,
    down: 128,
  });
  return done();
})();
const things = (() => {
  const { add, done } = room();
  add([60, 70, 90], [50, 0, 0], [0, -70, 0], {
    texture: HOLES,
    flags: g.MASKED | g.ROUND,
    across: 15.9,
    down: 15.9,
  });
  add([150, 60, 60], [40, 0, 20], [0, -60, 0], {
    texture: BRICKS,
    flags: g.FUZZ,
  });
  add([200, 80, 120], [20, 0, 0], [0, -30, 0], {
    texture: TILES,
    flags: g.NO_SHADOW,
    emission: 2,
    across: 32,
    down: 32,
  });
  add([120, 60, 200], [40, 0, 0], [0, -60, 0], {
    texture: TILES,
    flags: g.NO_CAMERA,
  });
  return done();
})();
const nothing = new g.TriangleAccelerationStructure();
nothing.Build(new Float32Array(0));
const traced =
  (more = {}) =>
  (c) => {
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
        {
          Position: [60, 100, 120],
          Radius: 6,
          Color: [1.2, 1, 0.7],
          Range: 260,
        },
        {
          Position: [210, 60, 125],
          Radius: 4,
          Color: [0.2, 0.4, 1.5],
          Range: 200,
        },
      ],
      Sun: { Direction: [-0.4, -1, -0.3], Color: [0.9, 0.8, 0.6] },
      Sky: SKY,
      Exposure: 1.4,
      Time: 0,
      ...more,
    });
  };
const TRACED = { block: 8, mean: 6, much: 48, far: 0.08 };
for (const SampleCount of [1, 4])
  await same(`triangles${SampleCount}`, [traced({ SampleCount })], TRACED);
await same(
  "part",
  [
    traced({
      Things: nothing,
      Dest: { x0: 40, y0: 30, x1: 280, y1: 190 },
      SampleCount: 4,
    }),
  ],
  TRACED,
);
// The HEL has no global illumination: it's only a bit darker.
for (const SampleCount of [1, 4])
  await same(
    `bounced${SampleCount}`,
    [traced({ SampleCount, GlobalIllumination: true })],
    { block: 8, mean: 20, much: 80, far: 0.2 },
  );

// ---------------------------------------------------------------- Doom

const resources = g.loadLauncherResources(globalThis.doomWad);
const host = g.createGameHost(resources);
// Any key, New Game, the episode, the skill.
for (let i = 0; i < 4; i++) g.feedMenuKey(host, g.KEY_ENTER);
for (let i = 0; i < 40 && host.runtime === null; i++)
  g.tickHost(host, g.EMPTY_GAME_HOST_INPUT);
if (host.runtime === null) fail(`Doom doesn't start (${host.phase})`);
else {
  const palette = g
    .parsePlaypal(
      new g.LumpLookup(resources.directory).getLumpData(
        "PLAYPAL",
        globalThis.doomWad,
      ),
    )
    .slice(0, 1)
    .map((p) =>
      Uint32Array.from(
        { length: 256 },
        (_, i) =>
          (0xff000000 |
            (p[i * 3] << 16) |
            (p[i * 3 + 1] << 8) |
            p[i * 3 + 2]) >>>
          0,
      ),
    )[0];
  const scene = new g.DoomScene(host.runtime, palette);
  const [W, H] = [960, 600];
  const dest = { x0: 0, y0: 0, x1: W, y1: 504 };
  const to = surface(W, H);
  const times = [];
  let took = 0;
  let timed = 0;
  const input = (n) => ({
    ...g.EMPTY_GAME_HOST_INPUT,
    forward: n % 60 < 40,
    turnLeft: n % 90 > 60,
  });
  for (let n = 0; n < FRAMES + 3; n++) {
    g.tickHost(host, input(n));
    scene.tick();
    const context = new g.DeviceContext(W, H);
    context.Clear(0);
    scene.draw(context, dest, 1);
    const from = performance.now();
    const { GpuTime } = await HAL.Present(context, to);
    // (The first makes everything.)
    if (n === 0)
      console.log(
        `Doom's first frame: ${(performance.now() - from).toFixed(0)} ms`,
      );
    if (n < 3) continue;
    times.push(performance.now() - from);
    if (GpuTime !== null) {
      took += GpuTime;
      timed++;
    }
    if (n === 3 || n === FRAMES + 2) save(`doom${n}`, to);
  }
  times.sort((x, y) => x - y);
  const mean = times.reduce((x, y) => x + y, 0) / times.length;
  console.log(
    `Doom at ${W} x ${H}: ${mean.toFixed(2)} ms a frame (half within ${times[times.length >> 1].toFixed(2)}, all within ${times[times.length - 1].toFixed(2)}), ${timed > 0 ? `${(took / timed).toFixed(2)} ms of it the GPU's` : "the GPU doesn't say"}`,
  );
}
const said = complaints();
if (said !== "") fail(`the server says ${said}`);
HAL.Release();
console.log(failures === 0 ? "ok" : `${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
