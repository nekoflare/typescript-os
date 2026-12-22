// Doom's running game as a scene for the ray tracer (@/gfx's triangles.ts):
// the level (level.ts), and everything that's in it, monsters, things and
// what's shot, as the upright pictures they are in Doom, turned to the eye;
// and the light of all that shines.
import {
  FUZZ,
  MASKED,
  MatrixLookAtRH,
  NO_CAMERA,
  NO_SHADOW,
  ROUND,
  TRIANGLE,
  TriangleAccelerationStructure,
} from "@/gfx";
import type { DeviceContext, Matrix, PointLight, Rect, Vector3 } from "@/gfx";
import type { GameRuntime } from "@/doom/launcher/gameRuntime";
import { isRejected } from "@/doom/map/reject";
import { sectorIndexAt } from "@/doom/map/subsectorQuery";
import { WeaponType } from "@/doom/player/playerSpawn";
import { VANILLA_SPRNAMES } from "@/doom/render/spriteCatalog";
import { FF_FRAMEMASK, FF_FULLBRIGHT } from "@/doom/render/spriteProjection";
import { MF_NOBLOCKMAP, MF_NOSECTOR, MF_SHADOW } from "@/doom/world/mobj";
import type { Mobj } from "@/doom/world/mobj";
import { REMOVED } from "@/doom/world/thinkers";
import { Fixtures, choose, falloff, scaled } from "./lamps";
import { FRACUNIT, GROW, Level } from "./level";
import {
  EXPOSURE,
  MUZZLE,
  MUZZLE_PLASMA,
  SUN,
  ambient,
  shineOf,
} from "./materials";
import { Pictures } from "./pictures";
import type { Sprite } from "./pictures";

const TICRATE = 35;
/** An angle of Doom's (a whole turn is 2^32) in radians. */
const BAM = (2 * Math.PI) / 2 ** 32;
/** From the middle of the picture up, a step ahead: half of the 168 rows Doom has over its status bar, of which 160 are a step. */
const UP = 84 / 160;
/** Doom's pixels are so many times as tall as they're wide. */
const TALL = 1.2;
/** Who moves further than this in a tic was put there (a teleporter). */
const JUMP = 100;
/** What hits a wall is drawn this much nearer to the eye, not to be cut by it. */
const NEARER = 10;
/** Light levels a step of extralight (a gun's flash) is. */
const EXTRA = 16;

/** Where something was a tic ago, and is. */
type Place = { was: Vector3; is: Vector3; tic: number };

const place = (m: Mobj): Vector3 => [
  m.x / FRACUNIT,
  m.z / FRACUNIT,
  -m.y / FRACUNIT,
];
const between = ({ was, is }: Place, alpha: number): Vector3 => [
  was[0] + (is[0] - was[0]) * alpha,
  was[1] + (is[1] - was[1]) * alpha,
  was[2] + (is[2] - was[2]) * alpha,
];

export class DoomScene {
  /** How lit the player's own spot is (0.15 to 1): the weapon in hand is as bright. */
  brightness = 1;

  private readonly pictures: Pictures;
  private readonly sky: number;
  private readonly level: Level;
  private readonly fixtures: Fixtures;
  private readonly things = new TriangleAccelerationStructure();
  private triangles = new Float32Array(512 * TRIANGLE);
  private count = 0;
  private readonly light: Float32Array;
  private readonly places = new Map<Mobj, Place>();
  private readonly view = { was: 0, is: 0, height: 0, before: 0 };
  private tics = 0;

  /** For one level of a game; `palette`: 256 colors 0xAARRGGBB. */
  constructor(
    readonly runtime: GameRuntime,
    palette: Uint32Array,
  ) {
    const { mapData, renderResources } = runtime.session;
    this.pictures = new Pictures(renderResources, palette);
    this.sky = this.pictures.sky();
    this.level = new Level(runtime, this.pictures);
    this.fixtures = new Fixtures(mapData, this.level);
    this.light = new Float32Array(mapData.sectors.length);
    this.pictures.animate(runtime.levelTime);
    this.remember();
    this.view.was = this.view.is;
    this.view.before = this.view.height;
  }

  /** After each of the game's tics. */
  tick(): void {
    this.tics++;
    this.level.tick();
    this.pictures.animate(this.runtime.levelTime);
    this.remember();
  }

