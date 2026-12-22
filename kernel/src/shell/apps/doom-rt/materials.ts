// What Doom's pictures are made of, for the ray tracer: which walls and
// flats shine and which are mirrors, a little; and what light their lamps
// and its things give. The WAD says nothing of it: these tables do, by the
// pictures' names, and all of how the levels look is tuned here.
import type { Vector3 } from "@/gfx";

/** A lamp something has. */
export type Lamp = {
  Color: Vector3;
  Range: number;
  Radius: number;
};
export type Material = {
  /** How much of its own color shines by itself: 1 is as if in full light. */
  emission?: number;
  /** How much of a mirror it is. */
  reflectivity?: number;
  liquid?: true;
  /** Lamps before it, one every so many units. */
  lamp?: Lamp & { every: number };
};

const DULL: Material = {};
const TUBE: Material = {
  emission: 1.8,
  lamp: { Color: [0.62, 0.62, 0.58], Range: 300, Radius: 8, every: 96 },
};
const BLUE: Material = {
  emission: 1.8,
  lamp: { Color: [0.1, 0.16, 0.8], Range: 260, Radius: 8, every: 96 },
};
const WARM: Material = {
  emission: 2.4,
  lamp: { Color: [0.75, 0.58, 0.4], Range: 340, Radius: 10, every: 144 },
};
const RED: Material = {
  emission: 2,
  lamp: { Color: [0.8, 0.12, 0.07], Range: 300, Radius: 10, every: 144 },
};
const SLIME: Material = {
  emission: 0.35,
  reflectivity: 0.5,
  liquid: true,
  lamp: { Color: [0.07, 0.24, 0.05], Range: 260, Radius: 24, every: 224 },
};
const WATER: Material = { reflectivity: 0.55, liquid: true };
const BLOOD: Material = { reflectivity: 0.45, liquid: true };
const LAVA: Material = {
  emission: 0.9,
  reflectivity: 0.15,
  liquid: true,
  lamp: { Color: [0.7, 0.2, 0.04], Range: 280, Radius: 24, every: 192 },
};
const SCREENS: Material = { emission: 0.5, reflectivity: 0.05 };
const METAL: Material = { reflectivity: 0.12 };
const POLISHED: Material = { reflectivity: 0.2 };
const TILES: Material = { reflectivity: 0.07 };
const KEY_STRIP: Material = { emission: 0.7 };

const FLATS: Record<string, Material> = {
  NUKAGE1: SLIME,
  NUKAGE2: SLIME,
  NUKAGE3: SLIME,
  FWATER1: WATER,
  FWATER2: WATER,
  FWATER3: WATER,
  FWATER4: WATER,
  BLOOD1: BLOOD,
  BLOOD2: BLOOD,
  BLOOD3: BLOOD,
  LAVA1: LAVA,
  LAVA2: LAVA,
  LAVA3: LAVA,
  LAVA4: LAVA,
  TLITE6_1: WARM,
  TLITE6_4: WARM,
  TLITE6_5: RED,
  TLITE6_6: WARM,
  CEIL1_2: WARM,
  CEIL1_3: WARM,
  FLOOR1_7: RED,
  FLAT2: {
    emission: 1.8,
    lamp: { Color: [0.7, 0.7, 0.68], Range: 320, Radius: 10, every: 144 },
  },
  FLAT17: {
    emission: 1.8,
    lamp: { Color: [0.7, 0.7, 0.68], Range: 320, Radius: 10, every: 144 },
  },
  FLAT22: BLUE,
  CONS1_1: SCREENS,
  CONS1_5: SCREENS,
  CONS1_7: SCREENS,
  // Floors that are walked on until they shine.
  FLAT23: POLISHED,
  FLAT14: TILES,
  FLAT18: TILES,
  FLAT20: TILES,
  FLOOR0_6: TILES,
  FLOOR1_1: TILES,
  FLOOR4_8: METAL,
  FLOOR5_1: METAL,
  CEIL4_2: TILES,
  CEIL4_3: TILES,
  STEP1: TILES,
  STEP2: TILES,
  CEIL3_5: DULL,
  CEIL5_1: DULL,
  CEIL5_2: DULL,
};

