// Windows 95's controls, as Paint needs them, in Windows 95's colors
// whatever the desktop's look: menus (with shortcuts, check marks and
// submenus), scroll bars either way, dialogs, push buttons, text fields,
// radio buttons and check boxes. In the aero look they're Windows 7's
// (../../aero/controls.tsx has how those are drawn), but in apps that
// imitate a program of Windows 95's.
import { OwnedWindow } from "@/shell/owned-window";
import { systemSound } from "@/aud/sounds";
import { useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { bitmap, font, textWidth } from "@/fb";
import type { Surface } from "@/fb";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent, Style } from "@/react-fb";
import {
  clearInterval,
  clearTimeout,
  setInterval,
  setTimeout,
} from "@/globals";

import {
  BUTTON,
  CHANNEL,
  Ground,
  Imitation,
  MENU_BAR,
  SEGOE,
  SEVEN,
  SEVEN_FONT,
  SEVEN_TEXT,
  ScrollArrow,
  ScrollThumb,
  SevenMark,
  SevenTab,
  trackImage,
  Triangle,
  fieldStyle,
  pressOf,
  rowStyle,
  useControlColors,
  useSeven,
} from "../../aero/controls";
import { HOT, SELECTED } from "../../aero/glass";
import { aeroIcon } from "../../aero/icons";

export const FACE = 0xc0c0c0;
export const WHITE = 0xffffff;
export const BLACK = 0x000000;
export const SHADOW = 0x808080;
export const NAVY = 0x000080;
export const FONT = 13;

const glyph = (rows: string[], color = BLACK): Surface =>
  bitmap(rows, { k: color });

/** A box showing a surface pixel for pixel. */
export function Pixels({
  img,
  style,
  scale,
}: {
  img: Surface;
  style?: Style;
  scale?: number;
}) {
  const k = scale ?? 1;
  return (
    <View
      image={img}
      imageScale={k}
      style={{
        width: img.width * k,
        height: img.height * k,
        flexShrink: 0,
        ...style,
      }}
    />
  );
}

// ---- Text with an access key ----

/** A label with its access key (the letter after "&") underlined, as Windows draws menus and buttons. */
export function Mnemonic({
  label,
  color,
  embossed,
}: {
  label: string;
  color?: number;
  embossed?: boolean;
}) {
  const seven = useSeven();
  const at = label.indexOf("&");
  const text = at < 0 ? label : label.slice(0, at) + label.slice(at + 1);
  // (Windows 7 doesn't underline access keys until Alt is pressed.)
  if (seven)
    return (
      <Text
        numberOfLines={1}
        style={{
          ...SEVEN_TEXT,
          color: embossed ? SEVEN.gray : (color ?? BLACK),
        }}
      >
        {text}
      </Text>
    );
  const draw = (c: number, dx: number) => (
    <View
      style={{
        position: dx ? "absolute" : "relative",
        left: dx,
        top: dx,
        flexDirection: "row",
      }}
    >
      <Text style={{ color: c, fontSize: FONT }}>{text}</Text>
      {at >= 0 ? <Underline label={label} at={at} color={c} /> : null}
    </View>
  );
  if (!embossed) return draw(color ?? BLACK, 0);
  // Disabled: gray, with a white copy a pixel down and right.
  return (
    <View>
      {draw(WHITE, 1)}
      {draw(SHADOW, 0)}
    </View>
  );
}

const PIXEL = font("pixel", false, false);

function Underline({
  label,
  at,
  color,
}: {
  label: string;
  at: number;
  color: number;
}) {
  // Under the key: measured in MS Sans Serif, which Paint's labels are in.
  const left = Math.round(
    textWidth(label.slice(0, at).replace(/&/g, ""), FONT, PIXEL),
  );
  const w = Math.max(1, Math.round(textWidth(label[at + 1], FONT, PIXEL)));
  return (
    <View
      style={{
        position: "absolute",
        left,
        bottom: 1,
        width: w,
        height: 1,
        backgroundColor: color,
      }}
    />
  );
}

/** The key Alt opens a label with (lowercase), or "". */
export const accessKey = (label: string): string => {
  const at = label.indexOf("&");
  return at < 0 ? "" : label[at + 1].toLowerCase();
};

// ---- Menus ----

export type MenuItem = {
  label: string;
  shortcut?: string;
  onClick?: () => void;
  checked?: boolean;
  disabled?: boolean;
  separator?: boolean;
  help?: string;
  submenu?: MenuItem[];
  testID?: string;
};
export type Menu = { name: string; items: MenuItem[]; testID?: string };

export const ITEM_H = 18;
const SEP_H = 9;
export const CHECK = glyph([
  "......k",
  ".....kk",
  "k...kkk",
  "kk.kkk.",
  "kkkkk..",
  ".kkk...",
  "..k....",
]);
const CHECK_W = glyph(
  ["......k", ".....kk", "k...kkk", "kk.kkk.", "kkkkk..", ".kkk...", "..k...."],
  WHITE,
);
const CHECK_7 = glyph(
  ["......k", ".....kk", "k...kkk", "kk.kkk.", "kkkkk..", ".kkk...", "..k...."],
  0x0c12a1,
);
const SUB = glyph(["k...", "kk..", "kkk.", "kkkk", "kkk.", "kk..", "k..."]);
const SUB_W = glyph(
  ["k...", "kk..", "kkk.", "kkkk", "kkk.", "kk..", "k..."],
  WHITE,
);

/** The menu bar: each name, sunk while its menu is open. */
export function MenuBar({
  menus,
  open,
  setOpen,
  onPlace,
}: {
  menus: Menu[];
  open: string | null;
  setOpen: (m: string | null) => void;
  onPlace: (name: string, x: number) => void;
}) {
  const seven = useSeven();
  const [hover, setHover] = useState<string | null>(null);
  return (
    <View
      style={{
        flexDirection: "row",
        height: 19,
        alignItems: "center",
        paddingLeft: 1,
        flexShrink: 0,
        ...(seven ? { ...MENU_BAR, paddingLeft: 0 } : {}),
      }}
    >
      {menus.map((m) => (
        <View
          key={m.name}
          testID={m.testID}
          // The sunken edge (1 pixel) takes a pixel of padding, so the names don't move.
          style={{
            paddingX: 6,
            height: 18,
            justifyContent: "center",
            ...(seven
              ? // (Windows 7 has the names a pixel higher, and further apart.)
                { paddingX: 7, paddingBottom: 2 }
              : open === m.name
                ? { bevel: "status" as const, paddingX: 5 }
                : {}),
          }}
          onMouseDown={(e) => {
            e.stopPropagation();
            setOpen(open === m.name || justDismissed(m.name) ? null : m.name);
          }}
          onMouseEnter={() => {
            if (open !== null && open !== m.name) setOpen(m.name);
            if (seven) setHover(m.name);
          }}
          onMouseLeave={() => {
            if (seven) setHover(null);
          }}
          onLayout={(r) => onPlace(m.name, r.x)}
        >
          <Mnemonic label={m.name} />
          {/* Lit up over that, with the name again where it was: a border around it would move it. */}
          {seven && (open === m.name || hover === m.name) ? (
            <>
              <View
                style={{
                  position: "absolute",
                  left: 0,
                  top: 0,
                  right: 0,
                  bottom: 0,
                  borderWidth: 1,
                  borderRadius: 2,
                  borderColor: open === m.name ? SELECTED.edge : HOT.edge,
                  gradient: open === m.name ? SELECTED.gradient : HOT.gradient,
                }}
              />
              <View
                style={{
                  position: "absolute",
                  left: 7,
                  top: 0,
                  bottom: 2,
                  justifyContent: "center",
                }}
              >
                <Mnemonic label={m.name} />
              </View>
            </>
          ) : null}
        </View>
      ))}
    </View>
  );
}

