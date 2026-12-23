// Display Properties, as Windows 95 has it, in Windows 95's chrome whatever
// the look: the Background, Screen Saver, Appearance and Settings tabs, the
// monitor previewing what they would do. Nothing changes until Apply or OK.
//
// - Background: Windows' desktop patterns (with the Pattern Editor) and the
//   pictures as wallpaper, tiled or centered: the theme's wallpaper.
// - Screen Saver: 3D Pipes, ray traced or not (running in the monitor), Blank Screen or none,
//   after so many minutes (the system store); Preview runs it now.
// - Appearance: the preview of windows in the scheme, the schemes, and the
//   colors of the desktop and of active title bars (the theme's); the other
//   items are there to look at.
// - Settings: the color depth and desktop area, the modes the display
//   adapter's driver can set (../../display: the Bochs display's), and the
//   font size (the UI scale); new ones are set together at once and kept
//   only if the user says so within 15 seconds, as Windows asks. Change
//   Display Type names the adapter.
//
// In the aero look it's Windows 7's Personalization instead (./personalization.tsx).
import { smallArt, useControlColors, useSeven } from "@/shell/aero/controls";
import { PAGE_BAR_H } from "@/shell/aero/controls-pages";
import { useGlassTop } from "@/shell/aero/windows";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Surface } from "@/fb";
import { Text, View } from "@/react-fb";
import { IMAGE_FILES, fitSurface, loadImage } from "@/image";
import {
  SCALES,
  sameMode,
  sizesOf,
  setDisplayMode,
  setDisplayScale,
  usableScale,
  useDisplay,
} from "@/display";
import type { Mode } from "@/display";
import { monitorName } from "@/hw/display/edid";
import { useSystem } from "@/store";
import type { SaverKind } from "@/store";
import {
  clearInterval,
  clearTimeout,
  setInterval,
  setTimeout,
} from "@/globals";
import type { AppProps } from "@/shell/app-list";
import { useDecoders } from "@/shell/decoders";
import { log } from "@/shell/log";
import { saveSettings } from "@/shell/settings";
import { PATTERNS, patternSurface } from "@/shell/patterns";
import type { Pattern } from "@/shell/patterns";
import { PipesView } from "@/shell/screensaver";
import { useTheme } from "@/shell/theme";
import { PixelGlyph } from "@/shell/window";
import { useWM } from "@/shell/wm";
import {
  BLACK,
  CheckBox,
  Dialog,
  FACE,
  FONT,
  Group,
  MessageBox,
  Mnemonic,
  NAVY,
  Pixels,
  PushButton,
  Radio,
  SHADOW,
  ScrollBar,
  imitating,
  TabControl,
  WHITE,
} from "@/shell/apps/paint/widgets";
import type { MessageSpec } from "@/shell/apps/paint/widgets";
import { MONITOR_H, MONITOR_W, SCREEN, monitorImage, paletteBar } from "./art";
import { AdvancedDisplay, rateName } from "./advanced";
import { Personalization } from "./personalization";
import {
  ColorButton,
  ComboBox,
  OriginContext,
  PickList,
  Slider,
  Spinner,
} from "./controls";

const W = 401;
const H = 420;
/** Windows 7's, without its frame. */
const W_7 = 784;
const H_7 = 562;
const TABS = ["Background", "Screen Saver", "Appearance", "Settings"];
type Area = { w: number; h: number };
type Popup = ((area: Area) => ReactNode) | null;

// ---------------------------------------------------------------- what the tabs change

type Settings = {
  pattern: Pattern | null;
  /** The wallpaper's picture: one of IMAGE_FILES, or the theme's own (Paint's), or none. */
  wallpaper: string | null;
  tile: boolean;
  saver: SaverKind;
  minutes: number;
  desktop: number;
  title: number;
  scheme: number;
  mode: Mode;
  /** The UI scale, in percent (the Font size box). */
  scale: number;
};

const same = (a: Settings, b: Settings) =>
  a.pattern === b.pattern &&
  a.wallpaper === b.wallpaper &&
  a.tile === b.tile &&
  a.saver === b.saver &&
  a.minutes === b.minutes &&
  a.desktop === b.desktop &&
  a.title === b.title &&
  sameMode(a.mode, b.mode) &&
  a.scale === b.scale;

/** A picture's name as Windows lists wallpapers: without its extension. */
const baseName = (f: string) => f.replace(/\.[a-z]+$/i, "");

// The patterns as edited (the Pattern Editor's Change), for as long as the system runs.
let patterns: Pattern[] = PATTERNS.map((p) => ({
  name: p.name,
  bits: p.bits.slice(),
}));

/**
 * The appearance schemes Windows 95 ships, by name; the desktop and active
 * title bar colors each sets (the others are Windows Standard's here). The
 * colors besides Windows Standard's are approximations (TODO.md).
 */
const SCHEMES: { name: string; desktop: number; title: number }[] = [
  { name: "Brick", desktop: 0x400000, title: 0x800000 },
  { name: "Desert", desktop: 0xa29060, title: 0x008080 },
  { name: "Eggplant", desktop: 0x408080, title: 0x400040 },
  { name: "Lilac", desktop: 0x404080, title: 0x5c4ba0 },
  { name: "Maple", desktop: 0x804000, title: 0x800000 },
  { name: "Marine (high color)", desktop: 0x004040, title: 0x004080 },
  { name: "Plum (high color)", desktop: 0x402040, title: 0x402040 },
  { name: "Rainy Day", desktop: 0x404060, title: 0x4c6080 },
  { name: "Rose", desktop: 0x804060, title: 0x804060 },
  { name: "Slate", desktop: 0x3a4a5a, title: 0x406080 },
  { name: "Spruce", desktop: 0x2f5f4f, title: 0x3f6f5f },
  { name: "Storm (VGA)", desktop: 0x000000, title: 0x800080 },
  { name: "Teal (VGA)", desktop: 0x008080, title: 0x008080 },
  { name: "Wheat", desktop: 0x808040, title: 0x808000 },
  { name: "Windows Standard", desktop: 0x008080, title: 0x000080 },
];
const STANDARD = SCHEMES.length - 1;

const ITEMS = [
  "3D Objects",
  "Active Title Bar",
  "Active Window Border",
  "Application Background",
  "Caption Buttons",
  "Desktop",
  "Icon",
  "Icon Spacing (Horizontal)",
  "Icon Spacing (Vertical)",
  "Inactive Title Bar",
  "Inactive Window Border",
  "Menu",
  "Message Box",
  "Palette Title",
  "Scrollbar",
  "Selected Items",
  "ToolTip",
  "Window",
];
/** Each item's color as Windows Standard has it, its size (null: none), and whether it has a font. */
const ITEM_INFO: Record<
  string,
  { color: number | null; size: number | null; font: boolean }
