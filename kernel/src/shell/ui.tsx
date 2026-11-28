// Small building blocks for the shell's UI.
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "../react-fb";
import type { PointerEvent, Style } from "../react-fb";
import { C, mix, useTheme } from "./theme";

type ButtonProps = {
  children?: ReactNode;
  onClick?: (e: PointerEvent) => void;
  style?: Style;
  /** Background at rest; hover and press lighten it. */
  color?: number;
  textColor?: number;
  hoverColor?: number;
  testID?: string;
  /** Keep the press from reaching ancestors (window dragging, menus closing). */
  stopPropagation?: boolean;
};

/** A box that lights up under the pointer and when pressed. */
export function Button({ children, onClick, style, color, textColor, hoverColor, testID, stopPropagation }: ButtonProps) {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const base = color ?? C.surface0;
  const bg = down ? mix(hoverColor ?? base, 0xffffff, 0.2) : hover ? hoverColor ?? mix(base, 0xffffff, 0.12) : color;
  return (
    <View
      testID={testID}
      style={{
        borderRadius: 6,
        paddingX: 10,
        paddingY: 4,
        alignItems: "center",
        justifyContent: "center",
        ...style,
        backgroundColor: bg,
        color: textColor ?? (style === undefined ? undefined : style.color),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setDown(false);
      }}
      onMouseDown={(e) => {
        if (e.button === 0) setDown(true);
        if (stopPropagation) e.stopPropagation();
      }}
      onMouseUp={() => setDown(false)}
      onClick={onClick}
    >
      {typeof children === "string" || typeof children === "number" ? <Text>{children}</Text> : children}
    </View>
  );
}

export type IconSpec = { glyph: string; color: number; mono?: boolean };

/** A rounded tile with a glyph: how apps look in menus and on the desktop. */
export function AppIcon({ icon, size }: { icon: IconSpec; size: number }) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size / 4),
        backgroundColor: icon.color,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text
        style={{
          color: C.crust,
          fontSize: Math.round(size * (icon.glyph.length > 1 ? 0.42 : 0.58)),
          fontWeight: "bold",
          fontFamily: icon.mono ? "monospace" : "sans-serif",
        }}
      >
        {icon.glyph}
      </Text>
    </View>
  );
}

/** A heading in an app's content. */
export function Heading({ children }: { children?: ReactNode }) {
  const { theme } = useTheme();
  return <Text style={{ color: theme.accent, fontWeight: "bold" }}>{children}</Text>;
}

/**
 * label .......... value, in `width` pixels (flex items don't shrink, so the
 * value needs a width to wrap in).
 */
export function Row({ label, width, children }: { label: string; width: number; children?: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", gap: 12 }}>
      <View style={{ width: 120 }}>
        <Text style={{ color: C.subtext }}>{label}</Text>
      </View>
      <View style={{ width: Math.max(40, width - 132) }}>{typeof children === "object" ? children : <Text>{children}</Text>}</View>
    </View>
  );
}

/** 1536 -> "1.5 KiB" */
export function bytes(n: number): string {
  const units = ["B", "KiB", "MiB", "GiB"];
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${u === 0 ? n : Math.round(n * 10) / 10} ${units[u]}`;
}

/**
 * A box whose content scrolls with the mouse wheel or by dragging the bar on
 * its right. It fills its parent (flexGrow).
 */
export function ScrollView({ children, testID }: { children?: ReactNode; testID?: string }) {
  const [offset, setOffset] = useState(0);
  const [view, setView] = useState(0);
  const [content, setContent] = useState(0);
  const drag = useRef<{ y: number; offset: number } | null>(null);
  const max = Math.max(0, content - view);
  const at = Math.min(offset, max);
  const scrollTo = (o: number) => setOffset(Math.max(0, Math.min(max, Math.round(o))));
  const thumb = view > 0 && content > view ? Math.max(24, Math.round((view * view) / content)) : 0;
  const thumbTop = max > 0 ? Math.round((at / max) * (view - thumb)) : 0;
  return (
    <View testID={testID} style={{ flexGrow: 1 }} onLayout={(r) => setView(r.h)} onWheel={(e) => scrollTo(at + e.deltaY)}>
      <View style={{ position: "absolute", left: 0, right: thumb ? 10 : 0, top: -at }} onLayout={(r) => setContent(r.h)}>
        {children}
      </View>
      {thumb ? (
        <View
          style={{ position: "absolute", right: 2, top: thumbTop, width: 6, height: thumb, borderRadius: 3, backgroundColor: C.surface2 }}
          onMouseDown={(e) => {
            drag.current = { y: e.y, offset: at };
            e.stopPropagation();
          }}
          onMouseMove={(e) => {
            const d = drag.current;
            if (d !== null && e.buttons & 1) scrollTo(d.offset + ((e.y - d.y) * max) / Math.max(1, view - thumb));
          }}
          onMouseUp={() => (drag.current = null)}
        />
      ) : null}
    </View>
  );
}
