import type { Angle } from "@/doom/core/angle";
import type { Fixed } from "@/doom/core/fixed";

import { FRACUNIT, fixedMul } from "@/doom/core/fixed";
import { DoomRandom } from "@/doom/core/rng";
import { ANG45 } from "@/doom/core/angle";
import { parsePlaypal } from "@/doom/assets/playpal";
import { MAPBLOCKSHIFT } from "@/doom/map/blockmap";
import { findMapNames, parseMapBundle } from "@/doom/map/mapBundle";
import { type MapData, setupLevel } from "@/doom/map/mapSetup";
import { sectorIndexAt } from "@/doom/map/subsectorQuery";
import {
  MTF_AMBUSH,
  MTF_EASY,
  MTF_HARD,
  MTF_NORMAL,
  MTF_NOT_SINGLE,
} from "@/doom/map/things";
import { SCREENHEIGHT, SCREENWIDTH } from "@/doom/host/windowPolicy";
import {
  ANGLE_TURN,
  FORWARD_MOVE,
  SIDE_MOVE,
  packTicCommand,
} from "@/doom/input/ticcmd";
import { calcHeight, movePlayer } from "@/doom/player/movement";
import type { Player } from "@/doom/player/playerSpawn";
import {
  createPlayer,
  movePsprites,
  playerReborn,
  setupPsprites,
} from "@/doom/player/playerSpawn";
import type { WeaponStateContext } from "@/doom/player/weaponStates";
import {
  setWeaponStateContext,
  wireWeaponStateActions,
} from "@/doom/player/weaponStates";
import {
  BACKGROUND,
  CDWALLCOLORS,
  FDWALLCOLORS,
  M_ZOOMIN,
  M_ZOOMOUT,
  PLAYER_ARROW_LINES,
  THINGCOLORS,
  THIN_TRIANGLE_GUY_LINES,
  TSWALLCOLORS,
  WALLCOLORS,
  YOURCOLORS,
  automapClipMline,
  automapDoFollowPlayer,
  automapDrawFline,
  automapRotate,
  automapStart,
  automapTicker,
  createAutomapState,
} from "@/doom/ui/automap";
import type { AutomapState, Line2D } from "@/doom/ui/automap";
import { makeAssembledGameplayRenderer } from "@/doom/render/assembledGameplay";
import type { SpriteThing } from "@/doom/render/maskedPass";
import type { RenderPlayerViewResult } from "@/doom/render/renderPlayerView";
import type { DirectoryEntry } from "@/doom/wad/directory";
import { parseWadDirectory } from "@/doom/wad/directory";
import { parseWadHeader } from "@/doom/wad/header";
import { LumpLookup } from "@/doom/wad/lumpLookup";
import { createBlockThingsGrid } from "@/doom/world/checkPosition";
import type { BlockThingsGrid } from "@/doom/world/checkPosition";
import {
  MF_AMBUSH,
  MF_NOSECTOR,
  MF_SPAWNCEILING,
  MOBJINFO,
  Mobj,
  MobjType,
  ONCEILINGZ,
  ONFLOORZ,
  spawnMobj,
} from "@/doom/world/mobj";
import { REMOVED, ThinkerList } from "@/doom/world/thinkers";
import { xyMovement } from "@/doom/world/xyMovement";
import { VIEWHEIGHT, zMovement } from "@/doom/world/zMovement";
import type { LightThinker } from "@/doom/specials/lights";
import { pSpawnSpecialsLights, tickLight } from "@/doom/specials/lights";
import {
  buildLightSectors,
  cloneSectorsMutable,
} from "@/doom/specials/lightsLevel";
import type { MutableMapSector } from "@/doom/specials/lightsLevel";

import { loadGameplayRenderResources } from "./gameplayAssets";
import type { GameplayRenderResources } from "./gameplayAssets";
import { createGameplayRenderState } from "./gameplayRenderer";
import type { GameplayRenderState } from "./gameplayRenderer";

import { freeze } from "@/doom/jsos";

const THING_MARK_SCALE = 16 * FRACUNIT;

export interface LauncherResources {
  readonly directory: readonly DirectoryEntry[];
  readonly iwadPath: string;
  readonly mapNames: readonly string[];
  readonly palette: Uint8Array;
  readonly renderResources: GameplayRenderResources;
  readonly wadBuffer: Uint8Array;
}

