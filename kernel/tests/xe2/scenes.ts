// What the desktop's shaders are given when it draws: buffers and textures as
// the compositor, the HAL and its triangles' rays make them for a small
// picture. All of it comes from them: they draw a few frames on a GPU that
// works by the judge (judge/device.ts), which notes what each draw's shaders
// saw; so textures that shaders draw are what they'd be, too.
import { GpuCompositor } from "../../src/compositor/gpu";
import type { Surface } from "../../src/fb";
import { DeviceContext } from "../../src/gfx/context";
import type { Mesh } from "../../src/gfx/context";
import type { Device } from "../../src/gfx/device";
import type {
  GPUDevice,
  GPUTexture,
  Presenter,
  Readback,
} from "../../src/gfx/gpu";
import { HalDevice } from "../../src/gfx/hal";
import {
  MatrixLookAtRH,
  MatrixPerspectiveFovRH,
  MatrixRotationAxis,
} from "../../src/gfx/math";
import { RaytracingAccelerationStructure } from "../../src/gfx/rays";
import {
  FUZZ,
  LIQUID,
  MASKED,
  NO_CAMERA,
  NO_SHADOW,
  ROUND,
  SKY,
  TextureTable,
  TriangleAccelerationStructure,
} from "../../src/gfx/triangles";
import type { SceneLayer } from "../../src/scene";
import { JudgeDevice } from "./judge/device";
import type { Drawn, Fragment } from "./judge/device";
import { randomFrames } from "./random-frames";
import type { Shader } from "./shaders";
import type { Given, World } from "./world";
import { rays } from "./yardstick/corpus";

export type Scene = {
  /** Which draw it is of, for people. */
  name: string;
  /** The entry points it was drawn with, both. */
  vertex: string;
  fragment: string;
  world: World;
  /**
   * Lanes, 16 to a thread. A fragment shader's are pixels of one triangle, in
   * squares of two by two; null: that one isn't covered.
   */
  given: (Given | null)[];
};

