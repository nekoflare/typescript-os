// Doom, ray traced: the game is Doom's own (apps/doom.tsx, src/doom), and
// so are its menus and status bar, but its levels are seen by rays (scene.ts,
// @/gfx), with the light of its fireballs, lamps and sky, their shadows, and
// what the slime reflects. F1 goes to the renderer of 1993 and back.
import { useEffect, useMemo, useRef, useState } from "react";
import { SwapChain } from "@/gfx";
import type { AdapterDesc, DeviceContext, FrameStatistics } from "@/gfx";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import { KEY_ESCAPE } from "@/doom/input/keyboard";
import {
  createGameHost,
  feedMenuKey,
  tickHost,
} from "@/doom/launcher/gameHost";
import type { GameHost } from "@/doom/launcher/gameHost";
import type { AppProps } from "@/shell/app-list";
import {
  GAME_KEYS,
  WEAPON_KEYS,
  loadResources,
  menuKey,
  palettes,
  sample,
} from "@/shell/apps/doom";
import { useWM } from "@/shell/wm";
import { Hud, TALL, VIEW_H, placed, tint } from "./hud";
import { DoomScene } from "./scene";

export const DOOM_RT_W = 960;
export const DOOM_RT_H = 600;
const TIC = 1000 / 35;
/** Tics run at most for a frame, so a long stall doesn't run away. */
const MAX_CATCHUP = 5;
const FRACUNIT = 65536;

/** The game while the window is minimized (which unmounts it). */
let kept: GameHost | null = null;