export interface LauncherSession {
  readonly automapState: AutomapState;
  readonly blocklinks: BlockThingsGrid;
  readonly framebuffer: Uint8Array;
  readonly mapData: MapData;
  /**
   * The unfrozen runtime sector clone (same array as `mapData.sectors`,
   * exposed with its true mutable type).  The sector specials — doors,
   * floors, plats, ceilings — mutate `floorheight`/`ceilingheight`/
   * `floorpic` here; the software renderer re-reads `mapData.sectors`
   * every frame, so the moves are visible.  This is the realisation of
   * the "Substitute an unfrozen mutable copy so the sector specials
   * can run" design noted at the clone site.
   */
  readonly mutableSectors: MutableMapSector[];
  readonly mapName: string;
  readonly palette: Uint8Array;
  readonly player: Player;
  /** Bit-exact assembled `R_RenderPlayerView` for this level (writes into `framebuffer`); `leveltime` drives animated flats. */
  readonly assembledGameplayRenderer: (
    player: Player,
    leveltime: number,
  ) => RenderPlayerViewResult;
  readonly renderResources: GameplayRenderResources;
  readonly renderState: GameplayRenderState;
  readonly thinkerList: ThinkerList;
  readonly doomRandom: DoomRandom;
  /** Vanilla sector-light-special thinkers (P_SpawnSpecials light branch), ticked once per tic in spawn order. */
  readonly lightThinkers: LightThinker[];
  /** Shared weapon-psprite state context (`leveltime` updated each tic before `P_MovePsprites`). */
  readonly weaponStateContext: WeaponStateContext;
  levelTime: number;
  showAutomap: boolean;
}

export interface LauncherSessionOptions {
  readonly mapName: string;
  readonly skill: number;
}

export interface LauncherInputState {
  readonly backward: boolean;
  readonly forward: boolean;
  readonly quitRequested: boolean;
  readonly run: boolean;
  readonly strafeLeft: boolean;
  readonly strafeRight: boolean;
  readonly toggleMap: boolean;
  readonly toggleFollow: boolean;
  readonly turnLeft: boolean;
  readonly turnRight: boolean;
  readonly zoomIn: boolean;
  readonly zoomOut: boolean;
}

export const EMPTY_LAUNCHER_INPUT: LauncherInputState = freeze({
  backward: false,
  forward: false,
  quitRequested: false,
  run: false,
  strafeLeft: false,
  strafeRight: false,
  toggleMap: false,
  toggleFollow: false,
  turnLeft: false,
  turnRight: false,
  zoomIn: false,
  zoomOut: false,
});

/** The resources of an IWAD already in memory (TypeScriptOS: the kernel's, from doomWad()). */
export function loadLauncherResources(
  wadBuffer: Uint8Array,
  iwadPath = "DOOM1.WAD",
): LauncherResources {
  const wadDirectory = parseWadDirectory(wadBuffer, parseWadHeader(wadBuffer));
  const wadLookup = new LumpLookup(wadDirectory);
  const palette = parsePlaypal(wadLookup.getLumpData("PLAYPAL", wadBuffer))[0]!;
  const renderResources = loadGameplayRenderResources(wadDirectory, wadBuffer);

  return freeze({
    directory: wadDirectory,
    iwadPath,
    mapNames: findMapNames(wadDirectory),
    palette,
    renderResources,
    wadBuffer,
  });
}

