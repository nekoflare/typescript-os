// xdg-shell: surfaces as windows. A toplevel is a window of the desktop's, or
// one that its parent's window owns (a dialog); a popup is a window owned by
// the one it's over. They're drawn (composited) here, into pixels the desktop
// shows.
import { BackBuffer, newBuffers } from "@/shell/flip";
import type { Flip } from "@/shell/flip";
import type { Surface as Image } from "@/fb";
import type { FromApp } from "@/shell/app-protocol";
import type {
  org_kde_kwin_server_decoration,
  org_kde_kwin_server_decoration_manager,
  xdg_dialog_v1,
  xdg_popup,
  xdg_positioner,
  xdg_surface,
  xdg_toplevel,
  xdg_toplevel_icon_manager_v1,
  xdg_toplevel_icon_v1,
  xdg_wm_base,
  xdg_wm_dialog_v1,
  zxdg_decoration_manager_v1,
  zxdg_toplevel_decoration_v1,
} from "./protocols";
import {
  org_kde_kwin_server_decoration as kdeDecorationType,
  xdg_dialog_v1 as dialogType,
  xdg_popup as popupType,
  xdg_positioner as positionerType,
  xdg_surface as surfaceType,
  xdg_toplevel as toplevelType,
  xdg_toplevel_icon_v1 as iconType,
  zxdg_toplevel_decoration_v1 as decorationType,
} from "./protocols";
import type { ToWayland, WindowState } from "./messages";
import type { Server } from "./server";
import { Buffer, DEPTH, SIDE, Surface, rect, union } from "./surface";
import type { Rect, Role } from "./surface";
import type { Client, Resource } from "./wire";

/** xdg_wm_base's errors. */
const ROLE = 0;
const DEFUNCT_SURFACES = 1;
const INVALID_POPUP_PARENT = 3;
const INVALID_SURFACE_STATE = 4;
const INVALID_POSITIONER = 5;
/** xdg_surface's. */
const NOT_CONSTRUCTED = 1;
const ALREADY_CONSTRUCTED = 2;
const UNCONFIGURED_BUFFER = 3;
const INVALID_SERIAL = 4;
const INVALID_SIZE = 5;
/** xdg_toplevel's states. */
const MAXIMIZED = 1;
const FULLSCREEN = 2;
const ACTIVATED = 4;
const SUSPENDED = 9;
const TILED = [5, 6, 7, 8];
/** xdg_popup's error. */
const INVALID_GRAB = 0;

type Box = { x: number; y: number; w: number; h: number };

// ------------------------------------------------------------ xdg_surface

export class XdgSurface {
  private pendingGeometry: Box | null = null;
  private setGeometry: Box | null = null;
  /** Configured, and not yet acknowledged. */
  private serials: number[] = [];
  /** Acknowledged one. */
  configured = false;
  shown: Shown | null = null;

