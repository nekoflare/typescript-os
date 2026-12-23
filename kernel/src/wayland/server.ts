// The Wayland server, and its compositor: it runs in the POSIX kernel's agent,
// where programs' memory is, and serves a socket of the kernel's own. A
// client's windows are the desktop's (messages.ts), drawn here.
import { USUAL_RATE, frameTime, setFrameRate } from "@/framerate";
import type { Connection } from "@/posix/sockets";
import type { Posix } from "@/posix/kernel";
import { MemoryFile } from "@/posix/vfs";
import type { OpenFile } from "@/posix/vfs";
import { O_RDWR } from "@/posix/vfs";
import type { FromWayland, ToWayland } from "./messages";
import * as P from "./protocols";
import { Data } from "./data";
import { bindDmabuf } from "./dmabuf";
import { Seat } from "./seat";
import {
  ColorBuffer,
  DEPTH,
  Region,
  Subsurface,
  Surface,
  bindShm,
  bindViewport,
} from "./surface";
import type { Rect } from "./surface";
import { Client, ProtocolError, Resource } from "./wire";
import type { Interface } from "./wire";
import {
  Shown,
  Toplevel,
  bindDecorations,
  bindDialogs,
  bindIcons,
  bindKdeDecorations,
  bindWmBase,
} from "./xdg";

/** Where a user's sockets and the like are (XDG_RUNTIME_DIR), and what the server's is called there (WAYLAND_DISPLAY). */
export const runtimeDirectory = (uid: number): string => `/run/user/${uid}`;
export const DISPLAY = "wayland-0";

/** At least so long between two frames, in milliseconds. */
const CLOCK_MONOTONIC = 1;
/** Activation tokens there can be, and how long one is good for, in milliseconds. */
const TOKENS = 64;
const TOKEN_TIME = 30000;

type Global = {
  name: number;
  type: Interface;
  version: number;
  bind: (r: Resource<never>) => void;
};

export class Server {
  readonly seat = new Seat(this);
  readonly data = new Data(this);
  /** The windows there are, by their root's number and theirs. */
  readonly windows = new Map<string, Shown>();
  /** Windows with something to draw. */
  readonly dirty = new Set<Shown>();
  /** Who wants to hear of the next frame. */
  frames: {
    surface: Surface;
    frames: Resource<typeof P.wl_callback>[];
    feedback: Resource<typeof P.wp_presentation_feedback>[];
  }[] = [];
  desktop = { w: 1024, h: 768, areaW: 1024, areaH: 724, rate: USUAL_RATE };
  private readonly globals: Global[] = [];
  private readonly clients = new Set<Client>();
  private lastSerial = 0;
  private lastKey = 0;
  private lastFrame = -frameTime();
  private scheduled = false;

  /** There's a GPU to draw with (or it's now known there is none): clients that come from now on may use it. */
  readonly gpu: () => void;

