// A page in IE's window: laid out at the window's width (again when its
// pictures come in), the part scrolled to painted into one surface, the
// links under the pointer turning it into IE's hand and putting their
// address in the status bar. Its forms work: text typed in the fields
// (the caret blinking), boxes ticked, a list's options dropped down, and
// the form sent by its buttons or Enter.
import { gcStats } from "jsos:intrinsics";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { font, newSurface, textWidth } from "@/fb";
import type { Surface } from "@/fb";
import { View, redraw } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import {
  clearInterval,
  clearTimeout,
  setInterval,
  setTimeout,
} from "@/globals";
import { metrics } from "@/text";
import { paintCursor } from "@/shell/apps/paint/art";
import { shapeCursor } from "@/shell/cursors";
import { FONT } from "@/shell/apps/paint/widgets";
import { HAND } from "@/shell/apps/ie/art";
import {
  fieldType,
  formStateOf,
  isSubmit,
  isTextField,
  optionsOf,
} from "./form";
import type { FormState, Submission } from "./form";
import { layoutPage, textOf } from "./layout";
import type { FieldBox, ImageSize, Laid, LinkBox } from "./layout";
import { Download, Stopped, loadPicture, resolveRef } from "./load";
import type { HtmlDoc } from "./load";
import { paintPage, scaleTo } from "./paint";
import { PERF, note, now, round } from "./perf";
import type { Dropped } from "./paint";
import { attr } from "./style";
import type { Element } from "./style";

/** How many pictures come at once. */
const AT_ONCE = 3;

/** A window's pictures: got from the Web as pages want them, a few at a time. */
export class Pictures {
  private got = new Map<string, Surface | "error" | "loading">();
  private queue: string[] = [];
  private running = new Set<string>();
  private dl = new Download();
  private timer: number | null = null;
  /** Told (now and then, not for every picture) that pictures came. */
  onChange: (() => void) | null = null;

  size(src: string): ImageSize {
    const g = this.got.get(src);
    if (g === undefined || g === "loading") return null;
    if (g === "error") return "error";
    return { w: g.width, h: g.height };
  }

  /** Picture `src` at w x h (w < 0: as it is). */
  picture(src: string, w: number, h: number): Surface | "error" | null {
    const g = this.got.get(src);
    if (g === "error") return "error";
    if (g === undefined || g === "loading") return null;
    return w < 0 ? g : scaleTo(src, g, w, h);
  }

  /** Starts getting the ones of `srcs` not yet got. */
  want(srcs: string[]): void {
    let added = false;
    for (const s of srcs)
      if (!this.got.has(s)) {
        this.got.set(s, "loading");
        this.queue.push(s);
        added = true;
      }
    this.pump();
    // The status bar counts them.
    if (added) this.changed();
  }

  /** The pictures still to come, and the one coming. */
  remaining(): { count: number; current: string | null } {
    const current = this.running.values().next();
    return {
      count: this.queue.length + this.running.size,
      current: current.done ? null : current.value,
    };
  }

  /** Stop (the Stop button, or another page): what didn't come is got again when wanted again. */
  stop(): void {
    this.dl.stop();
    this.dl = new Download();
    for (const s of [...this.queue, ...this.running]) this.got.delete(s);
    this.queue = [];
    this.running.clear();
    this.changed();
  }

  private pump(): void {
    while (this.running.size < AT_ONCE && this.queue.length > 0) {
      const src = this.queue.shift() as string;
      const dl = this.dl;
      this.running.add(src);
      loadPicture(src, dl)
        .then((s) => {
          if (dl === this.dl) this.got.set(src, s);
        })
        .catch((e: unknown) => {
          if (dl === this.dl && !(e instanceof Stopped))
            this.got.set(src, "error");
        })
        .finally(() => {
          if (dl !== this.dl) return;
          this.running.delete(src);
          this.changed();
          this.pump();
        });
    }
  }

  private changed(): void {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.onChange?.();
    }, 200);
  }

  dispose(): void {
    this.dl.stop();
    if (this.timer !== null) clearTimeout(this.timer);
    this.onChange = null;
  }
}

