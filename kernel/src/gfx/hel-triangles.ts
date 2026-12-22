// The HEL's ray tracing of triangles: what the GPU's shader does
// (platform/web/webgpu-triangles.ts), by the rules at the end of
// triangles.ts, with the CPU, so there are far fewer rays: one for a block of
// pixels, as many blocks as RAYS, reflected once at most, and one for a
// shadow, to the middle of a lamp, of the few brightest lamps there.
//
// For speed the vectors are plain numbers. And jsosc indexes arrays directly
// that are parameters, or constants of the module; but it takes a parameter
// that's only handed on for a number, and where it isn't one, the whole
// function is slow. So the scene, which is handed on, is the module's.
import {
  DEEPEST,
  FUZZ,
  LAMP,
  MASKED,
  NODE,
  NO_CAMERA,
  NO_SHADOW,
  ROUND,
  SKY,
  TEXTURE,
  TRIANGLE,
  TRI_AHEAD,
  TRI_COUNTS,
  TRI_DEST,
  TRI_EYE,
  TRI_OFF,
  TRI_RIGHT,
  TRI_SUN,
  TRI_SUN_COLOR,
  TRI_UP,
} from "./triangles";
import type { TextureTable, TriangleAccelerationStructure } from "./triangles";

/** Rays from the eye, at most. */
const RAYS = 16384;
/** Lamps a point is lit by, at most: the brightest there. */
const LAMPS = 4;
/** Light that adds less than this part of what's there already isn't looked for. */
const FAINT = 0.01;
const FAR = 1e9;
/** How far out of a triangle, in parts of it, is still in it: so that no ray gets through between two. */
const EDGE = 1e-5;
/** Boxes are this much bigger: their numbers were rounded. */
const SLACK = 1e-3;

/** Nodes a ray has still to look into, and how far along it each begins. */
const nodeStack = new Int32Array(DEEPEST);
const enterStack = new Float64Array(DEEPEST);

/** The brightest lamps at a point, the brightest first, and how bright each is there. */
const lampAt = new Int32Array(LAMPS);
const lampPower = new Float64Array(LAMPS);
const lampLight = new Float64Array(LAMPS);

/**
 * For each lamp, and then the sun, the triangle that was last in its way,
 * which mostly is again a block further: its number in Level, or in Things
 * less a FLIP; NONE.
 */
let blockers = new Int32Array(64);
const FLIP = 0x40000000;
const NONE = -1;

/** What's drawn: the structures (with no triangles if there's nothing in one), and the textures. */
const NOTHING = new Float32Array(0);
let level = NOTHING;
let levelNodes = NOTHING;
let things = NOTHING;
let thingsNodes = NOTHING;
let table = new Uint32Array(0);
let texels = table;

/** The triangle's texel there (u and v: parts of the ways to its second and third corners), 0xAARRGGBB. */
function texel(p: Float32Array, o: number, u: number, v: number): number {
  const at = p[o + 3] * TEXTURE;
  const w = +table[at + 1];
  const h = +table[at + 2];
  const s = p[o + 12];
  const t = p[o + 13];
  let x = Math.floor(s + u * (p[o + 14] - s) + v * (p[o + 16] - s)) % w;
  let y = Math.floor(t + u * (p[o + 15] - t) + v * (p[o + 17] - t)) % h;
  if (x < 0) x += w;
  if (y < 0) y += h;
  return texels[table[at] + y * w + x];
}

/**
 * The ray that's traced: where it begins, the way it goes, and how far it's
 * followed. (Parameters that are no whole numbers are each a new object in
 * V8, and there are 100,000 rays a frame.)
 */
const ray = new Float64Array(7);
/** Which triangle the last trace() hit; NONE. */
let hit = NONE;

/** The triangle a ray from the eye, or a reflected one, hit. */
const seen = new Float32Array(TRIANGLE);
function take(p: Float32Array, o: number): void {
  for (let i = 0; i < TRIANGLE; i++) seen[i] = p[o + i];
}

/**
 * How far along the ray the nearest triangle is that has none of the flags
 * `skip` (as far as it's followed if there's none), or with `any`, some such
 * triangle. `guess` is looked at first, if it's one.
 */
