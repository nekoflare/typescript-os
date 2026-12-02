// 3D Pipes, as Windows 95's OpenGL screen saver drew it: pipes grow node by
// node through a 3D grid, each a shiny plastic color, turning through elbows
// or ball joints, never crossing one another, until the screen is full; then
// it dissolves to black in blocks and starts again from a new angle.
//
// Nothing here is OpenGL's: a small software renderer (a z-buffer, vertices
// lit the fixed-function way: ambient, diffuse and a specular highlight from
// one directional light, colors Gouraud-shaded across triangles) draws into a
// surface that is never cleared between steps, as the original drew into its
// front buffer: each step adds the newest piece of each pipe.
import type { Surface } from "@/fb";

// ---------------------------------------------------------------- numbers

// Math has no sin/cos yet: Taylor series after reducing to [-pi, pi].
function sin(a: number): number {
  const TAU = 2 * Math.PI;
  a = a - TAU * Math.floor(a / TAU + 0.5);
  const a2 = a * a;
  let term = a;
  let sum = a;
  for (let i = 1; i < 12; i++) {
    term *= -a2 / (2 * i * (2 * i + 1));
    sum += term;
  }
  return sum;
}
const cos = (a: number): number => sin(a + Math.PI / 2);

/** xorshift32, seeded per run. */
class Random {
  s: number;
  constructor(seed: number) {
    this.s = seed | 0 || 0x2545f491;
  }
  next(): number {
    let s = this.s;
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    this.s = s | 0;
    return (s >>> 0) / 4294967296;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
}

// ---------------------------------------------------------------- the look

/** Around a pipe: as many sides as sspipes gave its cylinders. */
const SIDES = 16;
/** Pipe radius, in grid steps. */
const RADIUS = 0.22;
/** Ball joints are a bit fatter than the pipe. */
const BALL = RADIUS * 1.6;
/** Elbows bend around a center this far from the pipe's axis. */
const BEND = RADIUS;
/** Steps the camera stands back from the middle of the grid. */
const DISTANCE = 22;
/** Grid steps from the middle to the top of the screen, at the middle. */
const HALF_VIEW = 6.2;

/** The materials: bright plastics, as the solid-surface pipes were. */
const COLORS: [number, number, number][] = [
  [0.9, 0.05, 0.05], // red
  [0.05, 0.8, 0.05], // green
  [0.1, 0.2, 0.95], // blue
  [0.9, 0.85, 0.05], // yellow
  [0.05, 0.8, 0.85], // cyan
  [0.85, 0.1, 0.85], // magenta
  [0.85, 0.85, 0.85], // white
  [0.95, 0.5, 0.05], // orange
  [0.55, 0.3, 0.9], // purple
];
const AMBIENT = 0.18;
const SPECULAR = 0.75;
const SHININESS = 40;

/** The six directions: +x, -x, +y, -y, +z, -z. */
const DIRS: [number, number, number][] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];
const opposite = (d: number): number => d ^ 1;

/** How likely a pipe goes on straight when it can. */
const STRAIGHT = 0.6;
/** Pipes growing at once. */
const CONCURRENT = 5;
/** Pipes in a screenful before it dissolves. */
const PER_SCREEN = 20;
/** Steps to wait with a full screen before dissolving. */
const LINGER = 40;
/** Steps the dissolve takes. */
const DISSOLVE_STEPS = 36;

type Vec = [number, number, number];

type Pipe = {
  /** The node it reached, and the one before. */
  at: Vec;
  prev: Vec;
  /** The direction it came in. */
  dir: number;
  /** How far past `prev` the piece in hand starts (an elbow took the rest). */
  offset: number;
  color: [number, number, number];
  balls: boolean;
  alive: boolean;
};

export class Pipes {
  readonly surface: Surface;
  private readonly w: number;
  private readonly h: number;
  private readonly depth: Float32Array;
  private readonly rnd: Random;
  // The grid.
  private readonly nx: number;
  private readonly ny: number;
  private readonly nz: number;
  private used: Uint8Array;
  // The view: a rotation (rows of a 3x3 matrix) and the projection.
  private m = new Float64Array(9);
  private readonly focal: number;
  // Lighting, in view space.
  private readonly light: Vec;
  private readonly half: Vec;
  // The screenful.
  private pipes: Pipe[] = [];
  private started = 0;
  private linger = 0;
  private dissolving = -1;
  private order: Int32Array = new Int32Array(0);
  private readonly block: number;
  private readonly bw: number;
  private readonly bh: number;
  // Mesh being built: per vertex sx, sy, 1/z, r, g, b.
  private vx = new Float64Array(6 * 512);
  private nv = 0;
  // What the step drew on the surface (for redraw()).
  dirty = { x0: 0, y0: 0, x1: 0, y1: 0 };

