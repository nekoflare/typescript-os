// A level of Doom's as triangles: its walls, floors and ceilings. Every one
// that could ever be seen is there from the beginning, some with no height
// (a door's that's open, a lift's that's up), so that when something moves
// it's the same triangles, elsewhere.
//
// Doom's x is x, its height y, and its y is -z, in its units.
import {
  LIQUID,
  MASKED,
  SKY,
  TRIANGLE,
  TriangleAccelerationStructure,
} from "@/gfx";
import { NF_SUBSECTOR } from "@/doom/map/bspStructs";
import { ML_DONTPEGBOTTOM, ML_DONTPEGTOP } from "@/doom/map/lineSectorGeometry";
import type { MapData } from "@/doom/map/mapSetup";
import { isRejected } from "@/doom/map/reject";
import { sectorIndexAt } from "@/doom/map/subsectorQuery";
import type { GameRuntime } from "@/doom/launcher/gameRuntime";
import {
  initSwitchList,
  switchEpisodeForGameMode,
} from "@/doom/specials/switches";
import type { SwitchSide } from "@/doom/specials/switches";
import { flatMaterial, wallMaterial } from "./materials";
import type { Material } from "./materials";
import type { Pictures } from "./pictures";

export const FRACUNIT = 65536;
const SKY_FLAT = "F_SKY1";
/** The line special that has a wall's texture move, a unit a tic. */
const SCROLL = 48;

/**
 * How far walls go on behind floors and ceilings, and past their ends, and
 * floors past the lines they end at: where triangles only touch, a ray
 * could get through between them.
 */
const OVERLAP = 0.03;
/** The same for floors where the BSP cuts them: its lines aren't quite the walls' they came from. */
const SLACK = 1.5;
/** Two triangles that are one picture are so much bigger, not to leave a gap where they meet. */
export const GROW = 1.00001;
/** Texture coordinates keep this far from a picture's edge, so as not to begin it again. */
const INSET = 0.01;

export type Part = "middle" | "upper" | "lower" | "masked";
/** One of a line's side's walls: two triangles. */
export type Wall = {
  part: Part;
  /** The sidedef, and the sectors before and behind it (-1: none). */
  side: number;
  front: number;
  back: number;
  flags: number;
  scrolls: boolean;
  /** From its left end to its right one, seen from the front. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  length: number;
  texture: string;
  /** The first of its triangles. */
  first: number;
  /** From where to where it goes now. */
  low: number;
  high: number;
};
/** A piece of a sector's floor and ceiling: corners x and y, one after another. */
export type Piece = {
  sector: number;
  corners: number[];
  /** The first triangle of its floor; the ceiling's follow. */
  first: number;
};

export class Level {
  readonly structure = new TriangleAccelerationStructure();
  readonly walls: Wall[] = [];
  readonly pieces: Piece[] = [];
  /** Of each sector: where its floor and its ceiling are drawn, and their flats. */
  readonly floor: Float64Array;
  readonly ceiling: Float64Array;
  readonly floorFlat: string[];
  private readonly map: MapData;
  /** Where they were a tic ago, and are. */
  private readonly was: Float64Array;
  private readonly is: Float64Array;
  private readonly triangles: Float32Array;
  /** The walls and pieces each sector's heights matter to. */
  private readonly wallsOf: Wall[][];
  private readonly piecesOf: Piece[][];
  private readonly scrolling: Wall[];
  /** Walls that are switches, and the engine's side of each, whose textures change. */
  private readonly switches: { wall: Wall; shown: SwitchSide }[] = [];
  /** The engine's numbers of flats and switches' textures. */
  private readonly names: string[] = [];
  private changed = false;