  constructor(
    readonly server: Server,
    readonly resource: Resource<typeof xdg_surface>,
    readonly surface: Surface,
  ) {
    resource.data = this;
    const unused = (): void => {
      if (this.shown !== null)
        resource.error(
          ALREADY_CONSTRUCTED,
          "the xdg_surface has a role object",
        );
    };
    const role = (s: Shown): void =>
      surface.setRole(s, () =>
        resource.error(ROLE, "the surface has another role"),
      );
    resource
      .on({
        get_toplevel: (id) => {
          unused();
          const t = new Toplevel(this, resource.make(toplevelType, id));
          this.shown = t;
          role(t);
        },
        get_popup: (id, parent, positioner) => {
          unused();
          const over = parent === null ? null : parent.as(XdgSurface).shown;
          if (over === null)
            return resource.error(
              INVALID_POPUP_PARENT,
              "a popup needs a parent",
            );
          const p = new Popup(
            this,
            resource.make(popupType, id),
            over,
            positioner.as(Positioner).copy(),
          );
          this.shown = p;
          role(p);
        },
        set_window_geometry: (x, y, w, h) => {
          if (this.shown === null)
            resource.error(NOT_CONSTRUCTED, "no role object");
          if (w <= 0 || h <= 0)
            resource.error(INVALID_SIZE, "invalid window geometry");
          this.pendingGeometry = { x, y, w, h };
        },
        ack_configure: (serial) => {
          if (this.shown === null)
            resource.error(NOT_CONSTRUCTED, "no role object");
          const i = this.serials.indexOf(serial);
          if (i < 0) resource.error(INVALID_SERIAL, `no configure ${serial}`);
          this.serials.splice(0, i + 1);
          this.configured = true;
          this.shown?.acknowledged(serial);
        },
      })
      .onEnd(() => {
        this.shown?.end();
      });
  }
  configure(): number {
    const serial = this.server.serial();
    if (this.serials.length >= SERIALS) this.serials.shift();
    this.serials.push(serial);
    this.resource.send("configure", serial);
    return serial;
  }
  /** Its surface was committed: the new geometry holds. */
  committed(): void {
    if (this.surface.mapped && !this.configured)
      this.resource.error(UNCONFIGURED_BUFFER, "a buffer before ack_configure");
    if (this.pendingGeometry !== null) this.setGeometry = this.pendingGeometry;
    this.pendingGeometry = null;
  }
  unmapped(): void {
    this.setGeometry = null;
    this.configured = false;
    this.serials = [];
  }
  /** What of the surface the window is. */
  get geometry(): Box {
    const s = this.surface;
    const g = this.setGeometry;
    if (g === null) return { x: 0, y: 0, w: s.width, h: s.height };
    // Within what there is, of it and its subsurfaces.
    let all: Rect | null = null;
    for (const t of s.tree())
      all = union(all, rect(t.x, t.y, t.surface.width, t.surface.height));
    if (all === null) return { x: 0, y: 0, w: s.width, h: s.height };
    const x0 = Math.max(all.x0, g.x);
    const y0 = Math.max(all.y0, g.y);
    const x1 = Math.min(all.x1, g.x + g.w);
    const y1 = Math.min(all.y1, g.y + g.h);
    return x0 < x1 && y0 < y1
      ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
      : { x: 0, y: 0, w: s.width, h: s.height };
  }
  /** The client leaves room around its window, for shadows it draws. */
  get inset(): boolean {
    const g = this.setGeometry;
    return (
      g !== null &&
      (g.x > 0 ||
        g.y > 0 ||
        g.w < this.surface.width ||
        g.h < this.surface.height)
    );
  }
}

// ------------------------------------------------------------ windows

/** Windows a client can have, the longest title and application ID, and an icon's pictures and their biggest size. */
const WINDOWS = 256;
const TITLE = 1024;
const APP_ID = 256;
const PICTURES = 16;
const PICTURE = 512;
/** Configurations that weren't acknowledged, which are remembered. */
const SERIALS = 1024;
const windowsOf = new WeakMap<Client, number>();

/** What a window that isn't there is drawn on. */
const NOTHING = new BackBuffer(newBuffers(0, 0), 0, 0);

/** A toplevel or popup, as a window of the desktop's. */
export abstract class Shown implements Role {
  abstract readonly name: string;
  /** The desktop has a window for it. */
  open = false;
  /** Its number among its root's windows (0: the root). */
  key = 0;
  /** Where its contents are on the desktop. */
  place: { x: number; y: number } | null = null;
  /** The desktop doesn't show its window: it's minimized. */
  hidden = false;
  readonly popups: Popup[] = [];
  protected buffer: BackBuffer = NOTHING;
  protected w = 0;
  protected h = 0;
  /** What of it is to be drawn. */
  private dirty: Rect | null = null;
  private geometry: Box = { x: 0, y: 0, w: 0, h: 0 };

  constructor(readonly xdg: XdgSurface) {
    const c = xdg.resource.client;
    const n = (windowsOf.get(c) ?? 0) + 1;
    if (n > WINDOWS) c.refuse("too many windows");
    windowsOf.set(c, n);
  }
  get server(): Server {
    return this.xdg.server;
  }
  get surface(): Surface {
    return this.xdg.surface;
  }
  /** The toplevel that's a window of its own: it, or what it's over. */
  abstract get top(): Toplevel;
  /** Its window was opened (or has another size, or is another), and is drawn. */
  protected abstract present(opened: boolean, resized: boolean): void;
  protected abstract hide(): void;
  acknowledged(_serial: number): void {}
  /** Its first commit: it's to be configured. */
  protected abstract initial(): void;

