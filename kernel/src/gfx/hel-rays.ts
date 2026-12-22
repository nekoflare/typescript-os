// The HEL's ray tracing: what the GPU's shader does (platform/web/webgpu.ts,
// which has to be kept the same), with the CPU, so there are far fewer rays:
// one for a block of pixels, as many blocks as RAYS, reflected once. The
// vectors are plain numbers, for speed.
import {
  PRIMITIVE,
  RAYS_AHEAD,
  RAYS_EYE,
  RAYS_FLOOR,
  RAYS_GRID,
  RAYS_HORIZON,
  RAYS_LIGHT,
  RAYS_RIGHT,
  RAYS_SIZE,
  RAYS_TOP,
  RAYS_UP,
} from "./rays";
import type { RaytracingAccelerationStructure } from "./rays";

/** Rays from the eye, at most. */
const RAYS = 16384;
const DEPTH = 2;
const FAR = 1e9;
/** How far from a surface what leaves it begins. */
const OFF = 1e-3;

/** How far along the ray capsule `o` (where it is in `p`) is; FAR if it isn't. */
function capsule(
  p: Float32Array,
  o: number,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
): number {
  const bx = p[o + 4] - p[o];
  const by = p[o + 5] - p[o + 1];
  const bz = p[o + 6] - p[o + 2];
  const ax = ox - p[o];
  const ay = oy - p[o + 1];
  const az = oz - p[o + 2];
  const rr = p[o + 3] * p[o + 3];
  const bb = bx * bx + by * by + bz * bz;
  const bd = bx * dx + by * dy + bz * dz;
  const ba = bx * ax + by * ay + bz * az;
  const da = dx * ax + dy * ay + dz * az;
  const aa = ax * ax + ay * ay + az * az;
  const a = bb - bd * bd;
  let end = 0;
  if (a > 1e-5 * bb) {
    const b = bb * da - ba * bd;
    const h = b * b - a * (bb * aa - ba * ba - rr * bb);
    if (h < 0) return FAR;
    const t = (-b - Math.sqrt(h)) / a;
    const y = ba + t * bd;
    if (y > 0 && y < bb) return t > OFF ? t : FAR;
    end = y <= 0 ? 0 : 1;
  } else if (bd < 0) end = 1;
  // One of its ends, a ball.
  const ex = ax - end * bx;
  const ey = ay - end * by;
  const ez = az - end * bz;
  const b = ex * dx + ey * dy + ez * dz;
  const h = b * b - (ex * ex + ey * ey + ez * ez - rr);
  if (h < 0) return FAR;
  const t = -b - Math.sqrt(h);
  return t > OFF ? t : FAR;
}

/** Which capsule the last trace() hit. */
let hit = -1;

