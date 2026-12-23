// What dialogs with several controls are made of: which one has the keyboard (Tab goes
// from one to the next), lines of text to type in (passwords, too), and lists to choose
// from. Windows 95's (Windows 7's in the aero look), but for fields in the other looks'
// colors where they're asked for.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { font, textWidth } from "@/fb";
import type { IconName, Surface } from "@/fb";
import { clearInterval, setInterval } from "@/globals";
import { Text, View } from "@/react-fb";
import type { KeyEvent, Style } from "@/react-fb";
import {
  BLACK,
  FONT,
  NAVY,
  SHADOW,
  ScrollBar,
  WHITE,
} from "./apps/paint/widgets";
import {
  rowStyle,
  SEVEN,
  SEVEN_FONT,
  SevenHeader,
  SevenMark,
  VIEW_EDGE,
  HEADER_TEXT,
  fieldStyle,
  useControlColors,
  useSeven,
} from "./aero/controls";
import { AppIcon } from "./ui";

/** Which control has the keyboard. */
export type Form = {
  focus: string;
  setFocus(name: string): void;
  order: readonly string[];
};

export function useForm(order: readonly string[], first = order[0]): Form {
  const [focus, setFocus] = useState(first);
  return { focus, setFocus, order };
}

/** A form's controls: Tab moves among them, Enter and Escape are its buttons'. */
export function FormView({
  form,
  onEnter,
  onEscape,
  children,
  style,
  testID,
}: {
  form: Form;
  onEnter?: () => void;
  onEscape?: () => void;
  children?: ReactNode;
  style?: Style;
  testID?: string;
}) {
  const keys = (e: KeyEvent): void => {
    if (e.key === "Tab") {
      const n = form.order.length;
      const at = form.order.indexOf(form.focus);
      form.setFocus(form.order[(at + (e.shiftKey ? n - 1 : 1)) % n]);
    } else if (e.key === "Enter" && onEnter !== undefined) onEnter();
    else if (e.key === "Escape" && onEscape !== undefined) onEscape();
    else return;
    e.stopPropagation();
  };
  return (
    <View
      focusScope
      style={{ flexGrow: 1, ...style }}
      onKeyDown={keys}
      testID={testID}
    >
      {children}
    </View>
  );
}

const PIXEL = font("pixel", false, false);
/** Between a field's edge and its text. */
const PAD = 2;

/** How a field looks: colors, font and edge. */
export type FieldLook = {
  family: "pixel" | "sans-serif" | "segoe";
  size: number;
  height: number;
  color: number;
  background: number;
  mark: number;
  markText: number;
  dot: string;
  edge: Style;
};
/** Windows 7's, which FIELD_95 is in the aero look. */
export const FIELD_7: FieldLook = {
  family: "segoe",
  size: SEVEN_FONT,
  height: 20,
  color: BLACK,
  background: WHITE,
  mark: SEVEN.mark,
  markText: WHITE,
  dot: "\u25cf",
  edge: {},
};
export const FIELD_95: FieldLook = {
  family: "pixel",
  size: FONT,
  height: 20,
  color: BLACK,
  background: WHITE,
  mark: NAVY,
  markText: WHITE,
  dot: "*",
  edge: { bevel: "sunken" },
};