  committed(): void {
    this.xdg.committed();
    if (this.surface.mapped) {
      const g = this.xdg.geometry;
      const was = this.geometry;
      this.geometry = g;
      if (
        !this.open ||
        g.x !== was.x ||
        g.y !== was.y ||
        g.w !== was.w ||
        g.h !== was.h
      )
        this.damage(rect(g.x, g.y, g.w, g.h));
      else if (this.stateChanged()) this.damage(rect(g.x, g.y, 0, 0));
      return;
    }
    if (this.open) {
      this.close();
      this.xdg.unmapped();
    } else if (!this.xdg.configured) this.initial();
  }
  /** Something the desktop knows of it is another, so it's to be told. */
  protected stateChanged(): boolean {
    return false;
  }
  /** Part of its surface tree changed. */
  damage(r: Rect): void {
    if (!this.surface.mapped || !this.xdg.configured) return;
    this.dirty = this.dirty === null ? { ...r } : union(this.dirty, r);
    this.server.dirty.add(this);
    this.server.schedule();
  }
  /** Draws what changed, and shows it. */
  paint(): void {
    const d = this.dirty;
    this.dirty = null;
    if (d === null || !this.surface.mapped) return;
    const { x: gx, y: gy, w, h } = this.geometry;
    const resized = w !== this.w || h !== this.h;
    if (resized) {
      if (w > 2 * SIDE || h > 2 * SIDE)
        this.surface.resource.client.refuse("the window is too big");
      this.resize(0, 0);
      this.resize(w, h);
      this.buffer = new BackBuffer(newBuffers(w, h), w, h);
    }
    const opened = !this.open;
    const r =
      resized || opened
        ? rect(0, 0, w, h)
        : {
            x0: Math.max(0, d.x0 - gx),
            y0: Math.max(0, d.y0 - gy),
            x1: Math.min(w, d.x1 - gx),
            y1: Math.min(h, d.y1 - gy),
          };
    const some = r.x0 < r.x1 && r.y0 < r.y1;
    if (some) this.compose(r, gx, gy);
    if (opened || resized) this.buffer.begin();
    if (opened) {
      this.open = true;
      this.server.entered(this.surface);
    }
    this.present(opened, resized);
    if (some && !opened && !resized)
      this.tell(this.buffer.publish(r.x0, r.y0, r.x1, r.y1));
  }
  /** Tells the desktop of a frame. */
  private tell(f: Flip | null): void {
    if (f !== null) this.say({ type: "frame", win: this.key, ...f, ids: {} });
  }
  /** The desktop composites that buffer now. */
  taken(of: number, buffer: number): void {
    this.tell(this.buffer.shown(of, buffer));
  }
  private resize(w: number, h: number): void {
    this.surface.resource.client.charge((w * h - this.w * this.h) * 4);
    this.w = w;
    this.h = h;
  }
  private compose(r: Rect, gx: number, gy: number): void {
    let first = true;
    for (const t of this.surface.tree()) {
      const x = t.x - gx;
      const y = t.y - gy;
      const s = t.surface;
      if (
        first &&
        (x > r.x0 || y > r.y0 || x + s.width < r.x1 || y + s.height < r.y1)
      )
        for (let j = r.y0; j < r.y1; j++)
          this.buffer.pixels.fill(0, j * this.w + r.x0, j * this.w + r.x1);
      s.draw(this.buffer.pixels, this.w, x, y, r, first);
      first = false;
    }
  }
  /** The desktop has no window for it any more. */
  close(): void {
    for (const p of this.popups.slice().reverse()) p.dismiss();
    if (!this.open) return;
    this.open = this.hidden = false;
    this.place = null;
    this.resize(0, 0);
    this.buffer = NOTHING;
    this.server.seat.hidden(this);
    this.server.left(this.surface);
    this.hide();
  }
  show(shown: boolean): void {
    if (this.hidden === !shown) return;
    this.hidden = !shown;
    if (shown) this.server.schedule();
  }
  say(m: FromApp): void {
    this.server.send({ type: "wl-app", root: this.top.number, m });
  }
  /** The surface at a point of its window, and where in it. */
  under(
    x: number,
    y: number,
  ): { surface: Surface; x: number; y: number } | null {
    return this.surface.under(x + this.geometry.x, y + this.geometry.y);
  }
  /** A point of its window, as one of a surface in it. */
  within(s: Surface, x: number, y: number): { x: number; y: number } {
    const p = s.position();
    return { x: x + this.geometry.x - p.x, y: y + this.geometry.y - p.y };
  }
  get size(): { w: number; h: number } {
    return { w: this.geometry.w, h: this.geometry.h };
  }
  abstract end(): void;
  ended(): void {
    this.end();
  }
  protected finish(): void {
    const c = this.xdg.resource.client;
    windowsOf.set(c, (windowsOf.get(c) ?? 1) - 1);
    this.close();
    this.server.dirty.delete(this);
    if (this.surface.role === this) this.surface.role = null;
    if (this.xdg.shown === this) this.xdg.shown = null;
    this.xdg.unmapped();
  }
}

