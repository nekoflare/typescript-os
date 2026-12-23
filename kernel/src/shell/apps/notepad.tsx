// Windows 95's Notepad, in Windows 95's chrome whatever the look: the File,
// Edit, Search and Help menus, an edit control in Fixedsys with a blinking
// caret, selection by mouse and keyboard, a clipboard, one level of undo (as
// an edit control has: undoing again redoes), Word Wrap, Find, Time/Date,
// the ".LOG" trick, and the save-changes prompt. In the aero look it's Windows
// 7's: a Format and a View menu, and a status bar. Files are the system's
// (file-dialog.tsx); a window's `arg` is the one it opens with.
import { useControlColors, useSeven } from "@/shell/aero/controls";
import { StatusBar } from "@/shell/aero/controls-pages";
import { AppIcon } from "@/shell/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { wallClock } from "jsos:intrinsics";
import { font, lineHeight, textWidth } from "@/fb";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import { clearInterval, setInterval } from "@/globals";
import type { AppProps } from "@/shell/app-list";
import { civil } from "@/shell/clock";
import { log } from "@/shell/log";
import { useWM } from "@/shell/wm";
import { OwnedWindow } from "@/shell/owned-window";
import { ABOUT_H, ABOUT_W, AboutBox } from "./about-box";
import { paintCursor } from "./paint/art";
import { FsError, basename, dirname } from "@/fs/client";
import { sessionFiles } from "@/session";
import { ALL_FILES, FileDialog, homeFolder } from "@/shell/file-dialog";
import { TEXT_ENDINGS } from "@/shell/filetypes";
import {
  BLACK,
  CheckBox,
  Dialog,
  FACE,
  FONT,
  Group,
  MenuBar,
  MenuPopup,
  MessageBox,
  Mnemonic,
  NAVY,
  PushButton,
  Radio,
  ScrollBar,
  SHADOW,
  TextField,
  WHITE,
  accessKey,
} from "./paint/widgets";
import type { Menu, MenuItem, MessageSpec } from "./paint/widgets";
import { ARCH_NAME } from "@/archname";

/** The clipboard, shared by every Notepad window. */
let clipboard: string | null = null;

/** What the text is written in: its font, its size, and a character's cell. */
const cells = (FACE: "pixel-mono" | "monospace", SIZE: number) => {
  const f = font(FACE, false, false);
  return {
    TYPE: FACE,
    SIZE,
    CW: Math.max(1, Math.round(textWidth("M", SIZE, f))),
    LH: Math.max(1, Math.round(lineHeight(SIZE, f))),
  };
};
/** Fixedsys's 8x15 cells; or, in the aero look, a smooth font (Windows 7's Notepad has Lucida Console). */
const FIXEDSYS = cells("pixel-mono", 14);
const CONSOLE = cells("monospace", 13);
const TAB = 8;
const MARGIN_95 = 1; // the edit control's left margin
const MARGIN_7 = 5;
/** Windows 7's edge around a field with the keyboard: darker at the top. */
const EDGE_7 = { top: 0x3d7bad, side: 0xb5cfe7, bottom: 0xb7d9ed };

/** What's opened and saved; a file longer than that isn't text anybody reads here. */
const TEXT_FILES = [
  {
    label: "Text Documents",
    endings: [".txt", ...TEXT_ENDINGS.filter((e) => e !== ".txt")],
  },
  ALL_FILES,
];
const FILE_MAX = 8 << 20;

// ---- The text: a string, a caret and an anchor (the selection is between them) ----

type State = { text: string; caret: number; anchor: number };
/** A row on screen: [start, end) of the text; a hard line ends before its "\n". */
type Row = { start: number; end: number };

const isSpace = (c: string) => c === " " || c === "\t" || c === "\n";
const isWord = (c: string) => c !== undefined && !isSpace(c);

/** The column after the text from `start` to `end` (tabs go to the next stop). */
function column(text: string, start: number, end: number): number {
  let col = 0;
  for (let i = start; i < end; i++)
    col = text[i] === "\t" ? col + TAB - (col % TAB) : col + 1;
  return col;
}

/** The index in a row nearest to a column (by halves, as a click lands). */
function indexAt(text: string, row: Row, col: number): number {
  let c = 0;
  for (let i = row.start; i < row.end; i++) {
    const w = text[i] === "\t" ? TAB - (c % TAB) : 1;
    if (col < c + w / 2) return i;
    c += w;
  }
  return row.end;
}

