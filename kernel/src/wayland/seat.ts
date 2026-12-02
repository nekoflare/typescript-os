// The seat: the pointer and the keyboard, which are the desktop's. It says
// where the pointer is over which window, and which window has the keyboard;
// which surface that is, and what its client hears of it, is decided here.
import type { Cursor } from "@/fb";
import type { KeyInfo } from "@/react-fb";
import type { OpenFile } from "@/posix/vfs";
import { REPEAT_DELAY, REPEAT_EVERY, US } from "@/keyboard";
import type { Layout } from "@/keyboard";
import { BUTTONS, KEYS, MODS, keymap } from "./keymap";
import type {
  wl_keyboard,
  wl_pointer,
  wl_seat,
  wp_cursor_shape_device_v1,
  wp_cursor_shape_manager_v1,
} from "./protocols";
import {
  wl_keyboard as keyboardType,
  wl_pointer as pointerType,
  wl_touch as touchType,
  wp_cursor_shape_device_v1 as shapeDeviceType,
} from "./protocols";
import type { Server } from "./server";
import { Surface } from "./surface";
import type { Role } from "./surface";
import { Popup, Toplevel } from "./xdg";
import type { Shown } from "./xdg";
import type { Client, Resource } from "./wire";

const POINTER = 1;
const KEYBOARD = 2;
/** wl_pointer's error. */
const ROLE = 0;
/** What a notch of the wheel is. */
const NOTCH = 15;
/** The biggest cursor the desktop draws. */
const CURSOR = 32;

type Pointer = Resource<typeof wl_pointer>;
type Keyboard = Resource<typeof wl_keyboard>;

/** A surface that is a cursor, or goes with one (a drag's icon). */
export class CursorRole implements Role {
  hotX = 0;
  hotY = 0;
  constructor(
    private readonly seat: Seat,
    readonly surface: Surface,
    readonly name = "cursor",
  ) {}
  committed(): void {
    this.hotX -= this.surface.offset.x;
    this.hotY -= this.surface.offset.y;
    this.seat.cursorChanged(this);
  }
  ended(): void {
    this.seat.cursorChanged(this);
  }
  /** It, as the desktop draws one; null: nothing to see. */
  get image(): Cursor {
    const s = this.surface;
    const w = Math.max(1, Math.min(CURSOR, s.width));
    const h = Math.max(1, Math.min(CURSOR, s.height));
    const pixels = new Uint32Array(w * h);
    s.draw(pixels, w, 0, 0, { x0: 0, y0: 0, x1: w, y1: h }, true);
    return {
      pixels,
      width: w,
      height: h,
      hotX: Math.max(0, Math.min(w - 1, this.hotX)),
      hotY: Math.max(0, Math.min(h - 1, this.hotY)),
    };
  }
}

/** A drag, while it goes on: it hears of the pointer, and surfaces don't. */
export interface Grab {
  motion(surface: Surface | null, x: number, y: number): void;
  /** The last button came up. */
  drop(): void;
}

export class Seat {
  /** The window the pointer is over, and where in it. */
  private at: { shown: Shown; x: number; y: number } | null = null;
  /** The surface it's in, and the serial it came with. */
  private focus: Surface | null = null;
  private entered = 0;
  private buttons = 0;
  /** The desktop does something with the buttons held (a move): nobody else hears of them. */
  private taken = false;
  private grab: Grab | null = null;
  private draggedOver: Shown | null = null;
  /** The toplevel with the keyboard's focus, and the surface that has it. */
  private active: Toplevel | null = null;
  private keys: Surface | null = null;
  private readonly held = new Set<number>();
  private mods = { depressed: 0, locked: 0 };
  private cursor: CursorRole | null = null;
  /** The serial of the last press or key, for who asks to prove one. */
  lastSerial = 0;
  /** Whose that was. */
  lastClient: Client | null = null;
  /** The layout keys are typed with, as a keymap. */
  private layout: Layout = US;
  private keymap: Uint8Array | null = null;
  /** The keymap, as each client has it. */
  private readonly keymaps = new Map<Client, OpenFile>();
  /** Clients whose end gives theirs back. */
  private readonly hooked = new WeakSet<Client>();

  constructor(private readonly server: Server) {}