/** A line of text to type in. */
export function TextInput({
  form,
  name,
  value,
  onChange,
  width,
  password,
  look: asked = FIELD_95,
  disabled,
  testID,
  placeholder,
}: {
  form: Form;
  name: string;
  value: string;
  onChange: (v: string) => void;
  width: number;
  /** What's typed isn't shown. */
  password?: boolean;
  look?: FieldLook;
  disabled?: boolean;
  testID?: string;
  placeholder?: string;
}) {
  const seven = useSeven() && asked === FIELD_95;
  const look = seven ? FIELD_7 : asked;
  const [hover, setHover] = useState(false);
  const focused = form.focus === name && !disabled;
  const [blink, setBlink] = useState(true);
  const [caret, setCaret] = useState(value.length);
  /** Where the selection begins (it ends at the caret). */
  const [anchor, setAnchor] = useState(0);
  const was = useRef(false);
  // What Tab comes to is selected whole.
  useLayoutEffect(() => {
    if (focused && !was.current) {
      setAnchor(0);
      setCaret(value.length);
    }
    was.current = focused;
  }, [focused]);
  useEffect(() => {
    if (!focused) return;
    setBlink(true);
    const t = setInterval(() => setBlink((b) => !b), 530);
    return () => clearInterval(t);
  }, [focused, value, caret]);

  const face =
    look.family === "pixel" ? PIXEL : font(look.family, false, false);
  const shown = password ? look.dot.repeat(value.length) : value;
  const at = Math.min(caret, value.length);
  const from = Math.min(Math.min(anchor, value.length), at);
  const to = Math.max(Math.min(anchor, value.length), at);
  const x = (n: number): number =>
    Math.round(textWidth(shown.slice(0, n), look.size, face));
  const room = width - 2 * PAD - 4;
  // Scrolled as far as it has to be for the caret to be seen.
  const scroll = useRef(0);
  const cx = x(at);
  if (cx - scroll.current > room) scroll.current = cx - room;
  if (cx < scroll.current) scroll.current = cx;
  if (x(value.length) - scroll.current < room)
    scroll.current = Math.max(0, x(value.length) - room);

  // (Keys may come faster than it's drawn: they're for what it is by then.)
  const live = useRef({ value, at, anchor });
  live.current = { value, at, anchor };
  const onKeyDown = (e: KeyEvent): void => {
    if (disabled) return;
    const k = e.key;
    const l = live.current;
    const a = Math.min(l.anchor, l.value.length);
    const [first, last] = [Math.min(a, l.at), Math.max(a, l.at)];
    const move = (c: number): void => {
      l.at = c;
      setCaret(c);
      if (e.shiftKey) return;
      l.anchor = c;
      setAnchor(c);
    };
    const put = (v: string, c: number): void => {
      l.at = l.anchor = c;
      setCaret(c);
      setAnchor(c);
      if (v === l.value) return;
      l.value = v;
      onChange(v);
    };
    if (k === "ArrowLeft")
      move(first !== last && !e.shiftKey ? first : Math.max(0, l.at - 1));
    else if (k === "ArrowRight")
      move(
        first !== last && !e.shiftKey
          ? last
          : Math.min(l.value.length, l.at + 1),
      );
    else if (k === "Home") move(0);
    else if (k === "End") move(l.value.length);
    else if (k === "Backspace")
      put(
        l.value.slice(0, first === last ? Math.max(0, first - 1) : first) +
          l.value.slice(last),
        first === last ? Math.max(0, first - 1) : first,
      );
    else if (k === "Delete")
      put(
        l.value.slice(0, first) +
          l.value.slice(first === last ? last + 1 : last),
        first,
      );
    else if (e.ctrlKey && k.toLowerCase() === "a") {
      l.anchor = 0;
      l.at = l.value.length;
      setAnchor(0);
      setCaret(l.at);
    } else if ([...k].length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey)
      put(l.value.slice(0, first) + k + l.value.slice(last), first + k.length);
    else return;
    e.stopPropagation();
  };
  /** The place in the text nearest to x. */
  const near = (px: number): number => {
    let best = 0;
    for (let n = 1; n <= value.length; n++)
      if (Math.abs(x(n) - px) < Math.abs(x(best) - px)) best = n;
    return best;
  };
  const line = (text: string, color: number): ReactNode => (
    <Text style={{ fontSize: look.size, fontFamily: look.family, color }}>
      {text}
    </Text>
  );
  return (
    <View
      testID={testID}
      autoFocus={focused}
      cursor={undefined}
      style={{
        width,
        height: look.height,
        flexShrink: 0,
        backgroundColor: disabled ? 0xc0c0c0 : look.background,
        ...look.edge,
        ...(seven ? fieldStyle({ hover, focus: focused, disabled }) : {}),
      }}
      onMouseEnter={() => seven && setHover(true)}
      onMouseLeave={() => seven && setHover(false)}
      onKeyDown={onKeyDown}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (disabled || e.button !== 0) return;
        was.current = true;
        form.setFocus(name);
        const n = near(e.localX - PAD - 2 + scroll.current);
        setCaret(n);
        setAnchor(n);
      }}
      onMouseMove={(e) => {
        if (!disabled && e.buttons & 1 && focused)
          setCaret(near(e.localX - PAD - 2 + scroll.current));
      }}
      onDoubleClick={() => {
        setAnchor(0);
        setCaret(value.length);
      }}
    >
      <View
        style={{
          position: "absolute",
          left: PAD,
          top: 0,
          right: PAD,
          bottom: 0,
        }}
      >
        {/* As wide as its text, which is one line, however long: it scrolls, it doesn't wrap. */}
        <View
          style={{
            position: "absolute",
            left: -scroll.current,
            top: 0,
            bottom: 0,
            width: Math.max(room, x(shown.length)) + 4,
            flexDirection: "row",
            alignItems: "center",
          }}
        >
          {value === "" && placeholder !== undefined && !focused
            ? line(placeholder, SHADOW)
            : null}
          {focused && from !== to ? (
            <>
              {line(shown.slice(0, from), look.color)}
              <View style={{ backgroundColor: look.mark }}>
                {line(shown.slice(from, to), look.markText)}
              </View>
              {line(shown.slice(to), look.color)}
            </>
          ) : (
            line(shown === "" ? " " : shown, disabled ? SHADOW : look.color)
          )}
        </View>
        {focused && from === to && blink ? (
          <View
            style={{
              position: "absolute",
              left: cx - scroll.current,
              top: 2,
              bottom: 2,
              width: 1,
              backgroundColor: look.color,
            }}
          />
        ) : null}
      </View>
    </View>
  );
}

