// Doom: the doom-in-typescript engine (../../doom) on the shareware IWAD
// the kernel carries (platform/wad.c), in a 640x480 window: the title
// screen, the menus, E1M1 to E1M9 with the status bar, intermissions and
// the finale. The engine runs at Doom's 35 tics a second and draws 320x200
// palette indices; this turns them into pixels, stretched to 4:3 as a VGA
// monitor showed them, with the palette Doom picks for damage and pickups.
// No sound yet (TypeScriptOS has no sound device).
import { doomWad, timeNow } from "jsos:intrinsics";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { newSurface } from "@/fb";
import type { Surface } from "@/fb";
import { View, redraw } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import { clearInterval, setInterval } from "@/globals";
import type { AppProps } from "@/shell/app-list";
import { log } from "@/shell/log";
import { useWM } from "@/shell/wm";
import { parsePlaypal } from "@/doom/assets/playpal";
import { SCREENHEIGHT, SCREENWIDTH } from "@/doom/host/windowPolicy";
import {
  KEY_BACKSPACE,
  KEY_DOWNARROW,
  KEY_ENTER,
  KEY_ESCAPE,
  KEY_LEFTARROW,
  KEY_RIGHTARROW,
  KEY_UPARROW,
} from "@/doom/input/keyboard";
import {
  createGameHost,
  feedMenuKey,
  renderHost,
  tickHost,
} from "@/doom/launcher/gameHost";
import type { GameHost, GameHostInput } from "@/doom/launcher/gameHost";
import { loadLauncherResources } from "@/doom/launcher/session";
import type { LauncherResources } from "@/doom/launcher/session";
import { PowerType } from "@/doom/player/playerSpawn";
import type { Player } from "@/doom/player/playerSpawn";
import { decodePatch, drawPatch } from "@/doom/render/patchDraw";
import type { DecodedPatch } from "@/doom/render/patchDraw";
import { LINEHEIGHT, MENU_TREE, MenuKind, SKULLXOFF } from "@/doom/ui/menus";
import { LumpLookup } from "@/doom/wad/lumpLookup";

/** The window's client area: 320x200 doubled across and stretched 2.4 times down, 4:3. */
export const DOOM_W = 640;
export const DOOM_H = 480;
const TICRATE = 35;
/** Tics run at most per timer callback, so a long stall doesn't run away. */
const MAX_CATCHUP = 5;

// ---- Resources: the IWAD is parsed once, the first time Doom opens ----

let resources: LauncherResources | null = null;
export let palettes: Uint32Array[] = [];

export function loadResources(): LauncherResources {
  if (resources === null) {
    const t0 = timeNow();
    const wad = doomWad();
    resources = loadLauncherResources(wad);
    const lookup = new LumpLookup(resources.directory);
    palettes = parsePlaypal(lookup.getLumpData("PLAYPAL", wad)).map((p) => {
      const c = new Uint32Array(256);
      for (let i = 0; i < 256; i++)
        c[i] =
          (0xff000000 |
            (p[i * 3] << 16) |
            (p[i * 3 + 1] << 8) |
            p[i * 3 + 2]) >>>
          0;
      return c;
    });
    log(
      "doom",
      `${wad.length} byte IWAD, ${resources.mapNames.length} maps, loaded in ${Math.round(timeNow() - t0)} ms`,
    );
  }
  return resources;
}

/** The game while the window is minimized (which unmounts it). */
let kept: GameHost | null = null;

// ---- The palette: st_stuff.c ST_doPaletteStuff ----

const STARTREDPALS = 1;
const NUMREDPALS = 8;
const STARTBONUSPALS = 9;
const NUMBONUSPALS = 4;
const RADIATIONPAL = 13;

export function paletteFor(player: Player): number {
  let cnt = player.damagecount;
  const strength = player.powers[PowerType.STRENGTH];
  if (strength) {
    // Berserk's red fades over its first seconds.
    const bzc = 12 - (strength >> 6);
    if (bzc > cnt) cnt = bzc;
  }
  if (cnt) return STARTREDPALS + Math.min((cnt + 7) >> 3, NUMREDPALS - 1);
  if (player.bonuscount)
    return (
      STARTBONUSPALS + Math.min((player.bonuscount + 7) >> 3, NUMBONUSPALS - 1)
    );
  const suit = player.powers[PowerType.IRONFEET];
  if (suit > 4 * 32 || suit & 8) return RADIATIONPAL;
  return 0;
}