  constructor(surface: Surface, seed: number) {
    this.surface = surface;
    this.w = surface.width;
    this.h = surface.height;
    this.depth = new Float32Array(this.w * this.h);
    this.rnd = new Random(seed);
    const aspect = this.w / this.h;
    this.ny = 12;
    this.nx = this.nz = Math.max(
      12,
      Math.round(12 * Math.min(aspect, 1.8) * 0.85),
    );
    this.used = new Uint8Array(this.nx * this.ny * this.nz);
    this.focal = (this.h / 2) * (DISTANCE / HALF_VIEW);
    const l = norm([-0.35, 0.45, 1]);
    this.light = l;
    this.half = norm([l[0], l[1], l[2] + 1]);
    this.block = Math.max(4, Math.round(Math.min(this.w, this.h) / 48));
    this.bw = Math.ceil(this.w / this.block);
    this.bh = Math.ceil(this.h / this.block);
    this.reset();
    this.dirty = { x0: 0, y0: 0, x1: this.w, y1: this.h };
  }

  /** A black screen, an empty grid and a new angle to see it from. */
  private reset(): void {
    this.surface.pixels.fill(0xff000000);
    this.depth.fill(0);
    this.used.fill(0);
    this.pipes = [];
    this.started = 0;
    this.linger = 0;
    this.dissolving = -1;
    const yaw = this.rnd.next() * 2 * Math.PI;
    const pitch = (this.rnd.next() - 0.5) * 0.6;
    const cy = cos(yaw),
      sy = sin(yaw),
      cp = cos(pitch),
      sp = sin(pitch);
    // Rx(pitch) * Ry(yaw)
    const m = this.m;
    m[0] = cy;
    m[1] = 0;
    m[2] = sy;
    m[3] = sp * sy;
    m[4] = cp;
    m[5] = -sp * cy;
    m[6] = -cp * sy;
    m[7] = sp;
    m[8] = cp * cy;
  }

  /** One step of the animation; `dirty` says what it changed. */
  step(): void {
    this.dirty = { x0: this.w, y0: this.h, x1: 0, y1: 0 };
    if (this.dissolving >= 0) {
      this.dissolveStep();
      return;
    }
    let alive = 0;
    for (const p of this.pipes) {
      if (!p.alive) continue;
      this.grow(p);
      if (p.alive) alive++;
    }
    while (alive < CONCURRENT && this.started < PER_SCREEN) {
      if (!this.start()) {
        this.started = PER_SCREEN;
        break;
      }
      alive++;
    }
    if (alive === 0 && ++this.linger > LINGER) {
      this.dissolving = 0;
      const n = this.bw * this.bh;
      const o = new Int32Array(n);
      for (let i = 0; i < n; i++) o[i] = i;
      for (let i = n - 1; i > 0; i--) {
        const j = this.rnd.int(i + 1);
        const t = o[i];
        o[i] = o[j];
        o[j] = t;
      }
      this.order = o;
    }
  }

  private dissolveStep(): void {
    const n = this.order.length;
    const from = Math.floor((n * this.dissolving) / DISSOLVE_STEPS);
    this.dissolving++;
    const to = Math.floor((n * this.dissolving) / DISSOLVE_STEPS);
    const px = this.surface.pixels;
    const k = this.block;
    for (let i = from; i < to; i++) {
      const b = this.order[i];
      const x0 = (b % this.bw) * k;
      const y0 = Math.floor(b / this.bw) * k;
      const x1 = Math.min(this.w, x0 + k);
      const y1 = Math.min(this.h, y0 + k);
      for (let y = y0; y < y1; y++)
        px.fill(0xff000000, y * this.w + x0, y * this.w + x1);
    }
    this.dirty = { x0: 0, y0: 0, x1: this.w, y1: this.h };
    if (this.dissolving >= DISSOLVE_STEPS) this.reset();
  }

  // ---- the grid