/** How far along the ray the nearest capsule is (FAR: none), or with `any`, some capsule. */
function trace(
  s: RaytracingAccelerationStructure,
  c: Float32Array,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  any: boolean,
): number {
  hit = -1;
  const cell = c[RAYS_GRID + 3];
  const nx = c[RAYS_SIZE];
  const ny = c[RAYS_SIZE + 1];
  const nz = c[RAYS_SIZE + 2];
  if (Math.abs(dx) < 1e-7) dx = 1e-7;
  if (Math.abs(dy) < 1e-7) dy = 1e-7;
  if (Math.abs(dz) < 1e-7) dz = 1e-7;
  // From the grid's corner, in cells.
  const gx = (ox - c[RAYS_GRID]) / cell;
  const gy = (oy - c[RAYS_GRID + 1]) / cell;
  const gz = (oz - c[RAYS_GRID + 2]) / cell;
  const ix = cell / dx;
  const iy = cell / dy;
  const iz = cell / dz;
  const x0 = -gx * ix;
  const x1 = (nx - gx) * ix;
  const y0 = -gy * iy;
  const y1 = (ny - gy) * iy;
  const z0 = -gz * iz;
  const z1 = (nz - gz) * iz;
  const enter = Math.max(
    0,
    Math.min(x0, x1),
    Math.min(y0, y1),
    Math.min(z0, z1),
  );
  const leave = Math.min(Math.max(x0, x1), Math.max(y0, y1), Math.max(z0, z1));
  if (enter > leave) return FAR;
  const at = enter / cell;
  let x = Math.max(0, Math.min(nx - 1, Math.floor(gx + at * dx)));
  let y = Math.max(0, Math.min(ny - 1, Math.floor(gy + at * dy)));
  let z = Math.max(0, Math.min(nz - 1, Math.floor(gz + at * dz)));
  const sx = dx > 0 ? 1 : -1;
  const sy = dy > 0 ? 1 : -1;
  const sz = dz > 0 ? 1 : -1;
  let tx = (x + (dx > 0 ? 1 : 0) - gx) * ix;
  let ty = (y + (dy > 0 ? 1 : 0) - gy) * iy;
  let tz = (z + (dz > 0 ? 1 : 0) - gz) * iz;
  const { Starts, Items, Primitives } = s;
  let best = FAR;
  for (;;) {
    const k = (z * ny + y) * nx + x;
    const end = Starts[k + 1];
    for (let i = Starts[k]; i < end; i++) {
      const t = capsule(
        Primitives,
        Items[i] * PRIMITIVE,
        ox,
        oy,
        oz,
        dx,
        dy,
        dz,
      );
      if (t < best) {
        best = t;
        hit = Items[i];
        if (any) return t;
      }
    }
    const next = Math.min(tx, ty, tz);
    if (best <= next) return best;
    if (tx === next) {
      x += sx;
      tx += Math.abs(ix);
      if (x < 0 || x >= nx) return best;
    } else if (ty === next) {
      y += sy;
      ty += Math.abs(iy);
      if (y < 0 || y >= ny) return best;
    } else {
      z += sz;
      tz += Math.abs(iz);
      if (z < 0 || z >= nz) return best;
    }
  }
}

const byte = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 255 : v * 255) | 0;