export function createLauncherSession(
  resources: LauncherResources,
  options: LauncherSessionOptions,
): LauncherSession {
  validateSkill(options.skill);

  const mapName = options.mapName.toUpperCase();
  // Vanilla `sector_t` is mutable; the parsed sectors are frozen
  // (parse-layer pin). Substitute an unfrozen mutable copy so the
  // sector specials can run while `parseSectors`' own output stays
  // frozen. The renderer re-snapshots sectors per frame, so the
  // mutated light levels flow through with no renderer change.
  const parsedMap = setupLevel(
    parseMapBundle(resources.directory, resources.wadBuffer, mapName),
  );
  const mutableSectors = cloneSectorsMutable(parsedMap.sectors);
  const mapData: MapData = { ...parsedMap, sectors: mutableSectors };
  const thinkerList = new ThinkerList();
  const doomRandom = new DoomRandom();
  const blocklinks = createBlockThingsGrid(
    mapData.blockmap.columns,
    mapData.blockmap.rows,
  );
  const player = createPlayer();

  doomRandom.clearRandom();
  playerReborn(player);

  let playerSpawned = false;
  const skillFlag = skillFlagForGameskill(options.skill);

  for (const mapThing of mapData.things) {
    if (mapThing.type === 1) {
      if (!playerSpawned) {
        const playerMapObject = spawnMapThing(
          mapThing,
          MobjType.PLAYER,
          mapData,
          thinkerList,
          doomRandom,
          options.skill,
        );
        playerMapObject.player = player;
        player.health = playerMapObject.health;
        player.mo = playerMapObject;
        player.viewheight = VIEWHEIGHT;
        player.deltaviewheight = 0;
        player.viewz = (playerMapObject.z + player.viewheight) | 0;
        linkThingToBlockmap(playerMapObject, mapData, blocklinks);
        playerSpawned = true;
      }
      continue;
    }

    if (mapThing.type >= 2 && mapThing.type <= 4) {
      continue;
    }

    if (mapThing.type === 11) {
      continue;
    }

    if ((mapThing.options & MTF_NOT_SINGLE) !== 0) {
      continue;
    }

    if ((mapThing.options & skillFlag) === 0) {
      continue;
    }

    const mapObjectType = findMapObjectType(mapThing.type);

    if (mapObjectType === null) {
      throw new RangeError(
        `No map object type exists for doomednum ${mapThing.type}.`,
      );
    }

    const mapObject = spawnMapThing(
      mapThing,
      mapObjectType,
      mapData,
      thinkerList,
      doomRandom,
      options.skill,
    );
    linkThingToBlockmap(mapObject, mapData, blocklinks);
  }

  if (!playerSpawned || player.mo === null) {
    throw new Error(`Player 1 start was not spawned for ${mapName}.`);
  }

  // P_SpawnSpecials (light branch) — vanilla runs this after the
  // map-thing spawn loop. C1 emulates gameversion 1.9 (> exe_doom_1_2),
  // so the v1.4-beta fireFlicker special is enabled. The thinkers
  // share `mapData.sectors[*]` by reference, so ticking them mutates
  // exactly what the renderer re-snapshots each frame.
  const lightThinkers = pSpawnSpecialsLights(
    buildLightSectors(mapData),
    () => doomRandom.pRandom(),
    true,
  );

  // P_SetupPsprites — vanilla P_SpawnPlayer raises the ready weapon at
  // level start. The psprite state actions read a module-level context
  // (`leveltime` for weapon bob); install it (and wire the action
  // table) before P_SetupPsprites runs the raise. DOOM1.WAD is the
  // shareware game mode; sound/noise callbacks are not needed for the
  // pistol raise (vanilla only sounds the chainsaw bring-up).
  wireWeaponStateActions();
  const weaponStateContext: WeaponStateContext = {
    leveltime: 0,
    gamemode: "shareware",
    thinkerList,
    startSound: null,
    noiseAlert: null,
  };
  setWeaponStateContext(weaponStateContext);
  setupPsprites(player);

  const automapState = createAutomapState();
  const levelKey = parseLevelKey(mapName);
  const lastLevelKey = { episode: -1, map: -1 };
  const renderState = createGameplayRenderState();

  automapState.cheating = 2;
  automapState.f_h = SCREENHEIGHT;
  automapState.f_w = SCREENWIDTH;
  automapStart(automapState, {
    episode: levelKey.episode,
    lastLevelKey,
    map: levelKey.map,
    playerX: player.mo.x,
    playerY: player.mo.y,
    vertexes: mapData.vertexes,
  });

  const framebuffer = new Uint8Array(SCREENWIDTH * SCREENHEIGHT);
  const assembledGameplayRenderer = makeAssembledGameplayRenderer({
    directory: resources.directory,
    wadBuffer: resources.wadBuffer,
    mapData,
    framebuffer,
    things: () => thingsSeen(thinkerList, mapData),
  });

  return {
    automapState,
    blocklinks,
    framebuffer,
    mapData,
    mutableSectors,
    mapName,
    palette: resources.palette,
    player,
    assembledGameplayRenderer,
    renderResources: resources.renderResources,
    renderState,
    thinkerList,
    doomRandom,
    lightThinkers,
    weaponStateContext,
    levelTime: 0,
    showAutomap: false,
  };
}

