// Chromeball's rules: a paddle, balls and bricks on a floor, seen from above
// (x to the right, z towards the player). Everything's a rod with round ends,
// which is what's ray traced (./scene.ts), and what a ball bounces off is
// just that: the nearest point of a rod.

/** The field: its walls' middles, and where a ball is lost. */
export const LEFT = -6;
export const RIGHT = 6;
export const TOP = -8;
export const BOTTOM = 7.4;
export const WALL = 0.28;
export const BALL = 0.3;
export const PADDLE = 0.27;
export const PADDLE_Z = 5.6;
export const BRICK = 0.27;
/** Half a brick between its ends' middles. */
export const HALF = 0.38;

const COLS = 8;
const PITCH = 1.36;
const ROW = 0.86;
const FIRST_ROW = -6.5;
const LIVES = 3;
/** Units a second, at first, for each level, and at most. */
const SPEED = 7.5;
const SPEED_LEVEL = 0.7;
const SPEED_HIT = 0.045;
const SPEED_MAX = 14;
/** How fast keys move the paddle. */
const KEYS = 13;
const BALLS_MAX = 8;
const SPARKS_MAX = 48;
/** The longest a frame counts for: one that took longer slows the game. */
const LONGEST = 0.05;

export type Kind = "plastic" | "chrome" | "gold";
export type Brick = {
  x: number;
  z: number;
  kind: Kind;
  color: number;
  /** Hits it still takes. */
  hits: number;
  points: number;
};
export type Ball = { x: number; z: number; vx: number; vz: number };
/** A bit of a broken brick. */
export type Spark = {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  color: number;
  metal: boolean;
  /** Seconds it's there yet. */
  left: number;
};
export type Phase = "ready" | "playing" | "over" | "won";

/** Levels: a row a line. A letter's a color, # chrome (two hits), o gold (another ball). */
const LEVELS = [
  ["rrrrrrrr", "yyyooyyy", "gggggggg", "bbbbbbbb"],
  ["#rr##rr#", "r#yyyy#r", "yy#oo#yy", "gggggggg", "b.b..b.b"],
  ["..#oo#..", ".#pppp#.", "#pccccp#", ".#pppp#.", "o.####.o"],
  ["r.y.g.b.", ".#.#.#.#", "y.g.b.r.", "#.o.#.o.", "g.b.r.y.", ".#.#.#.#"],
  ["########", "#roggor#", "#ybbbby#", "#pccccp#", "########"],
];
const COLORS: Record<string, number> = {
  r: 0xf02424,
  y: 0xf8d020,
  g: 0x1cc838,
  b: 0x3060ff,
  p: 0xd838e0,
  c: 0x18d0e0,
};
const CHROME = 0xf0f2f8;
const GOLD = 0xffcc50;

export class Game {
  phase: Phase = "ready";
  level = 0;
  score = 0;
  lives = LIVES;
  bricks: Brick[] = [];
  balls: Ball[] = [];
  sparks: Spark[] = [];
  paddle = 0;
  /** Half the paddle, between its ends' middles. */
  half = 1.05;
  /** Where the mouse wants the paddle; null: the keys have it. */
  aim: number | null = null;
  /** The keys': -1, 0 or 1. */
  push = 0;
  private speed = SPEED;

  constructor(private readonly random: () => number = Math.random) {
    this.fill();
  }

  private fill(): void {
    const rows = LEVELS[this.level % LEVELS.length];
    this.bricks = rows.flatMap((row, r) =>
      [...row].flatMap((c, i): Brick[] => {
        if (c === ".") return [];
        const kind: Kind =
          c === "#" ? "chrome" : c === "o" ? "gold" : "plastic";
        return [
          {
            x: (i - (COLS - 1) / 2) * PITCH,
            z: FIRST_ROW + r * ROW,
            kind,
            color: { chrome: CHROME, gold: GOLD, plastic: COLORS[c] }[kind],
            hits: kind === "chrome" ? 2 : 1,
            points: { chrome: 50, gold: 100, plastic: 10 }[kind],
          },
        ];
      }),
    );
    this.serve();
  }
  /** A ball on the paddle, to be launched. */
  private serve(): void {
    this.phase = "ready";
    this.speed = Math.min(SPEED_MAX, SPEED + this.level * SPEED_LEVEL);
    this.balls = [{ x: this.paddle, z: this.rest, vx: 0, vz: 0 }];
  }
  private get rest(): number {
    return PADDLE_Z - PADDLE - BALL - 0.01;
  }

  launch(): void {
    if (this.phase !== "ready") return;
    this.phase = "playing";
    const angle = (this.random() - 0.5) * 0.9;
    for (const b of this.balls) {
      b.vx = Math.sin(angle) * this.speed;
      b.vz = -Math.cos(angle) * this.speed;
    }
  }

  /** `dt` seconds later. */
  step(dt: number): void {
    const t = Math.min(LONGEST, Math.max(0, dt));
    this.move(t);
    this.fly(t);
    if (this.phase === "ready") {
      for (const b of this.balls) b.x = this.paddle;
      return;
    }
    if (this.phase !== "playing") return;
    // Never further at once than half a ball, so nothing's passed through.
    const steps = Math.max(1, Math.ceil((this.speed * t) / (BALL / 2)));
    for (let i = 0; i < steps && this.phase === "playing"; i++)
      this.roll(t / steps);
  }

