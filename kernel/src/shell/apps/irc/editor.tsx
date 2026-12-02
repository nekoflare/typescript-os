// A multi-line edit control, as the scripts editor and Perform have: a
// caret, the arrows, Home and End, Page Up and Down, a vertical scroll bar.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import { clearInterval, setInterval } from "@/globals";
import { paintCursor } from "@/shell/apps/paint/art";
import { BLACK, ScrollBar, WHITE } from "@/shell/apps/paint/widgets";
import { CW, LH, SIZE, clip } from "./views";

export function MultiLine({
  value,
  onChange,
  width,
  height,
  autoFocus,
  testID,
}: {
  value: string;
  onChange: (v: string) => void;
  width: number;
  height: number;
  autoFocus?: boolean;
  testID?: string;
}) {
  const [caret, setCaret] = useState(0);
  const [top, setTop] = useState(0);
  const [sx, setSx] = useState(0);
  const [blink, setBlink] = useState(true);
  const [focus, setFocus] = useState(autoFocus === true);
  const goal = useRef(-1);
  useEffect(() => {
    if (!focus) return;
    const t = setInterval(() => setBlink((b) => !b), 530);
    return () => clearInterval(t);
  }, [focus]);
  const lines = value.split("\n");
  const starts: number[] = [];
  let at = 0;
  for (const l of lines) {
    starts.push(at);
    at += l.length + 1;
  }
  const c = Math.min(caret, value.length);
  let row = 0;
  while (row + 1 < starts.length && starts[row + 1] <= c) row++;
  const col = c - starts[row];
  const innerW = width - 16 - 4;
  const innerH = height - 4;
  const visible = Math.max(1, Math.floor(innerH / LH));
  const cols = Math.max(1, Math.floor(innerW / CW));

  const reveal = (r: number, cl: number) => {
    if (r < top) setTop(r);
    else if (r >= top + visible) setTop(r - visible + 1);
    if (cl < sx) setSx(Math.max(0, cl - 8));
    else if (cl >= sx + cols) setSx(cl - cols + 8);
  };
  const go = (i: number, keepGoal = false) => {
    const n = Math.max(0, Math.min(value.length, i));
    setCaret(n);
    setBlink(true);
    if (!keepGoal) goal.current = -1;
    let r = 0;
    while (r + 1 < starts.length && starts[r + 1] <= n) r++;
    reveal(r, n - starts[r]);
  };
  const edit = (text: string, to: number) => {
    onChange(text);
    setCaret(to);
    setBlink(true);
    goal.current = -1;
    const ls = text.slice(0, to).split("\n");
    reveal(ls.length - 1, ls[ls.length - 1].length);
  };
  const vertical = (d: number) => {
    const g = goal.current >= 0 ? goal.current : col;
    const r = Math.max(0, Math.min(lines.length - 1, row + d));
    go(starts[r] + Math.min(g, lines[r].length), true);
    goal.current = g;
  };
  const onKeyDown = (e: KeyEvent) => {
    const k = e.key;
    if (k === "Escape" || (k === "Enter" && e.ctrlKey)) return;
    if (k === "Tab") return;
    e.stopPropagation();
    setFocus(true);
    if (e.ctrlKey && (k === "v" || k === "V"))
      return edit(
        value.slice(0, c) + clip.text + value.slice(c),
        c + clip.text.length,
      );
    switch (k) {
      case "ArrowLeft":
        return go(c - 1);
      case "ArrowRight":
        return go(c + 1);
      case "ArrowUp":
        return vertical(-1);
      case "ArrowDown":
        return vertical(1);
      case "PageUp":
        return vertical(-visible);
      case "PageDown":
        return vertical(visible);
      case "Home":
        return go(e.ctrlKey ? 0 : starts[row]);
      case "End":
        return go(e.ctrlKey ? value.length : starts[row] + lines[row].length);
      case "Backspace":
        if (c > 0) edit(value.slice(0, c - 1) + value.slice(c), c - 1);
        return;
      case "Delete":
        if (c < value.length) edit(value.slice(0, c) + value.slice(c + 1), c);
        return;
      case "Enter":
        return edit(`${value.slice(0, c)}\n${value.slice(c)}`, c + 1);
    }
    if (k.length === 1 && !e.ctrlKey && !e.altKey)
      edit(value.slice(0, c) + k + value.slice(c), c + 1);
  };
  const click = (e: PointerEvent) => {
    setFocus(true);
    const r = Math.max(
      0,
      Math.min(lines.length - 1, top + Math.floor((e.localY - 2) / LH)),
    );
    go(
      starts[r] +
        Math.max(
          0,
          Math.min(lines[r].length, sx + Math.round((e.localX - 2) / CW)),
        ),
    );
  };
  const shown: ReactNode[] = [];
  for (let i = top; i < Math.min(lines.length, top + visible + 1); i++)
    shown.push(
      <View
        key={i}
        style={{
          position: "absolute",
          left: 2,
          top: 2 + (i - top) * LH,
          width: innerW,
          height: LH,
        }}
      >
        <Text
          style={{ fontFamily: "pixel-mono", fontSize: SIZE, color: BLACK }}
        >
          {lines[i].slice(sx, sx + cols + 1)}
        </Text>
      </View>,
    );
  return (
    <View
      testID={testID}
      style={{
        width,
        height,
        flexShrink: 0,
        flexDirection: "row",
        bevel: "sunken",
        backgroundColor: WHITE,
      }}
    >
      <View
        autoFocus={autoFocus}
        style={{ flexGrow: 1, flexShrink: 1 }}
        cursor={paintCursor("ibeam")}
        onKeyDown={onKeyDown}
        onMouseDown={click}
        onWheel={(e) =>
          setTop(
            Math.max(
              0,
              Math.min(
                Math.max(0, lines.length - visible),
                top + (e.deltaY > 0 ? 3 : -3),
              ),
            ),
          )
        }
      >
        {shown}
        {focus && blink && row >= top && row < top + visible && col >= sx ? (
          <View
            style={{
              position: "absolute",
              left: 2 + (col - sx) * CW,
              top: 2 + (row - top) * LH,
              width: 1,
              height: LH,
              backgroundColor: BLACK,
            }}
          />
        ) : null}
      </View>
      <ScrollBar
        vertical
        length={height - 4}
        view={visible}
        content={lines.length > visible ? lines.length + visible - 1 : 0}
        pos={top}
        line={1}
        onScroll={setTop}
      />
    </View>
  );
}