export function advanceLauncherSession(
  session: LauncherSession,
  inputState: LauncherInputState,
): void {
  if (session.player.mo === null) {
    return;
  }

  if (inputState.toggleMap) {
    session.showAutomap = !session.showAutomap;
  }

  if (inputState.toggleFollow) {
    session.automapState.followplayer =
      session.automapState.followplayer === 0 ? 1 : 0;
    if (session.automapState.followplayer !== 0) {
      automapDoFollowPlayer(
        session.automapState,
        session.player.mo.x,
        session.player.mo.y,
      );
    }
  }

  const speedIndex = inputState.run ? 1 : 0;
  const angleTurn =
    inputState.turnLeft && !inputState.turnRight
      ? ANGLE_TURN[speedIndex]!
      : inputState.turnRight && !inputState.turnLeft
        ? -ANGLE_TURN[speedIndex]!
        : 0;
  const forwardMove =
    inputState.forward && !inputState.backward
      ? FORWARD_MOVE[speedIndex]!
      : inputState.backward && !inputState.forward
        ? -FORWARD_MOVE[speedIndex]!
        : 0;
  const sideMove =
    inputState.strafeRight && !inputState.strafeLeft
      ? SIDE_MOVE[speedIndex]!
      : inputState.strafeLeft && !inputState.strafeRight
        ? -SIDE_MOVE[speedIndex]!
        : 0;

  session.player.cmd = packTicCommand(
    forwardMove,
    sideMove,
    angleTurn,
    0,
    0,
    0,
  );

  const onGround = movePlayer(session.player);
  xyMovement(
    session.player.mo,
    session.mapData,
    session.blocklinks,
    session.thinkerList,
    session.doomRandom,
  );
  zMovement(session.player.mo, session.doomRandom, session.thinkerList);
  calcHeight(
    session.player,
    session.levelTime,
    onGround && session.player.mo.z <= session.player.mo.floorz,
  );

  if (inputState.zoomIn && !inputState.zoomOut) {
    session.automapState.ftom_zoommul = M_ZOOMOUT;
    session.automapState.mtof_zoommul = M_ZOOMIN;
  } else if (inputState.zoomOut && !inputState.zoomIn) {
    session.automapState.ftom_zoommul = M_ZOOMIN;
    session.automapState.mtof_zoommul = M_ZOOMOUT;
  } else {
    session.automapState.ftom_zoommul = FRACUNIT;
    session.automapState.mtof_zoommul = FRACUNIT;
  }

  automapTicker(session.automapState, {
    playerX: session.player.mo.x,
    playerY: session.player.mo.y,
  });

  // P_RunThinkers (light branch) — vanilla ticks the thinker list
  // every tic in insertion (spawn) order; the shared P_Random stream
  // stays positioned as in vanilla.
  for (const thinker of session.lightThinkers) {
    tickLight(thinker, () => session.doomRandom.pRandom());
  }

  // P_MovePsprites — vanilla P_PlayerThink advances the weapon psprite
  // state machine every tic; the weapon bob reads `context.leveltime`
  // (the shared object installed at session setup; mutating it here
  // keeps the active weapon-state context current).
  session.weaponStateContext.leveltime = session.levelTime;
  movePsprites(session.player);

  session.levelTime += 1;
}

/** TypeScriptOS: the level's things, for the renderer, each with the sector it's in. */
function thingsSeen(thinkerList: ThinkerList, map: MapData): SpriteThing[] {
  const seen: SpriteThing[] = [];
  thinkerList.forEach((t) => {
    // (MF_NOSECTOR: not to be seen, as in no sector's list of things.)
    if (!(t instanceof Mobj) || t.action === REMOVED) return;
    if ((t.flags & MF_NOSECTOR) !== 0) return;
    const { x, y, z, angle, sprite, frame, flags } = t;
    const sector = sectorIndexAt(x, y, map.nodes, map.subsectorSectors);
    seen.push({ x, y, z, angle, sprite, frame, flags, sector });
  });
  return seen;
}