  constructor(
    readonly posix: Posix,
    readonly send: (m: FromWayland) => void,
  ) {
    const global = <I extends Interface>(
      type: I,
      version: number,
      bind: (r: Resource<I>) => void,
    ): void =>
      void this.globals.push({
        name: this.globals.length + 1,
        type,
        version,
        bind: bind as Global["bind"],
      });
    global(P.wl_compositor, 6, (r) =>
      r.on({
        create_surface: (id) => {
          const s = new Surface(this, r.make(P.wl_surface, id));
          s.onEnd.push(() => this.seat.forget(s));
        },
        create_region: (id) => Region.bind(r.make(P.wl_region, id)),
      }),
    );
    global(P.wl_subcompositor, 1, (r) =>
      r.on({
        get_subsurface: (id, s, p) => {
          const [surface, parent] = [s.as(Surface), p.as(Surface)];
          if (surface === parent || parent.root === surface)
            r.error(1, "a surface can't be its own parent");
          if (parent.depth + 1 + surface.levels > DEPTH)
            r.error(1, "subsurfaces are nested too deep");
          const sub = new Subsurface(
            r.make(P.wl_subsurface, id),
            surface,
            parent,
          );
          surface.setRole(sub, () =>
            r.error(0, "the surface has another role"),
          );
        },
      }),
    );
    global(P.wl_shm, 2, bindShm);
    this.gpu = () => {
      const card = posix.kernel.drm.drawing;
      if (card >= 0)
        global(P.zwp_linux_dmabuf_v1, 4, (r) => bindDmabuf(this, card, r));
    };
    global(P.wl_seat, 9, (r) => this.seat.bind(r));
    global(P.wl_output, 4, (r) => this.bindOutput(r));
    global(P.wl_data_device_manager, 3, (r) => this.data.bind(r));
    global(P.zwp_primary_selection_device_manager_v1, 1, (r) =>
      this.data.bindPrimary(r),
    );
    global(P.xdg_wm_base, 6, (r) => bindWmBase(this, r));
    global(P.zxdg_decoration_manager_v1, 1, bindDecorations);
    global(P.org_kde_kwin_server_decoration_manager, 1, bindKdeDecorations);
    global(P.xdg_wm_dialog_v1, 1, bindDialogs);
    global(P.xdg_toplevel_icon_manager_v1, 1, bindIcons);
    global(P.xdg_activation_v1, 1, (r) => this.bindActivation(r));
    global(P.xdg_system_bell_v1, 1, (r) =>
      r.on({ ring: () => this.send({ type: "wl-bell" }) }),
    );
    global(P.zxdg_output_manager_v1, 3, (r) =>
      r.on({
        get_xdg_output: (id, o) => {
          const x = r.make(P.zxdg_output_v1, id);
          this.describeLogically(x);
          // (done is wl_output's, from version 3 on.)
          if (x.version >= 3)
            (o as unknown as Resource<typeof P.wl_output>).send("done");
          else x.send("done");
        },
      }),
    );
    global(P.wp_viewporter, 1, (r) =>
      r.on({
        get_viewport: (id, s) =>
          bindViewport(r.make(P.wp_viewport, id), s.as(Surface)),
      }),
    );
    global(P.wp_single_pixel_buffer_manager_v1, 1, (r) =>
      r.on({
        create_u32_rgba_buffer: (id, red, green, blue, alpha) =>
          void new ColorBuffer(
            r.make(P.wl_buffer, id),
            (((alpha >>> 24) << 24) |
              ((red >>> 24) << 16) |
              ((green >>> 24) << 8) |
              (blue >>> 24)) >>>
              0,
          ),
      }),
    );
    global(P.wp_cursor_shape_manager_v1, 1, (r) => this.seat.bindShapes(r));
    global(P.wp_presentation, 2, (r) => {
      r.on({
        feedback: (s, id) =>
          s.as(Surface).feedback(r.make(P.wp_presentation_feedback, id)),
      });
      r.send("clock_id", CLOCK_MONOTONIC);
    });
    global(P.wl_fixes, 1, (r) =>
      r.on({ destroy_registry: (x) => x.destroy() }),
    );
  }

  private stop: (() => void) | null = null;
  /** Takes connections from a user's programs (nobody else's, but root's, get at it). */
  listen(uid: number, gid: number): void {
    this.close();
    this.stop = this.posix.serve(
      runtimeDirectory(uid),
      DISPLAY,
      uid,
      gid,
      (c) => this.connected(c),
    );
  }
  /** Takes none any more; those there are end. */
  close(): void {
    this.stop?.();
    this.stop = null;
    for (const c of [...this.clients]) c.close();
  }

  now(): number {
    return this.posix.kernel.now();
  }
  serial(): number {
    return ++this.lastSerial;
  }
  nextKey(): number {
    return ++this.lastKey;
  }
  /** A file in memory that nobody can name, with a reference to it. */
  sharedFile(data: Uint8Array): OpenFile {
    const f = new MemoryFile(this.posix.kernel.pool, 0o600, 0, 0);
    f.write(data, 0);
    return f.open(null, O_RDWR).ref();
  }

  // ------------------------------------------------------------ clients

