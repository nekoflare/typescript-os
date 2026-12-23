// The display: the modes the display adapter's driver can set (a driver
// that can registers itself: drivers/bochs-display), and the one it is in, in a
// zustand store the desktop follows (its size) and Display Properties
// changes (setDisplayMode). Without such a driver the screen stays as the
// bootloader or a fixed driver (ramfb) left it, and there is one mode.
// The UI scale is here too: screen pixels a logical pixel (fb.c enlarges
// what is drawn), so the desktop is the mode's size divided by it.
//
// The driver programs the device and says where the framebuffer is; what
// draws to it (fb.c's mode) is agent 0's, set here. Drivers run in agents
// of their own (hw/agent.ts): there, an adapter registered is registered
// in agent 0, whose modes are set by calls to the driver's agent.
//
// An adapter whose device doesn't see writes to its framebuffer (virtio-
// gpu's, whose framebuffer is RAM the host copies from when told) is told
// what fb.c wrote (flush), as news. One that draws the pointer itself (a
// cursor plane) is given it here, in screen pixels: the image (enlarged
// by the UI scale) and where it is; fb.c draws it instead when the image
// is too big for the plane or inverts what's under it. (When a GPU
// composites the screen, nothing of fb.c's shows: the compositor draws it
// then, followPointer.) An adapter's modes
// may change (a VM's window was resized): the display follows to the one it
// prefers, unless another was chosen.
//
// A driver that takes long to set a mode isn't waited for (SET_MS), but the
// device is in that mode in the end: when its agent says so, what's drawn is
// for that.
import {
  fbAddress,
  fbEdid,
  fbHardwareCursor,
  fbHeight,
  fbScale,
  fbScreenHeight,
  fbScreenWidth,
  fbSetMode,
  fbWidth,
} from "jsos:intrinsics";
import { create } from "zustand";
import { ARROW, refreshScreen, screen, setDisplayHooks } from "./fb";
import type { Cursor } from "./fb";
import { addMonitor, monitorName, parseEdid } from "./hw/display/edid";
import type { Monitor } from "./hw/display/edid";
import { memoryOwner, root } from "./hw/device";
import { bootScreen } from "./hw/driver-agent";
import { askNow, handle, isDriverAgent, tell } from "./hw/link";
import { clampPointer } from "./input";

/** A mode: so many pixels across and down, `bpp` bits a pixel (32, 24, 16, 15, or indexed: 8 or 4). */
export type Mode = { width: number; height: number; bpp: number };

/** Where a mode's pixels are: a framebuffer at `address`, `pitch` bytes a row. */
export type Framebuffer = { address: number; pitch: number };

export type DisplayAdapter = {
  /** What Windows would call it ("Standard VGA (Bochs display)"). */
  name: string;
  /** Its driver's source, for Display Properties ("drivers/bochs-display/bochs.ts"). */
  file: string;
  /** The modes it can set, smallest first. */
  modes: Mode[];
  /** The mode it would rather be in (its monitor's, a VM's window's), if it says. */
  preferred?: Mode;
  /** The monitor on it, as its EDID says, if it does. */
  monitor?: Monitor;
  /** Puts the device in one: where its pixels are, or null if it didn't take (in a driver's agent, maybe later). */
  set(m: Mode): Framebuffer | null | Promise<Framebuffer | null>;
  /** Screen pixels [x0, x1) x [y0, y1) were written: for a device that has to be told. */
  flush?(x0: number, y0: number, x1: number, y1: number): void;
  /** A pointer it draws itself. */
  cursor?: HardwareCursor;
};

/** A pointer a display adapter draws (a cursor plane), in screen pixels. */
export type HardwareCursor = {
  /** The biggest image it takes, pixels a side. */
  size: number;
  /** The pointer looks like this: w x h straight-alpha 0xAARRGGBB pixels, the hot spot at (hx, hy). */
  image(
    pixels: Uint32Array,
    w: number,
    h: number,
    hx: number,
    hy: number,
  ): void;
  /** The hot spot is at (x, y), shown; with no arguments, hidden. */
  move(x?: number, y?: number): void;
};

/** The screen the bootloader left (where a display adapter takes over), or null; in a driver's agent, also whose memory it's in (a PCI function's path; null: RAM's). */
export function bootFramebuffer(): {
  address: number;
  width: number;
  height: number;
  owner?: string | null;
} | null {
  if (isDriverAgent()) return bootScreen();
  return screen() !== null
    ? { address: fbAddress(), width: fbScreenWidth(), height: fbScreenHeight() }
    : null;
}