// ------------------------------------------------------------ toplevels

export class Toplevel extends Shown {
  readonly name = "xdg_toplevel";
  /** Its window's number, where it's one of its own (else 0). */
  number = 0;
  title = "";
  appId = "";
  private parent: Toplevel | null = null;
  readonly children: Toplevel[] = [];
  /** What it's opened over, while it's open. */
  private owner: Toplevel | null = null;
  modal = false;
  icon: Image | null = null;
  private min = { w: 0, h: 0 };
  private max = { w: 0, h: 0 };
  /** Who draws its decorations, if that was said. */
  decoration: "client" | "server" | null = null;
  private wanted = { n: 0, w: 0, h: 0, maximized: false, fullscreen: false };
  private active = false;
  private done = false;
  /** The wl-configures sent on, by their serials, and the last acknowledged. */
  private sent: { serial: number; n: number }[] = [];
  private configuredTo = 0;
  private shownState = "";
  /** What's sent to the client last, to not say it again. */
  private last = "";

  constructor(
    xdg: XdgSurface,
    readonly resource: Resource<typeof xdg_toplevel>,
  ) {
    super(xdg);
    resource.data = this;
    const ask = (
      what: Extract<Parameters<Server["send"]>[0], { type: "wl-do" }>["what"],
      edges = 0,
    ): void => {
      // (All of the screen is only for who has the keyboard: a window that was opened, or that the user is in.)
      if (
        what === "fullscreen" &&
        this.open &&
        this.server.seat.keysClient !== resource.client
      )
        return;
      if (this.open)
        this.server.send({
          type: "wl-do",
          root: this.top.number,
          win: this.key,
          what,
          edges,
        });
      else if (what === "maximize" || what === "unmaximize")
        this.wanted.maximized = what === "maximize";
      else if (what === "fullscreen" || what === "unfullscreen")
        this.wanted.fullscreen = what === "fullscreen";
    };
    resource
      .on({
        set_parent: (p) => this.setParent(p === null ? null : p.as(Toplevel)),
        set_title: (t) => {
          this.title = t.slice(0, TITLE);
          this.renamed();
        },
        set_app_id: (id) => void (this.appId = id.slice(0, APP_ID)),
        set_min_size: (w, h) => void (this.min = { w, h }),
        set_max_size: (w, h) => void (this.max = { w, h }),
        move: (_seat, _serial) => {
          if (!this.server.seat.pressed) return;
          this.server.seat.release();
          ask("move");
        },
        resize: (_seat, _serial, edges) => {
          if (!this.server.seat.pressed) return;
          this.server.seat.release();
          ask("resize", edges);
        },
        set_maximized: () => ask("maximize"),
        unset_maximized: () => ask("unmaximize"),
        set_fullscreen: () => ask("fullscreen"),
        unset_fullscreen: () => ask("unfullscreen"),
        set_minimized: () => ask("minimize"),
      })
      .onEnd(() => this.end());
  }
  override get top(): Toplevel {
    return this.owner === null ? this : this.owner.top;
  }
  private setParent(p: Toplevel | null): void {
    for (let t = p; t !== null; t = t.parent) if (t === this) return;
    // (One of too many has none.)
    if (p !== null && p.depth + 1 + this.levels > DEPTH) p = null;
    this.parent?.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = p;
    p?.children.push(this);
  }
  /** How many it's the child of, and how many generations it has. */
  private get depth(): number {
    let n = 0;
    for (let t = this.parent; t !== null; t = t.parent) n++;
    return n;
  }
  private get levels(): number {
    let n = 0;
    for (const c of this.children) n = Math.max(n, 1 + c.levels);
    return n;
  }
  /** The client draws its decorations: it said so, or it looks so. */
  get frameless(): boolean {
    return (
      this.decoration === "client" ||
      (this.decoration === null && this.xdg.inset)
    );
  }
  get resizable(): boolean {
    return (
      this.min.w === 0 ||
      this.min.h === 0 ||
      this.min.w !== this.max.w ||
      this.min.h !== this.max.h
    );
  }
  private renamed(): void {
    if (this.open && this.stateChanged()) this.damage(rect(0, 0, 0, 0));
  }

  // ------------------------------------------------------------ configuring