> = {
  "3D Objects": { color: FACE, size: null, font: false },
  "Active Title Bar": { color: NAVY, size: 18, font: true },
  "Active Window Border": { color: FACE, size: 1, font: false },
  "Application Background": { color: SHADOW, size: null, font: false },
  "Caption Buttons": { color: null, size: 18, font: false },
  Desktop: { color: 0x008080, size: null, font: false },
  Icon: { color: null, size: 32, font: true },
  "Icon Spacing (Horizontal)": { color: null, size: 43, font: false },
  "Icon Spacing (Vertical)": { color: null, size: 43, font: false },
  "Inactive Title Bar": { color: SHADOW, size: 18, font: true },
  "Inactive Window Border": { color: FACE, size: 1, font: false },
  Menu: { color: FACE, size: 18, font: true },
  "Message Box": { color: null, size: null, font: true },
  "Palette Title": { color: null, size: 15, font: true },
  Scrollbar: { color: null, size: 16, font: false },
  "Selected Items": { color: NAVY, size: 18, font: true },
  ToolTip: { color: 0xffffe1, size: null, font: true },
  Window: { color: WHITE, size: null, font: false },
};

const DEPTH_NAMES: Record<number, string> = {
  4: "16 Color",
  8: "256 Color",
  15: "High Color (15 bit)",
  16: "High Color (16 bit)",
  24: "True Color (24 bit)",
  32: "True Color (32 bit)",
};

// ---------------------------------------------------------------- the monitor

/** The desktop as it would look, `mode.width` pixels across shrunk into the monitor's screen. */
function DesktopPreview({
  s,
  gradient,
}: {
  s: Settings;
  gradient: [number, number] | null;
}) {
  // The desktop is the mode's size over the scale, pictures on it in its pixels.
  const k = (SCREEN.w * s.scale) / 100 / Math.max(1, s.mode.width);
  const tile = useMemo(
    () =>
      s.pattern === null ? null : patternSurface(s.pattern.bits, s.desktop),
    [s.pattern, s.desktop],
  );
  const { theme } = useTheme();
  const ready = useDecoders();
  const picture = useMemo(() => {
    if (s.wallpaper === null) return null;
    const img =
      s.wallpaper === theme.wallpaper.name &&
      theme.wallpaper.image !== undefined
        ? theme.wallpaper.image
        : loadImage(s.wallpaper);
    return img === null
      ? null
      : fitSurface(
          img,
          Math.max(1, Math.round(img.width * k)),
          Math.max(1, Math.round(img.height * k)),
        );
  }, [s.wallpaper, k, ready]);
  // One that's made in code, as long as its colors are the desktop's.
  const { art } = theme.wallpaper;
  return (
    <View
      image={
        gradient !== null && art !== undefined && s.wallpaper === null
          ? smallArt(art, SCREEN.w, SCREEN.h)
          : undefined
      }
      style={{
        position: "absolute",
        left: SCREEN.x,
        top: SCREEN.y,
        width: SCREEN.w,
        height: SCREEN.h,
        overflow: "hidden",
        ...(gradient
          ? { backgroundGradient: gradient }
          : { backgroundColor: s.desktop }),
      }}
    >
      {tile !== null ? (
        <View
          image={tile}
          imageTile
          style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}
        />
      ) : null}
      {picture !== null ? (
        s.tile ? (
          <View
            image={picture}
            imageTile
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              right: 0,
              bottom: 0,
            }}
          />
        ) : (
          <View
            image={picture}
            style={{
              position: "absolute",
              left: Math.floor((SCREEN.w - picture.width) / 2),
              top: Math.floor((SCREEN.h - picture.height) / 2),
              width: picture.width,
              height: picture.height,
            }}
          />
        )
      ) : null}
    </View>
  );
}

/** 3D Pipes, in the monitor's screen. */
function PipesPreview({ rt }: { rt: boolean }) {
  return (
    <View style={{ position: "absolute", left: SCREEN.x, top: SCREEN.y }}>
      <PipesView
        key={`${rt}`}
        width={SCREEN.w}
        height={SCREEN.h}
        rt={rt}
        small
      />
    </View>
  );
}

function Monitor({ children }: { children: ReactNode }) {
  return (
    <View
      style={{
        width: MONITOR_W,
        height: MONITOR_H,
        alignSelf: "center",
        flexShrink: 0,
      }}
    >
      {children}
      <View
        image={monitorImage()}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: MONITOR_W,
          height: MONITOR_H,
        }}
      />
    </View>
  );
}

/** The flat one Windows 7 has there, around the same screen: a dark frame, its stand below. */
function Monitor7({ children }: { children: ReactNode }) {
  const pad = 9;
  return (
    <View
      style={{
        width: MONITOR_W,
        height: MONITOR_H,
        alignSelf: "center",
        flexShrink: 0,
      }}
    >
      <View
        style={{
          position: "absolute",
          left: MONITOR_W / 2 - 14,
          top: SCREEN.y + SCREEN.h + pad,
          width: 28,
          height: 14,
          gradient: [
            { at: 0, color: 0x55595e, alpha: 255 },
            { at: 1, color: 0xb4b9bf, alpha: 255 },
          ],
        }}
      />
      <View
        style={{
          position: "absolute",
          left: MONITOR_W / 2 - 40,
          top: SCREEN.y + SCREEN.h + pad + 13,
          width: 80,
          height: 7,
          borderRadius: [4, 4, 1, 1],
          borderWidth: 1,
          borderColor: 0x8b9097,
          gradient: [
            { at: 0, color: 0xf2f4f6, alpha: 255 },
            { at: 1, color: 0xb9bec4, alpha: 255 },
          ],
        }}
      />
      <View
        style={{
          position: "absolute",
          left: SCREEN.x - pad,
          top: SCREEN.y - pad,
          width: SCREEN.w + 2 * pad,
          height: SCREEN.h + 2 * pad,
          borderRadius: 4,
          borderWidth: 1,
          borderColor: 0x0c0d0e,
          innerBorder: { color: 0xffffff, alpha: 60 },
          gradient: [
            { at: 0, color: 0x4a4e53, alpha: 255 },
            { at: 0.5, color: 0x24272a, alpha: 255 },
            { at: 1, color: 0x33373b, alpha: 255 },
          ],
        }}
      />
      {children}
    </View>
  );
}

