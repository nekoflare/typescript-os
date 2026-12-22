// TypeScriptOS: what upstream left out of its assembled renderer: the masked
// pass over the walls and planes (r_things.c's R_AddSprites and R_DrawMasked,
// r_segs.c's drawsegs and R_RenderMaskedSegRange): monsters, items, barrels
// and the walls that are seen through, each hidden by what's before it. The
// projection of sprites, their order and their clipping are upstream's
// (spriteProjection.ts, spriteClip.ts), which nothing called.
import { FRACBITS, fixedMul } from "@/doom/core/fixed";
import type { TextureDefinition } from "@/doom/assets/texture1";
import { ML_DONTPEGBOTTOM } from "@/doom/map/lineSectorGeometry";

import { rDrawFuzzColumn } from "./fuzz";
import type { DecodedPatch, PatchColumn } from "./patchDraw";
import {
  LIGHTLEVELS,
  LIGHTSCALESHIFT,
  LIGHTSEGSHIFT,
  MAXLIGHTSCALE,
} from "./projection";
import type { Viewport } from "./projection";
import type { ViewFrame } from "./setupFrame";
import {
  SIL_BOTTOM,
  SIL_TOP,
  createSpriteClipBuffers,
  drawMasked,
} from "./spriteClip";
import type { SpriteClipDrawSeg } from "./spriteClip";
import {
  FF_FRAMEMASK,
  clearSprites,
  createVisSpritePool,
  projectSprite,
} from "./spriteProjection";
import type {
  ProjectableThing,
  SpriteDef,
  SpriteMetrics,
  VisSprite,
} from "./spriteProjection";
import type { StoreWallRangeSeg, StoredWallRange } from "./storeWallRange";
import { buildWallPatchPlacements } from "./wallPatchPlacements";
import type { PatchByName } from "./wallPatchPlacements";
import type { DrawSegRecorder } from "./wallStore";

const INT_MAX = 0x7fffffff;
const INT_MIN = -0x80000000;
/** In maskedtexturecol: that column has been drawn (MAXSHORT). */
const DRAWN = 0x7fff;

/** A drawseg_t, with what R_RenderMaskedSegRange has of its line. */
type DrawSeg = {
  -readonly [K in keyof SpriteClipDrawSeg]: SpriteClipDrawSeg[K];
} & {
  scalestep: number;
  texture: number;
  /** dc_texturemid, from the eye. */
  textureMid: number;
  /** The row of scalelight, or null with a fixed colormap. */
  light: number | null;
};

/** A thing, and the sector it's in. */
export type SpriteThing = ProjectableThing & { readonly sector: number };

export type MaskedPassConfig = {
  viewport: Viewport;
  /** The view's own part of the screen, and the screen's width. */
  framebuffer: Uint8Array;
  screenWidth: number;
  ceilingClip: Int16Array;
  floorClip: Int16Array;
  sprites: readonly SpriteDef[];
  metrics: SpriteMetrics;
  patchFor: (lump: number) => DecodedPatch;
  scalelightRows: readonly (readonly Uint8Array[])[];
  colormaps: readonly Uint8Array[];
  /** The COLORMAP lump in one piece, for shadows. */
  colormapLump: Uint8Array;
  orderedDefinitions: readonly TextureDefinition[];
  pnames: readonly string[];
  patchByName: PatchByName;
  sectors: readonly { readonly lightlevel: number }[];
  /** Whatever may be seen. */
  things: () => Iterable<SpriteThing>;
};

export class MaskedPass implements DrawSegRecorder {
  private readonly pool = createVisSpritePool();
  private readonly clip;
  /** This frame's, in the order they were drawn; those after `count` are for later frames. */
  private readonly segs: DrawSeg[] = [];
  private readonly spare: Record<"top" | "bottom" | "masked", Int16Array>[] =
    [];
  private count = 0;
  /** screenheightarray and negonearray: closed from above, and from below. */
  private readonly closedTop: Int16Array;
  private readonly closedBottom: Int16Array;
  private readonly visited: Uint8Array;
  private readonly posts = new Map<number, readonly PatchColumn[]>();
  private frame: ViewFrame | null = null;

  constructor(private readonly config: MaskedPassConfig) {
    const { viewWidth, viewHeight } = config.viewport;
    this.clip = createSpriteClipBuffers(viewWidth);
    this.closedTop = new Int16Array(viewWidth).fill(viewHeight);
    this.closedBottom = new Int16Array(viewWidth).fill(-1);
    this.visited = new Uint8Array(config.sectors.length);
  }

  /** R_ClearDrawSegs and R_ClearSprites: a frame begins. */
  begin(): void {
    this.count = 0;
    this.visited.fill(0);
    clearSprites(this.pool);
  }
  /** R_AddSprites: what's in that sector is seen, perhaps. */
  visit(sector: number): void {
    this.visited[sector] = 1;
  }

  // ---- drawsegs (R_StoreWallRange)

