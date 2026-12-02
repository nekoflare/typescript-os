// mIRC's windows inside its own (Windows' MDI): each with its frame, a
// small caption with its icon, title and buttons, moved by its caption and
// sized by its edges; minimized to a caption at the bottom; maximized, it
// fills mIRC's window and its caption goes into mIRC's title and menu bar.
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Surface } from "@/fb";
import { Text, View } from "@/react-fb";
import type { PointerEvent } from "@/react-fb";
import { PixelGlyph } from "@/shell/window";
import { paintCursor } from "@/shell/apps/paint/art";
import type { CursorName } from "@/shell/apps/paint/art";
import { FACE, NAVY, Pixels, SHADOW } from "@/shell/apps/paint/widgets";

export type Place = { x: number; y: number; w: number; h: number };
export const MIN_W = 160;
export const CAPTION = 18;
const MIN_H = CAPTION + 8;

/** A caption button: 16x14, raised, its glyph pushed in while pressed. */
export function CaptionButton({
  glyph,
  onClick,
  disabled,
}: {
  glyph: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const pressed = down && hover && !disabled;
  return (
    <View
      style={{
        width: 16,
        height: 14,
        backgroundColor: FACE,
        bevel: pressed ? "pressed" : "window",
        flexShrink: 0,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.button === 0) setDown(true);
      }}
      onMouseUp={() => setDown(false)}
      onClick={() => !disabled && onClick()}
    >
      <PixelGlyph name={glyph} shift={pressed ? 1 : 0} disabled={disabled} />
    </View>
  );
}

type Drag = {
  kind: "move" | "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
  mx: number;
  my: number;
  at: Place;
};

export function ChildFrame({
  title,
  icon,
  active,
  place,
  minimized,
  onFocus,
  onPlace,
  onMinimize,
  onMaximize,
  onRestore,
  onClose,
  onIconMenu,
  closeDisabled,
  children,
  testID,
}: {
  title: string;
  icon: Surface;
  active: boolean;
  place: Place;
  minimized: boolean;
  onFocus: () => void;
  onPlace: (p: Place) => void;
  onMinimize: () => void;
  onMaximize: () => void;
  onRestore: () => void;
  onClose: () => void;
  /** The icon was pressed: its window menu, at (x, y) on the screen. */
  onIconMenu: (x: number, y: number) => void;
  closeDisabled?: boolean;
  children?: ReactNode;
  testID?: string;
}) {
  const drag = useRef<Drag | null>(null);
  const start = (kind: Drag["kind"]) => (e: PointerEvent) => {
    e.stopPropagation();
    onFocus();
    if (e.button !== 0) return;
    // A copy: where it was when the drag began, whatever happens to `place` since.
    drag.current = {
      kind,
      mx: e.x,
      my: e.y,
      at: { x: place.x, y: place.y, w: place.w, h: place.h },
    };
  };
  const follow = (e: PointerEvent) => {
    const d = drag.current;
    if (d === null) return;
    if (!(e.buttons & 1)) {
      drag.current = null;
      return;
    }
    const dx = e.x - d.mx;
    const dy = e.y - d.my;
    let { x, y, w, h } = d.at;
    if (d.kind === "move") {
      x += dx;
      y += dy;
    } else {
      if (d.kind.includes("e")) w = Math.max(MIN_W, w + dx);
      if (d.kind.includes("s")) h = Math.max(MIN_H, h + dy);
      if (d.kind.includes("w")) {
        const nw = Math.max(MIN_W, w - dx);
        x += w - nw;
        w = nw;
      }
      if (d.kind.includes("n")) {
        const nh = Math.max(MIN_H, h - dy);
        y += h - nh;
        h = nh;
      }
    }
    onPlace({ x, y, w, h });
  };
  const stop = () => (drag.current = null);
  const edge = (kind: Drag["kind"], style: object, cursor: CursorName) => (
    <View
      key={kind}
      style={{ position: "absolute", ...style }}
      cursor={paintCursor(cursor)}
      onMouseDown={start(kind)}
      onMouseMove={follow}
      onMouseUp={stop}
    />
  );
  const caption = (
    <View
      style={{
        height: CAPTION,
        flexShrink: 0,
        flexDirection: "row",
        alignItems: "center",
        gap: 2,
        paddingLeft: 1,
        paddingRight: 2,
        backgroundColor: active ? NAVY : SHADOW,
      }}
      onMouseDown={start("move")}
      onMouseMove={follow}
      onMouseUp={stop}
      onDoubleClick={minimized ? onRestore : onMaximize}
    >
      <View
        style={{ width: 16, height: 16, flexShrink: 0 }}
        onMouseDown={(e) => {
          e.stopPropagation();
          onFocus();
          onIconMenu(e.x - e.localX, e.y - e.localY + 17);
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        <Pixels img={icon} />
      </View>
      <View style={{ flexGrow: 1, flexShrink: 1, paddingLeft: 1 }}>
        <Text
          numberOfLines={1}
          style={{
            fontSize: 13,
            fontWeight: "bold",
            color: active ? 0xffffff : FACE,
          }}
        >
          {title}
        </Text>
      </View>
      <View style={{ flexDirection: "row", flexShrink: 0 }}>
        <CaptionButton
          glyph={minimized ? "restore" : "min"}
          onClick={minimized ? onRestore : onMinimize}
        />
        <CaptionButton glyph="max" onClick={onMaximize} />
        <View style={{ width: 2 }} />
        <CaptionButton
          glyph="close"
          onClick={onClose}
          disabled={closeDisabled}
        />
      </View>
    </View>
  );
  if (minimized)
    return (
      <View
        testID={testID}
        style={{
          position: "absolute",
          left: place.x,
          top: place.y,
          width: MIN_W,
          height: CAPTION + 6,
          padding: 3,
          backgroundColor: FACE,
          bevel: "window",
        }}
        onMouseDown={onFocus}
      >
        {caption}
      </View>
    );
  return (
    <View
      testID={testID}
      focusScope
      style={{
        position: "absolute",
        left: place.x,
        top: place.y,
        width: place.w,
        height: place.h,
        padding: 4,
        backgroundColor: FACE,
        bevel: "window",
      }}
      onMouseDownCapture={() => !active && onFocus()}
    >
      {caption}
      <View style={{ flexGrow: 1, flexShrink: 1, marginTop: 1 }}>
        {children}
      </View>
      {edge("n", { left: 8, right: 8, top: 0, height: 4 }, "sizeNS")}
      {edge("s", { left: 8, right: 8, bottom: 0, height: 4 }, "sizeNS")}
      {edge("w", { left: 0, top: 8, bottom: 8, width: 4 }, "sizeWE")}
      {edge("e", { right: 0, top: 8, bottom: 8, width: 4 }, "sizeWE")}
      {edge("nw", { left: 0, top: 0, width: 8, height: 8 }, "sizeNWSE")}
      {edge("se", { right: 0, bottom: 0, width: 8, height: 8 }, "sizeNWSE")}
      {edge("ne", { right: 0, top: 0, width: 8, height: 4 }, "sizeNS")}
      {edge("sw", { left: 0, bottom: 0, width: 4, height: 8 }, "sizeWE")}
    </View>
  );
}