export type ListItem = {
  id: string;
  icon?: IconName | Surface;
  cells: string[];
  dim?: boolean;
};

const ROW = 17;

/** Windows 95's list: rows of cells, one of which is chosen; its height is a whole number of them. */
export function ListBox({
  form,
  name,
  items,
  widths,
  headers,
  selected,
  onSelect,
  onOpen,
  rows,
  testID,
  marks,
  next,
}: {
  form: Form;
  name: string;
  items: readonly ListItem[];
  /** The columns' widths (a scroll bar takes its room from the last). */
  widths: readonly number[];
  headers?: readonly string[];
  selected: string | null;
  onSelect: (id: string) => void;
  onOpen?: (id: string) => void;
  rows: number;
  testID?: string;
  /** Check boxes in front of them: those that are on. */
  marks?: { on: ReadonlySet<string>; toggle: (id: string) => void };
  /** The control that a click on an item goes on to (the list otherwise). */
  next?: string;
}) {
  const seven = useSeven();
  const { FONT } = useControlColors();
  const [hover, setHover] = useState<string | null>(null);
  const [top, setTop] = useState(0);
  const focused = form.focus === name;
  const max = Math.max(0, items.length - rows);
  const first = Math.min(top, max);
  const index = items.findIndex((i) => i.id === selected);
  useEffect(() => {
    if (index < 0) return;
    if (index < first) setTop(index);
    else if (index >= first + rows) setTop(index - rows + 1);
  }, [index, items.length]);
  const total = widths.reduce((a, b) => a + b, 0) + 4;
  const bar = items.length > rows;
  const pick = (i: number): void => {
    if (items.length > 0)
      onSelect(items[Math.max(0, Math.min(items.length - 1, i))].id);
  };
  const typed = useRef({ text: "", at: 0 });
  const onKeyDown = (e: KeyEvent): void => {
    const k = e.key;
    if (k === "ArrowDown") pick(index + 1);
    else if (k === "ArrowUp") pick(index - 1);
    else if (k === "PageDown") pick(index + rows);
    else if (k === "PageUp") pick(index - rows);
    else if (k === "Home") pick(0);
    else if (k === "End") pick(items.length - 1);
    else if (k === " " && marks !== undefined && selected !== null)
      marks.toggle(selected);
    else if (k.length === 1 && !e.ctrlKey && !e.altKey && marks === undefined) {
      const t = typed.current;
      t.text =
        performance.now() - t.at < 900
          ? t.text + k.toLowerCase()
          : k.toLowerCase();
      t.at = performance.now();
      const found = items.findIndex((i) =>
        i.cells[0].toLowerCase().startsWith(t.text),
      );
      if (found >= 0) pick(found);
    } else return;
    e.stopPropagation();
  };
  return (
    <View
      testID={testID}
      autoFocus={focused}
      style={{
        width: total,
        height: rows * ROW + 4 + (headers === undefined ? 0 : 18),
        flexShrink: 0,
        backgroundColor: WHITE,
        // (The other looks' edge is 2 pixels.)
        ...(seven
          ? { ...VIEW_EDGE, padding: 1 }
          : { bevel: "sunken" as const }),
      }}
      onKeyDown={onKeyDown}
      onMouseDown={(e) => {
        e.stopPropagation();
        form.setFocus(name);
      }}
      onWheel={(e) =>
        setTop(Math.max(0, Math.min(max, first + (e.deltaY > 0 ? 3 : -3))))
      }
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          right: bar ? 16 : 0,
          bottom: 0,
        }}
      >
        {headers === undefined ? null : (
          <View style={{ height: 18, flexDirection: "row", flexShrink: 0 }}>
            {headers.map((h, i) => {
              const size: Style = {
                width: i === headers.length - 1 ? undefined : widths[i],
                flexGrow: i === headers.length - 1 ? 1 : 0,
                height: 18,
                paddingX: 5,
              };
              return seven ? (
                <SevenHeader key={h} style={size}>
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: FONT, color: HEADER_TEXT }}
                  >
                    {h}
                  </Text>
                </SevenHeader>
              ) : (
                <View
                  key={h}
                  style={{
                    width: i === headers.length - 1 ? undefined : widths[i],
                    flexGrow: i === headers.length - 1 ? 1 : 0,
                    height: 18,
                    backgroundColor: 0xc0c0c0,
                    bevel: "raised",
                    paddingX: 5,
                    justifyContent: "center",
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: FONT, color: BLACK }}
                  >
                    {h}
                  </Text>
                </View>
              );
            })}
          </View>
        )}
        {items.slice(first, first + rows).map((it) => {
          const on = it.id === selected;
          const color = it.dim ? SHADOW : on && !seven ? WHITE : BLACK;
          return (
            <View
              key={it.id}
              testID={testID === undefined ? undefined : `${testID}-${it.id}`}
              style={{
                height: ROW,
                flexDirection: "row",
                alignItems: "center",
                backgroundColor:
                  on && !seven ? (focused ? NAVY : SHADOW) : undefined,
                flexShrink: 0,
                ...(seven
                  ? rowStyle({ on, hover: hover === it.id, dim: !focused })
                  : {}),
              }}
              onMouseEnter={() => seven && setHover(it.id)}
              onMouseLeave={() => seven && setHover(null)}
              onMouseDown={(e) => {
                if (e.button !== 0) return;
                onSelect(it.id);
                if (next === undefined) return;
                e.stopPropagation();
                form.setFocus(next);
              }}
              onDoubleClick={() => onOpen?.(it.id)}
            >
              {it.cells.map((c, i) => (
                <View
                  key={i}
                  style={{
                    width: widths[i],
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingX: 3,
                    flexShrink: i === it.cells.length - 1 ? 1 : 0,
                  }}
                >
                  {i === 0 && marks !== undefined ? (
                    <Mark
                      on={marks.on.has(it.id)}
                      toggle={() => marks.toggle(it.id)}
                    />
                  ) : null}
                  {i === 0 && it.icon !== undefined ? (
                    <AppIcon icon={it.icon} size={16} />
                  ) : null}
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: FONT, color, flexShrink: 1 }}
                  >
                    {c}
                  </Text>
                </View>
              ))}
            </View>
          );
        })}
      </View>
      {bar ? (
        <View style={{ position: "absolute", right: 0, top: 0 }}>
          <ScrollBar
            vertical
            length={rows * ROW + (headers === undefined ? 0 : 18)}
            view={rows}
            content={items.length}
            pos={first}
            onScroll={setTop}
            line={1}
            testID={testID === undefined ? undefined : `${testID}-bar`}
          />
        </View>
      ) : null}
    </View>
  );
}

function Mark({ on, toggle }: { on: boolean; toggle: () => void }) {
  if (useSeven())
    return (
      <View
        onMouseDown={(e) => {
          if (e.button === 0) toggle();
        }}
      >
        <SevenMark on={on} />
      </View>
    );
  return (
    <View
      style={{
        width: 13,
        height: 13,
        backgroundColor: WHITE,
        bevel: "sunken",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
      onMouseDown={(e) => {
        if (e.button === 0) toggle();
      }}
    >
      {on ? (
        <Text style={{ fontSize: 11, color: BLACK, fontWeight: "bold" }}>
          ✓
        </Text>
      ) : null}
    </View>
  );
}
