// <canvas>: what's drawn on one is drawn by the engine, on an
// OffscreenCanvas of the sandbox's (its 2D context, which is what scripts
// have), and the part that changed is read back and told IE, which has it
// on the page. IE draws a page's canvases when it draws the page: until it
// has drawn what it was told, no more is.
//
// Only 2D: getContext gives null for the others, as where there's no WebGL.
import { encode } from "fast-png";
import { HTMLElement, RAW, define, reflect } from "./nodes";
import type { CanvasPart } from "./protocol";
import type { Raw } from "./tree";

type Context = OffscreenCanvasRenderingContext2D;
type Rect = { x0: number; y0: number; x1: number; y1: number };

const scope = globalThis as any;
const Offscreen = scope.OffscreenCanvas as typeof OffscreenCanvas | undefined;
const Native = scope.OffscreenCanvasRenderingContext2D as
  { prototype: Context } | undefined;
const read = Native?.prototype.getImageData;

/** As large as one can be, either way and in all (as Firefox and Chrome have it, nearly). */
const SIDE_MAX = 16384;
const AREA_MAX = 1 << 26;

class Canvas {
  readonly surface: OffscreenCanvas;
  context: Context | null = null;
  /** What IE hasn't been told of (null: nothing). */
  dirty: Rect | null = null;
  constructor(readonly raw: Raw) {
    const el = raw.tagName === undefined ? null : raw;
    this.surface = new (Offscreen as typeof OffscreenCanvas)(
      side(el, "width", 300),
      side(el, "height", 150),
    );
  }
  touch(x0: number, y0: number, x1: number, y1: number): void {
    const { width, height } = this.surface;
    const d = this.dirty;
    const r = {
      x0: Math.max(0, Math.floor(Math.min(x0, d?.x0 ?? x0))),
      y0: Math.max(0, Math.floor(Math.min(y0, d?.y0 ?? y0))),
      x1: Math.min(width, Math.ceil(Math.max(x1, d?.x1 ?? x1))),
      y1: Math.min(height, Math.ceil(Math.max(y1, d?.y1 ?? y1))),
    };
    if (r.x0 >= r.x1 || r.y0 >= r.y1) return;
    this.dirty = r;
    changed.add(this);
    canvasHost.dirty();
  }
  touchAll(): void {
    this.touch(0, 0, this.surface.width, this.surface.height);
  }
}
const canvases = new WeakMap<Raw, Canvas>();
const contexts = new WeakMap<Context, Canvas>();
const changed = new Set<Canvas>();
export const canvasHost = {
  /** Something was drawn. */
  dirty: (): void => {},
  connected: (_n: Raw): boolean => false,
};

function side(n: Raw | null, name: string, otherwise: number): number {
  const v = n?.attrs?.find((a: { name: string }) => a.name === name)?.value;
  const i = /^\s*\+?(\d+)/.exec(v ?? "");
  return i === null ? otherwise : Math.min(SIDE_MAX, Number(i[1]));
}
const canvasOf = (n: Raw): Canvas => {
  let c = canvases.get(n);
  if (c === undefined) canvases.set(n, (c = new Canvas(n)));
  return c;
};

/** Its width or height was set (to what it was, too): it's blank again. */
export function canvasSized(n: Raw): void {
  const c = canvases.get(n);
  if (c === undefined) return;
  c.surface.width = side(n, "width", 300);
  c.surface.height = side(n, "height", 150);
  c.dirty = null;
  c.touchAll();
}

/** What changed on the page's canvases since the last: at most once for each time IE draws. */
export function takeCanvases(): CanvasPart[] {
  const out: CanvasPart[] = [];
  for (const c of changed) {
    // (One that's in no page yet is told of when it is.)
    if (!canvasHost.connected(c.raw) || c.raw.id === undefined) continue;
    changed.delete(c);
    const d = c.dirty;
    c.dirty = null;
    if (d === null || c.context === null || read === undefined) continue;
    const { width, height } = c.surface;
    const w = d.x1 - d.x0;
    const h = d.y1 - d.y0;
    let pixels: Uint8ClampedArray;
    try {
      pixels = read.call(c.context, d.x0, d.y0, w, h).data;
    } catch {
      continue;
    }
    out.push({ id: c.raw.id, width, height, x: d.x0, y: d.y0, w, h, pixels });
  }
  return out;
}