// ---- The menus: m_menu.c M_Drawer, over the title screen or the paused game ----

/** Each menu's title patches (M_DrawMainMenu, M_DrawNewGame, M_DrawEpisode, ...). */
const MENU_TITLES: Partial<
  Record<MenuKind, { lump: string; x: number; y: number }[]>
> = {
  [MenuKind.Main]: [{ lump: "M_DOOM", x: 94, y: 2 }],
  [MenuKind.Episode]: [{ lump: "M_EPISOD", x: 54, y: 38 }],
  [MenuKind.Skill]: [
    { lump: "M_NEWG", x: 96, y: 14 },
    { lump: "M_SKILL", x: 54, y: 38 },
  ],
  [MenuKind.Options]: [{ lump: "M_OPTTTL", x: 108, y: 15 }],
  [MenuKind.SoundVolume]: [{ lump: "M_SVOL", x: 60, y: 38 }],
  [MenuKind.Load]: [{ lump: "M_LOADG", x: 72, y: 28 }],
  [MenuKind.Save]: [{ lump: "M_SAVEG", x: 72, y: 28 }],
};

export class Compositor {
  private readonly lookup: LumpLookup;
  private readonly cache = new Map<string, DecodedPatch | null>();

  constructor(private readonly res: LauncherResources) {
    this.lookup = new LumpLookup(res.directory);
  }

  patch(name: string): DecodedPatch | null {
    let p = this.cache.get(name);
    if (p === undefined) {
      p = this.lookup.hasLump(name)
        ? decodePatch(this.lookup.getLumpData(name, this.res.wadBuffer))
        : null;
      this.cache.set(name, p);
    }
    return p;
  }

  draw(name: string, x: number, y: number, frame: Uint8Array): void {
    const p = this.patch(name);
    if (p !== null) drawPatch(p, x, y, frame);
  }

  /** The title screen (the attract loop's TITLEPIC; no demos yet). */
  title(frame: Uint8Array): void {
    this.draw("TITLEPIC", 0, 0, frame);
  }

  /** The open menu over what `frame` already has. */
  menu(host: GameHost, frame: Uint8Array): void {
    const m = host.menu;
    if (
      m.currentMenu === MenuKind.ReadThis1 ||
      m.currentMenu === MenuKind.ReadThis2
    ) {
      // Doom 1.9's shareware Read This! shows HELP2, then HELP1.
      this.draw(
        m.currentMenu === MenuKind.ReadThis1 ? "HELP2" : "HELP1",
        0,
        0,
        frame,
      );
    } else {
      for (const t of MENU_TITLES[m.currentMenu] ?? [])
        this.draw(t.lump, t.x, t.y, frame);
      const def = MENU_TREE[m.currentMenu];
      // Episodes: three in the shareware and registered games, four in Ultimate Doom.
      const count =
        m.currentMenu === MenuKind.Episode
          ? host.resources.mapNames.includes("E4M1")
            ? 4
            : 3
          : def.items.length;
      for (let i = 0; i < count; i++) {
        const item = def.items[i];
        if (item !== undefined && item.lump.length > 0)
          this.draw(item.lump, def.x, def.y + i * LINEHEIGHT, frame);
      }
      if (!m.messageActive)
        this.draw(
          m.whichSkull === 0 ? "M_SKULL1" : "M_SKULL2",
          def.x + SKULLXOFF,
          def.y - 5 + m.itemOn * LINEHEIGHT,
          frame,
        );
    }
    if (m.messageActive && m.messageString !== null)
      this.message(m.messageString, frame);
  }

