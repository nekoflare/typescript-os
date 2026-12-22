// The desktop, as far as a Wayland client (programs/wayland.c) sees it: it
// shows windows by saying what's in them, and does things to them.
import type { KeyInfo } from "../../src/react-fb";
import type { FromWayland } from "../../src/wayland/messages";
import type { Server } from "../../src/wayland/server";

const key = (code: string, shiftKey = false): KeyInfo => ({
  code,
  key: code,
  shiftKey,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  capsLock: false,
  numLock: false,
  repeat: false,
});

export class Desktop {
  readonly log: string[] = [];
  server!: Server;
  private states = 0;
  /** `later` does something a little later. */
  constructor(private readonly later: (f: () => void) => void) {}

  /** The pixels of a window at some places. */
  private picture(pixels: Uint32Array, w: number, h: number): string {
    const at = [0, 10, 16 + 8 * w, w - 1 + (h - 1) * w];
    return `${w}x${h}: ${at.map((i) => pixels[i].toString(16).padStart(8, "0")).join(" ")}`;
  }
  /** The window's two buffers, one after the other: a frame says which it's in. */
  private main: Uint32Array | null = null;
  private size = { w: 0, h: 0 };

  hear(m: FromWayland): void {
    const s = this.server;
    const say = (line: string): void => void this.log.push(line);
    const app = (root: number, x: Parameters<Server["receive"]>[0]): void =>
      this.later(() => void (root, s.receive(x)));
    switch (m.type) {
      case "wl-open": {
        this.main = m.window.pixels;
        this.size = m.window;
        say(
          `open "${m.window.title}" ${this.picture(m.window.pixels, m.window.w, m.window.h)}${m.window.frameless ? " frameless" : ""}${m.window.resizable ? "" : " fixed"}`,
        );
        const root = m.root;
        const pointer = (
          x: number,
          y: number,
          buttons: number,
          wheel = 0,
        ): void =>
          app(root, {
            type: "wl-app",
            root,
            m: { type: "pointer", win: 0, x, y, buttons, wheel },
          });
        app(root, { type: "wl-place", root, win: 0, x: 100, y: 100 });
        app(root, { type: "wl-focus", root, win: 0, active: true });
        pointer(5, 6, 0);
        pointer(7, 8, 1);
        pointer(70, 80, 1);
        pointer(7, 8, 0);
        pointer(7, 8, 0, 1);
        app(root, {
          type: "wl-app",
          root,
          m: { type: "key", win: 0, down: true, info: key("ShiftLeft", true) },
        });
        app(root, {
          type: "wl-app",
          root,
          m: { type: "key", win: 0, down: true, info: key("KeyA", true) },
        });
        app(root, {
          type: "wl-app",
          root,
          m: { type: "key", win: 0, down: false, info: key("KeyA", true) },
        });
        app(root, {
          type: "wl-app",
          root,
          m: { type: "key", win: 0, down: false, info: key("ShiftLeft") },
        });
        break;
      }
      case "wl-state": {
        this.main = m.window.pixels;
        this.size = m.window;
        say(
          `now "${m.window.title}" ${this.picture(m.window.pixels, m.window.w, m.window.h)}, answers ${m.window.configured}`,
        );
        break;
      }
      case "wl-closed":
        say("closed");
        break;
      case "wl-app": {
        const x = m.m;
        if (x.type === "frame") {
          say(
            `drawn ${x.win === 0 ? "window" : "popup"} ${x.x0},${x.y0} to ${x.x1},${x.y1}${x.win === 0 ? ` ${this.picture(this.main!.subarray(x.buffer * this.size.w * this.size.h), this.size.w, this.size.h)}` : ""}`,
          );
          // The subsurfaces were drawn: it should be bigger.
          if (x.win === 0 && this.states++ === 0)
            app(m.root, {
              type: "wl-configure",
              root: m.root,
              win: 0,
              n: 1,
              w: 80,
              h: 60,
              maximized: false,
              fullscreen: false,
            });
        } else if (x.type === "open") {
          say(
            `open ${x.kind} at ${x.x},${x.y} ${this.picture(x.pixels, x.w, x.h)}`,
          );
          app(m.root, {
            type: "wl-app",
            root: m.root,
            m: {
              type: "pointer",
              win: x.win,
              x: 3,
              y: 4,
              buttons: 0,
              wheel: 0,
            },
          });
          app(m.root, {
            type: "wl-app",
            root: m.root,
            m: { type: "dismiss", win: x.win },
          });
        } else if (x.type === "cursor")
          say(
            x.cursor === undefined
              ? "the arrow"
              : `a cursor ${x.cursor.width}x${x.cursor.height}`,
          );
        else say(x.type);
        break;
      }
      default:
        say(m.type);
    }
  }
}
