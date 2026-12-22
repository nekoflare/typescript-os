// 3D Pipes (RT): 3D Pipes (pipes.ts) as Windows 95 didn't have it, ray
// traced by @/gfx: pipes of plastic and chrome that reflect each other, with
// shadows, over a checkered floor. Each frame is a whole picture, so the
// pipes grow smoothly, not a node at a time, and the eye goes around them.
import {
  MatrixLookAtRH,
  MatrixPerspectiveFovRH,
  RaytracingAccelerationStructure,
} from "@/gfx";
import type { Capsule, DeviceContext, Vector3 } from "@/gfx";
import { Random } from "./pipes";

/** The grid's nodes across (and deep), and up. */
const WIDE = 10;
const TALL = 8;
const RADIUS = 0.2;
const BALL = 0.34;
/** Nodes a pipe grows by in a second. */
const SPEED = 7;
const CONCURRENT = 4;
const PER_SCREEN = 16;
const STRAIGHT = 0.6;
/** Seconds a screenful stays once it's done, and it takes to come and to go. */
const LINGER = 8;
const FADE = 1.2;
/** Seconds the eye takes to go around. */
const ROUND = 50;

/** What pipes are made of: plastics, and silver, gold and copper. */
const PLASTIC = 0.1;
const METAL = 0.82;
const MATERIALS: [color: number, reflectivity: number][] = [
  [0xf02424, PLASTIC],
  [0x1cc838, PLASTIC],
  [0x3058ff, PLASTIC],
  [0xf8d818, PLASTIC],
  [0x18d0e0, PLASTIC],
  [0xe030d8, PLASTIC],
  [0xf87818, PLASTIC],
  [0x9858ff, PLASTIC],
  [0xf0f2f8, METAL],
  [0xffd060, METAL],
  [0xf09868, METAL],
];

const DIRS: Vector3[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];
const add = (p: Vector3, d: Vector3, k: number): Vector3 => [
  p[0] + d[0] * k,
  p[1] + d[1] * k,
  p[2] + d[2] * k,
];

type Pipe = {
  /** Where the run under way began, the node before the one it's going to, and its direction. */
  from: Vector3;
  at: Vector3;
  dir: number;
  /** How far it is to the next node, 0 to 1. */
  part: number;
  color: number;
  reflectivity: number;
  balls: boolean;
  alive: boolean;
};

export class PipesRT {
  private readonly rnd: Random;
  private readonly scene = new RaytracingAccelerationStructure();
  private used = new Set<number>();
  private pipes: Pipe[] = [];
  private deck = MATERIALS.slice();
  /** What's done growing. */
  private done: Capsule[] = [];
  private started = 0;
  /** When the screenful began, and when it was full (ms; null: it isn't). */
  private began: number | null = null;
  private full: number | null = null;
  private last = 0;
  private angle: number;

  constructor(seed: number) {
    this.rnd = new Random(seed);
    this.angle = this.rnd.next() * 2 * Math.PI;
  }

  private reset(): void {
    this.used = new Set();
    this.pipes = [];
    this.done = [];
    this.started = 0;
    this.began = this.full = null;
  }

  /** The picture `ms` after the first. */
  render(context: DeviceContext, ms: number): void {
    if (this.full !== null && ms - this.full > (LINGER + FADE) * 1000)
      this.reset();
    if (this.began === null) this.began = this.last = ms;
    // (A frame that took long doesn't make the pipes jump.)
    const passed = Math.min(0.25, Math.max(0, ms - this.last) / 1000);
    this.last = ms;
    this.angle += (passed * 2 * Math.PI) / ROUND;
    this.grow(passed * SPEED, ms);

    const capsules = this.done.slice();
    for (const p of this.pipes) if (p.alive) capsules.push(this.run(p));
    this.scene.Build(capsules);

    const middle: Vector3 = [0, TALL / 2 - 0.6, 0];
    const far = 15.5;
    context.SetTransform(
      "VIEW",
      MatrixLookAtRH(
        [
          far * Math.cos(this.angle),
          middle[1] + 2.2 + 1.4 * Math.sin(this.angle * 1.7),
          far * Math.sin(this.angle),
        ],
        middle,
        [0, 1, 0],
      ),
    );
    context.SetTransform(
      "PROJECTION",
      MatrixPerspectiveFovRH(0.62, context.Width / context.Height, 0.1),
    );
    context.SetLight({ Direction: [-0.55, -1, -0.35], Ambient: 0.4 });
    context.DispatchRays({
      Scene: this.scene,
      MaxTraceRecursionDepth: 4,
      SampleCount: 4,
      Sky: [0x182860, 0x90a8d8],
      Floor: {
        Height: -1,
        Colors: [0x20202c, 0xc8c8d0],
        Reflectivity: 0.18,
      },
    });
    // From black, and to it.
    const dark = Math.max(
      1 - (ms - this.began) / 1000 / FADE,
      this.full === null ? 0 : (ms - this.full) / 1000 / FADE - LINGER / FADE,
    );
    if (dark > 0)
      context.ColorFill(
        0,
        0,
        context.Width,
        context.Height,
        0x000000,
        Math.min(1, dark),
      );
  }