/** Numbers from 0 to 1, always the same for a seed. */
export function numbers(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

// ---------------------------------------------------------------- what's drawn

export type Frame = {
  name: string;
  size: [number, number];
  draw(c: DeviceContext): void;
};

/** A cube, whose corners have normals of their own on each side. */
export function cube(): Mesh {
  const vertices: number[] = [];
  const indices: number[] = [];
  for (let axis = 0; axis < 3; axis++)
    for (const side of [-1, 1]) {
      const n = [0, 0, 0];
      n[axis] = side;
      const first = vertices.length / 6;
      for (const [p, q] of [
        [-1, -1],
        [side, -side],
        [1, 1],
        [-side, side],
      ]) {
        const at = [0, 0, 0];
        at[axis] = side;
        at[(axis + 1) % 3] = p;
        at[(axis + 2) % 3] = q;
        vertices.push(...at, ...n);
      }
      indices.push(...[0, 1, 2, 0, 2, 3].map((i) => first + i));
    }
  return {
    VertexBuffer: new Float32Array(vertices),
    IndexBuffer: new Uint32Array(indices),
  };
}

export const pixels = (
  w: number,
  h: number,
  f: (x: number, y: number) => number,
) => Uint32Array.from({ length: w * h }, (_, i) => f(i % w, Math.floor(i / w)));

function meshes(): Frame {
  const mesh = cube();
  const [Width, Height] = [10, 7];
  const video = {
    Format: "I420" as const,
    ...{ Width, Height, Version: 1 },
    Bits: Uint8Array.from({ length: 118 }, (_, i) =>
      i < 70 ? 16 + ((i * 37) % 219) : 60 + ((i * 53) % 150),
    ),
    ...{ Offset: [0, 70, 94], Pitch: [10, 6, 6] },
  };
  const picture = {
    Format: "B8G8R8A8" as const,
    ...{ Width: 6, Height: 5, Version: 1 },
    Bits: pixels(
      6,
      5,
      (x, y) =>
        (((x + y) % 3) * 0x55000000 + x * 0x2a0000 + y * 0x3000 + 0x7f) >>> 0,
    ),
  };
  return {
    name: "meshes",
    size: [40, 30],
    draw(c) {
      c.Clear(0x102040);
      c.SetLight({ Direction: [-1, -1, -1], Ambient: 0.2 });
      c.SetTransform("WORLD", MatrixRotationAxis([0.3, 1, 0], 0.6));
      c.SetMaterial({ Diffuse: 0x30a0f0, Specular: 0.8, Power: 6 });
      c.DrawIndexedPrimitive(mesh);
      c.ColorFill(2, 1, 20, 10, 0xff0000, 0.75, 0x00ff00);
      c.DrawTriangle(1, 28, 38, 3, 35, 29, 0xffff00, 0.5);
      c.StretchRect(video, 20, 0, 19, 13);
      c.StretchRect(picture, 3, 15, 15, 12);
    },
  };
}

function capsules(SampleCount: 1 | 4): Frame {
  const Scene = new RaytracingAccelerationStructure();
  Scene.Build([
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
  return {
    name: `rays${SampleCount}`,
    size: [24, 18],
    draw(c) {
      c.Clear(0);
      c.SetLight({ Direction: [-1, -2, -1], Ambient: 0.3 });
      c.SetTransform(
        "VIEW",
        MatrixLookAtRH([1, 1.5, 5], [0, 0.3, 0], [0, 1, 0]),
      );
      c.DispatchRays({
        ...{ Scene, SampleCount },
        Sky: [0x4070c0, 0xc0d8f0],
        Floor: { Height: -1, Colors: [0x303030, 0xd0d0d0], Reflectivity: 0.2 },
      });
    },
  };
}

export type Side = {
  flags?: number;
  emission?: number;
  mirror?: number;
  group?: number;
  across?: number;
  down?: number;
};
/** Boxes' sides, two triangles each. */
export function sides(
  all: [number, number[], number[], number[], Side?][],
): TriangleAccelerationStructure {
  const list: number[] = [];
  for (const [texture, p, u, v, more = {}] of all) {
    const {
      flags = 0,
      emission = 0,
      mirror = 0,
      group = 0,
      across = 64,
      down = 64,
    } = more;
    const q = p.map((x, i) => x + u[i] + v[i]);
    const less = (a: number[]): number[] => a.map((x) => -x);
    list.push(...p, texture, ...u, flags, ...v, emission);
    list.push(0, 0, across, 0, 0, down, mirror, group);
    list.push(...q, texture, ...less(u), flags, ...less(v), emission);
    list.push(across, down, 0, down, across, 0, mirror, group);
  }
  const s = new TriangleAccelerationStructure();
  s.Build(new Float32Array(list));
  return s;
}

/** A room with everything there is in it: as tests/virgl/gfxtest.mjs has one. */
function room(SampleCount: 1 | 4): Frame {
  const Textures = new TextureTable();
  const add = (
    w: number,
    h: number,
    f: (x: number, y: number) => number,
  ): number =>
    Textures.Add(
      w,
      h,
      pixels(w, h, (x, y) => f(x, y) >>> 0),
    );
  const BRICKS = add(32, 32, (x, y) =>
    y % 16 < 2 || (x + (y & 16)) % 32 < 2 ? 0xff808080 : 0xffc06040,
  );
  const TILES = add(32, 32, (x, y) => ((x ^ y) & 16 ? 0xffc0c0c0 : 0xff506070));
  const HOLES = add(16, 16, (x, y) =>
    ((x >> 2) + (y >> 2)) & 1 ? 0xff20c020 : 0,
  );
  const ABOVE = add(
    64,
    128,
    (_, y) => 0xff000000 | ((40 + y) << 16) | ((80 + y) << 8) | 220,
  );
  const wide: Side = { across: 256, down: 128 };
  const Level = sides([
    [
      TILES,
      [0, 0, 0],
      [256, 0, 0],
      [0, 0, 256],
      { mirror: 0.4, across: 128, down: 128 },
    ],
    [BRICKS, [0, 128, 0], [128, 0, 0], [0, 0, 256], { group: 1 }],
    [ABOVE, [128, 128, 0], [128, 0, 0], [0, 0, 256], { flags: SKY }],
    [BRICKS, [0, 128, 0], [256, 0, 0], [0, -128, 0], { ...wide, mirror: 0.12 }],
    [BRICKS, [0, 128, 0], [0, 0, 256], [0, -128, 0], { ...wide, group: 1 }],
    [BRICKS, [256, 128, 0], [0, 0, 256], [0, -128, 0], wide],
    [BRICKS, [0, 128, 256], [256, 0, 0], [0, -128, 0], wide],
  ]);
  const Things = sides([
    [
      HOLES,
      [60, 70, 90],
      [50, 0, 0],
      [0, -70, 0],
      { flags: MASKED | ROUND, across: 15.9, down: 15.9 },
    ],
    [BRICKS, [150, 60, 60], [40, 0, 20], [0, -60, 0], { flags: FUZZ }],
    [
      TILES,
      [200, 80, 120],
      [20, 0, 0],
      [0, -30, 0],
      { flags: NO_SHADOW, emission: 2, across: 32, down: 32 },
    ],
    [TILES, [120, 60, 200], [40, 0, 0], [0, -60, 0], { flags: NO_CAMERA }],
    [
      TILES,
      [90, 2, 100],
      [70, 0, 0],
      [0, 0, 70],
      { flags: LIQUID, mirror: 0.5 },
    ],
  ]);
  return {
    name: `triangles${SampleCount}`,
    size: [28, 20],
    draw(c) {
      c.Clear(0);
      c.SetTransform(
        "VIEW",
        MatrixLookAtRH([128, 60, 240], [120, 50, 0], [0, 1, 0]),
      );
      c.SetTransform(
        "PROJECTION",
        MatrixPerspectiveFovRH(1.2, c.Width / c.Height, 1),
      );
      c.DispatchTriangleRays({
        ...{ Level, Things, Textures, SampleCount },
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
        ...{ Sky: ABOVE, Exposure: 1.4, Time: 0.37 },
        // (The HEL has none; both are drawn here, one after the other.)
        GlobalIllumination: true,
        Dest: { x0: 2, y0: 1, x1: 28, y1: 20 },
      });
    },
  };
}

/** The frames the HAL draws, each on a picture of its own. */
export const frames = (): Frame[] => [
  meshes(),
  capsules(1),
  capsules(4),
  room(1),
  room(4),
];

export const surface = (width: number, height: number): Surface =>
  ({
    width,
    height,
    pixels: new Uint32Array(width * height),
  }) as unknown as Surface;

/** A frame drawn by any device, onto a picture. */
export async function drawnBy(device: Device, f: Frame): Promise<Surface> {
  const to = surface(...f.size);
  const c = new DeviceContext(...f.size);
  f.draw(c);
  await device.Present(c, to);
  return to;
}

/** The HAL on the judge's GPU; its pixels are put where they belong. */
export function judgeHal(): { hal: HalDevice; gpu: JudgeDevice } {
  const gpu = new JudgeDevice();
  const readback: Readback = {
    // (What it gives back is there at once: nobody has to wait to see what was drawn.)
    Submit(_, texture, __, to) {
      gpu.submit();
      to.set(gpu.pixels(texture));
      return Promise.resolve(null);
    },
  };
  const hal = new HalDevice(
    { Id: "judge" } as never,
    gpu as unknown as GPUDevice,
    readback,
  );
  // (It would load these itself, and nothing be drawn before they're there.)
  const device = gpu as unknown as GPUDevice;
  Object.assign(hal, rays(hal, device, device));
  return { hal, gpu };
}

/** Windows' layers, one over the other. */
export type Layers = { width: number; height: number; layers: SceneLayer[] };
export const layer = (
  [x, y, w, h]: number[],
  f: (x: number, y: number) => number,
  more: Partial<SceneLayer> = {},
): SceneLayer => {
  const s = surface(w, h);
  s.pixels.set(pixels(w, h, (px, py) => f(px, py) >>> 0));
  const rect = { x, y, w, h };
  return {
    ...{ key: {}, surface: s, rect, box: rect, damage: [] },
    ...{ opaque: false, glass: null, opacity: 1, motion: null },
    ...more,
  };
};

/** Those by the compositor on the judge's GPU; and what's on the screen then. */
export function composited(of: Layers = windows()): {
  gpu: JudgeDevice;
  screen: Uint32Array;
} {
  const gpu = new JudgeDevice();
  const { width, height } = of;
  let screen: Uint32Array = new Uint32Array(0);
  const presenter: Presenter = {
    CreateScreen: (w, h): GPUTexture =>
      gpu.createTexture({ size: [w, h], format: "bgra8unorm" }),
    Show(_, texture) {
      gpu.submit();
      screen = gpu.pixels(texture);
      return Promise.resolve(null);
    },
    Hide() {},
  };
  const c = new GpuCompositor(gpu as unknown as GPUDevice, presenter, {
    size: () => ({ width, height }),
    lost(why) {
      throw new Error(why);
    },
  });
  c.present(of);
  return { gpu, screen };
}

/** Windows over each other, with all that the compositor has for them. */
export function windows(): Layers {
  const random = numbers(7);
  const glass = {
    ...{ color: 0x74b8fc, alpha: 0.3, afterglow: 0.3 },
    ...{ blur: 3, saturation: 0.6, streaks: 0.4, radius: 4 },
  };
  // A frame and what's in it: transparent around, and premultiplied.
  const framed = (w: number, h: number) => (x: number, y: number) =>
    x < 6 || y < 8 || x >= w - 6 || y >= h - 6
      ? (Math.floor(random() * 60) << 24) >>> 0
      : 0xff000000 | ((x * 9) << 16) | ((y * 11) << 8) | 0x40;
  const box = (x: number, y: number, w: number, h: number) => ({
    ...{ x: x + 2, y: y + 2 },
    ...{ w: w - 4, h: h - 4 },
  });
  return {
    ...{ width: 56, height: 40 },
    layers: [
      layer(
        [0, 0, 56, 40],
        (x, y) =>
          ((x * 4) << 16) |
          ((y * 6) << 8) |
          (((x >> 2) ^ (y >> 2)) & 1 ? 0xc0 : 0x20),
        { opaque: true },
      ),
      layer([4, 3, 30, 26], framed(30, 26), { glass, box: box(4, 3, 30, 26) }),
      layer([20, 10, 32, 26], framed(32, 26), {
        glass: { ...glass, blur: 9, color: 0x203040 },
        box: box(20, 10, 32, 26),
        opacity: 0.8,
        motion: { scale: 0.45, tilt: 25 },
      }),
      layer([30, 2, 22, 14], framed(22, 14), {
        opacity: 0.7,
        motion: { scale: 1.3 },
      }),
      layer([2, 26, 20, 12], framed(20, 12), {
        glass: { ...glass, blur: 0.5 },
        box: box(2, 26, 20, 12),
      }),
      layer([2, 14, 26, 20], framed(26, 20), { motion: { scale: 0.4, x: -4 } }),
    ],
  };
}

// ---------------------------------------------------------------- what's given

type Draw = { of: string; drawn: Drawn };
const known = new Map<number, Draw[]>();
/** Every draw there is, in the order they were drawn; made once. 0: of the frames above, else of the nth of those made at random. */
function draws(nth: number): Draw[] {
  const made = known.get(nth);
  if (made !== undefined) return made;
  const all: Draw[] = [];
  const more = nth === 0 ? null : randomFrames(nth);
  for (const f of more?.frames ?? frames()) {
    const { hal, gpu } = judgeHal();
    // (All of it is done before the promise is given.)
    void drawnBy(hal, f);
    if (gpu.drawn.length === 0) throw new Error(`${f.name}: nothing's drawn`);
    for (const drawn of gpu.drawn) all.push({ of: f.name, drawn });
  }
  for (const drawn of composited(more?.windows).gpu.drawn)
    all.push({ of: `windows${nth || ""}`, drawn });
  known.set(nth, all);
  return all;
}

/** Pixels in squares of two by two, four of them to a thread; in the hardware's order. */
function squares(
  list: Fragment[],
  random: () => number,
  threads: number,
): (Given | null)[] {
  const by = new Map<string, (Given | null)[]>();
  const alive = new Set<string>();
  for (const { x, y, given, alive: lives } of list) {
    const at = `${x >> 1} ${y >> 1}`;
    let four = by.get(at);
    if (four === undefined) by.set(at, (four = [null, null, null, null]));
    four[(y & 1) * 2 + (x & 1)] = given;
    if (lives) alive.add(at);
  }
  // Those that something came of first, but not only those.
  const some = [...by].map(([at, four]) => ({
    four,
    turn: random() + (alive.has(at) ? 0 : 0.7),
  }));
  some.sort((a, b) => a.turn - b.turn);
  const out = some.slice(0, threads * 4).flatMap((s) => s.four);
  while (out.length % 16 !== 0) out.push(null);
  return out;
}

/** Some for a shader, always the same for a seed: of up to `most` draws, up to `threads` of each. `frames`: 0, or which of those at random (random-frames.ts); in these it may be that nothing is drawn with it. */
export function scenes(
  shader: Shader,
  seed = 1,
  { most = 6, threads = 2, frames = 0 } = {},
): Scene[] {
  const random = numbers(seed);
  const { source, stage, entryPoint, samples } = shader;
  const mine = draws(frames).filter(
    ({ drawn: d }) =>
      d.source === source &&
      d[stage] === entryPoint &&
      (stage === "vertex" || d.samples === samples),
  );
  // (The HAL has a pipeline that it never draws with: faint reflections are
  // only looked for apart where a pixel has several samples. It would have
  // what gather has, and lamplight's pixels, on the same half of a chessboard.)
  if (mine.length === 0 && entryPoint === "faint_mirror") {
    const like = (name: string) =>
      draws(frames).find(
        ({ drawn: d }) => d.source === source && d.fragment === name,
      );
    const [half, whole] = [like("lamplight"), like("gather")];
    // (One at random may have no bounced light.)
    if (half !== undefined && whole !== undefined) {
      const { triangles } = half.drawn;
      const drawn = { ...whole.drawn, triangles, fragment: entryPoint };
      mine.push({ of: whole.of, drawn });
    }
  }
  const out: Scene[] = [];
  for (const { of, drawn } of mine) {
    const { world, vertices, triangles, vertex, fragment } = drawn;
    const about = { name: of, vertex, fragment, world };
    if (stage === "vertex") {
      const list: (Given | null)[] = vertices
        .map((given) => ({ given, turn: random() }))
        .sort((a, b) => a.turn - b.turn)
        .slice(0, threads * 16)
        .map((v) => v.given);
      while (list.length % 16 !== 0) list.push(null);
      out.push({ ...about, given: list });
      continue;
    }
    // (The bigger a triangle, the more often it's its turn.)
    const list = triangles
      .map((t) => ({ t, turn: random() / Math.sqrt(t.length) }))
      .sort((a, b) => a.turn - b.turn)
      .slice(0, 4);
    for (const { t } of list)
      out.push({ ...about, given: squares(t, random, threads) });
  }
  if (out.length === 0 && frames === 0)
    throw new Error(`nothing is drawn with ${shader.name} (${samples})`);
  return out
    .map((s) => ({ s, turn: random() }))
    .sort((a, b) => a.turn - b.turn)
    .slice(0, most)
    .map((x) => x.s);
}