  bind(r: Resource<typeof wl_seat>): void {
    r.data = this;
    r.on({
      get_pointer: (id) => {
        const p: Pointer = r.make(pointerType, id, this);
        p.on({
          set_cursor: (serial, s, x, y) =>
            this.setCursor(p, serial, s === null ? null : s.as(Surface), x, y),
        });
        if (this.focus !== null && this.focus.resource.client === r.client)
          this.enterOn(p);
      },
      get_keyboard: (id) => {
        const k: Keyboard = r.make(keyboardType, id, this);
        this.sendKeymap(k);
        k.send("repeat_info", Math.round(1000 / REPEAT_EVERY), REPEAT_DELAY);
        if (this.keys !== null && this.keys.resource.client === r.client)
          this.focusOn(k);
      },
      // (There's no touchscreen.)
      get_touch: (id) => void r.make(touchType, id),
    });
    r.send("capabilities", POINTER | KEYBOARD);
    r.send("name", "seat0");
  }
  private sendKeymap(k: Keyboard): void {
    let file = this.keymaps.get(k.client);
    if (file === undefined) {
      this.keymap ??= new TextEncoder().encode(`${keymap(this.layout)}\0`);
      const f = this.server.sharedFile(this.keymap);
      if (!this.hooked.has(k.client)) {
        this.hooked.add(k.client);
        k.client.display.onEnd(() => {
          this.keymaps.get(k.client)?.unref();
          this.keymaps.delete(k.client);
        });
      }
      this.keymaps.set(k.client, (file = f));
    }
    k.send("keymap", 1, file, file.inode.size);
  }
  /** Keys are typed with `l` from now on: every keyboard has its keymap again. */
  setLayout(l: Layout): void {
    this.layout = l;
    this.keymap = null;
    for (const c of this.server.connections) {
      const old = this.keymaps.get(c);
      if (old === undefined) continue;
      old.unref();
      this.keymaps.delete(c);
      c.guard(() => {
        for (const k of this.keyboardsOf(c)) {
          this.sendKeymap(k);
          this.sendMods(k);
        }
      });
    }
  }
  private pointersOf(c: Client): Pointer[] {
    return [...c.all(pointerType)];
  }
  private keyboardsOf(c: Client): Keyboard[] {
    return [...c.all(keyboardType)];
  }
  private time(): number {
    return Math.floor(this.server.now()) >>> 0;
  }

  // ------------------------------------------------------------ the pointer

  /** The desktop's: the pointer is at (x, y) of a window, with these buttons held; `wheel`: notches it turned. */
  pointer(
    shown: Shown,
    x: number,
    y: number,
    buttons: number,
    wheel: number,
  ): void {
    const away = x < -1e5;
    this.at = away ? null : { shown, x, y };
    if (this.taken) {
      if (buttons !== 0) return;
      this.taken = false;
      this.buttons = 0;
    }
    if (this.grab !== null) return this.dragged(shown, x, y, buttons);
    // While a button is held, the surface it was pressed in hears of everything.
    if (this.buttons === 0)
      this.setFocus(away ? null : (shown.under(x, y)?.surface ?? null));
    const s = this.focus;
    if (s === null) {
      this.buttons = buttons;
      return;
    }
    const pointers = this.pointersOf(s.resource.client);
    const t = this.time();
    if (!away) {
      const p = shown.within(s, x, y);
      // (A window of the same client's, while a button is held in another.)
      if (s.root === shown.surface || this.buttons === 0)
        for (const r of pointers) r.send("motion", t, p.x, p.y);
    }
    const changed = buttons ^ this.buttons;
    BUTTONS.forEach((code, i) => {
      if (!(changed & (1 << i))) return;
      const serial = this.server.serial();
      if (buttons & (1 << i)) {
        this.lastSerial = serial;
        this.lastClient = s.resource.client;
      }
      for (const r of pointers)
        r.send("button", serial, t, code, buttons & (1 << i) ? 1 : 0);
    });
    if (wheel !== 0)
      for (const r of pointers) {
        r.send("axis_source", 0);
        if (r.version >= 8) r.send("axis_value120", 0, Math.round(wheel * 120));
        else
          r.send(
            "axis_discrete",
            0,
            wheel > 0 ? Math.ceil(wheel) : Math.floor(wheel),
          );
        r.send("axis", t, 0, wheel * NOTCH);
      }
    for (const r of pointers) r.send("frame");
    const released = this.buttons !== 0 && buttons === 0;
    this.buttons = buttons;
    if (released && this.grab === null) this.retarget();
  }
  /** Whether a button is held that a client was told of. */
  get pressed(): boolean {
    return this.buttons !== 0 && !this.taken;
  }
  /** The surface the pointer is in. */
  get pointed(): Surface | null {
    return this.focus;
  }
  /** Where the pointer is now may be another surface's. */
  retarget(): void {
    if (this.buttons !== 0 || this.grab !== null) return;
    const a = this.at;
    this.setFocus(
      a === null || !a.shown.open
        ? null
        : (a.shown.under(a.x, a.y)?.surface ?? null),
    );
  }
  /** What the buttons do until they're released is the desktop's. */
  release(): void {
    this.taken = true;
    this.setFocus(null);
  }
  private setFocus(s: Surface | null): void {
    if (s === this.focus) return;
    const was = this.focus;
    if (was !== null && was.resource.alive) {
      const serial = this.server.serial();
      for (const p of this.pointersOf(was.resource.client)) {
        p.send("leave", serial, was.resource);
        p.send("frame");
      }
    }
    this.focus = s;
    // The cursor is the client's to set anew.
    this.cursor = null;
    if (s === null) {
      if (was !== null) this.show(undefined);
      return;
    }
    if (was === null || was.resource.client !== s.resource.client)
      this.show(undefined);
    this.entered = this.server.serial();
    for (const p of this.pointersOf(s.resource.client)) this.enterOn(p);
  }
  private enterOn(p: Pointer): void {
    const s = this.focus as Surface;
    const a = this.at;
    const at = a === null ? { x: 0, y: 0 } : a.shown.within(s, a.x, a.y);
    p.send("enter", this.entered, s.resource, at.x, at.y);
    p.send("frame");
  }