type Props = {
  doc: HtmlDoc;
  /** The fragment to scroll to (once laid out). */
  anchor: string | null;
  width: number;
  height: number;
  scroll: number;
  zoom: number;
  pictures: Pictures;
  /** Bumped when pictures come in. */
  version: number;
  onHeight: (h: number) => void;
  onScrollTo: (y: number) => void;
  onNavigate: (url: string) => void;
  /** A form sent. */
  onSubmit: (s: Submission) => void;
  onHover: (url: string | null) => void;
  /** Gets how to take the caret out of the page's fields (a press elsewhere in the window). */
  blurRef: { current: () => void };
  /** The right button let go over the page: on a link (its address), or not (null). */
  onContextMenu: (e: PointerEvent, href: string | null) => void;
  /** A link dragged, and let go at screen point (x, y). */
  onDragLink: (href: string, x: number, y: number) => void;
  /** Whether a link can be dropped at screen point (x, y). */
  canDrop: (x: number, y: number) => boolean;
};

/** How far the pointer goes before a press is a drag (Windows' SM_CXDRAG). */
const DRAG = 2;

const PIXEL = font("pixel", false, false);
const IBEAM = paintCursor("ibeam");
const NO_DROP = shapeCursor(14);
/** A field's font (the controls' own unless CSS gave it one). */
type Face = { font: number; size: number };
const NATIVE: Face = { font: PIXEL, size: FONT };
const faceOf = (f: FieldBox | undefined): Face =>
  f !== undefined && f.t === "control" ? f.look : NATIVE;
const tw = (s: string, face: Face = NATIVE) =>
  textWidth(s, face.size, face.font);
const lineH = (face: Face = NATIVE) => metrics(face.font, face.size).lineHeight;
/** The most rows a dropped list shows (more scroll). */
const DROP_ROWS = 11;

/** The character of `s` nearest `x` pixels along. */
function indexAt(s: string, x: number, face: Face): number {
  let best = 0;
  for (let i = 1; i <= s.length; i++)
    if (
      Math.abs(tw(s.slice(0, i), face) - x) <
      Math.abs(tw(s.slice(0, best), face) - x)
    )
      best = i;
  return best;
}

/** Where a text field's text starts (as ./paint scrolls it, for the caret to show). */
function startOf(s: string, caret: number, room: number, face: Face): number {
  let start = 0;
  while (start < caret && tw(s.slice(start, caret), face) > room) start++;
  return start;
}

/** A text area's caret as a line and column; and back. */
function lineCol(
  v: string,
  caret: number,
): { line: number; col: number; lines: string[] } {
  const lines = v.split("\n");
  let left = caret;
  let line = 0;
  while (line < lines.length - 1 && left > lines[line].length) {
    left -= lines[line].length + 1;
    line++;
  }
  return { line, col: Math.min(left, lines[line].length), lines };
}
const caretOf = (lines: string[], line: number, col: number) =>
  lines.slice(0, line).reduce((n, l) => n + l.length + 1, 0) +
  Math.min(col, lines[line].length);

/** Whether the keys can go to field `f` (Tab stops at it). */
const takesFocus = (f: FieldBox) => attr(f.el, "disabled") === null;

/** A key in a text field; false if it's not one for the field. */
function typeIn(
  form: FormState,
  el: Element,
  e: KeyEvent,
  face: Face,
): boolean {
  const k = e.key;
  const area = el.tagName === "textarea";
  let v = form.value(el);
  let c = Math.min(form.caret, v.length);
  if (e.altKey || (e.ctrlKey && k.length === 1)) return false;
  if (k === "ArrowLeft") c = Math.max(0, c - 1);
  else if (k === "ArrowRight") c = Math.min(v.length, c + 1);
  else if (k === "Home" || k === "End") {
    if (area && !e.ctrlKey) {
      const lc = lineCol(v, c);
      c = caretOf(
        lc.lines,
        lc.line,
        k === "Home" ? 0 : lc.lines[lc.line].length,
      );
    } else c = k === "Home" ? 0 : v.length;
  } else if ((k === "ArrowUp" || k === "ArrowDown") && area) {
    const lc = lineCol(v, c);
    const to = lc.line + (k === "ArrowUp" ? -1 : 1);
    if (to >= 0 && to < lc.lines.length)
      c = caretOf(
        lc.lines,
        to,
        indexAt(
          lc.lines[to],
          tw(lc.lines[lc.line].slice(0, lc.col), face),
          face,
        ),
      );
  } else if (k === "Backspace") {
    if (c > 0) {
      v = v.slice(0, c - 1) + v.slice(c);
      c--;
    }
  } else if (k === "Delete") v = v.slice(0, c) + v.slice(c + 1);
  else if (k === "Enter" && area) {
    v = v.slice(0, c) + "\n" + v.slice(c);
    c++;
  } else if (k.length === 1) {
    v = v.slice(0, c) + k + v.slice(c);
    c++;
  } else return false;
  form.setValue(el, v);
  form.caret = Math.min(c, form.value(el).length);
  return true;
}