  constructor(
    private readonly runtime: GameRuntime,
    private readonly pictures: Pictures,
  ) {
    const map = (this.map = runtime.session.mapData);
    const n = map.sectors.length;
    this.is = new Float64Array(n * 2);
    this.wallsOf = map.sectors.map(() => []);
    this.piecesOf = map.sectors.map(() => []);
    this.floorFlat = map.sectors.map((s) => s.floorpic);
    this.name();
    this.look();
    this.was = this.is.slice();
    this.floor = this.is.slice(0, n);
    this.ceiling = this.is.slice(n);

    let count = 0;
    const cut = (node: number, corners: number[]): void => {
      if (node & NF_SUBSECTOR) {
        for (const p of this.piecesIn(node & ~NF_SUBSECTOR, corners)) {
          p.first = count;
          count += (p.corners.length / 2 - 2) * 2;
          this.pieces.push(p);
          this.piecesOf[p.sector].push(p);
        }
        return;
      }
      const { x, y, dx, dy, children } = map.nodes[node];
      const at = [x, y, dx, dy].map((v) => v / FRACUNIT);
      const [px, py, pdx, pdy] = at;
      cut(children[0], clip(corners, px, py, pdx, pdy, SLACK));
      cut(children[1], clip(corners, px, py, -pdx, -pdy, SLACK));
    };
    // (A map of one room has no nodes.)
    cut(
      map.nodes.length > 0 ? map.nodes.length - 1 : NF_SUBSECTOR,
      around(map),
    );
    this.makeWalls(count);
    count += this.walls.length * 2;

    this.triangles = new Float32Array(count * TRIANGLE);
    for (const w of this.walls) this.writeWall(w);
    this.press();
    for (const p of this.pieces) this.writePiece(p);
    this.structure.Build(this.triangles);
    this.scrolling = this.walls.filter((w) => w.scrolls);
  }

  /**
   * The engine keeps what a floor or a switch shows now as numbers it gives
   * names in this order: sectors' floors, then the switches.
   */
  private name(): void {
    const { runtime, map, names } = this;
    const number = (name: string): number => {
      const i = names.indexOf(name);
      return i >= 0 ? i : names.push(name) - 1;
    };
    for (const s of map.sectors) number(s.floorpic);
    initSwitchList(switchEpisodeForGameMode(runtime.gameMode), number);
  }

  /** Takes the sectors' heights and floors as they are now: those whose floor is another. */
  private look(): number[] {
    const { map, is, floorFlat } = this;
    const n = map.sectors.length;
    const out: number[] = [];
    this.runtime.specials.sectors.forEach((s, i) => {
      is[i] = s.floorheight / FRACUNIT;
      is[n + i] = s.ceilingheight / FRACUNIT;
      const flat = this.names[s.floorpic];
      if (flat === floorFlat[i]) return;
      floorFlat[i] = flat;
      out.push(i);
    });
    return out;
  }

  /** After a tic of the game. */
  tick(): void {
    this.was.set(this.is);
    for (const s of this.look()) this.move(s);
    this.press();
    this.scroll();
  }

  /** Has switches show what the engine has them show. */
  private press(): void {
    for (const { wall, shown } of this.switches) {
      const name = this.names[shown[SHOWN[wall.part]]];
      if (name === undefined || name === wall.texture) continue;
      wall.texture = name;
      this.writeWall(wall);
      this.changed = true;
    }
  }

  /** Moves on the textures of walls that scroll, where the player could see one. */
  private scroll(): void {
    const { map, scrolling } = this;
    const { mo } = this.runtime.player;
    if (scrolling.length === 0 || mo === null) return;
    const { nodes, subsectorSectors, reject } = map;
    const at = sectorIndexAt(mo.x, mo.y, nodes, subsectorSectors);
    for (const w of scrolling) {
      if (isRejected(reject, at, w.front)) continue;
      this.writeWall(w);
      this.changed = true;
    }
  }

  /** Has what moves be `alpha` of the way from where it was a tic ago to where it is. */
  update(alpha: number): void {
    const { was, is, floor, ceiling } = this;
    const n = floor.length;
    for (let s = 0; s < n; s++) {
      const f = was[s] + (is[s] - was[s]) * alpha;
      const c = was[n + s] + (is[n + s] - was[n + s]) * alpha;
      if (f === floor[s] && c === ceiling[s]) continue;
      floor[s] = f;
      ceiling[s] = c;
      this.move(s);
    }
    if (!this.changed) return;
    this.changed = false;
    this.structure.Update(this.triangles);
  }
  private move(sector: number): void {
    for (const w of this.wallsOf[sector]) this.writeWall(w);
    for (const p of this.piecesOf[sector]) this.writePiece(p);
    this.changed = true;
  }