/** The desktop areas display adapters offer (Windows 95's steps, and a few wide ones), where they fit. */
export const STANDARD_SIZES: [number, number][] = [
  [640, 480],
  [800, 600],
  [1024, 768],
  [1152, 864],
  [1280, 720],
  [1280, 800],
  [1280, 960],
  [1280, 1024],
  [1440, 900],
  [1600, 900],
  [1600, 1200],
  [1680, 1050],
  [1920, 1080],
  [1920, 1200],
];

export type DisplayState = {
  /** The screen's size and depth now. */
  mode: Mode;
  /** The driver that can change it, or null. */
  adapter: DisplayAdapter | null;
  /** The monitor, as its EDID says: the adapter's, or the firmware's (firmwareMonitor). */
  monitor: Monitor | undefined;
  /** The UI scale, in percent: 200 draws each logical pixel as 2x2 of the screen's. */
  scale: number;
  /** The desktop's size in logical pixels: the mode's divided by the scale. */
  size: { width: number; height: number };
};

const fallback = (): Mode => ({
  width: fbScreenWidth(),
  height: fbScreenHeight(),
  bpp: 32,
});

const logical = (): { width: number; height: number } => {
  const s = screen();
  return { width: s ? s.width : 0, height: s ? s.height : 0 };
};

export const useDisplay = create<DisplayState>()(() => ({
  mode: fallback(),
  adapter: null,
  monitor: undefined,
  scale: fbScale(),
  size: logical(),
}));

/** The scales Display Properties offers, in percent. */
export const SCALES = [100, 125, 150, 200, 250, 300, 400];

/**
 * Whether `percent` leaves a desktop big enough to use on a screen in mode
 * `m`: on a landscape screen (a monitor's) at least 640x480, where Display
 * Properties fits to undo it; on a portrait one (a phone's) at least 360
 * logical pixels a side.
 */
export function usableScale(
  m: { width: number; height: number },
  percent: number,
): boolean {
  if (percent === 100) return true;
  const w = (m.width * 100) / percent;
  const h = (m.height * 100) / percent;
  return m.height > m.width ? Math.min(w, h) >= 360 : w >= 640 && h >= 480;
}

/**
 * The scale a screen this size gets when nothing says otherwise: a
 * portrait one is taken for a phone's (a 1080x2400 one at about 400 dpi,
 * where 100% is a quarter of a monitor's size), scaled to about 360
 * logical pixels across. A landscape one is a monitor's, or a VM's
 * window: scaled by its dpi where its monitor says how wide it is (100%
 * being Windows' 96 dpi; the step of SCALES nearest, that leaves enough
 * desktop), else left at 100%.
 */
export function autoScale(
  width: number,
  height: number,
  monitor?: Monitor,
): number {
  if (width <= 0) return 100;
  if (height > width)
    return Math.max(100, Math.min(400, Math.round(width / 360) * 100));
  const mm = monitor?.widthMm ?? 0;
  if (mm <= 0) return 100;
  const wanted = (((width * 25.4) / mm) * 100) / 96;
  let best = 100;
  for (const p of SCALES)
    if (
      usableScale({ width, height }, p) &&
      Math.abs(p - wanted) < Math.abs(best - wanted)
    )
      best = p;
  return best;
}

/**
 * The UI scale from now on (100 to 400 percent): fb.c's back buffer
 * becomes the new logical screen, fb.ts takes it, the pointer stays on it
 * and the store says so (the desktop lays itself out again at the new
 * size, repainted whole).
 */
export function setDisplayScale(percent: number): void {
  const before = fbScale();
  const now = fbScale(Math.round(percent));
  if (now === before) return;
  refreshScreen();
  clampPointer();
  useDisplay.setState({ scale: now, size: logical() });
  // The pointer's image is enlarged by the scale.
  if (current()?.cursor !== undefined) giveCursor();
}

/**
 * Where no display adapter's driver came (a firmware's or bootloader's
 * framebuffer alone), the monitor the firmware read the EDID of when it
 * booted (fbEdid): put in the tree, under the device whose memory the
 * screen is in, or the root. A line for the boot log, or null.
 */
