// Going from window to window in the aero look: Alt+Tab's panel of glass
// with a small picture of each window, and, where a GPU composites the
// screen, Flip 3D (Meta+Tab): the windows themselves, one behind the other in
// the depth of the screen. The desktop is the last one of them. The keys are
// the desktop's (it calls start, step and stop); what's chosen when the key
// that's held comes up gets the focus.
import { useEffect } from "react";
import type { ReactNode } from "react";
import { create } from "zustand";
import { Text, View } from "@/react-fb";
import { clearTimeout, setTimeout } from "@/globals";
import { easeOut, hasCompositor, useMotion } from "@/motion";
import { app } from "../app-list";
import { useTheme } from "../theme";
import { AppIcon } from "../ui";
import type { WM, WMState, Win } from "../wm";
import { GLASS_HOT, GLASS_SELECTED, glassOf } from "./glass";
import { LivePicture, panelStyle } from "./previews";
import { WallpaperArt } from "./controls";
import { WindowPicture } from "./overlays";
import { peek, pixelsOf, thumbnail, toggleDesktop } from "./windows";

/** What's gone through: windows by id, the one in front first, and the desktop (null). */
type Switching = {
  order: (number | null)[];
  at: number;
  flip: boolean;
} | null;
export const useSwitching = create<{ now: Switching }>(() => ({ now: null }));

export function startSwitching(s: WMState, flip: boolean, back: boolean): void {
  const tops = s.wins.filter((w) => w.owner === null).reverse();
  if (tops.length === 0) return;
  const order = [
    ...tops.filter((w) => !w.minimized),
    ...tops.filter((w) => w.minimized),
  ].map((w): number | null => w.id);
  order.push(null);
  // (The first is the one that's in front already, if it has the focus.)
  const at = back ? order.length - 1 : s.focus === null ? 0 : 1;
  useSwitching.setState({ now: { order, at, flip: flip && hasCompositor() } });
}
export function stepSwitching(by: number): void {
  const { now } = useSwitching.getState();
  if (now === null) return;
  const n = now.order.length;
  useSwitching.setState({ now: { ...now, at: (now.at + by + n) % n } });
}
/** The key came up: the chosen one is it (or not, if it was given up). */
export function stopSwitching(wm: WM | null): void {
  const { now } = useSwitching.getState();
  useSwitching.setState({ now: null });
  peek(null);
  if (now === null || wm === null) return;
  const id = now.order[now.at];
  if (id === null) toggleDesktop(wm);
  else if (wm.state().wins.some((w) => w.id === id)) wm.focus(id);
}

const CELL = { w: 144, h: 104 };
const COLUMNS = 7;
/** How long one is chosen until the others turn to glass. */
const PEEK_MS = 700;

export function Switcher({
  state,
  wm,
  width,
  height,
  screenH,
}: {
  state: WMState;
  wm: WM;
  width: number;
  height: number;
  /** With the taskbar: as high as the wallpaper is. */
  screenH: number;
}): ReactNode {
  const now = useSwitching((s) => s.now);
  const chosen = now === null ? undefined : now.order[now.at];
  const flat = now !== null && !now.flip;
  useEffect(() => {
    if (!flat || chosen === undefined) return;
    peek(null);
    const t = setTimeout(() => peek(chosen ?? "desktop"), PEEK_MS);
    return () => clearTimeout(t);
  }, [flat, chosen]);
  if (now === null) return null;
  const items = now.order.flatMap((id, i) => {
    const win = state.wins.find((w) => w.id === id);
    return id !== null && win === undefined ? [] : [{ win: win ?? null, i }];
  });
  if (now.flip)
    return (
      <Flip
        items={items}
        at={now.at}
        width={width}
        height={height}
        screenH={screenH}
      />
    );
  return (
    <Panel
      items={items}
      at={now.at}
      width={width}
      height={height}
      onPick={(i) => {
        useSwitching.setState({ now: { ...now, at: i } });
        stopSwitching(wm);
      }}
    />
  );
}

type Item = { win: Win | null; i: number };
const titleOf = (w: Win | null): string => (w === null ? "Desktop" : w.title);

