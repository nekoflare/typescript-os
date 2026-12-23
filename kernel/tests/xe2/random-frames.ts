// Frames at random, besides scenes.ts's own: textures of any size, which are
// tiled, the eye close to things and in the middle of them, none or many
// lamps, one below the horizon or black, one or no reflections, windows of
// all kinds. What a shader does with that is what the judge says: nothing
// here says what's right.
import type { DeviceContext } from "../../src/gfx/context";
import type { Vector3 } from "../../src/gfx/math";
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
} from "../../src/gfx/triangles";
import type { SceneLayer } from "../../src/scene";
import { cube, layer, numbers, pixels, sides } from "./scenes";
import type { Frame, Layers, Side } from "./scenes";

class Dice {
  private readonly next: () => number;
  constructor(seed: number) {
    this.next = numbers(seed * 7907);
  }
  from(a: number, b: number): number {
    return a + this.next() * (b - a);
  }
  /** From a to b, both of them too. */
  whole(a: number, b: number): number {
    return Math.floor(this.from(a, b + 1));
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  one<T>(of: readonly T[]): T {
    return of[this.whole(0, of.length - 1)];
  }
  vector(a: number, b: number): Vector3 {
    return [this.from(a, b), this.from(a, b), this.from(a, b)];
  }
  color(): number {
    return this.whole(0, 0xffffff);
  }
}

function meshes(d: Dice): Frame {
  const mesh = cube();
  const [Width, Height] = [d.whole(2, 13), d.whole(2, 11)];
  const [w, h] = [(Width + 1) >> 1, (Height + 1) >> 1];
  const size = Width * Height;
  const video = {
    Format: "I420" as const,
    ...{ Width, Height, Version: 1 },
    Bits: Uint8Array.from({ length: size + 2 * w * h }, () => d.whole(0, 255)),
    ...{ Offset: [0, size, size + w * h], Pitch: [Width, w, w] },
  };
  const [across, down] = [d.whole(1, 9), d.whole(1, 9)];
  const picture = {
    Format: "B8G8R8A8" as const,
    ...{ Width: across, Height: down, Version: 1 },
    Bits: pixels(across, down, () => d.whole(0, 0xffffffff)),
  };
  const place = () =>
    [d.from(-6, 25), d.from(-6, 18), d.from(3, 25), d.from(3, 20)] as const;
  return {
    name: "meshes",
    size: [40, 30],
    draw(c) {
      c.Clear(d.color());
      c.SetLight({ Direction: d.vector(-1, 1), Ambient: d.from(0, 0.6) });
      c.SetTransform(
        "VIEW",
        MatrixLookAtRH(d.vector(2, 4), [0, 0, 0], [0, 1, 0]),
      );
      c.SetTransform(
        "WORLD",
        MatrixRotationAxis(d.vector(0.1, 1), d.from(0, 6)),
      );
      c.SetMaterial({
        Diffuse: d.color(),
        Specular: d.from(0, 1),
        Power: d.from(1, 90),
      });
      c.DrawIndexedPrimitive(mesh);
      c.StretchRect(video, ...place());
      c.ColorFill(...place(), d.color(), d.from(0, 1), d.color());
      c.StretchRect(picture, ...place());
    },
  };
}

function capsules(d: Dice, SampleCount: 1 | 4): Frame {
  const Scene = new RaytracingAccelerationStructure();
  const count = d.one([0, 1, 5, 14]);
  Scene.Build(
    Array.from({ length: count }, () => {
      const From = d.vector(-2, 2);
      const way = d.vector(-1.5, 1.5);
      const To: Vector3 = d.chance(0.4)
        ? From
        : [From[0] + way[0], From[1] + way[1], From[2] + way[2]];
      return {
        ...{ From, To, Radius: d.from(0.1, 0.8), Color: d.color() },
        Reflectivity: d.one([0, 0.1, 0.45, 0.8, 1]),
      };
    }),
  );
  const floor = d.chance(0.6);
  return {
    name: `rays${SampleCount}`,
    size: [24, 18],
    draw(c) {
      c.Clear(0);
      c.SetLight({ Direction: d.vector(-1, 1), Ambient: d.from(0, 0.5) });
      c.SetTransform(
        "VIEW",
        // (Now and then from in there.)
        MatrixLookAtRH(
          d.chance(0.3) ? d.vector(-1, 1) : [d.from(-3, 3), d.from(-1, 3), 5],
          d.vector(-0.5, 0.5),
          [0, 1, 0],
        ),
      );
      c.DispatchRays({
        ...{ Scene, SampleCount, MaxTraceRecursionDepth: d.whole(0, 4) },
        Sky: [d.color(), d.color()],
        ...(floor
          ? {
              Floor: {
                ...{ Height: d.from(-2, -0.5), Reflectivity: d.one([0, 0.4]) },
                Colors: [d.color(), d.color()] as [number, number],
              },
            }
          : {}),
      });
    },
  };
}

/** A room of other sizes and textures, and things in it. */
function room(d: Dice, SampleCount: 1 | 4): Frame {
  const Textures = new TextureTable();
  const add = (holes: boolean): number => {
    const size = () => d.one([1, 3, 8, 16, 24, 41, 47, 64]);
    const [w, h] = [size(), size()];
    const [a, b, by] = [d.color(), d.color(), d.whole(1, 7)];
    return Textures.Add(
      w,
      h,
      pixels(w, h, (x, y) => {
        const odd = (((x / by) | 0) + ((y / by) | 0)) & 1;
        const color = (odd ? a : b) ^ (((x * 5) & 31) << 8) ^ ((y * 3) & 31);
        return ((holes && odd ? 0 : 0xff000000) | color) >>> 0;
      }),
    );
  };
  const walls = [add(false), add(false), add(false)];
  const holes = add(true);
  const sky = add(false);
  const side = (): Side => ({
    mirror: d.one([0, 0, 0, 0.1, 0.18, 0.5, 1]),
    group: d.whole(0, 5),
    emission: d.one([0, 0, 0, 0.7]),
    across: d.from(5, 300),
    down: d.from(5, 300),
    flags: d.one([0, 0, 0, 0, SKY, LIQUID, NO_SHADOW]),
  });
  const wall = () => d.one(walls);
  const Level = sides([
    [wall(), [0, 0, 0], [256, 0, 0], [0, 0, 256], side()],
    [
      wall(),
      [0, 128, 0],
      [256, 0, 0],
      [0, 0, 256],
      { ...side(), flags: d.one([0, SKY]) },
    ],
    [wall(), [0, 128, 0], [256, 0, 0], [0, -128, 0], side()],
    [wall(), [0, 128, 0], [0, 0, 256], [0, -128, 0], side()],
    // (Two may be missing: there's nothing there, then.)
    ...(d.chance(0.6)
      ? ([
          [wall(), [256, 128, 0], [0, 0, 256], [0, -128, 0], side()],
          [wall(), [0, 128, 256], [256, 0, 0], [0, -128, 0], side()],
        ] as Parameters<typeof sides>[0])
      : []),
  ]);
  const kinds = [0, MASKED, MASKED | ROUND, FUZZ, FUZZ | MASKED, ROUND];
  kinds.push(NO_SHADOW, NO_CAMERA, NO_CAMERA | MASKED, LIQUID);
  const Things = sides(
    Array.from({ length: d.one([0, 3, 12]) }, () => {
      const flags = d.one(kinds);
      return [
        (flags & MASKED) !== 0 ? holes : wall(),
        [d.from(20, 200), d.from(20, 110), d.from(20, 200)],
        [...d.vector(-60, 60)],
        [...d.vector(-60, 60)],
        { ...side(), flags },
      ];
    }),
  );
  const Lights = Array.from({ length: d.one([0, 1, 3, 34, 130]) }, () => ({
    Position: [d.from(5, 250), d.from(5, 120), d.from(5, 250)] as Vector3,
    Radius: d.from(0, 9),
    Color: d.vector(0, 1.5),
    Range: d.from(20, 200),
  }));
  const eye: Vector3 = [d.from(5, 250), d.from(5, 120), d.from(5, 250)];
  const [x0, y0] = [d.from(-6, 6), d.from(-6, 6)];
  const Dest = {
    ...{ x0, y0 },
    ...{ x1: x0 + d.from(12, 26), y1: y0 + d.from(10, 20) },
  };
  return {
    name: `triangles${SampleCount}`,
    size: [28, 20],
    draw(c: DeviceContext) {
      c.Clear(0);
      c.SetTransform(
        "VIEW",
        MatrixLookAtRH(
          eye,
          [d.from(0, 256), d.from(0, 128), d.from(0, 256)],
          [0, 1, 0],
        ),
      );
      c.SetTransform(
        "PROJECTION",
        MatrixPerspectiveFovRH(d.from(0.6, 1.9), c.Width / c.Height, 1),
      );
      c.DispatchTriangleRays({
        ...{ Level, Things, Textures, SampleCount, Lights, Dest },
        Ambient: Float32Array.from({ length: 6 }, () => d.from(0, 0.4)),
        Sun: {
          Direction: d.vector(-1, 1),
          Color: d.chance(0.6) ? d.vector(0, 1) : [0, 0, 0],
        },
        ...{ Sky: sky, Exposure: d.from(0.3, 2), Time: d.from(0, 100) },
        MaxTraceRecursionDepth: d.one([0, 1, 2, 2, 3]),
        GlobalIllumination: d.chance(0.7),
      });
    },
  };
}

function windows(d: Dice): Layers {
  const [width, height] = [d.whole(20, 60), d.whole(16, 44)];
  const layers: SceneLayer[] = [
    layer([0, 0, width, height], () => d.color(), { opaque: true }),
  ];
  for (let n = d.whole(1, 5); n > 0; n--) {
    const [x, y] = [d.whole(-9, width - 5), d.whole(-9, height - 5)];
    const [w, h] = [d.whole(6, 40), d.whole(6, 30)];
    const thick = d.whole(0, 2);
    layers.push(
      layer(
        [x, y, w, h],
        (px, py) =>
          px < 5 || py < 5 || px > w - 5
            ? d.whole(0, 90) * 0x1000000
            : 0xff000000 | d.color(),
        {
          box: {
            ...{ x: x + thick, y: y + thick },
            ...{ w: w - thick * 2, h: h - thick * 2 },
          },
          opacity: d.chance(0.5) ? 1 : d.from(0, 1),
          glass: d.chance(0.6)
            ? {
                ...{ color: d.color(), alpha: d.from(0, 0.6) },
                ...{ afterglow: d.from(0, 0.4), blur: d.one([0, 0.4, 2, 7]) },
                ...{ saturation: d.from(0, 1), streaks: d.one([0, 0.5]) },
                radius: d.one([0, 2, 6]),
              }
            : null,
          motion: d.chance(0.4)
            ? {
                ...{ scale: d.from(0.2, 1.6), tilt: d.one([0, 20, -50]) },
                ...{ x: d.from(-5, 5), y: d.from(-5, 5) },
              }
            : null,
        },
      ),
    );
  }
  return { width, height, layers };
}

export function randomFrames(seed: number): {
  frames: Frame[];
  windows: Layers;
} {
  const d = new Dice(seed);
  const frames = [
    meshes(d),
    capsules(d, seed & 1 ? 4 : 1),
    room(d, 1),
    // (It takes a few times as long.)
    room(d, 4),
  ];
  return {
    frames: frames.map((f) => ({ ...f, name: `${f.name} ${seed}` })),
    windows: windows(d),
  };
}