export function firmwareMonitor(): string | null {
  const edid = fbEdid();
  if (useDisplay.getState().adapter !== null || edid === undefined) return null;
  const m = parseEdid(edid);
  if (m === null) return "display: the firmware's EDID isn't one";
  addMonitor(memoryOwner(fbAddress()) ?? root, m);
  useDisplay.setState({ monitor: m });
  return `display: ${monitorName(m)} (${m.manufacturer}, ${m.widthMm}x${m.heightMm} mm), as the firmware read it`;
}

/** There's a screen now, where there was none when this started: a driver without modes attached it. */
export function screenAttached(): void {
  refreshScreen();
  useDisplay.setState({ mode: fallback(), size: logical() });
}

/**
 * A driver that can set modes, in mode `now`: `fb` if it just set it (the
 * screen is that from now on), null if it's the bootloader's.
 */
export function registerDisplayAdapter(
  a: DisplayAdapter,
  now: Mode,
  fb: Framebuffer | null,
): void {
  if (isDriverAgent()) {
    adapters.set(++lastRemote, a);
    tell(0, "display.adapter", lastRemote, {
      name: a.name,
      file: a.file,
      modes: a.modes,
      preferred: a.preferred,
      monitor: a.monitor,
      flush: a.flush !== undefined,
      cursor: a.cursor?.size ?? 0,
      now,
      fb,
    } satisfies RemoteAdapter);
    return;
  }
  if (fb !== null && !show(now, fb))
    throw new Error(
      `fb.c won't take ${now.width}x${now.height} at ${now.bpp} bits`,
    );
  useDisplay.setState({
    adapter: a,
    monitor: a.monitor,
    mode: now,
    size: logical(),
  });
  follows = isPreferred(now);
  hook(a);
  // (Its driver may be loaded while the desktop is there already.)
  if (fb !== null && pointerNow !== undefined) clampPointer();
}

/** An adapter's modes are these now, it would rather be in `preferred`, and its monitor is `monitor`: the display follows, unless another mode was chosen. */
export function displayModesChanged(
  a: DisplayAdapter,
  modes: Mode[],
  preferred: Mode | undefined,
  monitor: Monitor | undefined,
): void {
  if (isDriverAgent()) {
    for (const [id, x] of adapters)
      if (x === a) tell(0, "display.modes", id, modes, preferred, monitor);
    return;
  }
  a.modes = modes;
  a.preferred = preferred;
  a.monitor = monitor;
  const { adapter, mode } = useDisplay.getState();
  if (adapter !== a) return;
  // A new object, for those who follow the store.
  const now = { ...a };
  const key = remoteOf.get(a);
  if (key !== undefined) {
    remoteOf.set(now, key);
    remotes.set(key, now);
  }
  useDisplay.setState({ adapter: now, monitor });
  if (isPreferred(mode)) follows = true;
  follow();
}

// ---------------------------------------------------------------- telling the adapter

/** What the adapter drawing the pointer was last given: whether it draws it, and where it is (screen pixels). */
let hwCursor = false;
let cursorNow: Cursor | undefined;
let pointerNow: { x: number; y: number } | undefined;

/** The pointer where no plane shows it: its image, and where its hot spot is, in logical pixels. */
export type DrawnPointer = { cursor: Cursor; x: number; y: number };
let follower: ((p: DrawnPointer | null) => void) | null = null;
/** Tells `f` (at once, too) of the pointer whenever the display doesn't draw it itself; null: it does, or it's hidden. */
export function followPointer(
  f: ((p: DrawnPointer | null) => void) | null,
): void {
  follower = f;
  tellFollower();
}
function tellFollower(): void {
  follower?.(
    hwCursor || pointerNow === undefined
      ? null
      : { cursor: cursorNow ?? ARROW, ...pointerNow },
  );
}

/** Has fb.ts tell `a` what it wants to be told. */
function hook(a: DisplayAdapter): void {
  if (hwCursor) {
    hwCursor = false;
    fbHardwareCursor(false);
  }
  if (a.flush === undefined && a.cursor === undefined) {
    setDisplayHooks({});
    return;
  }
  setDisplayHooks({
    flush: a.flush?.bind(a),
    cursor: (c) => {
      cursorNow = c;
      giveCursor();
    },
    pointer: (x, y) => {
      pointerNow = x === undefined ? undefined : { x: x, y: y! };
      if (hwCursor) movePointer();
      else tellFollower();
    },
  });
}

const current = (): DisplayAdapter | null => useDisplay.getState().adapter;

