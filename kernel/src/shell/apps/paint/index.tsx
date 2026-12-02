// Paint, as Windows 95 had it: sixteen tools with their option box, the
// 28-color box, a canvas to zoom, scroll and stretch, selections to move,
// stretch, flip and paste, text, three levels of undo, the menus with
// their shortcuts and status bar help, and the dialogs. Pictures are files
// (a window's `arg` is the one it opens with); one can become the desktop's wallpaper.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  font,
  newSurface,
  opaque,
  target,
  text as drawText,
  textWidth,
  lineHeight,
  fill as fbFill,
} from "@/fb";
import type { FontFamily, Surface } from "@/fb";
import { Text, View, redraw } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import { clearInterval, setInterval } from "@/globals";
import type { AppProps } from "@/shell/apps";
import { log } from "@/shell/log";
import { useTheme } from "@/shell/theme";
import { useWM } from "@/shell/wm";
import { TOOL_NAMES, paintCursor } from "./art";
import type { CursorName, Tool } from "./art";
import {
  AboutDialog,
  AttributesDialog,
  EditColorsDialog,
  FlipRotateDialog,
  StretchSkewDialog,
  ZoomDialog,
} from "./dialogs";
import { encodeBmp } from "@/bmp";
import { basename, dirname } from "@/fs/client";
import { decodeImage } from "@/image";
import { sessionFiles } from "@/session";
import { ALL_FILES, FileDialog, homeFolder } from "@/shell/file-dialog";
import { PICTURE_ENDINGS } from "@/shell/filetypes";
import type { FlipRotate } from "./dialogs";
import {
  BRUSHES,
  ColorBox,
  DEFAULT_OPTIONS,
  OptionBox,
  PALETTE,
  SPRAYS,
  ToolBox,
} from "./options";
import type { Options } from "./options";
import * as R from "./raster";
import type { Box, Img } from "./raster";
import {
  BLACK,
  FACE,
  FONT,
  MenuBar,
  MenuPopup,
  MessageBox,
  Pixels,
  ScrollBar,
  SHADOW,
  TitleBar,
  WHITE,
  accessKey,
} from "./widgets";
import type { Menu, MenuItem, MessageSpec } from "./widgets";

/** Where the picture sits in the gray workspace. */
const MARGIN = 3;
const DEFAULT_W = 480;
const DEFAULT_H = 340;
const HELP = "For Help, click Help Topics on the Help Menu.";

type Sel = {
  x: number;
  y: number;
  img: Img;
  /** Which of its pixels are in it (free-form), or all of them. */
  mask: Uint8Array | null;
  /** Lifted off the picture: it moves, and is drawn back when dropped. */
  floating: boolean;
  /** What it looked like before it was stretched by its handles. */
  orig: Img | null;
};

type TextBox = { x: number; y: number; w: number; h: number; text: string };
type TextStyle = {
  family: FontFamily;
  size: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
};

const FONTS: [string, FontFamily][] = [
  ["MS Sans Serif", "pixel"],
  ["Fixedsys", "pixel-mono"],
  ["DejaVu Sans", "sans-serif"],
  ["DejaVu Serif", "serif"],
  ["DejaVu Sans Mono", "monospace"],
];
const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72];

/** What the mouse is doing on the canvas, between a press and its release. */
type Gesture =
  | {
      kind: "stroke";
      color: number;
      other: number;
      x: number;
      y: number;
      right: boolean;
    }
  | {
      kind: "shape";
      color: number;
      other: number;
      x0: number;
      y0: number;
      backup: Img;
      box: Box;
    }
  | { kind: "select"; x0: number; y0: number; x1: number; y1: number }
  | { kind: "free"; pts: number[]; backup: Img; box: Box }
  | { kind: "move"; dx: number; dy: number; smear: boolean }
  | {
      kind: "size";
      handle: string;
      x0: number;
      y0: number;
      x1: number;
      y1: number;
    }
  | { kind: "canvas"; handle: string; w: number; h: number }
  | { kind: "pick"; right: boolean }
  | { kind: "text"; x0: number; y0: number; x1: number; y1: number }
  | { kind: "curve" }
  | { kind: "polygon" }
  | { kind: "none" };

type Curve = {
  pts: number[];
  stage: number;
  backup: Img;
  color: number;
  box: Box;
};
type Poly = {
  pts: number[];
  backup: Img;
  color: number;
  other: number;
  box: Box;
};

/** The clipboard, shared by every Paint window. */
let clipboard: { img: Img; mask: Uint8Array | null } | null = null;

const clampInt = (v: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, v));

/** What the status bar shows: help, where the pointer is, how big what's being drawn is. */
type StatusApi = {
  help(h: string | null): void;
  pos(p: string): void;
  size(s: string): void;
};

const POS_ICON = R.newImage(16, 16, 0);
const SIZE_ICON = R.newImage(16, 16, 0);
(() => {
  for (const img of [POS_ICON, SIZE_ICON]) img.pixels.fill(0);
  R.line(POS_ICON, 8, 2, 8, 13, [0, 0, 1], BLACK);
  R.line(POS_ICON, 2, 8, 13, 8, [0, 0, 1], BLACK);
  R.rect(POS_ICON, 6, 6, 10, 10, 1, BLACK, WHITE);
  for (let i = 2; i < 14; i += 2) {
    R.fillRect(SIZE_ICON, i, 2, 1, 1, BLACK);
    R.fillRect(SIZE_ICON, 2, i, 1, 1, BLACK);
  }
  R.rect(SIZE_ICON, 5, 5, 13, 13, 1, BLACK, WHITE);
})();

const GRIP = (() => {
  const rows = [
    "..........ww",
    ".........wgg",
    "........wgg.",
    ".......wgg..",
    "......wgg..w",
    ".....wgg..wg",
    "....wgg..wgg",
    "...wgg..wgg.",
    "..wgg..wgg..",
    ".wgg..wgg..w",
    "wgg..wgg..wg",
    "gg..wgg..wgg",
  ];
  const img = { pixels: new Uint32Array(144), width: 12, height: 12 };
  rows.forEach((r, y) => {
    for (let x = 0; x < 12; x++)
      if (r[x] !== ".")
        img.pixels[y * 12 + x] = opaque(r[x] === "w" ? WHITE : SHADOW);
  });
  return img;
})();

function StatusBarImpl({ api }: { api: { current: StatusApi | null } }) {
  const [help, setHelp] = useState<string | null>(null);
  const [pos, setPos] = useState("");
  const [size, setSize] = useState("");
  api.current = { help: setHelp, pos: setPos, size: setSize };
  const panel = (icon: Img, text: string, testID: string) => (
    <View
      style={{
        width: 110,
        height: 18,
        bevel: "status",
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 2,
        gap: 4,
      }}
    >
      <Pixels img={icon} />
      <Text testID={testID} style={{ fontSize: FONT }}>
        {text}
      </Text>
    </View>
  );
  return (
    <View
      style={{
        height: 22,
        flexDirection: "row",
        alignItems: "center",
        gap: 2,
        paddingTop: 2,
        paddingLeft: 2,
        flexShrink: 0,
        backgroundColor: FACE,
      }}
    >
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          height: 18,
          bevel: "status",
          justifyContent: "center",
          paddingLeft: 3,
        }}
      >
        <Text
          testID="paint-status"
          numberOfLines={1}
          style={{ fontSize: FONT }}
        >
          {help ?? HELP}
        </Text>
      </View>
      {panel(POS_ICON, pos, "paint-pos")}
      {panel(SIZE_ICON, size, "paint-size")}
      <View style={{ width: 14, height: 18, justifyContent: "end" }}>
        <Pixels img={GRIP} />
      </View>
    </View>
  );
}
const StatusBar = memo(StatusBarImpl);

/** What follows the pointer over the canvas: the eraser's square, the magnifier's frame. */
type HoverApi = {
  set(
    r: { x: number; y: number; w: number; h: number; fill?: number } | null,
  ): void;
};
function HoverImpl({ api }: { api: { current: HoverApi | null } }) {
  const [r, setR] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
    fill?: number;
  } | null>(null);
  api.current = { set: setR };
  if (r === null) return null;
  return (
    <View
      style={{
        position: "absolute",
        left: r.x,
        top: r.y,
        width: r.w,
        height: r.h,
        borderWidth: 1,
        borderColor: BLACK,
        backgroundColor: r.fill,
      }}
    />
  );
}
const Hover = memo(HoverImpl);

/** A dotted frame, as Paint marks a selection or a stretch in progress. */
function Dotted({
  x,
  y,
  w,
  h,
}: {
  x: number;
  y: number;
  w: number;
  h: number;
}) {
  const d: [number, number] = [BLACK, WHITE];
  return (
    <>
      <View
        style={{
          position: "absolute",
          left: x,
          top: y,
          width: w,
          height: 1,
          dither: d,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: x,
          top: y + h - 1,
          width: w,
          height: 1,
          dither: d,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: x,
          top: y,
          width: 1,
          height: h,
          dither: d,
        }}
      />
      <View
        style={{
          position: "absolute",
          left: x + w - 1,
          top: y,
          width: 1,
          height: h,
          dither: d,
        }}
      />
    </>
  );
}

/** The image a selection shows: its pixels, without the background color when it's transparent. */
function selectionLook(s: Sel, transparent: boolean, bg: number): Surface {
  const out = new Uint32Array(s.img.pixels.length);
  const t = opaque(bg);
  for (let i = 0; i < out.length; i++) {
    const v = s.img.pixels[i];
    if (s.mask !== null && !s.mask[i]) continue;
    if (transparent && v === t) continue;
    out[i] = v;
  }
  return { pixels: out, width: s.img.width, height: s.img.height };
}