function trace(
  p: Float32Array,
  nodes: Float32Array,
  skip: number,
  any: boolean,
  guess: number,
): number {
  hit = NONE;
  if (p.length === 0) return ray[6];
  const ox = +ray[0];
  const oy = +ray[1];
  const oz = +ray[2];
  const dx = +ray[3];
  const dy = +ray[4];
  const dz = +ray[5];
  const ix = 1 / (Math.abs(dx) < 1e-7 ? 1e-7 : dx);
  const iy = 1 / (Math.abs(dy) < 1e-7 ? 1e-7 : dy);
  const iz = 1 / (Math.abs(dz) < 1e-7 ? 1e-7 : dz);
  // Which of a box's two numbers the ray gets to first.
  const x0 = ix > 0 ? 0 : 4;
  const y0 = iy > 0 ? 1 : 5;
  const z0 = iz > 0 ? 2 : 6;
  const x1 = 4 - x0;
  const y1 = 6 - y0;
  const z1 = 8 - z0;
  // (Numbers for sure, which jsosc keeps in registers.)
  const low = -EDGE;
  const high = 1 - low;
  const slack = +SLACK;
  let best = +ray[6];
  let top = 0;
  /** The node to look into next; -1: the next on the stack. */
  let node = 0;
  let i = guess;
  let end = guess < 0 ? guess : guess + 1;
  for (;;) {
    // A leaf's triangles.
    for (; i < end; i++) {
      const o = i * TRIANGLE;
      const flags = p[o + 7] | 0;
      if ((flags & skip) !== 0) continue;
      const ax = p[o + 4];
      const ay = p[o + 5];
      const az = p[o + 6];
      const bx = p[o + 8];
      const by = p[o + 9];
      const bz = p[o + 10];
      const px = dy * bz - dz * by;
      const py = dz * bx - dx * bz;
      const pz = dx * by - dy * bx;
      const det = ax * px + ay * py + az * pz;
      if (det > -1e-12 && det < 1e-12) continue;
      const inv = 1 / det;
      const tx = ox - p[o];
      const ty = oy - p[o + 1];
      const tz = oz - p[o + 2];
      const u = (tx * px + ty * py + tz * pz) * inv;
      if (u < low || u > high) continue;
      const qx = ty * az - tz * ay;
      const qy = tz * ax - tx * az;
      const qz = tx * ay - ty * ax;
      const v = (dx * qx + dy * qy + dz * qz) * inv;
      if (v < low || u + v > high) continue;
      const t = (bx * qx + by * qy + bz * qz) * inv;
      // (Not over TRI_OFF, but over 0: what leaves a surface begins off it, and
      // in a corner the wall may be nearer than that.)
      if (t <= 0 || t >= best) continue;
      if ((flags & MASKED) !== 0 && texel(p, o, u, v) >>> 24 === 0) continue;
      best = t;
      hit = i;
      if (any) return t;
    }
    // Down to the next leaf, by the nearer of two boxes first.
    for (;;) {
      if (node < 0) {
        do {
          if (top === 0) return best;
          top--;
        } while (+enterStack[top] >= best);
        node = nodeStack[top];
      }
      const n = node * NODE;
      const first = nodes[n + 3] | 0;
      const count = nodes[n + 7] | 0;
      if (count > 0) {
        i = first;
        end = first + count;
        node = -1;
        break;
      }
      const a = first * NODE;
      const b = (first + 1) * NODE;
      let ea = (nodes[a + x0] - ox) * ix;
      let la = (nodes[a + x1] - ox) * ix;
      let eb = (nodes[b + x0] - ox) * ix;
      let lb = (nodes[b + x1] - ox) * ix;
      let e = (nodes[a + y0] - oy) * iy;
      let l = (nodes[a + y1] - oy) * iy;
      if (e > ea) ea = e;
      if (l < la) la = l;
      e = (nodes[a + z0] - oz) * iz;
      l = (nodes[a + z1] - oz) * iz;
      if (e > ea) ea = e;
      if (l < la) la = l;
      e = (nodes[b + y0] - oy) * iy;
      l = (nodes[b + y1] - oy) * iy;
      if (e > eb) eb = e;
      if (l < lb) lb = l;
      e = (nodes[b + z0] - oz) * iz;
      l = (nodes[b + z1] - oz) * iz;
      if (e > eb) eb = e;
      if (l < lb) lb = l;
      const ina = ea <= la + slack && la > 0 && ea < best;
      const inb = eb <= lb + slack && lb > 0 && eb < best;
      if (ina && inb) {
        if (ea <= eb) {
          node = first;
          nodeStack[top] = first + 1;
          enterStack[top++] = eb;
        } else {
          node = first + 1;
          nodeStack[top] = first;
          enterStack[top++] = ea;
        }
      } else node = ina ? first : inb ? first + 1 : -1;
    }
  }
}