  // ---- walls

  private makeWalls(first: number): void {
    const { map, walls, wallsOf } = this;
    const switches = new Set(this.names.filter((n) => /^SW[12]/.test(n)));
    map.linedefs.forEach((line, i) => {
      const { frontsector, backsector } = map.lineSectors[i];
      const a = map.vertexes[line.v1];
      const b = map.vertexes[line.v2];
      const ends = [a.x, a.y, b.x, b.y].map((v) => v / FRACUNIT);
      const length = Math.hypot(ends[2] - ends[0], ends[3] - ends[1]);
      if (length === 0) return;
      let masked = false;
      [line.sidenum0, line.sidenum1].forEach((side, behind) => {
        if (side < 0) return;
        const def = map.sidedefs[side];
        // (A line that isn't two-sided is a wall on both sides it has.)
        const back =
          backsector < 0 ? -1 : behind === 0 ? backsector : frontsector;
        const front = def.sector;
        const [x0, y0, x1, y1] =
          behind === 0 ? ends : [ends[2], ends[3], ends[0], ends[1]];
        const add = (part: Part, texture: string): void => {
          const w: Wall = {
            part,
            side,
            front,
            back,
            flags: line.flags,
            scrolls: behind === 0 && line.special === SCROLL,
            x0,
            y0,
            x1,
            y1,
            length,
            texture,
            first: first + walls.length * 2,
            low: 0,
            high: 0,
          };
          walls.push(w);
          wallsOf[front].push(w);
          if (back >= 0 && back !== front) wallsOf[back].push(w);
          if (behind === 1 || line.special === 0 || !switches.has(texture))
            return;
          const { mo } = this.runtime.player;
          if (mo === null) return;
          const shown = this.runtime.specials.triggerLineFor(i, mo);
          if (shown.__switchSide !== undefined)
            this.switches.push({ wall: w, shown: shown.__switchSide });
        };
        if (back < 0) {
          add("middle", def.midtexture);
          return;
        }
        if (back !== front) {
          add("upper", def.toptexture);
          add("lower", def.bottomtexture);
        }
        // (Seen from behind it's the same one, so that its holes are.)
        if (def.midtexture !== "-" && !masked) {
          masked = true;
          add("masked", def.midtexture);
        }
      });
    });
  }