/** Blends a premultiplied surface (rendered text) onto the picture. */
function composite(dst: Img, src: Surface, x: number, y: number): void {
  for (let r = 0; r < src.height; r++) {
    const dy = y + r;
    if (dy < 0 || dy >= dst.height) continue;
    for (let c = 0; c < src.width; c++) {
      const dx = x + c;
      if (dx < 0 || dx >= dst.width) continue;
      const s = src.pixels[r * src.width + c] >>> 0;
      const a = s >>> 24;
      if (a === 0) continue;
      const i = dy * dst.width + dx;
      if (a === 255) {
        dst.pixels[i] = s;
        continue;
      }
      const d = dst.pixels[i];
      const ch = (sh: number) =>
        Math.min(
          255,
          ((s >>> sh) & 255) +
            Math.round((((d >>> sh) & 255) * (255 - a)) / 255),
        );
      dst.pixels[i] =
        (0xff000000 | (ch(16) << 16) | (ch(8) << 8) | ch(0)) >>> 0;
    }
  }
}

/** Text wrapped into lines that fit `w` pixels. */
function wrapText(s: string, w: number, size: number, f: number): string[] {
  const out: string[] = [];
  for (const para of s.split("\n")) {
    let line = "";
    for (const word of para.split(" ")) {
      const next = line === "" ? word : `${line} ${word}`;
      if (line !== "" && textWidth(next, size, f) > w) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

const pxOf = (pt: number) => Math.round((pt * 4) / 3);

function renderText(
  t: TextBox,
  st: TextStyle,
  fg: number,
  bg: number,
  opaqueBg: boolean,
): Surface {
  const s = newSurface(Math.max(1, t.w), Math.max(1, t.h));
  if (opaqueBg) s.pixels.fill(opaque(bg));
  const f = font(st.family, st.bold, st.italic);
  const size = pxOf(st.size);
  const lh = lineHeight(size, f);
  target(s, 0, 0);
  wrapText(t.text, t.w, size, f).forEach((l, i) => {
    const y = i * lh;
    const end = drawText(0, y, l, fg, undefined, size, f);
    if (st.underline && l)
      fbFill(
        0,
        y + lh - Math.max(2, Math.round(size / 8)),
        Math.ceil(end),
        Math.max(1, Math.round(size / 14)),
        fg,
      );
  });
  target();
  return s;
}

/** What's opened, and what's saved; a picture bigger than that isn't. */
const OPENED = [
  {
    label: "Pictures",
    endings: [".bmp", ...PICTURE_ENDINGS.filter((e) => e !== ".bmp")],
  },
  ALL_FILES,
];
const SAVED = [{ label: "24-bit Bitmap", endings: [".bmp"] }];
const FILE_MAX = 64 << 20;
const SIDE_MAX = 4096;

/** A picture on paper: what's transparent in it is white. */
function onWhite(s: Surface): Img {
  if (s.width > SIDE_MAX || s.height > SIDE_MAX)
    throw new Error(
      `The picture is too big for Paint (${s.width} x ${s.height}).`,
    );
  const out = R.newImage(s.width, s.height, WHITE);
  for (let i = 0; i < out.pixels.length; i++) {
    const p = s.pixels[i];
    const left = 255 - (p >>> 24);
    out.pixels[i] =
      (0xff000000 |
        (Math.min(255, ((p >> 16) & 255) + left) << 16) |
        (Math.min(255, ((p >> 8) & 255) + left) << 8) |
        Math.min(255, (p & 255) + left)) >>>
      0;
  }
  return out;
}

export function Paint({ id, arg, width, height }: AppProps) {
  const wm = useWM();
  const { theme, setTheme } = useTheme();
  const area = { w: width, h: height };

  // ---- The document ----
  // useState's initializer runs once; useRef's argument would make a new
  // canvas on every render.
  const [docInit] = useState(() => ({
    img: R.newImage(DEFAULT_W, DEFAULT_H, WHITE),
    undo: [] as Img[],
    redo: [] as Img[],
    dirty: false,
    path: null as string | null,
    mono: false,
  }));
  const doc = useRef(docInit);
  const [, setVer] = useState(0);
  const bump = () => setVer((v) => v + 1);
  const d = doc.current;
  const name = d.path === null ? "untitled" : basename(d.path);

  // ---- Tools and colors ----
  const [tool, setToolState] = useState<Tool>("pencil");
  const prevTool = useRef<Tool>("pencil");
  const [opts, setOpts] = useState<Options>(DEFAULT_OPTIONS);
  const [fg, setFg] = useState(BLACK);
  const [bg, setBg] = useState(WHITE);
  const [palette, setPalette] = useState(PALETTE);
  const [textStyle, setTextStyle] = useState<TextStyle>({
    family: "pixel",
    size: 8,
    bold: false,
    italic: false,
    underline: false,
  });

  // ---- The view ----
  const [zoom, setZoomState] = useState(1);
  const [scroll, setScroll] = useState({ x: 0, y: 0 });
  const [frame, setFrame] = useState({ w: 0, h: 0 });
  const [show, setShow] = useState({
    tools: true,
    colors: true,
    status: true,
    text: true,
    grid: false,
    thumb: false,
  });
  const [viewBitmap, setViewBitmap] = useState(false);
  const [cursor, setCursorName] = useState<CursorName>("pencil");

  // ---- What's going on ----
  const [sel, setSelState] = useState<Sel | null>(null);
  const selRef = useRef<Sel | null>(null);
  const setSel = (s: Sel | null) => {
    selRef.current = s;
    setSelState(s === null ? null : { ...s });
  };
  const [textBox, setTextBoxState] = useState<TextBox | null>(null);
  const textRef = useRef<TextBox | null>(null);
  const setTextBox = (t: TextBox | null) => {
    textRef.current = t;
    setTextBoxState(t);
  };
  const [preview, setPreview] = useState<{
    x: number;
    y: number;
    w: number;
    h: number;
  } | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const [dialog, setDialog] = useState<{ kind: string; arg?: number } | null>(
    null,
  );
  const [message, setMessage] = useState<MessageSpec | null>(null);

  const gesture = useRef<Gesture>({ kind: "none" });
  const curve = useRef<Curve | null>(null);
  const poly = useRef<Poly | null>(null);
  const sprayTimer = useRef<number | undefined>(undefined);
  const pointer = useRef({ x: 0, y: 0 });
  const canvasBox = useRef<unknown>(null);
  const thumbBox = useRef<unknown>(null);
  const status = useRef<StatusApi | null>(null);
  const hover = useRef<HoverApi | null>(null);
  const live = useRef({ zoom, scroll, fg, bg, opts, tool });

  useEffect(() => {
    wm.setTitle(id, `${name} - Paint`);
  }, [name]);
  useEffect(() => {
    if (arg !== undefined) openPicture(arg);
  }, []);
  useEffect(() => () => clearInterval(sprayTimer.current), []);

  const W = d.img.width;
  const H = d.img.height;

  // ---- Layout of the workspace: the view, and the scroll bars it needs ----
  const contentW = W * zoom + 2 * MARGIN + 3;
  const contentH = H * zoom + 2 * MARGIN + 3;
  let needH = contentW > frame.w;
  let needV = contentH > frame.h;
  if (needV && !needH) needH = contentW > frame.w - 16;
  if (needH && !needV) needV = contentH > frame.h - 16;
  const viewW = Math.max(0, frame.w - (needV ? 16 : 0));
  const viewH = Math.max(0, frame.h - (needH ? 16 : 0));
  // No bar without room for one (before the first layout measures the
  // frame, or in a window squeezed that small).
  const showV = needV && viewH > 0;
  const showH = needH && viewW > 0;
  const maxX = Math.max(0, contentW - viewW);
  const maxY = Math.max(0, contentH - viewH);
  const sx = needH ? clampInt(scroll.x, 0, maxX) : 0;
  const sy = needV ? clampInt(scroll.y, 0, maxY) : 0;
  live.current = { zoom, scroll: { x: sx, y: sy }, fg, bg, opts, tool };

  const status_ = (f: (s: StatusApi) => void) => {
    if (status.current !== null) f(status.current);
  };
  const help = (h: string | null) => status_((s) => s.help(h));
  const hoverSet = (
    r: { x: number; y: number; w: number; h: number; fill?: number } | null,
  ) => {
    if (hover.current !== null) hover.current.set(r);
  };

  // ---- Drawing on the picture ----

  /** Shows the part of the picture in `b` again (it changed). */
  const showBox = (b: Box) => {
    const k = live.current.zoom;
    const x0 = clampInt(b.x0, 0, d.img.width);
    const y0 = clampInt(b.y0, 0, d.img.height);
    const x1 = clampInt(b.x1, 0, d.img.width);
    const y1 = clampInt(b.y1, 0, d.img.height);
    if (x1 > x0 && y1 > y0 && canvasBox.current !== null)
      redraw(canvasBox.current, x0 * k, y0 * k, (x1 - x0) * k, (y1 - y0) * k);
    if (thumbBox.current !== null) redraw(thumbBox.current);
  };
  const showAll = () =>
    showBox({ x0: 0, y0: 0, x1: d.img.width, y1: d.img.height });

  const pushUndo = () => {
    d.undo.push(R.copyImage(d.img));
    if (d.undo.length > 3) d.undo.shift();
    d.redo = [];
    d.dirty = true;
  };
  const replace = (next: Img) => {
    d.img = next;
    bump();
  };

  // ---- Selections ----

  const transparentNow = () => live.current.opts.transparent;

  /** Draws a floating selection back onto the picture and forgets it. */
  const dropSel = () => {
    const s = selRef.current;
    if (s === null) return;
    if (s.floating) {
      R.blit(
        d.img,
        s.img,
        s.x,
        s.y,
        s.mask,
        transparentNow() ? live.current.bg : undefined,
      );
      showBox({
        x0: s.x,
        y0: s.y,
        x1: s.x + s.img.width,
        y1: s.y + s.img.height,
      });
    }
    setSel(null);
  };

  /** Lifts a selection off the picture (leaving the background color behind, unless `keep`). */
  const lift = (s: Sel, keep: boolean) => {
    if (s.floating) return;
    pushUndo();
    if (!keep) {
      const c = opaque(live.current.bg);
      for (let r = 0; r < s.img.height; r++)
        for (let q = 0; q < s.img.width; q++) {
          if (s.mask !== null && !s.mask[r * s.img.width + q]) continue;
          const x = s.x + q;
          const y = s.y + r;
          if (x >= 0 && y >= 0 && x < d.img.width && y < d.img.height)
            d.img.pixels[y * d.img.width + x] = c;
        }
      showBox({
        x0: s.x,
        y0: s.y,
        x1: s.x + s.img.width,
        y1: s.y + s.img.height,
      });
    }
    s.floating = true;
  };

  const makeSel = (
    x: number,
    y: number,
    w: number,
    h: number,
    mask: Uint8Array | null,
  ) => {
    if (w < 1 || h < 1) return;
    setSel({
      x,
      y,
      img: R.crop(d.img, x, y, w, h, live.current.bg),
      mask,
      floating: false,
      orig: null,
    });
  };

  // ---- Text ----

  const commitText = () => {
    const t = textRef.current;
    if (t === null) return;
    setTextBox(null);
    if (!t.text) return;
    pushUndo();
    composite(
      d.img,
      renderText(
        t,
        textStyle,
        live.current.fg,
        live.current.bg,
        !transparentNow(),
      ),
      t.x,
      t.y,
    );
    showBox({ x0: t.x, y0: t.y, x1: t.x + t.w, y1: t.y + t.h });
    bump();
  };

  // ---- Shapes in progress ----

  /** Finishes a curve or polygon that is still being drawn. */
  const finishShapes = () => {
    if (curve.current !== null) curve.current = null;
    if (poly.current !== null) finishPolygon();
  };

  const finishPolygon = () => {
    const p = poly.current;
    if (p === null) return;
    poly.current = null;
    d.img.pixels.set(p.backup.pixels);
    const { line, fill } = shapeColors(p.color, p.other);
    const b = R.polygon(
      d.img,
      p.pts,
      live.current.opts.lineWidth,
      line,
      fill,
      true,
    );
    showBox(R.boxUnion(p.box, b));
    bump();
  };

  const shapeColors = (
    color: number,
    other: number,
  ): { line: number | undefined; fill: number | undefined } => {
    const f = live.current.opts.fillStyle;
    return f === 0
      ? { line: color, fill: undefined }
      : f === 1
        ? { line: color, fill: other }
        : { line: undefined, fill: other };
  };

  const settle = () => {
    commitText();
    finishShapes();
    dropSel();
  };

  const setTool = (t: Tool) => {
    settle();
    if (t === "picker" && tool !== "picker") prevTool.current = tool;
    setToolState(t);
    setCursorName(cursorFor(t));
  };

  const cursorFor = (t: Tool): CursorName =>
    t === "pencil"
      ? "pencil"
      : t === "fill"
        ? "fill"
        : t === "picker"
          ? "picker"
          : t === "magnifier"
            ? "magnifier"
            : t === "airbrush"
              ? "airbrush"
              : t === "eraser"
                ? "none"
                : "cross";

  // ---- Zoom ----

  const setZoom = (k: number, cx?: number, cy?: number) => {
    const L = live.current;
    // Keep the point (picture coordinates) under the middle of the view.
    const mx = cx ?? (L.scroll.x + viewW / 2 - MARGIN) / L.zoom;
    const my = cy ?? (L.scroll.y + viewH / 2 - MARGIN) / L.zoom;
    setZoomState(k);
    setScroll({
      x: Math.max(0, Math.round(mx * k - viewW / 2 + MARGIN)),
      y: Math.max(0, Math.round(my * k - viewH / 2 + MARGIN)),
    });
    if (k < 4) setShow((s) => ({ ...s, grid: false }));
    if (k === 1) setShow((s) => ({ ...s, thumb: false }));
  };

  // ---- The pointer on the canvas ----

  const toImg = (e: PointerEvent) => {
    const L = live.current;
    return {
      x: Math.floor((e.localX - MARGIN + L.scroll.x) / L.zoom),
      y: Math.floor((e.localY - MARGIN + L.scroll.y) / L.zoom),
    };
  };

  /** Where a selection's handles are on screen, and which one (if any) is at (vx, vy) in the view. */
  const selHandle = (s: Sel, vx: number, vy: number): string | null => {
    const k = live.current.zoom;
    const x0 = MARGIN + s.x * k - sx;
    const y0 = MARGIN + s.y * k - sy;
    const x1 = x0 + s.img.width * k;
    const y1 = y0 + s.img.height * k;
    const xm = (x0 + x1) >> 1;
    const ym = (y0 + y1) >> 1;
    const spots: [string, number, number][] = [
      ["nw", x0 - 2, y0 - 2],
      ["n", xm, y0 - 2],
      ["ne", x1 + 1, y0 - 2],
      ["w", x0 - 2, ym],
      ["e", x1 + 1, ym],
      ["sw", x0 - 2, y1 + 1],
      ["s", xm, y1 + 1],
      ["se", x1 + 1, y1 + 1],
    ];
    for (const [h, hx, hy] of spots)
      if (Math.abs(vx - hx) <= 2 && Math.abs(vy - hy) <= 2) return h;
    if (vx >= x0 && vx < x1 && vy >= y0 && vy < y1) return "inside";
    return null;
  };

  const canvasHandle = (vx: number, vy: number): string | null => {
    const k = live.current.zoom;
    const x1 = MARGIN + d.img.width * k - sx;
    const y1 = MARGIN + d.img.height * k - sy;
    const xm = MARGIN + ((d.img.width * k) >> 1) - sx;
    const ym = MARGIN + ((d.img.height * k) >> 1) - sy;
    if (vx >= x1 && vx < x1 + 4 && vy >= y1 && vy < y1 + 4) return "se";
    if (vx >= x1 && vx < x1 + 4 && Math.abs(vy - ym) <= 2) return "e";
    if (vy >= y1 && vy < y1 + 4 && Math.abs(vx - xm) <= 2) return "s";
    return null;
  };

  const handleCursor = (h: string): CursorName =>
    h === "e" || h === "w"
      ? "sizeWE"
      : h === "n" || h === "s"
        ? "sizeNS"
        : "sizeNWSE";

  const strokeBrush = (t: Tool) => {
    const o = live.current.opts;
    if (t === "brush") return R.brush(BRUSHES[o.brush][0], BRUSHES[o.brush][1]);
    if (t === "eraser") return R.brush("square", o.eraser);
    return [0, 0, 1];
  };

  const sprayAt = (color: number) => {
    const r = SPRAYS[live.current.opts.spray];
    const p = pointer.current;
    showBox(R.spray(d.img, p.x, p.y, r, color));
  };

  const onDown = (e: PointerEvent) => {
    if (menu !== null) return setMenu(null);
    if (e.button === 1) return;
    const right = e.button === 2;
    const L = live.current;
    const color = right ? L.bg : L.fg;
    const other = right ? L.fg : L.bg;
    const p = toImg(e);
    pointer.current = p;
    const t = L.tool;
    const s = selRef.current;

    // The canvas's own handles stretch it.
    const ch = canvasHandle(e.localX, e.localY);
    if (ch !== null && !right) {
      settle();
      gesture.current = {
        kind: "canvas",
        handle: ch,
        w: d.img.width,
        h: d.img.height,
      };
      return;
    }
    // A selection: its handles stretch it, inside moves it, outside drops it.
    if (s !== null && !right) {
      const h = selHandle(s, e.localX, e.localY);
      if (h === "inside") {
        if (!s.floating) lift(s, e.ctrlKey);
        else if (e.ctrlKey) {
          // Ctrl+drag a floating selection: leave a copy behind.
          pushUndo();
          R.blit(
            d.img,
            s.img,
            s.x,
            s.y,
            s.mask,
            transparentNow() ? L.bg : undefined,
          );
          showBox({
            x0: s.x,
            y0: s.y,
            x1: s.x + s.img.width,
            y1: s.y + s.img.height,
          });
        }
        gesture.current = {
          kind: "move",
          dx: p.x - s.x,
          dy: p.y - s.y,
          smear: e.shiftKey,
        };
        setSel(s);
        return;
      }
      if (h !== null) {
        lift(s, false);
        if (s.orig === null) s.orig = s.img;
        gesture.current = {
          kind: "size",
          handle: h,
          x0: s.x,
          y0: s.y,
          x1: s.x + s.img.width,
          y1: s.y + s.img.height,
        };
        return;
      }
      dropSel();
      if (t === "select" || t === "freeselect") {
        // The press that dropped it starts a new one.
      } else return;
    }
    if (textRef.current !== null) {
      const tb = textRef.current;
      if (p.x >= tb.x && p.y >= tb.y && p.x < tb.x + tb.w && p.y < tb.y + tb.h)
        return;
      commitText();
      return;
    }

    switch (t) {
      case "pencil":
      case "brush":
      case "eraser": {
        pushUndo();
        if (t === "eraser" && right) {
          R.replaceSquare(d.img, p.x, p.y, L.opts.eraser, L.fg, L.bg);
          showBox({ x0: p.x - 6, y0: p.y - 6, x1: p.x + 7, y1: p.y + 7 });
        } else {
          R.dab(d.img, p.x, p.y, strokeBrush(t), t === "eraser" ? L.bg : color);
          showBox({ x0: p.x - 6, y0: p.y - 6, x1: p.x + 7, y1: p.y + 7 });
        }
        gesture.current = {
          kind: "stroke",
          color: t === "eraser" ? L.bg : color,
          other,
          x: p.x,
          y: p.y,
          right,
        };
        break;
      }
      case "airbrush": {
        pushUndo();
        sprayAt(color);
        clearInterval(sprayTimer.current);
        sprayTimer.current = setInterval(() => sprayAt(color), 40);
        gesture.current = {
          kind: "stroke",
          color,
          other,
          x: p.x,
          y: p.y,
          right,
        };
        break;
      }
      case "fill": {
        pushUndo();
        showBox(R.floodFill(d.img, p.x, p.y, color));
        bump();
        break;
      }
      case "picker": {
        gesture.current = { kind: "pick", right };
        pick(p.x, p.y, right);
        break;
      }
      case "magnifier": {
        if (L.zoom === 1) setZoom(4, p.x, p.y);
        else setZoom(1, p.x, p.y);
        hoverSet(null);
        break;
      }
      case "line":
      case "rect":
      case "ellipse":
      case "roundrect": {
        pushUndo();
        gesture.current = {
          kind: "shape",
          color,
          other,
          x0: p.x,
          y0: p.y,
          backup: R.copyImage(d.img),
          box: R.EMPTY,
        };
        drawShape(p.x, p.y, e.shiftKey);
        break;
      }
      case "curve": {
        const c = curve.current;
        if (c === null) {
          pushUndo();
          curve.current = {
            pts: [p.x, p.y, p.x, p.y, p.x, p.y, p.x, p.y],
            stage: 0,
            backup: R.copyImage(d.img),
            color,
            box: R.EMPTY,
          };
        }
        gesture.current = { kind: "curve" };
        drawCurve(p.x, p.y);
        break;
      }
      case "polygon": {
        const q = poly.current;
        if (q === null) {
          pushUndo();
          poly.current = {
            pts: [p.x, p.y, p.x, p.y],
            backup: R.copyImage(d.img),
            color,
            other,
            box: R.EMPTY,
          };
        } else {
          const n = q.pts.length;
          // Back at the start: done.
          if (
            n >= 6 &&
            Math.abs(p.x - q.pts[0]) <= 2 &&
            Math.abs(p.y - q.pts[1]) <= 2
          ) {
            finishPolygon();
            return;
          }
          q.pts.push(p.x, p.y);
        }
        gesture.current = { kind: "polygon" };
        drawPoly();
        break;
      }
      case "select":
      case "text":
        gesture.current = {
          kind: t === "select" ? "select" : "text",
          x0: p.x,
          y0: p.y,
          x1: p.x,
          y1: p.y,
        };
        break;
      case "freeselect":
        gesture.current = {
          kind: "free",
          pts: [p.x, p.y],
          backup: R.copyImage(d.img),
          box: R.EMPTY,
        };
        break;
    }
  };

  const pick = (x: number, y: number, right: boolean) => {
    if (x < 0 || y < 0 || x >= d.img.width || y >= d.img.height) return;
    const c = R.getPixel(d.img, x, y);
    if (right) setBg(c);
    else setFg(c);
  };

  /** The second corner, squared up (or the line snapped to 45 degrees) with Shift. */
  const constrain = (
    x0: number,
    y0: number,
    x: number,
    y: number,
    isLine: boolean,
    shift: boolean,
  ): [number, number] => {
    if (!shift) return [x, y];
    const dx = x - x0;
    const dy = y - y0;
    if (isLine) {
      const ax = Math.abs(dx);
      const ay = Math.abs(dy);
      if (ay * 2 < ax) return [x, y0];
      if (ax * 2 < ay) return [x0, y];
      const m = Math.max(ax, ay);
      return [x0 + Math.sign(dx) * m, y0 + Math.sign(dy) * m];
    }
    const m = Math.max(Math.abs(dx), Math.abs(dy));
    return [x0 + (dx < 0 ? -m : m), y0 + (dy < 0 ? -m : m)];
  };

  const drawShape = (x: number, y: number, shift: boolean) => {
    const g = gesture.current;
    if (g.kind !== "shape") return;
    const t = live.current.tool;
    const w = live.current.opts.lineWidth;
    d.img.pixels.set(g.backup.pixels);
    const [ex, ey] = constrain(g.x0, g.y0, x, y, t === "line", shift);
    let b: Box;
    if (t === "line") b = R.line(d.img, g.x0, g.y0, ex, ey, R.pen(w), g.color);
    else {
      const { line, fill } = shapeColors(g.color, g.other);
      const draw =
        t === "rect" ? R.rect : t === "ellipse" ? R.ellipse : R.roundRect;
      b = draw(d.img, g.x0, g.y0, ex, ey, w, line, fill);
      b = { x0: b.x0 - 1, y0: b.y0 - 1, x1: b.x1 + 1, y1: b.y1 + 1 };
    }
    showBox(R.boxUnion(g.box, b));
    g.box = b;
    status_((s) =>
      s.size(`${Math.abs(ex - g.x0) + 1}x${Math.abs(ey - g.y0) + 1}`),
    );
  };

  const drawCurve = (x: number, y: number) => {
    const c = curve.current;
    if (c === null) return;
    if (c.stage === 0) {
      c.pts[6] = x;
      c.pts[7] = y;
      c.pts[2] = c.pts[0];
      c.pts[3] = c.pts[1];
      c.pts[4] = x;
      c.pts[5] = y;
    } else if (c.stage === 1) {
      c.pts[2] = x;
      c.pts[3] = y;
      c.pts[4] = x;
      c.pts[5] = y;
    } else {
      c.pts[4] = x;
      c.pts[5] = y;
    }
    d.img.pixels.set(c.backup.pixels);
    const b = R.curve(d.img, c.pts, live.current.opts.lineWidth, c.color);
    showBox(R.boxUnion(c.box, b));
    c.box = b;
  };

  const drawPoly = () => {
    const q = poly.current;
    if (q === null) return;
    d.img.pixels.set(q.backup.pixels);
    const b = R.polygon(
      d.img,
      q.pts,
      live.current.opts.lineWidth,
      q.color,
      undefined,
      false,
    );
    showBox(R.boxUnion(q.box, b));
    q.box = b;
  };

  const onMove = (e: PointerEvent) => {
    const p = toImg(e);
    pointer.current = p;
    const L = live.current;
    const g = gesture.current;
    const held = (e.buttons & 3) !== 0;
    const inside =
      p.x >= 0 && p.y >= 0 && p.x < d.img.width && p.y < d.img.height;
    status_((s) => s.pos(inside ? `${p.x},${p.y}` : ""));

    if (!held || g.kind === "none") {
      // Just hovering: the pointer for what's under it.
      let c: CursorName = cursorFor(L.tool);
      const ch = canvasHandle(e.localX, e.localY);
      const s = selRef.current;
      const sh = s !== null ? selHandle(s, e.localX, e.localY) : null;
      if (ch !== null) c = handleCursor(ch);
      else if (sh === "inside") c = "move";
      else if (sh !== null) c = handleCursor(sh);
      else if (L.tool === "text" && textRef.current !== null) c = "ibeam";
      if (c !== cursor) setCursorName(c);
      const k = L.zoom;
      if (L.tool === "eraser" && inside) {
        const n = L.opts.eraser;
        hoverSet({
          x: MARGIN - sx + (p.x - (n >> 1)) * k,
          y: MARGIN - sy + (p.y - (n >> 1)) * k,
          w: n * k,
          h: n * k,
          fill: L.bg,
        });
      } else if (L.tool === "magnifier" && L.zoom === 1 && inside) {
        const w = Math.floor(viewW / 4);
        const h = Math.floor(viewH / 4);
        hoverSet({
          x:
            MARGIN -
            sx +
            clampInt(p.x - (w >> 1), 0, Math.max(0, d.img.width - w)),
          y:
            MARGIN -
            sy +
            clampInt(p.y - (h >> 1), 0, Math.max(0, d.img.height - h)),
          w: Math.min(w, d.img.width),
          h: Math.min(h, d.img.height),
        });
      } else hoverSet(null);
      if (!held && L.tool === "polygon" && poly.current === null) return;
      if (!held) return;
    }
    hoverSet(null);
    switch (g.kind) {
      case "stroke": {
        if (L.tool === "airbrush") return;
        const b = strokeBrush(L.tool);
        if (L.tool === "eraser" && g.right)
          R.walk(g.x, g.y, p.x, p.y, (x, y) =>
            R.replaceSquare(d.img, x, y, L.opts.eraser, L.fg, L.bg),
          );
        else
          R.walk(g.x, g.y, p.x, p.y, (x, y) => R.dab(d.img, x, y, b, g.color));
        showBox(R.boxOf([g.x, g.y, p.x, p.y], 7));
        g.x = p.x;
        g.y = p.y;
        if (L.tool === "eraser") {
          const n = L.opts.eraser;
          const k = L.zoom;
          hoverSet({
            x: MARGIN - sx + (p.x - (n >> 1)) * k,
            y: MARGIN - sy + (p.y - (n >> 1)) * k,
            w: n * k,
            h: n * k,
            fill: L.bg,
          });
        }
        break;
      }
      case "shape":
        drawShape(p.x, p.y, e.shiftKey);
        break;
      case "curve":
        drawCurve(p.x, p.y);
        break;
      case "polygon": {
        const q = poly.current;
        if (q !== null) {
          q.pts[q.pts.length - 2] = p.x;
          q.pts[q.pts.length - 1] = p.y;
          drawPoly();
        }
        break;
      }
      case "pick":
        pick(p.x, p.y, g.right);
        break;
      case "select":
      case "text": {
        g.x1 = p.x;
        g.y1 = p.y;
        const [x0, y0, x1, y1] = R.norm(
          g.x0,
          g.y0,
          clampInt(p.x, 0, d.img.width - 1),
          clampInt(p.y, 0, d.img.height - 1),
        );
        setPreview({ x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 });
        status_((s) => s.size(`${x1 - x0 + 1}x${y1 - y0 + 1}`));
        break;
      }
      case "free": {
        const last = g.pts.length - 2;
        if (g.pts[last] === p.x && g.pts[last + 1] === p.y) break;
        g.pts.push(p.x, p.y);
        // The path so far, drawn inverted over the picture.
        const lx = g.pts[last];
        const ly = g.pts[last + 1];
        R.walk(lx, ly, p.x, p.y, (x, y) => {
          if (x >= 0 && y >= 0 && x < d.img.width && y < d.img.height) {
            const i = y * d.img.width + x;
            d.img.pixels[i] = (g.backup.pixels[i] ^ 0x00ffffff) >>> 0;
          }
        });
        showBox(R.boxOf([lx, ly, p.x, p.y], 1));
        break;
      }
      case "move": {
        const s = selRef.current;
        if (s === null) break;
        if (g.smear)
          R.blit(
            d.img,
            s.img,
            s.x,
            s.y,
            s.mask,
            transparentNow() ? L.bg : undefined,
          );
        if (g.smear)
          showBox({
            x0: s.x,
            y0: s.y,
            x1: s.x + s.img.width,
            y1: s.y + s.img.height,
          });
        s.x = p.x - g.dx;
        s.y = p.y - g.dy;
        setSel(s);
        break;
      }
      case "size": {
        const s = selRef.current;
        if (s === null || s.orig === null) break;
        let { x0, y0, x1, y1 } = g;
        if (g.handle.includes("w")) x0 = Math.min(p.x, x1 - 1);
        if (g.handle.includes("e")) x1 = Math.max(p.x + 1, x0 + 1);
        if (g.handle.includes("n")) y0 = Math.min(p.y, y1 - 1);
        if (g.handle.includes("s")) y1 = Math.max(p.y + 1, y0 + 1);
        s.x = x0;
        s.y = y0;
        s.img = R.stretch(s.orig, x1 - x0, y1 - y0);
        if (s.mask !== null) s.mask = null;
        setSel(s);
        status_((st) => st.size(`${x1 - x0}x${y1 - y0}`));
        break;
      }
      case "canvas": {
        const w = g.handle === "s" ? d.img.width : Math.max(1, p.x);
        const h = g.handle === "e" ? d.img.height : Math.max(1, p.y);
        g.w = w;
        g.h = h;
        setPreview({ x: 0, y: 0, w, h });
        status_((s) => s.size(`${w}x${h}`));
        break;
      }
    }
  };

  const onUp = (e: PointerEvent) => {
    const g = gesture.current;
    gesture.current = { kind: "none" };
    clearInterval(sprayTimer.current);
    status_((s) => s.size(""));
    switch (g.kind) {
      case "stroke":
      case "shape":
      case "move":
        bump();
        break;
      case "size": {
        const s = selRef.current;
        if (s !== null) setSel(s);
        break;
      }
      case "pick":
        setTool(prevTool.current);
        break;
      case "curve": {
        const c = curve.current;
        if (c !== null) {
          c.stage++;
          if (c.stage > 2) {
            curve.current = null;
            bump();
          }
        }
        break;
      }
      case "select":
      case "text": {
        setPreview(null);
        const [x0, y0, x1, y1] = R.norm(
          g.x0,
          g.y0,
          clampInt(g.x1, 0, d.img.width - 1),
          clampInt(g.y1, 0, d.img.height - 1),
        );
        if (g.kind === "select") {
          if (x1 > x0 || y1 > y0)
            makeSel(x0, y0, x1 - x0 + 1, y1 - y0 + 1, null);
        } else {
          const tb = {
            x: x0,
            y: y0,
            w: Math.max(40, x1 - x0 + 1),
            h: Math.max(pxOf(textStyle.size) + 6, y1 - y0 + 1),
            text: "",
          };
          setTextBox(tb);
          setShow((s) => ({ ...s, text: true }));
        }
        break;
      }
      case "free": {
        d.img.pixels.set(g.backup.pixels);
        showBox(R.boxOf(g.pts, 1));
        if (g.pts.length >= 6) {
          const pts = g.pts.map((v, i) =>
            clampInt(v, 0, (i & 1 ? d.img.height : d.img.width) - 1),
          );
          const b = R.boxOf(pts, 0);
          const w = b.x1 - b.x0;
          const h = b.y1 - b.y0;
          makeSel(b.x0, b.y0, w, h, R.polygonMask(pts, b.x0, b.y0, w, h));
        }
        break;
      }
      case "canvas": {
        setPreview(null);
        if (g.w !== d.img.width || g.h !== d.img.height) {
          pushUndo();
          replace(R.resize(d.img, g.w, g.h, live.current.bg));
        }
        break;
      }
    }
    void e;
  };

  // ---- Menu commands ----

  const confirmDiscard = (then: () => void) => {
    if (!d.dirty) return then();
    setMessage({
      title: "Paint",
      icon: "warning",
      text: `Save changes to ${name}?`,
      buttons: [
        {
          label: "&Yes",
          onClick: () =>
            d.path === null
              ? setDialog({ kind: "save", arg: 1 })
              : savePicture(d.path),
        },
        { label: "&No", onClick: then },
        { label: "Cancel", onClick: () => {} },
      ],
    });
    pendingAfterSave.current = then;
  };
  const pendingAfterSave = useRef<(() => void) | null>(null);

  const newPicture = () =>
    confirmDiscard(() => {
      setSel(null);
      setTextBox(null);
      curve.current = null;
      poly.current = null;
      d.img = R.newImage(DEFAULT_W, DEFAULT_H, WHITE);
      d.undo = [];
      d.redo = [];
      d.dirty = false;
      d.path = null;
      setScroll({ x: 0, y: 0 });
      bump();
      log("paint", "new picture");
    });

  const trouble = (e: unknown) => {
    setMessage({
      title: "Paint",
      icon: "error",
      text: e instanceof Error ? e.message : String(e),
      buttons: [{ label: "OK", onClick: () => {} }],
    });
  };
  const savePicture = (path: string) => {
    settle();
    sessionFiles()
      .writeFile(path, encodeBmp(d.img))
      .then(() => {
        d.path = path;
        d.dirty = false;
        bump();
        log("paint", `saved ${path} (${d.img.width}x${d.img.height})`);
        const after = pendingAfterSave.current;
        pendingAfterSave.current = null;
        if (after) after();
      })
      .catch((e: unknown) => {
        pendingAfterSave.current = null;
        trouble(e);
      });
  };

  const openPicture = (path: string) => {
    sessionFiles()
      .readFile(path, FILE_MAX)
      .then((b) => {
        const p = onWhite(decodeImage(b));
        setSel(null);
        setTextBox(null);
        d.img = p;
        d.undo = [];
        d.redo = [];
        d.dirty = false;
        d.path = path;
        setScroll({ x: 0, y: 0 });
        bump();
        log("paint", `opened ${path} (${p.width}x${p.height})`);
      })
      .catch(trouble);
  };

  const undo = () => {
    if (textRef.current !== null) return setTextBox(null);
    finishShapes();
    const prev = d.undo.pop();
    if (prev === undefined) return;
    d.redo.push(R.copyImage(d.img));
    setSel(null);
    replace(prev);
  };
  const repeat = () => {
    const next = d.redo.pop();
    if (next === undefined) return;
    d.undo.push(R.copyImage(d.img));
    setSel(null);
    replace(next);
  };

  const copy = () => {
    const s = selRef.current;
    if (s === null) return;
    clipboard = {
      img: R.copyImage(s.img),
      mask: s.mask === null ? null : s.mask.slice(),
    };
    bump();
  };
  const clearSel = () => {
    const s = selRef.current;
    if (s === null) return;
    lift(s, false);
    setSel(null);
    bump();
  };
  const paste = () => {
    if (clipboard === null) return;
    settle();
    setToolState("select");
    const k = live.current.zoom;
    const x = Math.max(0, Math.floor((sx - MARGIN) / k));
    const y = Math.max(0, Math.floor((sy - MARGIN) / k));
    pushUndo();
    setSel({
      x,
      y,
      img: R.copyImage(clipboard.img),
      mask: clipboard.mask,
      floating: true,
      orig: null,
    });
    bump();
  };
  const selectAll = () => {
    settle();
    setToolState("select");
    makeSel(0, 0, d.img.width, d.img.height, null);
  };

  /** Runs an image operation on the selection if there is one, else on the whole picture. */
  const transform = (f: (img: Img) => Img) => {
    commitText();
    finishShapes();
    const s = selRef.current;
    if (s !== null) {
      lift(s, false);
      s.img = f(s.img);
      s.mask = null;
      s.orig = null;
      setSel(s);
    } else {
      pushUndo();
      replace(f(d.img));
    }
    bump();
  };

  const invertColors = () =>
    transform((img) => {
      const out = R.copyImage(img);
      R.invert(out);
      return out;
    });

  const flipRotate = (op: FlipRotate) =>
    transform((img) =>
      op === "h" ? R.flipH(img) : op === "v" ? R.flipV(img) : R.rotate(img, op),
    );

  const clearImage = () => {
    settle();
    pushUndo();
    d.img.pixels.fill(opaque(live.current.bg));
    showAll();
    bump();
  };

  const setWallpaper = (tile: boolean) => {
    settle();
    setTheme({
      ...theme,
      wallpaper: {
        name,
        colors: theme.wallpaper.colors,
        image: R.copyImage(d.img),
        tile,
      },
    });
    log("paint", `wallpaper ${tile ? "tiled" : "centered"}`);
  };

  const exit = () => confirmDiscard(() => wm.close(id));
  const toggle = (k: keyof typeof show) =>
    setShow((s) => ({ ...s, [k]: !s[k] }));
  const noPrinter = () =>
    setMessage({
      title: "Paint",
      icon: "info",
      text: "There is no printer installed.\nTo install one, TypeScriptOS would first need a printer driver.",
      buttons: [{ label: "OK", onClick: () => {} }],
    });

  const hasSel = sel !== null;
  const MENUS: Menu[] = [
    {
      name: "&File",
      testID: "paint-menu-file",
      items: [
        {
          label: "&New",
          shortcut: "Ctrl+N",
          onClick: newPicture,
          help: "Creates a new document.",
          testID: "paint-new",
        },
        {
          label: "&Open...",
          shortcut: "Ctrl+O",
          onClick: () => setDialog({ kind: "open" }),
          help: "Opens an existing document.",
        },
        {
          label: "&Save",
          shortcut: "Ctrl+S",
          onClick: () =>
            d.path === null ? setDialog({ kind: "save" }) : savePicture(d.path),
          help: "Saves the active document.",
        },
        {
          label: "Save &As...",
          onClick: () => setDialog({ kind: "save" }),
          help: "Saves the active document with a new name.",
          testID: "paint-saveas",
        },
        { separator: true, label: "" },
        {
          label: "Print Pre&view",
          onClick: noPrinter,
          help: "Displays full pages.",
        },
        {
          label: "Page Se&tup...",
          onClick: noPrinter,
          help: "Changes the page layout.",
        },
        {
          label: "&Print...",
          shortcut: "Ctrl+P",
          onClick: noPrinter,
          help: "Prints the active document and sets printing options.",
        },
        { separator: true, label: "" },
        {
          label: "S&end...",
          disabled: true,
          help: "Sends a picture by using electronic mail.",
        },
        { separator: true, label: "" },
        {
          label: "Set As Wa&llpaper (Tiled)",
          onClick: () => setWallpaper(true),
          help: "Tiles this bitmap as the desktop wallpaper.",
          testID: "paint-wallpaper-tiled",
        },
        {
          label: "Set As Wallpaper (Ce&ntered)",
          onClick: () => setWallpaper(false),
          help: "Centers this bitmap as the desktop wallpaper.",
          testID: "paint-wallpaper-centered",
        },
        { separator: true, label: "" },
        {
          label: "E&xit",
          shortcut: "Alt+F4",
          onClick: exit,
          help: "Quits Paint.",
          testID: "paint-exit",
        },
      ],
    },
    {
      name: "&Edit",
      testID: "paint-menu-edit",
      items: [
        {
          label: "&Undo",
          shortcut: "Ctrl+Z",
          onClick: undo,
          disabled: d.undo.length === 0 && textBox === null,
          help: "Undoes the last action.",
          testID: "paint-undo",
        },
        {
          label: "&Repeat",
          shortcut: "F4",
          onClick: repeat,
          disabled: d.redo.length === 0,
          help: "Redoes the previously undone action.",
        },
        { separator: true, label: "" },
        {
          label: "Cu&t",
          shortcut: "Ctrl+X",
          onClick: () => (copy(), clearSel()),
          disabled: !hasSel,
          help: "Cuts the selection and puts it on the Clipboard.",
        },
        {
          label: "&Copy",
          shortcut: "Ctrl+C",
          onClick: copy,
          disabled: !hasSel,
          help: "Copies the selection and puts it on the Clipboard.",
          testID: "paint-copy",
        },
        {
          label: "&Paste",
          shortcut: "Ctrl+V",
          onClick: paste,
          disabled: clipboard === null,
          help: "Inserts the contents of the Clipboard.",
          testID: "paint-paste",
        },
        {
          label: "C&lear Selection",
          shortcut: "Del",
          onClick: clearSel,
          disabled: !hasSel,
          help: "Deletes the selection.",
        },
        {
          label: "Select &All",
          shortcut: "Ctrl+L",
          onClick: selectAll,
          help: "Selects everything.",
          testID: "paint-selectall",
        },
        { separator: true, label: "" },
        {
          label: "C&opy To...",
          disabled: true,
          help: "Copies the selection to a file.",
        },
        {
          label: "Paste &From...",
          disabled: true,
          help: "Pastes a file into the selection.",
        },
      ],
    },
    {
      name: "&View",
      testID: "paint-menu-view",
      items: [
        {
          label: "&Tool Box",
          shortcut: "Ctrl+T",
          checked: show.tools,
          onClick: () => toggle("tools"),
          help: "Shows or hides the tool box.",
        },
        {
          label: "&Color Box",
          shortcut: "Ctrl+A",
          checked: show.colors,
          onClick: () => toggle("colors"),
          help: "Shows or hides the color box.",
        },
        {
          label: "&Status Bar",
          checked: show.status,
          onClick: () => toggle("status"),
          help: "Shows or hides the status bar.",
        },
        {
          label: "T&ext Toolbar",
          checked: show.text,
          disabled: tool !== "text",
          onClick: () => toggle("text"),
          help: "Shows or hides the text toolbar.",
        },
        { separator: true, label: "" },
        {
          label: "&Zoom",
          help: "Zooms the picture.",
          testID: "paint-zoom",
          submenu: [
            {
              label: "&Normal Size",
              shortcut: "Ctrl+PgUp",
              onClick: () => setZoom(1),
              disabled: zoom === 1,
              help: "Zooms the picture to 100%.",
              testID: "paint-zoom-normal",
            },
            {
              label: "&Large Size",
              shortcut: "Ctrl+PgDn",
              onClick: () => setZoom(4),
              disabled: zoom === 4,
              help: "Zooms the picture to 400%.",
              testID: "paint-zoom-large",
            },
            {
              label: "C&ustom...",
              onClick: () => setDialog({ kind: "zoom" }),
              help: "Zooms the picture.",
            },
            { separator: true, label: "" },
            {
              label: "Show &Grid",
              shortcut: "Ctrl+G",
              checked: show.grid,
              disabled: zoom < 4,
              onClick: () => toggle("grid"),
              help: "Shows or hides the grid.",
              testID: "paint-grid",
            },
            {
              label: "Show T&humbnail",
              checked: show.thumb,
              disabled: zoom === 1,
              onClick: () => toggle("thumb"),
              help: "Shows or hides the thumbnail view of the picture.",
            },
          ],
        },
        {
          label: "&View Bitmap",
          shortcut: "Ctrl+F",
          onClick: () => (settle(), setViewBitmap(true)),
          help: "Displays the entire picture.",
        },
      ],
    },
    {
      name: "&Image",
      testID: "paint-menu-image",
      items: [
        {
          label: "&Flip/Rotate...",
          shortcut: "Ctrl+R",
          onClick: () => setDialog({ kind: "flip" }),
          help: "Flips or rotates the picture or a selection.",
          testID: "paint-fliprotate-item",
        },
        {
          label: "&Stretch/Skew...",
          shortcut: "Ctrl+W",
          onClick: () => setDialog({ kind: "stretch" }),
          help: "Stretches or skews the picture or a selection.",
        },
        {
          label: "&Invert Colors",
          shortcut: "Ctrl+I",
          onClick: invertColors,
          help: "Inverts the colors of the picture or a selection.",
          testID: "paint-invert",
        },
        {
          label: "&Attributes...",
          shortcut: "Ctrl+E",
          onClick: () => setDialog({ kind: "attributes" }),
          help: "Changes the attributes of the picture.",
          testID: "paint-attributes-item",
        },
        {
          label: "&Clear Image",
          shortcut: "Ctrl+Shft+N",
          onClick: clearImage,
          help: "Clears the picture or selection.",
        },
      ],
    },
    {
      name: "&Options",
      testID: "paint-menu-options",
      items: [
        {
          label: "&Edit Colors...",
          onClick: () =>
            setDialog({ kind: "colors", arg: palette.indexOf(fg) }),
          help: "Creates a new color.",
        },
        {
          label: "&Get Colors...",
          disabled: true,
          help: "Uses a previously saved palette of colors.",
        },
        {
          label: "&Save Colors...",
          disabled: true,
          help: "Saves the current palette of colors to a file.",
        },
        {
          label: "&Draw Opaque",
          checked: !opts.transparent,
          onClick: () => setOpts({ ...opts, transparent: !opts.transparent }),
          help: "Makes the current selection either opaque or transparent.",
        },
      ],
    },
    {
      name: "&Help",
      testID: "paint-menu-help",
      items: [
        {
          label: "&Help Topics",
          onClick: () =>
            setMessage({
              title: "Paint Help",
              icon: "info",
              text: "Pick a tool on the left and draw on the white canvas.\nLeft button: the foreground color. Right button: the background color.\nDouble-click a color in the color box to change it.\nDrag the small squares at the canvas's edges to resize it.",
              buttons: [{ label: "OK", onClick: () => {} }],
            }),
          help: "Displays Help topics.",
        },
        { separator: true, label: "" },
        {
          label: "&About Paint",
          onClick: () => setDialog({ kind: "about" }),
          help: "Displays program information, version number, and copyright.",
          testID: "paint-about-item",
        },
      ],
    },
  ];
  const openMenu = MENUS.find((m) => m.name === menu);

  const onKeyDown = (e: KeyEvent) => {
    if (viewBitmap) {
      setViewBitmap(false);
      return e.stopPropagation();
    }
    const tb = textRef.current;
    if (tb !== null && !e.ctrlKey && !e.altKey) {
      if (e.key.length === 1 || e.key === "Backspace" || e.key === "Enter") {
        e.stopPropagation();
        const next =
          e.key === "Backspace"
            ? tb.text.slice(0, -1)
            : tb.text + (e.key === "Enter" ? "\n" : e.key);
        setTextBox({ ...tb, text: next });
        return;
      }
    }
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (e.altKey && key.length === 1) {
      const m = MENUS.find((x) => accessKey(x.name) === key);
      if (m !== undefined) {
        setMenu(m.name);
        return e.stopPropagation();
      }
    }
    const run = (f: () => void) => {
      e.stopPropagation();
      f();
    };
    if (key === "Escape") {
      if (menu !== null) return run(() => setMenu(null));
      return run(() => {
        const g = gesture.current;
        if (g.kind === "shape") {
          d.img.pixels.set(g.backup.pixels);
          showAll();
          gesture.current = { kind: "none" };
        }
        if (textRef.current !== null) setTextBox(null);
        if (poly.current !== null) finishPolygon();
        curve.current = null;
        dropSel();
      });
    }
    if (key === "Delete") return run(clearSel);
    if (key === "F4" && !e.altKey) return run(repeat);
    if (!e.ctrlKey) return;
    const shortcuts: Record<string, () => void> = {
      n: e.shiftKey ? clearImage : newPicture,
      o: () => setDialog({ kind: "open" }),
      s: () =>
        d.path === null ? setDialog({ kind: "save" }) : savePicture(d.path),
      p: noPrinter,
      z: undo,
      x: () => (copy(), clearSel()),
      c: copy,
      v: paste,
      l: selectAll,
      t: () => toggle("tools"),
      a: () => toggle("colors"),
      r: () => setDialog({ kind: "flip" }),
      w: () => setDialog({ kind: "stretch" }),
      i: invertColors,
      e: () => setDialog({ kind: "attributes" }),
      g: () => zoom >= 4 && toggle("grid"),
      f: () => (settle(), setViewBitmap(true)),
      PageUp: () => setZoom(1),
      PageDown: () => setZoom(4),
    };
    const f = shortcuts[key];
    if (f !== undefined) run(f);
  };

  // ---- What the canvas shows ----

  const selLook = useMemo(
    () => (sel === null ? null : selectionLook(sel, opts.transparent, bg)),
    [sel, opts.transparent, bg],
  );
  const textLook = useMemo(
    () =>
      textBox === null
        ? null
        : renderText(textBox, textStyle, fg, bg, !opts.transparent),
    [textBox, textStyle, fg, bg, opts.transparent],
  );
  const grid = useMemo(() => {
    if (zoom < 4) return null;
    const g = {
      pixels: new Uint32Array(zoom * zoom),
      width: zoom,
      height: zoom,
    };
    for (let i = 0; i < zoom; i++) {
      g.pixels[i] = opaque(SHADOW);
      g.pixels[i * zoom] = opaque(SHADOW);
    }
    return g;
  }, [zoom]);

  const ox = MARGIN - sx;
  const oy = MARGIN - sy;
  const handle = (x: number, y: number, key: string) => (
    <View
      key={key}
      style={{
        position: "absolute",
        left: x,
        top: y,
        width: 3,
        height: 3,
        backgroundColor: 0x000080,
      }}
    />
  );

  const canvas = (
    <View
      style={{ flexGrow: 1, bevel: "sunken" }}
      onLayout={(r) =>
        setFrame((f) =>
          f.w === r.w - 4 && f.h === r.h - 4 ? f : { w: r.w - 4, h: r.h - 4 },
        )
      }
    >
      <View
        testID="paint-canvas"
        style={{
          position: "absolute",
          left: 2,
          top: 2,
          width: viewW,
          height: viewH,
          backgroundColor: SHADOW,
        }}
        cursor={paintCursor(cursor)}
        onMouseDown={onDown}
        onMouseMove={onMove}
        onMouseUp={onUp}
        onMouseLeave={() => {
          hoverSet(null);
          status_((s) => s.pos(""));
        }}
        onDoubleClick={() => {
          if (poly.current !== null) finishPolygon();
        }}
        onWheel={(e) =>
          setScroll({ x: sx, y: clampInt(sy + e.deltaY, 0, maxY) })
        }
      >
        <View
          ref={(b) => void (canvasBox.current = b)}
          image={d.img}
          imageScale={zoom}
          style={{
            position: "absolute",
            left: ox,
            top: oy,
            width: W * zoom,
            height: H * zoom,
          }}
        />
        {show.grid && grid !== null ? (
          <View
            imageTile
            image={grid}
            style={{
              position: "absolute",
              left: ox,
              top: oy,
              width: W * zoom,
              height: H * zoom,
            }}
          />
        ) : null}
        {handle(ox + W * zoom, oy + ((H * zoom) >> 1) - 1, "e")}
        {handle(ox + ((W * zoom) >> 1) - 1, oy + H * zoom, "s")}
        {handle(ox + W * zoom, oy + H * zoom, "se")}
        {sel !== null && selLook !== null ? (
          <>
            <View
              testID="paint-selection"
              image={selLook}
              imageScale={zoom}
              style={{
                position: "absolute",
                left: ox + sel.x * zoom,
                top: oy + sel.y * zoom,
                width: sel.img.width * zoom,
                height: sel.img.height * zoom,
              }}
            />
            <Dotted
              x={ox + sel.x * zoom - 1}
              y={oy + sel.y * zoom - 1}
              w={sel.img.width * zoom + 2}
              h={sel.img.height * zoom + 2}
            />
            {(() => {
              const x0 = ox + sel.x * zoom - 3;
              const y0 = oy + sel.y * zoom - 3;
              const x1 = ox + (sel.x + sel.img.width) * zoom;
              const y1 = oy + (sel.y + sel.img.height) * zoom;
              const xm = (x0 + x1 + 1) >> 1;
              const ym = (y0 + y1 + 1) >> 1;
              return [
                handle(x0, y0, "nw"),
                handle(xm, y0, "n"),
                handle(x1, y0, "ne"),
                handle(x0, ym, "w"),
                handle(x1, ym, "e2"),
                handle(x0, y1, "sw"),
                handle(xm, y1, "s2"),
                handle(x1, y1, "se2"),
              ];
            })()}
          </>
        ) : null}
        {textBox !== null && textLook !== null ? (
          <>
            <View
              testID="paint-textbox"
              image={textLook}
              imageScale={zoom}
              style={{
                position: "absolute",
                left: ox + textBox.x * zoom,
                top: oy + textBox.y * zoom,
                width: textBox.w * zoom,
                height: textBox.h * zoom,
              }}
            />
            <Dotted
              x={ox + textBox.x * zoom - 1}
              y={oy + textBox.y * zoom - 1}
              w={textBox.w * zoom + 2}
              h={textBox.h * zoom + 2}
            />
          </>
        ) : null}
        {preview !== null ? (
          <Dotted
            x={ox + preview.x * zoom}
            y={oy + preview.y * zoom}
            w={Math.max(1, preview.w * zoom)}
            h={Math.max(1, preview.h * zoom)}
          />
        ) : null}
        <Hover api={hover} />
      </View>
      {showV ? (
        <View
          style={{
            position: "absolute",
            left: 2 + viewW,
            top: 2,
            width: 16,
            height: viewH,
          }}
        >
          <ScrollBar
            vertical
            length={viewH}
            view={viewH}
            content={contentH}
            pos={sy}
            line={Math.max(8, viewH >> 4)}
            onScroll={(y) => setScroll((s) => ({ x: s.x, y }))}
            testID="paint-vscroll"
          />
        </View>
      ) : null}
      {showH ? (
        <View
          style={{
            position: "absolute",
            left: 2,
            top: 2 + viewH,
            width: viewW,
            height: 16,
          }}
        >
          <ScrollBar
            vertical={false}
            length={viewW}
            view={viewW}
            content={contentW}
            pos={sx}
            line={Math.max(8, viewW >> 4)}
            onScroll={(x) => setScroll((s) => ({ x, y: s.y }))}
            testID="paint-hscroll"
          />
        </View>
      ) : null}
      {showH && showV ? (
        <View
          style={{
            position: "absolute",
            left: 2 + viewW,
            top: 2 + viewH,
            width: 16,
            height: 16,
            backgroundColor: FACE,
          }}
        />
      ) : null}
    </View>
  );

  const fontsBar =
    tool === "text" && show.text ? (
      <FontsBar
        style={textStyle}
        set={setTextStyle}
        onClose={() => setShow((s) => ({ ...s, text: false }))}
      />
    ) : null;

  const thumbnail =
    show.thumb && zoom > 1 ? (
      <View
        style={{
          position: "absolute",
          right: 24,
          top: 40,
          width: 140,
          height: 120,
          backgroundColor: FACE,
          bevel: "window",
          padding: 1,
        }}
      >
        <TitleBar
          title=""
          onClose={() => setShow((s) => ({ ...s, thumb: false }))}
        />
        <View style={{ flexGrow: 1, backgroundColor: SHADOW, margin: 1 }}>
          <View
            ref={(b) => void (thumbBox.current = b)}
            image={d.img}
            style={{
              position: "absolute",
              left: -Math.floor(Math.max(0, sx - MARGIN) / zoom),
              top: -Math.floor(Math.max(0, sy - MARGIN) / zoom),
              width: W,
              height: H,
            }}
          />
        </View>
      </View>
    ) : null;

  let dlg: ReactNode = null;
  const close = () => setDialog(null);
  if (dialog !== null) {
    const k = dialog.kind;
    if (k === "attributes")
      dlg = (
        <AttributesDialog
          area={area}
          width={d.img.width}
          height={d.img.height}
          mono={d.mono}
          onClose={close}
          onOk={(w, h, mono) => {
            settle();
            pushUndo();
            const next =
              w === d.img.width && h === d.img.height
                ? R.copyImage(d.img)
                : R.resize(d.img, w, h, WHITE);
            if (mono && !d.mono) R.blackAndWhite(next);
            d.mono = mono;
            replace(next);
            if (mono) {
              setPalette(PALETTE.map((_, i) => (i < 14 ? BLACK : WHITE)));
              setFg(BLACK);
              setBg(WHITE);
            } else setPalette(PALETTE);
          }}
        />
      );
    else if (k === "flip")
      dlg = <FlipRotateDialog area={area} onClose={close} onOk={flipRotate} />;
    else if (k === "stretch")
      dlg = (
        <StretchSkewDialog
          area={area}
          onClose={close}
          onOk={(px, py, kx, ky) =>
            transform((img) => {
              let out =
                px !== 100 || py !== 100
                  ? R.stretch(
                      img,
                      (img.width * px) / 100,
                      (img.height * py) / 100,
                    )
                  : img;
              if (kx || ky) out = R.skew(out, kx, ky, live.current.bg);
              return out === img ? R.copyImage(img) : out;
            })
          }
        />
      );
    else if (k === "zoom")
      dlg = (
        <ZoomDialog
          area={area}
          zoom={zoom}
          onClose={close}
          onOk={(z) => setZoom(z)}
        />
      );
    else if (k === "colors") {
      const i = dialog.arg !== undefined && dialog.arg >= 0 ? dialog.arg : -1;
      dlg = (
        <EditColorsDialog
          area={area}
          color={i >= 0 ? palette[i] : fg}
          onClose={close}
          onOk={(c) => {
            if (i >= 0) setPalette(palette.map((v, j) => (j === i ? c : v)));
            setFg(c);
          }}
        />
      );
    } else if (k === "open")
      dlg = (
        <FileDialog
          mode="open"
          folder={d.path === null ? homeFolder() : dirname(d.path)}
          filters={OPENED}
          testID="paint-filedlg"
          onClose={close}
          onOk={(path) => (close(), confirmDiscard(() => openPicture(path)))}
        />
      );
    else if (k === "save")
      dlg = (
        <FileDialog
          mode="save"
          folder={d.path === null ? homeFolder() : dirname(d.path)}
          name={
            d.path === null
              ? "untitled.bmp"
              : `${basename(d.path).replace(/\.[^.]*$/, "")}.bmp`
          }
          filters={SAVED}
          testID="paint-filedlg"
          onClose={() => {
            pendingAfterSave.current = null;
            close();
          }}
          onOk={(n) => {
            close();
            savePicture(n);
          }}
        />
      );
    else if (k === "about") dlg = <AboutDialog area={area} onClose={close} />;
  }

  return (
    <View
      testID="paint"
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        color: BLACK,
        fontFamily: "pixel",
        fontSize: FONT,
      }}
      onKeyDown={onKeyDown}
    >
      <MenuBar
        menus={MENUS}
        open={menu}
        setOpen={setMenu}
        onPlace={(name, x) =>
          setMenuX((m) => (m[name] === x ? m : { ...m, [name]: x }))
        }
      />
      <View style={{ height: 2, flexShrink: 0 }}>
        <View style={{ height: 1, backgroundColor: SHADOW }} />
        <View style={{ height: 1, backgroundColor: WHITE }} />
      </View>
      <View style={{ flexDirection: "row", flexGrow: 1, flexShrink: 1 }}>
        {show.tools ? (
          <ToolBox tool={tool} setTool={setTool} onHelp={help}>
            <OptionBox
              tool={tool}
              o={opts}
              set={setOpts}
              zoom={zoom}
              setZoom={(z: number) => setZoom(z)}
            />
          </ToolBox>
        ) : null}
        <View style={{ flexGrow: 1, flexShrink: 1, flexDirection: "column" }}>
          {canvas}
        </View>
      </View>
      {show.colors ? (
        <ColorBox
          fg={fg}
          bg={bg}
          palette={palette}
          onHelp={help}
          pick={(c, which) => (which === "fg" ? setFg(c) : setBg(c))}
          edit={(i) => setDialog({ kind: "colors", arg: i })}
        />
      ) : null}
      {show.status ? <StatusBar api={status} /> : null}
      {fontsBar}
      {thumbnail}
      {viewBitmap ? (
        <View
          testID="paint-viewbitmap"
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
            backgroundColor: BLACK,
          }}
          onMouseDown={(e) => (e.stopPropagation(), setViewBitmap(false))}
        >
          <View image={d.img} style={{ width: W, height: H }} />
        </View>
      ) : null}
      {openMenu !== undefined ? (
        <MenuPopup
          menu={openMenu}
          x={menuX[openMenu.name] ?? 0}
          onClose={() => setMenu(null)}
          onHelp={help}
        />
      ) : null}
      {dlg}
      {message !== null ? (
        <MessageBox
          spec={message}
          area={area}
          onClose={() => setMessage(null)}
        />
      ) : null}
    </View>
  );
}