export function HtmlView({
  doc,
  anchor,
  width,
  height,
  scroll,
  zoom,
  pictures,
  version,
  onHeight,
  onScrollTo,
  onNavigate,
  onSubmit,
  onHover,
  blurRef,
  onContextMenu,
  onDragLink,
  canDrop,
}: Props) {
  const renderStart = now();
  // Times the event loop was held up (a timer late by more than a quarter second), with the collector's part.
  useEffect(() => {
    if (!PERF) return;
    let last = now();
    let gc = gcStats().pauseMs;
    const t = setInterval(() => {
      const t1 = now();
      const g = gcStats().pauseMs;
      if (t1 - last > 350)
        note(
          `event loop held up ${round(t1 - last - 100)} ms (gc ${round(g - gc)} ms of it)`,
        );
      last = t1;
      gc = g;
    }, 100);
    return () => clearInterval(t);
  }, []);
  const box = useRef<unknown>(null);
  /** A press on a link, which may become a drag of it: where it was, and whether it has. */
  const linkPress = useRef<{
    href: string;
    x: number;
    y: number;
    dragging: boolean;
  } | null>(null);
  /** The last press was a link's drag (its click isn't a click). */
  const dragged = useRef(false);
  const [hot, setHot] = useState<LinkBox | null>(null);
  /** A link's being dragged: whether it can be dropped where the pointer is (null: it isn't being dragged). */
  const [dragging, setDragging] = useState<boolean | null>(null);
  const [overText, setOverText] = useState(false);
  /** Bumped when the fields change (they're kept in `form`, not in React's state). */
  const [tick, setTick] = useState(0);
  const again = () => setTick((t) => t + 1);
  const [blink, setBlink] = useState(true);
  const [dropped, setDropped] = useState<Dropped | null>(null);
  const form = useMemo(() => formStateOf(doc.document), [doc]);
  // Laid out again for another page, width or zoom, or when a picture whose size the layout took comes (not for each picture).
  const last = useRef<{
    doc: HtmlDoc;
    width: number;
    height: number;
    zoom: number;
    laid: Laid;
    sizes: string;
  } | null>(null);
  const sizesOf = (srcs: string[]) =>
    srcs.map((src) => JSON.stringify(pictures.size(src))).join();
  const laid = useMemo(() => {
    const l = last.current;
    if (
      l !== null &&
      l.doc === doc &&
      l.width === width &&
      (l.height === height || !l.laid.byHeight) &&
      l.zoom === zoom &&
      sizesOf(l.laid.sizedBy) === l.sizes
    )
      return l.laid;
    const fresh = layoutPage(
      doc.document,
      doc.sheets,
      Math.max(0, width),
      (ref, base) => resolveRef(base ?? doc.base, ref),
      (src) => pictures.size(src),
      zoom,
      height,
    );
    last.current = {
      doc,
      width,
      height,
      zoom,
      laid: fresh,
      sizes: sizesOf(fresh.sizedBy),
    };
    return fresh;
  }, [doc, width, height, zoom, version]);
  useEffect(() => onHeight(laid.height), [laid.height]);
  useEffect(() => pictures.want(laid.images), [laid]);
  // The fragment, once for each time it's asked for.
  const anchored = useRef<string | null>(null);
  useEffect(() => {
    const key = `${doc.url}#${anchor}`;
    if (anchor === null || anchored.current === key) return;
    const y = laid.anchors.get(decodeURIComponent(anchor.replace(/^#/, "")));
    if (y !== undefined) {
      anchored.current = key;
      onScrollTo(y);
    }
  }, [laid, anchor]);
  // Another page, or the page laid out again: no list stays dropped.
  useEffect(() => setDropped(null), [laid]);
  // A press in the window takes the caret out of the fields, unless it's on
  // the page (its own press handler, heard after the window's, says where it goes).
  const blurring = useRef(false);
  blurRef.current = () => {
    if (form.focus === null && dropped === null) return;
    blurring.current = true;
    void Promise.resolve().then(() => {
      if (!blurring.current) return;
      blurring.current = false;
      form.focus = null;
      setDropped(null);
      again();
    });
  };
  // The caret blinks (shown again at each key).
  const typing = form.focus !== null && isTextField(form.focus);
  useEffect(() => {
    if (!typing) return;
    setBlink(true);
    const t = setInterval(() => setBlink((b) => !b), 530);
    return () => clearInterval(t);
  }, [typing, tick]);
  const surface = useMemo(
    () => newSurface(Math.max(1, width), Math.max(1, height)),
    [width, height],
  );
  const lastLaid = useRef(laid);
  useLayoutEffect(() => {
    const t0 = now();
    paintPage(
      surface,
      laid,
      scroll,
      (src, w, h) => pictures.picture(src, w, h),
      { form, caretOn: blink, dropped },
    );
    const t1 = now();
    if (box.current !== null) redraw(box.current);
    const t2 = now();
    // A frame of the page's that took long enough to notice: render (layout in it, if it was laid out again), paint, redraw.
    if (t2 - renderStart >= 30)
      note(
        `frame ${round(t2 - renderStart)} ms: render ${round(t0 - renderStart)} ms${laid !== lastLaid.current ? " (laid out again)" : ""}, paint ${round(t1 - t0)} ms, redraw ${round(t2 - t1)} ms`,
      );
    lastLaid.current = laid;
  }, [surface, laid, scroll, tick, blink, dropped, version]);

  const linkAt = (x: number, y: number): LinkBox | null => {
    const py = y + scroll;
    for (let i = laid.links.length - 1; i >= 0; i--) {
      const l = laid.links[i];
      if (x >= l.x && x < l.x + l.w && py >= l.y && py < l.y + l.h) return l;
    }
    return null;
  };
  const fieldAt = (x: number, y: number): FieldBox | null => {
    const py = y + scroll;
    for (let i = laid.fields.length - 1; i >= 0; i--) {
      const f = laid.fields[i];
      if (x >= f.x && x < f.x + f.w && py >= f.y && py < f.y + f.h) return f;
    }
    return null;
  };
  /** The dropped list's row at the pointer: -1 off its rows, null off the list. */
  const rowAt = (x: number, y: number): number | null => {
    if (dropped === null) return null;
    const py = y + scroll;
    const h = dropped.shown * dropped.rowH + 2;
    if (
      x < dropped.x ||
      x >= dropped.x + dropped.w ||
      py < dropped.y ||
      py >= dropped.y + h
    )
      return null;
    const r = Math.floor((py - dropped.y - 1) / dropped.rowH);
    return r >= 0 && r < dropped.shown ? dropped.first + r : -1;
  };
  const hover = (l: LinkBox | null) => {
    if (l === hot) return;
    setHot(l);
    onHover(l === null ? null : l.href);
  };

  const submit = (
    el: Element,
    submitter: Element | null,
    at: { x: number; y: number } | null = null,
  ) => {
    const s = form.submission(
      el,
      submitter,
      doc.url,
      (ref) => resolveRef(doc.base, ref),
      at,
    );
    if (s !== null) onSubmit(s);
  };
  /** A button pressed (clicked, or Space or Enter on it). */
  const activate = (
    el: Element,
    at: { x: number; y: number } | null = null,
  ) => {
    const t = fieldType(el);
    if (isSubmit(el)) submit(el, el, at);
    else if (t === "reset" || t === "button-reset") {
      form.reset(el);
      again();
    }
  };
  /** Enter in a text field: its form sent, as by its first submit button. */
  const enter = (el: Element) => {
    const owner = form.ownerOf(el);
    const button =
      form
        .fields()
        .find(
          (f) =>
            form.ownerOf(f) === owner &&
            isSubmit(f) &&
            attr(f, "disabled") === null,
        ) ?? null;
    submit(el, button);
  };
  const focus = (el: Element | null, caret = 0) => {
    form.focus = el;
    form.caret = caret;
    again();
  };
  const drop = (f: FieldBox) => {
    const rows = optionsOf(f.el).map((o) =>
      textOf(o).replace(/\s+/g, " ").trim(),
    );
    if (rows.length === 0) return;
    const rowH = lineH();
    const shown = Math.min(rows.length, DROP_ROWS);
    const h = shown * rowH + 2;
    // Below the list's box, or above it if there's no room below.
    let y = f.y + f.h;
    if (y + h > scroll + height && f.y - h >= scroll) y = f.y - h;
    const chosen = form.chosen(f.el);
    setDropped({
      el: f.el,
      x: f.x,
      y,
      w: f.w,
      rowH,
      rows,
      first: Math.max(0, Math.min(chosen, rows.length - shown)),
      shown,
      hot: chosen,
    });
  };
  /** The dropped list's hot row moved to `r` (scrolled to show it). */
  const moveHot = (r: number) => {
    if (dropped === null) return;
    const hotRow = Math.max(0, Math.min(dropped.rows.length - 1, r));
    let first = dropped.first;
    if (hotRow < first) first = hotRow;
    if (hotRow >= first + dropped.shown) first = hotRow - dropped.shown + 1;
    setDropped({ ...dropped, hot: hotRow, first });
  };
  const pick = (r: number) => {
    if (dropped === null) return;
    form.choose(dropped.el, r);
    form.focus = dropped.el;
    setDropped(null);
    again();
  };

  const onMouseDown = (e: PointerEvent) => {
    blurring.current = false;
    linkPress.current = null;
    dragged.current = false;
    if (e.button !== 0) return;
    const row = rowAt(e.localX, e.localY);
    if (row !== null) return;
    const f = fieldAt(e.localX, e.localY);
    if (dropped !== null) {
      const same = f !== null && f.el === dropped.el;
      setDropped(null);
      if (same) return;
    }
    if (f === null) {
      // A link: followed when the press ends where it began, or dragged.
      const l = linkAt(e.localX, e.localY);
      if (l !== null)
        linkPress.current = { href: l.href, x: e.x, y: e.y, dragging: false };
    }
    if (f === null || !takesFocus(f)) return focus(null);
    const el = f.el;
    const t = fieldType(el);
    if (isTextField(el)) {
      const v = form.shown(el);
      // The text's box, inside the border and padding (as ./paint has it).
      const face = faceOf(f);
      const [it, ir, ib, il] = f.t === "control" ? f.look.inset : [2, 2, 2, 2];
      const lh = lineH(face);
      if (el.tagName === "textarea") {
        const lc = lineCol(form.value(el), form.focus === el ? form.caret : 0);
        const fit = Math.max(1, Math.floor((f.h - it - ib) / lh));
        const top = form.focus === el ? Math.max(0, lc.line - fit + 1) : 0;
        const line = Math.max(
          0,
          Math.min(
            lc.lines.length - 1,
            top + Math.floor((e.localY + scroll - f.y - it) / lh),
          ),
        );
        return focus(
          el,
          caretOf(
            lc.lines,
            line,
            indexAt(lc.lines[line], e.localX - f.x - il, face),
          ),
        );
      }
      const start =
        form.focus === el
          ? startOf(v, Math.min(form.caret, v.length), f.w - il - ir - 1, face)
          : 0;
      return focus(
        el,
        start + indexAt(v.slice(start), e.localX - f.x - il, face),
      );
    }
    if (t === "select") {
      focus(el);
      if (f.t === "control" && f.kind === "select") drop(f);
      return;
    }
    if (t === "checkbox" || t === "radio") {
      form.click(el);
      return focus(el);
    }
    // A button: held down until the press ends.
    form.pressed = el;
    focus(el);
  };
  const onMouseUp = (e: PointerEvent) => {
    const press = linkPress.current;
    linkPress.current = null;
    if (press !== null && press.dragging) {
      dragged.current = true;
      setDragging(null);
      onDragLink(press.href, e.x, e.y);
      return;
    }
    if (e.button === 2) {
      if (
        rowAt(e.localX, e.localY) !== null ||
        fieldAt(e.localX, e.localY) !== null
      )
        return;
      const l = linkAt(e.localX, e.localY);
      onContextMenu(e, l === null ? null : l.href);
      return;
    }
    const row = rowAt(e.localX, e.localY);
    if (row !== null && row >= 0) return pick(row);
    const pressed = form.pressed;
    if (pressed === null) return;
    form.pressed = null;
    again();
    const f = fieldAt(e.localX, e.localY);
    if (f !== null && f.el === pressed)
      activate(
        pressed,
        f.t === "field"
          ? { x: e.localX - f.x, y: e.localY + scroll - f.y }
          : null,
      );
  };
  const onKeyDown = (e: KeyEvent) => {
    const k = e.key;
    const take = () => e.stopPropagation();
    if (dropped !== null) {
      take();
      if (k === "ArrowDown") moveHot(dropped.hot + 1);
      else if (k === "ArrowUp") moveHot(dropped.hot - 1);
      else if (k === "PageDown") moveHot(dropped.hot + dropped.shown);
      else if (k === "PageUp") moveHot(dropped.hot - dropped.shown);
      else if (k === "Home") moveHot(0);
      else if (k === "End") moveHot(dropped.rows.length - 1);
      else if (
        k === "Enter" ||
        k === "F4" ||
        (e.altKey && (k === "ArrowUp" || k === "ArrowDown"))
      )
        pick(dropped.hot);
      else if (k === "Escape") setDropped(null);
      return;
    }
    const el = form.focus;
    if (el === null) return;
    if (k === "Tab") {
      // To the next field (or the one before), in the page's order.
      take();
      const all = laid.fields.filter(takesFocus);
      const i = all.findIndex((f) => f.el === el);
      const next = all[(i + (e.shiftKey ? -1 : 1) + all.length) % all.length];
      if (next !== undefined)
        focus(next.el, isTextField(next.el) ? form.value(next.el).length : 0);
      return;
    }
    const t = fieldType(el);
    if (isTextField(el)) {
      if (k === "Enter" && el.tagName !== "textarea") {
        take();
        return enter(el);
      }
      if (typeIn(form, el, e, faceOf(laid.fields.find((f) => f.el === el)))) {
        take();
        again();
      }
      return;
    }
    if (t === "select") {
      const f = laid.fields.find((b) => b.el === el);
      if (f !== undefined && (k === "F4" || (e.altKey && k === "ArrowDown"))) {
        take();
        return drop(f);
      }
      if (k === "ArrowDown" || k === "ArrowUp" || k === "Home" || k === "End") {
        take();
        const n = optionsOf(el).length;
        form.choose(
          el,
          k === "Home"
            ? 0
            : k === "End"
              ? n - 1
              : form.chosen(el) + (k === "ArrowDown" ? 1 : -1),
        );
        again();
      }
      return;
    }
    if (k === " " || (k === "Enter" && t !== "checkbox" && t !== "radio")) {
      take();
      if (t === "checkbox" || t === "radio") {
        form.click(el);
        again();
      } else activate(el);
    }
  };

  return (
    <View
      ref={box}
      testID="ie-page"
      image={surface}
      cursor={
        dragging !== null
          ? dragging
            ? undefined
            : NO_DROP
          : hot !== null
            ? HAND
            : overText
              ? IBEAM
              : undefined
      }
      style={{ width, height }}
      onMouseMove={(e) => {
        const press = linkPress.current;
        if (press !== null && (e.buttons & 1) !== 0) {
          if (
            !press.dragging &&
            (Math.abs(e.x - press.x) > DRAG || Math.abs(e.y - press.y) > DRAG)
          ) {
            press.dragging = true;
            hover(null);
          }
          if (press.dragging) {
            const ok = canDrop(e.x, e.y);
            if (ok !== dragging) setDragging(ok);
            return;
          }
        }
        const row = rowAt(e.localX, e.localY);
        if (row !== null && row >= 0 && dropped !== null && row !== dropped.hot)
          setDropped({ ...dropped, hot: row });
        const f = row === null ? fieldAt(e.localX, e.localY) : null;
        const text = f !== null && isTextField(f.el);
        if (text !== overText) setOverText(text);
        hover(f === null && row === null ? linkAt(e.localX, e.localY) : null);
      }}
      onMouseLeave={() => {
        hover(null);
        setOverText(false);
      }}
      onMouseDown={onMouseDown}
      onMouseUp={onMouseUp}
      onKeyDown={onKeyDown}
      onWheel={(e) => {
        // Over a dropped list, the list scrolls.
        if (dropped === null || rowAt(e.localX, e.localY) === null) return;
        e.stopPropagation();
        const first = Math.max(
          0,
          Math.min(
            dropped.rows.length - dropped.shown,
            dropped.first + (e.deltaY > 0 ? 3 : -3),
          ),
        );
        setDropped({ ...dropped, first });
      }}
      onClick={(e) => {
        if (dragged.current) {
          dragged.current = false;
          return;
        }
        if (
          e.button !== 0 ||
          rowAt(e.localX, e.localY) !== null ||
          fieldAt(e.localX, e.localY) !== null
        )
          return;
        const l = linkAt(e.localX, e.localY);
        if (l !== null) onNavigate(l.href);
      }}
    />
  );
}