  private writeWall(w: Wall): void {
    const { map, pictures, floor, ceiling } = this;
    const def = map.sidedefs[w.side];
    const { front, back, part } = w;
    const [f, c] = [floor[front], ceiling[front]];
    const [bf, bc] = back < 0 ? [f, c] : [floor[back], ceiling[back]];
    const sky = map.sectors[front].ceilingpic === SKY_FLAT;
    const open = sky && back >= 0 && map.sectors[back].ceilingpic === SKY_FLAT;
    const row = def.rowoffset / FRACUNIT;
    const tall = pictures.height(w.texture);
    const pegTop = (w.flags & ML_DONTPEGTOP) !== 0;
    const pegBottom = (w.flags & ML_DONTPEGBOTTOM) !== 0;
    let low = f;
    let high = c;
    /** How high the picture's upper edge is (R_StoreWallRange). */
    let top = c;
    if (part === "middle") top = pegBottom ? f + tall : c;
    else if (part === "upper") {
      low = Math.max(bc, f);
      top = pegTop ? c : bc + tall;
    } else if (part === "lower") {
      high = Math.min(bf, c);
      top = pegBottom ? (open ? bc : c) : bf;
    } else {
      low = Math.max(f, bf);
      high = Math.min(c, bc);
      top = pegBottom ? low + tall : high;
      high = Math.min(high, top + row);
      low = Math.max(low, top + row - tall);
    }
    top += row;
    if (high < low) high = low;
    w.low = low;
    w.high = high;

    // Between two skies there's no wall, but the sky.
    const aSky = open && part === "upper";
    let material: Material = wallMaterial(w.texture);
    let texture = aSky
      ? 0
      : part === "masked"
        ? pictures.holed(w.texture)
        : pictures.wall(w.texture);
    if (texture < 0) {
      // Nothing was meant to be seen here: Doom has the flat next to it run on.
      const flat = part === "upper" ? map.sectors[front].ceilingpic : SKY_FLAT;
      const instead = flat === SKY_FLAT ? this.floorFlat[front] : flat;
      material = {};
      texture = Math.max(0, pictures.flat(instead));
    }

    let left = def.textureoffset / FRACUNIT;
    if (w.scrolls) left += this.runtime.levelTime;
    // A little more than there is, but where that would be seen.
    const more = high > low ? OVERLAP : 0;
    const over = part === "upper" || part === "middle" ? more : 0;
    const under = part === "lower" || part === "middle" ? more : 0;
    const ex = ((w.x1 - w.x0) / w.length) * more;
    const ey = ((w.y1 - w.y0) / w.length) * more;
    const [xa, xb] = [w.x0 - ex, w.x1 + ex];
    const [za, zb] = [-(w.y0 - ey), -(w.y1 + ey)];
    const [y0, y1] = [low - under, high + over];
    const [ua, ub] = [left - more, left + w.length + more];
    const va = top - y1 + (over > 0 ? 0 : INSET);
    const vb = top - y0 - (under > 0 ? 0 : INSET);
    const flags = (aSky ? SKY : 0) | (part === "masked" ? MASKED : 0);
    const { emission = 0, reflectivity = 0 } = material;
    const t = this.triangles;
    const [dx, dz] = [(xb - xa) * GROW, (zb - za) * GROW];
    const h = (y1 - y0) * GROW;
    let o = w.first * TRIANGLE;
    // prettier-ignore
    t.set([
      xa, y1, za, texture, dx, 0, dz, flags, 0, -h, 0, emission,
      ua, va, ub, va, ua, vb, reflectivity, front,
    ], o);
    o += TRIANGLE;
    // prettier-ignore
    t.set([
      xb, y0, zb, texture, -dx, 0, -dz, flags, 0, h, 0, emission,
      ub, vb, ua, vb, ub, va, reflectivity, front,
    ], o);
  }

  // ---- floors and ceilings

  /** What's left of `corners` before the walls of a subsector. */
  private piecesIn(subsector: number, corners: number[]): Piece[] {
    const { map } = this;
    const { firstseg, numsegs } = map.subsectors[subsector];
    let left = corners;
    for (let i = firstseg; i < firstseg + numsegs; i++) {
      const seg = map.segs[i];
      const line = map.linedefs[seg.linedef];
      const v = map.vertexes[line.v1];
      const way = seg.side === 0 ? 1 / FRACUNIT : -1 / FRACUNIT;
      left = clip(
        left,
        v.x / FRACUNIT,
        v.y / FRACUNIT,
        line.dx * way,
        line.dy * way,
        OVERLAP,
      );
    }
    // A subsector can go on past its sector, where one of the BSP's lines
    // isn't quite straight (E1M6 has such a place): that's another's.
    const sector = map.subsectorSectors[subsector];
    const [top, bottom, west, east] = map.sectorGroups[sector].bbox.map(
      (v) => v / FRACUNIT,
    );
    const out: Piece[] = [];
    const sides = [
      [west, top, 1, 0],
      [east, bottom, -1, 0],
      [east, top, 0, -1],
      [west, bottom, 0, 1],
    ];
    for (const [x, y, dx, dy] of sides) {
      const past = clip(left, x, y, -dx, -dy, -SLACK);
      if (past.length < 6) continue;
      const other = this.sectorAt(
        (past[0] + past[4]) / 2,
        (past[1] + past[5]) / 2,
      );
      if (other < 0 || other === sector) continue;
      out.push({
        sector: other,
        corners: clip(left, x, y, -dx, -dy, 0),
        first: 0,
      });
      left = clip(left, x, y, dx, dy, OVERLAP);
    }
    if (left.length >= 6) out.push({ sector, corners: left, first: 0 });
    return out;
  }