  // ------------------------------------------------------------ dragging

  /** Whether a drag can start from that surface: a button is held in it. */
  mayDrag(from: Surface): boolean {
    return (
      this.buttons !== 0 &&
      !this.taken &&
      this.grab === null &&
      this.focus !== null &&
      this.focus.resource.client === from.resource.client
    );
  }
  startGrab(g: Grab, icon: CursorRole | null): void {
    const a = this.at;
    const s = this.focus;
    this.setFocus(null);
    this.grab = g;
    this.cursor = icon;
    if (icon !== null && icon.surface.mapped) this.show(icon.image);
    if (a !== null && s !== null) {
      const p = a.shown.within(s, a.x, a.y);
      g.motion(s, p.x, p.y);
    }
  }
  endGrab(): void {
    this.grab = null;
    this.cursor = null;
    this.show(undefined);
    this.retarget();
  }
  private dragged(shown: Shown, x: number, y: number, buttons: number): void {
    const c = this.cursor;
    if (shown !== this.draggedOver && c !== null && c.surface.mapped)
      this.show(c.image);
    this.draggedOver = shown;
    const under = x < -1e5 ? null : shown.under(x, y);
    this.grab?.motion(under?.surface ?? null, under?.x ?? 0, under?.y ?? 0);
    const done = this.buttons !== 0 && buttons === 0;
    this.buttons = buttons;
    if (done) this.grab?.drop();
  }

  // ------------------------------------------------------------ the cursor

  private setCursor(
    p: Pointer,
    serial: number,
    s: Surface | null,
    x: number,
    y: number,
  ): void {
    let role: CursorRole | null = null;
    if (s !== null) {
      if (s.role instanceof CursorRole) role = s.role;
      else {
        role = new CursorRole(this, s);
        s.setRole(role, () => p.error(ROLE, "the surface has another role"));
      }
      role.hotX = x;
      role.hotY = y;
    }
    if (
      this.focus === null ||
      this.focus.resource.client !== p.client ||
      serial !== this.entered
    )
      return;
    this.cursor = role;
    this.show(role === null || !role.surface.mapped ? BLANK : role.image);
  }
  cursorChanged(c: CursorRole): void {
    if (this.cursor === c)
      this.show(
        c.surface.mapped ? c.image : this.grab === null ? BLANK : undefined,
      );
  }
  private show(cursor: Cursor | undefined): void {
    const s = this.at?.shown;
    if (s !== undefined && s.open)
      s.say({ type: "cursor", win: s.key, cursor });
  }
  private showShape(shape: number): void {
    const s = this.at?.shown;
    if (s !== undefined && s.open)
      this.server.send({
        type: "wl-shape",
        root: s.top.number,
        win: s.key,
        shape,
      });
  }
  bindShapes(r: Resource<typeof wp_cursor_shape_manager_v1>): void {
    r.on({
      get_pointer: (id, p) => {
        const d: Resource<typeof wp_cursor_shape_device_v1> = r.make(
          shapeDeviceType,
          id,
        );
        d.on({
          set_shape: (serial, shape) => {
            if (
              this.focus === null ||
              this.focus.resource.client !== p.client ||
              serial !== this.entered
            )
              return;
            this.cursor = null;
            this.showShape(shape);
          },
        });
      },
    });
  }

