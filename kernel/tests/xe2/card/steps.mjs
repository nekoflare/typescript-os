// What's run on the card, step by step, each with one thing more than the one
// before: when something's wrong, it's what the step has added. What rays are
// made of comes first, a piece at a time, then the pipes' and DOOM (RT)'s own
// shaders, and what they have nothing of after them. prepare.mjs makes the jobs
// of it, run.mjs runs them.
import { FACTS } from "../state/gpu.mjs";
import { apart } from "./compare.mjs";
import { g } from "./prove.mjs";
import {
  ARITHMETIC,
  MEMORY,
  REST,
  SMALLEST,
  submit,
  TEXTURES,
} from "./small.mjs";

const NUMBER = 0x600df00d;
/** MI_STORE_DATA_IMM of one word (genxml/gen80.xml), and MI_BATCH_BUFFER_END. */
const store = (address, word) => [
  0x10000002,
  address % 2 ** 32,
  Math.floor(address / 2 ** 32),
  word,
];
const END = [0x05000000, 0];

/**
 * A batch that isn't a device's: words for the first of the places, each of
 * which is memory that's there for it: its address, how much, whose, and what's
 * in it. `odds`: where the batch writes a 0 when it's done.
 */
async function raw(gpu, words, places, { kind = 0, odds } = {}) {
  const space = gpu.space(true);
  for (const [address, size, where, bytes] of places) {
    const { buffer } = await gpu.make(size, where);
    const what = { buffer, offset: 0 };
    const pat = where === "system" ? 1 : 0;
    await new Promise((resolve, reject) =>
      gpu.bind(
        space,
        [{ va: address, size, pat, write: true, what }],
        [],
        (e) => (e === null ? resolve() : reject(new Error(e))),
      ),
    );
    if (bytes !== undefined) gpu.at(address).set(bytes);
  }
  gpu.odds = odds;
  const at = gpu.at(places[0][0]);
  words.forEach((w, i) => at.writeUInt32LE(w >>> 0, i * 4));
  const queue = gpu.queue(space, kind, { instance: 0, priority: 1 });
  await new Promise((resolve, reject) =>
    gpu.run(queue, places[0][0], [], (e) =>
      e === null ? resolve() : reject(new Error(e)),
    ),
  );
}
/** Four words at an address, as if they were a pixel. */
const four = (address) => ({
  ...{ address, format: 2, width: 1, height: 1, pitch: 16, pixel: 16 },
  lay: { tiling: "LINEAR", pitch: 16, bytes: 16, width: 1, height: 1 },
});

const [BATCH, SYSTEM, VRAM] = [2 ** 32, 2 ** 32 + 2 ** 20, 2 ** 32 + 2 ** 21];
const K64 = 65536;
async function noShader(p) {
  await p.record(
    "a number",
    "nobody",
    (gpu) =>
      raw(
        gpu,
        [
          ...store(SYSTEM, NUMBER),
          ...store(SYSTEM + 12, 1),
          ...store(VRAM + 4, NUMBER + 1),
          ...END,
        ],
        [
          [BATCH, 4096, "system"],
          [SYSTEM, 4096, "system"],
          [VRAM, K64, "vram"],
        ],
      ),
    { raw: true, also: [four(SYSTEM), four(VRAM)] },
  );
  await p.record(
    "all of the state, and nothing drawn",
    "nobody",
    (gpu) => {
      const b = new g.Words(1024);
      const size = 8 * 4096;
      g.prologue(
        b,
        {
          ...{ code: VRAM, dynamic: BATCH + 4 * 4096, dynamicSize: 4096 },
          ...{ surfaces: BATCH + 5 * 4096, surfacesSize: 4096 },
          odds: SYSTEM + 4096,
        },
        g.limitsOf(FACTS),
      );
      for (const w of store(SYSTEM, NUMBER)) b.push([w]);
      g.epilogue(b, SYSTEM + 4096);
      return raw(
        gpu,
        [...b.view()],
        [
          [BATCH, size, "system"],
          [SYSTEM, 8192, "system"],
          [VRAM, K64, "vram"],
        ],
      );
    },
    { raw: true, also: [four(SYSTEM)] },
  );
}

/** Bytes that are always the same, and none like its neighbours. */
function strewn(size, seed) {
  const words = new Uint32Array(Math.ceil(size / 4));
  let h = seed;
  for (let i = 0; i < words.length; i++) {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
    words[i] = h ^ (h >>> 15);
  }
  return new Uint8Array(words.buffer, 0, size);
}
const up = (n, to) => Math.ceil(n / to) * to;
/**
 * Pictures between rows and tiles, by the copy engine alone, as the device has
 * it copy them (state/copies.ts): `way` "in" to tiles, "out" of them, or
 * "both", one after the other. Memory has something else in every byte before,
 * so that whatever's written beside the picture shows.
 */