export function renderLauncherFrame(session: LauncherSession): Uint8Array {
  if (!session.showAutomap) {
    // Bit-exact assembled R_RenderPlayerView. Vanilla draws nothing
    // until the player mobj exists; mirror that with a cleared frame.
    if (session.player.mo === null) {
      session.framebuffer.fill(0);
      return session.framebuffer;
    }
    session.assembledGameplayRenderer(session.player, session.levelTime);
    return session.framebuffer;
  }

  const framebuffer = session.framebuffer;

  framebuffer.fill(BACKGROUND);

  for (
    let linedefIndex = 0;
    linedefIndex < session.mapData.linedefs.length;
    linedefIndex += 1
  ) {
    const linedef = session.mapData.linedefs[linedefIndex]!;
    const clippedLine = automapClipMline(session.automapState, {
      a: {
        x: session.mapData.vertexes[linedef.v1]!.x,
        y: session.mapData.vertexes[linedef.v1]!.y,
      },
      b: {
        x: session.mapData.vertexes[linedef.v2]!.x,
        y: session.mapData.vertexes[linedef.v2]!.y,
      },
    });

    if (clippedLine !== null) {
      automapDrawFline(
        framebuffer,
        session.automapState,
        clippedLine,
        wallColorForLinedef(session.mapData, linedefIndex),
      );
    }
  }

  if (session.automapState.cheating > 1) {
    session.thinkerList.forEach((thinker) => {
      if (!(thinker instanceof Mobj)) {
        return;
      }

      if (thinker === session.player.mo) {
        return;
      }

      drawLineCharacter(
        framebuffer,
        session.automapState,
        THIN_TRIANGLE_GUY_LINES,
        thinker.x,
        thinker.y,
        thinker.angle,
        THINGCOLORS + session.automapState.lightlev,
        THING_MARK_SCALE,
      );
    });
  }

  if (session.player.mo !== null) {
    drawLineCharacter(
      framebuffer,
      session.automapState,
      PLAYER_ARROW_LINES,
      session.player.mo.x,
      session.player.mo.y,
      session.player.mo.angle,
      YOURCOLORS,
    );
  }

  return framebuffer;
}

function drawLineCharacter(
  framebuffer: Uint8Array,
  automapState: AutomapState,
  lines: readonly Line2D[],
  centerX: Fixed,
  centerY: Fixed,
  angle: Angle,
  color: number,
  scale: Fixed = FRACUNIT,
): void {
  for (const line of lines) {
    const rotatedStart = {
      x: fixedMul(line.a.x, scale),
      y: fixedMul(line.a.y, scale),
    };
    const rotatedEnd = {
      x: fixedMul(line.b.x, scale),
      y: fixedMul(line.b.y, scale),
    };

    automapRotate(rotatedStart, angle);
    automapRotate(rotatedEnd, angle);

    const clippedLine = automapClipMline(automapState, {
      a: {
        x: (centerX + rotatedStart.x) | 0,
        y: (centerY + rotatedStart.y) | 0,
      },
      b: { x: (centerX + rotatedEnd.x) | 0, y: (centerY + rotatedEnd.y) | 0 },
    });

    if (clippedLine !== null) {
      automapDrawFline(framebuffer, automapState, clippedLine, color);
    }
  }
}

function findMapObjectType(doomednum: number): MobjType | null {
  for (
    let mapObjectType = 0;
    mapObjectType < MOBJINFO.length;
    mapObjectType += 1
  ) {
    if (MOBJINFO[mapObjectType]!.doomednum === doomednum) {
      return mapObjectType;
    }
  }

  return null;
}

function linkThingToBlockmap(
  thing: Mobj,
  mapData: MapData,
  blocklinks: BlockThingsGrid,
): void {
  refreshThingSector(thing, mapData);

  const blockX = ((thing.x - mapData.blockmap.originX) | 0) >> MAPBLOCKSHIFT;
  const blockY = ((thing.y - mapData.blockmap.originY) | 0) >> MAPBLOCKSHIFT;

  if (
    blockX < 0 ||
    blockY < 0 ||
    blockX >= mapData.blockmap.columns ||
    blockY >= mapData.blockmap.rows
  ) {
    return;
  }

  const cellIndex = blockY * mapData.blockmap.columns + blockX;

  thing.blockPrev = null;
  thing.blockNext = blocklinks[cellIndex];

  if (thing.blockNext !== null) {
    thing.blockNext.blockPrev = thing;
  }

  blocklinks[cellIndex] = thing;
}