export const itemTop = (items: MenuItem[], i: number, seven = false) =>
  items
    .slice(0, i)
    .reduce(
      (y, it) =>
        y +
        (it.separator ? (seven ? SEP_H_7 : SEP_H) : seven ? ITEM_H_7 : ITEM_H),
      3,
    );
/** Windows 7's: higher items, a gutter for check marks with a line along it. */
const ITEM_H_7 = 22;
const SEP_H_7 = 7;
const GUTTER = 28;

export function Dropdown({
  items,
  left,
  top,
  onPick,
  onHelp,
  sub,
  setSub,
  onWidth,
}: {
  items: MenuItem[];
  /** Where it goes in its parent (undefined: it's a window's whole content). */
  left?: number;
  top?: number;
  onPick: (it: MenuItem) => void;
  onHelp: (h: string | null) => void;
  sub?: number;
  setSub?: (i: number) => void;
  onWidth?: (w: number) => void;
}) {
  const seven = useSeven();
  const [hover, setHover] = useState(-1);
  const hasKeys = items.some((it) => it.shortcut);
  if (seven)
    return (
      <View
        style={{
          ...(left === undefined
            ? {}
            : { position: "absolute" as const, left, top }),
          backgroundColor: SEVEN.face,
          borderWidth: 1,
          borderColor: 0x979797,
          padding: 2,
          minWidth: 120,
        }}
        onLayout={(r) => onWidth && onWidth(r.w)}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <View
          style={{
            position: "absolute",
            left: 2 + GUTTER,
            top: 1,
            bottom: 1,
            width: 1,
            backgroundColor: 0xe2e3e3,
          }}
        />
        <View
          style={{
            position: "absolute",
            left: 3 + GUTTER,
            top: 1,
            bottom: 1,
            width: 1,
            backgroundColor: 0xffffff,
          }}
        />
        {items.map((it, i) => {
          if (it.separator)
            return (
              <View
                key={i}
                style={{ height: SEP_H_7, paddingTop: 3, paddingLeft: GUTTER }}
              >
                <View style={{ height: 1, backgroundColor: 0xe0e0e0 }} />
                <View style={{ height: 1, backgroundColor: 0xffffff }} />
              </View>
            );
          const lit = hover === i || sub === i;
          const color = it.disabled ? 0x9a9a9a : BLACK;
          return (
            <View
              key={i}
              testID={it.testID}
              style={{
                height: ITEM_H_7,
                flexDirection: "row",
                alignItems: "center",
                ...rowStyle({ hover: lit && !it.disabled }),
                ...(lit && it.disabled
                  ? {
                      borderAlpha: 255,
                      borderColor: 0xd8d8d8,
                      borderRadius: 3,
                      backgroundColor: 0xe9e9e9,
                    }
                  : {}),
              }}
              onMouseEnter={() => {
                setHover(i);
                onHelp(it.help ?? null);
                if (setSub) setSub(it.submenu ? i : -1);
              }}
              onMouseLeave={() => setHover(-1)}
              onMouseUp={() => {
                if (!it.disabled && !it.submenu) onPick(it);
              }}
            >
              <View
                style={{
                  width: GUTTER,
                  height: ITEM_H_7,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {it.checked ? (
                  <View
                    style={{
                      width: 20,
                      height: 20,
                      borderWidth: 1,
                      borderRadius: 3,
                      borderColor: HOT.edge,
                      gradient: SELECTED.gradient,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Pixels img={CHECK_7} />
                  </View>
                ) : null}
              </View>
              <View style={{ flexGrow: 1, paddingLeft: 5 }}>
                <Mnemonic label={it.label} color={color} />
              </View>
              {hasKeys ? (
                <View style={{ paddingLeft: 24, minWidth: 74 }}>
                  <Text numberOfLines={1} style={{ ...SEVEN_TEXT, color }}>
                    {it.shortcut ?? ""}
                  </Text>
                </View>
              ) : null}
              <View style={{ width: 20, alignItems: "center" }}>
                {it.submenu ? <Triangle way="right" color={color} /> : null}
              </View>
            </View>
          );
        })}
      </View>
    );
  return (
    <View
      style={{
        ...(left === undefined
          ? {}
          : { position: "absolute" as const, left, top }),
        backgroundColor: FACE,
        bevel: "window",
        padding: 3,
        minWidth: 80,
      }}
      onLayout={(r) => onWidth && onWidth(r.w)}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {items.map((it, i) => {
        if (it.separator)
          return (
            <View
              key={i}
              style={{ height: SEP_H, justifyContent: "center", paddingX: 0 }}
            >
              <View style={{ height: 1, backgroundColor: SHADOW }} />
              <View style={{ height: 1, backgroundColor: WHITE }} />
            </View>
          );
        const lit = hover === i || sub === i;
        const fg = lit ? WHITE : BLACK;
        return (
          <View
            key={i}
            testID={it.testID}
            style={{
              height: ITEM_H,
              flexDirection: "row",
              alignItems: "center",
              backgroundColor: lit ? NAVY : FACE,
            }}
            onMouseEnter={() => {
              setHover(i);
              onHelp(it.help ?? null);
              if (setSub) setSub(it.submenu ? i : -1);
            }}
            onMouseLeave={() => setHover(-1)}
            onMouseUp={() => {
              if (!it.disabled && !it.submenu) onPick(it);
            }}
          >
            <View style={{ width: 19, alignItems: "center" }}>
              {it.checked ? <Pixels img={lit ? CHECK_W : CHECK} /> : null}
            </View>
            <View style={{ flexGrow: 1 }}>
              <Mnemonic
                label={it.label}
                color={fg}
                embossed={it.disabled && !lit}
              />
            </View>
            {hasKeys ? (
              <View style={{ width: 70, paddingLeft: 14 }}>
                {it.shortcut ? (
                  <Text
                    style={{ fontSize: FONT, color: it.disabled ? SHADOW : fg }}
                  >
                    {it.shortcut}
                  </Text>
                ) : null}
              </View>
            ) : null}
            <View style={{ width: 17, alignItems: "center" }}>
              {it.submenu ? <Pixels img={lit ? SUB_W : SUB} /> : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/**
 * The menu a press outside it closed, and when. The desktop dismisses an
 * open menu before the app hears of the press, so a press on the open menu's
 * own name in the menu bar would open it again: that press finds it here.
 */
let dismissed = { name: "", at: -1e9 };
export const justDismissed = (name: string) =>
  dismissed.name === name && performance.now() - dismissed.at < 400;

/** A menu window's text: the app's window's isn't inherited. */
export const MENU_TEXT: Style = {
  fontFamily: "pixel",
  fontSize: FONT,
  color: BLACK,
};
/** The same in the look that's on. */
export const useMenuText = (): Style => (useSeven() ? SEVEN_TEXT : MENU_TEXT);

/**
 * The open menu's drop-down (and submenu), at (x, y) in the app's window:
 * popup windows of their own (the window manager asks the app to close them
 * on a press elsewhere).
 */
export function MenuPopup(props: {
  menu: Menu;
  x: number;
  y?: number;
  onClose: () => void;
  onHelp: (h: string | null) => void;
}) {
  // Another menu (sliding along the menu bar) is another window, where that menu goes, with no submenu open.
  return (
    <MenuWindows key={`${props.menu.name}@${props.x},${props.y}`} {...props} />
  );
}

function MenuWindows({
  menu,
  x,
  y,
  onClose,
  onHelp,
}: {
  menu: Menu;
  x: number;
  y?: number;
  onClose: () => void;
  onHelp: (h: string | null) => void;
}) {
  const seven = useSeven();
  const text = useMenuText();
  const top = y ?? 19;
  const [sub, setSub] = useState(-1);
  const [w, setW] = useState(0);
  const pick = (it: MenuItem) => {
    onClose();
    onHelp(null);
    if (it.onClick) it.onClick();
  };
  const s = sub >= 0 ? menu.items[sub] : undefined;
  const dismiss = () => {
    dismissed = { name: menu.name, at: performance.now() };
    onClose();
    onHelp(null);
  };
  return (
    <>
      <OwnedWindow
        kind="popup"
        x={x}
        y={top}
        onDismiss={dismiss}
        testID={menu.testID === undefined ? undefined : `${menu.testID}-popup`}
      >
        <View style={text}>
          <Dropdown
            items={menu.items}
            onPick={pick}
            onHelp={onHelp}
            sub={sub}
            setSub={setSub}
            onWidth={setW}
          />
        </View>
      </OwnedWindow>
      {s && s.submenu && w > 0 ? (
        <OwnedWindow
          key={sub}
          kind="popup"
          x={x + w - 3}
          y={top + itemTop(menu.items, sub, seven) - 3}
          onDismiss={dismiss}
        >
          <View style={text}>
            <Dropdown items={s.submenu} onPick={pick} onHelp={onHelp} />
          </View>
        </OwnedWindow>
      ) : null}
    </>
  );
}

// ---- Scroll bars ----

const ARROWS: Record<string, Surface> = {
  up: glyph(["...k...", "..kkk..", ".kkkkk.", "kkkkkkk"]),
  down: glyph(["kkkkkkk", ".kkkkk.", "..kkk..", "...k..."]),
  left: glyph(["...k", "..kk", ".kkk", "kkkk", ".kkk", "..kk", "...k"]),
  right: glyph(["k...", "kk..", "kkk.", "kkkk", "kkk.", "kk..", "k..."]),
};

/** A disabled scroll bar's arrows: gray, with a white copy a pixel down and right. */
const ARROWS_DISABLED: Record<string, Surface> = Object.fromEntries(
  Object.entries(ARROWS).map(([k, a]) => {
    const w = a.width + 1;
    const px = new Uint32Array(w * (a.height + 1));
    for (let y = 0; y < a.height; y++)
      for (let x = 0; x < a.width; x++)
        if (a.pixels[y * a.width + x] >>> 24)
          px[(y + 1) * w + x + 1] = (0xff000000 | WHITE) >>> 0;
    for (let y = 0; y < a.height; y++)
      for (let x = 0; x < a.width; x++)
        if (a.pixels[y * a.width + x] >>> 24)
          px[y * w + x] = (0xff000000 | SHADOW) >>> 0;
    return [k, { pixels: px, width: w, height: a.height + 1 }];
  }),
);

type Hold =
  | {
      kind: "back" | "fwd" | "pageBack" | "pageFwd";
      inside: boolean;
      target: number;
    }
  | { kind: "thumb"; at: number; pos: number };

/**
 * Windows 95's scroll bar, `length` long either way: arrows that repeat
 * while held, a dithered track that pages toward the pointer, a thumb to drag.
 * Shorter than two arrows, the arrows share the length (as Windows squashes
 * them), without their glyphs once there's no room for them.
 */
export function ScrollBar({
  vertical,
  length,
  view,
  content,
  pos,
  onScroll,
  line,
  testID,
  disabled,
}: {
  /** Drawn as Windows draws a scroll bar with nothing to scroll: gray arrows, no thumb, deaf to the mouse. */
  disabled?: boolean;
  vertical: boolean;
  length: number;
  view: number;
  content: number;
  pos: number;
  onScroll: (p: number) => void;
  line: number;
  testID?: string;
}) {
  const seven = useSeven();
  const [hold, setHold] = useState<Hold | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const max = Math.max(0, content - view);
  const arrowLen = Math.min(16, Math.max(0, Math.floor(length / 2)));
  const track = Math.max(0, length - 2 * arrowLen);
  const raw =
    content > 0 ? Math.max(8, Math.round((track * view) / content)) : 0;
  const thumb = raw <= track ? raw : 0;
  const thumbAt =
    max > 0 ? Math.round((Math.min(pos, max) / max) * (track - thumb)) : 0;
  const live = useRef({ pos, max, view, thumbAt, thumb, hold, onScroll });
  live.current = { pos, max, view, thumbAt, thumb, hold, onScroll };
  useEffect(() => () => clearTimeout(timer.current), []);

  const scrollTo = (p: number) => {
    const L = live.current;
    const next = Math.max(0, Math.min(L.max, Math.round(p)));
    L.pos = next;
    L.thumbAt = L.max > 0 ? Math.round((next / L.max) * (track - L.thumb)) : 0;
    L.onScroll(next);
  };
  const step = (h: Hold) => {
    const L = live.current;
    if (h.kind === "back") scrollTo(L.pos - line);
    else if (h.kind === "fwd") scrollTo(L.pos + line);
    else if (h.kind === "pageBack" && L.thumbAt > h.target)
      scrollTo(L.pos - L.view);
    else if (h.kind === "pageFwd" && L.thumbAt + L.thumb <= h.target)
      scrollTo(L.pos + L.view);
  };
  const repeat = (delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const h = live.current.hold;
      if (h === null || h.kind === "thumb") return;
      if (h.inside) step(h);
      repeat(50);
    }, delay);
  };
  const press = (h: Hold) => {
    live.current.hold = h;
    setHold(h);
    if (h.kind !== "thumb") {
      step(h);
      repeat(400);
    }
  };
  const release = () => {
    clearTimeout(timer.current);
    live.current.hold = null;
    setHold(null);
  };
  const along = (e: PointerEvent) => (vertical ? e.localY : e.localX);
  const moved = (e: PointerEvent) => {
    const h = live.current.hold;
    if (h === null) return;
    if (!(e.buttons & 1)) return release();
    if (h.kind === "thumb") {
      scrollTo(
        h.pos +
          (((vertical ? e.y : e.x) - h.at) * max) / Math.max(1, track - thumb),
      );
      return;
    }
    const r = e.rect;
    const inside =
      e.x >= r.x && e.x < r.x + r.w && e.y >= r.y && e.y < r.y + r.h;
    const target =
      h.kind === "pageBack" || h.kind === "pageFwd" ? along(e) : h.target;
    if (inside !== h.inside || target !== h.target) {
      const next = { ...h, inside, target };
      live.current.hold = next;
      setHold(next);
    }
  };
  const handlers = (start: (e: PointerEvent) => Hold) => ({
    onMouseDown: (e: PointerEvent) => {
      e.stopPropagation();
      if (e.button === 0 && !disabled) press(start(e));
    },
    onMouseMove: moved,
    onMouseUp: release,
  });
  const arrow = (kind: "back" | "fwd") => {
    const pressed = hold !== null && hold.kind === kind && hold.inside;
    const img = (disabled ? ARROWS_DISABLED : ARROWS)[
      vertical
        ? kind === "back"
          ? "up"
          : "down"
        : kind === "back"
          ? "left"
          : "right"
    ];
    if (seven)
      return (
        <ScrollArrow
          testID={testID && `${testID}-${kind}`}
          way={
            vertical
              ? kind === "back"
                ? "up"
                : "down"
              : kind === "back"
                ? "left"
                : "right"
          }
          pressed={pressed}
          disabled={disabled}
          style={{
            width: vertical ? 16 : arrowLen,
            height: vertical ? arrowLen : 16,
          }}
          {...handlers(() => ({ kind, inside: true, target: 0 }))}
        />
      );
    return (
      <View
        testID={testID && `${testID}-${kind}`}
        style={{
          width: vertical ? 16 : arrowLen,
          height: vertical ? arrowLen : 16,
          flexShrink: 0,
          backgroundColor: FACE,
          alignItems: "center",
          justifyContent: "center",
          ...(pressed
            ? { borderWidth: 1, borderColor: SHADOW }
            : { bevel: "window" as const }),
        }}
        {...handlers(() => ({ kind, inside: true, target: 0 }))}
      >
        {arrowLen >= 10 ? (
          <Pixels
            img={img}
            style={pressed ? { marginLeft: 2, marginTop: 2 } : undefined}
          />
        ) : null}
      </View>
    );
  };
  const held =
    hold !== null &&
    hold.kind !== "thumb" &&
    hold.inside &&
    ((hold.kind === "pageBack" && hold.target < thumbAt) ||
      (hold.kind === "pageFwd" && hold.target >= thumbAt + thumb));
  const span = (a: number, b: number): Style =>
    vertical
      ? { left: 0, right: 0, top: a, height: b }
      : { top: 0, bottom: 0, left: a, width: b };
  // Too short for its arrows (a window being laid out): just the face.
  if (length < 32)
    return (
      <View
        testID={testID}
        style={{
          width: vertical ? 16 : Math.max(0, length),
          height: vertical ? Math.max(0, length) : 16,
          backgroundColor: seven ? SEVEN.face : FACE,
        }}
      />
    );
  return (
    <View
      testID={testID}
      style={{
        flexDirection: vertical ? "column" : "row",
        width: vertical ? 16 : length,
        height: vertical ? length : 16,
      }}
    >
      {arrow("back")}
      <View
        style={{ flexGrow: 1, ...(seven ? {} : { dither: [WHITE, FACE] }) }}
        {...(seven ? trackImage(vertical) : {})}
        {...handlers((e) => {
          const p = along(e);
          if (thumb && p >= thumbAt && p < thumbAt + thumb)
            return { kind: "thumb", at: vertical ? e.y : e.x, pos };
          return {
            kind: p < thumbAt ? "pageBack" : "pageFwd",
            inside: true,
            target: p,
          };
        })}
      >
        {seven && thumb && !disabled ? (
          <ScrollThumb
            testID={testID && `${testID}-thumb`}
            vertical={vertical}
            length={thumb}
            held={hold?.kind === "thumb"}
            style={span(thumbAt, thumb)}
          />
        ) : null}
        {!seven && held && hold !== null ? (
          <View
            style={{
              position: "absolute",
              ...((hold as { kind: string }).kind === "pageBack"
                ? span(0, thumbAt)
                : span(thumbAt + thumb, Math.max(0, track - thumbAt - thumb))),
              dither: [BLACK, 0x3f3f3f],
            }}
          />
        ) : null}
        {!seven && thumb && !disabled ? (
          <View
            testID={testID && `${testID}-thumb`}
            style={{
              position: "absolute",
              ...span(thumbAt, thumb),
              backgroundColor: FACE,
              bevel: "window",
            }}
          />
        ) : null}
      </View>
      {arrow("fwd")}
    </View>
  );
}

// ---- Buttons ----

/** A push button: raised, pushed in while pressed; the default one has a black frame. */
export function PushButton({
  label,
  onClick,
  isDefault,
  width,
  height,
  disabled,
  testID,
  toggled,
}: {
  label: string | ReactNode;
  onClick?: () => void;
  isDefault?: boolean;
  width?: number;
  height?: number;
  disabled?: boolean;
  testID?: string;
  toggled?: boolean;
}) {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const pressed = (down && hover) || toggled;
  const seven = useSeven();
  const inner = seven ? (
    <View
      style={{
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        ...BUTTON[
          pressOf({
            hover,
            down,
            disabled,
            isDefault,
            toggled,
          })
        ],
      }}
    >
      {typeof label === "string" ? (
        <Mnemonic label={label} embossed={disabled} />
      ) : (
        label
      )}
    </View>
  ) : (
    <View
      style={{
        flexGrow: 1,
        alignItems: "center",
        justifyContent: "center",
        bevel: pressed ? "pressed" : "raised",
        ...(toggled && !(down && hover)
          ? { dither: [WHITE, FACE] as [number, number] }
          : { backgroundColor: FACE }),
      }}
    >
      <View style={pressed ? { marginLeft: 2, marginTop: 2 } : undefined}>
        {typeof label === "string" ? (
          <Mnemonic label={label} embossed={disabled} />
        ) : (
          label
        )}
      </View>
    </View>
  );
  return (
    <View
      testID={testID}
      style={{
        width: width ?? 75,
        height: height ?? 23,
        flexShrink: 0,
        ...(isDefault && !seven ? { borderWidth: 1, borderColor: BLACK } : {}),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button === 0 && !disabled) setDown(true);
      }}
      onMouseUp={() => setDown(false)}
      onClick={() => {
        if (!disabled && onClick) onClick();
      }}
    >
      {inner}
    </View>
  );
}

// ---- Radio buttons and check boxes ----

function radioArt(on: boolean): Surface {
  const out = new Uint32Array(144);
  for (let y = 0; y < 12; y++)
    for (let x = 0; x < 12; x++) {
      const d = Math.sqrt((x - 5.5) * (x - 5.5) + (y - 5.5) * (y - 5.5));
      const tl = x + y < 11;
      let c = -1;
      if (d < 6 && d >= 5) c = tl ? SHADOW : WHITE;
      else if (d < 5 && d >= 4) c = tl ? BLACK : FACE;
      else if (d < 4) c = on && d < 2 ? BLACK : WHITE;
      if (c >= 0) out[y * 12 + x] = (0xff000000 | c) >>> 0;
    }
  return { pixels: out, width: 12, height: 12 };
}
const RADIO = [radioArt(false), radioArt(true)];

export function Radio({
  label,
  on,
  onPick,
  testID,
}: {
  label: string;
  on: boolean;
  onPick: () => void;
  testID?: string;
}) {
  const seven = useSeven();
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{ flexDirection: "row", alignItems: "center", gap: 5, height: 18 }}
      onMouseDown={(e) => (e.stopPropagation(), onPick())}
      onMouseEnter={() => seven && setHover(true)}
      onMouseLeave={() => seven && setHover(false)}
    >
      {seven ? (
        <SevenMark round on={on} hover={hover} />
      ) : (
        <Pixels img={RADIO[on ? 1 : 0]} />
      )}
      <Mnemonic label={label} />
    </View>
  );
}

export function CheckBox({
  label,
  on,
  onToggle,
  testID,
}: {
  label: string;
  on: boolean;
  onToggle: () => void;
  testID?: string;
}) {
  const seven = useSeven();
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{ flexDirection: "row", alignItems: "center", gap: 5, height: 18 }}
      onMouseDown={(e) => (e.stopPropagation(), onToggle())}
      onMouseEnter={() => seven && setHover(true)}
      onMouseLeave={() => seven && setHover(false)}
    >
      {seven ? (
        <SevenMark on={on} hover={hover} />
      ) : (
        <View
          style={{
            width: 13,
            height: 13,
            backgroundColor: WHITE,
            bevel: "sunken",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {on ? <Pixels img={CHECK} /> : null}
        </View>
      )}
      <Mnemonic label={label} />
    </View>
  );
}

/** A group box: an etched frame with a caption over its top edge. */
/**
 * A vertical trackbar, as Windows 95 draws one: a sunken channel, a raised
 * thumb and ticks to its right. `value` is 0 (the bottom) to 1 (the top);
 * pressing anywhere on it or dragging the thumb sets it, and so do the
 * arrow keys (a tenth), Page Up/Down (a fifth), Home and End.
 */
export function Trackbar({
  value,
  onChange,
  onDone,
  length = 100,
  testID,
}: {
  value: number;
  onChange: (v: number) => void;
  /** A change is done: the thumb let go, or a key (Windows' volume sliders beep then). */
  onDone?: () => void;
  length?: number;
  testID?: string;
}) {
  const seven = useSeven();
  const [hover, setHover] = useState(false);
  const [held, setHeld] = useState(false);
  const THUMB = 11;
  const travel = length - THUMB;
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  const at = (e: PointerEvent) =>
    onChange(clamp(1 - (e.localY - THUMB / 2) / travel));
  const top = Math.round((1 - clamp(value)) * travel);
  const ticks = [0, 1, 2, 3, 4, 5].map((i) =>
    Math.round(THUMB / 2 + (i * travel) / 5),
  );
  return (
    <View
      testID={testID}
      style={{ width: 30, height: length }}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (seven) setHeld(true);
        at(e);
      }}
      onMouseMove={(e) => {
        if (e.buttons & 1) at(e);
      }}
      onMouseUp={() => {
        if (seven) setHeld(false);
        onDone?.();
      }}
      onMouseEnter={() => seven && setHover(true)}
      onMouseLeave={() => seven && setHover(false)}
      onKeyDown={(e) => {
        const step =
          e.key === "ArrowUp"
            ? 0.1
            : e.key === "ArrowDown"
              ? -0.1
              : e.key === "PageUp"
                ? 0.2
                : e.key === "PageDown"
                  ? -0.2
                  : null;
        if (step !== null) onChange(clamp(value + step));
        else if (e.key === "Home") onChange(1);
        else if (e.key === "End") onChange(0);
        else return;
        e.stopPropagation();
        onDone?.();
      }}
    >
      <View
        style={{
          position: "absolute",
          left: 9,
          top: THUMB / 2 - 2,
          width: 4,
          height: travel + 4,
          ...(seven
            ? CHANNEL
            : { bevel: "sunken" as const, backgroundColor: FACE }),
        }}
      />
      {ticks.map((y) => (
        <View
          key={y}
          style={{
            position: "absolute",
            left: 25,
            top: y,
            width: 4,
            height: 1,
            backgroundColor: seven ? 0xb6bdc4 : BLACK,
          }}
        />
      ))}
      <View
        style={{
          position: "absolute",
          left: 0,
          top,
          width: 22,
          height: THUMB,
          ...(seven
            ? BUTTON[held ? "pressed" : hover ? "hover" : "rest"]
            : { backgroundColor: FACE, bevel: "raised" as const }),
        }}
      />
    </View>
  );
}

export function Group({
  label,
  children,
  style,
}: {
  label: string;
  children?: ReactNode;
  style?: Style;
}) {
  const seven = useSeven();
  const ground = useContext(Ground);
  if (seven)
    return (
      <View style={{ paddingTop: 7, ...style }}>
        <View
          style={{
            flexGrow: 1,
            // (The frame is this box's own: one over it would take what's in it its clicks.)
            borderWidth: 1,
            borderColor: 0xd5dfe5,
            borderRadius: 3,
            paddingX: 8,
            paddingTop: 10,
            paddingBottom: 6,
            gap: 2,
          }}
        >
          {children}
        </View>
        <View
          style={{
            position: "absolute",
            left: 8,
            top: -1,
            paddingX: 3,
            backgroundColor: ground,
          }}
        >
          <Mnemonic label={label} />
        </View>
      </View>
    );
  return (
    <View style={{ paddingTop: 7, ...style }}>
      <View
        style={{
          flexGrow: 1,
          paddingX: 9,
          paddingTop: 11,
          paddingBottom: 7,
          gap: 2,
        }}
      >
        {/* The etched frame, as edge strips: absolute boxes are hit before the
            children, so a box over the whole group would take their clicks. */}
        <View
          style={{
            position: "absolute",
            left: 1,
            top: 1,
            right: 0,
            height: 1,
            backgroundColor: WHITE,
          }}
        />
        <View
          style={{
            position: "absolute",
            left: 1,
            bottom: 0,
            right: 0,
            height: 1,
            backgroundColor: WHITE,
          }}
        />
        <View
          style={{
            position: "absolute",
            left: 1,
            top: 1,
            bottom: 0,
            width: 1,
            backgroundColor: WHITE,
          }}
        />
        <View
          style={{
            position: "absolute",
            right: 0,
            top: 1,
            bottom: 0,
            width: 1,
            backgroundColor: WHITE,
          }}
        />
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            right: 1,
            height: 1,
            backgroundColor: SHADOW,
          }}
        />
        <View
          style={{
            position: "absolute",
            left: 0,
            bottom: 1,
            right: 1,
            height: 1,
            backgroundColor: SHADOW,
          }}
        />
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            bottom: 1,
            width: 1,
            backgroundColor: SHADOW,
          }}
        />
        <View
          style={{
            position: "absolute",
            right: 1,
            top: 0,
            bottom: 1,
            width: 1,
            backgroundColor: SHADOW,
          }}
        />
        {children}
      </View>
      <View
        style={{
          position: "absolute",
          left: 8,
          top: 0,
          paddingX: 2,
          backgroundColor: FACE,
        }}
      >
        <Mnemonic label={label} />
      </View>
    </View>
  );
}