  protected initial(): void {
    const area = this.server.desktop;
    this.resource.send("wm_capabilities", u32s([2, 3, 4]));
    this.resource.send("configure_bounds", area.areaW, area.areaH);
    // One that asked for all of the screen already is told how big that is: 0 x 0 would leave the size to it,
    // and it may not have one of its own.
    if (this.wanted.fullscreen) {
      this.wanted.w = area.w;
      this.wanted.h = area.h;
    }
    this.configure(true);
  }
  /** Tells the client what's wanted of it. */
  configure(always = false): void {
    const { w, h, maximized, fullscreen } = this.wanted;
    const states: number[] = [];
    if (maximized) states.push(MAXIMIZED);
    if (fullscreen) states.push(FULLSCREEN);
    if (this.active) states.push(ACTIVATED);
    if (this.hidden && this.resource.version >= 6) states.push(SUSPENDED);
    // Its edges are the desktop's to draw, and to be dragged by.
    if (this.frameless && this.resource.version >= 2) states.push(...TILED);
    const what = `${w} ${h} ${states.join()}`;
    if (
      !always &&
      what === this.last &&
      this.wanted.n === (this.sent.at(-1)?.n ?? this.configuredTo)
    )
      return;
    this.last = what;
    this.resource.send("configure", w, h, u32s(states));
    if (this.sent.length >= SERIALS) this.sent.shift();
    this.sent.push({ serial: this.xdg.configure(), n: this.wanted.n });
  }
  override acknowledged(serial: number): void {
    const i = this.sent.findIndex((s) => s.serial === serial);
    if (i < 0) return;
    this.configuredTo = this.sent[i].n;
    this.sent.splice(0, i + 1);
  }
  /** The desktop says how big it should be. */
  want(m: Extract<ToWayland, { type: "wl-configure" }>): void {
    this.wanted = {
      n: m.n,
      w: m.w,
      h: m.h,
      maximized: m.maximized,
      fullscreen: m.fullscreen,
    };
    if (this.resource.alive) this.configure();
  }
  override show(shown: boolean): void {
    super.show(shown);
    if (this.open && this.resource.alive) this.configure();
  }
  activate(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    if (this.open && this.resource.alive) this.configure();
  }
  decorate(by: "client" | "server"): void {
    if (this.decoration === by) return;
    this.decoration = by;
    if (this.xdg.configured) this.configure();
    this.renamed();
  }

  // ------------------------------------------------------------ the window

  private get state(): WindowState {
    return {
      title: this.title,
      w: this.w,
      h: this.h,
      pixels: this.buffer.shared,
      frameless: this.frameless,
      resizable: this.resizable,
      configured: this.configuredTo,
    };
  }
  private describe(): string {
    return `${this.title}\0${this.frameless}${this.resizable}${this.configuredTo}`;
  }
  protected override stateChanged(): boolean {
    return this.describe() !== this.shownState;
  }
  protected present(opened: boolean, resized: boolean): void {
    const changed = this.stateChanged();
    this.shownState = this.describe();
    const s = this.server;
    if (opened) {
      // A dialog of a window that's there: that one owns it.
      const parent =
        this.parent !== null && this.parent.open ? this.parent : null;
      this.owner = parent;
      if (parent !== null) {
        this.key = s.nextKey();
        this.say({
          type: "open",
          win: this.key,
          owner: parent.key,
          kind: "dialog",
          modal: this.modal,
          title: this.title,
          w: this.w,
          h: this.h,
          pixels: this.buffer.shared,
          frameless: this.frameless,
          resizable: this.resizable,
        });
        s.windows.set(`${this.top.number}/${this.key}`, this);
        return;
      }
      this.key = 0;
      this.number = s.nextKey();
      s.windows.set(`${this.number}/0`, this);
      s.send({
        type: "wl-open",
        root: this.number,
        appId: this.appId,
        icon: this.icon,
        fullscreen: this.wanted.fullscreen,
        window: this.state,
      });
      return;
    }
    if (!resized && !changed) return;
    if (this.owner !== null)
      this.say({
        type: "update",
        win: this.key,
        title: this.title,
        w: this.w,
        h: this.h,
        pixels: this.buffer.shared,
        frameless: this.frameless,
        resizable: this.resizable,
        configured: this.configuredTo,
      });
    else s.send({ type: "wl-state", root: this.number, window: this.state });
  }
  protected hide(): void {
    const s = this.server;
    // Its dialogs go with it, for the desktop; they come back as windows of their own.
    for (const c of this.children.slice()) {
      if (c.owner !== this) continue;
      c.close();
      if (!this.done) c.again();
    }
    s.windows.delete(`${this.top.number}/${this.key}`);
    if (this.owner !== null) this.say({ type: "closed", win: this.key });
    else s.send({ type: "wl-closed", root: this.number });
    this.owner = null;
    this.active = false;
  }
  private again(): void {
    this.damage(rect(0, 0, this.size.w, this.size.h));
  }
  setIcon(icon: Image | null): void {
    this.icon = icon;
    if (this.open && this.owner === null)
      this.server.send({ type: "wl-icon", root: this.number, icon });
  }
  /** The user wants it closed. */
  askToClose(): void {
    this.resource.send("close");
  }
  end(): void {
    if (this.done) return;
    this.done = true;
    this.finish();
    for (const c of this.children.splice(0)) {
      c.parent = null;
      c.again();
    }
    this.setParent(null);
  }
}

