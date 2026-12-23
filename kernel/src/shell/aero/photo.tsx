// The Image Viewer in the aero look, as Windows 7's Photo Viewer: a command
// bar, the picture on pale blue, and below it, on a plate, zoom, its own size
// or the window's, the picture before and after, a slide show, turning it, and
// deleting it. Turning changes only how it's shown. The picture is read by
// ../apps/imageview.tsx. Its window has no glass at its foot, as Windows 7's
// has, since the app runs in an agent of its own: that's in the glass's color.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Surface } from "@/fb";
import { basename, dirname, join } from "@/fs/client";
import { clearTimeout, setTimeout } from "@/globals";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import { growSurface, shrinkSurface } from "@/scale";
import { sessionFiles } from "@/session";
import { MenuPopup, MessageBox, Trackbar } from "../apps/paint/widgets";
import type { MenuItem, MessageSpec } from "../apps/paint/widgets";
import { PICTURE_ENDINGS } from "../filetypes";
import { OwnedWindow } from "../owned-window";
import { binnable, recycle } from "../recycle";
import { mix, useTheme } from "../theme";
import { AppIcon } from "../ui";
import { useWM } from "../wm";
import { SEVEN_TEXT, Triangle } from "./controls";
import { CommandButton } from "./controls-explorer";
import {
  PlateButton,
  RoundButton,
  Sign,
  haloed,
  stops,
  usePressed,
} from "./media";
import type { Glyph } from "./media";
import { useNeighbors } from "./playing";

const BAR_H = 29;
const FOOT_H = 61;
/** What's around the picture. */
const PAPER = 0xecf3f9;
const BAR = stops([
  [0, 0xf4fafb],
  [0.48, 0xe3eff9],
  [0.48, 0xd7e5f0],
  [1, 0xd7e8f3],
]);
/** How much bigger than itself a picture is shown at most, and how much a step is. */
const ZOOM_MAX = 8;
const STEP = 1.25;
/** How long a slide show shows each (ms). */
const SLIDE = 5000;

/** `s`, turned to the right that many quarters. */
function turned(s: Surface, quarters: number): Surface {
  if (quarters === 0) return s;
  const { width: w, height: h, pixels: from } = s;
  const side = quarters % 2 === 1;
  const [W, H] = side ? [h, w] : [w, h];
  const pixels = new Uint32Array(W * H);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [X, Y] =
        quarters === 1
          ? [h - 1 - y, x]
          : quarters === 2
            ? [w - 1 - x, h - 1 - y]
            : [y, w - 1 - x];
      pixels[Y * W + X] = from[y * w + x];
    }
  return { pixels, width: W, height: H };
}

/** What a `w` x `h` place shows of `s`, `k` times as big, the point (cx, cy) of it (0 to 1) in the middle as far as that goes. */
function window(
  s: Surface,
  k: number,
  cx: number,
  cy: number,
  w: number,
  h: number,
): Surface {
  const W = Math.min(w, Math.max(1, Math.round(s.width * k)));
  const H = Math.min(h, Math.max(1, Math.round(s.height * k)));
  const cut = (all: number, part: number, c: number): [number, number] => {
    const n = Math.max(1, Math.min(all, Math.round(part / k)));
    return [Math.max(0, Math.min(all - n, Math.round(c * all - n / 2))), n];
  };
  const [x, cw] = cut(s.width, W, cx);
  const [y, ch] = cut(s.height, H, cy);
  let part = s;
  if (cw < s.width || ch < s.height) {
    const pixels = new Uint32Array(cw * ch);
    for (let j = 0; j < ch; j++) {
      const at = (y + j) * s.width + x;
      pixels.set(s.pixels.subarray(at, at + cw), j * cw);
    }
    part = { pixels, width: cw, height: ch };
  }
  if (W === cw && H === ch) return part;
  return k < 1 ? shrinkSurface(part, W, H) : growSurface(part, W, H);
}

