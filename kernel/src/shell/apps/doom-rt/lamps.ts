// The lamps of a level of Doom's: one before every so much of a wall or flat
// that shines (materials.ts). They stay with what they're on, as bright as
// its room is. And which lamps a frame gets, of all there are.
import type { PointLight, Vector3 } from "@/gfx";
import { sectorIndexAt } from "@/doom/map/subsectorQuery";
import type { MapData } from "@/doom/map/mapSetup";
import { FRACUNIT } from "./level";
import type { Level, Piece, Wall } from "./level";
import { flatMaterial, wallMaterial } from "./materials";
import type { Lamp } from "./materials";

/** Lamps a frame has, at most. */
export const LAMPS = 32;
/** How far before what shines a lamp hangs, and how near each other two of a color are one. */
const BEFORE = 11;
const NEAR = 44;

type Fixture = {
  x: number;
  z: number;
  sector: number;
  lamp: Lamp;
  /** On a wall, a ceiling or a floor. */
  wall: Wall | null;
  ceiling: boolean;
  /** The flat it's there for: a floor can become another. */
  flat: string;
};

export class Fixtures {
  private readonly all: Fixture[] = [];

  constructor(
    private readonly map: MapData,
    private readonly level: Level,
  ) {
    const pieces: Piece[][] = map.sectors.map(() => []);
    for (const p of level.pieces) pieces[p.sector].push(p);
    map.sectors.forEach((s, i) => {
      this.under(i, pieces[i], s.ceilingpic, true);
      this.under(i, pieces[i], level.floorFlat[i], false);
    });
    for (const w of level.walls) this.along(w);
  }

  private add(f: Fixture): void {
    const near = this.all.some(
      (o) =>
        o.lamp.Color === f.lamp.Color &&
        o.ceiling === f.ceiling &&
        (o.wall === null) === (f.wall === null) &&
        o.sector === f.sector &&
        Math.hypot(o.x - f.x, o.z - f.z) < NEAR,
    );
    if (!near) this.all.push(f);
  }

  /** Those of a sector's floor or ceiling: on a grid, or in the middle of a small one. */
  private under(
    sector: number,
    pieces: Piece[],
    flat: string,
    ceiling: boolean,
  ): void {
    const { lamp } = flatMaterial(flat);
    if (lamp === undefined || pieces.length === 0) return;
    const { map } = this;
    const [x0, y0, x1, y1] = bounds(pieces.flatMap((p) => p.corners));
    const nx = Math.max(1, Math.round((x1 - x0) / lamp.every));
    const ny = Math.max(1, Math.round((y1 - y0) / lamp.every));
    const at = (x: number, y: number): void =>
      this.add({ x, z: -y, sector, lamp, wall: null, ceiling, flat });
    let some = false;
    for (let i = 0; i < nx; i++)
      for (let j = 0; j < ny; j++) {
        const x = x0 + ((i + 0.5) * (x1 - x0)) / nx;
        const y = y0 + ((j + 0.5) * (y1 - y0)) / ny;
        const [fx, fy] = [x * FRACUNIT, y * FRACUNIT];
        const { nodes, subsectorSectors } = map;
        if (sectorIndexAt(fx | 0, fy | 0, nodes, subsectorSectors) !== sector)
          continue;
        some = true;
        at(x, y);
      }
    if (some) return;
    // Nothing of it is there (a ring, or several apart): each piece that's big enough.
    const size = (p: Piece): number => {
      const [a, b, c, d] = bounds(p.corners);
      return Math.min(c - a, d - b);
    };
    const most = Math.max(...pieces.map(size));
    for (const p of pieces) {
      if (size(p) < most / 2) continue;
      const n = p.corners.length / 2;
      let [x, y] = [0, 0];
      p.corners.forEach((v, i) => {
        if (i % 2 === 0) x += v / n;
        else y += v / n;
      });
      at(x, y);
    }
  }

  private along(w: Wall): void {
    const { lamp } = wallMaterial(w.texture);
    if (lamp === undefined) return;
    const n = Math.max(1, Math.round(w.length / lamp.every));
    // To the right of the way it goes is before it.
    const [dx, dy] = [(w.x1 - w.x0) / w.length, (w.y1 - w.y0) / w.length];
    for (let i = 0; i < n; i++) {
      const at = ((i + 0.5) * w.length) / n;
      this.add({
        x: w.x0 + dx * at + dy * BEFORE,
        z: -(w.y0 + dy * at - dx * BEFORE),
        sector: w.front,
        lamp,
        wall: w,
        ceiling: false,
        flat: "",
      });
    }
  }

  /** Those that shine now. */
  shining(out: PointLight[]): void {
    const { level, map } = this;
    for (const f of this.all) {
      const [low, high] = [level.floor[f.sector], level.ceiling[f.sector]];
      let y = high - BEFORE;
      if (f.wall !== null) {
        if (f.wall.high - f.wall.low < 4) continue;
        y = (f.wall.low + f.wall.high) / 2;
      } else if (!f.ceiling) {
        if (level.floorFlat[f.sector] !== f.flat) continue;
        y = low + BEFORE;
      }
      // (In a room that's shut there's no place for one.)
      if (high - low < 2 * BEFORE) y = (low + high) / 2;
      if (high - low < 4) continue;
      const light = Math.min(1, map.sectors[f.sector].lightlevel / 208);
      out.push({
        Position: [f.x, y, f.z],
        Radius: f.lamp.Radius,
        Color: scaled(f.lamp.Color, 0.25 + 0.75 * light),
        Range: f.lamp.Range,
      });
    }
  }
}

function bounds(corners: number[]): [number, number, number, number] {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < corners.length; i += 2) {
    x0 = Math.min(x0, corners[i]);
    x1 = Math.max(x1, corners[i]);
    y0 = Math.min(y0, corners[i + 1]);
    y1 = Math.max(y1, corners[i + 1]);
  }
  return [x0, y0, x1, y1];
}

export const scaled = (c: Vector3, k: number): Vector3 => [
  c[0] * k,
  c[1] * k,
  c[2] * k,
];
/** How much a lamp gives something that far away. */
export function falloff(lamp: PointLight, distance: number): number {
  const near = 1 - (distance / lamp.Range) ** 2;
  return near > 0 ? near * near : 0;
}

/**
 * The lamps that matter most to who's at `eye`: the bright and near ones,
 * above all of what can be seen from there (`seen`, for where one is). Those
 * that are only just among them are dimmed, so that none goes out at once.
 */
export function choose(
  lamps: PointLight[],
  eye: Vector3,
  seen: (lamp: PointLight) => boolean,
): PointLight[] {
  if (lamps.length <= LAMPS) return lamps;
  const rated = lamps.map((lamp) => {
    const { Position: p, Color: c, Range } = lamp;
    const away = Math.hypot(p[0] - eye[0], p[1] - eye[1], p[2] - eye[2]);
    const bright = Math.max(c[0], c[1], c[2]) * Range;
    const rate = (bright * Range) / (Range + away) ** 2;
    return { lamp, rate: away < Range || seen(lamp) ? rate : rate / 16 };
  });
  rated.sort((a, b) => b.rate - a.rate);
  const last = rated[LAMPS].rate;
  return rated.slice(0, LAMPS).map(({ lamp, rate }) => {
    const k = Math.min(1, (rate / last - 1) * 3);
    return k === 1 ? lamp : { ...lamp, Color: scaled(lamp.Color, k) };
  });
}