  /** The sector a place is in by the lines around it, not by the BSP; -1: none. */
  private sectorAt(x: number, y: number): number {
    const { map } = this;
    let nearest = Infinity;
    let side = -1;
    for (const line of map.linedefs) {
      const a = map.vertexes[line.v1];
      const [ax, ay] = [a.x / FRACUNIT, a.y / FRACUNIT];
      const [dx, dy] = [line.dx / FRACUNIT, line.dy / FRACUNIT];
      if (ay > y === ay + dy > y) continue;
      const at = ax + ((y - ay) / dy) * dx - x;
      if (at <= 0 || at >= nearest) continue;
      nearest = at;
      side = dy > 0 ? line.sidenum1 : line.sidenum0;
    }
    return side < 0 ? -1 : map.sidedefs[side].sector;
  }

  private writePiece(p: Piece): void {
    const s = p.sector;
    const n = p.corners.length / 2 - 2;
    this.writeFlat(p, p.first, this.floor[s], this.floorFlat[s]);
    const ceiling = this.map.sectors[s].ceilingpic;
    this.writeFlat(p, p.first + n, this.ceiling[s], ceiling);
  }
  private writeFlat(p: Piece, first: number, y: number, flat: string): void {
    const m = flatMaterial(flat);
    const sky = flat === SKY_FLAT;
    const flags = sky ? SKY : m.liquid === true ? LIQUID : 0;
    const texture = sky ? 0 : Math.max(0, this.pictures.flat(flat));
    const { emission = 0, reflectivity = 0 } = m;
    const c = p.corners;
    const [x, z] = [c[0], -c[1]];
    let o = first * TRIANGLE;
    for (let i = 2; i + 3 < c.length; i += 2) {
      const [xb, zb, xc, zc] = [c[i], -c[i + 1], c[i + 2], -c[i + 3]];
      // Flats lie on the map's grid: a texel is a unit.
      // prettier-ignore
      this.triangles.set([
        x, y, z, texture, xb - x, 0, zb - z, flags, xc - x, 0, zc - z, emission,
        x, z, xb, zb, xc, zc, reflectivity, p.sector,
      ], o);
      o += TRIANGLE;
    }
  }
}

/** Which of a switch's side's textures each part shows. */
const SHOWN: Record<Part, keyof SwitchSide> = {
  middle: "midtexture",
  masked: "midtexture",
  upper: "toptexture",
  lower: "bottomtexture",
};

/** A box around all of a map. */
function around(map: MapData): number[] {
  const x = map.vertexes.map((v) => v.x / FRACUNIT);
  const y = map.vertexes.map((v) => v.y / FRACUNIT);
  const [x0, x1] = [Math.min(...x) - 8, Math.max(...x) + 8];
  const [y0, y1] = [Math.min(...y) - 8, Math.max(...y) + 8];
  return [x0, y0, x0, y1, x1, y1, x1, y0];
}

/** The part of a polygon that's right of a line, or at most `slack` left of it. */
function clip(
  corners: number[],
  x: number,
  y: number,
  dx: number,
  dy: number,
  slack: number,
): number[] {
  const long = Math.hypot(dx, dy) || 1;
  const n = corners.length;
  const right = (i: number): number =>
    ((corners[i] - x) * dy - (corners[i + 1] - y) * dx) / long + slack;
  const out: number[] = [];
  for (let i = 0; i < n; i += 2) {
    const j = (i + 2) % n;
    const [a, b] = [right(i), right(j)];
    if (a >= 0) out.push(corners[i], corners[i + 1]);
    if (a >= 0 === b >= 0) continue;
    const t = a / (a - b);
    out.push(
      corners[i] + (corners[j] - corners[i]) * t,
      corners[i + 1] + (corners[j + 1] - corners[i + 1]) * t,
    );
  }
  return out;
}
