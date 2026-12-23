// What the desktop and an app running in an agent of its own (app-agent.ts,
// shown by agent-app.tsx) say to each other, as structured clones. The app
// draws each of its windows into pixels the desktop composites (Uint32Arrays
// over SharedArrayBuffers, two buffers of them: flip.ts), so frames pass no
// pixels: only which buffer they're in, and where they changed. Its main window's pixels come from the desktop; a window it opens
// itself (a dialog, a menu: owned-window.tsx) brings its own. Windows are
// numbered by the app: 0 is the main window.
import type { Cursor } from "@/fb";
import type { KeyInfo, RemoteTestId } from "@/react-fb";
import type { Flip } from "./flip";
import type { Look, Theme } from "./theme";
import type { WinKind, WMState } from "./wm";
import type { FromStreams, ToStreams } from "@/aud/remote";
import type { SystemSound } from "@/aud/sounds";
import type { User } from "@/posix/protocol";

export type ToApp =
  /** Whose it is, and the agent that has files. */
  | {
      type: "init";
      app: string;
      id: number;
      arg?: string;
      width: number;
      height: number;
      pixels: Uint32Array;
      look: Look;
      accent: number;
      /** Frames a second the display shows. */
      rate: number;
      files: number;
      user: User;
    }
  | { type: "resize"; width: number; height: number; pixels: Uint32Array }
  | { type: "theme"; look: Look; accent: number }
  /** The display shows so many frames a second now. */
  | { type: "rate"; rate: number }
  /** Where the pointer is over window `win`'s content, which buttons are held, how far the wheel turned. */
  | {
      type: "pointer";
      win: number;
      x: number;
      y: number;
      buttons: number;
      wheel: number;
    }
  | { type: "key"; win: number; down: boolean; info: KeyInfo }
  /** The user asked to close window `win` (its close button, Alt+F4): the app decides. */
  | { type: "close"; win: number }
  /** A press outside popup `win`, or its owner lost the focus: the app closes it (a menu). */
  | { type: "dismiss"; win: number }
  /** The desktop composites that buffer of window `win`'s from now on. */
  | { type: "shown"; win: number; of: number; buffer: number }
  /** News of the app's sound streams. */
  | { type: "audio"; m: FromStreams }
  | { type: "ping"; n: number }
  /** The window manager's state (for apps that read it), when it may have changed. */
  | { type: "wm-state"; state: WMState };

export type FromApp =
  /** [x0, x1) x [y0, y1) of window `win`'s pixels changed; where its testIDs are, for the script. */
  | ({
      type: "frame";
      win: number;
      ids: Record<string, RemoteTestId>;
    } & Flip)
  | { type: "cursor"; win: number; cursor: Cursor | undefined }
  /**
   * The app opened window `win`, owned by its window `owner`: content w x h
   * at (x, y) from the top left of the owner's content (centered over the
   * owner if undefined), drawn into `pixels`. Frameless: the app draws its
   * title bar itself; resizable: a dialog that has a grip.
   */
  | {
      type: "open";
      win: number;
      owner: number;
      kind: WinKind;
      modal: boolean;
      title: string;
      x?: number;
      y?: number;
      w: number;
      h: number;
      pixels: Uint32Array;
      frameless?: boolean;
      resizable?: boolean;
    }
  /** Window `win` has a new title, or content size (and pixels), or place (as in open), or decorations. */
  | {
      type: "update";
      win: number;
      title: string;
      w: number;
      h: number;
      pixels: Uint32Array;
      x?: number;
      y?: number;
      frameless?: boolean;
      resizable?: boolean;
      configured?: number;
    }
  /** The app closed window `win`. */
  | { type: "closed"; win: number }
  /** A window manager call the app made (its window's id among the arguments, as in the shell). */
  | {
      type: "wm";
      call:
        | "open"
        | "close"
        | "focus"
        | "move"
        | "resize"
        | "fit"
        | "minimize"
        | "maximize"
        | "setTitle"
        | "placeIcon";
      args: unknown[];
    }
  | { type: "pong"; n: number }
  /** A system sound for the desktop to play (a message box's). */
  | { type: "sound"; name: SystemSound }
  /** The app's own sounds: its streams (aud/remote.ts). */
  | { type: "audio"; m: ToStreams }
  /** The app changed the theme (Paint's Set As Wallpaper). */
  | { type: "set-theme"; theme: Theme };