  before(seg: StoreWallRangeSeg, s: StoredWallRange): Int16Array | null {
    const { viewWidth } = this.config.viewport;
    const n = this.count++;
    if (n === this.spare.length)
      this.spare.push({
        top: new Int16Array(viewWidth),
        bottom: new Int16Array(viewWidth),
        masked: new Int16Array(viewWidth),
      });
    const { frontsector: front, backsector: back, sidedef } = seg;
    const masked = s.maskedTexture ? this.spare[n].masked : null;
    this.segs[n] = {
      x1: seg.start,
      x2: seg.stop,
      scale1: s.scale1,
      scale2: s.scale2,
      silhouette: s.silhouette,
      bsilheight: s.bsilheight,
      tsilheight: s.tsilheight,
      sprtopclip: s.sprTopClip === null ? null : this.closedTop,
      sprbottomclip: s.sprBottomClip === null ? null : this.closedBottom,
      maskedtexturecol: masked,
      v1x: seg.v1.x,
      v1y: seg.v1.y,
      v2x: seg.v2.x,
      v2y: seg.v2.y,
      scalestep: s.rwScalestep,
      texture: sidedef.midtexture,
      textureMid: 0,
      light: s.wallLightsIndex,
    };
    if (masked !== null && back) {
      // Where it hangs or stands (worldbottom and worldtop are the front's,
      // but for a sky's: so from the sectors, and the eye's height).
      const viewz = front.floorheight - s.worldbottom;
      const from =
        seg.linedefFlags & ML_DONTPEGBOTTOM
          ? Math.max(front.floorheight, back.floorheight) +
            (this.config.orderedDefinitions[sidedef.midtexture].height <<
              FRACBITS)
          : Math.min(front.ceilingheight, back.ceilingheight);
      this.segs[n].textureMid = (from - viewz + sidedef.rowoffset) | 0;
    }
    return masked;
  }

  /** The wall's drawn: what's left open is what's seen past it. */
  after(): void {
    const n = this.count - 1;
    const d = this.segs[n];
    const { ceilingClip, floorClip } = this.config;
    const masked = d.maskedtexturecol !== null;
    if ((d.silhouette & SIL_TOP || masked) && d.sprtopclip === null) {
      const { top } = this.spare[n];
      for (let x = d.x1; x <= d.x2; x++) top[x] = ceilingClip[x];
      d.sprtopclip = top;
    }
    if ((d.silhouette & SIL_BOTTOM || masked) && d.sprbottomclip === null) {
      const { bottom } = this.spare[n];
      for (let x = d.x1; x <= d.x2; x++) bottom[x] = floorClip[x];
      d.sprbottomclip = bottom;
    }
    if (masked && !(d.silhouette & SIL_TOP)) {
      d.silhouette |= SIL_TOP;
      d.tsilheight = INT_MIN;
    }
    if (masked && !(d.silhouette & SIL_BOTTOM)) {
      d.silhouette |= SIL_BOTTOM;
      d.bsilheight = INT_MAX;
    }
  }

  // ---- drawing (R_DrawMasked)

  draw(frame: ViewFrame, drawPlayerSprites: () => void): void {
    const { config } = this;
    const { viewport, colormaps, sprites } = config;
    this.frame = frame;
    const fixedColormap =
      frame.fixedColormapIndex === null
        ? null
        : colormaps[frame.fixedColormapIndex];
    const view = {
      viewX: frame.viewx,
      viewY: frame.viewy,
      viewZ: frame.viewz,
      viewCos: frame.viewcos,
      viewSin: frame.viewsin,
      projection: viewport.projection,
      centerXFrac: viewport.centerXFrac,
      viewWidth: viewport.viewWidth,
      detailShift: viewport.detailShift,
      sprites,
      spriteMetrics: config.metrics,
      fixedColormap,
      spriteLights: config.scalelightRows[0],
      colormaps: colormaps[0],
    };
    for (const t of config.things()) {
      if (this.visited[t.sector] === 0) continue;
      // (What the WAD has no picture of isn't there.)
      if (sprites[t.sprite]?.frames[t.frame & FF_FRAMEMASK] === undefined)
        continue;
      const { lightlevel } = config.sectors[t.sector];
      const light = (lightlevel >> LIGHTSEGSHIFT) + frame.extralight;
      view.spriteLights =
        config.scalelightRows[Math.max(0, Math.min(LIGHTLEVELS - 1, light))];
      projectSprite(t, view, this.pool);
    }
    this.segs.length = this.count;
    drawMasked(
      this.pool,
      {
        viewHeight: viewport.viewHeight,
        drawsegs: this.segs,
        renderMaskedSegRange: (seg, x1, x2) =>
          this.wall(seg as DrawSeg, x1, x2),
        drawVisSprite: (s) => this.sprite(s),
        viewAngleOffset: 0,
        drawPlayerSprites,
      },
      this.clip,
    );
  }

