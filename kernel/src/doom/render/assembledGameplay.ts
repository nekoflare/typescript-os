/**
 * Level-static assembled gameplay renderer — the
 * `GameplayRenderContext` → assembled `R_RenderPlayerView` bridge that
 * lets the launcher (`renderGameplayFrame` / `bun run doom.ts`) render
 * E1M1 through the bit-exact fixed-point pipeline instead of the
 * float `worldToView` path.
 *
 * Mirrors vanilla's `P_SetupLevel` (level-static) vs per-tic
 * `R_RenderPlayerView` split: the texture / flat catalogs, viewport,
 * projection / plane / `zlight` tables, BSP scene, visplane pool, clip
 * + span scratch are built once here; the returned function maps the
 * `player_t` to a {@link SetupFramePlayer} and runs the per-frame
 * {@link makeAssembledPlayerFrameRenderer} call.
 *
 * Parity bindings (all transcribed, not invented):
 *   - viewport = `computeViewport(9, high)` — the reference
 *     `doom/default.cfg` `screenblocks 9` (the gate's authority).
 *   - `skyflatnum = R_FlatNumForName("F_SKY1")` (r_data.c).
 *   - `MapData` already uses the same `MapSeg`/`MapSubsector`/… types
 *     as {@link MapRenderTables} / `SegRenderScene`, so it satisfies
 *     them directly; `RenderBspScene = {nodes, numsubsectors}`.
 *   - sky `dc_iscale = computeSkyIscale(computePspriteIscale(viewwidth),
 *     detailshift)`, `dc_texturemid = SKY_TEXTURE_MID`, full-bright
 *     `colormaps + 0` (r_plane.c sky branch).
 *   - `zlight` rows = `materializeColormapRows(zlightLevels,
 *     LIGHTLEVELS, MAXLIGHTZ, colormaps)` (r_main.c R_InitLightTables).
 *
 * A `null` `player->mo` is a wiring error (the caller renders black
 * before reaching here) and throws — never a silent empty frame.
 *
 * Pure (given the parsed map + WAD); no Win32 or runtime dependencies.
 * Every composed piece is an independently committed + tested module.
 */

import { LIGHTLEVELS, MAXLIGHTSCALE, MAXLIGHTZ } from "./projection";
import { DetailMode, computeViewport } from "./projection";
import type { MapData } from "@/doom/map/mapSetup";
import type { Player } from "@/doom/player/playerSpawn";
import { VANILLA_PW_INVISIBILITY } from "@/doom/player/implement-god-mode-and-powerup-flags";
import { pointInSubsector } from "@/doom/map/nodeTraversal";
import { buildSpriteFrameCache } from "@/doom/assets/build-sprite-frame-cache";
import { buildSpriteCatalog } from "./spriteCatalog";
import { buildSpriteMetrics } from "./spriteMetrics";
import type { PSprite } from "./drawPsprite";
import type { PlayerPSprites } from "./drawPlayerSprites";
import { drawPlayerSprites } from "./drawPlayerSprites";
import { SCREENWIDTH } from "@/doom/host/windowPolicy";
import type { DirectoryEntry } from "@/doom/wad/directory";
import { LumpLookup } from "@/doom/wad/lumpLookup";

import { buildAssembledFlatCatalog } from "./assembledFlatCatalog";
import { makeFlatAnimation } from "./assembledFlatAnimation";
import { buildAssembledTextureCatalog } from "./assembledTextureCatalog";
import { makeAssembledPlayerFrameRenderer } from "./assembledPlayerFrame";
import { paintAssembledViewBorder } from "./assembledViewBorder";
import { decodePatch } from "./patchDraw";
import type { AssembledPlayerFrameConfig } from "./assembledPlayerFrame";
import {
  buildDiminishingLightLevelTables,
  buildPlaneProjectionTables,
  buildProjectionAngleTables,
  materializeColormapRows,
} from "./renderInitTables";
import type { RenderPlayerViewResult } from "./renderPlayerView";
import { SKY_TEXTURE_MID, computePspriteIscale, computeSkyIscale } from "./sky";
import type { SetupFramePlayer } from "./setupFrame";
import { createVisplanePool } from "./visplanes";
import { MaskedPass } from "./maskedPass";
import type { SpriteThing } from "./maskedPass";