  /** A message (Quit? Nightmare?) centered in the HUD font, as M_Drawer writes it. */
  private message(text: string, frame: Uint8Array): void {
    const lines = text.split("\n");
    const height = this.patch("STCFN033")?.header.height ?? 7;
    let y = 100 - Math.floor((lines.length * height) / 2);
    for (const line of lines) {
      let x = 160 - Math.floor(this.width(line) / 2);
      for (const ch of line.toUpperCase()) {
        const c = ch.charCodeAt(0);
        const p =
          c >= 33 && c <= 95
            ? this.patch(`STCFN${String(c).padStart(3, "0")}`)
            : null;
        if (p === null) {
          x += 4;
          continue;
        }
        if (x + p.header.width > SCREENWIDTH) break;
        drawPatch(p, x, y, frame);
        x += p.header.width;
      }
      y += height;
    }
  }

  private width(line: string): number {
    let w = 0;
    for (const ch of line.toUpperCase()) {
      const c = ch.charCodeAt(0);
      const p =
        c >= 33 && c <= 95
          ? this.patch(`STCFN${String(c).padStart(3, "0")}`)
          : null;
      w += p === null ? 4 : p.header.width;
    }
    return w;
  }
}

// ---- Pixels: 320x200 indices to 640x480 ----

/** For each of the 480 rows, the 200-row line it shows. */
const ROW = new Int32Array(DOOM_H);
for (let y = 0; y < DOOM_H; y++)
  ROW[y] = Math.floor((y * SCREENHEIGHT) / DOOM_H);

function present(frame: Uint8Array, pal: Uint32Array, out: Surface): void {
  const px = out.pixels;
  for (let y = 0; y < DOOM_H; y++) {
    const o = y * DOOM_W;
    if (y > 0 && ROW[y] === ROW[y - 1]) {
      px.set(px.subarray(o - DOOM_W, o), o); // the line above again (no copyWithin in TypeScriptOS yet)
      continue;
    }
    const s = ROW[y] * SCREENWIDTH;
    for (let x = 0; x < SCREENWIDTH; x++) {
      const c = pal[frame[s + x]];
      px[o + 2 * x] = c;
      px[o + 2 * x + 1] = c;
    }
  }
}

// ---- Keys: KeyboardEvent.code to Doom's ----

/** doomkeys.h codes for the menu. */
export function menuKey(e: KeyEvent): number | null {
  switch (e.code) {
    case "ArrowUp":
      return KEY_UPARROW;
    case "ArrowDown":
      return KEY_DOWNARROW;
    case "ArrowLeft":
      return KEY_LEFTARROW;
    case "ArrowRight":
      return KEY_RIGHTARROW;
    case "Enter":
    case "NumpadEnter":
      return KEY_ENTER;
    case "Escape":
      return KEY_ESCAPE;
    case "Backspace":
      return KEY_BACKSPACE;
  }
  // Letters and digits (Y/N, the items' shortcuts) as their lowercase ASCII.
  if (e.key.length === 1) {
    const c = e.key.toLowerCase().charCodeAt(0);
    if (c >= 32 && c < 127) return c;
  }
  return null;
}

/** What the held keys (and the left button) ask of this tic. */
export function sample(
  held: Set<string>,
  fire: boolean,
  weapon: number,
): GameHostInput {
  const h = (...codes: string[]) => codes.some((c) => held.has(c));
  return {
    forward: h("KeyW", "ArrowUp"),
    backward: h("KeyS", "ArrowDown"),
    turnLeft: h("ArrowLeft"),
    turnRight: h("ArrowRight"),
    strafeLeft: h("KeyA", "Comma"),
    strafeRight: h("KeyD", "Period"),
    run: h("ShiftLeft", "ShiftRight"),
    use: h("Space", "KeyE"),
    attack: fire || h("ControlLeft", "ControlRight", "KeyF"),
    weapon,
  };
}

export const WEAPON_KEYS: Record<string, number> = {
  Digit1: 1,
  Digit2: 2,
  Digit3: 3,
  Digit4: 4,
  Digit5: 5,
  Digit6: 6,
  Digit7: 7,
};

/** Keys the game takes: they don't go on to the window or the desktop. */
export const GAME_KEYS = new Set([
  "KeyW",
  "KeyA",
  "KeyS",
  "KeyD",
  "KeyE",
  "KeyF",
  "Comma",
  "Period",
  "Space",
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "ShiftLeft",
  "ShiftRight",
  "ControlLeft",
  "ControlRight",
  "Enter",
  "NumpadEnter",
  "Escape",
  "Backspace",
  ...Object.keys(WEAPON_KEYS),
]);