  // ------------------------------------------------------------ the keyboard

  /** The desktop's: a window has the focus, or lost it. */
  focusWindow(t: Toplevel, active: boolean): void {
    if (active ? this.active === t : this.active !== t) return;
    this.active?.activate(false);
    this.active = active ? t : null;
    this.active?.activate(true);
    this.refocus();
  }
  /** The keyboard's focus is the active toplevel's, or that of the topmost popup over it which grabbed it. */
  refocus(): void {
    const find = (s: Shown): Surface | null => {
      for (const p of s.popups.slice().reverse()) {
        const f = find(p);
        if (f !== null) return f;
      }
      return s instanceof Popup && s.grabbing && s.open ? s.surface : null;
    };
    const t = this.active;
    this.setKeys(t === null || !t.open ? null : (find(t) ?? t.surface));
  }
  private setKeys(s: Surface | null): void {
    const was = this.keys;
    if (was === s) return;
    if (was !== null && was.resource.alive) {
      const serial = this.server.serial();
      for (const k of this.keyboardsOf(was.resource.client))
        k.send("leave", serial, was.resource);
    }
    this.keys = s;
    if (s === null) {
      this.held.clear();
      return;
    }
    if (was === null || was.resource.client !== s.resource.client)
      this.server.data.focused(s.resource.client);
    for (const k of this.keyboardsOf(s.resource.client)) this.focusOn(k);
  }
  private focusOn(k: Keyboard): void {
    const s = this.keys as Surface;
    k.send(
      "enter",
      this.server.serial(),
      s.resource,
      new Uint8Array(Uint32Array.from(this.held).buffer),
    );
    this.sendMods(k);
  }
  private sendMods(k: Keyboard): void {
    k.send(
      "modifiers",
      this.server.serial(),
      this.mods.depressed,
      0,
      this.mods.locked,
      0,
    );
  }
  /** Whose client has the keyboard. */
  get keysClient(): Client | null {
    return this.keys?.resource.client ?? null;
  }
  key(down: boolean, info: KeyInfo): void {
    const code = KEYS[info.code];
    if (code === undefined || info.repeat || info.extra) return;
    if (down === this.held.has(code)) return;
    if (down) this.held.add(code);
    else this.held.delete(code);
    const depressed =
      (info.shiftKey ? MODS.Shift : 0) |
      (info.ctrlKey ? MODS.Control : 0) |
      (info.altKey ? MODS.Mod1 : 0) |
      (info.metaKey ? MODS.Mod4 : 0) |
      (info.altGraph ? MODS.Mod5 : 0);
    const locked =
      (info.capsLock ? MODS.Lock : 0) | (info.numLock ? MODS.Mod2 : 0);
    const changed =
      depressed !== this.mods.depressed || locked !== this.mods.locked;
    this.mods = { depressed, locked };
    const s = this.keys;
    if (s === null) return;
    const serial = this.server.serial();
    if (down) {
      this.lastSerial = serial;
      this.lastClient = s.resource.client;
    }
    for (const k of this.keyboardsOf(s.resource.client)) {
      k.send("key", serial, this.time(), code, down ? 1 : 0);
      if (changed) this.sendMods(k);
    }
  }

  // ------------------------------------------------------------ what's gone

  hidden(s: Shown): void {
    if (this.at?.shown === s) {
      this.at = null;
      this.buttons = 0;
    }
    if (this.focus !== null && this.focus.root === s.surface)
      this.setFocus(null);
    if (this.active === s) {
      this.active = null;
      this.setKeys(null);
    }
  }
  /** A surface is gone. */
  forget(s: Surface): void {
    if (this.focus === s) {
      this.focus = null;
      this.buttons = 0;
    }
    if (this.keys === s) {
      this.keys = null;
      this.refocus();
    }
  }
}

const BLANK: Cursor = {
  pixels: new Uint32Array(1),
  width: 1,
  height: 1,
  hotX: 0,
  hotY: 0,
};
