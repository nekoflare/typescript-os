// The WAD's pictures as the ray tracer's textures: walls, flats and sprites,
// each made of the palette's colors when it's first asked for, and the ones
// that are animated kept in step with the game.
import { doomWad } from "jsos:intrinsics";
import { TextureTable } from "@/gfx";
import { VANILLA_FLAT_ANIMS } from "@/doom/ai/implement-animated-flats-and-textures";
import { buildSpriteFrameCache } from "@/doom/assets/build-sprite-frame-cache";
import { parsePnames } from "@/doom/assets/pnames";
import { parseTextureLump } from "@/doom/assets/texture1";
import type { TextureDefinition } from "@/doom/assets/texture1";
import type { GameplayRenderResources } from "@/doom/launcher/gameplayAssets";
import { decodePatch } from "@/doom/render/patchDraw";
import type { DecodedPatch } from "@/doom/render/patchDraw";
import { buildSpriteCatalog } from "@/doom/render/spriteCatalog";
import { parseWadDirectory } from "@/doom/wad/directory";
import { parseWadHeader } from "@/doom/wad/header";
import { LumpLookup } from "@/doom/wad/lumpLookup";

/** P_InitPicAnims's walls: the first and the last of each, every 8 tics the next. (The engine animates only flats.) */
const WALL_ANIMS = [
  ["BLODGR1", "BLODGR4"],
  ["SLADRIP1", "SLADRIP3"],
  ["BLODRIP1", "BLODRIP4"],
  ["FIREWALA", "FIREWALL"],
  ["GSTFONT1", "GSTFONT3"],
  ["FIRELAV3", "FIRELAVA"],
  ["FIREMAG1", "FIREMAG3"],
  ["FIREBLU1", "FIREBLU2"],
  ["ROCKRED1", "ROCKRED3"],
];
const ANIM_TICS = 8;

/** What of the WAD no level changes: read once. */
function open() {
  const wad = doomWad();
  const directory = parseWadDirectory(wad, parseWadHeader(wad));
  const lookup = new LumpLookup(directory);
  const sprites = buildSpriteFrameCache({ directory, wadBuffer: wad });
  const definitions = new Map<string, TextureDefinition>();
  for (const lump of ["TEXTURE1", "TEXTURE2"])
    if (lookup.hasLump(lump))
      for (const d of parseTextureLump(lookup.getLumpData(lump, wad)))
        definitions.set(d.name.toUpperCase(), d);
  return {
    wad,
    lookup,
    sprites,
    /** By sprite and frame: which picture for each way it's seen from. */
    catalog: buildSpriteCatalog(sprites.entries),
    definitions,
    pnames: parsePnames(lookup.getLumpData("PNAMES", wad)),
  };
}
let opened: ReturnType<typeof open> | null = null;

/** A sprite's picture: its texture, its size, and where in it the thing's place is. */
export type Sprite = {
  texture: number;
  width: number;
  height: number;
  left: number;
  top: number;
};

export class Pictures {
  readonly table = new TextureTable();
  private readonly wad = (opened ??= open());
  private readonly numbers = new Map<string, number>();
  private readonly sprites = new Map<number, Sprite>();
  /** The textures of an animation, and what each of them was made with. */
  private readonly anims: { textures: number[]; entries: Uint32Array[] }[] = [];
  /** The names of each animation's pictures. */
  private readonly cycles: string[][] = [];
  private step = 0;

  constructor(
    private readonly resources: GameplayRenderResources,
    private readonly palette: Uint32Array,
  ) {
    const cycle = (kind: string, all: string[], from: string, to: string) => {
      const [a, b] = [all.indexOf(from), all.indexOf(to)];
      if (a >= 0 && b > a)
        this.cycles.push(all.slice(a, b + 1).map((n) => kind + n));
    };
    const flats = Array.from(resources.flats.keys());
    for (const a of VANILLA_FLAT_ANIMS)
      cycle("flat ", flats, a.startName, a.endName);
    const walls = Array.from(resources.textures.keys());
    for (const [from, to] of WALL_ANIMS) cycle("wall ", walls, from, to);
  }

  /** The catalog of sprites: by number, then frame. */
  get catalog() {
    return this.wad.catalog;
  }

