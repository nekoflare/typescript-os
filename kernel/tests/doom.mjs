// Doom (RT)'s frames, as the app has them drawn (shell/apps/doom-rt/), for
// tests of what draws them: the game of the kernel's WAD, played, with its
// levels' own triangles, textures and lamps, and what's flat over them.
//
//   const game = await play();
//   const context = game.frame(960, 600);     // after a tic
//   game.leave();                             // the next one's of the next level
import fs from "node:fs";
import path from "node:path";
import { KERNEL, load } from "./xe2/load.mjs";

/** All there are, as none is known by those that are asked for when modules are loaded: they give 0. */
const names = () =>
  [
    ...fs
      .readFileSync(path.join(KERNEL, "src/intrinsics.d.ts"), "utf8")
      .matchAll(/export function (\w+)/g),
  ].map(([, name]) => name);

let loading = null;
/** (The kernel puts its own timers and console in the place of node's: they're put back.) */
async function modules() {
  const wad = new Uint8Array(
    fs.readFileSync(path.join(KERNEL, "wads/doom1.wad")),
  );
  const clock = performance.now.bind(performance);
  const before = Object.getOwnPropertyDescriptors(globalThis);
  try {
    return await load(
      `
      export { DeviceContext } from "./src/gfx/context";
      export { DoomScene } from "./src/shell/apps/doom-rt/scene";
      export * from "./src/shell/apps/doom-rt/hud";
      export { loadResources, palettes } from "./src/shell/apps/doom";
      export * from "./src/doom/launcher/gameHost";
      export { KEY_ENTER } from "./src/doom/input/keyboard";`,
      {
        ...Object.fromEntries(names().map((name) => [name, () => 0])),
        doomWad: () => wad,
        timeNow: () => clock(),
        machineInfo: () => ({ cpu: "the host's", memory: 2 ** 35 }),
      },
    );
  } finally {
    for (const name of Object.getOwnPropertyNames(globalThis))
      if (!(name in before)) delete globalThis[name];
    Object.defineProperties(globalThis, before);
  }
}

/** The title is up: any key, and it goes on to the first level. */
export async function play() {
  const g = await (loading ??= modules());
  const host = g.createGameHost(g.loadResources());
  const hud = new g.Hud(host);
  const none = g.EMPTY_GAME_HOST_INPUT;
  let scene = null;
  let tics = 0;
  const until = (phase, input) => {
    for (let i = 0; host.phase !== phase; i++) {
      if (i > 5000) throw new Error(`Doom is at ${host.phase}, not ${phase}`);
      g.tickHost(host, input(i));
    }
  };
  return {
    host,
    /** New Game, the first episode, and how hard it is. */
    begin() {
      for (let i = 0; i < 4; i++) g.feedMenuKey(host, g.KEY_ENTER);
      until("game", () => none);
    },
    get level() {
      return host.runtime?.session.mapName ?? null;
    },
    /** Through the exit, and what comes between levels. */
    leave() {
      g.triggerHostExit(host, false);
      until("intermission", () => none);
      until("game", (i) => ({ ...none, use: i % 8 === 0 }));
    },
    /** What index.tsx has drawn, after a tic: whoever plays walks, turns and shoots. */
    frame(width, height) {
      const n = tics++;
      g.tickHost(host, {
        ...none,
        forward: n % 60 < 40,
        turnLeft: n % 90 > 60,
        attack: n % 50 < 10,
      });
      return this.still(width, height);
    },
    /** The same without a tic: from where the player was put, perhaps. */
    still(width, height) {
      const c = new g.DeviceContext(width, height);
      c.Clear(0x000000);
      const { runtime } = host;
      if (runtime === null) {
        hud.whole();
        hud.draw(c);
        return c;
      }
      if (scene?.runtime !== runtime)
        scene = new g.DoomScene(runtime, g.palettes[0]);
      else scene.tick();
      const { y, scale } = g.placed(width, height);
      const bottom = Math.floor(y + g.VIEW_H * g.TALL * scale);
      scene.draw(c, { x0: 0, y0: 0, x1: width, y1: bottom }, 1);
      hud.weapon(c, runtime.player, scene.brightness, (slot) => {
        const { sx, sy } = runtime.player.psprites[slot];
        return { x: sx / 65536, y: sy / 65536 };
      });
      const t = g.tint(runtime.player);
      if (t !== null) c.ColorFill(0, 0, width, bottom, t.color, t.alpha);
      c.ColorFill(0, bottom, width, height - bottom, 0x000000);
      hud.sides(c);
      hud.over(runtime);
      hud.draw(c);
      return c;
    },
  };
}
