// What's in mIRC's windows: the text (in Fixedsys, in mIRC's colors,
// wrapped at words, scrolled back with its scroll bar; dragging over it
// copies, as mIRC did), the nick list, and the edit box (its history, Tab
// completing nicks, Ctrl+B/K/U/O/R putting in formatting codes).
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { font, lineHeight, textWidth } from "@/fb";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import { clearInterval, setInterval } from "@/globals";
import { paintCursor } from "@/shell/apps/paint/art";
import { BLACK, NAVY, ScrollBar, WHITE } from "@/shell/apps/paint/widgets";
import { PALETTE, runsOf } from "./protocol";
import type { Run } from "./protocol";
import type { Line, Member, Win } from "./client";

export const SIZE = 14; // Fixedsys's 8x15 cells
const MONO = font("pixel-mono", false, false);
export const CW = Math.max(1, Math.round(textWidth("M", SIZE, MONO)));
export const LH = Math.max(1, Math.round(lineHeight(SIZE, MONO)));
const MARGIN = 3;

/** What mIRC's windows share: the text copied by dragging over it. */
export const clip = { text: "" };

// ---- wrapping

/** A line's rows at `cols` columns: broken after spaces where it can be. */
function wrap(line: Line, cols: number): Run[][] {
  if (line.wrapped !== undefined && line.wrapped.cols === cols)
    return line.wrapped.rows;
  const runs = runsOf(line.text, line.color);
  let plain = "";
  for (const r of runs) plain += r.text;
  const breaks: [number, number][] = [];
  let s = 0;
  while (s < plain.length || breaks.length === 0) {
    if (plain.length - s <= cols) {
      breaks.push([s, plain.length]);
      break;
    }
    let e = s + cols;
    const sp = plain.lastIndexOf(" ", e);
    if (sp > s) e = sp + 1;
    breaks.push([s, e]);
    s = e;
  }
  const rows: Run[][] = breaks.map(([a, b]) => {
    const out: Run[] = [];
    let at = 0;
    for (const r of runs) {
      const ra = at;
      const rb = at + r.text.length;
      at = rb;
      const x = Math.max(a, ra);
      const y = Math.min(b, rb);
      if (y > x) out.push({ ...r, text: r.text.slice(x - ra, y - ra) });
    }
    return out;
  });
  line.wrapped = { cols, rows };
  return rows;
}

const rowText = (row: Run[]) => row.map((r) => r.text).join("");

type Scroll = { top: number; follow: boolean };
const scrolls = new WeakMap<Win, Scroll>();