/** An etched line across a dialog: shadow over white. */
export function Etched({ style }: { style?: Style }) {
  if (useSeven())
    return (
      <View style={{ height: 2, flexShrink: 0, ...style }}>
        <View style={{ height: 1, backgroundColor: SEVEN.line }} />
      </View>
    );
  return (
    <View style={{ height: 2, flexShrink: 0, ...style }}>
      <View style={{ height: 1, backgroundColor: SHADOW }} />
      <View style={{ height: 1, backgroundColor: WHITE }} />
    </View>
  );
}

// ---- Tabs ----

export const TAB_H = 20;
/** The page's raised edge's inner top-left color, which a tab's edge carries on (react-fb's LIGHT). */
const TAB_LIGHT = 0xdfdfdf;

/**
 * A tab's face, as comctl32 draws it: the page's raised edge (white, then
 * light, over the top and left; black, then shadow, down the right), open at
 * the bottom, its top corners cut: a white pixel at the left, a black one at
 * the right. The label sits 3 pixels below the top, so the selected tab's,
 * which stands 2 higher, is 2 higher than its neighbors'.
 */
export function TabFace({
  label,
  style,
  color,
}: {
  label: string;
  style: Style;
  color?: number;
}) {
  const seven = useSeven();
  if (seven)
    // (The one that's shown is the one that stands at the top.)
    return <SevenTab label={label} on={style.top === 0} style={style} />;
  const line = (s: Style, c: number) => (
    <View style={{ position: "absolute", backgroundColor: c, ...s }} />
  );
  return (
    <View
      style={{
        position: "absolute",
        alignItems: "center",
        backgroundColor: FACE,
        ...style,
      }}
    >
      {line({ left: 2, top: 0, right: 2, height: 1 }, WHITE)}
      {line({ left: 1, top: 1, width: 1, height: 1 }, WHITE)}
      {line({ left: 0, top: 2, width: 1, bottom: 0 }, WHITE)}
      {line({ left: 2, top: 1, right: 2, height: 1 }, TAB_LIGHT)}
      {line({ left: 1, top: 2, width: 1, bottom: 0 }, TAB_LIGHT)}
      {line({ right: 1, top: 1, width: 1, height: 1 }, BLACK)}
      {line({ right: 0, top: 2, width: 1, bottom: 0 }, BLACK)}
      {line({ right: 1, top: 2, width: 1, bottom: 0 }, SHADOW)}
      <View style={{ marginTop: 3 }}>
        {typeof color === "number" ? (
          <Text numberOfLines={1} style={{ color, fontSize: FONT }}>
            {label}
          </Text>
        ) : (
          <Mnemonic label={label} />
        )}
      </View>
    </View>
  );
}

