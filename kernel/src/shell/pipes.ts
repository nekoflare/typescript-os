// 3D Pipes, as Windows 95's OpenGL screen saver drew it: pipes grow node by
// node through a 3D grid, each a shiny plastic color, turning through elbows
// or ball joints, never crossing one another, until the screen is full; then
// it dissolves to black in blocks and starts again from a new angle.
//
// It's drawn with @/gfx, by the GPU where there's one: each frame is a step,
// the newest piece of each pipe, drawn onto the frames before it and never
// cleared, as the original drew into its front buffer. The pieces are a few
// meshes, turned and put where they go.
import {
  CreateSphere,
  CreateSurface,
  MatrixMultiply,
  MatrixPerspectiveFovRH,
  MatrixScaling,
  MatrixTranslation,
  Vec3Cross,
} from "@/gfx";
import type { DeviceContext, Matrix, Mesh } from "@/gfx";

// ---------------------------------------------------------------- numbers

/** xorshift32, seeded per run. */
export class Random {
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
const COLORS = [
  0xe60d0d, // red
  0x0dcc0d, // green
  0x1a33f2, // blue
  0xe6d90d, // yellow
  0x0dccd9, // cyan
  0xd91ad9, // magenta
  0xd9d9d9, // white
  0xf2800d, // orange
  0x8c4de6, // purple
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
  color: number;
  balls: boolean;
  alive: boolean;
};

// ---------------------------------------------------------------- the pieces

// Each goes along z, from the origin.

const circle = (u: number): [number, number] => [
  Math.cos(u * 2 * Math.PI),
  Math.sin(u * 2 * Math.PI),
];

const cylinder = (length: number): Mesh =>
  CreateSurface(SIDES, 1, (u, v) => {
    const [x, y] = circle(u);
    return { place: [RADIUS * x, RADIUS * y, v * length], normal: [x, y, 0] };
  });
/** Between two nodes, by how many of its ends an elbow took. */
const CYLINDERS = [0, 1, 2].map((n) => cylinder(1 - n * BEND));

/** A flat end, facing along z. */
const CAP = CreateSurface(SIDES, 1, (u, v) => {
  const [x, y] = circle(u);
  return {
    place: [(1 - v) * RADIUS * x, (1 - v) * RADIUS * y, 0],
    normal: [0, 0, 1],
  };
});

/** A quarter torus around a node, from coming in along z to going out along x. */
const ELBOW = CreateSurface(SIDES, SIDES / 2, (u, v) => {
  const t = (v * Math.PI) / 2;
  // From the bend's center out to the pipe's axis.
  const r = [-Math.cos(t), 0, Math.sin(t)];
  const [a, b] = circle(-u);
  const n: Vec = [a * r[0], b, a * r[2]];
  return {
    place: [
      BEND + BEND * r[0] + RADIUS * n[0],
      RADIUS * n[1],
      -BEND + BEND * r[2] + RADIUS * n[2],
    ],
    normal: n,
  };
});

const JOINT = CreateSphere(SIDES, SIDES / 2);

/** Puts a piece at `at`, its z along `z` and its x along `x`. */
function put(at: Vec, z: Vec, x: Vec): Matrix {
  const y = Vec3Cross(z, x);
  return [...x, 0, ...y, 0, ...z, 0, ...at, 1];
}

export class Pipes {
  private readonly rnd: Random;
  // The grid.
  private readonly nx: number;
  private readonly ny: number;
  private readonly nz: number;
  private used: Uint8Array;
  // From the grid to the eye's space.
  private view: Matrix = [];
  // The screenful.
  private pipes: Pipe[] = [];
  private started = 0;
  private linger = 0;
  private dissolving = -1;
  private order: Int32Array = new Int32Array(0);
  private readonly block: number;
  private readonly bw: number;
  private readonly bh: number;
  /** The next frame is the first of a screenful. */
  private fresh = true;
  /** What the step under way draws on. */
  private context: DeviceContext | null = null;

  constructor(
    private readonly w: number,
    private readonly h: number,
    seed: number,
  ) {
    this.rnd = new Random(seed);
    const aspect = w / h;
    this.ny = 12;
    this.nx = this.nz = Math.max(
      12,
      Math.round(12 * Math.min(aspect, 1.8) * 0.85),
    );
    this.used = new Uint8Array(this.nx * this.ny * this.nz);
    this.block = Math.max(4, Math.round(Math.min(w, h) / 48));
    this.bw = Math.ceil(w / this.block);
    this.bh = Math.ceil(h / this.block);
    this.reset();
  }