const WALLS: Record<string, Material> = {
  LITE2: { ...TUBE, emission: 1.2 },
  LITE3: TUBE,
  LITE4: TUBE,
  LITE5: TUBE,
  LITEBLU1: { emission: 1 },
  LITEBLU2: { emission: 1 },
  LITEBLU3: { ...BLUE, emission: 1.4 },
  LITEBLU4: BLUE,
  REDWALL1: { ...RED, emission: 0.9 },
  EXITSIGN: {
    emission: 1.4,
    lamp: { Color: [0.5, 0.06, 0.04], Range: 120, Radius: 6, every: 128 },
  },
  EXITDOOR: { emission: 0.4, reflectivity: 0.05 },
  // Slime runs down these, or stands at their feet.
  SLADRIP1: { emission: 0.7 },
  SLADRIP2: { emission: 0.7 },
  SLADRIP3: { emission: 0.7 },
  NUKE24: { emission: 0.4 },
  NUKEDGE1: { emission: 0.12 },
  COMP2: SCREENS,
  COMPSTA1: { emission: 0.45, reflectivity: 0.08 },
  COMPSTA2: { emission: 0.45, reflectivity: 0.08 },
  COMPTALL: { emission: 0.3, reflectivity: 0.04 },
  COMPTILE: { emission: 0.12, reflectivity: 0.03 },
  COMPUTE1: SCREENS,
  COMPUTE2: SCREENS,
  COMPUTE3: SCREENS,
  PLANET1: SCREENS,
  TEKWALL1: { emission: 0.2, reflectivity: 0.05 },
  TEKWALL2: { emission: 0.1, reflectivity: 0.05 },
  TEKWALL3: { emission: 0.1, reflectivity: 0.05 },
  TEKWALL4: { emission: 0.1, reflectivity: 0.05 },
  TEKWALL5: { emission: 0.1, reflectivity: 0.05 },
  DOORBLU: KEY_STRIP,
  DOORRED: KEY_STRIP,
  DOORYEL: KEY_STRIP,
  METAL1: METAL,
  SW1METAL: METAL,
  SW2METAL: METAL,
  SHAWN2: POLISHED,
  SW1COMM: POLISHED,
  SW2COMM: POLISHED,
  SUPPORT2: METAL,
  DOORSTOP: METAL,
  PLAT1: METAL,
  DOOR3: METAL,
  BIGDOOR1: METAL,
  COMPSPAN: TILES,
  BIGDOOR2: TILES,
  BIGDOOR4: TILES,
};

export const flatMaterial = (name: string): Material => FLATS[name] ?? DULL;
export const wallMaterial = (name: string): Material => WALLS[name] ?? DULL;

/** What a thing shines like while its picture is a bright one (Doom draws it as if in full light). */
export type Shine = Lamp & {
  /** How much brighter than in full light it's seen. */
  emission: number;
  /** Where in the picture the lamp is: 0 is its foot, 1 its top. */
  at: number;
};
const shine = (
  Color: Vector3,
  Range: number,
  emission = 1.6,
  at = 0.5,
  Radius = 6,
): Shine => ({ Color, Range, emission, at, Radius });