/** The rows the text takes: its lines, wrapped at `cols` columns (at spaces when it can) when `wrap`. */
function layout(text: string, wrap: boolean, cols: number): Row[] {
  const rows: Row[] = [];
  let s = 0;
  for (;;) {
    let e = text.indexOf("\n", s);
    if (e < 0) e = text.length;
    if (!wrap || cols < 1) rows.push({ start: s, end: e });
    else {
      let p = s;
      for (;;) {
        // How far a row from p reaches before it is too wide.
        let col = 0;
        let j = p;
        while (j < e) {
          col = text[j] === "\t" ? col + TAB - (col % TAB) : col + 1;
          if (col > cols) break;
          j++;
        }
        if (j >= e) break;
        // Spaces may hang past the edge; break after the last one before it.
        while (j < e && text[j] === " ") j++;
        let k = j;
        if (j < e) {
          while (k > p && !isSpace(text[k - 1])) k--;
          if (k === p) k = Math.max(p + 1, j);
        }
        if (k >= e) break;
        rows.push({ start: p, end: k });
        p = k;
      }
      rows.push({ start: p, end: e });
    }
    if (e >= text.length) break;
    s = e + 1;
  }
  return rows;
}

/** The row an index is on: the last one starting at or before it. */
function rowOf(rows: Row[], i: number): number {
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rows[mid].start <= i) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function wordLeft(t: string, i: number): number {
  while (i > 0 && isSpace(t[i - 1])) i--;
  while (i > 0 && isWord(t[i - 1])) i--;
  return i;
}

function wordRight(t: string, i: number): number {
  while (i < t.length && isWord(t[i])) i++;
  while (i < t.length && isSpace(t[i])) i++;
  return i;
}

/** "3:42 PM 11/28/26", as Notepad's Time/Date writes it. */
function timeDate(): string {
  const c = civil(wallClock());
  const h = c.h % 12 === 0 ? 12 : c.h % 12;
  return `${h}:${String(c.m).padStart(2, "0")} ${c.h < 12 ? "AM" : "PM"} ${c.month}/${c.day}/${String(c.year % 100).padStart(2, "0")}`;
}

const lineText = (t: string, s: number, e: number) =>
  t.indexOf("\t", s) < 0 || t.indexOf("\t", s) >= e
    ? t.slice(s, e)
    : expand(t, s, e);
function expand(t: string, s: number, e: number): string {
  let out = "";
  let col = 0;
  for (let i = s; i < e; i++) {
    if (t[i] === "\t") {
      const n = TAB - (col % TAB);
      out += " ".repeat(n);
      col += n;
    } else {
      out += t[i];
      col++;
    }
  }
  return out;
}

// ---- The window ----

type Find = { what: string; matchCase: boolean; up: boolean };