  /** A black screen, an empty grid and a new angle to see it from. */
  reset(): void {
    this.fresh = true;
    this.used.fill(0);
    this.pipes = [];
    this.started = 0;
    this.linger = 0;
    this.dissolving = -1;
    const yaw = this.rnd.next() * 2 * Math.PI;
    const pitch = (this.rnd.next() - 0.5) * 0.6;
    const cy = Math.cos(yaw),
      sy = Math.sin(yaw),
      cp = Math.cos(pitch),
      sp = Math.sin(pitch);
    // Around the grid's middle: the yaw, then the pitch, then away from the eye.
    this.view = MatrixMultiply(
      MatrixTranslation(
        -(this.nx - 1) / 2,
        -(this.ny - 1) / 2,
        -(this.nz - 1) / 2,
      ),
      [
        ...[cy, sp * sy, -cp * sy, 0],
        ...[0, cp, sp, 0],
        ...[sy, -sp * cy, cp * cy, 0],
        ...[0, 0, -DISTANCE, 1],
      ],
    );
  }

  /** The next step of the animation, onto the frames before. */
  render(context: DeviceContext): void {
    this.context = context;
    if (this.fresh) {
      this.fresh = false;
      context.Clear(0x000000);
    }
    const v = this.view;
    context.SetTransform("VIEW", v);
    context.SetTransform(
      "PROJECTION",
      MatrixPerspectiveFovRH(
        2 * Math.atan(HALF_VIEW / DISTANCE),
        this.w / this.h,
        1,
      ),
    );
    // From above the eye's left shoulder, whichever way the grid is turned.
    const [x, y, z] = [0.35, -0.45, -1];
    context.SetLight({
      Direction: [
        v[0] * x + v[1] * y + v[2] * z,
        v[4] * x + v[5] * y + v[6] * z,
        v[8] * x + v[9] * y + v[10] * z,
      ],
      Ambient: AMBIENT,
    });
    if (this.dissolving >= 0) this.dissolveStep(context);
    else this.step();
    this.context = null;
  }

  private step(): void {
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

  private dissolveStep(context: DeviceContext): void {
    const n = this.order.length;
    const from = Math.floor((n * this.dissolving) / DISSOLVE_STEPS);
    this.dissolving++;
    const to = Math.floor((n * this.dissolving) / DISSOLVE_STEPS);
    const k = this.block;
    for (let i = from; i < to; i++) {
      const b = this.order[i];
      context.ColorFill(
        (b % this.bw) * k,
        Math.floor(b / this.bw) * k,
        k,
        k,
        0x000000,
      );
    }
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
    this.cap(p, at, opposite(dir));
    return true;
  }

  /** Draws the piece up to the node it reached and what joins it to the next, and moves on. */
  private grow(p: Pipe): void {
    const d = DIRS[p.dir];
    const from = add(p.prev, d, p.offset);
    const ends = p.offset > 0 ? 1 : 0;
    const dirs = this.freeDirs(p.at);
    if (dirs.length === 0) {
      this.cylinder(p, from, p.dir, ends);
      this.cap(p, p.at, p.dir);
      p.alive = false;
      return;
    }
    let next: number;
    if (dirs.indexOf(p.dir) >= 0 && this.rnd.next() < STRAIGHT) next = p.dir;
    else next = dirs[this.rnd.int(dirs.length)];
    if (next === p.dir) {
      this.cylinder(p, from, p.dir, ends);
      p.offset = 0;
    } else if (p.balls) {
      this.cylinder(p, from, p.dir, ends);
      this.ball(p, p.at);
      p.offset = 0;
    } else {
      this.cylinder(p, from, p.dir, ends + 1);
      this.elbow(p, p.at, p.dir, next);
      p.offset = BEND;
    }
    p.prev = p.at;
    p.at = add(p.at, DIRS[next], 1);
    p.dir = next;
    this.used[this.index(p.at)] = 1;
  }

  // ---- shapes, in grid coordinates

  private draw(p: Pipe, mesh: Mesh, place: Matrix): void {
    this.context?.SetMaterial({
      Diffuse: p.color,
      Specular: SPECULAR,
      Power: SHININESS,
    });
    this.context?.SetTransform("WORLD", place);
    this.context?.DrawIndexedPrimitive(mesh);
  }

  /** From `from` along direction `dir`, `ends` of its ends an elbow's. */
  private cylinder(p: Pipe, from: Vec, dir: number, ends: number): void {
    this.draw(p, CYLINDERS[ends], put(from, DIRS[dir], across(dir)));
  }

  /** A flat end, facing direction `out`. */
  private cap(p: Pipe, at: Vec, out: number): void {
    this.draw(p, CAP, put(at, DIRS[out], across(out)));
  }

  private ball(p: Pipe, at: Vec): void {
    this.draw(
      p,
      JOINT,
      MatrixMultiply(MatrixScaling(BALL), MatrixTranslation(...at)),
    );
  }

  /** Around node `at`, from coming in along direction `d1` to going out along `d2`. */
  private elbow(p: Pipe, at: Vec, d1: number, d2: number): void {
    this.draw(p, ELBOW, put(at, DIRS[d1], DIRS[d2]));
  }
}

function add(p: Vec, d: Vec, k: number): Vec {
  return [p[0] + d[0] * k, p[1] + d[1] * k, p[2] + d[2] * k];
}
/** A direction at right angles to direction `d`. */
const across = (d: number): Vec => DIRS[(d + 2) % 6];