export function PhotoViewer({
  width,
  height,
  path,
  open,
  picture,
  error,
  openFile,
  busy,
  id,
}: {
  id: number;
  width: number;
  height: number;
  /** The file that's shown; undefined: none. */
  path: string | undefined;
  open: (path: string | undefined) => void;
  /** What's in it (of a GIF, the frame that's now); null: it isn't read yet, or can't be. */
  picture: Surface | null;
  error: string | null;
  openFile: () => void;
  /** A dialog has the keyboard. */
  busy: boolean;
}): ReactNode {
  const wm = useWM();
  const { theme } = useTheme();
  const [menu, setMenu] = useState<"File" | "Open" | null>(null);
  const [zooming, setZooming] = useState(false);
  /** How big it's shown (null: as fits), and what's in the middle. */
  const [zoom, setZoom] = useState<number | null>(null);
  const [middle, setMiddle] = useState({ x: 0.5, y: 0.5 });
  const [quarters, setQuarters] = useState(0);
  const [slides, setSlides] = useState(false);
  const [ask, setAsk] = useState<MessageSpec | null>(null);
  const grabbed = useRef<{ x: number; y: number } | null>(null);
  const { previous, next, first } = useNeighbors(path, PICTURE_ENDINGS);

  useEffect(() => {
    setZoom(null);
    setMiddle({ x: 0.5, y: 0.5 });
    setQuarters(0);
  }, [path]);
  // A slide show goes round and round.
  useEffect(() => {
    if (!slides) return;
    const t = setTimeout(() => {
      const to = next ?? first;
      if (to !== null) open(to);
    }, SLIDE);
    return () => clearTimeout(t);
  }, [slides, path, next, first]);

  const viewW = Math.max(1, width);
  const viewH = Math.max(1, height - (slides ? 0 : BAR_H + FOOT_H));
  const img = useMemo(
    () => (picture === null ? null : turned(picture, quarters)),
    [picture, quarters],
  );
  // (As big as fits, but never bigger than it is.)
  const fits =
    img === null ? 1 : Math.min(1, viewW / img.width, viewH / img.height);
  const k = zoom ?? fits;
  const shown = useMemo(
    () =>
      img === null ? null : window(img, k, middle.x, middle.y, viewW, viewH),
    [img, k, middle, viewW, viewH],
  );
  const setSize = (to: number): void => {
    const z = Math.max(fits, Math.min(ZOOM_MAX, to));
    setZoom(z <= fits ? null : z);
    if (z <= fits) setMiddle({ x: 0.5, y: 0.5 });
  };
  const whole = zoom === null;
  /** Its own size, or back to all of it. */
  const swap = (): void => {
    if (!whole) setSize(fits);
    else if (fits < 1) setSize(1);
  };
  const startSlides = (): void => {
    setZoom(null);
    setMiddle({ x: 0.5, y: 0.5 });
    setSlides(true);
  };
  const turn = (by: number): void => {
    setQuarters((q) => (q + by + 4) % 4);
    setZoom(null);
    setMiddle({ x: 0.5, y: 0.5 });
  };

  const remove = async (file: string): Promise<void> => {
    const fail = (e: unknown): void =>
      setAsk({
        title: "Delete File",
        text: e instanceof Error ? e.message : String(e),
        icon: "error",
        buttons: [{ label: "OK", onClick: () => {} }],
      });
    const after = next ?? previous ?? undefined;
    try {
      const bin = await binnable(file);
      setAsk({
        title: "Delete File",
        text: bin
          ? `Are you sure you want to send '${basename(file)}' to the Recycle Bin?`
          : `Are you sure you want to delete '${basename(file)}'?\nWhat is deleted can't be brought back.`,
        icon: bin ? "question" : "warning",
        buttons: [
          {
            label: "&Yes",
            onClick: () => {
              (bin ? recycle(file) : sessionFiles().remove(file)).then(
                () => open(after),
                fail,
              );
            },
          },
          { label: "&No", onClick: () => {} },
        ],
      });
    } catch (e) {
      fail(e);
    }
  };

  const there = path !== undefined && picture !== null;
  const onKeyDown = (e: KeyEvent): void => {
    if (slides) {
      setSlides(false);
      e.stopPropagation();
      return;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "o") openFile();
    else if (e.ctrlKey && (e.key === "." || e.key === ",") && there)
      turn(e.key === "." ? 1 : -1);
    else if (e.ctrlKey && e.key === "0") setSize(fits);
    else if (e.altKey || e.metaKey || e.ctrlKey) return;
    else if (e.key === "ArrowRight" && next !== null) open(next);
    else if (e.key === "ArrowLeft" && previous !== null) open(previous);
    else if (e.key === "+" || e.key === "=") setSize(k * STEP);
    else if (e.key === "-") setSize(k / STEP);
    else if (e.key === "F11" && there) startSlides();
    else if (e.key === "Delete" && path !== undefined) void remove(path);
    else return;
    e.stopPropagation();
  };

  const view = (
    <View
      testID="imageview-picture"
      style={{
        width: viewW,
        height: viewH,
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: slides ? 0x000000 : PAPER,
      }}
      onClick={() => {
        if (slides) setSlides(false);
      }}
      onDoubleClick={() => {
        if (!slides) swap();
      }}
      onWheel={(e) => {
        if (!slides && there) setSize(e.deltaY < 0 ? k * STEP : k / STEP);
      }}
      onMouseDown={(e) => {
        if (e.button === 0) grabbed.current = { x: e.x, y: e.y };
      }}
      onMouseMove={(e: PointerEvent) => {
        const g = grabbed.current;
        if (g === null || !(e.buttons & 1) || whole || img === null) return;
        const keep = (c: number, by: number, all: number, room: number) => {
          const half = Math.min(0.5, room / (all * k) / 2);
          return Math.max(half, Math.min(1 - half, c - by / (all * k)));
        };
        setMiddle((m) => ({
          x: keep(m.x, e.x - g.x, img.width, viewW),
          y: keep(m.y, e.y - g.y, img.height, viewH),
        }));
        grabbed.current = { x: e.x, y: e.y };
      }}
      onMouseUp={() => (grabbed.current = null)}
    >
      {error !== null ? (
        <Text testID="imageview-error" style={{ color: 0x000000 }}>
          {error}
        </Text>
      ) : shown === null ? null : (
        <View
          image={shown}
          style={{ width: shown.width, height: shown.height }}
        />
      )}
    </View>
  );
  if (slides)
    return (
      <View
        style={{ flexGrow: 1, backgroundColor: 0x000000 }}
        autoFocus={!busy}
        onKeyDown={onKeyDown}
      >
        {view}
      </View>
    );

  const items: MenuItem[] =
    menu === "File"
      ? [
          { label: "&Open...", shortcut: "Ctrl+O", onClick: openFile },
          { label: "", separator: true },
          {
            label: "&Delete",
            shortcut: "Del",
            disabled: path === undefined,
            onClick: () => path !== undefined && void remove(path),
          },
          { label: "", separator: true },
          { label: "E&xit", onClick: () => wm.close(id) },
        ]
      : [
          {
            label: "&Paint",
            disabled: path === undefined,
            onClick: () => path !== undefined && wm.open("paint", path),
          },
        ];
  const glass = theme.accent;
  const at = Math.round(width / 2);
  return (
    <View
      style={{ flexGrow: 1, ...SEVEN_TEXT }}
      autoFocus={!busy && ask === null}
      onKeyDown={onKeyDown}
    >
      <View
        style={{
          height: BAR_H,
          flexShrink: 0,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 7,
          gap: 1,
          gradient: BAR,
        }}
      >
        <CommandButton
          label="File"
          menu
          onClick={() => setMenu(menu === "File" ? null : "File")}
          testID="imageview-file"
        />
        <CommandButton
          label="Open"
          menu
          onClick={() => setMenu(menu === "Open" ? null : "Open")}
          testID="imageview-open"
        />
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            height: 1,
            backgroundColor: 0xa2b0c3,
          }}
        />
      </View>
      {view}
      <View
        style={{
          height: FOOT_H,
          flexShrink: 0,
          gradient: stops([
            [0, mix(glass, 0xffffff, 0.7)],
            [1 / FOOT_H, mix(glass, 0xffffff, 0.7)],
            [1 / FOOT_H, mix(glass, 0xffffff, 0.34)],
            [1, mix(glass, 0xffffff, 0.12)],
          ]),
        }}
      >
        <View
          style={{
            position: "absolute",
            left: at - 201,
            top: 15,
            width: 402,
            height: 31,
            borderRadius: 15,
            borderWidth: 1,
            borderColor: 0x2c5f80,
            borderAlpha: 150,
            innerBorder: { color: 0xffffff, alpha: 40 },
            backgroundColor: 0xffffff,
            backgroundAlpha: 56,
          }}
        />
        <Place left={at - 175}>
          <Tool
            kind="zoom"
            arrow
            disabled={!there}
            go={() => setZooming(!zooming)}
            testID="imageview-zoom"
          />
        </Place>
        <Place left={at - 118}>
          <Tool
            kind={whole ? "actual" : "fit"}
            disabled={!there || (whole && fits === 1)}
            go={swap}
            testID="imageview-size"
          />
        </Place>
        <Place left={at - 73}>
          <PlateButton
            side="previous"
            single
            width={52}
            disabled={previous === null}
            onClick={() => previous !== null && open(previous)}
            testID="imageview-previous"
          />
        </Place>
        <Place left={at + 21}>
          <PlateButton
            side="next"
            single
            width={52}
            disabled={next === null}
            onClick={() => next !== null && open(next)}
            testID="imageview-next"
          />
        </Place>
        <Place left={at - 23}>
          <RoundButton
            size={46}
            disabled={!there}
            onClick={startSlides}
            testID="imageview-slides"
          >
            <View
              style={{
                width: 22,
                height: 18,
                borderRadius: 2,
                alignItems: "center",
                justifyContent: "center",
                gradient: stops([
                  [0, 0xffffff],
                  [1, 0xd9dde0],
                ]),
              }}
            >
              <AppIcon icon="aero_wmp_pictures" size={16} />
            </View>
          </RoundButton>
        </Place>
        <Place left={at + 84}>
          <Tool
            kind="left"
            disabled={!there}
            go={() => turn(-1)}
            testID="imageview-left"
          />
        </Place>
        <Place left={at + 118}>
          <Tool
            kind="right"
            disabled={!there}
            go={() => turn(1)}
            testID="imageview-right"
          />
        </Place>
        <Place left={at + 153}>
          <View
            style={{
              width: 1,
              height: 18,
              backgroundColor: 0x1d4a6c,
              backgroundAlpha: 150,
            }}
          />
        </Place>
        <Place left={at + 163}>
          <Tool
            kind="cross"
            disabled={path === undefined}
            go={() => path !== undefined && void remove(path)}
            testID="imageview-delete"
          />
        </Place>
      </View>
      {menu !== null ? (
        <MenuPopup
          menu={{ name: menu, items, testID: `imageview-menu-${menu}` }}
          x={menu === "File" ? 7 : 65}
          y={BAR_H - 2}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      ) : null}
      {zooming && there ? (
        <OwnedWindow
          kind="popup"
          x={at - 180}
          y={height - FOOT_H - 112}
          onDismiss={() => setZooming(false)}
        >
          <View
            style={{
              ...SEVEN_TEXT,
              width: 38,
              height: 124,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: 0xf6f9fc,
              borderWidth: 1,
              borderColor: 0x8c9cb0,
            }}
          >
            <Trackbar
              value={
                fits >= ZOOM_MAX
                  ? 0
                  : Math.log(k / fits) / Math.log(ZOOM_MAX / fits)
              }
              length={110}
              onChange={(v) => setSize(fits * (ZOOM_MAX / fits) ** v)}
              testID="imageview-zoom-slider"
            />
          </View>
        </OwnedWindow>
      ) : null}
      {ask !== null ? (
        <MessageBox
          spec={ask}
          area={{ w: width, h: height }}
          onClose={() => setAsk(null)}
        />
      ) : null}
    </View>
  );
}