  /** The clients connected. */
  get connections(): Iterable<Client> {
    return this.clients;
  }

  private connected(connection: Connection): void {
    const client = new Client(
      connection,
      (c) => {
        const display: Resource<typeof P.wl_display> = new Resource(
          c,
          P.wl_display,
          1,
          1,
        );
        display.on({
          sync: (id) => {
            const cb = c.make(P.wl_callback, 1, id);
            cb.send("done", this.lastSerial);
            cb.destroy();
          },
          get_registry: (id) => {
            const r = c.make(P.wl_registry, 1, id);
            r.on({
              bind: (name, n) => {
                const g = this.globals.find((x) => x.name === name);
                if (
                  g === undefined ||
                  g.type.name !== n.interface ||
                  n.version < 1 ||
                  n.version > g.version
                )
                  throw new ProtocolError(
                    r as unknown as Resource,
                    0,
                    `no global ${name} (${n.interface} ${n.version})`,
                  );
                g.bind(c.make(g.type, n.version, n.id) as Resource<never>);
              },
            });
            for (const g of this.globals)
              r.send("global", g.name, g.type.name, g.version);
          },
        });
        return display as unknown as Resource;
      },
      (c) => this.clients.delete(c),
      (line) => this.posix.kernel.host.log(`wayland: ${line}`),
    );
    this.clients.add(client);
  }

  private bindOutput(r: Resource<typeof P.wl_output>): void {
    this.describe(r);
  }
  /** A surface is on the output now. */
  entered(s: Surface): void {
    for (const o of [...s.resource.client.all(P.wl_output)])
      s.resource.send("enter", o as unknown as Resource);
  }
  left(s: Surface): void {
    for (const o of [...s.resource.client.all(P.wl_output)])
      s.resource.send("leave", o as unknown as Resource);
  }
  private describe(r: Resource<typeof P.wl_output>): void {
    const { w, h } = this.desktop;
    // (96 pixels to the inch.)
    r.send(
      "geometry",
      0,
      0,
      Math.round(w * 0.2646),
      Math.round(h * 0.2646),
      0,
      "TypeScriptOS",
      "Desktop",
      0,
    );
    r.send("mode", 3, w, h, Math.round(this.desktop.rate * 1000));
    r.send("scale", 1);
    r.send("name", "desktop");
    r.send("description", "The desktop");
    r.send("done");
  }
  private describeLogically(x: Resource<typeof P.zxdg_output_v1>): void {
    x.send("logical_position", 0, 0);
    x.send("logical_size", this.desktop.w, this.desktop.h);
    x.send("name", "desktop");
    x.send("description", "The desktop");
  }
  /** Tokens that may pass the focus on, once, and until when. */
  private readonly tokens = new Map<string, number>();
  private bindActivation(r: Resource<typeof P.xdg_activation_v1>): void {
    r.on({
      get_activation_token: (id) => {
        const t = r.make(P.xdg_activation_token_v1, id);
        let serial = -1;
        t.on({
          set_serial: (n, _seat) => void (serial = n),
          commit: () => {
            const b = new Uint8Array(16);
            this.posix.kernel.host.random(b);
            const token = [...b]
              .map((v) => v.toString(16).padStart(2, "0"))
              .join("");
            // Who was last spoken to by the user may pass the focus on.
            if (
              serial === this.seat.lastSerial &&
              this.seat.lastClient === r.client
            ) {
              for (const [k, until] of this.tokens)
                if (until < this.now() || this.tokens.size >= TOKENS)
                  this.tokens.delete(k);
              this.tokens.set(token, this.now() + TOKEN_TIME);
            }
            t.send("done", token);
          },
        });
      },
      activate: (token, s) => {
        const role = s.as(Surface).root.role;
        const until = this.tokens.get(token) ?? 0;
        this.tokens.delete(token);
        if (until >= this.now() && role instanceof Toplevel && role.open)
          this.send({
            type: "wl-do",
            root: role.top.number,
            win: role.key,
            what: "activate",
            edges: 0,
          });
      },
    });
  }