  // ---- the grid

  private index(p: Vector3): number {
    return (p[2] * TALL + p[1]) * WIDE + p[0];
  }
  private free(p: Vector3): boolean {
    return (
      p.every((v, a) => v >= 0 && v < (a === 1 ? TALL : WIDE)) &&
      !this.used.has(this.index(p))
    );
  }
  private ways(p: Vector3): number[] {
    return DIRS.flatMap((d, i) => (this.free(add(p, d, 1)) ? [i] : []));
  }

  private grow(nodes: number, ms: number): void {
    for (const p of this.pipes) {
      if (!p.alive) continue;
      p.part += nodes;
      while (p.alive && p.part >= 1) this.arrive(p);
    }
    let alive = this.pipes.filter((p) => p.alive).length;
    while (alive < CONCURRENT && this.started < PER_SCREEN && this.start())
      alive++;
    if (alive === 0 && this.full === null) this.full = ms;
  }

  /** A new pipe at a free node with a free neighbor; false if none was found: there are no more. */
  private start(): boolean {
    for (let tries = 0; tries < 200; tries++) {
      const at: Vector3 = [
        this.rnd.int(WIDE),
        this.rnd.int(TALL),
        this.rnd.int(WIDE),
      ];
      if (!this.free(at)) continue;
      const ways = this.ways(at);
      if (ways.length === 0) continue;
      const dir = ways[this.rnd.int(ways.length)];
      this.used.add(this.index(at));
      this.used.add(this.index(add(at, DIRS[dir], 1)));
      // Dealt as cards are: none comes again before all have.
      if (this.deck.length === 0) this.deck = MATERIALS.slice();
      const [[color, reflectivity]] = this.deck.splice(
        this.rnd.int(this.deck.length),
        1,
      );
      this.pipes.push({
        from: at,
        at,
        dir,
        part: 0,
        color,
        reflectivity,
        balls: this.rnd.next() < 0.5,
        alive: true,
      });
      this.started++;
      return true;
    }
    this.started = PER_SCREEN;
    return false;
  }

  /** It's at the next node: on, around a corner, or that's its end. */
  private arrive(p: Pipe): void {
    p.at = add(p.at, DIRS[p.dir], 1);
    p.part -= 1;
    const ways = this.ways(p.at);
    const on = ways.includes(p.dir) && this.rnd.next() < STRAIGHT;
    const next = on ? p.dir : ways[this.rnd.int(Math.max(1, ways.length))];
    if (next === p.dir) {
      this.used.add(this.index(add(p.at, DIRS[next], 1)));
      return;
    }
    this.done.push(this.capsule(p, p.from, p.at, RADIUS));
    if (next === undefined) {
      p.alive = false;
      return;
    }
    if (p.balls) this.done.push(this.capsule(p, p.at, p.at, BALL));
    this.used.add(this.index(add(p.at, DIRS[next], 1)));
    p.from = p.at;
    p.dir = next;
  }

  /** The run under way, as far as it is. */
  private run(p: Pipe): Capsule {
    return this.capsule(p, p.from, add(p.at, DIRS[p.dir], p.part), RADIUS);
  }

  /** In the world: the grid's middle is over its origin. */
  private capsule(
    p: Pipe,
    from: Vector3,
    to: Vector3,
    Radius: number,
  ): Capsule {
    const middle: Vector3 = [-(WIDE - 1) / 2, 0, -(WIDE - 1) / 2];
    return {
      From: add(from, middle, 1),
      To: add(to, middle, 1),
      Radius,
      Color: p.color,
      Reflectivity: p.reflectivity,
    };
  }
}