/**
 * Windows 95's tab control: a row of tabs over a raised page. The selected
 * tab stands 2 pixels taller and wider than its neighbors, joined to the page.
 */
export function TabControl({
  tabs,
  selected,
  onSelect,
  children,
  style,
  testID,
}: {
  tabs: string[];
  selected: string;
  onSelect: (t: string) => void;
  children?: ReactNode;
  style?: Style;
  testID?: string;
}) {
  const [at, setAt] = useState<Record<string, [number, number]>>({});
  const place = at[selected];
  const seven = useSeven();
  return (
    <View testID={testID} style={{ flexGrow: 1, ...style }}>
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: TAB_H,
          bottom: 0,
          ...(seven
            ? {
                backgroundColor: WHITE,
                borderWidth: 1,
                borderColor: 0x898c95,
                // (The other looks' edge is 2 pixels.)
                padding: 1,
              }
            : { backgroundColor: FACE, bevel: "raised" as const }),
        }}
      >
        <Ground.Provider value={seven ? WHITE : FACE}>
          {children}
        </Ground.Provider>
      </View>
      <View
        style={{
          position: "absolute",
          left: 2,
          top: 0,
          height: TAB_H,
          flexDirection: "row",
        }}
      >
        {tabs.map((t) => (
          <View
            key={t}
            testID={testID && `${testID}-${t.replace(/&| /g, "")}`}
            style={{
              height: TAB_H,
              paddingX: 6,
              paddingTop: 2,
              justifyContent: "center",
            }}
            onMouseDown={(e) => {
              e.stopPropagation();
              if (e.button === 0) onSelect(t);
            }}
            onLayout={(r) =>
              setAt((p) =>
                p[t] && p[t][0] === r.x && p[t][1] === r.w
                  ? p
                  : { ...p, [t]: [r.x, r.w] },
              )
            }
          >
            {/* Sizes the tab; a face goes over it (the selected one's below, over its neighbors). */}
            <Mnemonic label={t} />
            {t === selected ? null : (
              <TabFace
                label={t}
                style={{ left: 0, right: 0, top: 2, bottom: 0 }}
              />
            )}
          </View>
        ))}
      </View>
      {place ? (
        <TabFace
          label={selected}
          style={{
            left: place[0],
            top: 0,
            width: place[1] + 4,
            height: TAB_H + (seven ? 1 : 2),
          }}
        />
      ) : null}
    </View>
  );
}

