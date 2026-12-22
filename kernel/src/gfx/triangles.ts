// Ray tracing of textured triangles, by DirectX Raytracing's names: a world
// (a game's level, and what moves in it) lit by lamps, the sun and what
// glows, with shadows and reflections. What there is to hit is in
// acceleration structures (here trees of boxes, each around what's in it);
// a DispatchTriangleRays (context.ts) has two, as a level hardly changes
// and what's in it always does. What a ray does is in the devices: the
// HEL's in hel-triangles.ts, the GPU's in its shader
// (platform/web/webgpu-triangles.ts), by the rules at the end of this file.
import type { Vector3 } from "./math";
import type { Rect, Texture } from "./context";

/** Texels whose alpha is 0 aren't there. */
export const MASKED = 1;
/** Not a surface but the sky: rays that get to it see the sky, and the sun shines in through it. */
export const SKY = 2;
/** Rays from the eye go through it, those reflected don't (the player). */
export const NO_CAMERA = 4;
/** It casts no shadow (a flame). */
export const NO_SHADOW = 8;
/** It's hardly there: a shimmer. */
export const FUZZ = 16;
/** It has no front (a picture of something round): lit the same whichever way the light comes from. */
export const ROUND = 32;
/** A liquid: what it reflects moves in waves. */
export const LIQUID = 64;

/** Numbers a triangle has in Primitives: a corner and the texture; the way to the second corner and the flags; to the third and the emission; the first two corners' texture coordinates; the third's, the reflectivity and the group. */
export const TRIANGLE = 20;
/** Numbers a node has in Nodes: its least x, y, z and a number, its greatest and a count. With a count of 0 the number is its first child's, and the second is the next; otherwise it's the first of so many triangles. */
export const NODE = 8;
/** Nodes to go back to, at most: how deep a tree is. */
export const DEEPEST = 32;
/** Triangles in a leaf, where they can be told apart. */
const LEAF = 4;
/** With more triangles than this it's worth looking for where to cut: it takes a few times as long, and rays through a level half as long. */
const MANY = 1500;
/** Places to cut that are looked at, each way, and one more. */
const BINS = 16;

/** Half of a box's surface; `o`: where its least x, y, z are, before its greatest. */
function surface(b: Float64Array, o: number): number {
  const x = b[o + 3] - b[o];
  const y = b[o + 4] - b[o + 1];
  const z = b[o + 5] - b[o + 2];
  return x < 0 ? 0 : x * y + y * z + z * x;
}
function empty(b: Float64Array, o: number): void {
  b[o] = b[o + 1] = b[o + 2] = Infinity;
  b[o + 3] = b[o + 4] = b[o + 5] = -Infinity;
}
/** Makes a box so big that another is in it. */
function include(
  b: Float64Array,
  o: number,
  other: Float32Array | Float64Array,
  p: number,
): void {
  for (let a = 0; a < 3; a++) {
    if (other[p + a] < b[o + a]) b[o + a] = other[p + a];
    if (other[p + 3 + a] > b[o + 3 + a]) b[o + 3 + a] = other[p + 3 + a];
  }
}

export class TriangleAccelerationStructure {
  /** The triangles, in the tree's order. */
  Primitives = new Float32Array(0);
  Nodes = new Float32Array(NODE);
  Count = 0;
  /** Another whenever anything in it is. */
  Version = 0;
  /** Which triangle of those it was built of each is. */
  private order = new Uint32Array(0);

