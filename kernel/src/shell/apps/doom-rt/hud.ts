// What's flat in ray traced Doom: the weapon in hand, the status bar and
// the menus, as pictures the size Doom has them, which are stretched over
// the picture that's traced. Nothing of them is where they show nothing.
import type { DeviceContext, PixelTexture } from "@/gfx";
import { SCREENHEIGHT, SCREENWIDTH } from "@/doom/host/windowPolicy";
import type { GameHost } from "@/doom/launcher/gameHost";
import { renderHost } from "@/doom/launcher/gameHost";
import { renderStatusBar } from "@/doom/launcher/gameRuntime";
import type { GameRuntime } from "@/doom/launcher/gameRuntime";
import { PowerType } from "@/doom/player/playerSpawn";
import type { Player } from "@/doom/player/playerSpawn";
import type { DecodedPatch } from "@/doom/render/patchDraw";
import { VANILLA_SPRNAMES } from "@/doom/render/spriteCatalog";
import { Compositor, paletteFor, palettes } from "@/shell/apps/doom";

/** The view's height, above the status bar. */
export const VIEW_H = 168;
/** A row's height, to a column's width: as a VGA monitor showed them. */
export const TALL = 1.2;
const FULLBRIGHT = 0x8000;
const FRAME = 0x7fff;
/** What the weapon stands on, in rows (R_DrawPSprite's BASEYCENTER, from the view's middle). */
const WEAPON_Y = VIEW_H / 2 - 100;
/** As many brightnesses as a weapon's picture is made in. */
const SHADES = 16;

const picture = (width: number, height: number): PixelTexture => ({
  Format: "B8G8R8A8",
  Width: width,
  Height: height,
  Bits: new Uint32Array(width * height),
  Version: 0,
});

/** Where Doom's 320 x 200 go in a picture that big: all of it is seen, in the middle. */
export function placed(width: number, height: number) {
  const scale = Math.min(width / SCREENWIDTH, height / (SCREENHEIGHT * TALL));
  const w = SCREENWIDTH * scale;
  const h = SCREENHEIGHT * TALL * scale;
  return { x: (width - w) / 2, y: (height - h) / 2, scale, w, h };
}

export class Hud {
  private readonly compositor: Compositor;
  private readonly screen = picture(SCREENWIDTH, SCREENHEIGHT);
  private readonly one = new Uint8Array(SCREENWIDTH * SCREENHEIGHT);
  private readonly two = new Uint8Array(SCREENWIDTH * SCREENHEIGHT);
  private readonly weapons = new Map<string, PixelTexture>();
  /** What's beside the status bar: the flat Doom has around a smaller view. */
  private readonly border: PixelTexture | null;

  constructor(private readonly host: GameHost) {
    this.compositor = new Compositor(host.resources);
    const flat = host.resources.renderResources.flats.get("FLOOR7_2");
    this.border = flat === undefined ? null : picture(64, 32);
    if (this.border !== null && flat !== undefined)
      for (let i = 0; i < 64 * 32; i++)
        this.border.Bits[i] = palettes[0][flat[i]];
  }

  /** All Doom shows, as it always did: for what isn't a level, and with the old renderer. */
  whole(): void {
    const { host, one } = this;
    const game = renderHost(host);
    let pal = palettes[0];
    if (game !== null) {
      one.set(game);
      if (host.phase === "game" && host.runtime !== null)
        pal = palettes[paletteFor(host.runtime.player)] ?? pal;
    } else this.compositor.title(one);
    if (host.menu.active) this.compositor.menu(host, one);
    const { Bits } = this.screen;
    for (let i = 0; i < one.length; i++) Bits[i] = pal[one[i]];
    this.screen.Version++;
  }