/** Something on the plate, in the middle of its height. */
function Place({
  left,
  children,
}: {
  left: number;
  children: ReactNode;
}): ReactNode {
  return (
    <View
      style={{
        position: "absolute",
        left,
        top: 7,
        height: 47,
        justifyContent: "center",
      }}
    >
      {children}
    </View>
  );
}

/** A tool on the plate: a sign from blue to violet with a light around it (the cross is red). */
function Tool({
  kind,
  arrow = false,
  disabled,
  go,
  testID,
}: {
  kind: Glyph;
  /** It opens something. */
  arrow?: boolean;
  disabled: boolean;
  go: () => void;
  testID: string;
}): ReactNode {
  const { state, events } = usePressed(disabled);
  const lit = state === "hover" || state === "down";
  const red = kind === "cross";
  const sign = disabled
    ? haloed(kind, 0x8a9cb0, 0x8a9cb0, 0)
    : haloed(kind, red ? 0xe83a30 : 0x0f7be0, red ? 0xb01414 : 0x2a2690, 150);
  return (
    <View
      testID={testID}
      style={{
        height: 24,
        minWidth: 26,
        paddingX: 3,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 3,
        borderRadius: 3,
        borderWidth: 1,
        borderColor: 0xffffff,
        borderAlpha: lit ? 170 : 0,
        ...(lit
          ? {
              backgroundColor: 0xffffff,
              backgroundAlpha: state === "down" ? 50 : 100,
            }
          : {}),
      }}
      {...events}
      onClick={() => {
        if (!disabled) go();
      }}
    >
      <View
        image={sign}
        style={{ width: sign.width, height: sign.height, flexShrink: 0 }}
      />
      {arrow ? (
        <Triangle way="down" color={disabled ? 0x8a9cb0 : 0x1f4fb8} />
      ) : null}
    </View>
  );
}