  // ------------------------------------------------------------ frames

  /** Part of a surface tree changed. */
  damaged(root: Surface, r: Rect): void {
    if (root.role instanceof Shown) root.role.damage(r);
  }
  /** There's something to draw, or somebody waits for a frame. */
  schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    this.posix.kernel.after(
      Math.max(this.now(), this.lastFrame + frameTime()),
      () => this.frame(),
    );
  }
  private frame(): void {
    this.scheduled = false;
    // (By the clock, not by when it came to it: being late isn't made up of being later.)
    const now = this.now();
    const due = this.lastFrame + frameTime();
    this.lastFrame = now - due < frameTime() ? due : now;
    const dirty = [...this.dirty];
    this.dirty.clear();
    for (const w of dirty) w.surface.resource.client.guard(() => w.paint());
    // The pointer may be over something else now.
    if (dirty.length > 0) this.seat.retarget();
    // Who's hidden has no frames: it needn't draw.
    const hidden = (s: Surface): boolean => {
      const role = s.root.role;
      return role instanceof Shown && role.hidden;
    };
    const waiting = this.frames.filter((f) => !hidden(f.surface));
    this.frames = this.frames.filter(
      (f) => f.surface.alive && hidden(f.surface),
    );
    const ms = Math.floor(this.lastFrame) >>> 0;
    const seconds = Math.floor(this.lastFrame / 1000);
    for (const f of waiting) {
      for (const c of f.frames) {
        c.send("done", ms);
        c.destroy();
      }
      for (const b of f.feedback) {
        b.send(
          "presented",
          0,
          seconds,
          Math.floor((this.lastFrame % 1000) * 1e6),
          Math.round(frameTime() * 1e6),
          0,
          0,
          0,
        );
        b.destroy();
      }
    }
  }

  // ------------------------------------------------------------ the desktop

  /** The desktop says something. */
  receive(m: ToWayland): void {
    if (m.type === "wl-desktop") {
      const was = this.desktop;
      const { w, h, areaW, areaH, rate } = m;
      this.desktop = { w, h, areaW, areaH, rate };
      setFrameRate(rate);
      if (was.w !== w || was.h !== h || was.rate !== rate)
        for (const c of this.clients) {
          for (const x of [...c.all(P.zxdg_output_v1)])
            this.describeLogically(x);
          for (const o of [...c.all(P.wl_output)]) this.describe(o);
        }
      return;
    }
    if (m.type === "wl-keymap") {
      this.seat.setLayout(m.layout);
      return;
    }
    if (m.type === "wl-gone") {
      const w = this.windows.get(`${m.root}/0`);
      w?.surface.resource.client.close();
      return;
    }
    const key = m.type === "wl-app" ? ("win" in m.m ? m.m.win : -1) : m.win;
    const w = this.windows.get(`${m.root}/${key}`);
    if (w === undefined) return;
    w.surface.resource.client.guard(() => this.about(w, m));
  }
  private about(
    w: Shown,
    m: Exclude<ToWayland, { type: "wl-desktop" | "wl-gone" | "wl-keymap" }>,
  ): void {
    if (m.type === "wl-place") w.place = { x: m.x, y: m.y };
    else if (m.type === "wl-show") w.show(m.shown);
    else if (m.type === "wl-focus") {
      if (w instanceof Toplevel) this.seat.focusWindow(w, m.active);
    } else if (m.type === "wl-configure") {
      if (w instanceof Toplevel) w.want(m);
    } else if (m.m.type === "pointer")
      this.seat.pointer(w, m.m.x, m.m.y, m.m.buttons, m.m.wheel);
    else if (m.m.type === "key") this.seat.key(m.m.down, m.m.info);
    else if (m.m.type === "shown") w.taken(m.m.of, m.m.buffer);
    else if (m.m.type === "close") {
      if (w instanceof Toplevel) w.askToClose();
    } else if (m.m.type === "dismiss" && !(w instanceof Toplevel))
      (w as Shown & { dismiss(): void }).dismiss();
  }
}