  /** From now on it's the first `count` triangles of these. */
  Build(triangles: Float32Array, count = triangles.length / TRIANGLE): void {
    const n = count;
    const order = new Uint32Array(n);
    const middle = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      order[i] = i;
      const o = i * TRIANGLE;
      for (let a = 0; a < 3; a++)
        middle[i * 3 + a] =
          triangles[o + a] + (triangles[o + 4 + a] + triangles[o + 8 + a]) / 3;
    }
    const boxes = new Float32Array(n > MANY ? n * 6 : 0);
    for (let i = 0; i < boxes.length / 6; i++)
      for (let a = 0; a < 3; a++) {
        const v = triangles[i * TRIANGLE + a];
        const e = v + triangles[i * TRIANGLE + 4 + a];
        const f = v + triangles[i * TRIANGLE + 8 + a];
        boxes[i * 6 + a] = Math.min(v, e, f);
        boxes[i * 6 + 3 + a] = Math.max(v, e, f);
      }
    const counts = new Int32Array(BINS);
    const bins = new Float64Array(BINS * 6);
    const box = new Float64Array(6);
    const after = new Float64Array(BINS);
    const cheapest = { axis: 0, at: 0, cost: 0 };
    // Where to cut so that the fewest rays get to the fewest triangles: a
    // ray gets to a box as often as that has surface.
    const look = (from: number, to: number, lo: number[], hi: number[]) => {
      cheapest.cost = Infinity;
      for (let axis = 0; axis < 3; axis++) {
        const wide = (hi[axis] - lo[axis]) / BINS;
        if (!(wide > 0)) continue;
        counts.fill(0);
        for (let b = 0; b < BINS; b++) empty(bins, b * 6);
        for (let i = from; i < to; i++) {
          const t = order[i];
          const at = (middle[t * 3 + axis] - lo[axis]) / wide;
          const b = Math.min(BINS - 1, Math.floor(at));
          counts[b]++;
          include(bins, b * 6, boxes, t * 6);
        }
        empty(box, 0);
        let k = 0;
        for (let b = BINS - 1; b > 0; b--) {
          include(box, 0, bins, b * 6);
          k += counts[b];
          after[b] = k * surface(box, 0);
        }
        empty(box, 0);
        k = 0;
        for (let b = 1; b < BINS; b++) {
          include(box, 0, bins, (b - 1) * 6);
          k += counts[b - 1];
          const cost = k * surface(box, 0) + after[b];
          if (k === 0 || k === to - from || cost >= cheapest.cost) continue;
          cheapest.cost = cost;
          cheapest.axis = axis;
          cheapest.at = lo[axis] + b * wide;
        }
      }
      empty(box, 0);
      for (let i = from; i < to; i++) include(box, 0, boxes, order[i] * 6);
      // (In triangles a ray has to look at; what's in a box it gets to is one more.)
      cheapest.cost = 1 + cheapest.cost / Math.max(1e-9, surface(box, 0));
    };
    const nodes = new Float32Array(Math.max(1, 2 * n) * NODE);
    let used = 1;
    const split = (node: number, from: number, to: number, deep: number) => {
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      for (let i = from; i < to; i++)
        for (let a = 0; a < 3; a++) {
          const v = middle[order[i] * 3 + a];
          if (v < lo[a]) lo[a] = v;
          if (v > hi[a]) hi[a] = v;
        }
      const wide = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
      let axis =
        wide[0] >= wide[1] && wide[0] >= wide[2]
          ? 0
          : wide[1] >= wide[2]
            ? 1
            : 2;
      let at = (lo[axis] + hi[axis]) / 2;
      let leaf = !(wide[axis] > 0) || deep >= DEEPEST - 1;
      // (As long as there's room for that further down.)
      const looks = n > MANY && deep < DEEPEST / 2;
      if (looks && !leaf) {
        look(from, to, lo, hi);
        ({ axis, at } = cheapest);
        leaf = to - from <= LEAF && cheapest.cost >= to - from;
      } else if (to - from <= LEAF) leaf = true;
      if (leaf) {
        nodes[node * NODE + 3] = from;
        nodes[node * NODE + 7] = to - from;
        return;
      }
      // In half: by place, or by number where nearly all are on one side.
      let cut = from;
      for (let i = from; i < to; i++) {
        const t = order[i];
        if (middle[t * 3 + axis] < at) {
          order[i] = order[cut];
          order[cut++] = t;
        }
      }
      const few = looks ? 1 : (to - from) >> 3;
      if (cut - from < few || to - cut < few) {
        const part = Array.from(order.subarray(from, to));
        part.sort((p, q) => middle[p * 3 + axis] - middle[q * 3 + axis]);
        order.set(part, from);
        cut = (from + to) >> 1;
      }
      const child = used;
      used += 2;
      nodes[node * NODE + 3] = child;
      nodes[node * NODE + 7] = 0;
      split(child, from, cut, deep + 1);
      split(child + 1, cut, to, deep + 1);
    };
    split(0, 0, n, 0);
    this.order = order;
    this.Nodes = nodes.slice(0, used * NODE);
    this.Primitives = new Float32Array(n * TRIANGLE);
    this.Count = n;
    this.Update(triangles);
  }

  /** The same triangles, some of them elsewhere (a door that opens) or changed: much sooner done than Build. */
  Update(triangles: Float32Array): void {
    const { Primitives: p, Nodes: nodes, order } = this;
    for (let i = 0; i < order.length; i++) {
      const from = order[i] * TRIANGLE;
      const to = i * TRIANGLE;
      for (let k = 0; k < TRIANGLE; k++) p[to + k] = triangles[from + k];
    }
    // Children come after their parents.
    for (let o = nodes.length - NODE; o >= 0; o -= NODE) {
      const first = nodes[o + 3];
      const count = nodes[o + 7];
      for (let a = 0; a < 3; a++) {
        let lo = Infinity;
        let hi = -Infinity;
        if (count === 0 && this.Count > 0) {
          const c = first * NODE + a;
          lo = Math.min(nodes[c], nodes[c + NODE]);
          hi = Math.max(nodes[c + 4], nodes[c + NODE + 4]);
        } else
          for (let i = first; i < first + count; i++) {
            const v = p[i * TRIANGLE + a];
            const e = p[i * TRIANGLE + 4 + a];
            const f = p[i * TRIANGLE + 8 + a];
            lo = Math.min(lo, v, v + e, v + f);
            hi = Math.max(hi, v, v + e, v + f);
          }
        nodes[o + a] = lo;
        nodes[o + 4 + a] = hi;
      }
    }
    this.Version++;
  }
}