  private index(p: Vec): number {
    return (p[2] * this.ny + p[1]) * this.nx + p[0];
  }
  private free(p: Vec): boolean {
    if (
      p[0] < 0 ||
      p[1] < 0 ||
      p[2] < 0 ||
      p[0] >= this.nx ||
      p[1] >= this.ny ||
      p[2] >= this.nz
    )
      return false;
    return this.used[this.index(p)] === 0;
  }
  private freeDirs(p: Vec): number[] {
    const out: number[] = [];
    for (let d = 0; d < 6; d++) if (this.free(add(p, DIRS[d], 1))) out.push(d);
    return out;
  }

  /** A new pipe at a free node with a free neighbour; false if there is none. */
  private start(): boolean {
    let at: Vec | null = null;
    let dirs: number[] = [];
    for (let tries = 0; tries < 200 && at === null; tries++) {
      const p: Vec = [
        this.rnd.int(this.nx),
        this.rnd.int(this.ny),
        this.rnd.int(this.nz),
      ];
      if (!this.free(p)) continue;
      dirs = this.freeDirs(p);
      if (dirs.length > 0) at = p;
    }
    if (at === null) return false;
    const dir = dirs[this.rnd.int(dirs.length)];
    const next = add(at, DIRS[dir], 1);
    this.used[this.index(at)] = 1;
    this.used[this.index(next)] = 1;
    const p: Pipe = {
      at: next,
      prev: at,
      dir,
      offset: 0,
      color: COLORS[this.rnd.int(COLORS.length)],
      balls: this.rnd.next() < 0.5,
      alive: true,
    };
    this.pipes.push(p);
    this.started++;
    this.cap(p, at, DIRS[opposite(dir)]);
    return true;
  }

  /** Draws the piece up to the node it reached and what joins it to the next, and moves on. */
  private grow(p: Pipe): void {
    const d = DIRS[p.dir];
    const from = add(p.prev, d, p.offset);
    const dirs = this.freeDirs(p.at);
    if (dirs.length === 0) {
      this.cylinder(p, from, p.at, p.dir);
      this.cap(p, p.at, d);
      p.alive = false;
      return;
    }
    let next: number;
    if (dirs.indexOf(p.dir) >= 0 && this.rnd.next() < STRAIGHT) next = p.dir;
    else next = dirs[this.rnd.int(dirs.length)];
    if (next === p.dir) {
      this.cylinder(p, from, p.at, p.dir);
      p.offset = 0;
    } else if (p.balls) {
      this.cylinder(p, from, p.at, p.dir);
      this.ball(p, p.at);
      p.offset = 0;
    } else {
      this.cylinder(p, from, add(p.at, d, -BEND), p.dir);
      this.elbow(p, p.at, p.dir, next);
      p.offset = BEND;
    }
    p.prev = p.at;
    p.at = add(p.at, DIRS[next], 1);
    p.dir = next;
    this.used[this.index(p.at)] = 1;
  }

  // ---- shapes, in grid coordinates

  private cylinder(p: Pipe, a: Vec, b: Vec, dir: number): void {
    const [u, v] = basis(dir);
    this.nv = 0;
    for (let i = 0; i <= SIDES; i++) {
      const t = (i / SIDES) * 2 * Math.PI;
      const c = cos(t),
        s = sin(t);
      const n: Vec = [
        c * u[0] + s * v[0],
        c * u[1] + s * v[1],
        c * u[2] + s * v[2],
      ];
      this.vertex(add(a, n, RADIUS), n, p.color);
      this.vertex(add(b, n, RADIUS), n, p.color);
    }
    for (let i = 0; i < SIDES; i++)
      this.quad(2 * i, 2 * i + 1, 2 * i + 3, 2 * i + 2);
  }

  /** A flat end, facing `out`. */
  private cap(p: Pipe, at: Vec, out: Vec): void {
    const dir = DIRS.findIndex(
      (d) => d[0] === out[0] && d[1] === out[1] && d[2] === out[2],
    );
    const [u, v] = basis(dir);
    this.nv = 0;
    this.vertex(at, out, p.color);
    for (let i = 0; i <= SIDES; i++) {
      const t = (i / SIDES) * 2 * Math.PI;
      const c = cos(t),
        s = sin(t);
      const n: Vec = [
        c * u[0] + s * v[0],
        c * u[1] + s * v[1],
        c * u[2] + s * v[2],
      ];
      this.vertex(add(at, n, RADIUS), out, p.color);
    }
    for (let i = 0; i < SIDES; i++) this.tri(0, i + 1, i + 2);
  }