/** The pointer's image to the adapter, if it can draw it (else fb.c does). */
function giveCursor(): void {
  const hw = current()?.cursor;
  const img =
    hw !== undefined ? scaledCursor(cursorNow ?? ARROW, hw.size) : null;
  if (img === null) {
    if (hwCursor) {
      hw?.move();
      hwCursor = false;
      fbHardwareCursor(false);
    }
    tellFollower();
    return;
  }
  hw!.image(img.pixels, img.width, img.height, img.hotX, img.hotY);
  if (!hwCursor) {
    hwCursor = true;
    fbHardwareCursor(true);
    tellFollower();
  }
  movePointer();
}

function movePointer(): void {
  const hw = current()?.cursor;
  if (hw === undefined) return;
  if (pointerNow === undefined) hw.move();
  else {
    // As fb.c maps a logical column to the screen's (col_at).
    const sx = Math.floor((pointerNow.x * fbScreenWidth()) / fbWidth());
    const sy = Math.floor((pointerNow.y * fbScreenHeight()) / fbHeight());
    hw.move(sx, sy);
  }
}

/**
 * Cursor `c` in screen pixels (enlarged by the UI scale, nearest pixel),
 * straight alpha; null if it won't fit in `size` pixels a side or has
 * pixels that invert (a plane only blends).
 */
function scaledCursor(c: Cursor, size: number): Cursor | null {
  const k = fbScale() / 100;
  const w = Math.max(1, Math.round(c.width * k));
  const h = Math.max(1, Math.round(c.height * k));
  if (w > size || h > size) return null;
  const out = new Uint32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const sx = Math.min(c.width - 1, Math.floor(x / k));
      const sy = Math.min(c.height - 1, Math.floor(y / k));
      const p = c.pixels[sy * c.width + sx] >>> 0;
      const a = p >>> 24;
      if (a === 0) {
        if ((p & 0xffffff) !== 0) return null; // INVERT, or the like
        continue;
      }
      if (a === 255) {
        out[y * w + x] = p;
        continue;
      }
      const un = (v: number): number =>
        Math.min(255, Math.round((v * 255) / a));
      out[y * w + x] =
        ((a << 24) |
          (un((p >>> 16) & 0xff) << 16) |
          (un((p >>> 8) & 0xff) << 8) |
          un(p & 0xff)) >>>
        0;
    }
  return {
    pixels: out,
    width: w,
    height: h,
    hotX: Math.min(w - 1, Math.floor(c.hotX * k)),
    hotY: Math.min(h - 1, Math.floor(c.hotY * k)),
  };
}

/** Draws to `fb`, in mode `m`, from now on. */
function show(m: Mode, fb: Framebuffer): boolean {
  if (!fbSetMode(fb.address, m.width, m.height, fb.pitch, m.bpp)) return false;
  refreshScreen();
  return true;
}

let lastRemote = 0;
/** In a driver's agent: its adapters, by their numbers. */
const adapters = new Map<number, DisplayAdapter>();
/** In agent 0: the adapters of drivers' agents, by agent and number, and which each is. */
const remotes = new Map<string, DisplayAdapter>();
const remoteOf = new WeakMap<DisplayAdapter, string>();
const SET_MS = 2000;

/** An adapter as a driver's agent describes it to agent 0. */
type RemoteAdapter = {
  name: string;
  file: string;
  modes: Mode[];
  preferred: Mode | undefined;
  monitor: Monitor | undefined;
  /** Whether it's told what was written. */
  flush: boolean;
  /** Its cursor plane's size, 0 without one. */
  cursor: number;
  now: Mode;
  fb: Framebuffer | null;
};

handle("display.set", (_from, id: number, m: Mode) => {
  const a = adapters.get(id);
  if (a === undefined) throw new Error(`no display adapter ${id} here`);
  return a.set(m);
});
handle("display.flush", (_from, id: number, r: number[]) => {
  adapters.get(id)?.flush?.(r[0], r[1], r[2], r[3]);
});
handle(
  "display.cursor",
  (
    _from,
    id: number,
    px: Uint32Array,
    w: number,
    h: number,
    hx: number,
    hy: number,
  ) => {
    adapters.get(id)?.cursor?.image(px, w, h, hx, hy);
  },
);
handle("display.move", (_from, id: number, x?: number, y?: number) => {
  const c = adapters.get(id)?.cursor;
  if (c === undefined) return;
  if (x === undefined) c.move();
  else c.move(x, y);
});