// ---- Text fields ----

/** A sunken white field to type in, with a caret while it has the keyboard. */
export function TextField({
  value,
  onChange,
  width,
  autoFocus,
  testID,
  onEnter,
}: {
  value: string;
  onChange: (v: string) => void;
  width: number;
  autoFocus?: boolean;
  testID?: string;
  onEnter?: () => void;
}) {
  const [focus, setFocus] = useState(false);
  const [blink, setBlink] = useState(true);
  const [caret, setCaret] = useState(value.length);
  const [all, setAll] = useState(autoFocus === true);
  const seven = useSeven();
  const { FONT, NAVY } = useControlColors();
  useEffect(() => {
    if (!focus) return;
    const t = setInterval(() => setBlink((b) => !b), 530);
    return () => clearInterval(t);
  }, [focus]);
  const at = Math.min(caret, value.length);
  const onKeyDown = (e: KeyEvent) => {
    setFocus(true);
    setBlink(true);
    // (The dialog's buttons'.)
    if (e.key === "Enter" || e.key === "Escape") return;
    e.stopPropagation();
    const k = e.key;
    let v = value;
    let c = at;
    if (all && (k.length === 1 || k === "Backspace" || k === "Delete")) {
      v = "";
      c = 0;
    }
    setAll(false);
    if (k === "Backspace" && !all) {
      if (c > 0) {
        v = v.slice(0, c - 1) + v.slice(c);
        c--;
      }
    } else if (k === "Delete" && !all) v = v.slice(0, c) + v.slice(c + 1);
    else if (k === "ArrowLeft") c = Math.max(0, c - 1);
    else if (k === "ArrowRight") c = Math.min(v.length, c + 1);
    else if (k === "Home") c = 0;
    else if (k === "End") c = v.length;
    else if (k.length === 1 && !e.ctrlKey && !e.altKey) {
      v = v.slice(0, c) + k + v.slice(c);
      c++;
    }
    setCaret(c);
    if (v !== value) onChange(v);
  };
  const before = value.slice(0, at);
  return (
    <View
      testID={testID}
      autoFocus={autoFocus}
      style={{
        width,
        height: 20,
        ...(seven
          ? { ...fieldStyle({ focus }), paddingX: 3 }
          : {
              backgroundColor: WHITE,
              bevel: "sunken" as const,
              paddingX: 2,
            }),
        justifyContent: "center",
        flexShrink: 0,
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && onEnter) onEnter();
        onKeyDown(e);
      }}
      onMouseDown={() => {
        setFocus(true);
        setAll(false);
        setCaret(value.length);
      }}
    >
      <View style={{ flexDirection: "row" }}>
        {all && focus && value ? (
          <Text style={{ fontSize: FONT, color: WHITE, backgroundColor: NAVY }}>
            {value}
          </Text>
        ) : (
          <>
            <Text style={{ fontSize: FONT, color: BLACK }}>{before}</Text>
            {focus && blink ? (
              <View style={{ width: 1, height: 13, backgroundColor: BLACK }} />
            ) : null}
            <Text style={{ fontSize: FONT, color: BLACK }}>
              {value.slice(at)}
            </Text>
          </>
        )}
      </View>
    </View>
  );
}