/** Numbers a texture has in Table: where its texels begin, its width and its height. */
export const TEXTURE = 4;

/** Pictures for triangles, by number. */
export class TextureTable {
  /** Their texels, 0xAARRGGBB, rows from the top. */
  Texels = new Uint32Array(1024);
  /** How many of them there are. */
  Used = 0;
  Table = new Uint32Array(64 * TEXTURE);
  Count = 0;
  /** Another whenever there are more texels; and whenever Table is another. */
  Version = 0;
  TableVersion = 0;

  /** Its number. */
  Add(width: number, height: number, pixels: ArrayLike<number>): number {
    const n = width * height;
    if (this.Used + n > this.Texels.length) {
      const more = new Uint32Array(
        Math.max(this.Used + n, this.Texels.length * 2),
      );
      more.set(this.Texels.subarray(0, this.Used));
      this.Texels = more;
    }
    if ((this.Count + 1) * TEXTURE > this.Table.length) {
      const more = new Uint32Array(this.Table.length * 2);
      more.set(this.Table);
      this.Table = more;
    }
    this.Texels.set(pixels, this.Used);
    this.Table.set([this.Used, width, height, 0], this.Count * TEXTURE);
    this.Used += n;
    this.Version++;
    this.TableVersion++;
    return this.Count++;
  }
  /** What `of` was made with is what `texture` shows from now on (an animation). */
  Show(texture: number, of: ArrayLike<number>): void {
    const o = texture * TEXTURE;
    if (this.Table[o] === of[0]) return;
    this.Table.set(of, o);
    this.TableVersion++;
  }
  /** What Show() takes to have a texture be this one. */
  Entry(texture: number): Uint32Array {
    return this.Table.slice(texture * TEXTURE, (texture + 1) * TEXTURE);
  }
}

/** A lamp: a ball that shines. */
export type PointLight = {
  Position: Vector3;
  /** How big it is: how soft its shadows are. */
  Radius: number;
  /** Red, green and blue: 1 is as bright as can be close to it, and more is more. */
  Color: Vector3;
  /** As far as it shines. */
  Range: number;
};

