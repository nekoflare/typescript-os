# Doom engine

The Doom engine from [doom-in-typescript](https://github.com/ObscuritySRL/doom-in-typescript)
(commit `78cc0e4e0bc4ebf5674727edf79c2840a3a82999`, 2026-05-18): a TypeScript rebuild of vanilla
Doom 1.9 checked against Chocolate Doom on the shareware DOOM1.WAD. These are the 142 files of its
`src/` that its game host (`launcher/gameHost.ts`: title, menus, play, intermission, finale) imports,
in their directories as upstream has them. The upstream repository has no license file.

`shell/apps/doom.tsx` is the TypeScriptOS side: the window, the keys, the palette and the menu drawing
(upstream's Win32 host, `launcher/win32GameHost.ts`, used bun:ffi and isn't here). The IWAD is the
kernel's (`kernel/wads/doom1.wad`, embedded by `platform/wad.c`, read with the `doomWad` intrinsic).

## Changed for TypeScriptOS

Mechanically, in every file:

- imports drop their `.ts` extensions (TypeScriptOS's tsc has no `allowImportingTsExtensions`)
- private names (`#x`) are `_x`, from before jsosc compiled private members
- `Object.freeze(...)` is `freeze(...)` from `./jsos.ts`, which returns its argument: TypeScriptOS has no
  `Object.freeze` yet, and the engine freezes only to catch its own mistakes
- `Number.MAX_SAFE_INTEGER`/`MIN_SAFE_INTEGER`/`POSITIVE_INFINITY` are literals (not in TypeScriptOS's `Number` yet)
- `Buffer` is `Uint8Array`, read with `./jsos.ts`'s little-endian helpers; so is `DataView`

By hand:

- `launcher/session.ts`: `loadLauncherResources` takes the IWAD's bytes (no `Bun.file`) and is synchronous
- `launcher/gameplayRenderer.ts`: `Math.tan(π/4)` is the constant V8 gives (no `Math.tan` in TypeScriptOS yet)
- `bootstrap/gameMode.ts`: no `Reflect.get`
- `launcher/gameRuntime.ts` (`tickGame`), parts of p_user.c's P_PlayerThink upstream hadn't wired:
  weapon changes (BT_CHANGE), P_DeathThink (the view sinks; use asks for rebirth), the power-up,
  damage and bonus counters with the fixed colormaps, and the automap ticker while it's up
- `render/maskedPass.ts` is new: monsters, items and walls that are seen through (r_things.c's R_DrawMasked and
  r_segs.c's drawsegs), which upstream projects and clips but never drew; `render/wallStore.ts`,
  `assembledOnSubsector.ts`, `assembledGameplay.ts` and `launcher/session.ts` call it
- `launcher/gameRuntime.ts`: `tickGame` runs the rooms' flickering lights, and `renderStatusBar` draws the
  status bar alone, for `shell/apps/doom-rt/`, which draws the levels by ray tracing
- `launcher/gameHost.ts`: fire and weapon keys in the input, Escape opens the menu over a paused game,
  New Game from there, End Game, Quit (the window closes), Read This!, rebirth reloading the level
  (G_DoReborn), and only episodes the IWAD has