export async function copyOf(p, format, size, part, way) {
  const [width, height] = size;
  const [x, y, w, h] = part ?? [0, 0, width, height];
  const tiles = g.layOf(width, height, format, 1);
  const rows = g.linearOf(w, h, format);
  const [ROWS, BACK, TILES] = [2 ** 33, 2 ** 34, 2 ** 35];
  const odds = SYSTEM;
  const linear = up(rows.size, 4096);
  const all = up(tiles.size, K64);
  const places = [
    [BATCH, 4096, "system"],
    [odds, 4096, "system"],
    [ROWS, linear, "system", strewn(linear, 1)],
    [BACK, linear, "system", strewn(linear, 2)],
    [TILES, all, "vram", strewn(all, 3)],
  ];
  const b = new g.Words(256);
  const [from, to, there] = [
    { lay: rows, address: ROWS, where: "system" },
    { lay: rows, address: BACK, where: "system" },
    { lay: tiles, address: TILES, where: "vram" },
  ];
  g.beginCopies(b, odds);
  if (way !== "out") g.copyTexels(b, from, [0, 0], there, [x, y], w, h);
  if (way === "both") g.betweenCopies(b, odds);
  if (way !== "in") g.copyTexels(b, there, [x, y], to, [0, 0], w, h);
  g.endCopies(b, odds);
  const ways = { in: "to tiles", out: "from tiles", both: "there and back" };
  const kind = { TILE4: "4 KiB", TILE64: "64 KiB" }[tiles.tiling];
  const what = part === null ? "all" : `${w}x${h} at ${x}, ${y}`;
  await p.record(
    `${format} ${ways[way]} of ${kind}, ${what} of ${width}x${height}`,
    "nobody",
    (gpu) => raw(gpu, [...b.view()], places, { kind: 1, odds }),
    { raw: true, copies: true },
  );
  return tiles.tiling;
}
/** For each size of a texel: a picture of several small tiles, and one of several big ones. */
const PICTURES = {
  r8unorm: [
    [300, 70],
    [500, 251],
  ],
  bgra8unorm: [
    [75, 70],
    [251, 253],
  ],
  rgba16float: [
    [75, 70],
    [253, 125],
  ],
  rgba32float: [
    [37, 70],
    [125, 61],
  ],
};
async function copies(p) {
  for (const [format, sizes] of Object.entries(PICTURES)) {
    const kinds = [];
    for (const size of sizes) {
      for (const way of ["in", "out"])
        kinds.push(await copyOf(p, format, size, null, way));
      const part = [3, 5, size[0] - 10, size[1] - 12];
      for (const way of ["in", "out", "both"])
        await copyOf(p, format, size, part, way);
      // (Within a tile; and one texel, the last.)
      await copyOf(p, format, size, [1, 2, 5, 3], "both");
      const last = size.map((n) => n - 1);
      await copyOf(p, format, size, [...last, 1, 1], "both");
    }
    if (kinds.join() !== "TILE4,TILE4,TILE64,TILE64")
      throw new Error(`${format}'s tiles are ${kinds.join()}`);
  }
  // As large as a window, and as the screen.
  for (const size of [
    [1283, 727],
    [1920, 1080],
  ])
    for (const way of ["in", "out"])
      await copyOf(p, "bgra8unorm", size, null, way);
  const o = { copies: true };
  await p.record("what a frame writes and reads", "ours", hal([flat(0)[0]]), o);
  await p.record("what windows write", "ours", windows(g.windows(), 2), o);
}

/**
 * Mesa's code first: if that's wrong too, it's the state, or the test. Then
 * ours, which waits after everything: if that's wrong, it's the compiler; and
 * then as it is: if only that's wrong, it's waits/.
 */
const EACH = ["mesa", "all", "ours"];
const OURS = ["all", "ours"];
/** Small ones; those that Mesa's compiler can't have are ours alone. */
const small = (list) => async (p) => {
  for (const { name, run, ours, ...o } of list)
    for (const by of ours ? OURS : EACH) await p.record(name, by, run, o);
};

