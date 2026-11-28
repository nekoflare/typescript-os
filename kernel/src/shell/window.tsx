// A window: a title bar to drag (double-click maximizes), minimize, maximize
// and close buttons, a grip to resize, and the app inside. Pressing anywhere
// in it raises and focuses it.
import { memo, useRef } from "react";
import type { ReactNode } from "react";
import { Text, View } from "../react-fb";
import type { PointerEvent } from "../react-fb";
import type { IconSpec } from "./ui";
import { AppIcon, Button } from "./ui";
import { C, useTheme } from "./theme";
import type { Win } from "./wm";
import { useWM } from "./wm";

export const TITLE_H = 30;

type Drag = { mode: "move" | "resize"; mx: number; my: number; x: number; y: number; w: number; h: number };

function TitleButton({ glyph, onClick, danger, testID }: { glyph: string; onClick: () => void; danger?: boolean; testID: string }) {
  return (
    <Button
      testID={testID}
      onClick={onClick}
      stopPropagation
      hoverColor={danger ? C.red : C.surface2}
      style={{ width: 26, height: 22, paddingX: 0, paddingY: 0, borderRadius: 6 }}
    >
      <Text style={{ fontSize: 15 }}>{glyph}</Text>
    </Button>
  );
}

type Props = { win: Win; active: boolean; area: { w: number; h: number }; icon: IconSpec; children?: ReactNode };

function WindowFrame({ win, active, area, icon, children }: Props) {
  const wm = useWM();
  const { theme } = useTheme();
  const drag = useRef<Drag | null>(null);
  const max = win.maximized;
  const x = max ? 0 : win.x;
  const y = max ? 0 : win.y;
  const w = max ? area.w : win.w;
  const h = max ? area.h : win.h;

  const start = (mode: Drag["mode"]) => (e: PointerEvent) => {
    if (e.button !== 0 || max) return;
    drag.current = { mode, mx: e.x, my: e.y, x: win.x, y: win.y, w: win.w, h: win.h };
  };
  const follow = (e: PointerEvent) => {
    const d = drag.current;
    if (d === null || !(e.buttons & 1)) return;
    if (d.mode === "move") wm.move(win.id, d.x + e.x - d.mx, d.y + e.y - d.my);
    else wm.resize(win.id, d.w + e.x - d.mx, d.h + e.y - d.my);
  };
  const stop = () => {
    drag.current = null;
  };

  const tid = `win-${win.app}`;
  return (
    <View
      testID={tid}
      style={{
        position: "absolute",
        left: x,
        top: y,
        width: w,
        height: h,
        backgroundColor: active ? C.surface1 : C.surface0,
        borderWidth: 1,
        borderColor: active ? theme.accent : C.surface2,
        borderRadius: max ? 0 : 10,
        shadow: active ? 14 : 6,
        padding: 4,
        paddingY: 3,
      }}
      focusScope
      autoFocus={active}
      onMouseDown={() => wm.focus(win.id)}
    >
      <View
        testID={`${tid}-title`}
        style={{ height: TITLE_H - 4, flexDirection: "row", alignItems: "center", gap: 8, paddingX: 6 }}
        onMouseDown={start("move")}
        onMouseMove={follow}
        onMouseUp={stop}
        onDoubleClick={() => wm.maximize(win.id)}
      >
        <AppIcon icon={icon} size={18} />
        <Text style={{ color: active ? C.text : C.subtext, fontWeight: "bold" }}>{win.title}</Text>
        <View style={{ flexGrow: 1 }} />
        <TitleButton testID={`${tid}-min`} glyph="−" onClick={() => wm.minimize(win.id)} />
        <TitleButton testID={`${tid}-max`} glyph={max ? "❐" : "□"} onClick={() => wm.maximize(win.id)} />
        <TitleButton testID={`${tid}-close`} glyph="×" danger onClick={() => wm.close(win.id)} />
      </View>
      <View style={{ flexGrow: 1, backgroundColor: C.base, borderRadius: max ? 0 : 7 }}>{children}</View>
      {max ? null : (
        <View
          testID={`${tid}-grip`}
          style={{ position: "absolute", right: 0, bottom: 0, width: 16, height: 16 }}
          onMouseDown={(e) => {
            start("resize")(e);
            e.stopPropagation();
            wm.focus(win.id);
          }}
          onMouseMove={follow}
          onMouseUp={stop}
        />
      )}
    </View>
  );
}

/** Re-renders only when its own window changes, not when another one moves. */
export const Window = memo(WindowFrame);