export type DispatchTriangleRaysDesc = {
  /** What hardly changes, and what does. */
  Level: TriangleAccelerationStructure;
  Things: TriangleAccelerationStructure;
  Textures: TextureTable;
  /** The light that's everywhere, for each group of triangles (a room). */
  Ambient: Float32Array;
  Lights: readonly PointLight[];
  /** The way it shines, and its color. */
  Sun: { Direction: Vector3; Color: Vector3 };
  /** The sky's texture, four times around. */
  Sky: number;
  /** How bright it all is. */
  Exposure?: number;
  /** How often a ray is reflected and followed again. */
  MaxTraceRecursionDepth?: number;
  /** Rays from the eye for each pixel: 1 or 4. */
  SampleCount?: 1 | 4;
  /** Whether what light falls on lights what's around it. */
  GlobalIllumination?: boolean;
  /** For what moves by itself: seconds. */
  Time: number;
  /** Where in the picture; all of it if not given. */
  Dest?: Rect;
};

/** A picture for StretchRect of pixels 0xAARRGGBB (not premultiplied), each a square with hard edges. */
export type PixelTexture = {
  readonly Format: "B8G8R8A8";
  readonly Width: number;
  readonly Height: number;
  Bits: Uint32Array;
  /** Another whenever the picture is. */
  Version: number;
};
export type AnyTexture = Texture | PixelTexture;

// Where things are in a triangle rays command's Constants, four numbers each.
/** The eye, and MaxTraceRecursionDepth. */
export const TRI_EYE = 0;
/** From the middle of the picture to its right edge, a step ahead; SampleCount. */
export const TRI_RIGHT = 4;
/** To its upper edge; the time. */
export const TRI_UP = 8;
/** Ahead; how many lights there are. */
export const TRI_AHEAD = 12;
/** The way to the sun; the sky's texture. */
export const TRI_SUN = 16;
/** The sun's color; the exposure. */
export const TRI_SUN_COLOR = 20;
/** Where in the picture: x, y, width, height. */
export const TRI_DEST = 24;
/** How many groups there are; how many triangles Level and Things have; whether there's global illumination. */
export const TRI_COUNTS = 28;
export const TRI_CONSTANTS = 32;
/** Numbers a light has in a command's Frame, which has the lights and then the groups' ambient light, a number each: where and how big it is, its color and its range. */
export const LAMP = 8;

// What a ray does (both devices have to do the same, but for how many
// there are, global illumination and the waves):
//
// - The nearest triangle of both structures, from either side, whose t is
//   over 0 (rays that leave a surface begin OFF from it: what's nearer than
//   that to it still counts, or light gets in at the foot of walls). Not
//   one that's NO_CAMERA for the rays from the eye; not where a MASKED
//   one's texel has alpha 0; a FUZZ one with every other pixel
//   ((x + y + floor(time * 35)) & 1, the same for all of a pixel's rays),
//   and it's black.
// - Texture coordinates are in texels and repeat: floor, then modulo the
//   size, never negative.
// - Nothing, or a SKY triangle: the sky's texel, by the way d the ray goes:
//   u = atan2(d.x, -d.z) / (2 pi) * 4 * width, and
//   v = 100 - 160 * d.y / length(d.xz), between 0 and the height - 1.
//   Its color as it is, not lit (squared, and that's seen).
// - Otherwise the texel's color, squared, is what it reflects of light. The
//   normal n is the triangle's, turned to where the ray came from. The
//   light on it is, added up:
//     the group's ambient light;
//     every lamp's within its range R at a distance D:
//       Color * (1 - (D / R)^2)^2 * max(0, dot(n, to the lamp)), or 0.6 in
//       place of the dot product if it's ROUND, if a ray to it meets
//       nothing on the way;
//     the sun's: Color * the same dot product, if a ray to it meets
//       nothing but SKY.
//   Rays for shadows begin OFF from the surface, along n (for ROUND ones
//   along the ray itself), and meet neither SKY nor NO_SHADOW ones, nor
//   where a MASKED one isn't there. With SampleCount 4 each goes to another
//   point of the lamp. They end there: a lamp isn't hidden by itself, but
//   by what it's in, unless that's NO_SHADOW.
// - What's seen: color * light + color * the emission. Of that 1 - f, and f
//   of what a ray reflected there sees, as often as the recursion depth;
//   f = reflectivity * (0.35 + 0.65 * (1 - cos)^3), cos being that of the
//   angle between n and the ray; 0 if the reflectivity is, and where no
//   more reflections are followed.
// - At last x = seen * exposure, x * (1 + x / 16) / (1 + x) and its square
//   root is the pixel's color.
export const TRI_OFF = 0.05;