/** Episode-1 sky flat marker (r_data.c `SKYFLATNAME`). */
const SKY_FLAT_NAME = "F_SKY1";

/** r_draw.c non-commercial view-border background flat. */
const VIEW_BORDER_BACKGROUND = "FLOOR7_2";

/** The parsed map + WAD inputs the level-static renderer binds. */
export interface AssembledGameplayDeps {
  /** Parsed WAD directory. */
  readonly directory: readonly DirectoryEntry[];
  /** Complete WAD byte buffer. */
  readonly wadBuffer: Uint8Array;
  /** The `P_SetupLevel` map (satisfies `MapRenderTables` / `SegRenderScene` / scene). */
  readonly mapData: MapData;
  /** The launcher's reused palette-indexed framebuffer (`SCREENWIDTH * SCREENHEIGHT`). */
  readonly framebuffer: Uint8Array;
  /** TypeScriptOS: whatever is in the level and may be seen. */
  readonly things: () => Iterable<SpriteThing>;
}

/**
 * Build the per-frame assembled gameplay renderer for one level. The
 * level-static catalogs / tables are built here, once; call the result
 * each tic with the player.
 *
 * @example
 * ```ts
 * const renderFrame = makeAssembledGameplayRenderer({ directory, wadBuffer, mapData, framebuffer });
 * renderFrame(player, session.levelTime); // each gameplay tic — writes into framebuffer
 * ```
 */