/** Whether something is in a light's way, which `ray` goes. `light` is its number in `blockers`. */
function blocked(skip: number, light: number): boolean {
  const last = blockers[light];
  const thing = last < NONE ? last + FLIP : NONE;
  trace(things, thingsNodes, skip, true, thing);
  if (hit >= 0) {
    blockers[light] = hit - FLIP;
    return true;
  }
  trace(level, levelNodes, skip, true, thing < 0 ? last : NONE);
  if (hit >= 0) {
    blockers[light] = hit;
    return true;
  }
  return false;
}

/** What's seen of a color, 0 to 255. */
function tone(light: number, exposure: number): number {
  const x = light * exposure;
  const v = Math.sqrt((x * (1 + x / 16)) / (1 + x)) * 255 + 0.5;
  return v >= 255 ? 255 : v | 0;
}

/** What a ray from the eye sees, 0xFFRRGGBB. `fuzz`: FUZZ if it goes through what's hardly there. */
function see(
  c: Float32Array,
  frame: Float32Array,
  dx: number,
  dy: number,
  dz: number,
  fuzz: number,
): number {
  let ox = c[TRI_EYE];
  let oy = c[TRI_EYE + 1];
  let oz = c[TRI_EYE + 2];
  const lamps = c[TRI_AHEAD + 3];
  const groups = c[TRI_COUNTS];
  const shade = SKY | NO_SHADOW | fuzz;
  let bounces = c[TRI_EYE + 3] >= 1 ? 1 : 0;
  let skip = NO_CAMERA | fuzz;
  let r = 0;
  let g = 0;
  let b = 0;
  /** How much of what's found next is seen. */
  let k = 1;
  for (;;) {
    ray[0] = ox;
    ray[1] = oy;
    ray[2] = oz;
    ray[3] = dx;
    ray[4] = dy;
    ray[5] = dz;
    ray[6] = FAR;
    ray[6] = trace(level, levelNodes, skip, false, NONE);
    let sky = hit < 0;
    if (!sky) take(level, hit * TRIANGLE);
    ray[6] = trace(things, thingsNodes, skip, false, NONE);
    if (hit >= 0) {
      sky = false;
      take(things, hit * TRIANGLE);
    }
    const t = ray[6];
    const flags = seen[7];
    if (sky || (flags & SKY) !== 0) {
      const at = c[TRI_SUN + 3] * TEXTURE;
      const w = +table[at + 1];
      const h = +table[at + 2];
      const flat = Math.sqrt(dx * dx + dz * dz);
      let x = Math.floor((Math.atan2(dx, -dz) / (2 * Math.PI)) * 4 * w) % w;
      if (x < 0) x += w;
      // (Straight up or down there's no way it goes.)
      const y = Math.floor(100 - (160 * dy) / Math.max(1e-6, flat));
      const q = texels[table[at] + Math.max(0, Math.min(h - 1, y)) * w + x];
      const cr = ((q >> 16) & 0xff) / 255;
      const cg = ((q >> 8) & 0xff) / 255;
      const cb = (q & 0xff) / 255;
      r += k * cr * cr;
      g += k * cg * cg;
      b += k * cb * cb;
      break;
    }
    const hx = ox + t * dx;
    const hy = oy + t * dy;
    const hz = oz + t * dz;
    const ax = seen[4];
    const ay = seen[5];
    const az = seen[6];
    const bx = seen[8];
    const by = seen[9];
    const bz = seen[10];
    let nx = ay * bz - az * by;
    let ny = az * bx - ax * bz;
    let nz = ax * by - ay * bx;
    const nn = nx * nx + ny * ny + nz * nz;
    // Where in the triangle it is.
    const qx = hx - seen[0];
    const qy = hy - seen[1];
    const qz = hz - seen[2];
    const u =
      ((qy * bz - qz * by) * nx +
        (qz * bx - qx * bz) * ny +
        (qx * by - qy * bx) * nz) /
      nn;
    const v =
      ((ay * qz - az * qy) * nx +
        (az * qx - ax * qz) * ny +
        (ax * qy - ay * qx) * nz) /
      nn;
    let cos = nx * dx + ny * dy + nz * dz;
    const l = (cos > 0 ? -1 : 1) / Math.sqrt(nn);
    nx *= l;
    ny *= l;
    nz *= l;
    cos = -cos * l;
    let f = 0;
    if (bounces > 0 && seen[18] > 0) {
      const flat = 1 - cos;
      f = seen[18] * (0.35 + 0.65 * flat * flat * flat);
    }
    // (What's hardly there is black, whatever its light.)
    if ((flags & FUZZ) === 0) {
      const q = texel(seen, 0, u, v);
      const cr = ((q >> 16) & 0xff) / 255;
      const cg = ((q >> 8) & 0xff) / 255;
      const cb = (q & 0xff) / 255;
      const round = (flags & ROUND) !== 0;
      const group = seen[19];
      let lr = group < groups ? frame[lamps * LAMP + group] : 0;
      let lg = lr;
      let lb = lr;
      const sx = hx + nx * TRI_OFF;
      const sy = hy + ny * TRI_OFF;
      const sz = hz + nz * TRI_OFF;
      // The brightest lamps that may be seen from there.
      let n = 0;
      for (let i = 0; i < lamps; i++) {
        const m = i * LAMP;
        const x = frame[m] - hx;
        const y = frame[m + 1] - hy;
        const z = frame[m + 2] - hz;
        const range = frame[m + 7];
        const dd = x * x + y * y + z * z;
        if (dd >= range * range || dd === 0) continue;
        let light = 0.6;
        if (!round) {
          light = (nx * x + ny * y + nz * z) / Math.sqrt(dd);
          if (light <= 0) continue;
        }
        const less = 1 - dd / (range * range);
        light *= less * less;
        const power =
          light * Math.max(frame[m + 4], frame[m + 5], frame[m + 6]);
        if (power <= 0 || (n === LAMPS && power <= lampPower[n - 1])) continue;
        let j = n < LAMPS ? n++ : n - 1;
        for (; j > 0 && lampPower[j - 1] < power; j--) {
          lampAt[j] = lampAt[j - 1];
          lampPower[j] = lampPower[j - 1];
          lampLight[j] = lampLight[j - 1];
        }
        lampAt[j] = i;
        lampPower[j] = power;
        lampLight[j] = light;
      }
      for (let j = 0; j < n; j++) {
        if (lampPower[j] < FAINT * Math.max(lr, lg, lb)) break;
        const i = lampAt[j];
        const m = i * LAMP;
        let x = frame[m] - hx;
        let y = frame[m + 1] - hy;
        let z = frame[m + 2] - hz;
        const d = Math.sqrt(x * x + y * y + z * z);
        x /= d;
        y /= d;
        z /= d;
        ray[0] = round ? hx + x * TRI_OFF : sx;
        ray[1] = round ? hy + y * TRI_OFF : sy;
        ray[2] = round ? hz + z * TRI_OFF : sz;
        ray[3] = x;
        ray[4] = y;
        ray[5] = z;
        ray[6] = d - TRI_OFF;
        if (blocked(shade, i)) continue;
        const light = lampLight[j];
        lr += light * frame[m + 4];
        lg += light * frame[m + 5];
        lb += light * frame[m + 6];
      }
      const x = c[TRI_SUN];
      const y = c[TRI_SUN + 1];
      const z = c[TRI_SUN + 2];
      const sun = round ? 0.6 : nx * x + ny * y + nz * z;
      const power =
        sun *
        Math.max(c[TRI_SUN_COLOR], c[TRI_SUN_COLOR + 1], c[TRI_SUN_COLOR + 2]);
      if (power > FAINT * Math.max(lr, lg, lb)) {
        ray[0] = round ? hx + x * TRI_OFF : sx;
        ray[1] = round ? hy + y * TRI_OFF : sy;
        ray[2] = round ? hz + z * TRI_OFF : sz;
        ray[3] = x;
        ray[4] = y;
        ray[5] = z;
        ray[6] = FAR;
        if (!blocked(shade, lamps)) {
          lr += sun * c[TRI_SUN_COLOR];
          lg += sun * c[TRI_SUN_COLOR + 1];
          lb += sun * c[TRI_SUN_COLOR + 2];
        }
      }
      const own = k * (1 - f);
      const glow = seen[11];
      r += own * cr * cr * (lr + glow);
      g += own * cg * cg * (lg + glow);
      b += own * cb * cb * (lb + glow);
    }
    k *= f;
    if (k < 0.005) break;
    bounces--;
    skip = fuzz;
    ox = hx + nx * TRI_OFF;
    oy = hy + ny * TRI_OFF;
    oz = hz + nz * TRI_OFF;
    dx += 2 * cos * nx;
    dy += 2 * cos * ny;
    dz += 2 * cos * nz;
  }
  const exposure = c[TRI_SUN_COLOR + 3];
  return (
    (0xff000000 |
      (tone(r, exposure) << 16) |
      (tone(g, exposure) << 8) |
      tone(b, exposure)) >>>
    0
  );
}