// ---------------------------------------------------------------- Background

function PatternEditor({
  area,
  start,
  onClose,
  onChange,
}: {
  area: Area;
  start: Pattern;
  onClose: () => void;
  onChange: (p: Pattern) => void;
}) {
  const { FONT, WHITE, SUNKEN, BLACK } = useControlColors();
  const [bits, setBits] = useState(start.bits.slice());
  const [painting, setPainting] = useState<boolean | null>(null);
  const { theme } = useTheme();
  const sample = useMemo(
    () => patternSurface(bits, theme.wallpaper.colors[0]),
    [bits],
  );
  const set = (x: number, y: number, on: boolean) => {
    const b = bits.slice();
    b[y] = on ? b[y] | (0x80 >> x) : b[y] & ~(0x80 >> x);
    setBits(b);
  };
  const CELL = 12;
  const changed = bits.some((b, i) => b !== start.bits[i]);
  return (
    <Dialog
      title="Pattern Editor"
      area={area}
      width={314}
      height={208}
      onClose={onClose}
      onEnter={onClose}
      testID="display-pattern-editor"
    >
      <View style={{ flexDirection: "row", gap: 14, flexGrow: 1 }}>
        <View style={{ gap: 6, width: 150 }}>
          <Text style={{ fontSize: FONT }}>Name:</Text>
          <View
            style={{
              height: 21,
              backgroundColor: WHITE,
              ...SUNKEN,
              paddingX: 3,
              justifyContent: "center",
            }}
          >
            <Text style={{ fontSize: FONT }}>{start.name}</Text>
          </View>
          <Text style={{ fontSize: FONT }}>Sample:</Text>
          <View
            image={sample}
            imageTile
            style={{ width: 64, height: 64, ...SUNKEN }}
          />
        </View>
        <View style={{ gap: 6 }}>
          <Text style={{ fontSize: FONT }}>Pattern:</Text>
          <View
            testID="display-pattern-grid"
            style={{
              width: CELL * 8 + 2,
              height: CELL * 8 + 2,
              borderWidth: 1,
              borderColor: BLACK,
              backgroundColor: theme.wallpaper.colors[0],
            }}
            onMouseDown={(e) => {
              e.stopPropagation();
              const x = Math.min(
                7,
                Math.max(0, Math.floor((e.localX - 1) / CELL)),
              );
              const y = Math.min(
                7,
                Math.max(0, Math.floor((e.localY - 1) / CELL)),
              );
              const on = ((bits[y] >> (7 - x)) & 1) === 0;
              setPainting(on);
              set(x, y, on);
            }}
            onMouseMove={(e) => {
              if (painting === null || !(e.buttons & 1)) return;
              const x = Math.floor((e.localX - 1) / CELL);
              const y = Math.floor((e.localY - 1) / CELL);
              if (
                x >= 0 &&
                y >= 0 &&
                x < 8 &&
                y < 8 &&
                (((bits[y] >> (7 - x)) & 1) === 1) !== painting
              )
                set(x, y, painting);
            }}
            onMouseUp={() => setPainting(null)}
          >
            {bits.flatMap((row, y) =>
              [0, 1, 2, 3, 4, 5, 6, 7].map((x) =>
                (row >> (7 - x)) & 1 ? (
                  <View
                    key={`${x},${y}`}
                    style={{
                      position: "absolute",
                      left: x * CELL,
                      top: y * CELL,
                      width: CELL,
                      height: CELL,
                      backgroundColor: BLACK,
                    }}
                  />
                ) : null,
              ),
            )}
          </View>
        </View>
      </View>
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
        <PushButton
          label="Done"
          isDefault
          onClick={onClose}
          testID="display-pattern-done"
        />
        <PushButton
          label="&Change"
          disabled={!changed}
          onClick={() => onChange({ name: start.name, bits })}
          testID="display-pattern-change"
        />
      </View>
    </Dialog>
  );
}