  /** Takes where everything is now. */
  private remember(): void {
    const { places, tics, view } = this;
    const { player } = this.runtime;
    for (const m of this.runtime.allMobjs()) {
      const is = place(m);
      const p = places.get(m);
      if (p === undefined) {
        places.set(m, { was: is, is, tic: tics });
        continue;
      }
      const jumped =
        Math.abs(is[0] - p.is[0]) + Math.abs(is[2] - p.is[2]) > JUMP;
      p.was = jumped ? is : p.is;
      p.is = is;
      p.tic = tics;
    }
    places.forEach((p, m) => {
      if (p.tic !== tics) places.delete(m);
    });
    if (player.mo === null) return;
    view.was = view.is;
    view.is = player.mo.angle;
    view.before = view.height;
    view.height = player.viewz / FRACUNIT;
    const own = places.get(player.mo);
    if (own === undefined || own.was !== own.is) return;
    view.was = view.is;
    view.before = view.height;
  }

  draw(context: DeviceContext, dest: Rect, alpha: number): void {
    const { runtime, level, light, view, pictures } = this;
    const { player, session } = runtime;
    const { mapData: map } = session;
    const own = player.mo === null ? undefined : this.places.get(player.mo);
    if (player.mo === null || own === undefined) return;
    level.update(alpha);

    const [x, , z] = between(own, alpha);
    const eye: Vector3 = [
      x,
      view.before + (view.height - view.before) * alpha,
      z,
    ];
    // (The shorter way around.)
    const turn = (view.is - view.was) | 0;
    const angle = (view.was + turn * alpha) * BAM;
    const ahead: Vector3 = [Math.cos(angle), 0, -Math.sin(angle)];
    context.SetTransform(
      "VIEW",
      MatrixLookAtRH(eye, [x + ahead[0], eye[1], z + ahead[2]], [0, 1, 0]),
    );
    const aspect = (dest.x1 - dest.x0) / (dest.y1 - dest.y0);
    context.SetTransform("PROJECTION", projection(aspect));

    // With light amplification goggles, or invulnerable, everything's lit.
    const all = player.fixedcolormap !== 0;
    map.sectors.forEach((s, i) => {
      light[i] = ambient(all ? 255 : s.lightlevel);
    });

    const lamps: PointLight[] = [];
    this.fixtures.shining(lamps);
    this.count = 0;
    this.places.forEach((p, m) => this.thing(m, p, eye, ahead, alpha, lamps));
    this.things.Build(this.triangles, this.count);
    if (player.extralight > 0) lamps.push(this.muzzle(eye, ahead));
    const at = this.sector(eye[0], eye[2]);
    const Lights = choose(
      lamps,
      eye,
      (l) =>
        !isRejected(map.reject, at, this.sector(l.Position[0], l.Position[2])),
    );
    this.brightness = this.lit(eye, at, Lights);

    context.DispatchTriangleRays({
      Level: level.structure,
      Things: this.things,
      Textures: pictures.table,
      Ambient: light,
      Lights,
      Sun: SUN,
      Sky: this.sky,
      Exposure: EXPOSURE,
      MaxTraceRecursionDepth: 2,
      SampleCount: 4,
      GlobalIllumination: true,
      Time: (runtime.levelTime + alpha) / TICRATE,
      Dest: dest,
    });
  }

  private sector(x: number, z: number): number {
    const { nodes, subsectorSectors } = this.runtime.session.mapData;
    const [fx, fy] = [(x * FRACUNIT) | 0, (-z * FRACUNIT) | 0];
    return sectorIndexAt(fx, fy, nodes, subsectorSectors);
  }

  /** The flash of the player's gun: a lamp before its barrel. */
  private muzzle(eye: Vector3, ahead: Vector3): PointLight {
    const { extralight, readyweapon } = this.runtime.player;
    const plasma =
      readyweapon === WeaponType.PLASMA || readyweapon === WeaponType.BFG;
    const lamp = plasma ? MUZZLE_PLASMA : MUZZLE;
    return {
      Position: [eye[0] + ahead[0] * 20, eye[1] - 10, eye[2] + ahead[2] * 20],
      Radius: lamp.Radius,
      Color: scaled(lamp.Color, extralight),
      Range: lamp.Range,
    };
  }

  /** How bright the ray tracer would have something white where the eye is, but for shadows. */
  private lit(eye: Vector3, sector: number, lamps: PointLight[]): number {
    const { player, session } = this.runtime;
    const { lightlevel, ceilingpic } = session.mapData.sectors[sector];
    if (player.fixedcolormap !== 0) return 1;
    let l = ambient(lightlevel + player.extralight * EXTRA);
    if (ceilingpic === "F_SKY1") l += 0.5;
    for (const lamp of lamps) {
      const [x, y, z] = lamp.Position;
      const d = Math.hypot(x - eye[0], y - eye[1], z - eye[2]);
      const [r, g, b] = lamp.Color;
      l += (0.6 * falloff(lamp, d) * (r + g + b)) / 3;
    }
    const s = l * EXPOSURE;
    const seen = Math.sqrt((s * (1 + s / 16)) / (1 + s));
    return Math.max(0.15, Math.min(1, seen * 1.3));
  }

  // ---- things