export function dispatchTriangleRays(
  Level: TriangleAccelerationStructure,
  Things: TriangleAccelerationStructure,
  Textures: TextureTable,
  c: Float32Array,
  frame: Float32Array,
  pixels: Uint32Array,
  width: number,
  height: number,
): void {
  // (One with nothing in it has no boxes to look into.)
  level = c[TRI_COUNTS + 1] > 0 ? Level.Primitives : NOTHING;
  levelNodes = Level.Nodes;
  things = c[TRI_COUNTS + 2] > 0 ? Things.Primitives : NOTHING;
  thingsNodes = Things.Nodes;
  table = Textures.Table;
  texels = Textures.Texels;
  const lamps = c[TRI_AHEAD + 3];
  if (blockers.length <= lamps) blockers = new Int32Array(lamps + 1);
  blockers.fill(NONE);
  const left = c[TRI_DEST];
  const above = c[TRI_DEST + 1];
  const w = c[TRI_DEST + 2];
  const h = c[TRI_DEST + 3];
  const right = Math.min(width, left + w);
  const below = Math.min(height, above + h);
  const k = Math.max(1, Math.ceil(Math.sqrt((w * h) / RAYS)));
  const tick = Math.floor(c[TRI_UP + 3] * 35);
  for (let j = 0; j * k < h; j++) {
    const y0 = Math.max(0, above + j * k);
    const y1 = Math.min(below, above + (j + 1) * k);
    if (y0 >= y1) continue;
    const v = 1 - (2 * (j + 0.5) * k) / h;
    const row = y0 * width;
    for (let i = 0; i * k < w; i++) {
      const x0 = Math.max(0, left + i * k);
      const x1 = Math.min(right, left + (i + 1) * k);
      if (x0 >= x1) continue;
      const u = (2 * (i + 0.5) * k) / w - 1;
      const dx = c[TRI_AHEAD] + u * c[TRI_RIGHT] + v * c[TRI_UP];
      const dy = c[TRI_AHEAD + 1] + u * c[TRI_RIGHT + 1] + v * c[TRI_UP + 1];
      const dz = c[TRI_AHEAD + 2] + u * c[TRI_RIGHT + 2] + v * c[TRI_UP + 2];
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const fuzz = ((i + j + tick) & 1) === 0 ? FUZZ : 0;
      const color = see(c, frame, dx / d, dy / d, dz / d, fuzz);
      for (let x = row + x0; x < row + x1; x++) pixels[x] = color;
    }
    const x0 = Math.max(0, left);
    if (x0 < right)
      for (let y = y0 + 1; y < y1; y++)
        pixels.set(pixels.subarray(row + x0, row + right), y * width + x0);
  }
}