// ---- Dialogs ----

const CLOSE = glyph([
  "kk....kk",
  ".kk..kk.",
  "..kkkk..",
  "...kk...",
  "..kkkk..",
  ".kk..kk.",
  "kk....kk",
]);

/** A title bar: navy, the title in white bold, a close button. */
export function TitleBar({
  title,
  onClose,
  onDrag,
  active,
}: {
  title: string;
  onClose?: () => void;
  onDrag?: (dx: number, dy: number, done: boolean) => void;
  active?: boolean;
}) {
  const start = useRef<{ x: number; y: number } | null>(null);
  return (
    <View
      style={{
        height: 18,
        backgroundColor: active === false ? SHADOW : NAVY,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 3,
        paddingRight: 2,
        flexShrink: 0,
      }}
      onMouseDown={(e) => {
        e.stopPropagation();
        start.current = { x: e.x, y: e.y };
      }}
      onMouseMove={(e) => {
        if (start.current && e.buttons & 1 && onDrag)
          onDrag(e.x - start.current.x, e.y - start.current.y, false);
      }}
      onMouseUp={(e) => {
        if (start.current && onDrag)
          onDrag(e.x - start.current.x, e.y - start.current.y, true);
        start.current = null;
      }}
    >
      <View style={{ flexGrow: 1 }}>
        <Text
          numberOfLines={1}
          style={{
            fontSize: FONT,
            fontWeight: "bold",
            color: active === false ? FACE : WHITE,
          }}
        >
          {title}
        </Text>
      </View>
      {onClose ? (
        <View
          style={{
            width: 16,
            height: 14,
            backgroundColor: FACE,
            bevel: "window",
            alignItems: "center",
            justifyContent: "center",
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={onClose}
        >
          <Pixels img={CLOSE} />
        </View>
      ) : null}
    </View>
  );
}

/**
 * A modal dialog: centered in `area` (draggable by its title bar), over a
 * sheet that keeps the pointer from what is behind it (unless `modeless`).
 * Enter and Escape are its default and cancel buttons.
 */
export function Dialog({
  title,
  area,
  width,
  height,
  onClose,
  onEnter,
  children,
  testID,
  modeless,
  bodyStyle,
}: {
  title: string;
  area: { w: number; h: number };
  width: number;
  height: number;
  onClose: () => void;
  onEnter?: () => void;
  children?: ReactNode;
  testID?: string;
  modeless?: boolean;
  /** Over the body's style (padding 10): a property sheet's is narrower. */
  bodyStyle?: Style;
}) {
  const text = useMenuText();
  const { FACE } = useControlColors();
  const keys = (e: KeyEvent) => {
    e.stopPropagation();
    if (e.key === "Escape") onClose();
    else if (e.key === "Enter" && onEnter) onEnter();
  };
  // A dialog window over the app's: the window manager draws its title bar
  // and frame (the 6 and 18 pixels `width` and `height` count, as Windows
  // gives dialogs' sizes), centers it, and greys out the window a modal one
  // blocks.
  return (
    <OwnedWindow
      title={title}
      modal={!modeless}
      width={width - 6}
      height={height - 6 - 18}
      onClose={onClose}
      testID={testID}
    >
      {/* No autoFocus: a field inside may have it; without, the keys come here first. */}
      <View
        focusScope
        style={{
          flexGrow: 1,
          padding: 10,
          backgroundColor: FACE,
          ...text,
          ...bodyStyle,
        }}
        onKeyDown={keys}
      >
        {children}
      </View>
    </OwnedWindow>
  );
}

// The message box icons, drawn as Windows 95's: a red stop sign with an X,
// a yellow warning triangle, and a question mark in a speech balloon.
function iconArt(kind: "error" | "warning" | "question" | "info"): Surface {
  const px = new Uint32Array(32 * 32);
  const put = (x: number, y: number, c: number) => {
    if (x >= 0 && y >= 0 && x < 32 && y < 32)
      px[y * 32 + x] = (0xff000000 | c) >>> 0;
  };
  if (kind === "warning") {
    for (let y = 2; y < 30; y++) {
      const half = ((y - 2) * 15) / 27;
      for (
        let x = Math.round(16 - half) - 1;
        x <= Math.round(15 + half) + 1;
        x++
      ) {
        const edge =
          x <= Math.round(16 - half) || x >= Math.round(15 + half) || y === 29;
        put(x, y, edge ? BLACK : 0xffff00);
      }
    }
    for (let y = 10; y < 22; y++)
      for (let x = 15; x < 17; x++) put(x, y, BLACK);
    for (let y = 24; y < 27; y++)
      for (let x = 15; x < 17; x++) put(x, y, BLACK);
  } else {
    for (let y = 0; y < 32; y++)
      for (let x = 0; x < 32; x++) {
        const d = Math.sqrt((x - 14.5) * (x - 14.5) + (y - 14.5) * (y - 14.5));
        if (kind === "question" || kind === "info") {
          if (d < 14) put(x, y, d >= 13 ? BLACK : WHITE);
        } else if (d < 14) put(x, y, d >= 13 ? BLACK : 0xff0000);
      }
    if (kind === "error") {
      for (let i = -6; i <= 6; i++)
        for (let t = -1; t <= 1; t++) {
          put(15 + i + t, 15 + i, WHITE);
          put(15 + i + t, 15 - i, WHITE);
        }
    } else if (kind === "info") {
      for (let y = 7; y < 10; y++)
        for (let x = 14; x < 17; x++) put(x, y, NAVY);
      for (let y = 12; y < 23; y++)
        for (let x = 14; x < 17; x++) put(x, y, NAVY);
      for (let x = 12; x < 19; x++) put(x, 23, NAVY);
    } else {
      const q = [
        "..kkkkk..",
        ".kk...kk.",
        ".kk...kk.",
        "......kk.",
        ".....kk..",
        "....kk...",
        "....kk...",
        ".........",
        "....kk...",
        "....kk...",
      ];
      q.forEach((row, y) => {
        for (let x = 0; x < row.length; x++)
          if (row[x] === "k")
            for (let s = 0; s < 1; s++) put(11 + x, 9 + y, NAVY);
      });
    }
  }
  return { pixels: px, width: 32, height: 32 };
}
const ICONS: Record<string, Surface> = {};
export function messageIcon(
  k: "error" | "warning" | "question" | "info",
): Surface {
  if (ICONS[k] === undefined) ICONS[k] = iconArt(k);
  return ICONS[k];
}

/** The aero look's: Windows 7's own icons for them. */
export const sevenMessageIcon = (
  k: "error" | "warning" | "question" | "info",
): Surface | null =>
  aeroIcon(
    (
      {
        error: "aero_error",
        warning: "aero_warning",
        question: "aero_help",
        info: "aero_info",
      } as const
    )[k],
    32,
  );

/**
 * A message box's width for its text's lines: its frame (6), the body's
 * padding (2 x 10), the icon's indent (4), the icon (32) and the gap after it
 * (14), the longest line as it's drawn, and as much again as the indent on
 * the right.
 */
export const messageWidth = (lines: string[], seven = false): number =>
  6 +
  20 +
  4 +
  32 +
  14 +
  Math.ceil(
    Math.max(
      0,
      ...lines.map((l) =>
        seven ? textWidth(l, SEVEN_FONT, SEGOE) : textWidth(l, FONT, PIXEL),
      ),
    ),
  ) +
  (seven ? 34 : 14);

export type MessageSpec = {
  title: string;
  text: string;
  icon: "error" | "warning" | "question" | "info";
  buttons: { label: string; onClick: () => void }[];
  /** Which of them is the default: the first, if it isn't said. */
  usual?: number;
};

/** A message box: an icon, the text, a row of buttons. */
export function MessageBox({
  spec,
  area,
  onClose,
}: {
  spec: MessageSpec;
  area: { w: number; h: number };
  onClose: () => void;
}) {
  const seven = useSeven();
  const lines = spec.text.split("\n");
  const width = Math.max(
    240,
    Math.min(area.w - 20, messageWidth(lines, seven)),
    spec.buttons.length * 84 + 20,
  );
  const height = seven
    ? 24 + messageHeight(lines.length)
    : 96 + lines.length * 13;
  const press = (b: { onClick: () => void }) => {
    onClose();
    b.onClick();
  };
  // Windows 98's sounds for each kind (a question has none).
  useEffect(() => {
    if (spec.icon === "error" || spec.icon === "warning") systemSound("chord");
    else if (spec.icon === "info") systemSound("chimes");
  }, []);
  return (
    <Dialog
      title={spec.title}
      area={area}
      width={width}
      height={height}
      onClose={onClose}
      onEnter={() => press(spec.buttons[spec.usual ?? 0])}
      testID="paint-message"
      bodyStyle={seven ? { padding: 0 } : undefined}
    >
      {seven ? (
        <SevenMessage
          lines={lines}
          icon={spec.icon}
          buttons={spec.buttons.map((b) => ({
            label: b.label,
            testID: `paint-msg-${b.label.replace("&", "")}`,
            press: () => press(b),
          }))}
          usual={spec.usual}
        />
      ) : (
        <>
          <View
            style={{
              flexDirection: "row",
              gap: 14,
              flexGrow: 1,
              paddingLeft: 4,
            }}
          >
            <Pixels img={messageIcon(spec.icon)} />
            <View
              style={{ flexGrow: 1, flexShrink: 1, justifyContent: "center" }}
            >
              {lines.map((l, i) => (
                <Text key={i} style={{ fontSize: FONT }}>
                  {l || " "}
                </Text>
              ))}
            </View>
          </View>
          <View
            style={{ flexDirection: "row", justifyContent: "center", gap: 6 }}
          >
            {spec.buttons.map((b, i) => (
              <PushButton
                key={b.label}
                label={b.label}
                isDefault={i === (spec.usual ?? 0)}
                onClick={() => press(b)}
                testID={`paint-msg-${b.label.replace("&", "")}`}
              />
            ))}
          </View>
        </>
      )}
    </Dialog>
  );
}

/** What's in a Windows 7 message box of so many lines: how high it is. */
export const messageHeight = (lines: number): number =>
  Math.max(32, lines * 16) + 2 * 22 + 41;
/** Its content: the icon and the text on white, the buttons in a gray strip below, on the right. */
export function SevenMessage({
  lines,
  icon,
  buttons,
  usual = 0,
}: {
  lines: string[];
  icon: MessageSpec["icon"];
  buttons: { label: string; testID: string; press: () => void }[];
  /** Which is the default. */
  usual?: number;
}) {
  const img = sevenMessageIcon(icon) ?? messageIcon(icon);
  return (
    <View style={{ flexGrow: 1, backgroundColor: WHITE }}>
      <View
        style={{
          flexGrow: 1,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingX: 20,
        }}
      >
        <Pixels img={img} />
        <View style={{ flexGrow: 1, flexShrink: 1 }}>
          {lines.map((l, i) => (
            <View key={i} style={{ height: 16, justifyContent: "center" }}>
              <Text style={SEVEN_TEXT}>{l || " "}</Text>
            </View>
          ))}
        </View>
      </View>
      <View
        style={{
          height: 41,
          flexShrink: 0,
          flexDirection: "row",
          justifyContent: "flex-end",
          alignItems: "center",
          gap: 8,
          paddingRight: 10,
          backgroundColor: SEVEN.face,
        }}
      >
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            height: 1,
            backgroundColor: SEVEN.line,
          }}
        />
        {buttons.map((b, i) => (
          <PushButton
            key={b.label}
            label={b.label}
            isDefault={i === usual}
            onClick={b.press}
            testID={b.testID}
          />
        ))}
      </View>
    </View>
  );
}

/** An app (or a part of one) that imitates a program of Windows 95's: its controls look so whatever the desktop's look. */
export function imitating<P extends object>(
  App: (props: P) => ReactNode,
): (props: P) => ReactNode {
  return (props) => (
    <Imitation.Provider value>
      <App {...props} />
    </Imitation.Provider>
  );
}