  /** Something's picture, and its light if it has one. */
  private thing(
    m: Mobj,
    p: Place,
    eye: Vector3,
    ahead: Vector3,
    alpha: number,
    lamps: PointLight[],
  ): void {
    if (m.action === REMOVED || (m.flags & MF_NOSECTOR) !== 0) return;
    const { player } = this.runtime;
    const mine = m === player.mo;
    const frame =
      this.pictures.catalog[m.sprite]?.frames[m.frame & FF_FRAMEMASK];
    if (frame === undefined) return;
    let [x, y, z] = between(p, alpha);
    // Turned to the eye; the player's own, to who'd look back at them.
    let dx = mine ? ahead[0] : eye[0] - x;
    let dz = mine ? ahead[2] : eye[2] - z;
    const far = Math.hypot(dx, dz);
    if (far < 0.01) [dx, dz] = [-ahead[0], -ahead[2]];
    else [dx, dz] = [dx / far, dz / far];
    // Which of its eight sides that is (R_ProjectSprite).
    const from = Math.atan2(dz, -dx) / BAM;
    const side = frame.rotate
      ? ((from - m.angle + 0x90000000) >>> 0) >>> 29
      : 0;
    const picture = this.pictures.sprite(frame.lump[side]);

    // It stands on the floor, all of it: Doom draws its lowest rows over that.
    let low = y + picture.top - picture.height;
    const floor = m.floorz / FRACUNIT;
    if (y >= floor && low < floor) low = floor;
    let size = 1;
    if ((m.flags & MF_NOBLOCKMAP) !== 0 && far > 4 * NEARER) {
      size = (far - NEARER) / far;
      x += dx * NEARER;
      z += dz * NEARER;
      low = eye[1] + (low - eye[1]) * size;
    }

    const bright = (m.frame & FF_FULLBRIGHT) !== 0;
    const shine = bright ? shineOf(VANILLA_SPRNAMES[m.sprite]) : null;
    const flags =
      MASKED |
      ROUND |
      (mine ? NO_CAMERA : 0) |
      (shine !== null ? NO_SHADOW : 0) |
      ((m.flags & MF_SHADOW) !== 0 ? FUZZ : 0);
    const emission = shine?.emission ?? (bright ? 1 : 0);
    const group = this.sector(p.is[0], p.is[2]);
    const flip = frame.flip[side];
    // What's right of it as it's seen.
    this.stand(x, low, z, dz, -dx, size, picture, flip, flags, emission, group);
    if (shine !== null)
      lamps.push({
        Position: [x, low + picture.height * shine.at * size, z],
        Radius: shine.Radius,
        Color: shine.Color,
        Range: shine.Range,
      });
  }

  /** Two triangles: an upright picture whose place is x, z, and its lower edge at `low`; `rx`, `rz` is the way to its right. */
  private stand(
    x: number,
    low: number,
    z: number,
    rx: number,
    rz: number,
    size: number,
    p: Sprite,
    flip: boolean,
    flags: number,
    emission: number,
    group: number,
  ): void {
    if ((this.count + 2) * TRIANGLE > this.triangles.length) {
      const more = new Float32Array(this.triangles.length * 2);
      more.set(this.triangles);
      this.triangles = more;
    }
    const t = this.triangles;
    const [wide, h] = [p.width * size, p.height * size];
    const left = p.left * size;
    const [xa, za] = [x - rx * left, z - rz * left];
    const [dx, dz, dy] = [rx * wide * GROW, rz * wide * GROW, h * GROW];
    // (Not quite to the edges, where the picture would begin again.)
    const [u0, u1] = flip ? [p.width - 0.01, 0.01] : [0.01, p.width - 0.01];
    const [v0, v1] = [0.01, p.height - 0.01];
    let o = this.count * TRIANGLE;
    // prettier-ignore
    t.set([
      xa, low + h, za, p.texture, dx, 0, dz, flags, 0, -dy, 0, emission,
      u0, v0, u1, v0, u0, v1, 0, group,
    ], o);
    o += TRIANGLE;
    // prettier-ignore
    t.set([
      xa + dx, low, za + dz, p.texture, -dx, 0, -dz, flags, 0, dy, 0, emission,
      u1, v1, u0, v1, u1, v0, 0, group,
    ], o);
    this.count += 2;
  }
}

/** What Doom sees: 90 degrees across if the window is 4:3 (the picture is what's over the status bar), and more if it's wider. */
function projection(aspect: number): Matrix {
  // MatrixPerspectiveFovRH's, but that a unit up is TALL times one across.
  const near = 1;
  const right = 1 / (UP * TALL * aspect);
  return [right, 0, 0, 0, 0, 1 / UP, 0, 0, 0, 0, 0, -1, 0, 0, near, 0];
}