/** What a ray sees, 0xFFRRGGBB. */
function see(
  s: RaytracingAccelerationStructure,
  c: Float32Array,
  dx: number,
  dy: number,
  dz: number,
): number {
  let ox = c[RAYS_EYE];
  let oy = c[RAYS_EYE + 1];
  let oz = c[RAYS_EYE + 2];
  const lx = c[RAYS_LIGHT];
  const ly = c[RAYS_LIGHT + 1];
  const lz = c[RAYS_LIGHT + 2];
  const ambient = c[RAYS_LIGHT + 3];
  let r = 0;
  let g = 0;
  let b = 0;
  // How much of what's found next is seen.
  let kr = 1;
  let kg = 1;
  let kb = 1;
  const depth = Math.min(DEPTH, c[RAYS_EYE + 3] + 1);
  for (let bounce = 0; bounce < depth; bounce++) {
    // The sky, and the light in it.
    const up = Math.sqrt(Math.max(0, dy));
    const sun = Math.max(0, dx * lx + dy * ly + dz * lz);
    const glow = 1.5 * Math.pow(sun, 60);
    const skyR = c[RAYS_HORIZON] + (c[RAYS_TOP] - c[RAYS_HORIZON]) * up + glow;
    const skyG =
      c[RAYS_HORIZON + 1] + (c[RAYS_TOP + 1] - c[RAYS_HORIZON + 1]) * up + glow;
    const skyB =
      c[RAYS_HORIZON + 2] + (c[RAYS_TOP + 2] - c[RAYS_HORIZON + 2]) * up + glow;
    let t = trace(s, c, ox, oy, oz, dx, dy, dz, false);
    const o = hit * PRIMITIVE;
    const floor =
      c[RAYS_AHEAD + 3] > 0 && dy < 0 ? (c[RAYS_UP + 3] - oy) / dy : FAR;
    let nx = 0;
    let ny = 1;
    let nz = 0;
    let cr: number;
    let cg: number;
    let cb: number;
    let mirror: number;
    let haze = 0;
    const onFloor = floor > OFF && floor < t;
    if (onFloor) t = floor;
    if (t >= FAR) {
      r += kr * skyR;
      g += kg * skyG;
      b += kb * skyB;
      break;
    }
    const px = ox + t * dx;
    const py = oy + t * dy;
    const pz = oz + t * dz;
    if (onFloor) {
      const f = RAYS_FLOOR + 4 * ((Math.floor(px) + Math.floor(pz)) & 1);
      cr = c[f];
      cg = c[f + 1];
      cb = c[f + 2];
      mirror = c[RAYS_TOP + 3];
      haze = 1 - Math.exp(-0.0012 * (px * px + pz * pz));
    } else {
      const p = s.Primitives;
      const bx = p[o + 4] - p[o];
      const by = p[o + 5] - p[o + 1];
      const bz = p[o + 6] - p[o + 2];
      const ax = px - p[o];
      const ay = py - p[o + 1];
      const az = pz - p[o + 2];
      const h = Math.max(
        0,
        Math.min(
          1,
          (ax * bx + ay * by + az * bz) /
            Math.max(1e-9, bx * bx + by * by + bz * bz),
        ),
      );
      nx = (ax - h * bx) / p[o + 3];
      ny = (ay - h * by) / p[o + 3];
      nz = (az - h * bz) / p[o + 3];
      cr = p[o + 8];
      cg = p[o + 9];
      cb = p[o + 10];
      mirror = p[o + 7];
    }
    const cos = -(nx * dx + ny * dy + nz * dz);
    // Fresnel's: at a flat angle everything reflects.
    const flat = Math.pow(Math.max(0, 1 - cos), 5);
    const f = mirror + (1 - mirror) * flat * 0.6;
    let lit = nx * lx + ny * ly + nz * lz;
    let shine = 0;
    ox = px + nx * OFF;
    oy = py + ny * OFF;
    oz = pz + nz * OFF;
    if (lit > 0 && trace(s, c, ox, oy, oz, lx, ly, lz, true) >= FAR) {
      const hx = lx - dx;
      const hy = ly - dy;
      const hz = lz - dz;
      const half = Math.sqrt(hx * hx + hy * hy + hz * hz);
      shine =
        0.8 * Math.pow(Math.max(0, (nx * hx + ny * hy + nz * hz) / half), 90);
    } else lit = 0;
    const body = (ambient * (0.65 + 0.35 * ny) + lit) * (1 - f);
    const clear = 1 - haze;
    r += kr * ((cr * body + shine) * clear + skyR * haze);
    g += kg * ((cg * body + shine) * clear + skyG * haze);
    b += kb * ((cb * body + shine) * clear + skyB * haze);
    const metal = mirror >= 0.5;
    kr *= f * clear * (metal ? cr : 1);
    kg *= f * clear * (metal ? cg : 1);
    kb *= f * clear * (metal ? cb : 1);
    if (Math.max(kr, kg, kb) < 0.02) break;
    dx += 2 * cos * nx;
    dy += 2 * cos * ny;
    dz += 2 * cos * nz;
  }
  return (0xff000000 | (byte(r) << 16) | (byte(g) << 8) | byte(b)) >>> 0;
}

export function dispatchRays(
  s: RaytracingAccelerationStructure,
  c: Float32Array,
  pixels: Uint32Array,
  width: number,
  height: number,
): void {
  const k = Math.max(1, Math.ceil(Math.sqrt((width * height) / RAYS)));
  for (let y = 0; y < height; y += k) {
    const v = 1 - (2 * (y + k / 2)) / height;
    const row = y * width;
    for (let x = 0; x < width; x += k) {
      const u = (2 * (x + k / 2)) / width - 1;
      const dx = c[RAYS_AHEAD] + u * c[RAYS_RIGHT] + v * c[RAYS_UP];
      const dy = c[RAYS_AHEAD + 1] + u * c[RAYS_RIGHT + 1] + v * c[RAYS_UP + 1];
      const dz = c[RAYS_AHEAD + 2] + u * c[RAYS_RIGHT + 2] + v * c[RAYS_UP + 2];
      const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
      pixels.fill(
        see(s, c, dx / l, dy / l, dz / l),
        row + x,
        row + Math.min(width, x + k),
      );
    }
    for (let j = 1; j < k && y + j < height; j++)
      pixels.set(pixels.subarray(row, row + width), row + j * width);
  }
}