export function Notepad({ id, arg, width, height }: AppProps) {
  const { WHITE, BLACK, NAVY, FACE, FAMILY, FONT, SUNKEN } = useControlColors();
  const seven = useSeven();
  const { TYPE, SIZE, CW, LH } = seven ? CONSOLE : FIXEDSYS;
  const MARGIN = seven ? MARGIN_7 : MARGIN_95;
  const wm = useWM();
  const area = { w: width, h: height };

  const doc = useRef({
    s: { text: "", caret: 0, anchor: 0 } as State,
    undo: null as State | null,
    /** What the last edit was, so a run of typing undoes as one. */
    run: null as { kind: "type" | "delete"; at: number } | null,
    /** Its path; none until it's saved. */
    path: null as string | null,
    dirty: false,
    /** The x (in columns) Up and Down keep to. */
    goal: -1,
    drag: false,
  });
  const d = doc.current;
  const [, setVer] = useState(0);
  const bump = () => setVer((v) => v + 1);

  const [wrap, setWrap] = useState(false);
  /** Windows 7's status bar: it's off at first, and while lines are wrapped. */
  const [status, setStatus] = useState(false);
  const [top, setTop] = useState(0);
  const [sx, setSx] = useState(0);
  const [view, setView] = useState({ w: 0, h: 0 });
  const [blink, setBlink] = useState(true);
  const [menu, setMenu] = useState<string | null>(null);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const [context, setContext] = useState<{ x: number; y: number } | null>(null);
  const [dialog, setDialog] = useState<
    "open" | "save" | "find" | "about" | null
  >(null);
  const [message, setMessage] = useState<MessageSpec | null>(null);
  const [find, setFind] = useState<Find>({
    what: "",
    matchCase: false,
    up: false,
  });
  const origin = useRef({ x: 0, y: 0 });
  const live = useRef({ top, sx, view });
  live.current = { top, sx, view };
  const afterSave = useRef<(() => void) | null>(null);

  const cols = Math.max(1, Math.floor((view.w - MARGIN) / CW));
  const rows = useMemo(
    () => layout(d.s.text, wrap, cols),
    [d.s.text, wrap, cols],
  );
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const visible = Math.max(1, Math.floor(view.h / LH));

  const title =
    d.path === null ? "Untitled" : basename(d.path).replace(/\.txt$/i, "");
  useEffect(() => wm.setTitle(id, `${title} - Notepad`), [title]);
  useEffect(() => {
    if (arg !== undefined) open(arg);
  }, []);
  useEffect(() => {
    const t = setInterval(() => setBlink((b) => !b), 530);
    return () => clearInterval(t);
  }, []);

  // ---- Editing ----

  const selStart = () => Math.min(d.s.caret, d.s.anchor);
  const selEnd = () => Math.max(d.s.caret, d.s.anchor);
  const hasSel = d.s.caret !== d.s.anchor;

  /** Scrolls so the caret shows (rows from `rs`, which may be newer than the render's). */
  const reveal = (rs: Row[]) => {
    const L = live.current;
    const vis = Math.max(1, Math.floor(L.view.h / LH));
    const r = rowOf(rs, d.s.caret);
    let t = L.top;
    if (r < t) t = r;
    else if (r >= t + vis) t = r - vis + 1;
    t = Math.max(0, Math.min(t, Math.max(0, rs.length - 1)));
    if (t !== L.top) setTop(t);
    const x = column(d.s.text, rs[r].start, d.s.caret) * CW;
    let h = L.sx;
    const w = L.view.w - MARGIN;
    if (x < h) h = Math.max(0, x - Math.floor(w / 3));
    else if (x >= h + w) h = x - Math.floor((w * 2) / 3);
    h = Math.max(0, Math.floor(h / CW) * CW);
    if (h !== L.sx) setSx(h);
  };
  const changed = () => {
    setBlink(true);
    const rs = layout(d.s.text, wrap, cols);
    rowsRef.current = rs;
    reveal(rs);
    bump();
  };
  const moved = () => {
    setBlink(true);
    reveal(rowsRef.current);
    bump();
  };

  /** Replaces the selection with `str` (an edit of `kind`, which a run of the same kind joins). */
  const replace = (str: string, kind: "type" | "delete" | null) => {
    const s = d.s;
    const a = selStart();
    const b = selEnd();
    const r = d.run;
    const joins =
      kind !== null &&
      r !== null &&
      r.kind === kind &&
      (kind === "type" ? a === b && r.at === a : r.at === b);
    if (!joins) d.undo = { ...s };
    const text = s.text.slice(0, a) + str + s.text.slice(b);
    d.s = { text, caret: a + str.length, anchor: a + str.length };
    d.run =
      kind === null ? null : { kind, at: kind === "type" ? a + str.length : a };
    d.dirty = true;
    d.goal = -1;
    changed();
  };
  const deleteBy = (forward: boolean) => {
    const s = d.s;
    if (s.caret === s.anchor) {
      if (forward ? s.caret >= s.text.length : s.caret <= 0) return;
      s.anchor = forward ? s.caret + 1 : s.caret - 1;
      // A run of deletions joins at its end, whichever way it goes.
      if (d.run !== null && d.run.kind === "delete")
        d.run.at = Math.max(s.caret, s.anchor);
    } else d.run = null;
    replace("", "delete");
  };
  const undo = () => {
    if (d.undo === null) return;
    const now = d.s;
    d.s = d.undo;
    d.undo = now;
    d.run = null;
    d.dirty = true;
    changed();
  };
  const copy = () => {
    if (hasSelNow()) clipboard = d.s.text.slice(selStart(), selEnd());
  };
  const hasSelNow = () => d.s.caret !== d.s.anchor;
  const cut = () => {
    if (!hasSelNow()) return;
    copy();
    replace("", null);
  };
  const paste = () => {
    if (clipboard !== null) replace(clipboard, null);
  };
  const del = () => {
    if (hasSelNow()) replace("", null);
  };
  const selectAll = () => {
    d.s = { ...d.s, anchor: 0, caret: d.s.text.length };
    moved();
  };
  const insertTime = () => replace(timeDate(), null);

  const setCaret = (i: number, extend: boolean) => {
    const s = d.s;
    s.caret = Math.max(0, Math.min(s.text.length, i));
    if (!extend) s.anchor = s.caret;
    d.run = null;
  };

  // ---- Files ----

  const confirmDiscard = (then: () => void) => {
    if (!d.dirty) return then();
    afterSave.current = then;
    setMessage({
      title: "Notepad",
      icon: "warning",
      text: `The text in the ${title} file has changed.\n\nDo you want to save the changes?`,
      buttons: [
        {
          label: "&Yes",
          onClick: () => (d.path === null ? setDialog("save") : saveAs(d.path)),
        },
        { label: "&No", onClick: () => ((afterSave.current = null), then()) },
        { label: "Cancel", onClick: () => (afterSave.current = null) },
      ],
    });
  };
  const trouble = (e: unknown) => {
    if (!(e instanceof FsError)) throw e;
    setMessage({
      title: "Notepad",
      icon: "error",
      text: e.message,
      buttons: [{ label: "OK", onClick: () => {} }],
    });
  };
  const open = (path: string) => {
    sessionFiles()
      .readFile(path, FILE_MAX + 1)
      .then((b) => {
        if (b.length > FILE_MAX)
          return setMessage({
            title: "Notepad",
            icon: "warning",
            text: `${path}\nis too big for Notepad.`,
            buttons: [{ label: "OK", onClick: () => {} }],
          });
        load(path, new TextDecoder().decode(b).replace(/\r\n/g, "\n"));
        log("notepad", `opened ${path} (${d.s.text.length} characters)`);
      })
      .catch(trouble);
  };
  const load = (path: string | null, text: string) => {
    d.s = { text, caret: 0, anchor: 0 };
    d.undo = null;
    d.run = null;
    d.path = path;
    d.dirty = false;
    d.goal = -1;
    setTop(0);
    setSx(0);
    // A file that starts with .LOG gets the time and date at its end.
    if (text.startsWith(".LOG")) {
      const stamp = (text.endsWith("\n") ? "" : "\n") + timeDate() + "\n";
      d.s = {
        text: text + stamp,
        caret: text.length + stamp.length,
        anchor: text.length + stamp.length,
      };
      d.dirty = true;
    }
    changed();
  };
  const saveAs = (path: string) => {
    const { text } = d.s;
    sessionFiles()
      .writeFile(path, text)
      .then(() => {
        d.path = path;
        // (It may have been changed meanwhile.)
        if (d.s.text === text) d.dirty = false;
        bump();
        log("notepad", `saved ${path} (${text.length} characters)`);
        const then = afterSave.current;
        afterSave.current = null;
        if (then) then();
      })
      .catch((e: unknown) => {
        afterSave.current = null;
        trouble(e);
      });
  };
  const save = () => (d.path === null ? setDialog("save") : saveAs(d.path));
  const noPrinter = () =>
    setMessage({
      title: "Notepad",
      icon: "info",
      text: "There is no printer installed.\nTo install one, TypeScriptOS would first need a printer driver.",
      buttons: [{ label: "OK", onClick: () => {} }],
    });

  // ---- Search ----

  const findNext = (f: Find) => {
    if (f.what === "") return setDialog("find");
    const t = f.matchCase ? d.s.text : d.s.text.toLowerCase();
    const w = f.matchCase ? f.what : f.what.toLowerCase();
    const at = f.up
      ? selStart() > 0
        ? t.lastIndexOf(w, selStart() - 1)
        : -1
      : t.indexOf(w, selEnd());
    if (at < 0 || (f.up && at + w.length > selStart() && hasSelNow())) {
      setMessage({
        title: "Notepad",
        icon: "info",
        text: `Cannot find "${f.what}"`,
        buttons: [{ label: "OK", onClick: () => {} }],
      });
      return;
    }
    d.s = { ...d.s, anchor: at, caret: at + w.length };
    d.run = null;
    moved();
  };

  // ---- Menus ----

  const newFile = () => confirmDiscard(() => load(null, ""));
  const openFile = () => confirmDiscard(() => setDialog("open"));
  const exit = () => confirmDiscard(() => wm.close(id));
  const findItem: MenuItem = {
    label: "&Find...",
    onClick: () => setDialog("find"),
    testID: "notepad-find",
  };
  const findNextItem: MenuItem = {
    label: "Find &Next",
    shortcut: "F3",
    onClick: () => findNext(find),
  };
  const wrapItem: MenuItem = {
    label: "&Word Wrap",
    checked: wrap,
    onClick: () => (setWrap(!wrap), setSx(0)),
    testID: "notepad-wrap",
  };
  const MENUS: Menu[] = [
    {
      name: "&File",
      testID: "notepad-menu-file",
      items: [
        {
          label: "&New",
          shortcut: "Ctrl+N",
          onClick: newFile,
          testID: "notepad-new",
        },
        {
          label: "&Open...",
          shortcut: "Ctrl+O",
          onClick: openFile,
          testID: "notepad-open",
        },
        {
          label: "&Save",
          shortcut: "Ctrl+S",
          onClick: save,
          testID: "notepad-save",
        },
        { label: "Save &As...", onClick: () => setDialog("save") },
        { separator: true, label: "" },
        { label: "Page Se&tup...", onClick: noPrinter },
        { label: "&Print", onClick: noPrinter },
        { separator: true, label: "" },
        { label: "E&xit", onClick: exit, testID: "notepad-exit" },
      ],
    },
    {
      name: "&Edit",
      testID: "notepad-menu-edit",
      items: [
        {
          label: "&Undo",
          shortcut: "Ctrl+Z",
          onClick: undo,
          disabled: d.undo === null,
        },
        { separator: true, label: "" },
        { label: "Cu&t", shortcut: "Ctrl+X", onClick: cut, disabled: !hasSel },
        {
          label: "&Copy",
          shortcut: "Ctrl+C",
          onClick: copy,
          disabled: !hasSel,
        },
        {
          label: "&Paste",
          shortcut: "Ctrl+V",
          onClick: paste,
          disabled: clipboard === null,
        },
        { label: "De&lete", shortcut: "Del", onClick: del, disabled: !hasSel },
        { separator: true, label: "" },
        ...(seven
          ? [
              { ...findItem, shortcut: "Ctrl+F" },
              findNextItem,
              { separator: true, label: "" },
            ]
          : []),
        {
          label: "Select &All",
          shortcut: seven ? "Ctrl+A" : undefined,
          onClick: selectAll,
          testID: "notepad-selectall",
        },
        { label: "Time/&Date", shortcut: "F5", onClick: insertTime },
        ...(seven ? [] : [{ separator: true, label: "" }, wrapItem]),
      ],
    },
    ...(seven
      ? [
          {
            name: "F&ormat",
            testID: "notepad-menu-format",
            items: [wrapItem],
          },
          {
            name: "&View",
            testID: "notepad-menu-view",
            items: [
              {
                label: "&Status Bar",
                checked: status && !wrap,
                disabled: wrap,
                onClick: () => setStatus(!status),
                testID: "notepad-status",
              },
            ],
          },
        ]
      : [
          {
            name: "&Search",
            testID: "notepad-menu-search",
            items: [findItem, findNextItem],
          },
        ]),
    {
      name: "&Help",
      testID: "notepad-menu-help",
      items: [
        {
          label: "&Help Topics",
          onClick: () =>
            setMessage({
              title: "Notepad Help",
              icon: "info",
              text: `Type in the white area; drag or hold Shift with the arrows to select.\nWord Wrap (on the ${seven ? "Format" : "Edit"} menu) fits lines to the window.\nTime/Date (F5) writes the time; a file starting with .LOG gets it each time it opens.`,
              buttons: [{ label: "OK", onClick: () => {} }],
            }),
        },
        { separator: true, label: "" },
        {
          label: "&About Notepad",
          onClick: () => setDialog("about"),
          testID: "notepad-about-item",
        },
      ],
    },
  ];
  const CONTEXT: Menu = {
    name: "",
    items: [
      { label: "&Undo", onClick: undo, disabled: d.undo === null },
      { separator: true, label: "" },
      { label: "Cu&t", onClick: cut, disabled: !hasSel },
      { label: "&Copy", onClick: copy, disabled: !hasSel },
      { label: "&Paste", onClick: paste, disabled: clipboard === null },
      { label: "&Delete", onClick: del, disabled: !hasSel },
      { separator: true, label: "" },
      { label: "Select &All", onClick: selectAll },
    ],
  };
  const openMenu = MENUS.find((m) => m.name === menu);

  // ---- Keys ----

  const onKeyDown = (e: KeyEvent) => {
    const k = e.key;
    const run = (f: () => void) => {
      e.stopPropagation();
      f();
    };
    if (k === "Escape" && (menu !== null || context !== null))
      return run(() => (setMenu(null), setContext(null)));
    if (e.altKey && k.length === 1) {
      const m = MENUS.find((x) => accessKey(x.name) === k.toLowerCase());
      if (m !== undefined) return run(() => setMenu(m.name));
      return;
    }
    if (k === "F3") return run(() => findNext(find));
    if (k === "F5") return run(insertTime);
    const s = d.s;
    const rs = rowsRef.current;
    const shift = e.shiftKey;
    const r = rowOf(rs, s.caret);
    const goal = () =>
      d.goal >= 0 ? d.goal : (d.goal = column(s.text, rs[r].start, s.caret));
    const vertical = (to: number) => {
      const g = goal();
      const row = Math.max(0, Math.min(rs.length - 1, to));
      setCaret(indexAt(s.text, rs[row], g), shift);
      d.goal = g;
      moved();
    };
    const go = (i: number) => {
      // Without Shift, an arrow first collapses the selection to its side.
      setCaret(i, shift);
      d.goal = -1;
      moved();
    };
    if (e.ctrlKey) {
      const lower = k.toLowerCase();
      if (lower === "n") return run(newFile);
      if (lower === "o") return run(openFile);
      if (lower === "s") return run(save);
      if (seven && lower === "f") return run(() => setDialog("find"));
      if (seven && lower === "a") return run(selectAll);
      if (lower === "z") return run(undo);
      if (lower === "x") return run(cut);
      if (lower === "c" || k === "Insert") return run(copy);
      if (lower === "v") return run(paste);
      if (k === "ArrowLeft") return run(() => go(wordLeft(s.text, s.caret)));
      if (k === "ArrowRight") return run(() => go(wordRight(s.text, s.caret)));
      if (k === "Home") return run(() => go(0));
      if (k === "End") return run(() => go(s.text.length));
      return;
    }
    switch (k) {
      case "ArrowLeft":
        return run(() =>
          go(
            s.caret !== s.anchor && !shift
              ? Math.min(s.caret, s.anchor)
              : s.caret - 1,
          ),
        );
      case "ArrowRight":
        return run(() =>
          go(
            s.caret !== s.anchor && !shift
              ? Math.max(s.caret, s.anchor)
              : s.caret + 1,
          ),
        );
      case "ArrowUp":
        return run(() => vertical(r - 1));
      case "ArrowDown":
        return run(() => vertical(r + 1));
      case "PageUp":
        return run(() => {
          // The view moves a page and the caret with it.
          live.current.top = Math.max(0, top - visible);
          setTop(live.current.top);
          vertical(r - visible);
        });
      case "PageDown":
        return run(() => {
          live.current.top = Math.max(
            0,
            Math.min(rs.length - 1, top + visible),
          );
          setTop(live.current.top);
          vertical(r + visible);
        });
      case "Home":
        return run(() => go(rs[r].start));
      case "End":
        return run(() => go(rs[r].end));
      case "Backspace":
        return run(() => deleteBy(false));
      case "Delete":
        return run(() => (shift ? cut() : deleteBy(true)));
      case "Insert":
        if (shift) run(paste);
        return;
      case "Enter":
        return run(() => {
          const lineStart = s.text.lastIndexOf("\n", selStart() - 1) + 1;
          log("notes", `line: ${s.text.slice(lineStart, selStart())}`);
          replace("\n", "type");
        });
      case "Tab":
        return run(() => replace("\t", "type"));
    }
    if (k.length === 1 && !e.altKey) run(() => replace(k, "type"));
  };

  // ---- The mouse ----

  const hit = (e: PointerEvent): number => {
    const rs = rowsRef.current;
    const row = Math.max(
      0,
      Math.min(rs.length - 1, top + Math.floor(e.localY / LH)),
    );
    return indexAt(d.s.text, rs[row], (e.localX - MARGIN + sx) / CW);
  };
  const onMouseDown = (e: PointerEvent) => {
    setContext(null);
    if (e.button === 2) {
      const L = origin.current;
      setContext({
        x: Math.min(e.x - L.x, Math.max(0, width - 140)),
        y: Math.min(e.y - L.y, Math.max(0, height - 150)),
      });
      return;
    }
    if (e.button !== 0) return;
    setCaret(hit(e), e.shiftKey);
    d.goal = -1;
    d.drag = true;
    moved();
  };
  const onMouseMove = (e: PointerEvent) => {
    if (!d.drag) return;
    if (!(e.buttons & 1)) {
      d.drag = false;
      return;
    }
    const i = hit(e);
    if (i === d.s.caret) return;
    setCaret(i, true);
    moved();
  };
  const onDoubleClick = () => {
    const t = d.s.text;
    let a = d.s.caret;
    let b = a;
    if (isWord(t[a]) || isWord(t[a - 1])) {
      while (a > 0 && isWord(t[a - 1])) a--;
      while (b < t.length && isWord(t[b])) b++;
      while (b < t.length && t[b] === " ") b++;
    }
    d.s = { ...d.s, anchor: a, caret: b };
    moved();
  };

  // ---- What the edit control shows ----

  const t = d.s.text;
  const a = selStart();
  const b = selEnd();
  const caretRow = rowOf(rows, d.s.caret);
  const focused =
    wm.state().focus === id && dialog === null && message === null;
  const shown: ReactNode[] = [];
  for (let i = top; i < Math.min(rows.length, top + visible + 1); i++) {
    const row = rows[i];
    const y = (i - top) * LH;
    const piece = (from: number, to: number, sel: boolean) => {
      if (to <= from) return null;
      const x = MARGIN - sx + column(t, row.start, from) * CW;
      const str = lineText(t, from, to);
      // Wide enough that the text never wraps (trailing spaces included).
      return (
        <View
          key={`${i}:${from}`}
          style={{
            position: "absolute",
            left: x,
            top: y,
            width: str.length * CW + 2,
            height: LH,
          }}
        >
          <Text
            style={{
              fontFamily: TYPE,
              fontSize: SIZE,
              color: sel ? WHITE : BLACK,
              ...(sel ? { backgroundColor: NAVY } : {}),
            }}
          >
            {str}
          </Text>
        </View>
      );
    };
    const s0 = Math.max(row.start, Math.min(row.end, a));
    const s1 = Math.max(row.start, Math.min(row.end, b));
    shown.push(
      piece(row.start, s0, false),
      piece(s0, s1, true),
      piece(s1, row.end, false),
    );
  }
  const caretX = MARGIN - sx + column(t, rows[caretRow].start, d.s.caret) * CW;
  const caretY = (caretRow - top) * LH;
  const showCaret =
    focused && blink && caretRow >= top && caretRow < top + visible + 1;

  const widest = useMemo(
    () =>
      wrap
        ? 0
        : rows.reduce((m, r) => Math.max(m, column(t, r.start, r.end)), 0),
    [rows, wrap],
  );
  const vContent = rows.length > visible ? rows.length + visible - 1 : 0;
  const hContent = (widest + 1) * CW > view.w - MARGIN ? (widest + 1) * CW : 0;

  let dlg = null;
  const close = () => setDialog(null);
  if (dialog === "open")
    dlg = (
      <FileDialog
        mode="open"
        folder={d.path === null ? homeFolder() : dirname(d.path)}
        filters={TEXT_FILES}
        testID="notepad-filedlg"
        onClose={close}
        onOk={(path) => {
          close();
          open(path);
        }}
      />
    );
  else if (dialog === "save")
    dlg = (
      <FileDialog
        mode="save"
        folder={d.path === null ? homeFolder() : dirname(d.path)}
        name={d.path === null ? "Untitled.txt" : basename(d.path)}
        filters={TEXT_FILES}
        testID="notepad-filedlg"
        onClose={() => ((afterSave.current = null), close())}
        onOk={(path) => (close(), saveAs(path))}
      />
    );
  else if (dialog === "find")
    dlg = (
      <FindDialog
        area={area}
        find={find}
        setFind={setFind}
        onFind={findNext}
        onClose={close}
      />
    );
  else if (dialog === "about") dlg = <AboutNotepad onClose={close} />;

  return (
    <View
      testID="notepad"
      // Back to the edit control when a dialog closes, as Windows does.
      autoFocus={dialog === null && message === null}
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        color: BLACK,
        fontFamily: FAMILY,
        fontSize: FONT,
      }}
      onKeyDown={onKeyDown}
      onLayout={(r) => (origin.current = { x: r.x, y: r.y })}
    >
      <MenuBar
        menus={MENUS}
        open={menu}
        setOpen={setMenu}
        onPlace={(name, x) =>
          setMenuX((m) => (m[name] === x ? m : { ...m, [name]: x }))
        }
      />
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          ...(seven
            ? { padding: 1, marginTop: 1, backgroundColor: EDGE_7.side }
            : { ...SUNKEN, backgroundColor: WHITE }),
        }}
      >
        {seven
          ? (["top", "bottom"] as const).map((side) => (
              <View
                key={side}
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  [side]: 0,
                  height: 1,
                  backgroundColor: EDGE_7[side],
                }}
              />
            ))
          : null}
        <View style={{ flexDirection: "row", flexGrow: 1, flexShrink: 1 }}>
          <View
            testID={`notes-${id}`}
            style={{ flexGrow: 1, flexShrink: 1, backgroundColor: WHITE }}
            cursor={paintCursor("ibeam")}
            onLayout={(r) =>
              (r.w !== view.w || r.h !== view.h) && setView({ w: r.w, h: r.h })
            }
            onMouseDown={onMouseDown}
            onMouseMove={onMouseMove}
            onMouseUp={() => (d.drag = false)}
            onDoubleClick={onDoubleClick}
            onWheel={(e) =>
              setTop(
                Math.max(
                  0,
                  Math.min(
                    Math.max(0, rows.length - visible),
                    top + (e.deltaY > 0 ? 3 : -3),
                  ),
                ),
              )
            }
          >
            {shown}
            {showCaret ? (
              <View
                style={{
                  position: "absolute",
                  left: caretX,
                  top: caretY,
                  width: 1,
                  height: LH,
                  backgroundColor: BLACK,
                }}
              />
            ) : null}
          </View>
          {/* Absolute inside a slot, so a frame where the window has just changed size doesn't push it out. */}
          <View style={{ width: 16, flexShrink: 0 }}>
            <View style={{ position: "absolute", left: 0, top: 0 }}>
              <ScrollBar
                vertical
                length={view.h}
                view={visible}
                content={vContent}
                pos={top}
                line={1}
                onScroll={setTop}
                testID="notepad-vscroll"
              />
            </View>
          </View>
        </View>
        {wrap ? null : (
          <View style={{ flexDirection: "row", height: 16, flexShrink: 0 }}>
            <View style={{ flexGrow: 1, flexShrink: 1 }}>
              <View style={{ position: "absolute", left: 0, top: 0 }}>
                <ScrollBar
                  vertical={false}
                  length={view.w}
                  view={view.w - MARGIN}
                  content={hContent}
                  pos={sx}
                  line={CW}
                  onScroll={(p) => setSx(Math.round(p / CW) * CW)}
                  testID="notepad-hscroll"
                />
              </View>
            </View>
            <View style={{ width: 16, height: 16, backgroundColor: FACE }} />
          </View>
        )}
      </View>
      {seven && status && !wrap ? (
        <StatusBar
          parts={[
            { text: "", width: Math.floor(width * 0.75) },
            {
              text: `   Ln ${caretRow + 1}, Col ${d.s.caret - rows[caretRow].start + 1}`,
              testID: "notepad-position",
            },
          ]}
        />
      ) : null}
      {openMenu !== undefined ? (
        <MenuPopup
          menu={openMenu}
          x={menuX[openMenu.name] ?? 0}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      ) : null}
      {context !== null ? (
        <MenuPopup
          menu={CONTEXT}
          x={context.x}
          y={context.y}
          onClose={() => setContext(null)}
          onHelp={() => {}}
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

// ---- Find ----

function FindDialog({
  area,
  find,
  setFind,
  onFind,
  onClose,
}: {
  area: { w: number; h: number };
  find: Find;
  setFind: (f: Find) => void;
  onFind: (f: Find) => void;
  onClose: () => void;
}) {
  const seven = useSeven();
  const next = () => onFind(find);
  return (
    <Dialog
      title="Find"
      area={area}
      width={354}
      height={122}
      onClose={onClose}
      onEnter={next}
      testID="notepad-finddlg"
      modeless
    >
      <View style={{ flexDirection: "row", gap: 8, flexGrow: 1 }}>
        <View style={{ flexGrow: 1, gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Mnemonic label="Fi&nd what:" />
            <TextField
              value={find.what}
              onChange={(what) => setFind({ ...find, what })}
              width={176}
              autoFocus
              testID="notepad-findwhat"
            />
          </View>
          <View style={{ flexDirection: "row", alignItems: "end", gap: 14 }}>
            <View style={{ paddingBottom: 6 }}>
              <CheckBox
                label="Match &case"
                on={find.matchCase}
                onToggle={() =>
                  setFind({ ...find, matchCase: !find.matchCase })
                }
                testID="notepad-matchcase"
              />
            </View>
            <Group label="Direction" style={{ width: seven ? 114 : 104 }}>
              <View style={{ flexDirection: "row", gap: 10 }}>
                <Radio
                  label="&Up"
                  on={find.up}
                  onPick={() => setFind({ ...find, up: true })}
                />
                <Radio
                  label="&Down"
                  on={!find.up}
                  onPick={() => setFind({ ...find, up: false })}
                />
              </View>
            </Group>
          </View>
        </View>
        <View style={{ gap: 6 }}>
          <PushButton
            label="&Find Next"
            isDefault
            onClick={next}
            disabled={find.what === ""}
            testID="notepad-findnext"
          />
          <PushButton label="Cancel" onClick={onClose} />
        </View>
      </View>
    </Dialog>
  );
}

// ---- About ----

function AboutNotepad({ onClose }: { onClose: () => void }) {
  const { FONT } = useControlColors();
  if (useSeven())
    return (
      <OwnedWindow
        title="About Notepad"
        width={ABOUT_W}
        height={ABOUT_H}
        onClose={onClose}
        testID="notepad-about"
      >
        <AboutBox
          lines={[
            ["Notepad", "TypeScriptOS 0.1"],
            __JSOS_ARCH__ === "web"
              ? "Written in TypeScript."
              : `Written in TypeScript, compiled ahead of time to ${ARCH_NAME} by jsosc.`,
          ]}
          onClose={onClose}
          testID="notepad-about-ok"
        />
      </OwnedWindow>
    );
  return (
    <Dialog
      title="About Notepad"
      area={{ w: 0, h: 0 }}
      width={360}
      height={160}
      onClose={onClose}
      onEnter={onClose}
      testID="notepad-about"
    >
      <View style={{ flexDirection: "row", gap: 14, flexGrow: 1 }}>
        <AppIcon icon="notepad" size={32} />
        <View style={{ gap: 3, flexGrow: 1, flexShrink: 1 }}>
          <Text style={{ fontSize: FONT }}>Notepad</Text>
          <Text style={{ fontSize: FONT }}>TypeScriptOS 0.1</Text>
          <Text style={{ fontSize: FONT }}>
            Written in TypeScript, compiled ahead of time to {ARCH_NAME} by
            jsosc.
          </Text>
        </View>
      </View>
      <View style={{ alignItems: "end" }}>
        <PushButton
          label="OK"
          isDefault
          onClick={onClose}
          testID="notepad-about-ok"
        />
      </View>
    </Dialog>
  );
}