/** The HAL's frames, one after another onto the same picture. Each is made when it's drawn: those at random are another the second time. */
const hal = (frames, check) => async (device) => {
  const d = new g.HalDevice({}, device, device);
  const to = g.surface(...frames[0]().size);
  for (const make of frames) {
    const f = make();
    const c = new g.DeviceContext(...f.size);
    f.draw(c);
    await d.Present(c, to);
  }
  await check?.(to);
};
/** What the simulated card draws is what the shaders' text says, too (../judge/): that they agree is why it's to be trusted. */
const judged = (make) => async (to) => {
  const f = make();
  const other = g.surface(...f.size);
  const c = new g.DeviceContext(...f.size);
  f.draw(c);
  await g.judgeHal().hal.Present(c, other);
  const d = apart(to.pixels, other.pixels, 8);
  if (d.mean > 0.5 || d.far > 0.02)
    throw new Error(
      `the simulated card's picture isn't the judge's: ${JSON.stringify(d)}`,
    );
};
/** The compositor's windows; more than once: then something of them has changed. */
const windows =
  (of, times = 1) =>
  async (device) => {
    let lost = null;
    const { width, height, layers } = of;
    const c = new g.GpuCompositor(
      device,
      {
        CreateScreen: (w, h) => device.CreateScreen(w, h),
        Show: (encoder, texture, _, times) =>
          submit(device, encoder, texture, times),
        Hide() {},
      },
      {
        size: () => ({ width, height }),
        lost: (why) => (lost = why),
        onFrame() {},
      },
    );
    for (let n = 0; n < times; n++) {
      c.present({ width, height, layers });
      while ((c.busy || c.waiting) && lost === null)
        await new Promise((r) => setImmediate(r));
      const front = layers.at(-1);
      for (const k of ["rect", "box"])
        front[k] = { ...front[k], x: front[k].x + 3 };
    }
    if (lost !== null) throw new Error(lost);
  };

/** Those of scenes.ts and random-frames.ts that have no rays; `n`: how many made at random. */
const flat = (n) => {
  const all = [() => g.frames()[0]];
  for (let i = 1; i <= n; i++) all.push(() => g.randomFrames(i).frames[0]);
  return all;
};
const plain = () => {
  // A window or two without glass.
  const layer = (box, f, more) => g.layer(box, f, more);
  return {
    ...{ width: 56, height: 40 },
    layers: [
      layer([0, 0, 56, 40], (x, y) => ((x * 4) << 16) | (y * 6), {
        opaque: true,
      }),
      layer([8, 6, 30, 20], (x, y) => (0x80 << 24) | (x << 17) | (y << 10)),
    ],
  };
};
/** Shapes that are drawn onto the picture before. */
const onto = {
  name: "onto what's there",
  size: [40, 30],
  draw(c) {
    c.ColorFill(10, 10, 12, 9, 0xffffff, 0.5);
    c.DrawLine(2, 27, 38, 2, 0x20ff20, 2);
  },
};
const EDGES = { edges: 0.03 };
const drawn = async (p, by) => {
  await p.record("windows without glass", by, windows(plain()), EDGES);
  await p.record("windows", by, windows(g.windows(), 2), EDGES);
};
async function compositor(p) {
  for (const by of OURS) await drawn(p, by);
}
/** `n`: so many of those at random, too. */
const shapes = (makers, n) => async (p) => {
  for (const f of flat(n))
    for (const by of makers)
      await p.record(f().name, by, hal([f], judged(f)), EDGES);
  for (const by of makers)
    await p.record("onto what's there", by, hal([flat(0)[0], () => onto]), {
      ...EDGES,
    });
};
/** `which` of scenes.ts' frames have rays: 1 and 2 to capsules, 3 and 4 to triangles, with one sample and with four. */
const rays = (which, makers) => async (p) => {
  for (const n of which)
    for (const [i, by] of makers.entries()) {
      const f = () => g.frames()[n];
      // (The second time it's held against the first's.)
      await p.record(f().name, by, hal([f], i === 0 ? judged(f) : null), {
        ...{ ...EDGES, quick: true, mixed: true },
      });
    }
};
const [CAPSULES, TRIANGLES] = [
  [1, 2],
  [3, 4],
];