export function makeAssembledGameplayRenderer(
  deps: AssembledGameplayDeps,
): (player: Player, leveltime: number) => RenderPlayerViewResult {
  const textures = buildAssembledTextureCatalog(deps.directory, deps.wadBuffer);
  const flats = buildAssembledFlatCatalog(deps.directory, deps.wadBuffer);

  // Reference doom/default.cfg: screenblocks 9, high detail.
  const viewport = computeViewport(9, DetailMode.high);
  const projectionAngles = buildProjectionAngleTables(viewport);
  const planeTables = buildPlaneProjectionTables(
    viewport,
    projectionAngles.xtoviewangle,
  );
  const { scalelightLevels, zlightLevels } =
    buildDiminishingLightLevelTables(viewport);
  const zlightRows = materializeColormapRows(
    zlightLevels,
    LIGHTLEVELS,
    MAXLIGHTZ,
    textures.colormaps,
  );
  // R_DrawPlayerSprites: spritelights = scalelight[clamp(lightnum)].
  const scalelightRows = materializeColormapRows(
    scalelightLevels,
    LIGHTLEVELS,
    MAXLIGHTSCALE,
    textures.colormaps,
  );

  // xtoviewangle is angle_t (BAM, unsigned); the committed sky/span
  // contexts type it Int32Array — a zero-copy view over identical bytes.
  const xToViewAngle = new Int32Array(
    projectionAngles.xtoviewangle.buffer,
    projectionAngles.xtoviewangle.byteOffset,
    projectionAngles.xtoviewangle.length,
  );

  const skyflatnum = flats.flatNumber(SKY_FLAT_NAME);
  const pool = createVisplanePool({ screenWidth: SCREENWIDTH });

  // p_spec.c P_UpdateSpecials: ds_source uses flattranslation[picnum],
  // which cycles with leveltime. The per-frame closure sets the current
  // tic; the (static-config) flat source closes over it so the regular
  // plane pass animates exactly as vanilla. Sky/border flats are not
  // animated (their picnums fall outside every animdef → identity).
  const flatTranslation = makeFlatAnimation(flats.flatNumber, flats.flatExists);
  let currentLeveltime = 0;
  const animatedFlatSource = (picnum: number): Uint8Array =>
    flats.flatSource(flatTranslation(picnum, currentLeveltime));

  // r_draw.c R_FillBackScreen + R_DrawViewBorder — paint the tiled
  // background + BRDR_* edges once (the per-frame 3D view overwrites
  // only the window; nothing else dirties the margins). FLOOR7_2 is
  // the DOOM1 (non-commercial) border background.
  const lookup = new LumpLookup(deps.directory);
  paintAssembledViewBorder(
    deps.framebuffer,
    viewport,
    flats.flatSource(flats.flatNumber(VIEW_BORDER_BACKGROUND)),
    (name) => decodePatch(lookup.getLumpData(name, deps.wadBuffer)),
  );

  // The committed 3D pixel passes write at framebuffer-relative (x, y);
  // offset into the screenblocks view window (viewwindowx/y) via a
  // zero-copy subview sharing the buffer (stride stays SCREENWIDTH).
  const windowedFramebuffer = deps.framebuffer.subarray(
    viewport.viewWindowY * SCREENWIDTH + viewport.viewWindowX,
  );

  const ceilingClip = new Int16Array(viewport.viewWidth);
  const floorClip = new Int16Array(viewport.viewWidth);
  const spanScratch = {
    cachedHeight: new Int32Array(viewport.viewHeight),
    cachedDistance: new Int32Array(viewport.viewHeight),
    cachedXStep: new Int32Array(viewport.viewHeight),
    cachedYStep: new Int32Array(viewport.viewHeight),
    spanStart: new Int32Array(viewport.viewHeight),
  };

  // R_InitSprites (I6a/I6b): the sprite-frame catalog + lump metrics +
  // a firstspritelump-relative decoded-patch cache for R_DrawPSprite.
  const spriteCache = buildSpriteFrameCache({
    directory: deps.directory,
    wadBuffer: deps.wadBuffer,
  });
  const sprites = buildSpriteCatalog(
    spriteCache.namespace.entries.map((entry) => ({
      name: entry.name,
      spriteNumber: entry.spriteNumber,
    })),
  );
  const spriteMetrics = buildSpriteMetrics(spriteCache);
  const spriteEntryByNumber = new Map(
    spriteCache.entries.map((entry) => [entry.spriteNumber, entry]),
  );
  const decodedSpritePatch = new Map<number, ReturnType<typeof decodePatch>>();
  const patchFor = (lump: number): ReturnType<typeof decodePatch> => {
    let decoded = decodedSpritePatch.get(lump);
    if (decoded === undefined) {
      const entry = spriteEntryByNumber.get(lump);
      if (entry === undefined) {
        throw new Error(
          `assembledGameplay: no sprite lump for firstspritelump-relative index ${lump}`,
        );
      }
      decoded = decodePatch(
        deps.wadBuffer.subarray(entry.offset, entry.offset + entry.size),
      );
      decodedSpritePatch.set(lump, decoded);
    }
    return decoded;
  };
  // The COLORMAP lump as one buffer (ramp 0 = full-bright; ramp 6 = fuzz).
  const colormapLump = new Uint8Array(textures.colormaps.length * 256);
  textures.colormaps.forEach((row, ramp) => colormapLump.set(row, ramp * 256));

  // TypeScriptOS: the things and the walls seen through (maskedPass.ts).
  const masked = new MaskedPass({
    viewport,
    framebuffer: windowedFramebuffer,
    screenWidth: SCREENWIDTH,
    ceilingClip,
    floorClip,
    sprites,
    metrics: spriteMetrics,
    patchFor,
    scalelightRows,
    colormaps: textures.colormaps,
    colormapLump,
    orderedDefinitions: textures.orderedDefinitions,
    pnames: textures.pnames,
    patchByName: textures.patchByName,
    sectors: deps.mapData.sectors,
    things: deps.things,
  });

  // The per-frame Player (psprite state + powers + sector light) the
  // deferred R_DrawMasked/R_DrawPlayerSprites slot reads (mirrors the
  // `currentLeveltime` mutable-holder pattern used for animated flats).
  let currentPlayer: Player | null = null;
  const pspriteOf = (psp: Player["psprites"][number]): PSprite | null =>
    psp.state === null
      ? null
      : {
          sprite: psp.state.sprite,
          frame: psp.state.frame,
          sx: psp.sx,
          sy: psp.sy,
        };

  const config: AssembledPlayerFrameConfig = {
    scene: {
      nodes: deps.mapData.nodes,
      subsectorCount: deps.mapData.subsectors.length,
    },
    projectionAngles,
    visplanePool: pool,
    viewWidth: viewport.viewWidth,
    skyflatnum,
    onSubsector: {
      map: deps.mapData,
      flatNumber: flats.flatNumber,
      textureNumber: textures.textureNumber,
      segScene: deps.mapData,
      orderedDefinitions: textures.orderedDefinitions,
      pnames: textures.pnames,
      patchByName: textures.patchByName,
      colormaps: textures.colormaps,
      viewport,
      projectionAngles,
      skyflatnum,
      pool,
      drawContext: {
        framebuffer: windowedFramebuffer,
        screenWidth: SCREENWIDTH,
        viewHeight: viewport.viewHeight,
        centerY: viewport.centerY,
        ceilingClip,
        floorClip,
      },
      recorder: masked,
      onVisit: (subsector) =>
        masked.visit(deps.mapData.subsectorSectors[subsector]!),
    },
    planes: {
      skyTexture: textures.skyTexture,
      baseColormap: textures.colormaps[0]!,
      skyIscale: computeSkyIscale(
        computePspriteIscale(viewport.viewWidth),
        viewport.detailShift,
      ),
      skyTextureMid: SKY_TEXTURE_MID,
      colormaps: textures.colormaps,
      zlightRows,
      flatSource: animatedFlatSource,
      viewport,
      xToViewAngle,
      planeTables,
      spanScratch,
      framebuffer: windowedFramebuffer,
      screenWidth: SCREENWIDTH,
    },
    // r_main.c R_RenderPlayerView: R_DrawMasked() after R_DrawPlanes()
    // (R_DrawMasked ends with R_DrawPlayerSprites()).
    drawMasked: (frame): void => {
      const player = currentPlayer;
      if (player === null || player.mo === null) {
        return;
      }
      const mo = player.mo;
      const subsectorIndex = pointInSubsector(mo.x, mo.y, deps.mapData.nodes);
      const sectorIndex = deps.mapData.subsectorSectors[subsectorIndex]!;
      const sectorLightLevel = deps.mapData.sectors[sectorIndex]!.lightlevel;
      const psprites: PlayerPSprites = [
        pspriteOf(player.psprites[0]!),
        pspriteOf(player.psprites[1]!),
      ];
      const drawWeapon = (): void =>
        drawPlayerSprites(
          psprites,
          sprites,
          spriteMetrics,
          patchFor,
          {
            centerXFrac: viewport.centerXFrac,
            centerYFrac: viewport.centerYFrac,
            centerY: viewport.centerY,
            viewWidth: viewport.viewWidth,
            viewHeight: viewport.viewHeight,
            detailShift: viewport.detailShift,
            screenWidth: SCREENWIDTH,
          },
          {
            sectorLightLevel,
            extralight: player.extralight,
            invisibilityPower: player.powers[VANILLA_PW_INVISIBILITY] ?? 0,
            fixedColormapRow:
              player.fixedcolormap > 0
                ? (textures.colormaps[player.fixedcolormap] ?? null)
                : null,
            scalelightRows,
            colormaps: colormapLump,
          },
          windowedFramebuffer,
        );
      masked.draw(frame, drawWeapon);
    },
  };

  const renderFrame = makeAssembledPlayerFrameRenderer(config);

  return (player: Player, leveltime: number): RenderPlayerViewResult => {
    const mobj = player.mo;
    if (mobj === null) {
      throw new Error(
        "makeAssembledGameplayRenderer: player.mo is null (caller must render black before reaching the assembled renderer)",
      );
    }
    // P_UpdateSpecials advances flattranslation by the current tic.
    currentLeveltime = leveltime;
    // r_plane.c R_ClearPlanes also re-initialises the per-column clip
    // bounds every frame (`for i<viewwidth: floorclip[i]=viewheight;
    // ceilingclip[i]=-1`); the committed clearPlanes only resets the
    // visplane pool, so do the clip-array half here.
    ceilingClip.fill(-1);
    floorClip.fill(viewport.viewHeight);
    currentPlayer = player; // the deferred drawMasked slot reads this
    masked.begin();
    const setupFramePlayer: SetupFramePlayer = {
      mobjX: mobj.x,
      mobjY: mobj.y,
      mobjAngle: mobj.angle,
      viewz: player.viewz,
      extralight: player.extralight,
      fixedColormap: player.fixedcolormap,
    };
    return renderFrame(setupFramePlayer);
  };
}