function BackgroundTab({
  s,
  set,
  gradient,
  popup,
}: {
  s: Settings;
  set: (p: Partial<Settings>) => void;
  gradient: [number, number] | null;
  popup: (p: Popup) => void;
}) {
  const { FONT, SHADOW, BLACK } = useControlColors();
  const { theme } = useTheme();
  const pictures = IMAGE_FILES.slice() as string[];
  // The theme's own picture (Paint's) is listed too, while it's the wallpaper.
  if (
    theme.wallpaper.image !== undefined &&
    pictures.indexOf(theme.wallpaper.name) < 0
  )
    pictures.push(theme.wallpaper.name);
  const patternItems = ["(None)", ...patterns.map((p) => p.name)];
  const wallItems = ["(None)", ...pictures.map(baseName)];
  const pi =
    s.pattern === null
      ? 0
      : patterns.findIndex((p) => p.name === s.pattern?.name) + 1;
  const wi = s.wallpaper === null ? 0 : pictures.indexOf(s.wallpaper) + 1;
  return (
    <View style={{ flexGrow: 1, paddingX: 10, paddingTop: 10, gap: 4 }}>
      <Monitor>
        <DesktopPreview s={s} gradient={gradient} />
      </Monitor>
      <View style={{ flexDirection: "row", gap: 10 }}>
        <Group label="&Pattern" style={{ flexGrow: 1, flexBasis: 0 }}>
          <PickList
            testID="display-patterns"
            items={patternItems}
            value={pi}
            height={82}
            onChange={(i) => set({ pattern: i === 0 ? null : patterns[i - 1] })}
          />
          <View style={{ height: 6 }} />
          <PushButton
            label="&Edit Pattern..."
            width={100}
            disabled={s.pattern === null}
            testID="display-edit-pattern"
            onClick={() => {
              const p = s.pattern;
              if (p === null) return;
              popup((area) => (
                <PatternEditor
                  area={area}
                  start={p}
                  onClose={() => popup(null)}
                  onChange={(np) => {
                    patterns = patterns.map((x) =>
                      x.name === np.name ? np : x,
                    );
                    set({ pattern: np });
                    popup(null);
                  }}
                />
              ));
            }}
          />
        </Group>
        <Group label="&Wallpaper" style={{ flexGrow: 1, flexBasis: 0 }}>
          <PickList
            testID="display-wallpapers"
            items={wallItems}
            value={wi}
            height={82}
            onChange={(i) =>
              set({ wallpaper: i === 0 ? null : pictures[i - 1] })
            }
          />
          <View style={{ height: 6 }} />
          <View style={{ flexDirection: "row", alignItems: "start", gap: 8 }}>
            <PushButton label="&Browse..." disabled />
            <View>
              <Text
                style={{
                  fontSize: FONT,
                  color: s.wallpaper === null ? SHADOW : BLACK,
                }}
              >
                Display:
              </Text>
              <Radio
                label="&Tile"
                on={s.tile}
                onPick={() => set({ tile: true })}
                testID="display-tile"
              />
              <Radio
                label="&Center"
                on={!s.tile}
                onPick={() => set({ tile: false })}
                testID="display-center"
              />
            </View>
          </View>
        </Group>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- Screen Saver

const SAVERS: { kind: SaverKind; name: string }[] = [
  { kind: "none", name: "(None)" },
  { kind: "blank", name: "Blank Screen" },
  { kind: "pipes", name: "3D Pipes" },
  { kind: "pipes-rt", name: "3D Pipes (RT)" },
];

function ScreenSaverTab({
  s,
  set,
  gradient,
  popup,
}: {
  s: Settings;
  set: (p: Partial<Settings>) => void;
  gradient: [number, number] | null;
  popup: (p: Popup) => void;
}) {
  const { BLACK, FONT, SHADOW } = useControlColors();
  const previewSaver = useSystem((st) => st.previewSaver);
  // Not kept: there is nothing to check a password against yet (TODO.md).
  const [password, setPassword] = useState(false);
  const none = s.saver === "none";
  const message = (spec: MessageSpec) =>
    popup((area) => (
      <MessageBox spec={spec} area={area} onClose={() => popup(null)} />
    ));
  return (
    <View style={{ flexGrow: 1, paddingX: 10, paddingTop: 10, gap: 4 }}>
      <Monitor>
        {s.saver === "pipes" || s.saver === "pipes-rt" ? (
          <PipesPreview rt={s.saver === "pipes-rt"} />
        ) : s.saver === "blank" ? (
          <View
            style={{
              position: "absolute",
              left: SCREEN.x,
              top: SCREEN.y,
              width: SCREEN.w,
              height: SCREEN.h,
              backgroundColor: BLACK,
            }}
          />
        ) : (
          <DesktopPreview s={s} gradient={gradient} />
        )}
      </Monitor>
      <Group label="&Screen Saver">
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          <ComboBox
            testID="display-saver"
            items={SAVERS.map((x) => x.name)}
            value={SAVERS.findIndex((x) => x.kind === s.saver)}
            width={170}
            onChange={(i) => set({ saver: SAVERS[i].kind })}
          />
          <PushButton
            label="Se&ttings..."
            disabled={none}
            onClick={() =>
              message({
                title: SAVERS.find((x) => x.kind === s.saver)?.name ?? "",
                icon: "info",
                text: "This screen saver has no options that you can set.",
                buttons: [{ label: "OK", onClick: () => {} }],
              })
            }
          />
          <PushButton
            label="Pre&view"
            disabled={none}
            testID="display-saver-preview"
            // The one picked, even before Apply, as Windows previews it.
            onClick={() => previewSaver(s.saver)}
          />
        </View>
        <View style={{ height: 6 }} />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <CheckBox
            label="&Password protected"
            on={password}
            onToggle={() => setPassword((p) => !p)}
            testID="display-password"
          />
          <PushButton
            label="&Change..."
            disabled={none || !password}
            onClick={() =>
              message({
                title: "Change Password",
                icon: "info",
                text: "TypeScriptOS has no passwords to check yet.",
                buttons: [{ label: "OK", onClick: () => {} }],
              })
            }
          />
          <View style={{ flexGrow: 1 }} />
          <Mnemonic label="&Wait:" embossed={none} />
          <Spinner
            testID="display-wait"
            value={s.minutes}
            min={1}
            max={60}
            width={44}
            disabled={none}
            onChange={(m) => set({ minutes: m })}
          />
          <Text style={{ fontSize: FONT, color: none ? SHADOW : BLACK }}>
            minutes
          </Text>
        </View>
      </Group>
      <Group label="Energy saving features of monitor">
        <View style={{ flexDirection: "row", gap: 10 }}>
          <View
            style={{
              width: 32,
              height: 32,
              icon: "dev_monitor",
              flexShrink: 0,
            }}
          />
          <View style={{ flexGrow: 1, gap: 2 }}>
            <View
              style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <View style={{ flexGrow: 1 }}>
                <Text style={{ fontSize: FONT, color: SHADOW }}>
                  Low-power standby
                </Text>
              </View>
              <Spinner
                value={0}
                min={0}
                max={0}
                width={44}
                disabled
                onChange={() => {}}
              />
              <Text style={{ fontSize: FONT, color: SHADOW }}>minutes</Text>
            </View>
            <View
              style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <View style={{ flexGrow: 1 }}>
                <Text style={{ fontSize: FONT, color: SHADOW }}>
                  Shut off monitor
                </Text>
              </View>
              <Spinner
                value={0}
                min={0}
                max={0}
                width={44}
                disabled
                onChange={() => {}}
              />
              <Text style={{ fontSize: FONT, color: SHADOW }}>minutes</Text>
            </View>
          </View>
        </View>
      </Group>
    </View>
  );
}

// ---------------------------------------------------------------- Appearance

function MiniCaption({
  title,
  active,
  color,
  width,
  close,
}: {
  title: string;
  active: boolean;
  color: number;
  width: number;
  close?: boolean;
}) {
  const { FACE, SHADOW, FONT, WHITE } = useControlColors();
  const button = (glyph: string) => (
    <View
      style={{ width: 16, height: 14, backgroundColor: FACE, bevel: "window" }}
    >
      <PixelGlyph name={glyph} shift={0} />
    </View>
  );
  return (
    <View
      style={{
        height: 18,
        width,
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 3,
        paddingRight: 2,
        backgroundColor: active ? color : SHADOW,
      }}
    >
      <Text
        numberOfLines={1}
        style={{
          fontSize: FONT,
          fontWeight: "bold",
          color: active ? WHITE : FACE,
          flexShrink: 1,
        }}
      >
        {title}
      </Text>
      <View style={{ flexGrow: 1 }} />
      {close ? null : button("min")}
      {close ? null : button("max")}
      {close ? null : <View style={{ width: 2 }} />}
      {button("close")}
    </View>
  );
}

/** (Its windows are Windows 95's whatever the desktop's look, as its schemes are.) */
const SchemePreview = imitating(Schemes);
/** Windows 95's scheme preview: two windows, a menu bar, window text and a message box, over the desktop color. */
function Schemes({ s }: { s: Settings }) {
  const { SUNKEN, FACE, FONT, WHITE, SHADOW, NAVY } = useControlColors();
  return (
    <View
      testID="display-scheme-preview"
      style={{
        height: 154,
        ...SUNKEN,
        backgroundColor: s.desktop,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          position: "absolute",
          left: 10,
          top: 8,
          width: 236,
          height: 60,
          backgroundColor: FACE,
          bevel: "window",
          padding: 2,
        }}
      >
        <MiniCaption
          title="Inactive Window"
          active={false}
          color={s.title}
          width={228}
        />
      </View>
      <View
        style={{
          position: "absolute",
          left: 18,
          top: 30,
          width: 248,
          height: 100,
          backgroundColor: FACE,
          bevel: "window",
          padding: 2,
        }}
      >
        <MiniCaption title="Active Window" active color={s.title} width={240} />
        <View
          style={{
            height: 18,
            flexDirection: "row",
            alignItems: "center",
            gap: 0,
            paddingLeft: 1,
          }}
        >
          <View style={{ paddingX: 6 }}>
            <Text style={{ fontSize: FONT }}>Normal</Text>
          </View>
          <View style={{ paddingX: 6 }}>
            <View>
              <Text
                style={{
                  fontSize: FONT,
                  color: WHITE,
                  position: "absolute",
                  left: 1,
                  top: 1,
                }}
              >
                Disabled
              </Text>
              <Text style={{ fontSize: FONT, color: SHADOW }}>Disabled</Text>
            </View>
          </View>
          <View
            style={{
              paddingX: 6,
              height: 17,
              justifyContent: "center",
              backgroundColor: NAVY,
            }}
          >
            <Text style={{ fontSize: FONT, color: WHITE }}>Selected</Text>
          </View>
        </View>
        <View
          style={{
            flexGrow: 1,
            flexDirection: "row",
            ...SUNKEN,
            backgroundColor: WHITE,
            marginX: 1,
            marginBottom: 1,
          }}
        >
          <View style={{ flexGrow: 1, padding: 3, paddingLeft: 4 }}>
            <Text style={{ fontSize: FONT }}>Window Text</Text>
          </View>
          <ScrollBar
            vertical
            length={56}
            view={1}
            content={1}
            pos={0}
            line={1}
            onScroll={() => {}}
          />
        </View>
      </View>
      <View
        style={{
          position: "absolute",
          left: 128,
          top: 84,
          width: 158,
          height: 62,
          backgroundColor: FACE,
          bevel: "window",
          padding: 2,
        }}
      >
        <MiniCaption
          title="Message Box"
          active
          color={s.title}
          width={150}
          close
        />
        <View style={{ paddingLeft: 6, paddingTop: 3 }}>
          <Text style={{ fontSize: FONT }}>Message Text</Text>
        </View>
        <View style={{ alignItems: "center", paddingTop: 1 }}>
          <PushButton label="OK" width={60} height={18} isDefault />
        </View>
      </View>
    </View>
  );
}

function AppearanceTab({
  s,
  set,
  popup,
}: {
  s: Settings;
  set: (p: Partial<Settings>) => void;
  popup: (p: Popup) => void;
}) {
  const { FACE, BLACK, FONT, SHADOW } = useControlColors();
  const [item, setItem] = useState(ITEMS.indexOf("Desktop"));
  const name = ITEMS[item];
  const info = ITEM_INFO[name];
  const editable = name === "Desktop" || name === "Active Title Bar";
  const color =
    name === "Desktop"
      ? s.desktop
      : name === "Active Title Bar"
        ? s.title
        : (info.color ?? FACE);
  const message = (spec: MessageSpec) =>
    popup((area) => (
      <MessageBox spec={spec} area={area} onClose={() => popup(null)} />
    ));
  const label = (t: string, off?: boolean) => (
    <Mnemonic label={t} embossed={off} />
  );
  return (
    <View style={{ flexGrow: 1, paddingX: 10, paddingTop: 10, gap: 6 }}>
      <SchemePreview s={s} />
      <View style={{ gap: 2 }}>
        <Mnemonic label="Sc&heme:" />
        <View style={{ flexDirection: "row", gap: 8 }}>
          <ComboBox
            testID="display-scheme"
            items={SCHEMES.map((x) => x.name)}
            value={s.scheme}
            width={206}
            onChange={(i) =>
              set({
                scheme: i,
                desktop: SCHEMES[i].desktop,
                title: SCHEMES[i].title,
              })
            }
          />
          <PushButton
            label="Sa&ve As..."
            onClick={() =>
              message({
                title: "Display Properties",
                icon: "info",
                text: "There is no disk to save the scheme to.",
                buttons: [{ label: "OK", onClick: () => {} }],
              })
            }
          />
          <PushButton label="&Delete" disabled />
        </View>
      </View>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <View style={{ gap: 2 }}>
          {label("&Item:")}
          <ComboBox
            testID="display-item"
            items={ITEMS}
            value={item}
            width={206}
            onChange={setItem}
          />
        </View>
        <View style={{ gap: 2 }}>
          {label("Si&ze:", true)}
          <Spinner
            value={info.size ?? 0}
            min={0}
            max={100}
            width={44}
            disabled
            onChange={() => {}}
          />
        </View>
        <View style={{ gap: 2 }}>
          {label("&Color:", !editable)}
          <ColorButton
            testID="display-color"
            color={color}
            disabled={!editable}
            onChange={(c) =>
              name === "Desktop" ? set({ desktop: c }) : set({ title: c })
            }
          />
        </View>
      </View>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <View style={{ gap: 2 }}>
          {label("&Font:", true)}
          <ComboBox
            items={[info.font ? "MS Sans Serif" : ""]}
            value={0}
            width={206}
            disabled
            onChange={() => {}}
          />
        </View>
        <View style={{ gap: 2 }}>
          {label("Si&ze:", true)}
          <ComboBox
            items={[info.font ? "8" : ""]}
            value={0}
            width={44}
            disabled
            onChange={() => {}}
          />
        </View>
        <View style={{ gap: 2 }}>
          {label("Co&lor:", true)}
          <ColorButton color={BLACK} disabled onChange={() => {}} />
        </View>
        <View
          style={{
            gap: 2,
            justifyContent: "end",
            flexDirection: "row",
            alignItems: "end",
          }}
        >
          <PushButton
            label={
              <Text
                style={{ fontSize: FONT, fontWeight: "bold", color: SHADOW }}
              >
                B
              </Text>
            }
            width={22}
            height={22}
            disabled
          />
          <PushButton
            label={
              <Text
                style={{ fontSize: FONT, fontStyle: "italic", color: SHADOW }}
              >
                I
              </Text>
            }
            width={22}
            height={22}
            disabled
          />
        </View>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- Settings

/** A scale as the Font size box lists it: Windows' Small Fonts and Large Fonts are 100% and 125%. */
const scaleName = (p: number) =>
  p === 100 ? "Small Fonts (100%)" : p === 125 ? "Large Fonts (125%)" : `${p}%`;

function ChangeDisplayType({
  area,
  onClose,
}: {
  area: Area;
  onClose: () => void;
}) {
  const { FONT } = useControlColors();
  const adapter = useDisplay((d) => d.adapter);
  const monitor = useDisplay((d) => d.monitor);
  const field = (k: string, v: string) => (
    <View style={{ flexDirection: "row", height: 16 }}>
      <View style={{ width: 90 }}>
        <Text style={{ fontSize: FONT }}>{k}</Text>
      </View>
      <Text numberOfLines={1} style={{ fontSize: FONT, flexShrink: 1 }}>
        {v}
      </Text>
    </View>
  );
  return (
    <Dialog
      title="Change Display Type"
      area={area}
      width={366}
      height={296}
      onClose={onClose}
      onEnter={onClose}
      testID="display-type"
    >
      <View style={{ flexGrow: 1, gap: 8 }}>
        <Group label="Adapter Type">
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <View
              style={{
                width: 32,
                height: 32,
                icon: "dev_display",
                flexShrink: 0,
              }}
            />
            <View style={{ flexGrow: 1, flexShrink: 1 }}>
              <Text numberOfLines={1} style={{ fontSize: FONT }}>
                {adapter !== null
                  ? adapter.name
                  : "Standard Display Adapter (VGA)"}
              </Text>
            </View>
            <PushButton label="C&hange..." disabled />
          </View>
          <View style={{ height: 4 }} />
          {field(
            "Manufacturer:",
            adapter !== null ? "QEMU" : "(Standard display types)",
          )}
          {field("Version:", "TypeScriptOS")}
          {field("Current Files:", adapter !== null ? adapter.file : "fb.c")}
        </Group>
        <Group label="Monitor Type">
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <View
              style={{
                width: 32,
                height: 32,
                icon: "dev_monitor",
                flexShrink: 0,
              }}
            />
            <View style={{ flexGrow: 1 }}>
              <Text style={{ fontSize: FONT }}>
                {monitorName(monitor ?? null)}
              </Text>
            </View>
            <PushButton label="Ch&ange..." disabled />
          </View>
          <CheckBox
            label="Monitor is &Energy Star compliant"
            on={false}
            onToggle={() => {}}
          />
        </Group>
      </View>
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
        <PushButton
          label="Close"
          isDefault
          onClick={onClose}
          testID="display-type-close"
        />
      </View>
    </Dialog>
  );
}

function SettingsTab({
  s,
  set,
  gradient,
  popup,
}: {
  s: Settings;
  set: (p: Partial<Settings>) => void;
  gradient: [number, number] | null;
  popup: (p: Popup) => void;
}) {
  const { SUNKEN, FONT } = useControlColors();
  const adapter = useDisplay((d) => d.adapter);
  const modes = sizesOf(adapter !== null ? adapter.modes : [s.mode]);
  const depths = [...new Set(modes.map((m) => m.bpp))].sort((a, b) => a - b);
  const sizes = modes
    .filter((m) => m.bpp === s.mode.bpp)
    .sort((a, b) => a.width * a.height - b.width * b.height);
  const at = Math.max(
    0,
    sizes.findIndex(
      (m) => m.width === s.mode.width && m.height === s.mode.height,
    ),
  );
  const bar = useMemo(() => paletteBar(156, 10, s.mode.bpp), [s.mode.bpp]);
  // Scales that leave the mode picked a usable desktop (usableScale).
  const scales = SCALES.filter((p) => usableScale(s.mode, p));
  // Another mode keeps the scale picked if it can, else the biggest it can take.
  const pickMode = (m: Mode) =>
    set({
      mode: m,
      scale: usableScale(m, s.scale)
        ? s.scale
        : Math.max(...SCALES.filter((p) => p <= s.scale && usableScale(m, p))),
    });
  /** The closest mode at depth `bpp` to the size picked. */
  const atDepth = (bpp: number): Mode => {
    const at = modes.filter((m) => m.bpp === bpp);
    const best = at.reduce(
      (b, m) =>
        Math.abs(m.width * m.height - s.mode.width * s.mode.height) <
        Math.abs(b.width * b.height - s.mode.width * s.mode.height)
          ? m
          : b,
      at[0],
    );
    return best ?? s.mode;
  };
  return (
    <View style={{ flexGrow: 1, paddingX: 10, paddingTop: 10, gap: 4 }}>
      <Monitor>
        <DesktopPreview s={s} gradient={gradient} />
      </Monitor>
      <View style={{ flexDirection: "row", gap: 10 }}>
        <Group label="&Color palette" style={{ flexGrow: 1, flexBasis: 0 }}>
          <ComboBox
            testID="display-depth"
            items={depths.map((d) => DEPTH_NAMES[d] ?? `${d} bit`)}
            value={Math.max(0, depths.indexOf(s.mode.bpp))}
            width={166}
            disabled={depths.length < 2}
            onChange={(i) => pickMode(atDepth(depths[i]))}
          />
          <View style={{ height: 6 }} />
          <View style={{ width: 166, height: 14, ...SUNKEN, padding: 2 }}>
            <Pixels img={bar} />
          </View>
        </Group>
        <Group label="&Desktop area" style={{ flexGrow: 1, flexBasis: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "start", gap: 2 }}>
            <View style={{ paddingTop: 4 }}>
              <Text style={{ fontSize: FONT }}>Less</Text>
            </View>
            <Slider
              testID="display-area"
              steps={sizes.length}
              value={at}
              width={100}
              onChange={(i) => pickMode(sizes[i])}
            />
            <View style={{ paddingTop: 4 }}>
              <Text style={{ fontSize: FONT }}>More</Text>
            </View>
          </View>
          <View style={{ alignItems: "center" }}>
            <Text
              testID="display-area-label"
              style={{ fontSize: FONT }}
            >{`${s.mode.width} by ${s.mode.height} pixels`}</Text>
          </View>
        </Group>
      </View>
      <View style={{ height: 4 }} />
      <Mnemonic label="&Font size" />
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        <ComboBox
          testID="display-scale"
          items={scales.map(scaleName)}
          value={Math.max(0, scales.indexOf(s.scale))}
          width={250}
          onChange={(i) => set({ scale: scales[i] })}
        />
        <PushButton label="Custom..." disabled />
      </View>
      <View style={{ flexGrow: 1 }} />
      <View
        style={{
          flexDirection: "row",
          justifyContent: "end",
          paddingBottom: 12,
        }}
      >
        {s.mode.rate === undefined ? (
          <PushButton
            label="Change Display &Type..."
            width={130}
            testID="display-change-type"
            onClick={() =>
              popup((area) => (
                <ChangeDisplayType area={area} onClose={() => popup(null)} />
              ))
            }
          />
        ) : (
          <PushButton
            label="Ad&vanced Properties"
            width={130}
            testID="display-advanced-open"
            onClick={() =>
              popup((area) => (
                <AdvancedDisplay
                  area={area}
                  mode={s.mode}
                  onOk={(mode) => {
                    popup(null);
                    set({ mode });
                  }}
                  onClose={() => popup(null)}
                />
              ))
            }
          />
        )}
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- the window

/** The 15 seconds Windows waits for the user to keep a new mode, before going back. */
const KEEP_MS = 15000;

/** How long a mode that was given up on may still come (a driver that took long: display.ts), in ms. */
const LATE_MS = 20000;
/** Mode `to` didn't take, as whoever chose it was told: should it be there after all, `was` is set again. */
function undoLate(to: Mode, was: Mode): void {
  forgetLate();
  const stop = useDisplay.subscribe((d) => {
    if (!sameMode(d.mode, to)) return;
    end();
    setTimeout(() => setDisplayMode(was), 0);
  });
  const t = setTimeout(stop, LATE_MS);
  const end = (): void => {
    clearTimeout(t);
    stop();
  };
  forgetLate = end;
}
/** It's asked for again, or another is. */
let forgetLate = (): void => {};

function KeepSettings({
  area,
  onKeep,
  onRevert,
  rate,
}: {
  area: Area;
  onKeep: () => void;
  onRevert: () => void;
  /** It's only the refresh rate that's another. */
  rate: boolean;
}) {
  const answered = useRef(false);
  const answer = (f: () => void) => {
    if (answered.current) return;
    answered.current = true;
    f();
  };
  useEffect(() => {
    const t = setTimeout(() => answer(onRevert), KEEP_MS);
    return () => {
      clearTimeout(t);
      // The window was closed, or the session ended, and nobody said it's to be kept.
      answer(onRevert);
    };
  }, []);
  return (
    <MessageBox
      area={area}
      onClose={() => {}}
      spec={{
        title: "Monitor Settings",
        icon: "question",
        text: rate
          ? "You changed the refresh rate. Do you want to keep this setting?"
          : "You resized your desktop. Do you want to keep this setting?",
        buttons: [
          { label: "&Yes", onClick: () => answer(onKeep) },
          { label: "&No", onClick: () => answer(onRevert) },
        ],
        // (Whoever sees nothing may press Enter.)
        usual: 1,
      }}
    />
  );
}

export function DisplayProperties({ id, width }: AppProps) {
  const seven = useSeven();
  useGlassTop(id, PAGE_BAR_H);
  const { FACE, BLACK, FAMILY, FONT } = useControlColors();
  const wm = useWM();
  const { theme, setTheme } = useTheme();
  const saverKind = useSystem((st) => st.saver);
  const saverMinutes = useSystem((st) => st.saverMinutes);
  const setSaver = useSystem((st) => st.setSaver);
  const mode = useDisplay((d) => d.mode);
  const scale = useDisplay((d) => d.scale);
  const [tab, setTab] = useState("Background");
  const [overlay, setOverlay] = useState<Popup>(null);
  const origin = useRef({ x: 0, y: 0 });
  // (Windows 7's window has a size of its own, and can be made bigger: only when
  // the look changes under it is it given that here.)
  const wasSeven = useRef(seven);
  useLayoutEffect(() => {
    if (!seven) wm.fit(id, W, H);
    else if (!wasSeven.current) wm.fit(id, W_7, H_7);
    wasSeven.current = seven;
  }, [seven]);
  const popup = (n: Popup) => setOverlay(() => n);
  // Windows 7's pages change the theme themselves, another look's too: what the
  // tabs of that one start from is what's there then, and not what was before.
  useLayoutEffect(() => {
    if (seven) return;
    const now = current();
    setApplied(now);
    setS(now);
  }, [seven]);

  // What is in effect, and what the tabs say now.
  const current = (): Settings => {
    const wp = theme.wallpaper;
    const p = wp.pattern;
    const scheme = SCHEMES.findIndex(
      (x) => x.desktop === wp.colors[0] && x.title === theme.accent,
    );
    return {
      pattern:
        p === undefined
          ? null
          : (patterns.find((x) => x.name === p.name) ?? {
              name: p.name,
              bits: p.bits,
            }),
      wallpaper: wp.image !== undefined ? wp.name : null,
      tile: wp.image !== undefined ? wp.tile === true : true,
      saver: saverKind,
      minutes: saverMinutes,
      desktop: wp.colors[0],
      title: theme.accent,
      scheme: scheme >= 0 ? scheme : STANDARD,
      mode,
      scale,
    };
  };
  const [applied, setApplied] = useState<Settings>(current);
  const [s, setS] = useState<Settings>(applied);
  const set = (p: Partial<Settings>) => setS((o) => ({ ...o, ...p }));
  // A gradient desktop (the original and modern looks') previews as one until its color is changed.
  const gradient =
    s.desktop === applied.desktop &&
    theme.wallpaper.colors[0] !== theme.wallpaper.colors[1]
      ? theme.wallpaper.colors
      : null;

  /**
   * Applies all but the mode and scale; then those two together, if either is
   * new: the mode (after Windows' warning) and the scale at once, kept only if
   * the user says so in 15 seconds. `done` after. `mode`: that one, rather
   * than the one that's picked.
   */
  const apply = (done: () => void, mode?: Mode) => {
    if (mode !== undefined) set({ mode });
    applyAll(mode === undefined ? s : { ...s, mode }, done);
  };
  const applyAll = (s: Settings, done: () => void) => {
    const wp = theme.wallpaper;
    const colors: [number, number] =
      s.desktop === applied.desktop ? wp.colors : [s.desktop, s.desktop];
    const image =
      s.wallpaper === null
        ? undefined
        : s.wallpaper === wp.name && wp.image !== undefined
          ? wp.image
          : (loadImage(s.wallpaper) ?? undefined);
    // (Windows 7's pages change the theme themselves.)
    if (!seven)
      setTheme({
        ...theme,
        accent: s.title,
        wallpaper: {
          name:
            s.wallpaper ?? (s.desktop === applied.desktop ? wp.name : "Custom"),
          colors,
          image,
          tile: s.tile,
          art: s.desktop === applied.desktop ? wp.art : undefined,
          pattern:
            s.pattern === null
              ? undefined
              : { name: s.pattern.name, bits: s.pattern.bits.slice() },
        },
      });
    if (!seven && (s.saver !== saverKind || s.minutes !== saverMinutes))
      setSaver(s.saver, s.minutes);
    log(
      "display",
      `applied: pattern ${s.pattern?.name ?? "none"}, wallpaper ${s.wallpaper ?? "none"}, saver ${s.saver} ${s.minutes} min`,
    );
    const settled = { ...s, mode: applied.mode, scale: applied.scale };
    setApplied(settled);

    const was = { mode, scale };
    const to = { mode: s.mode, scale: s.scale };
    const newMode = !sameMode(to.mode, was.mode);
    const newSize =
      to.mode.width !== was.mode.width ||
      to.mode.height !== was.mode.height ||
      to.mode.bpp !== was.mode.bpp;
    if (!newMode && to.scale === was.scale) return done();
    const describe = (m: Mode, p: number) =>
      `${m.width}x${m.height}x${m.bpp}${m.rate === undefined ? "" : ` ${rateName(m.rate, false)}`} at ${p}%`;
    const back = () => {
      log("display", `back to ${describe(was.mode, was.scale)}`);
      if (!usableScale(was.mode, to.scale)) setDisplayScale(100); // too big for the old mode, for a moment
      setDisplayMode(was.mode);
      setDisplayScale(was.scale);
      setS((o) => ({ ...o, mode: was.mode, scale: was.scale }));
    };
    const change = () => {
      log("display", describe(to.mode, to.scale));
      forgetLate();
      if (newMode) {
        if (!usableScale(to.mode, was.scale)) setDisplayScale(100); // the old scale too big for the new mode, for a moment
        if (!setDisplayMode(to.mode)) {
          log("display", `mode ${describe(to.mode, to.scale)} didn't take`);
          undoLate(to.mode, was.mode);
          setDisplayScale(was.scale);
          setS((o) => ({ ...o, mode: was.mode, scale: was.scale }));
          popup((a) => (
            <MessageBox
              area={a}
              onClose={() => popup(null)}
              spec={{
                title: "Display Properties",
                icon: "error",
                text: "The display adapter could not be set to this mode.",
                buttons: [{ label: "OK", onClick: () => {} }],
              }}
            />
          ));
          return;
        }
      }
      setDisplayScale(to.scale);
      popup((a) => (
        <KeepSettings
          area={a}
          rate={newMode && !newSize && to.scale === was.scale}
          onKeep={() => {
            popup(null);
            setApplied({ ...settled, ...to });
            void saveSettings("display", to);
            done();
          }}
          onRevert={() => {
            popup(null);
            back();
          }}
        />
      ));
    };
    if (!newMode) return change();
    popup((area) => (
      <MessageBox
        area={area}
        onClose={() => popup(null)}
        spec={{
          title: "Display Properties",
          icon: "info",
          text: `Windows will now ${newSize ? "resize your desktop" : "adjust your refresh rate"}. This may take a few seconds,\nand your screen may flicker during the process. If the screen does not\nreappear correctly, wait 15 seconds and your original settings will be restored.`,
          buttons: [
            { label: "OK", onClick: change },
            {
              label: "Cancel",
              onClick: () =>
                setS((o) => ({ ...o, mode: was.mode, scale: was.scale })),
            },
          ],
        }}
      />
    ));
  };

  if (seven)
    return (
      <OriginContext.Provider value={origin}>
        <View
          testID="display-properties"
          style={{
            flexGrow: 1,
            color: BLACK,
            fontFamily: FAMILY,
            fontSize: FONT,
          }}
          onMouseDownCapture={(e) => {
            origin.current = { x: e.rect.x, y: e.rect.y };
          }}
        >
          <Personalization
            width={width}
            mode={s.mode}
            scale={s.scale}
            set={set}
            changed={!sameMode(s.mode, mode) || s.scale !== scale}
            reset={() => set({ mode, scale })}
            apply={apply}
            preview={(kind) => (
              <Monitor7>
                {kind === "pipes" || kind === "pipes-rt" ? (
                  <PipesPreview rt={kind === "pipes-rt"} />
                ) : (
                  <View
                    style={{
                      position: "absolute",
                      left: SCREEN.x,
                      top: SCREEN.y,
                      width: SCREEN.w,
                      height: SCREEN.h,
                      backgroundColor: BLACK,
                    }}
                  />
                )}
              </Monitor7>
            )}
          />
          {overlay === null ? null : overlay(wm.state().area)}
        </View>
      </OriginContext.Provider>
    );
  const page =
    tab === "Background" ? (
      <BackgroundTab s={s} set={set} gradient={gradient} popup={popup} />
    ) : tab === "Screen Saver" ? (
      <ScreenSaverTab s={s} set={set} gradient={gradient} popup={popup} />
    ) : tab === "Appearance" ? (
      <AppearanceTab s={s} set={set} popup={popup} />
    ) : (
      <SettingsTab s={s} set={set} gradient={gradient} popup={popup} />
    );
  return (
    <OriginContext.Provider value={origin}>
      <View
        testID="display-properties"
        style={{
          flexGrow: 1,
          backgroundColor: FACE,
          color: BLACK,
          fontFamily: FAMILY,
          fontSize: FONT,
          padding: 6,
          paddingBottom: 8,
          gap: 7,
        }}
        // What popups are placed from: the window's content, which this box is
        // (agent-app.tsx's placement).
        onMouseDownCapture={(e) => {
          origin.current = { x: e.rect.x, y: e.rect.y };
        }}
      >
        <TabControl
          tabs={TABS}
          selected={tab}
          onSelect={setTab}
          testID="display-tabs"
        >
          {page}
        </TabControl>
        <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
          <PushButton
            label="OK"
            isDefault
            onClick={() => apply(() => wm.close(id))}
            testID="display-ok"
          />
          <PushButton
            label="Cancel"
            onClick={() => wm.close(id)}
            testID="display-cancel"
          />
          <PushButton
            label="&Apply"
            disabled={same(s, applied) && sameMode(s.mode, mode)}
            onClick={() => apply(() => {})}
            testID="display-apply"
          />
        </View>
        {overlay === null ? null : overlay(wm.state().area)}
      </View>
    </OriginContext.Provider>
  );
}