/** The text of a window. */
export function TextView({
  win,
  onContext,
  onDoubleWord,
  onScrollRef,
  testID,
}: {
  win: Win;
  version: number;
  onContext: (x: number, y: number) => void;
  onDoubleWord: (word: string) => void;
  /** Gets a function that scrolls it by pages (the edit box's Page Up and Down). */
  onScrollRef?: (f: (pages: number) => void) => void;
  testID?: string;
}) {
  const [view, setView] = useState({ w: 0, h: 0 });
  const [, bump] = useState(0);
  const [sel, setSel] = useState<{
    a: [number, number];
    b: [number, number];
  } | null>(null);
  let sc = scrolls.get(win);
  if (sc === undefined) {
    sc = { top: 0, follow: true };
    scrolls.set(win, sc);
  }
  const cols = Math.max(4, Math.floor((view.w - MARGIN * 2) / CW));
  const visible = Math.max(1, Math.floor(view.h / LH));
  // Every row, as (line, row in it).
  const rows: Run[][] = [];
  for (const l of win.lines) for (const r of wrap(l, cols)) rows.push(r);
  const max = Math.max(0, rows.length - visible);
  if (sc.follow || sc.top > max) sc.top = max;
  const top = sc.top;
  const setTop = (t: number) => {
    const s = scrolls.get(win);
    if (s === undefined) return;
    s.top = Math.max(0, Math.min(max, Math.round(t)));
    s.follow = s.top >= max;
    bump((v) => v + 1);
  };
  const live = useRef(setTop);
  live.current = setTop;
  useEffect(() => {
    onScrollRef?.((pages) =>
      live.current(scrolls.get(win)!.top + pages * Math.max(1, visible - 1)),
    );
  }, [win]);

  const at = (e: PointerEvent): [number, number] => {
    const r = Math.max(
      0,
      Math.min(rows.length - 1, top + Math.floor(e.localY / LH)),
    );
    return [r, Math.max(0, Math.floor((e.localX - MARGIN) / CW))];
  };
  const before = (p: [number, number], q: [number, number]) =>
    p[0] < q[0] || (p[0] === q[0] && p[1] <= q[1]);
  const drag = useRef(false);

  const shown: ReactNode[] = [];
  const [s0, s1] =
    sel === null
      ? [null, null]
      : before(sel.a, sel.b)
        ? [sel.a, sel.b]
        : [sel.b, sel.a];
  for (let i = top; i < Math.min(rows.length, top + visible + 1); i++) {
    const y = (i - top) * LH;
    let col = 0;
    for (let j = 0; j < rows[i].length; j++) {
      const r = rows[i][j];
      const x = MARGIN + col * CW;
      const fg = PALETTE[r.fg < 0 ? 1 : r.fg];
      const bg = r.bg < 0 ? null : PALETTE[r.bg];
      shown.push(
        <View
          key={`${i}:${j}`}
          style={{
            position: "absolute",
            left: x,
            top: y,
            width: r.text.length * CW + 2,
            height: LH,
          }}
        >
          <Text
            style={{
              fontFamily: "pixel-mono",
              fontSize: SIZE,
              color: fg,
              ...(bg === null ? {} : { backgroundColor: bg }),
            }}
          >
            {r.text}
          </Text>
          {/* Bold is struck over a pixel to the right, as Windows bolds a fixed font: the cells stay as wide. */}
          {r.bold ? (
            <View style={{ position: "absolute", left: 1, top: 0 }}>
              <Text
                style={{ fontFamily: "pixel-mono", fontSize: SIZE, color: fg }}
              >
                {r.text}
              </Text>
            </View>
          ) : null}
          {r.underline ? (
            <View
              style={{
                position: "absolute",
                left: 0,
                bottom: 2,
                width: r.text.length * CW,
                height: 1,
                backgroundColor: fg,
              }}
            />
          ) : null}
        </View>,
      );
      col += r.text.length;
    }
    if (s0 !== null && s1 !== null && i >= s0[0] && i <= s1[0]) {
      const len = rowText(rows[i]).length;
      const a = i === s0[0] ? Math.min(s0[1], len) : 0;
      const b = i === s1[0] ? Math.min(s1[1] + 1, len) : len;
      if (b > a)
        shown.push(
          <View
            key={`sel${i}`}
            style={{
              position: "absolute",
              left: MARGIN + a * CW,
              top: y,
              width: (b - a) * CW,
              height: LH,
              backgroundColor: NAVY,
              backgroundAlpha: 140,
            }}
          />,
        );
    }
  }

  const word = (e: PointerEvent): string => {
    const [r, c] = at(e);
    const t = rows[r] === undefined ? "" : rowText(rows[r]);
    if (c >= t.length || t[c] === " ") return "";
    let a = c;
    let b = c;
    while (a > 0 && t[a - 1] !== " ") a--;
    while (b < t.length && t[b] !== " ") b++;
    return t.slice(a, b);
  };

  return (
    <View
      style={{
        flexDirection: "row",
        flexGrow: 1,
        flexShrink: 1,
        backgroundColor: WHITE,
      }}
    >
      <View
        testID={testID}
        style={{ flexGrow: 1, flexShrink: 1, backgroundColor: WHITE }}
        onLayout={(r) =>
          (r.w !== view.w || r.h !== view.h) && setView({ w: r.w, h: r.h })
        }
        onMouseDown={(e) => {
          if (e.button === 2) return onContext(e.x, e.y);
          if (e.button !== 0) return;
          const p = at(e);
          drag.current = true;
          setSel({ a: p, b: p });
        }}
        onMouseMove={(e) => {
          if (!drag.current || sel === null) return;
          if (!(e.buttons & 1)) return;
          const p = at(e);
          if (p[0] !== sel.b[0] || p[1] !== sel.b[1])
            setSel({ a: sel.a, b: p });
        }}
        onMouseUp={() => {
          drag.current = false;
          if (
            sel !== null &&
            (sel.a[0] !== sel.b[0] || sel.a[1] !== sel.b[1]) &&
            s0 !== null &&
            s1 !== null
          ) {
            // Copied as it's let go, and the selection goes, as mIRC did.
            const out: string[] = [];
            for (let i = s0[0]; i <= s1[0]; i++) {
              const t = rowText(rows[i]);
              out.push(
                t.slice(
                  i === s0[0] ? s0[1] : 0,
                  i === s1[0] ? s1[1] + 1 : t.length,
                ),
              );
            }
            clip.text = out.join("\n");
          }
          setSel(null);
        }}
        onDoubleClick={(e) => onDoubleWord(word(e))}
        onWheel={(e) => setTop(top + (e.deltaY > 0 ? 3 : -3))}
      >
        {shown}
      </View>
      <View style={{ width: 16, flexShrink: 0 }}>
        <View style={{ position: "absolute", left: 0, top: 0 }}>
          <ScrollBar
            vertical
            length={view.h}
            view={visible}
            content={rows.length}
            pos={top}
            line={1}
            onScroll={setTop}
          />
        </View>
      </View>
    </View>
  );
}