export function Doom({ id }: AppProps) {
  const wm = useWM();
  const res = useMemo(loadResources, []);
  const host = useMemo(() => {
    const h = kept ?? createGameHost(res);
    kept = null;
    return h;
  }, [res]);
  const compositor = useMemo(() => new Compositor(res), [res]);
  const surface = useMemo(() => newSurface(DOOM_W, DOOM_H), []);
  const frame = useMemo(() => new Uint8Array(SCREENWIDTH * SCREENHEIGHT), []);
  const box = useRef<unknown>(null);
  const held = useRef(new Set<string>());
  const fire = useRef(false);
  /** A weapon key pressed since the last tic (it changes once, as a ticcmd's BT_CHANGE). */
  const weapon = useRef(0);

  useLayoutEffect(() => wm.fit(id, DOOM_W, DOOM_H), []);
  useEffect(
    () => () => {
      kept = wm.state().wins.some((w) => w.id === id) ? host : null;
    },
    [],
  );

  const draw = () => {
    const game = renderHost(host);
    let pal = palettes[0];
    if (game !== null) {
      frame.set(game);
      if (host.phase === "game" && host.runtime !== null)
        pal = palettes[paletteFor(host.runtime.player)] ?? pal;
    } else {
      compositor.title(frame);
    }
    if (host.menu.active) compositor.menu(host, frame);
    present(frame, pal, surface);
    if (box.current !== null) redraw(box.current);
  };
  useLayoutEffect(draw, []);

  // The game clock: whole tics by real time, a frame after them.
  useEffect(() => {
    let next = timeNow();
    const t = setInterval(() => {
      const now = timeNow();
      let tics = 0;
      while (now >= next && tics < MAX_CATCHUP) {
        tickHost(host, sample(held.current, fire.current, weapon.current));
        weapon.current = 0;
        next += 1000 / TICRATE;
        tics++;
      }
      if (now >= next) next = now; // too far behind: drop the rest
      if (host.quitRequested === true) {
        host.quitRequested = false;
        wm.close(id);
        return;
      }
      if (tics > 0) draw();
    }, 1000 / TICRATE);
    return () => clearInterval(t);
  }, [host]);

  const onKeyDown = (e: KeyEvent) => {
    if (e.altKey || e.metaKey) return; // the desktop's (Alt+F4, Alt+Tab)
    if (GAME_KEYS.has(e.code) || e.key.length === 1) e.stopPropagation();
    held.current.add(e.code);
    // Playing (or between levels): the held keys are the game's; Escape opens the menu.
    if (host.phase !== "title" && host.phase !== "menu" && !host.menu.active) {
      if (e.repeat) return;
      if (e.code === "Escape") {
        feedMenuKey(host, KEY_ESCAPE);
        draw();
      } else if (
        host.phase === "game" &&
        e.code === "Tab" &&
        host.runtime !== null
      ) {
        host.runtime.session.showAutomap = !host.runtime.session.showAutomap;
      } else if (WEAPON_KEYS[e.code] !== undefined)
        weapon.current = WEAPON_KEYS[e.code];
      return;
    }
    const k = menuKey(e);
    if (k !== null) feedMenuKey(host, k);
    else if (host.phase === "title" && !e.repeat) feedMenuKey(host, KEY_ESCAPE); // any key opens the menu
    draw();
  };
  const onKeyUp = (e: KeyEvent) => {
    held.current.delete(e.code);
    if (GAME_KEYS.has(e.code)) e.stopPropagation();
  };
  const onMouseDown = (e: PointerEvent) => {
    if (e.button === 0) fire.current = true;
  };
  const onMouseUp = (e: PointerEvent) => {
    if (e.button === 0) fire.current = false;
  };

  return (
    <View
      testID="doom"
      ref={(b) => void (box.current = b)}
      autoFocus
      image={surface}
      style={{
        width: DOOM_W,
        height: DOOM_H,
        flexShrink: 0,
        backgroundColor: 0x000000,
      }}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onMouseDown={onMouseDown}
      onMouseUp={onMouseUp}
    />
  );
}