  private ball(p: Pipe, at: Vec): void {
    const rings = SIDES / 2;
    this.nv = 0;
    for (let j = 0; j <= rings; j++) {
      const phi = (j / rings) * Math.PI;
      const sp = sin(phi),
        cp = cos(phi);
      for (let i = 0; i <= SIDES; i++) {
        const t = (i / SIDES) * 2 * Math.PI;
        const n: Vec = [sp * cos(t), cp, sp * sin(t)];
        this.vertex(add(at, n, BALL), n, p.color);
      }
    }
    const row = SIDES + 1;
    for (let j = 0; j < rings; j++)
      for (let i = 0; i < SIDES; i++)
        this.quad(
          j * row + i,
          j * row + i + 1,
          (j + 1) * row + i + 1,
          (j + 1) * row + i,
        );
  }

  /** A quarter torus at node `at`, from coming in along d1 to going out along d2. */
  private elbow(p: Pipe, at: Vec, d1: number, d2: number): void {
    const a = DIRS[d1],
      b = DIRS[d2];
    // The bend's center, and the axis it turns around.
    const o = add(add(at, a, -BEND), b, BEND);
    const w = cross(a, b);
    const steps = SIDES / 2;
    this.nv = 0;
    for (let j = 0; j <= steps; j++) {
      const t = (j / steps) * (Math.PI / 2);
      const ct = cos(t),
        st = sin(t);
      // From the center out to the pipe's axis.
      const r: Vec = [
        -b[0] * ct + a[0] * st,
        -b[1] * ct + a[1] * st,
        -b[2] * ct + a[2] * st,
      ];
      const c = add(o, r, BEND);
      for (let i = 0; i <= SIDES; i++) {
        const f = (i / SIDES) * 2 * Math.PI;
        const cf = cos(f),
          sf = sin(f);
        const n: Vec = [
          cf * r[0] + sf * w[0],
          cf * r[1] + sf * w[1],
          cf * r[2] + sf * w[2],
        ];
        this.vertex(add(c, n, RADIUS), n, p.color);
      }
    }
    const row = SIDES + 1;
    for (let j = 0; j < steps; j++)
      for (let i = 0; i < SIDES; i++)
        this.quad(
          j * row + i,
          j * row + i + 1,
          (j + 1) * row + i + 1,
          (j + 1) * row + i,
        );
  }

  // ---- the renderer

  /** Adds a vertex, lit and projected. */
  private vertex(pos: Vec, n: Vec, color: [number, number, number]): void {
    const m = this.m;
    const gx = pos[0] - (this.nx - 1) / 2,
      gy = pos[1] - (this.ny - 1) / 2,
      gz = pos[2] - (this.nz - 1) / 2;
    const x = m[0] * gx + m[1] * gy + m[2] * gz;
    const y = m[3] * gx + m[4] * gy + m[5] * gz;
    const z = m[6] * gx + m[7] * gy + m[8] * gz - DISTANCE;
    const nx = m[0] * n[0] + m[1] * n[1] + m[2] * n[2];
    const ny = m[3] * n[0] + m[4] * n[1] + m[5] * n[2];
    const nz = m[6] * n[0] + m[7] * n[1] + m[8] * n[2];
    const l = this.light,
      h = this.half;
    const diffuse = Math.max(0, nx * l[0] + ny * l[1] + nz * l[2]);
    const nh = nx * h[0] + ny * h[1] + nz * h[2];
    const spec = diffuse > 0 && nh > 0 ? SPECULAR * Math.pow(nh, SHININESS) : 0;
    const k = this.nv * 6;
    if (k + 6 > this.vx.length) {
      const bigger = new Float64Array(this.vx.length * 2);
      bigger.set(this.vx);
      this.vx = bigger;
    }
    const iz = -1 / z;
    this.vx[k] = this.w / 2 + this.focal * x * iz;
    this.vx[k + 1] = this.h / 2 - this.focal * y * iz;
    this.vx[k + 2] = iz;
    this.vx[k + 3] = Math.min(
      255,
      255 * (color[0] * (AMBIENT + diffuse) + spec),
    );
    this.vx[k + 4] = Math.min(
      255,
      255 * (color[1] * (AMBIENT + diffuse) + spec),
    );
    this.vx[k + 5] = Math.min(
      255,
      255 * (color[2] * (AMBIENT + diffuse) + spec),
    );
    this.nv++;
  }