const u32s = (v: number[]): Uint8Array =>
  new Uint8Array(Uint32Array.from(v).buffer);

// ------------------------------------------------------------ popups

const SLIDE_X = 1;
const SLIDE_Y = 2;
const FLIP_X = 4;
const FLIP_Y = 8;
const RESIZE_X = 16;
const RESIZE_Y = 32;
// Anchors and gravities: none, top, bottom, left, right, top left, bottom left, top right, bottom right.
const HORIZONTAL = [0, 0, 0, -1, 1, -1, -1, 1, 1];
const VERTICAL = [0, -1, 1, 0, 0, -1, 1, -1, 1];

class Positioner {
  w = 0;
  h = 0;
  rect: Box | null = null;
  anchor = 0;
  gravity = 0;
  adjust = 0;
  dx = 0;
  dy = 0;
  reactive = false;

  static bind(r: Resource<typeof xdg_positioner>): void {
    const p = new Positioner();
    r.data = p;
    r.on({
      set_size: (w, h) => {
        if (w < 1 || h < 1) r.error(0, "invalid size");
        p.w = w;
        p.h = h;
      },
      set_anchor_rect: (x, y, w, h) => {
        if (w < 0 || h < 0) r.error(0, "invalid anchor rectangle");
        p.rect = { x, y, w, h };
      },
      set_anchor: (a) => {
        if (a > 8) r.error(0, "invalid anchor");
        p.anchor = a;
      },
      set_gravity: (g) => {
        if (g > 8) r.error(0, "invalid gravity");
        p.gravity = g;
      },
      set_constraint_adjustment: (a) => void (p.adjust = a),
      set_offset: (x, y) => {
        p.dx = x;
        p.dy = y;
      },
      set_reactive: () => void (p.reactive = true),
    });
  }
  copy(): Positioner {
    return Object.assign(new Positioner(), this);
  }
  get complete(): boolean {
    return this.w > 0 && this.h > 0 && this.rect !== null;
  }
  /** Where the popup goes, relative to its parent; `bounds`: where it should stay, if that's known. */
  solve(bounds: Rect | null): Box {
    const x = this.axis(
      true,
      HORIZONTAL[this.anchor],
      HORIZONTAL[this.gravity],
      bounds === null ? null : [bounds.x0, bounds.x1],
    );
    const y = this.axis(
      false,
      VERTICAL[this.anchor],
      VERTICAL[this.gravity],
      bounds === null ? null : [bounds.y0, bounds.y1],
    );
    return { x: x.at, y: y.at, w: x.size, h: y.size };
  }
  private axis(
    across: boolean,
    anchor: number,
    gravity: number,
    bounds: [number, number] | null,
  ): { at: number; size: number } {
    const r = this.rect!;
    const [from, length, offset, size] = across
      ? [r.x, r.w, this.dx, this.w]
      : [r.y, r.h, this.dy, this.h];
    const place = (a: number, g: number, o: number): number => {
      const point =
        a < 0 ? from : a > 0 ? from + length : from + Math.floor(length / 2);
      return point + o - (g < 0 ? size : g > 0 ? 0 : Math.floor(size / 2));
    };
    const at = place(anchor, gravity, offset);
    if (bounds === null) return { at, size };
    const [lo, hi] = bounds;
    const fits = (p: number): boolean => p >= lo && p + size <= hi;
    if (fits(at)) return { at, size };
    if (this.adjust & (across ? FLIP_X : FLIP_Y)) {
      const flipped = place(-anchor, -gravity, -offset);
      if (fits(flipped)) return { at: flipped, size };
    }
    if (this.adjust & (across ? SLIDE_X : SLIDE_Y)) {
      // The edge its gravity points away from stays in view.
      const slid =
        gravity < 0
          ? Math.min(Math.max(at, lo), hi - size)
          : Math.max(Math.min(at, hi - size), lo);
      if (fits(slid) || !(this.adjust & (across ? RESIZE_X : RESIZE_Y)))
        return { at: slid, size };
    }
    if (this.adjust & (across ? RESIZE_X : RESIZE_Y)) {
      const start = Math.max(at, lo);
      const end = Math.min(at + size, hi);
      if (end > start) return { at: start, size: end - start };
    }
    return { at, size };
  }
}