function Panel({
  items,
  at,
  width,
  height,
  onPick,
}: {
  items: Item[];
  at: number;
  width: number;
  height: number;
  onPick: (i: number) => void;
}) {
  const { theme } = useTheme();
  const n = Math.max(
    1,
    Math.min(items.length, COLUMNS, Math.floor((width - 40) / CELL.w)),
  );
  const w = Math.max(360, n * CELL.w + 20);
  const rows = Math.ceil(items.length / n);
  const h = 48 + rows * CELL.h + 12;
  const chosen = items.find((x) => x.i === at)?.win ?? null;
  return (
    <View
      testID="alt-tab"
      layer
      style={{
        position: "absolute",
        left: Math.floor((width - w) / 2),
        top: Math.max(0, Math.floor((height - h) / 2)),
        width: w,
        height: h,
        ...panelStyle(theme),
        // (The title is black on this one, so there's no shade.)
        gradient: undefined,
        shadow: 16,
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <View style={{ height: 48, alignItems: "center", paddingTop: 2 }}>
        <Text
          numberOfLines={1}
          style={{
            fontSize: 15,
            color: 0x000000,
            paddingHorizontal: 14,
            paddingVertical: 10,
            textGlow: { color: 0xffffff, alpha: 200, radius: 10 },
          }}
        >
          {titleOf(chosen)}
        </Text>
      </View>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          justifyContent: "center",
          paddingHorizontal: 9,
        }}
      >
        {items.map(({ win, i }) => {
          const lit = i === at;
          return (
            <View
              key={win?.id ?? "desktop"}
              testID={`alt-tab-${win?.app ?? "desktop"}`}
              style={{
                width: CELL.w,
                height: CELL.h,
                alignItems: "center",
                justifyContent: "center",
                borderWidth: 1,
                borderColor: GLASS_SELECTED.edge.color,
                borderAlpha: lit ? 230 : 0,
                borderRadius: 4,
                innerBorder: lit ? GLASS_HOT.light : undefined,
                gradient: lit ? GLASS_SELECTED.gradient : undefined,
              }}
              onClick={() => onPick(i)}
            >
              {win === null ? (
                <DesktopPicture />
              ) : (
                <>
                  <LivePicture
                    win={win}
                    maxW={CELL.w - 22}
                    maxH={CELL.h - 20}
                    inside={false}
                    every={400}
                  />
                  <View style={{ position: "absolute", right: 5, bottom: 4 }}>
                    <AppIcon icon={win.icon ?? app(win.app).icon} size={32} />
                  </View>
                </>
              )}
            </View>
          );
        })}
      </View>
    </View>
  );
}

/** The desktop's own: the wallpaper's colors. */
function DesktopPicture(): ReactNode {
  const { theme } = useTheme();
  return (
    <View
      style={{
        width: CELL.w - 26,
        height: CELL.h - 32,
        backgroundGradient: theme.wallpaper.colors,
        borderWidth: 1,
        borderColor: 0x000000,
        borderAlpha: 120,
        justifyContent: "end",
      }}
    >
      <View
        style={{
          height: 5,
          backgroundColor: 0xffffff,
          backgroundAlpha: 110,
        }}
      />
    </View>
  );
}

// ---- Flip 3D ----

/** How many are seen behind each other. */
const DEPTH = 7;

function Flip({
  items,
  at,
  width,
  height,
  screenH,
}: {
  items: Item[];
  at: number;
  width: number;
  height: number;
  screenH: number;
}) {
  const { theme } = useTheme();
  // The windows themselves are away while it's on.
  useEffect(() => {
    peek("flip");
    return () => peek(null);
  }, []);
  // It slides from one to the next, and opens from where the windows are.
  const place = useMotion(at, 180);
  const open = useMotion(1, 250, easeOut, 0);
  const n = items.length;
  const behind = items
    .map((x) => ({ ...x, depth: (((x.i - place) % n) + n) % n }))
    .filter((x) => x.depth < DEPTH || x.depth > n - 1)
    .sort((a, b) => depthOf(b.depth, n) - depthOf(a.depth, n));
  return (
    <>
      <View
        layer
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width,
          height,
          backgroundColor: 0x000000,
          backgroundAlpha: 130,
          opacity: open,
        }}
      />
      {behind.map(({ win, i, depth }) => {
        const d = depthOf(depth, n);
        const live = win === null ? null : pixelsOf(win.id);
        const picture =
          win === null || live !== null
            ? null
            : thumbnail(win, 200, 150, false);
        const pw = live?.at.w ?? picture?.width ?? width;
        const ph = live?.at.h ?? picture?.height ?? screenH;
        const near = 1 / (1 + Math.max(0, d) * 0.16);
        const fit = Math.min(1, (width * 0.55) / pw, (height * 0.6) / ph);
        const x = Math.floor(width * 0.62 - pw / 2);
        const y = Math.floor(height * 0.56 - ph / 2);
        const shown = {
          opacity: d < 0 ? Math.max(0, 1 + d * 1.4) : 1,
          motion: {
            scale: 1 + (fit * near - 1) * open,
            x: -d * width * 0.075 * near * open,
            y: -d * height * 0.07 * near * open,
            tilt: 8 * open,
          },
        };
        const key = win?.id ?? "desktop";
        if (live !== null)
          return (
            <WindowPicture key={key} of={live} x={x} y={y} style={shown} />
          );
        return (
          <View
            key={key}
            layer
            image={picture ?? undefined}
            style={{
              position: "absolute",
              left: x,
              top: y,
              width: pw,
              height: ph,
              ...(picture === null
                ? { backgroundGradient: theme.wallpaper.colors }
                : { glass: glassOf(theme, { active: i === at }) }),
              ...shown,
            }}
          >
            {win === null ? <Wallpaper width={width} height={screenH} /> : null}
          </View>
        );
      })}
    </>
  );
}
/** The wallpaper itself, over its colors. */
function Wallpaper({ width, height }: { width: number; height: number }) {
  const { image } = useTheme().theme.wallpaper;
  if (image === undefined)
    return <WallpaperArt width={width} height={height} />;
  return (
    <View
      image={image}
      style={{
        position: "absolute",
        left: Math.floor((width - image.width) / 2),
        top: Math.floor((height - image.height) / 2),
        width: image.width,
        height: image.height,
      }}
    />
  );
}
/** How deep one is: the one that's going away, to the front, is less than 0. */
const depthOf = (depth: number, n: number): number =>
  depth > n - 1 ? depth - n : depth;