  /** R_DrawVisSprite. */
  private sprite(s: VisSprite): void {
    const { patchFor, viewport } = this.config;
    const { columns } = patchFor(s.patch);
    const iscale = Math.abs(s.xIscale) >> viewport.detailShift;
    let frac = s.startFrac;
    for (let x = s.x1; x <= s.x2; x++) {
      const column = columns[frac >> FRACBITS];
      if (column !== undefined)
        this.column(
          column,
          x,
          s.scale,
          s.textureMid,
          iscale,
          s.colormap,
          this.clip.clipTop[x],
          this.clip.clipBot[x],
        );
      frac = (frac + s.xIscale) | 0;
    }
  }

  /** R_RenderMaskedSegRange. */
  private wall(d: DrawSeg, x1: number, x2: number): void {
    const { scalelightRows, colormaps } = this.config;
    const columns = this.postsOf(d.texture);
    const fixed = this.frame!.fixedColormapIndex;
    const cols = d.maskedtexturecol!;
    let scale = (d.scale1 + Math.imul(x1 - d.x1, d.scalestep)) | 0;
    for (let x = x1; x <= x2; x++) {
      if (cols[x] !== DRAWN) {
        const near = Math.min(MAXLIGHTSCALE - 1, scale >> LIGHTSCALESHIFT);
        this.column(
          columns[cols[x] & (columns.length - 1)],
          x,
          scale,
          d.textureMid,
          (0xffffffff / (scale >>> 0)) | 0,
          fixed === null
            ? scalelightRows[d.light ?? 0][near]
            : colormaps[fixed],
          d.sprtopclip![x],
          d.sprbottomclip![x],
        );
        cols[x] = DRAWN;
      }
      scale = (scale + d.scalestep) | 0;
    }
  }

  /** R_DrawMaskedColumn: a column's posts, between the rows `above` and `below`; with no colormap, a shadow. */
  private column(
    posts: PatchColumn,
    x: number,
    scale: number,
    textureMid: number,
    iscale: number,
    colormap: Uint8Array | null,
    above: number,
    below: number,
  ): void {
    const { framebuffer, screenWidth, viewport, colormapLump } = this.config;
    const top = (viewport.centerYFrac - fixedMul(textureMid, scale)) | 0;
    for (let i = 0; i < posts.length; i++) {
      const { topDelta, length, pixels } = posts[i];
      const first = (top + Math.imul(scale, topDelta)) | 0;
      const last = (first + Math.imul(scale, length)) | 0;
      const yl = Math.max((first + 0xffff) >> FRACBITS, above + 1);
      const yh = Math.min((last - 1) >> FRACBITS, below - 1);
      if (yl > yh) continue;
      if (colormap === null) {
        rDrawFuzzColumn(
          {
            x,
            yl,
            yh,
            viewHeight: viewport.viewHeight,
            colormaps: colormapLump,
          },
          framebuffer,
          screenWidth,
        );
        continue;
      }
      let at = yl * screenWidth + x;
      let frac =
        (textureMid -
          (topDelta << FRACBITS) +
          Math.imul(yl - viewport.centerY, iscale)) |
        0;
      for (let y = yl; y <= yh; y++) {
        // (By rounding, a row can be one outside: the original read the
        // bytes around the post there, which are its first and its last.)
        const row = frac >> FRACBITS;
        framebuffer[at] =
          colormap[pixels[row < 0 ? 0 : row >= length ? length - 1 : row]];
        at += screenWidth;
        frac = (frac + iscale) | 0;
      }
    }
  }

  /** A wall texture's columns as posts, of all its patches (the original has only the first patch's right). */
  private postsOf(texture: number): readonly PatchColumn[] {
    let columns = this.posts.get(texture);
    if (columns !== undefined) return columns;
    const { orderedDefinitions, pnames, patchByName } = this.config;
    const def = orderedDefinitions[texture];
    const { width, height } = def;
    const pixels = new Uint8Array(width * height);
    const there = new Uint8Array(width * height);
    for (const p of buildWallPatchPlacements(def, pnames, patchByName))
      p.patch.columns.forEach((column, i) => {
        const x = p.originX + i;
        if (x < 0 || x >= width) return;
        for (const post of column)
          for (let j = 0; j < post.length; j++) {
            const y = p.originY + post.topDelta + j;
            if (y < 0 || y >= height) continue;
            pixels[x * height + y] = post.pixels[j];
            there[x * height + y] = 1;
          }
      });
    // As many columns as fit in it of a power of two: what it repeats by.
    let wide = 1;
    while (wide * 2 <= width) wide *= 2;
    const all: PatchColumn[] = [];
    for (let x = 0; x < wide; x++) {
      const posts: PatchColumn[number][] = [];
      for (let y = 0; y < height; y++) {
        if (there[x * height + y] === 0) continue;
        const topDelta = y;
        while (y < height && there[x * height + y] === 1) y++;
        posts.push({
          topDelta,
          length: y - topDelta,
          pixels: pixels.subarray(x * height + topDelta, x * height + y),
        });
      }
      all.push(posts);
    }
    columns = all;
    this.posts.set(texture, columns);
    return columns;
  }
}