// ---- The Fonts toolbar ----

function FontsBar({
  style,
  set,
  onClose,
}: {
  style: TextStyle;
  set: (s: TextStyle) => void;
  onClose: () => void;
}) {
  const [open, setOpen] = useState<"font" | "size" | null>(null);
  const [at, setAt] = useState({ x: 90, y: 30 });
  const [drag, setDrag] = useState({ x: 0, y: 0 });
  const name = (FONTS.find((f) => f[1] === style.family) ?? FONTS[0])[0];
  const combo = (label: string, w: number, which: "font" | "size") => (
    <View style={{ width: w }}>
      <View
        style={{
          height: 21,
          bevel: "sunken",
          backgroundColor: WHITE,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 3,
        }}
        onMouseDown={(e) => (
          e.stopPropagation(),
          setOpen(open === which ? null : which)
        )}
      >
        <Text
          numberOfLines={1}
          style={{ fontSize: FONT, flexGrow: 1, flexShrink: 1 }}
        >
          {label}
        </Text>
        <View
          style={{
            width: 16,
            height: 17,
            backgroundColor: FACE,
            bevel: "window",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Pixels img={DOWN} />
        </View>
      </View>
    </View>
  );
  const list = (
    left: number,
    w: number,
    items: string[],
    pick: (i: number) => void,
  ) => (
    <View
      style={{
        position: "absolute",
        left,
        top: 44,
        width: w,
        backgroundColor: WHITE,
        borderWidth: 1,
        borderColor: BLACK,
      }}
    >
      {items.map((it, i) => (
        <View
          key={it}
          style={{ height: 14, paddingLeft: 2 }}
          onMouseDown={(e) => (e.stopPropagation(), pick(i), setOpen(null))}
        >
          <Text style={{ fontSize: FONT }}>{it}</Text>
        </View>
      ))}
    </View>
  );
  const toggleBtn = (
    label: string,
    on: boolean,
    k: "bold" | "italic" | "underline",
  ) => (
    <View
      style={{
        width: 23,
        height: 22,
        alignItems: "center",
        justifyContent: "center",
        bevel: on ? "pressed" : "raised",
        ...(on
          ? { dither: [WHITE, FACE] as [number, number] }
          : { backgroundColor: FACE }),
      }}
      onMouseDown={(e) => (e.stopPropagation(), set({ ...style, [k]: !on }))}
    >
      <Text
        style={{
          fontSize: FONT,
          fontWeight: k === "bold" ? "bold" : "normal",
          fontStyle: k === "italic" ? "italic" : "normal",
        }}
      >
        {label}
      </Text>
    </View>
  );
  const listH =
    open === "font"
      ? FONTS.length * 14 + 2
      : open === "size"
        ? SIZES.length * 14 + 2
        : 0;
  return (
    <View
      testID="paint-fonts"
      style={{
        position: "absolute",
        left: at.x + drag.x,
        top: at.y + drag.y,
        width: 330,
        height: 50 + listH,
        backgroundColor: undefined,
      }}
    >
      <View
        style={{
          height: 50,
          backgroundColor: FACE,
          bevel: "window",
          padding: 1,
        }}
      >
        <TitleBar
          title="Fonts"
          onClose={onClose}
          onDrag={(dx, dy, done) => {
            if (done) {
              setAt((p) => ({ x: p.x + dx, y: p.y + dy }));
              setDrag({ x: 0, y: 0 });
            } else setDrag({ x: dx, y: dy });
          }}
        />
        <View
          style={{
            flexDirection: "row",
            gap: 4,
            padding: 3,
            alignItems: "center",
          }}
        >
          {combo(name, 160, "font")}
          {combo(String(style.size), 50, "size")}
          {toggleBtn("B", style.bold, "bold")}
          {toggleBtn("I", style.italic, "italic")}
          {toggleBtn("U", style.underline, "underline")}
        </View>
      </View>
      {open === "font"
        ? list(
            4,
            160,
            FONTS.map((f) => f[0]),
            (i) => set({ ...style, family: FONTS[i][1] }),
          )
        : null}
      {open === "size"
        ? list(168, 50, SIZES.map(String), (i) =>
            set({ ...style, size: SIZES[i] }),
          )
        : null}
    </View>
  );
}

const DOWN = (() => {
  const rows = ["kkkkkkk", ".kkkkk.", "..kkk..", "...k..."];
  const img = { pixels: new Uint32Array(28), width: 7, height: 4 };
  rows.forEach((r, y) => {
    for (let x = 0; x < 7; x++)
      if (r[x] === "k") img.pixels[y * 7 + x] = 0xff000000;
  });
  return img;
})();

export const TOOL_TITLES = TOOL_NAMES;
