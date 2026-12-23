// The menus the shell opens in the aero look (the desktop's, an icon's, Shut
// down's): Windows 7's, with a gutter for check marks behind a line, and what's
// under the pointer in a light blue box with round corners.
import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Text, View, pose } from "@/react-fb";
import { animate, linear } from "@/motion";
import type { MenuItem } from "../apps/paint/widgets";
import { HOT } from "./glass";

const ITEM_H = 22;
const SEPARATOR_H = 7;
/** The menu's edge: its line and the room inside it. */
const EDGE = 3;
const GUTTER = 26;
export const MENU_W = 180;
/** The shadow of the layer a menu is in. */
export const MENU_SHADOW = 5;
export const MENU_SHADOW_LOOK = { depth: 3, x: 2, y: 2, alpha: 115 };
/** How long one takes to fade in (ms). */
const FADE_MS = 150;

export const aeroItemTop = (items: MenuItem[], i: number): number =>
  items
    .slice(0, i)
    .reduce((y, it) => y + (it.separator ? SEPARATOR_H : ITEM_H), EDGE);
export const aeroMenuHeight = (items: MenuItem[]): number =>
  aeroItemTop(items, items.length) + EDGE;

/** A label without its access key's mark (Windows 7 shows them only once Alt is pressed). */
const plain = (label: string): string => label.replace("&", "");

/** The triangle of an item with a submenu, as columns. */
export function Arrow({
  color,
  rows = 7,
}: {
  color: number;
  /** How high it is (an odd number). */
  rows?: number;
}): ReactNode {
  const columns = Array.from(
    { length: (rows + 1) / 2 },
    (_, i) => rows - 2 * i,
  );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", height: rows }}>
      {columns.map((h) => (
        <View key={h} style={{ width: 1, height: h, backgroundColor: color }} />
      ))}
    </View>
  );
}

/** A check mark, in the blue box around it. */
function Check(): ReactNode {
  return (
    <View
      style={{
        width: 20,
        height: 20,
        borderWidth: 1,
        borderColor: HOT.edge,
        borderRadius: 3,
        gradient: HOT.gradient,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text style={{ fontSize: 13, color: 0x0c12a1 }}>✓</Text>
    </View>
  );
}

/** A menu: `sub` is the item whose submenu is open. */
export function AeroMenu({
  items,
  onPick,
  sub,
  setSub,
  width = MENU_W,
}: {
  items: MenuItem[];
  onPick: (it: MenuItem) => void;
  sub?: number;
  setSub?: (i: number) => void;
  width?: number;
}) {
  const [hover, setHover] = useState(-1);
  const inside = aeroMenuHeight(items) - 2 * EDGE;
  return (
    <View
      style={{
        width,
        backgroundColor: 0xf0f0f0,
        borderWidth: 1,
        borderColor: 0x979797,
        innerBorder: { color: 0xf5f5f5, alpha: 255 },
        padding: EDGE - 1,
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {/* The gutter's line: dark, and light beside it. (In a box that leaves its room to the items, which are painted over it.) */}
      <View style={{ height: inside, marginBottom: -inside }}>
        <View
          style={{
            position: "absolute",
            left: GUTTER,
            top: 0,
            height: inside,
            width: 2,
            flexDirection: "row",
          }}
        >
          <View style={{ width: 1, backgroundColor: 0xe2e3e3 }} />
          <View style={{ width: 1, backgroundColor: 0xffffff }} />
        </View>
      </View>
      {items.map((it, i) => {
        if (it.separator)
          return (
            <View
              key={i}
              style={{
                height: SEPARATOR_H,
                paddingLeft: GUTTER,
                paddingTop: 3,
              }}
            >
              <View style={{ height: 1, backgroundColor: 0xe0e0e0 }} />
              <View style={{ height: 1, backgroundColor: 0xffffff }} />
            </View>
          );
        const lit = hover === i || sub === i;
        return (
          <View
            key={i}
            testID={it.testID}
            style={{
              height: ITEM_H,
              flexDirection: "row",
              alignItems: "center",
              // (Text is a pixel above the middle, as Windows sets it.)
              paddingBottom: 2,
              borderWidth: 1,
              borderColor: HOT.edge,
              borderAlpha: lit ? 255 : 0,
              borderRadius: 3,
              innerBorder: lit ? HOT.light : undefined,
              // (What can't be chosen is gray under the pointer.)
              gradient: lit
                ? it.disabled
                  ? [
                      { at: 0, color: 0xffffff, alpha: 120 },
                      { at: 1, color: 0xe4e4e4, alpha: 120 },
                    ]
                  : HOT.gradient
                : undefined,
            }}
            onMouseEnter={() => {
              setHover(i);
              setSub?.(it.submenu && !it.disabled ? i : -1);
            }}
            onMouseLeave={() => setHover(-1)}
            onMouseUp={() => {
              if (!it.disabled && !it.submenu) onPick(it);
            }}
          >
            <View style={{ width: GUTTER + 5 }}>
              {it.checked ? <Check /> : null}
            </View>
            <View style={{ flexGrow: 1 }}>
              <Text
                numberOfLines={1}
                style={{
                  fontFamily: "segoe",
                  fontSize: 12,
                  color: it.disabled ? 0x6d6d6d : 0x000000,
                }}
              >
                {plain(it.label)}
              </Text>
            </View>
            {it.shortcut ? (
              <Text
                style={{
                  fontFamily: "segoe",
                  fontSize: 12,
                  color: it.disabled ? 0x6d6d6d : 0x000000,
                  paddingRight: 10,
                }}
              >
                {it.shortcut}
              </Text>
            ) : null}
            <View style={{ width: 14 }}>
              {it.submenu ? (
                <Arrow color={it.disabled ? 0x6d6d6d : 0x212121} />
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/** A tooltip: white to light blue, a gray line, round corners. */
export function AeroTip({ text }: { text: string }): ReactNode {
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: 0x767676,
        borderRadius: 3,
        gradient: [
          { at: 0, color: 0xffffff, alpha: 255 },
          { at: 1, color: 0xe4e5f0, alpha: 255 },
        ],
        shadow: 4,
        paddingHorizontal: 7,
        paddingVertical: 3,
      }}
    >
      <Text
        numberOfLines={1}
        style={{ fontFamily: "segoe", fontSize: 12, color: 0x575757 }}
      >
        {text}
      </Text>
    </View>
  );
}

/** A menu's place, in which it fades in (where there's a compositor to do that). */
export function FadeIn({
  testID,
  left,
  top,
  children,
}: {
  testID: string;
  left: number;
  top: number;
  children: ReactNode;
}): ReactNode {
  const box = useRef<unknown>(null);
  useLayoutEffect(
    () =>
      animate(FADE_MS, linear, (t) => {
        if (box.current !== null)
          pose(box.current, t === 1 ? null : { opacity: t });
      }),
    [],
  );
  return (
    <View
      ref={box}
      testID={testID}
      layer
      style={{
        position: "absolute",
        left,
        top,
        shadow: MENU_SHADOW,
        shadowLook: MENU_SHADOW_LOOK,
      }}
    >
      {children}
    </View>
  );
}