/** What a script gives a context to draw: a canvas of the page's is the engine's behind it. */
const drawable = (x: any): unknown => {
  const raw = x?.[RAW] as Raw | undefined;
  if (raw === undefined) return x;
  if (raw.tagName === "canvas") return canvasOf(raw).surface;
  // (The world has no pictures' pixels: they're IE's.)
  return null;
};

if (Native !== undefined) {
  const p = Native.prototype as any;
  const wrap = (name: string, f: (was: Function) => Function): void => {
    const d = Object.getOwnPropertyDescriptor(p, name);
    if (typeof d?.value !== "function") return;
    const made = f(d.value);
    Object.defineProperty(made, "name", { value: name });
    Object.defineProperty(made, "length", { value: d.value.length });
    Object.defineProperty(p, name, { ...d, value: made });
  };
  for (const name of [
    "clearRect",
    "fill",
    "fillRect",
    "fillText",
    "reset",
    "stroke",
    "strokeRect",
    "strokeText",
  ])
    wrap(
      name,
      (was) =>
        function (this: Context, ...a: unknown[]) {
          const r = was.apply(this, a);
          contexts.get(this)?.touchAll();
          return r;
        },
    );
  wrap(
    "drawImage",
    (was) =>
      function (this: Context, ...a: unknown[]) {
        a[0] = drawable(a[0]);
        if (a[0] === null) return;
        was.apply(this, a);
        contexts.get(this)?.touchAll();
      },
  );
  wrap(
    "createPattern",
    (was) =>
      function (this: Context, ...a: unknown[]) {
        a[0] = drawable(a[0]);
        return a[0] === null ? null : was.apply(this, a);
      },
  );
  wrap(
    "putImageData",
    (was) =>
      function (this: Context, ...a: any[]) {
        was.apply(this, a);
        const [data, x, y, dx = 0, dy = 0, dw = data.width, dh = data.height] =
          a;
        const c = contexts.get(this);
        if (dw >= 0 && dh >= 0)
          c?.touch(x + dx, y + dy, x + dx + dw, y + dy + dh);
        else c?.touchAll();
      },
  );
}

const base64 = (b: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < b.length; i += 8192)
    s += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(s);
};

export class HTMLCanvasElement extends HTMLElement {
  getContext(kind: unknown, o: object = {}): Context | null {
    if (Offscreen === undefined || String(kind) !== "2d") return null;
    const raw = (this as any)[RAW] as Raw;
    const c = canvasOf(raw);
    if (c.context !== null) return c.context;
    if (c.surface.width * c.surface.height > AREA_MAX) return null;
    // (It's read back each time it's drawn on.)
    const g = c.surface.getContext("2d", { ...o, willReadFrequently: true });
    if (g === null) return null;
    Object.defineProperty(g, "canvas", { value: this, configurable: true });
    c.context = g;
    contexts.set(g, c);
    c.touchAll();
    return g;
  }
  toDataURL(): string {
    const c = Offscreen === undefined ? null : canvasOf((this as any)[RAW]);
    if (c === null || c.surface.width === 0 || c.surface.height === 0)
      return "data:,";
    const g = (this.getContext("2d") as Context | null) ?? null;
    const { width, height } = c.surface;
    if (g === null || read === undefined) return "data:,";
    const { data } = read.call(g, 0, 0, width, height);
    return `data:image/png;base64,${base64(encode({ width, height, data: new Uint8Array(data.buffer), channels: 4 }))}`;
  }
  toBlob(f: (b: Blob | null) => void, type?: string, quality?: number): void {
    if (Offscreen === undefined) return void setTimeout(() => f(null));
    canvasOf((this as any)[RAW])
      .surface.convertToBlob({ type, quality })
      .then(f, () => f(null));
  }
}
define(HTMLCanvasElement, "canvas");
reflect(HTMLCanvasElement, "number", "width", 300);
reflect(HTMLCanvasElement, "number", "height", 150);
/** The contexts' interface, by the name a page knows it by. */
export const CanvasRenderingContext2D = Native;