  private add(name: string): number {
    let n = this.numbers.get(name);
    if (n !== undefined) return n;
    const cycle = this.cycles.find((c) => c.indexOf(name) >= 0);
    if (cycle === undefined) {
      n = this.make(name);
      this.numbers.set(name, n);
      return n;
    }
    const textures = cycle.map((x) => this.make(x));
    cycle.forEach((x, i) => this.numbers.set(x, textures[i]));
    this.anims.push({
      textures,
      entries: textures.map((t) => this.table.Entry(t)),
    });
    this.show();
    return this.numbers.get(name)!;
  }
  private make(name: string): number {
    const { resources: res, palette } = this;
    const picture = name.slice(5);
    if (name.startsWith("flat ")) {
      const flat = res.flats.get(picture)!;
      return this.table.Add(
        64,
        64,
        Array.from({ length: 64 * 64 }, (_, i) => palette[flat[i]]),
      );
    }
    const t = res.textures.get(picture)!;
    const pixels = new Uint32Array(t.width * t.height);
    for (let x = 0; x < t.width; x++)
      for (let y = 0; y < t.height; y++)
        pixels[y * t.width + x] = palette[t.columns[x][y]];
    if (name.startsWith("hole ")) this.cut(picture, pixels);
    return this.table.Add(t.width, t.height, pixels);
  }
  /** Leaves of a wall only what its patches cover (the engine has the rest black). */
  private cut(name: string, pixels: Uint32Array): void {
    const { definitions, lookup, pnames, wad } = this.wad;
    const d = definitions.get(name)!;
    const there = new Uint8Array(pixels.length);
    for (const p of d.patches) {
      const patch = decodePatch(
        lookup.getLumpData(pnames[p.patchIndex].toUpperCase(), wad),
      );
      eachPixel(patch, (x, y) => {
        const [tx, ty] = [x + p.originX, y + p.originY];
        if (tx >= 0 && tx < d.width && ty >= 0 && ty < d.height)
          there[ty * d.width + tx] = 1;
      });
    }
    for (let i = 0; i < pixels.length; i++) if (!there[i]) pixels[i] = 0;
  }

  /** The number of a wall's texture; and of one with holes. -1: there's none of that name. */
  wall(name: string): number {
    return this.resources.textures.has(name) ? this.add("wall " + name) : -1;
  }
  holed(name: string): number {
    return this.resources.textures.has(name) ? this.add("hole " + name) : -1;
  }
  flat(name: string): number {
    return this.resources.flats.has(name) ? this.add("flat " + name) : -1;
  }
  height(wall: string): number {
    return this.resources.textures.get(wall)?.height ?? 0;
  }

  /** The sky's: Doom's columns go the other way around than the ray tracer's. */
  sky(): number {
    const t = this.resources.skyTexture!;
    const { palette } = this;
    const pixels = new Uint32Array(t.width * t.height);
    for (let x = 0; x < t.width; x++)
      for (let y = 0; y < t.height; y++)
        pixels[y * t.width + x] = palette[t.columns[t.width - 1 - x][y]];
    return this.table.Add(t.width, t.height, pixels);
  }

  sprite(lump: number): Sprite {
    let s = this.sprites.get(lump);
    if (s === undefined) {
      const { sprites, wad } = this.wad;
      const { offset, size } = sprites.entries[lump];
      const patch = decodePatch(wad.subarray(offset, offset + size));
      const { width, height, leftOffset, topOffset } = patch.header;
      const pixels = new Uint32Array(width * height);
      eachPixel(patch, (x, y, c) => {
        if (y < height) pixels[y * width + x] = this.palette[c];
      });
      s = {
        texture: this.table.Add(width, height, pixels),
        width,
        height,
        left: leftOffset,
        top: topOffset,
      };
      this.sprites.set(lump, s);
    }
    return s;
  }

  /** What's animated shows what it does at this time of the level (tics). */
  animate(levelTime: number): void {
    const step = Math.floor(levelTime / ANIM_TICS);
    if (step === this.step) return;
    this.step = step;
    this.show();
  }
  private show(): void {
    for (const { textures, entries } of this.anims)
      textures.forEach((t, i) =>
        this.table.Show(t, entries[(i + this.step) % entries.length]),
      );
  }
}

function eachPixel(
  patch: DecodedPatch,
  each: (x: number, y: number, color: number) => void,
): void {
  patch.columns.forEach((posts, x) => {
    for (const { topDelta, length, pixels } of posts)
      for (let i = 0; i < length; i++) each(x, topDelta + i, pixels[i]);
  });
}