// ---- the nick list

export function NickList({
  win,
  order,
  selected,
  onSelect,
  onOpen,
  onContext,
  width,
}: {
  win: Win;
  version: number;
  order: string;
  selected: Set<string>;
  onSelect: (s: Set<string>) => void;
  onOpen: (nick: string) => void;
  onContext: (x: number, y: number, nick: string | null) => void;
  width: number;
}) {
  const [view, setView] = useState({ w: 0, h: 0 });
  const [top, setTop] = useState(0);
  const members = [...win.members.values()].sort((a, b) => {
    const ra = rankOf(a, order);
    const rb = rankOf(b, order);
    if (ra !== rb) return ra - rb;
    const x = a.nick.toLowerCase();
    const y = b.nick.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const visible = Math.max(1, Math.floor((view.h - 2) / LH));
  const max = Math.max(0, members.length - visible);
  const t = Math.min(top, max);
  const anchor = useRef<string | null>(null);
  const hit = (e: PointerEvent): Member | null =>
    members[t + Math.floor((e.localY - 1) / LH)] ?? null;
  return (
    <View
      style={{
        width,
        flexShrink: 0,
        flexDirection: "row",
        bevel: "sunken",
        backgroundColor: WHITE,
      }}
    >
      <View
        style={{ flexGrow: 1, flexShrink: 1, paddingTop: 1 }}
        onLayout={(r) =>
          (r.w !== view.w || r.h !== view.h) && setView({ w: r.w, h: r.h })
        }
        onMouseDown={(e) => {
          const m = hit(e);
          if (e.button === 2) {
            const sel =
              m !== null && !selected.has(m.nick)
                ? new Set([m.nick])
                : selected;
            if (sel !== selected) onSelect(sel);
            return onContext(e.x, e.y, m?.nick ?? null);
          }
          if (m === null) return onSelect(new Set());
          if (e.ctrlKey) {
            const s = new Set(selected);
            if (s.has(m.nick)) s.delete(m.nick);
            else s.add(m.nick);
            anchor.current = m.nick;
            onSelect(s);
          } else if (e.shiftKey && anchor.current !== null) {
            const i = members.findIndex((x) => x.nick === anchor.current);
            const j = members.indexOf(m);
            const [a, b] = i < j ? [i, j] : [j, i];
            onSelect(
              new Set(members.slice(Math.max(0, a), b + 1).map((x) => x.nick)),
            );
          } else {
            anchor.current = m.nick;
            onSelect(new Set([m.nick]));
          }
        }}
        onDoubleClick={(e) => {
          const m = hit(e);
          if (m !== null) onOpen(m.nick);
        }}
        onWheel={(e) =>
          setTop(Math.max(0, Math.min(max, t + (e.deltaY > 0 ? 3 : -3))))
        }
      >
        {members.slice(t, t + visible + 1).map((m, i) => {
          const on = selected.has(m.nick);
          return (
            <View
              key={m.nick}
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                top: 1 + i * LH,
                height: LH,
                paddingLeft: 2,
                backgroundColor: on ? NAVY : WHITE,
              }}
            >
              <Text
                numberOfLines={1}
                style={{
                  fontFamily: "pixel-mono",
                  fontSize: SIZE,
                  color: on ? WHITE : BLACK,
                }}
              >
                {(m.prefixes[0] ?? "") + m.nick}
              </Text>
            </View>
          );
        })}
      </View>
      {members.length > visible ? (
        <View style={{ width: 16, flexShrink: 0 }}>
          <View style={{ position: "absolute", left: 0, top: 0 }}>
            <ScrollBar
              vertical
              length={view.h}
              view={visible}
              content={members.length}
              pos={t}
              line={1}
              onScroll={setTop}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

const rankOf = (m: Member, order: string) =>
  m.prefixes === "" ? order.length : order.indexOf(m.prefixes[0]);

// ---- the edit box

const CODES: Record<string, string> = {
  b: "\x02",
  k: "\x03",
  u: "\x1f",
  o: "\x0f",
  r: "\x16",
};
const SHOWN: Record<string, string> = {
  "\x02": "B",
  "\x03": "K",
  "\x1f": "U",
  "\x0f": "O",
  "\x16": "R",
  "\x01": "A",
  "\x07": "G",
};

type Box = {
  text: string;
  caret: number;
  history: string[];
  at: number;
  complete: { stem: string; i: number; start: number } | null;
};
const boxes = new WeakMap<Win, Box>();

export function EditBox({
  win,
  active,
  nicks,
  onEnter,
  onPage,
  onKey,
  testID,
}: {
  win: Win;
  active: boolean;
  /** For Tab: who there is to complete. */
  nicks: () => string[];
  onEnter: (text: string, ctrl: boolean) => void;
  onPage: (pages: number) => void;
  /** Keys it doesn't take. */
  onKey: (e: KeyEvent) => void;
  testID?: string;
}) {
  let box = boxes.get(win);
  if (box === undefined) {
    box = { text: "", caret: 0, history: [], at: 0, complete: null };
    boxes.set(win, box);
  }
  const b = box;
  const [, bump] = useState(0);
  const [blink, setBlink] = useState(true);
  const [w, setW] = useState(0);
  const [sx, setSx] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setBlink((x) => !x), 530);
    return () => clearInterval(t);
  }, [active]);
  const set = (text: string, caret: number) => {
    b.text = text;
    b.caret = Math.max(0, Math.min(text.length, caret));
    setBlink(true);
    bump((v) => v + 1);
  };
  const insert = (s: string) =>
    set(
      b.text.slice(0, b.caret) + s + b.text.slice(b.caret),
      b.caret + s.length,
    );
  const onKeyDown = (e: KeyEvent) => {
    const k = e.key;
    const take = () => e.stopPropagation();
    if (k !== "Tab") b.complete = null;
    if (
      e.ctrlKey &&
      !e.altKey &&
      k.length === 1 &&
      CODES[k.toLowerCase()] !== undefined
    ) {
      take();
      return insert(CODES[k.toLowerCase()]);
    }
    if (e.ctrlKey && (k === "v" || k === "V")) {
      take();
      return insert(clip.text.split("\n").join(" "));
    }
    if (e.shiftKey && k === "Insert") {
      take();
      return insert(clip.text.split("\n").join(" "));
    }
    switch (k) {
      case "Enter": {
        take();
        const t = b.text;
        if (t !== "") {
          b.history.push(t);
          if (b.history.length > 50) b.history.shift();
        }
        b.at = b.history.length;
        set("", 0);
        return onEnter(t, e.ctrlKey);
      }
      case "ArrowLeft":
        take();
        if (e.ctrlKey) {
          let i = b.caret;
          while (i > 0 && b.text[i - 1] === " ") i--;
          while (i > 0 && b.text[i - 1] !== " ") i--;
          return set(b.text, i);
        }
        return set(b.text, b.caret - 1);
      case "ArrowRight":
        take();
        if (e.ctrlKey) {
          let i = b.caret;
          while (i < b.text.length && b.text[i] !== " ") i++;
          while (i < b.text.length && b.text[i] === " ") i++;
          return set(b.text, i);
        }
        return set(b.text, b.caret + 1);
      case "Home":
        take();
        return set(b.text, 0);
      case "End":
        take();
        return set(b.text, b.text.length);
      case "Backspace":
        take();
        if (b.caret > 0)
          set(
            b.text.slice(0, b.caret - 1) + b.text.slice(b.caret),
            b.caret - 1,
          );
        return;
      case "Delete":
        take();
        return set(
          b.text.slice(0, b.caret) + b.text.slice(b.caret + 1),
          b.caret,
        );
      case "ArrowUp":
        take();
        if (b.at > 0) {
          b.at--;
          set(b.history[b.at], b.history[b.at].length);
        }
        return;
      case "ArrowDown":
        take();
        if (b.at < b.history.length) {
          b.at++;
          const t = b.history[b.at] ?? "";
          set(t, t.length);
        }
        return;
      case "PageUp":
        take();
        return onPage(-1);
      case "PageDown":
        take();
        return onPage(1);
      case "Escape":
        take();
        return set("", 0);
      case "Tab": {
        if (e.ctrlKey || e.altKey) return onKey(e);
        take();
        // The word before the caret completed to a nick there, again for the next.
        let c = b.complete;
        if (c === null) {
          let s = b.caret;
          while (s > 0 && b.text[s - 1] !== " ") s--;
          const stem = b.text.slice(s, b.caret);
          if (stem === "") return;
          c = { stem, i: -1, start: s };
        }
        const stem = c.stem.toLowerCase();
        const all = nicks().filter((n) => n.toLowerCase().startsWith(stem));
        if (all.length === 0) return;
        c.i = (c.i + (e.shiftKey ? all.length - 1 : 1)) % all.length;
        const nick = all[c.i];
        const end = b.text.indexOf(" ", c.start);
        const tail =
          end < 0 || end < b.caret ? b.text.slice(b.caret) : b.text.slice(end);
        set(b.text.slice(0, c.start) + nick + tail, c.start + nick.length);
        b.complete = c;
        return;
      }
    }
    if (k.length === 1 && !e.ctrlKey && !e.altKey) {
      take();
      return insert(k);
    }
    onKey(e);
  };
  // Scrolled so the caret shows.
  const room = Math.max(1, Math.floor((w - 4) / CW));
  let start = sx;
  if (b.caret < start) start = Math.max(0, b.caret - Math.floor(room / 3));
  else if (b.caret > start + room - 1) start = b.caret - room + 1;
  if (start !== sx) queueSet(setSx, start);
  const parts: ReactNode[] = [];
  const seg = b.text.slice(start, start + room + 1);
  let plain = "";
  let px = 0;
  const flush = (i: number) => {
    if (plain === "") return;
    parts.push(
      <View
        key={`p${i}`}
        style={{
          position: "absolute",
          left: 2 + px * CW,
          top: 2,
          width: plain.length * CW + 2,
          height: LH,
        }}
      >
        <Text
          style={{ fontFamily: "pixel-mono", fontSize: SIZE, color: BLACK }}
        >
          {plain}
        </Text>
      </View>,
    );
    px += plain.length;
    plain = "";
  };
  for (let i = 0; i < seg.length; i++) {
    const shown = SHOWN[seg[i]];
    if (shown === undefined) {
      plain += seg[i];
      continue;
    }
    flush(i);
    parts.push(
      <View
        key={`c${i}`}
        style={{
          position: "absolute",
          left: 2 + px * CW,
          top: 2,
          width: CW,
          height: LH,
          backgroundColor: BLACK,
        }}
      >
        <Text
          style={{ fontFamily: "pixel-mono", fontSize: SIZE, color: WHITE }}
        >
          {shown}
        </Text>
      </View>,
    );
    px++;
  }
  flush(seg.length);
  return (
    <View
      testID={testID}
      autoFocus={active}
      style={{ height: LH + 4, flexShrink: 0, backgroundColor: WHITE }}
      cursor={paintCursor("ibeam")}
      onLayout={(r) => r.w !== w && setW(r.w)}
      onKeyDown={onKeyDown}
      onMouseDown={(e) => {
        set(b.text, start + Math.round((e.localX - 2) / CW));
      }}
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 0,
          height: 1,
          backgroundColor: 0x808080,
        }}
      />
      {parts}
      {active && blink ? (
        <View
          style={{
            position: "absolute",
            left: 2 + (b.caret - start) * CW,
            top: 2,
            width: 1,
            height: LH,
            backgroundColor: BLACK,
          }}
        />
      ) : null}
    </View>
  );
}

/** A state change after this render. */
function queueSet<T>(f: (v: T) => void, v: T): void {
  void Promise.resolve().then(() => f(v));
}