function parseLevelKey(mapName: string): { episode: number; map: number } {
  const episodeMatch = /^E(\d)M(\d)$/i.exec(mapName);

  if (episodeMatch !== null) {
    return {
      episode: Number(episodeMatch[1]),
      map: Number(episodeMatch[2]),
    };
  }

  const mapMatch = /^MAP(\d\d)$/i.exec(mapName);

  if (mapMatch !== null) {
    return {
      episode: 0,
      map: Number(mapMatch[1]),
    };
  }

  return { episode: 0, map: 0 };
}

function refreshThingSector(thing: Mobj, mapData: MapData): void {
  const sectorIndex = sectorIndexAt(
    thing.x,
    thing.y,
    mapData.nodes,
    mapData.subsectorSectors,
  );
  const sector = mapData.sectors[sectorIndex]!;

  thing.subsector = {
    sector: {
      ceilingheight: sector.ceilingheight,
      floorheight: sector.floorheight,
    },
  };
  thing.floorz = sector.floorheight;
  thing.ceilingz = sector.ceilingheight;
}

function skillFlagForGameskill(gameskill: number): number {
  if (gameskill <= 1) {
    return MTF_EASY;
  }

  if (gameskill === 2) {
    return MTF_NORMAL;
  }

  return MTF_HARD;
}

function spawnMapThing(
  mapThing: {
    readonly angle: number;
    readonly options: number;
    readonly type: number;
    readonly x: number;
    readonly y: number;
  },
  mapObjectType: MobjType,
  mapData: MapData,
  thinkerList: ThinkerList,
  doomRandom: DoomRandom,
  gameskill: number,
): Mobj {
  const mapX = mapThing.x * FRACUNIT;
  const mapY = mapThing.y * FRACUNIT;
  const sectorIndex = sectorIndexAt(
    mapX,
    mapY,
    mapData.nodes,
    mapData.subsectorSectors,
  );
  const sector = mapData.sectors[sectorIndex]!;
  const mapObjectInfo = MOBJINFO[mapObjectType]!;
  const spawnZ =
    (mapObjectInfo.flags & MF_SPAWNCEILING) !== 0 ? ONCEILINGZ : ONFLOORZ;
  const mapObject = spawnMobj(
    mapX,
    mapY,
    spawnZ,
    mapObjectType,
    doomRandom,
    thinkerList,
    gameskill,
  );

  mapObject.subsector = {
    sector: {
      ceilingheight: sector.ceilingheight,
      floorheight: sector.floorheight,
    },
  };
  mapObject.floorz = sector.floorheight;
  mapObject.ceilingz = sector.ceilingheight;
  mapObject.z =
    spawnZ === ONCEILINGZ
      ? (sector.ceilingheight - mapObject.height) | 0
      : sector.floorheight;
  mapObject.angle = (((mapThing.angle / 45) | 0) * ANG45) >>> 0;
  mapObject.spawnpoint = {
    angle: mapThing.angle,
    options: mapThing.options,
    type: mapThing.type,
    x: mapThing.x,
    y: mapThing.y,
  };

  if ((mapThing.options & MTF_AMBUSH) !== 0) {
    mapObject.flags |= MF_AMBUSH;
  }

  return mapObject;
}

function validateSkill(skill: number): void {
  if (!Number.isInteger(skill) || skill < 1 || skill > 5) {
    throw new RangeError(`skill must be an integer from 1 to 5, got ${skill}`);
  }
}

function wallColorForLinedef(mapData: MapData, linedefIndex: number): number {
  const lineSectors = mapData.lineSectors[linedefIndex]!;

  if (lineSectors.backsector === -1) {
    return WALLCOLORS;
  }

  const frontsector = mapData.sectors[lineSectors.frontsector]!;
  const backsector = mapData.sectors[lineSectors.backsector]!;

  if (frontsector.floorheight !== backsector.floorheight) {
    return FDWALLCOLORS;
  }

  if (frontsector.ceilingheight !== backsector.ceilingheight) {
    return CDWALLCOLORS;
  }

  return TSWALLCOLORS;
}