export class Popup extends Shown {
  readonly name = "xdg_popup";
  grabbing = false;
  private at: Box = { x: 0, y: 0, w: 0, h: 0 };
  private done = false;
  private gone = false;
  private moved = false;

  constructor(
    xdg: XdgSurface,
    readonly resource: Resource<typeof xdg_popup>,
    readonly over: Shown,
    private positioner: Positioner,
  ) {
    super(xdg);
    resource.data = this;
    if (!positioner.complete)
      xdg.resource.error(INVALID_POSITIONER, "the positioner isn't complete");
    let depth = 1;
    for (let o: Shown = over; o instanceof Popup; o = o.over)
      if (++depth > DEPTH)
        xdg.resource.error(INVALID_POPUP_PARENT, "popups are nested too deep");
    over.popups.push(this);
    resource
      .on({
        grab: (_seat, _serial) => {
          if (this.open)
            resource.error(INVALID_GRAB, "grab after the popup was mapped");
          this.grabbing = true;
        },
        reposition: (p, token) => {
          this.positioner = p.as(Positioner).copy();
          if (!this.positioner.complete)
            resource.error(INVALID_POSITIONER, "the positioner isn't complete");
          this.resource.send("repositioned", token);
          this.position();
        },
      })
      .onEnd(() => this.end());
  }
  override get top(): Toplevel {
    return this.over.top;
  }
  protected initial(): void {
    if (this.gone || !this.over.open) return this.dismiss();
    this.position();
  }
  private position(): void {
    // The desktop, as seen from the parent.
    const p = this.over.place;
    const { areaW, areaH } = this.server.desktop;
    this.at = this.positioner.solve(
      p === null ? null : rect(-p.x, -p.y, areaW, areaH),
    );
    this.moved = this.open;
    this.resource.send("configure", this.at.x, this.at.y, this.at.w, this.at.h);
    this.xdg.configure();
  }
  protected override stateChanged(): boolean {
    return this.moved;
  }
  protected present(opened: boolean, resized: boolean): void {
    if (opened) {
      if (this.gone || !this.over.open) {
        this.open = false;
        return this.dismiss();
      }
      this.key = this.server.nextKey();
      this.server.windows.set(`${this.top.number}/${this.key}`, this);
      this.say({
        type: "open",
        win: this.key,
        owner: this.over.key,
        kind: "popup",
        modal: false,
        title: "",
        x: this.at.x,
        y: this.at.y,
        w: this.w,
        h: this.h,
        pixels: this.buffer.shared,
      });
      if (this.grabbing) this.server.seat.refocus();
      return;
    }
    if (!resized && !this.moved) return;
    this.say({
      type: "update",
      win: this.key,
      title: "",
      w: this.w,
      h: this.h,
      pixels: this.buffer.shared,
      ...(this.moved ? { x: this.at.x, y: this.at.y } : {}),
    });
    this.moved = false;
  }
  protected hide(): void {
    this.server.windows.delete(`${this.top.number}/${this.key}`);
    this.say({ type: "closed", win: this.key });
    if (this.grabbing) this.server.seat.refocus();
  }
  /** It's over: a press elsewhere, say. */
  dismiss(): void {
    for (const p of this.popups.slice().reverse()) p.dismiss();
    if (this.gone) return;
    this.gone = true;
    this.close();
    this.resource.send("popup_done");
  }
  end(): void {
    if (this.done) return;
    this.done = true;
    this.finish();
    const i = this.over.popups.indexOf(this);
    if (i >= 0) this.over.popups.splice(i, 1);
  }
}

// ------------------------------------------------------------ the globals

