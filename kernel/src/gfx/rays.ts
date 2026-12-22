// Ray tracing, by DirectX Raytracing's names: what there is to hit, in an
// acceleration structure (a grid of cells, each with what reaches into it,
// which a ray goes through one after another), and what a DispatchRays has
// (context.ts). Everything is a capsule, a rod with round ends: a ball is
// one of no length, a pipe one from each bend to the next. What a ray does
// is in the devices: the HEL's in hel-rays.ts, the GPU's in its shader
// (platform/web/webgpu.ts), the same but for how many rays there are.
import type { Vector3 } from "./math";

export type Capsule = {
  From: Vector3;
  To: Vector3;
  Radius: number;
  /** 0xRRGGBB. */
  Color: number;
  /** How much of what falls on it it reflects, 0 to 1; from a half on it's metal, whose reflections have its color. */
  Reflectivity: number;
};

/** Numbers a capsule has in Primitives: from and the radius, to and the reflectivity, the color and nothing. */
export const PRIMITIVE = 12;
/** Cells across at most, whichever way. */
const CELLS = 40;

export class RaytracingAccelerationStructure {
  Primitives = new Float32Array(0);
  /** Where each cell's begin in Items, which has the capsules' numbers; and where the last's end. */
  Starts = new Uint32Array(2);
  Items = new Uint32Array(0);
  /** The grid: its corner, a cell's side, and how many there are across, up and deep. */
  Min: Vector3 = [0, 0, 0];
  Cell = 1;
  Size: Vector3 = [1, 1, 1];
  /** Another whenever it's built. */
  Version = 0;

  /** From now on it's these. */
  Build(capsules: readonly Capsule[]): void {
    const n = capsules.length;
    const p = new Float32Array(n * PRIMITIVE);
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    capsules.forEach((c, i) => {
      p.set([...c.From, c.Radius, ...c.To, c.Reflectivity], i * PRIMITIVE);
      p[i * PRIMITIVE + 8] = ((c.Color >> 16) & 0xff) / 255;
      p[i * PRIMITIVE + 9] = ((c.Color >> 8) & 0xff) / 255;
      p[i * PRIMITIVE + 10] = (c.Color & 0xff) / 255;
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a], c.From[a] - c.Radius, c.To[a] - c.Radius);
        hi[a] = Math.max(hi[a], c.From[a] + c.Radius, c.To[a] + c.Radius);
      }
    });
    this.Version++;
    this.Primitives = p;
    if (n === 0) {
      this.Min = [0, 0, 0];
      this.Size = [1, 1, 1];
      this.Cell = 1;
      this.Starts = new Uint32Array(2);
      this.Items = new Uint32Array(0);
      return;
    }
    const wide = hi.map((h, a) => h - lo[a] + 0.02);
    // A few cells for each capsule.
    const cell = Math.max(
      Math.cbrt((wide[0] * wide[1] * wide[2]) / (n * 4)),
      Math.max(...wide) / CELLS,
    );
    const size = wide.map((w) => Math.max(1, Math.ceil(w / cell)));
    this.Min = [lo[0] - 0.01, lo[1] - 0.01, lo[2] - 0.01];
    this.Cell = cell;
    this.Size = [size[0], size[1], size[2]];
    const min = this.Min;
    const each = (f: (cell: number, capsule: number) => void): void =>
      capsules.forEach((c, i) => {
        const from = [0, 0, 0];
        const to = [0, 0, 0];
        for (let a = 0; a < 3; a++) {
          const at = (v: number): number =>
            Math.max(0, Math.min(size[a] - 1, Math.floor((v - min[a]) / cell)));
          from[a] = at(Math.min(c.From[a], c.To[a]) - c.Radius - 1e-3);
          to[a] = at(Math.max(c.From[a], c.To[a]) + c.Radius + 1e-3);
        }
        for (let z = from[2]; z <= to[2]; z++)
          for (let y = from[1]; y <= to[1]; y++)
            for (let x = from[0]; x <= to[0]; x++)
              f((z * size[1] + y) * size[0] + x, i);
      });
    const starts = new Uint32Array(size[0] * size[1] * size[2] + 1);
    each((c) => void starts[c + 1]++);
    for (let i = 1; i < starts.length; i++) starts[i] += starts[i - 1];
    const next = starts.slice();
    const items = new Uint32Array(starts[starts.length - 1]);
    each((c, i) => void (items[next[c]++] = i));
    this.Starts = starts;
    this.Items = items;
  }
}

export type DispatchRaysDesc = {
  Scene: RaytracingAccelerationStructure;
  /** How often a ray is reflected and followed again. */
  MaxTraceRecursionDepth?: number;
  /** Rays from the eye for each pixel: 1 or 4. */
  SampleCount?: 1 | 4;
  /** What a ray that hits nothing sees, overhead and at the horizon. */
  Sky: readonly [top: number, horizon: number];
  /** A checkered floor, as far as can be seen, at y = Height, of squares 1 wide. */
  Floor?: {
    Height: number;
    Colors: readonly [number, number];
    Reflectivity: number;
  };
};

// Where things are in a rays command's Constants, four numbers each.
/** The eye, and MaxTraceRecursionDepth. */
export const RAYS_EYE = 0;
/** From the middle of the picture to its right edge, a step ahead; SampleCount. */
export const RAYS_RIGHT = 4;
/** To its upper edge; the floor's height. */
export const RAYS_UP = 8;
/** Ahead; whether there's a floor. */
export const RAYS_AHEAD = 12;
/** The way to the light; the ambient light. */
export const RAYS_LIGHT = 16;
/** The sky's top; the floor's reflectivity. */
export const RAYS_TOP = 20;
export const RAYS_HORIZON = 24;
/** The floor's colors. */
export const RAYS_FLOOR = 28;
/** The grid's corner, a cell's side; how many there are, and how many capsules. */
export const RAYS_GRID = 36;
export const RAYS_SIZE = 40;
/** The picture's size, in pixels. */
export const RAYS_TARGET = 44;
export const RAYS_CONSTANTS = 48;