  private quad(a: number, b: number, c: number, d: number): void {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }

  /** Fills a triangle of the mesh, either way round, nearer pixels winning. */
  private tri(a: number, b: number, c: number): void {
    const v = this.vx;
    const ia = a * 6,
      ib = b * 6,
      ic = c * 6;
    const x0 = v[ia],
      y0 = v[ia + 1],
      x1 = v[ib],
      y1 = v[ib + 1],
      x2 = v[ic],
      y2 = v[ic + 1];
    let area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (area === 0) return;
    const W = this.w,
      H = this.h;
    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxX = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxY = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
    if (minX > maxX || minY > maxY) return;
    const sign = area > 0 ? 1 : -1;
    area *= sign;
    const inv = 1 / area;
    // Edge functions (scaled by sign so inside is >= 0), at pixel centers.
    const e0x = -(y2 - y1) * sign,
      e0y = (x2 - x1) * sign;
    const e1x = -(y0 - y2) * sign,
      e1y = (x0 - x2) * sign;
    const e2x = -(y1 - y0) * sign,
      e2y = (x1 - x0) * sign;
    const px = minX + 0.5,
      py = minY + 0.5;
    let r0 = ((x2 - x1) * (py - y1) - (y2 - y1) * (px - x1)) * sign;
    let r1 = ((x0 - x2) * (py - y2) - (y0 - y2) * (px - x2)) * sign;
    let r2 = ((x1 - x0) * (py - y0) - (y1 - y0) * (px - x0)) * sign;
    const za = v[ia + 2],
      zb = v[ib + 2],
      zc = v[ic + 2];
    const ra = v[ia + 3],
      rb = v[ib + 3],
      rc = v[ic + 3];
    const ga = v[ia + 4],
      gb = v[ib + 4],
      gc = v[ic + 4];
    const ba = v[ia + 5],
      bb = v[ib + 5],
      bc = v[ic + 5];
    const depth = this.depth;
    const pixels = this.surface.pixels;
    let drew = false;
    for (let y = minY; y <= maxY; y++) {
      let w0 = r0,
        w1 = r1,
        w2 = r2;
      let row = y * W + minX;
      for (let x = minX; x <= maxX; x++, row++) {
        if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
          const l0 = w0 * inv,
            l1 = w1 * inv,
            l2 = w2 * inv;
          const z = l0 * za + l1 * zb + l2 * zc;
          if (z > depth[row]) {
            depth[row] = z;
            const r = (l0 * ra + l1 * rb + l2 * rc) | 0;
            const g = (l0 * ga + l1 * gb + l2 * gc) | 0;
            const b = (l0 * ba + l1 * bb + l2 * bc) | 0;
            pixels[row] = (0xff000000 | (r << 16) | (g << 8) | b) >>> 0;
            drew = true;
          }
        }
        w0 += e0x;
        w1 += e1x;
        w2 += e2x;
      }
      r0 += e0y;
      r1 += e1y;
      r2 += e2y;
    }
    if (drew) {
      const d = this.dirty;
      if (minX < d.x0) d.x0 = minX;
      if (minY < d.y0) d.y0 = minY;
      if (maxX + 1 > d.x1) d.x1 = maxX + 1;
      if (maxY + 1 > d.y1) d.y1 = maxY + 1;
    }
  }
}

function add(p: Vec, d: Vec, k: number): Vec {
  return [p[0] + d[0] * k, p[1] + d[1] * k, p[2] + d[2] * k];
}
function cross(a: Vec, b: Vec): Vec {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
function norm(a: Vec): Vec {
  const l = Math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2]);
  return [a[0] / l, a[1] / l, a[2] / l];
}
/** Two unit vectors at right angles to direction d (and each other). */
function basis(d: number): [Vec, Vec] {
  const axis = d >> 1;
  if (axis === 0)
    return [
      [0, 1, 0],
      [0, 0, 1],
    ];
  if (axis === 1)
    return [
      [0, 0, 1],
      [1, 0, 0],
    ];
  return [
    [1, 0, 0],
    [0, 1, 0],
  ];
}