export function bindWmBase(
  server: Server,
  r: Resource<typeof xdg_wm_base>,
): void {
  const made = new Set<Surface>();
  r.on({
    destroy: () => {
      if ([...made].some((s) => s.alive && s.role !== null))
        r.error(DEFUNCT_SURFACES, "there are xdg_surfaces left");
    },
    create_positioner: (id) => Positioner.bind(r.make(positionerType, id)),
    get_xdg_surface: (id, s) => {
      const surface = s.as(Surface);
      if (surface.role !== null) r.error(ROLE, "the surface has a role");
      if (surface.hasBuffer)
        r.error(INVALID_SURFACE_STATE, "the surface has a buffer");
      made.add(surface);
      const x = r.make(surfaceType, id);
      x.onEnd(() => made.delete(surface));
      new XdgSurface(server, x, surface);
    },
  });
}

/** zxdg_toplevel_decoration_v1's modes; KDE's are 1 and 2 as well, and 0 for none at all. */
const CLIENT = 1;
const SERVER = 2;

export function bindDecorations(
  r: Resource<typeof zxdg_decoration_manager_v1>,
): void {
  r.on({
    get_toplevel_decoration: (id, t) => {
      const toplevel = t.as(Toplevel);
      const d: Resource<typeof zxdg_toplevel_decoration_v1> = r.make(
        decorationType,
        id,
      );
      const choose = (by: "client" | "server"): void => {
        d.send("configure", by === "client" ? CLIENT : SERVER);
        toplevel.decorate(by);
        if (toplevel.xdg.configured) toplevel.configure(true);
      };
      d.on({
        set_mode: (m) => choose(m === CLIENT ? "client" : "server"),
        unset_mode: () => choose("server"),
      }).onEnd(() => {
        toplevel.decoration = null;
      });
      choose("server");
    },
  });
}

export function bindKdeDecorations(
  r: Resource<typeof org_kde_kwin_server_decoration_manager>,
): void {
  r.on({
    create: (id, s) => {
      const surface = s.as(Surface);
      const d: Resource<typeof org_kde_kwin_server_decoration> = r.make(
        kdeDecorationType,
        id,
      );
      d.on({
        request_mode: (m) => {
          d.send("mode", m);
          if (surface.role instanceof Toplevel)
            surface.role.decorate(m === SERVER ? "server" : "client");
        },
      });
      d.send("mode", SERVER);
      if (surface.role instanceof Toplevel && surface.role.decoration === null)
        surface.role.decorate("server");
    },
  });
  r.send("default_mode", SERVER);
}

export function bindDialogs(r: Resource<typeof xdg_wm_dialog_v1>): void {
  r.on({
    get_xdg_dialog: (id, t) => {
      const toplevel = t.as(Toplevel);
      const d: Resource<typeof xdg_dialog_v1> = r.make(dialogType, id);
      d.on({
        set_modal: () => void (toplevel.modal = true),
        unset_modal: () => void (toplevel.modal = false),
      }).onEnd(() => {
        toplevel.modal = false;
      });
    },
  });
}

/** A buffer's contents, as an image. */
export function imageOf(b: Buffer): Image {
  const pixels = new Uint32Array(b.width * b.height);
  b.read(pixels, rect(0, 0, b.width, b.height));
  return { pixels, width: b.width, height: b.height };
}

export function bindIcons(
  r: Resource<typeof xdg_toplevel_icon_manager_v1>,
): void {
  r.on({
    create_icon: (id) => {
      const icon: Resource<typeof xdg_toplevel_icon_v1> = r.make(
        iconType,
        id,
        [],
      );
      icon
        .on({
          add_buffer: (b) => {
            const buffer = b.as(Buffer);
            const images = icon.data as Image[];
            if (buffer.width !== buffer.height)
              icon.error(1, "the icon isn't square");
            // (Nobody shows them so big.)
            if (buffer.width > PICTURE || images.length >= PICTURES) return;
            r.client.charge(buffer.width * buffer.height * 4);
            images.push(imageOf(buffer));
          },
        })
        .onEnd(() =>
          r.client.charge(
            -4 *
              (icon.data as Image[]).reduce(
                (n, i) => n + i.width * i.height,
                0,
              ),
          ),
        );
    },
    set_icon: (t, i) => {
      const images = (i === null ? [] : (i.data as Image[]))
        .slice()
        .sort((a, b) => a.width - b.width);
      t.as(Toplevel).setIcon(
        images.find((m) => m.width >= 32) ?? images.at(-1) ?? null,
      );
    },
  });
  for (const n of [16, 32]) r.send("icon_size", n);
  r.send("done");
}