const FIRE = shine([1.3, 0.55, 0.15], 280, 2.6);
const PLASMA = shine([0.25, 0.45, 1.5], 260, 2.6);
const TORCH_RED = shine([1.3, 0.3, 0.12], 340, 2, 0.8, 8);
const TORCH_GREEN = shine([0.25, 1.1, 0.25], 340, 2, 0.8, 8);
const TORCH_BLUE = shine([0.2, 0.35, 1.4], 340, 2, 0.8, 8);
const TECH_LAMP = shine([1, 1, 0.95], 360, 2, 0.85, 8);
/** By the sprite's name. */
const SHINES: Record<string, Shine> = {
  // What's shot, and what comes of it.
  BAL1: FIRE,
  BAL2: shine([1.1, 0.25, 0.3], 260, 2.4),
  BAL7: shine([0.3, 1.2, 0.2], 280, 2.4),
  MISL: shine([2, 1.1, 0.4], 420, 2.6, 0.5, 14),
  PLSS: PLASMA,
  PLSE: PLASMA,
  BFS1: shine([0.4, 1.8, 0.3], 420, 2.6, 0.5, 14),
  BFE1: shine([0.6, 2.4, 0.4], 560, 2.6, 0.5, 20),
  BFE2: shine([0.3, 1.2, 0.2], 200, 2),
  PUFF: shine([0.5, 0.4, 0.2], 90, 1.6),
  BEXP: shine([2.2, 1.1, 0.35], 460, 2.6, 0.5, 14),
  TFOG: shine([0.4, 1.3, 0.4], 320, 2, 0.5, 14),
  IFOG: shine([0.4, 0.9, 0.5], 160, 1.6),
  SKUL: FIRE,
  // What stands there to give light.
  COLU: shine([1.1, 0.9, 0.5], 340, 1.8, 0.8, 8),
  CAND: shine([0.6, 0.38, 0.14], 150, 1.8, 0.9, 3),
  CBRA: shine([1, 0.62, 0.24], 300, 1.8, 0.9, 6),
  POL3: shine([0.7, 0.42, 0.15], 180, 1.4, 0.4, 4),
  FCAN: shine([1.2, 0.55, 0.16], 320, 2, 0.7, 8),
  TLMP: TECH_LAMP,
  TLP2: { ...TECH_LAMP, Range: 280 },
  TRED: TORCH_RED,
  TGRN: TORCH_GREEN,
  TBLU: TORCH_BLUE,
  SMRT: { ...TORCH_RED, Range: 260 },
  SMGT: { ...TORCH_GREEN, Range: 260 },
  SMBT: { ...TORCH_BLUE, Range: 260 },
  CEYE: shine([0.3, 0.6, 0.15], 140),
  FSKU: shine([0.9, 0.45, 0.12], 200, 1.6, 0.5),
  // What's worth having: faintly.
  BKEY: shine([0.1, 0.18, 0.7], 110),
  RKEY: shine([0.6, 0.1, 0.06], 110),
  YKEY: shine([0.55, 0.42, 0.08], 110),
  BSKU: shine([0.1, 0.18, 0.7], 110),
  RSKU: shine([0.6, 0.1, 0.06], 110),
  YSKU: shine([0.55, 0.42, 0.08], 110),
  SOUL: shine([0.15, 0.3, 0.8], 160),
  MEGA: shine([0.4, 0.5, 0.6], 160),
  PINV: shine([0.2, 0.7, 0.2], 160),
  PINS: shine([0.7, 0.15, 0.12], 150),
  PSTR: shine([0.5, 0.3, 0.2], 110),
  PVIS: shine([0.6, 0.2, 0.15], 110),
  SUIT: shine([0.3, 0.6, 0.25], 110),
  PMAP: shine([0.2, 0.4, 0.6], 110),
};
/** Bright pictures of anything else, monsters' that shoot above all. */
const FLASH = shine([1.1, 0.8, 0.4], 300, 1);

/** Pictures that aren't things' own light but armor's glint and the like: they're bright, and light nothing. */
const GLINTS = ["ARM1", "ARM2", "BON1", "BON2"];

export const shineOf = (sprite: string): Shine | null =>
  GLINTS.indexOf(sprite) >= 0 ? null : (SHINES[sprite] ?? FLASH);

/** The flash of the player's own gun, and of the ones that shoot plasma. */
export const MUZZLE: Lamp = {
  Color: [1.1, 0.8, 0.42],
  Range: 520,
  Radius: 5,
};
export const MUZZLE_PLASMA: Lamp = {
  Color: [0.3, 0.5, 1.3],
  Range: 420,
  Radius: 5,
};

/** The way the sun shines (down, and across the map), its color, and how bright everything is. */
export const SUN: { Direction: Vector3; Color: Vector3 } = {
  Direction: [-0.75, -0.65, 0.35],
  Color: [1.5, 1.2, 0.85],
};
export const EXPOSURE = 2;

/** The light that's everywhere in a room of Doom's light level (0 to 255). */
export function ambient(light: number): number {
  const l = Math.max(0, Math.min(255, light)) / 255;
  return 0.024 + 0.5 * l * l * (0.45 + 0.55 * l);
}