export function DoomRT({ id, width, height }: AppProps) {
  const wm = useWM();
  const res = useMemo(loadResources, []);
  const host = useMemo(() => {
    const h = kept ?? createGameHost(res);
    kept = null;
    return h;
  }, [res]);
  const hud = useMemo(() => new Hud(host), [host]);
  const scene = useRef<DoomScene | null>(null);
  const held = useRef(new Set<string>());
  const fire = useRef(false);
  /** A weapon key pressed since the last tic. */
  const weapon = useRef(0);
  /** Whether levels are traced; and whether what that takes is told. */
  const [traced, setTraced] = useState(true);
  const [told, setTold] = useState(true);
  const [adapter, setAdapter] = useState<AdapterDesc | null>(null);
  const [rate, setRate] = useState("");
  const frames = useRef({ since: -1, count: 0, gpu: 0, timed: 0 });
  /** When the next tic is due, by the swap chain's clock. */
  const next = useRef(0);
  /** Something of the flat parts changed (a menu's key, a tic). */
  const dirty = useRef(true);
  /** Where the weapon and its flash were a tic ago, and are. */
  const hands = useRef([0, 1].map(() => ({ x0: 0, y0: 0, x: 0, y: 0 })));

  useEffect(
    () => () => {
      kept = wm.state().wins.some((w) => w.id === id) ? host : null;
    },
    [],
  );

  const tic = (): void => {
    tickHost(host, sample(held.current, fire.current, weapon.current));
    weapon.current = 0;
    dirty.current = true;
    const { runtime } = host;
    if (runtime === null) return;
    if (scene.current?.runtime === runtime) scene.current.tick();
    runtime.player.psprites.forEach((s, i) => {
      const h = hands.current[i];
      [h.x0, h.y0] = [h.x, h.y];
      [h.x, h.y] = [s.sx / FRACUNIT, s.sy / FRACUNIT];
    });
  };

  const render = (context: DeviceContext, ms: number): void => {
    // (A window that was minimized has a clock that begins again.)
    if (next.current > ms + TIC) next.current = ms;
    for (let n = 0; ms >= next.current; n++) {
      if (n === MAX_CATCHUP) {
        next.current = ms + TIC;
        break;
      }
      tic();
      next.current += TIC;
    }
    if (host.quitRequested === true) {
      host.quitRequested = false;
      wm.close(id);
      return;
    }
    context.Clear(0x000000);
    const { runtime } = host;
    if (
      !traced ||
      runtime === null ||
      host.phase !== "game" ||
      runtime.session.showAutomap
    ) {
      if (dirty.current) hud.whole();
      dirty.current = false;
      hud.draw(context);
      return;
    }
    if (scene.current?.runtime !== runtime)
      scene.current = new DoomScene(runtime, palettes[0]);
    const { player } = runtime;
    // (Nothing moves while the menu is up.)
    const alpha = host.menu.active
      ? 1
      : Math.max(0, Math.min(1, 1 - (next.current - ms) / TIC));
    const { y, scale } = placed(context.Width, context.Height);
    const bottom = Math.floor(y + VIEW_H * TALL * scale);
    scene.current.draw(
      context,
      { x0: 0, y0: 0, x1: context.Width, y1: bottom },
      alpha,
    );
    const light = scene.current.brightness;
    hud.weapon(context, player, light, (slot) => {
      const h = hands.current[slot];
      // (One that's just been taken out doesn't come from where the last was.)
      if (Math.abs(h.y - h.y0) > 16 || Math.abs(h.x - h.x0) > 16) return h;
      return {
        x: h.x0 + (h.x - h.x0) * alpha,
        y: h.y0 + (h.y - h.y0) * alpha,
      };
    });
    const t = tint(player);
    if (t !== null)
      context.ColorFill(0, 0, context.Width, bottom, t.color, t.alpha);
    context.ColorFill(
      0,
      bottom,
      context.Width,
      context.Height - bottom,
      0x000000,
    );
    hud.sides(context);
    if (dirty.current) hud.over(runtime);
    dirty.current = false;
    hud.draw(context);
  };

  const onPresent = (s: FrameStatistics): void => {
    const f = frames.current;
    const now = Date.now();
    f.count++;
    if (s.GpuTime !== null) {
      f.gpu += s.GpuTime;
      f.timed++;
    }
    if (f.since >= 0 && now - f.since < 1000) return;
    if (f.since >= 0) {
      const gpu = f.timed > 0 ? `, ${(f.gpu / f.timed).toFixed(1)} ms GPU` : "";
      setRate(`${Math.round((f.count * 1000) / (now - f.since))} FPS${gpu}`);
    }
    frames.current = { since: now, count: 0, gpu: 0, timed: 0 };
  };

  const onKeyDown = (e: KeyEvent): void => {
    if (e.altKey || e.metaKey) return; // the desktop's (Alt+F4, Alt+Tab)
    if (e.code === "F1" || e.code === "F2") {
      e.stopPropagation();
      if (e.repeat) return;
      dirty.current = true;
      if (e.code === "F1") setTraced(!traced);
      else setTold(!told);
      return;
    }
    if (GAME_KEYS.has(e.code) || e.key.length === 1) e.stopPropagation();
    held.current.add(e.code);
    dirty.current = true;
    // Playing (or between levels): the held keys are the game's; Escape opens the menu.
    if (host.phase !== "title" && host.phase !== "menu" && !host.menu.active) {
      if (e.repeat) return;
      if (e.code === "Escape") feedMenuKey(host, KEY_ESCAPE);
      else if (
        host.phase === "game" &&
        e.code === "Tab" &&
        host.runtime !== null
      ) {
        const { session } = host.runtime;
        session.showAutomap = !session.showAutomap;
      } else if (WEAPON_KEYS[e.code] !== undefined)
        weapon.current = WEAPON_KEYS[e.code];
      return;
    }
    const k = menuKey(e);
    if (k !== null) feedMenuKey(host, k);
    else if (host.phase === "title" && !e.repeat) feedMenuKey(host, KEY_ESCAPE); // any key opens the menu
  };
  const onKeyUp = (e: KeyEvent): void => {
    held.current.delete(e.code);
    if (GAME_KEYS.has(e.code)) e.stopPropagation();
  };
  const button = (e: PointerEvent, down: boolean): void => {
    if (e.button === 0) fire.current = down;
  };

  return (
    <View
      testID="doom-rt"
      autoFocus
      style={{ width, height, backgroundColor: 0x000000 }}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onMouseDown={(e) => button(e, true)}
      onMouseUp={(e) => button(e, false)}
    >
      <SwapChain
        width={width}
        height={height}
        onRender={render}
        onDevice={setAdapter}
        onPresent={onPresent}
      />
      {told ? (
        <Text
          style={{
            position: "absolute",
            left: 6,
            top: 4,
            width: width - 12,
            fontSize: 11,
            color: 0xffffff,
          }}
        >
          {`${traced ? (adapter?.Description ?? "") : "1993"}  ${rate}   F1: ${traced ? "1993" : "rays"}  F2: hide this${
            traced && adapter !== null && adapter.Problem !== null
              ? `\nThe CPU draws: ${adapter.Problem}`
              : ""
          }`}
        </Text>
      ) : null}
    </View>
  );
}
