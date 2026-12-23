// The notification area in the aero look: its icons in white, which light up
// under the pointer, and the frame of glass around what they open.
import { useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { IconName, Surface } from "@/fb";
import { iconImage } from "@/fb";
import { useTheme } from "../theme";
import {
  CLIENT_DARK,
  CLIENT_LIGHT,
  CORNER,
  OUTLINE,
  SHADOW,
  SHADOW_LOOK,
  TASKBAR_H,
  glassOf,
} from "./glass";
import { aeroIcon } from "./icons";
import { TrayHot } from "./taskbar";

/** A flyout's text. */
export const trayText = {
  color: 0x000000,
  fontFamily: "segoe",
  fontSize: 12,
} as const;

const whites = new WeakMap<Uint32Array, Surface>();
/**
 * An icon as Windows 7 has them there: white, as opaque as each of its pixels
 * is light or colorful (what's black in it is its outline, which fades).
 */
function white(s: Surface): Surface {
  let w = whites.get(s.pixels);
  if (w === undefined) {
    const pixels = s.pixels.map((p) => {
      const a = p >>> 24;
      if (a === 0) return 0;
      const light = Math.max((p >> 16) & 0xff, (p >> 8) & 0xff, p & 0xff);
      const k = Math.round((a * (90 + (light * 165) / 255)) / 255);
      return ((k << 24) | (k << 16) | (k << 8) | k) >>> 0;
    });
    w = { pixels, width: s.width, height: s.height };
    whites.set(s.pixels, w);
  }
  return w;
}

/** The small triangle that opens the icons that are hidden: rows of white over a dark line. */
function Chevron(): ReactNode {
  return (
    <View style={{ width: 8, height: 5, alignItems: "center" }}>
      {[2, 4, 6, 8].map((w, i) => (
        <View
          key={w}
          style={{
            width: w,
            height: 1,
            backgroundColor: 0xffffff - i * 0x070707,
          }}
        />
      ))}
      <View
        style={{
          width: 8,
          height: 1,
          backgroundColor: 0x000020,
          backgroundAlpha: 110,
        }}
      />
    </View>
  );
}

export function AeroTrayIcon({
  id,
  icon,
  open,
  onClick,
  onDoubleClick,
}: {
  id: string;
  /** One of Windows 7's own ("aero_tray_..."), drawn as it is; any other, which is made white; a few letters; or null, the triangle. */
  icon: IconName | Surface | { text: string } | null;
  open: boolean;
  onClick: () => void;
  onDoubleClick: () => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  let inside: ReactNode;
  if (icon === null) inside = <Chevron />;
  else if (typeof icon === "object" && "text" in icon)
    inside = <Text style={{ fontSize: 12, color: 0xffffff }}>{icon.text}</Text>;
  else {
    const own =
      typeof icon === "string" && icon.startsWith("aero_tray")
        ? aeroIcon(icon, 16)
        : null;
    const other = typeof icon === "string" ? iconImage(icon, 16) : icon;
    const image = own ?? (other === null ? null : white(other));
    inside =
      image === null ? null : (
        <View image={image} style={{ width: 16, height: 16 }} />
      );
  }
  return (
    <View
      testID={`tray-${id}`}
      style={{
        minWidth: 24,
        height: TASKBAR_H,
        alignItems: "center",
        justifyContent: "center",
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
    >
      {hover || open ? <TrayHot /> : null}
      {inside}
    </View>
  );
}

/** The light in a flyout's frame: along its top, and down its sides, where it's brightest a quarter of the way. */
const FLYOUT_LIGHT = [
  { at: 0, color: 0xffffff, alpha: 90 },
  { at: 0.12, color: 0xffffff, alpha: 100 },
  { at: 0.27, color: 0xffffff, alpha: 205 },
  { at: 0.28, color: 0xffffff, alpha: 88 },
  { at: 0.5, color: 0xffffff, alpha: 48 },
  { at: 0.75, color: 0xffffff, alpha: 8 },
  { at: 1, color: 0xffffff, alpha: 0 },
];

/** What an icon opens, over the taskbar: in a frame of glass. */
export function AeroFlyout({
  testID,
  bottom,
  left,
  right = 8,
  children,
}: {
  testID?: string;
  bottom: number;
  /** Where it is across: its left side, or how far its right one is from the screen's. */
  left?: number;
  right?: number;
  children: ReactNode;
}): ReactNode {
  const { theme } = useTheme();
  return (
    <View
      testID={testID}
      layer
      style={{
        position: "absolute",
        ...(left === undefined ? { right } : { left }),
        bottom: bottom + 7,
        padding: 5,
        glass: glassOf(theme, { radius: CORNER }),
        borderWidth: 1,
        borderColor: 0x000000,
        borderAlpha: OUTLINE.active,
        borderRadius: CORNER,
        innerBorder: { color: 0xffffff, alpha: OUTLINE.active },
        gradient: FLYOUT_LIGHT,
        shadow: SHADOW.active,
        shadowLook: SHADOW_LOOK.active,
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <View
        style={{
          borderWidth: 1,
          borderColor: CLIENT_LIGHT.color,
          borderAlpha: CLIENT_LIGHT.alpha,
        }}
      >
        <View
          style={{
            borderWidth: 1,
            borderColor: CLIENT_DARK.color,
            borderAlpha: CLIENT_DARK.alpha,
          }}
        >
          {children}
        </View>
      </View>
    </View>
  );
}

/** A flyout's content as Windows 7 has it: white, and at its foot, in pale blue, a link. */
export function FlyoutPage({
  testID,
  width,
  link,
  onLink,
  close,
  children,
}: {
  testID: string;
  width: number;
  link: string;
  onLink: () => void;
  close: () => void;
  children?: ReactNode;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      focusScope
      autoFocus
      style={{ ...trayText, width, backgroundColor: 0xffffff }}
      onKeyDown={(e) => e.key === "Escape" && close()}
    >
      <View style={{ padding: 14, gap: 6 }}>{children}</View>
      <View
        style={{
          height: 42,
          alignItems: "center",
          justifyContent: "center",
          gradient: [
            { at: 0, color: 0xccd9ea, alpha: 255 },
            { at: 0.024, color: 0xccd9ea, alpha: 255 },
            { at: 0.024, color: 0xf1f5fb, alpha: 255 },
            { at: 1, color: 0xf1f5fb, alpha: 255 },
          ],
        }}
      >
        <Text
          testID={`${testID}-link`}
          style={{ color: hover ? 0x3399ff : 0x0066cc }}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          onClick={() => {
            close();
            onLink();
          }}
        >
          {link}
        </Text>
      </View>
    </View>
  );
}