  /** What's over the view, and nothing where that's seen. */
  over(runtime: GameRuntime): void {
    const { host, one, two } = this;
    const { Bits } = this.screen;
    const pal = palettes[paletteFor(runtime.player)] ?? palettes[0];
    const view = SCREENWIDTH * VIEW_H;
    one.fill(0);
    renderStatusBar(runtime, one);
    if (host.menu.active) {
      // Patches say nothing of where they've been: what's drawn is what's
      // the same on two different grounds.
      two.fill(1, 0, view);
      two.set(one.subarray(view), view);
      this.compositor.menu(host, one);
      this.compositor.menu(host, two);
      for (let i = 0; i < view; i++)
        Bits[i] = one[i] === two[i] ? palettes[0][one[i]] : 0;
    } else Bits.fill(0, 0, view);
    for (let i = view; i < one.length; i++) Bits[i] = pal[one[i]];
    this.screen.Version++;
  }

  /** What whole() or over() made. */
  draw(context: DeviceContext): void {
    const { x, y, w, h } = placed(context.Width, context.Height);
    context.StretchRect(this.screen, x, y, w, h);
  }

  /** What a picture wider than Doom's has on both sides of the status bar. */
  sides(context: DeviceContext): void {
    const { x, y, w, h, scale } = placed(context.Width, context.Height);
    if (this.border === null || x <= 0) return;
    const wide = 64 * scale;
    const top = y + VIEW_H * TALL * scale;
    for (let i = 1; (i - 1) * wide < x; i++)
      for (const at of [x - i * wide, x + w + (i - 1) * wide])
        context.StretchRect(this.border, at, top, wide, y + h - top);
  }

  /** The weapon in hand and its flash, `x` and `y` from where they are, as bright as `light` (0 to 1) says, above the status bar. */
  weapon(
    context: DeviceContext,
    player: Player,
    light: number,
    place: (slot: number) => { x: number; y: number },
  ): void {
    const p = placed(context.Width, context.Height);
    const hidden = player.powers[PowerType.INVISIBILITY];
    if (hidden > 4 * 32 || hidden & 8) return;
    player.psprites.forEach((s, slot) => {
      if (s.state === null) return;
      const { sprite, frame } = s.state;
      const name =
        VANILLA_SPRNAMES[sprite] +
        String.fromCharCode(65 + (frame & FRAME)) +
        "0";
      const patch = this.compositor.patch(name);
      if (patch === null) return;
      const { leftOffset, topOffset, width, height } = patch.header;
      const at = place(slot);
      const bright = frame & FULLBRIGHT ? 1 : light;
      context.StretchRect(
        this.shaded(name, patch, Math.ceil(bright * SHADES)),
        p.x + (at.x - leftOffset) * p.scale,
        p.y + (at.y - topOffset + WEAPON_Y) * TALL * p.scale,
        width * p.scale,
        height * TALL * p.scale,
      );
    });
  }
  private shaded(
    name: string,
    patch: DecodedPatch,
    shade: number,
  ): PixelTexture {
    const key = `${name} ${shade}`;
    let t = this.weapons.get(key);
    if (t !== undefined) return t;
    t = picture(patch.header.width, patch.header.height);
    const { Bits, Width } = t;
    patch.columns.forEach((posts, x) => {
      for (const { topDelta, pixels } of posts)
        for (let i = 0; i < pixels.length; i++) {
          const c = palettes[0][pixels[i]];
          let out = 0xff;
          for (const shift of [16, 8, 0])
            out =
              out * 256 + Math.round((((c >> shift) & 255) * shade) / SHADES);
          Bits[(topDelta + i) * Width + x] = out;
        }
    });
    this.weapons.set(key, t);
    return t;
  }
}

/** What pain, what's picked up and the suit color the whole view with: PLAYPAL's palettes, as R_ and ST_ use them. */
export function tint(player: Player): { color: number; alpha: number } | null {
  const n = paletteFor(player);
  if (n >= 1 && n <= 8) return { color: 0xff0000, alpha: n / 9 };
  if (n >= 9 && n <= 12) return { color: 0xd7ba45, alpha: (n - 8) / 8 };
  if (n === 13) return { color: 0x00ff00, alpha: 1 / 8 };
  return null;
}