  private move(t: number): void {
    const reach = RIGHT - WALL - PADDLE - this.half;
    if (this.push !== 0) this.paddle += this.push * KEYS * t;
    else if (this.aim !== null) this.paddle = this.aim;
    this.paddle = Math.max(-reach, Math.min(reach, this.paddle));
  }

  private roll(t: number): void {
    // (Those that come of gold ones roll from the next step on.)
    for (const b of this.balls.slice()) {
      b.x += b.vx * t;
      b.z += b.vz * t;
      if (b.x < LEFT + WALL + BALL) {
        b.x = LEFT + WALL + BALL;
        b.vx = Math.abs(b.vx);
      } else if (b.x > RIGHT - WALL - BALL) {
        b.x = RIGHT - WALL - BALL;
        b.vx = -Math.abs(b.vx);
      }
      if (b.z < TOP + WALL + BALL) {
        b.z = TOP + WALL + BALL;
        b.vz = Math.abs(b.vz);
      }
      this.paddled(b);
      this.hit(b);
      this.keep(b);
    }
    this.balls = this.balls.filter((b) => b.z < BOTTOM);
    if (this.bricks.length === 0) return this.next();
    if (this.balls.length > 0) return;
    this.lives--;
    if (this.lives > 0) this.serve();
    else this.phase = "over";
  }

  /** Off the paddle a ball goes where it was hit: straight from its middle, aside from its ends. */
  private paddled(b: Ball): void {
    if (b.vz <= 0) return;
    const x = Math.max(
      this.paddle - this.half,
      Math.min(this.paddle + this.half, b.x),
    );
    if (Math.hypot(b.x - x, b.z - PADDLE_Z) > PADDLE + BALL) return;
    const off = (b.x - this.paddle) / (this.half + PADDLE + BALL);
    const angle = Math.max(-1, Math.min(1, off)) * 1.05;
    b.vx = Math.sin(angle) * this.speed;
    b.vz = -Math.cos(angle) * this.speed;
    b.z = Math.min(b.z, this.rest);
  }

  private hit(b: Ball): void {
    for (let i = 0; i < this.bricks.length; i++) {
      const k = this.bricks[i];
      const half = k.kind === "gold" ? 0 : HALF;
      const nx = b.x - Math.max(k.x - half, Math.min(k.x + half, b.x));
      const nz = b.z - k.z;
      const far = Math.hypot(nx, nz);
      const reach = this.radius(k) + BALL;
      if (far >= reach || far === 0) continue;
      const [ux, uz] = [nx / far, nz / far];
      b.x += ux * (reach - far);
      b.z += uz * (reach - far);
      const into = b.vx * ux + b.vz * uz;
      if (into >= 0) continue;
      b.vx -= 2 * into * ux;
      b.vz -= 2 * into * uz;
      this.speed = Math.min(SPEED_MAX, this.speed + SPEED_HIT);
      if (--k.hits > 0) {
        this.burst(k, 3);
        return;
      }
      this.bricks.splice(i, 1);
      this.score += k.points;
      this.burst(k, 9);
      if (k.kind === "gold" && this.balls.length < BALLS_MAX)
        this.balls.push({ x: k.x, z: k.z, vx: -b.vx, vz: b.vz });
      return;
    }
  }
  radius(k: Brick): number {
    return k.kind === "gold" ? 0.36 : BRICK;
  }

  /** As fast as all are, and never so level that it takes forever to come back. */
  private keep(b: Ball): void {
    const least = 0.25 * this.speed;
    if (Math.abs(b.vz) < least) b.vz = b.vz < 0 ? -least : least;
    const k = this.speed / Math.hypot(b.vx, b.vz);
    b.vx *= k;
    b.vz *= k;
  }

  private next(): void {
    this.level++;
    if (this.level >= LEVELS.length) {
      this.phase = "won";
      this.balls = [];
      return;
    }
    this.fill();
  }

  private burst(k: Brick, n: number): void {
    const r = (): number => this.random() - 0.5;
    for (let i = 0; i < n && this.sparks.length < SPARKS_MAX; i++)
      this.sparks.push({
        x: k.x + r() * 2 * HALF,
        y: 0.1 + this.random() * 0.2,
        z: k.z + r() * 0.3,
        vx: r() * 6,
        vy: 2.5 + this.random() * 4,
        vz: r() * 6 + 1,
        color: k.color,
        metal: k.kind !== "plastic",
        left: 1 + this.random() * 0.8,
      });
  }
  private fly(t: number): void {
    for (const s of this.sparks) {
      s.left -= t;
      s.vy -= 14 * t;
      s.x += s.vx * t;
      s.y += s.vy * t;
      s.z += s.vz * t;
      if (s.y < FLOOR + 0.08 && s.vy < 0) {
        s.y = FLOOR + 0.08;
        s.vy *= -0.55;
        s.vx *= 0.8;
        s.vz *= 0.8;
      }
    }
    this.sparks = this.sparks.filter((s) => s.left > 0);
  }

  static get levels(): number {
    return LEVELS.length;
  }
}

/** What the balls roll on: how high it is, their middles being at 0. */
export const FLOOR = -BALL;