/** One a few times as large: it's drawn for a picture of its own size, all of it larger. */
const larger = (f, by) => () => ({
  ...{ name: f().name, size: f().size.map((x) => x * by) },
  draw(c) {
    const wide = new Proxy(c, {
      get(o, k) {
        const v = o[k];
        if (typeof v !== "function") return v;
        const boxes = { ColorFill: 4, DrawTriangle: 6, DrawLine: 4 }[k];
        const from = k === "StretchRect" ? 1 : 0;
        const n = k === "StretchRect" ? 4 : (boxes ?? 0);
        return (...a) =>
          v.apply(
            o,
            a.map((x, i) => (i >= from && i < from + n ? x * by : x)),
          );
      },
    });
    f().draw(wide);
  },
});
/** Some of those, beside what the software rasterizer draws. */
async function pictures(p) {
  for (const [name, f] of [
    ["shapes, video and a mesh", flat(0)[0]],
    ["another", flat(2)[2]],
  ]) {
    const large = larger(f, 4);
    const { size } = large();
    const hel = g.surface(...size);
    const c = new g.DeviceContext(...size);
    large().draw(c);
    await new g.HelDevice().Present(c, hel);
    let mine = null;
    const jobs = await p.record(
      name,
      "ours",
      hal([large], (to) => (mine = to)),
      { ...EDGES, quick: true },
    );
    // (Edges are smoothed, and video is scaled in another way: so far apart are they without the card, too.)
    const d = apart(mine.pixels, hel.pixels);
    p.beside(jobs.at(-1), hel, { mean: d.mean + 0.5, far: d.far + 0.02 });
    console.log(
      `  ${name}: the simulated card's and the HEL's are ${d.mean.toFixed(2)} of 255 apart, ${(d.far * 100).toFixed(1)}% far`,
    );
  }
}

/** Every shader's time (timing.mjs), ours beside Mesa's. */
async function times(p) {
  const o = { ...EDGES, quick: true, mixed: true, timed: true };
  // (The steps before have them untimed, by the same names.)
  const all = [
    ["shapes, video and a mesh", hal([larger(flat(0)[0], 4)])],
    // (Made anew each time: drawing moves one.)
    ["windows", (device) => windows(g.windows())(device)],
    ...[...CAPSULES, ...TRIANGLES].map((n) => [
      g.frames()[n].name,
      hal([() => g.frames()[n]]),
    ]),
  ];
  for (const [name, draw] of all)
    for (const by of ["ours", "mesa"])
      await p.record(`${name}, timed`, by, draw, { ...o, like: name });
}

/** `wrong`: what's likely if a step's the first that's wrong; for whoever has to look. */
export const STEPS = [
  {
    ...{ name: "no shader at all", make: noShader },
    wrong: "the way in (card.c), or state/context.ts",
  },
  {
    ...{ name: "copies to tiles and back", make: copies },
    wrong: "state/copies.ts, or how tiles lie (layOf() in state/surfaces.ts)",
  },
  {
    ...{ name: "the smallest shaders", make: small(SMALLEST) },
    wrong: "payloads, or state/pipeline.ts",
  },
  {
    ...{ name: "the desktop's windows", make: compositor },
    wrong:
      "tiles, most likely: linear, TypeScriptOS has drawn these on the card",
  },
  {
    ...{ name: "arithmetic, branches and loops", make: small(ARITHMETIC) },
    wrong: "encode/ or select/",
  },
  {
    ...{ name: "buffers, scratch memory, vertices", make: small(MEMORY) },
    wrong: "messages/, or state/surfaces.ts",
  },
  {
    ...{ name: "targets and textures as rays have them" },
    ...{ make: small(TEXTURES), wrong: "messages/, or state/surfaces.ts" },
  },
  {
    ...{ name: "shapes, video and meshes", make: shapes(OURS, 3) },
    wrong: "hal.ts' shaders",
  },
  {
    ...{ name: "the pipes' rays", make: rays(CAPSULES, OURS) },
    wrong: "hal-rays.ts' shaders: loops that go by a buffer",
  },
  {
    ...{ name: "DOOM (RT)'s rays", make: rays(TRIANGLES, OURS) },
    wrong: "the shader of hal-triangles.ts that's named first",
  },
  {
    ...{ name: "other formats; how exact the math unit is" },
    ...{ make: small(REST), wrong: "messages/; or numbers a bit too far off" },
  },
  {
    name: "Mesa's code for our shaders",
    async make(p) {
      await drawn(p, "mesa");
      await shapes(["mesa"], 0)(p);
      await rays([...CAPSULES, ...TRIANGLES], ["mesa"])(p);
    },
    wrong: "how the tests tell the state of Mesa's code (state/mesa.mjs)",
  },
  {
    ...{ name: "pictures beside the software rasterizer's", make: pictures },
    wrong: "something that only shows in larger ones",
  },
  {
    ...{ name: "how long each shader takes", make: times },
    wrong: "timing.mjs: what's timed was right before",
  },
].map((s, i) => ({ n: i + 1, ...s }));