handle("display.adapter", (from, id: number, r: RemoteAdapter) => {
  const key = `${from}:${id}`;
  const a: DisplayAdapter = {
    name: r.name,
    file: r.file,
    modes: r.modes,
    preferred: r.preferred,
    monitor: r.monitor,
    set(m) {
      const chosen = !isPreferred(m);
      const late = (fb: unknown): void => {
        const { adapter } = useDisplay.getState();
        if (!fb || adapter === null || remoteOf.get(adapter) !== key) return;
        if (took(m, fb as Framebuffer)) follows = !chosen;
        follow();
      };
      return askNow(
        from,
        "display.set",
        [id, m],
        SET_MS,
        late,
      ) as Framebuffer | null;
    },
  };
  if (r.flush)
    a.flush = (x0, y0, x1, y1) =>
      void tell(from, "display.flush", id, [x0, y0, x1, y1]);
  if (r.cursor > 0)
    a.cursor = {
      size: r.cursor,
      image: (px, w, h, hx, hy) =>
        void tell(from, "display.cursor", id, px, w, h, hx, hy),
      move: (x, y) =>
        void (x === undefined
          ? tell(from, "display.move", id)
          : tell(from, "display.move", id, x, y)),
    };
  remotes.set(key, a);
  remoteOf.set(a, key);
  registerDisplayAdapter(a, r.now, r.fb);
});
handle(
  "display.modes",
  (
    from,
    id: number,
    modes: Mode[],
    preferred: Mode | undefined,
    monitor: Monitor | undefined,
  ) => {
    const a = useDisplay.getState().adapter;
    const key = `${from}:${id}`;
    if (a !== null && remoteOf.get(a) === key)
      displayModesChanged(a, modes, preferred, monitor);
    else {
      const r = remotes.get(key);
      if (r !== undefined) {
        r.modes = modes;
        r.preferred = preferred;
        r.monitor = monitor;
      }
    }
  },
);

export const sameMode = (a: Mode, b: Mode): boolean =>
  a.width === b.width && a.height === b.height && a.bpp === b.bpp;

/** Whether the display is to be in the mode its adapter prefers, whichever that is by now: until another is chosen. */
let follows = false;
/** A mode is being set: nothing else is until that's done, though news comes meanwhile. */
let setting = false;

const isPreferred = (m: Mode): boolean => {
  const p = current()?.preferred;
  return p !== undefined && sameMode(m, p);
};

/** The mode the adapter prefers, if the display follows that. */
export const followedMode = (): Mode | undefined =>
  follows ? current()?.preferred : undefined;

/** To the mode the adapter prefers, if the display follows that: another one, where that changed while it was set. */
function follow(): void {
  let tried: Mode | undefined;
  while (!setting) {
    const p = followedMode();
    if (p === undefined || sameMode(p, useDisplay.getState().mode)) return;
    // (It didn't take. If the adapter prefers another, it says so.)
    if (tried !== undefined && sameMode(p, tried)) return;
    tried = p;
    setMode(p);
  }
}

/**
 * Puts the display in mode `m`: the driver sets it, fb.ts takes the new
 * screen, the pointer stays on it, and the store says so (the desktop lays
 * itself out again at the new size). False if there is no driver or it
 * couldn't. If it's the mode the adapter prefers, the display follows that
 * from now on, else no more.
 */
export function setDisplayMode(m: Mode): boolean {
  if (setting) return false;
  const chosen = !isPreferred(m);
  const set = setMode(m);
  if (set) follows = !chosen;
  follow();
  return set;
}

function setMode(m: Mode): boolean {
  const { adapter, mode } = useDisplay.getState();
  if (adapter === null) return false;
  if (sameMode(m, mode)) return true;
  let fb: Framebuffer | null = null;
  setting = true;
  try {
    const r = adapter.set(m);
    // (Only a driver's agent's own may answer later: agent 0's call waits.)
    if (!(r instanceof Promise)) fb = r;
  } catch {
    // (Its agent didn't answer.)
  } finally {
    setting = false;
  }
  return fb !== null && took(m, fb);
}

/** The device is in mode `m` now, with its pixels at `fb`. */
function took(m: Mode, fb: Framebuffer): boolean {
  if (!show(m, fb)) return false;
  clampPointer();
  useDisplay.setState({ mode: { ...m }, size: logical() });
  if (hwCursor) giveCursor();
  return true;
}
