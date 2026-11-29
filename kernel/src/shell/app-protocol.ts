// What the desktop and an app running in an agent of its own (app-agent.ts,
// shown by agent-app.tsx) say to each other, as structured clones. The app
// draws into `pixels`, a Uint32Array over a SharedArrayBuffer the desktop
// composites into its window, so frames pass no pixels: only where they
// changed.
import type { Cursor } from "../fb";
import type { KeyInfo, RemoteTestId } from "../react-fb";
import type { Look, Theme } from "./theme";
import type { WMState } from "./wm";

export type ToApp =
  | { type: "init"; app: string; id: number; arg?: string; width: number; height: number; pixels: Uint32Array; look: Look; accent: number }
  | { type: "resize"; width: number; height: number; pixels: Uint32Array }
  | { type: "theme"; look: Look; accent: number }
  /** Where the pointer is over the app's content, which buttons are held, how far the wheel turned. */
  | { type: "pointer"; x: number; y: number; buttons: number; wheel: number }
  | { type: "key"; down: boolean; info: KeyInfo }
  | { type: "ping"; n: number }
  /** The window manager's state (for apps that read it), when it may have changed. */
  | { type: "wm-state"; state: WMState };

export type FromApp =
  /** [x0, x1) x [y0, y1) of the surface changed; where its testIDs are, for the script. */
  | { type: "frame"; x0: number; y0: number; x1: number; y1: number; ids: Record<string, RemoteTestId> }
  | { type: "cursor"; cursor: Cursor | undefined }
  /** A window manager call the app made (its window's id among the arguments, as in the shell). */
  | { type: "wm"; call: "open" | "close" | "focus" | "move" | "resize" | "fit" | "minimize" | "maximize" | "setTitle"; args: unknown[] }
  | { type: "pong"; n: number }
  /** The app changed the theme (Paint's Set As Wallpaper). */
  | { type: "set-theme"; theme: Theme };
