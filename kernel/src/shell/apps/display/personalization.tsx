// Display Properties in the aero look: Windows 7's Personalization, a page of
// the Control Panel. Its themes (a wallpaper and a window color each, and the
// other looks), and at the bottom the way to each part of one by itself:
// Desktop Background, Window Color, and Screen Saver Settings, which is a
// dialog. Display, under See also, has the screen's resolution. What a click
// chooses shows at once; Cancel on a page puts back what there was.
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { Surface } from "@/fb";
import { IMAGE_FILES, fitSurface, loadImage } from "@/image";
import { SCALES, sizesOf, useDisplay, usableScale } from "@/display";
import type { Mode } from "@/display";
import { monitorName } from "@/hw/display/edid";
import { Text, View } from "@/react-fb";
import { useSystem } from "@/store";
import type { SaverKind } from "@/store";
import { Ground, SEVEN_TEXT, smallArt } from "@/shell/aero/controls";
import { HOT } from "@/shell/aero/glass";
import {
  CHOSEN,
  PageBar,
  PageLink,
  PagePane,
  PageSlider,
  PageStrip,
  PageText,
  PageTitle,
  glassTile,
  usePages,
} from "@/shell/aero/controls-pages";
import { APPEARANCE } from "@/shell/art";
import { useDecoders } from "@/shell/decoders";
import { log } from "@/shell/log";
import { themeIn } from "@/shell/settings";
import {
  PALETTES,
  glassColor,
  GLASS_COLORS,
  mix,
  useTheme,
  wallpapersFor,
} from "@/shell/theme";
import type { Look, Theme, Wallpaper } from "@/shell/theme";
import { AppIcon, ScrollView } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import { CheckBox, Dialog, Group, PushButton } from "../paint/widgets";
import { AdvancedDisplay } from "./advanced";
import { ComboBox, Spinner } from "./controls";

const PAGES = ["home", "background", "color", "resolution"] as const;
type Page = (typeof PAGES)[number];
const PAGE_NAMES: Record<Page, string> = {
  home: "Personalization",
  background: "Desktop Background",
  color: "Window Color and Appearance",
  resolution: "Screen Resolution",
};
export const SAVERS_7: { kind: SaverKind; name: string }[] = [
  { kind: "none", name: "(None)" },
  { kind: "blank", name: "Blank" },
  { kind: "pipes", name: "3D Pipes" },
  { kind: "pipes-rt", name: "3D Pipes (RT)" },
];

/** The window colors that go with the wallpapers, in their order. */
const THEME_COLORS = ["Sky", "Sea", "Twilight", "Leaf", "Violet"];
const themes7 = (): { name: string; wallpaper: Wallpaper; accent: number }[] =>
  wallpapersFor("aero").map((wallpaper, i) => ({
    name: i === 0 ? "TypeScriptOS" : wallpaper.name,
    wallpaper,
    accent:
      GLASS_COLORS.find((g) => g.name === THEME_COLORS[i])?.color ??
      GLASS_COLORS[0].color,
  }));
const OTHERS: { look: Look; name: string }[] = [
  { look: "classic", name: "Classic" },
  { look: "original", name: "Original" },
  { look: "modern", name: "Modern" },
];

/** How Windows 7 shows its window colors there: each over white, as strongly as it has it. */
const FACES: Readonly<Record<string, number>> = {
  Sky: 0xd7e9fd,
  Twilight: 0x5885c9,
  Sea: 0x5bd7d7,
  Leaf: 0x66c558,
  Lime: 0xb0e267,
  Sun: 0xfded87,
  Pumpkin: 0xfebe58,
  Ruby: 0xd94c4b,
  Fuchsia: 0xff80ca,
  Blush: 0xfed4f8,
  Violet: 0x9f7fc0,
  Lavender: 0xd7c6d9,
  Taupe: 0xcbc2a5,
  Chocolate: 0x8b6867,
  Slate: 0x97a0a9,
  Frost: 0xe7e7e7,
};
/** The same for a color as the slider has it: paler with less of it, up to the color itself. */
function faceOf(accent: number, intensity?: number): number {
  const { name, intensity: own } = glassColor(accent);
  const face = FACES[name] ?? mix(0xffffff, accent, 0.6);
  if (intensity === undefined || intensity === own) return face;
  return intensity < own
    ? mix(0xffffff, face, intensity / own)
    : mix(face, accent, (intensity - own) / (255 - own));
}

/** A wallpaper, w x h pixels. */
function Picture({
  wallpaper,
  w,
  h,
}: {
  wallpaper: Wallpaper;
  w: number;
  h: number;
}) {
  const { art, image, colors } = wallpaper;
  const shown = useMemo(
    (): Surface | null =>
      image !== undefined
        ? fitSurface(image, w, h)
        : art !== undefined
          ? smallArt(art, w, h)
          : null,
    [art, image, w, h],
  );
  return (
    <View
      style={{
        width: w,
        height: h,
        flexShrink: 0,
        backgroundGradient: colors,
        alignItems: "center",
        justifyContent: "center",
        shadow: 3,
      }}
    >
      {shown === null ? null : (
        <View
          image={shown}
          style={{ width: shown.width, height: shown.height }}
        />
      )}
    </View>
  );
}

/** A small window of a look's, in front of its desktop. */
function LookWindow({ theme }: { theme: Theme }) {
  const C = PALETTES[theme.look];
  const classic = theme.look === "classic";
  return (
    <View
      style={{
        width: 56,
        height: 56,
        backgroundColor: classic ? 0xffffff : C.base,
        borderWidth: 1,
        borderColor: classic ? 0x404040 : C.surface2,
        borderRadius: classic ? 0 : 4,
        padding: 2,
        gap: 6,
      }}
    >
      <View
        style={{
          height: 16,
          paddingX: 5,
          justifyContent: "center",
          backgroundColor: classic ? theme.accent : C.surface0,
        }}
      >
        <View style={{ height: 4, width: 38, backgroundColor: 0xffffff }} />
      </View>
      <View
        style={{
          height: 4,
          width: 28,
          marginLeft: 5,
          backgroundColor: classic ? 0x000000 : theme.accent,
        }}
      />
    </View>
  );
}

/** A theme: its desktop, a tile of its glass before it, and its name. */
function ThemeTile({
  name,
  picture,
  front,
  on,
  onClick,
  testID,
}: {
  name: string;
  picture: ReactNode;
  front: ReactNode;
  on: boolean;
  onClick: () => void;
  testID: string;
}) {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        width: 121,
        height: 113,
        flexShrink: 0,
        ...(on
          ? CHOSEN
          : hover
            ? {
                borderWidth: 1,
                borderColor: HOT.edge,
                borderRadius: 3,
                innerBorder: HOT.light,
                gradient: HOT.gradient,
              }
            : { borderWidth: 1, borderColor: 0xffffff, borderAlpha: 0 }),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      <View style={{ position: "absolute", left: 30, top: 9 }}>{picture}</View>
      <View style={{ position: "absolute", left: 4, top: 33 }}>{front}</View>
      <View
        style={{
          position: "absolute",
          left: 2,
          right: 2,
          top: 93,
          alignItems: "center",
        }}
      >
        <Text numberOfLines={1} style={SEVEN_TEXT}>
          {name}
        </Text>
      </View>
    </View>
  );
}

/** The name of a group of themes or pictures, and the line that goes on from it. */
function GroupHead({ label }: { label: string }) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        height: 22,
        paddingLeft: 9,
        paddingRight: 9,
        flexShrink: 0,
      }}
    >
      <Text style={{ ...SEVEN_TEXT, color: 0x1f3a93 }}>{label}</Text>
      <View style={{ flexGrow: 1, height: 1, backgroundColor: 0xe2e6ea }} />
    </View>
  );
}

/** One of the four at the bottom: a picture, where it goes, and what it is now. */
function Part({
  picture,
  label,
  now,
  onClick,
  testID,
}: {
  picture: ReactNode;
  label: string;
  now: string;
  onClick: () => void;
  testID: string;
}) {
  return (
    <View
      testID={testID}
      style={{ width: 170, alignItems: "center" }}
      onClick={onClick}
    >
      <View style={{ height: 48, justifyContent: "center" }}>{picture}</View>
      <View style={{ height: 5 }} />
      <View style={{ flexDirection: "row", justifyContent: "center" }}>
        <PageLink onClick={onClick}>{label}</PageLink>
      </View>
      <PageText gray lines={1}>
        {now}
      </PageText>
    </View>
  );
}

function Home({
  go,
  saver,
}: {
  go: (p: Page) => void;
  /** Opens the screen saver's settings. */
  saver: () => void;
}) {
  const { theme, setTheme } = useTheme();
  const kind = useSystem((s) => s.saver);
  const all = themes7();
  const on = all.findIndex(
    (t) =>
      t.accent === theme.accent &&
      theme.intensity === undefined &&
      theme.wallpaper.image === undefined &&
      t.wallpaper.art === theme.wallpaper.art,
  );
  const glass = (accent: number, intensity?: number): ReactNode => {
    const img = glassTile(faceOf(accent, intensity), 200);
    return <View image={img} style={{ width: 56, height: 56 }} />;
  };
  const row = {
    flexDirection: "row",
    flexWrap: "wrap",
    paddingLeft: 9,
    paddingBottom: 8,
  } as const;
  const mine = glassColor(theme.accent);
  return (
    <View
      style={{ flexGrow: 1, paddingLeft: 21, paddingRight: 10, paddingTop: 17 }}
    >
      <PageTitle>Change the visuals on your computer</PageTitle>
      <View style={{ height: 6 }} />
      <PageText>
        Click a theme to change the desktop background and window color all at
        once.
      </PageText>
      <View style={{ height: 6 }} />
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          borderWidth: 1,
          borderColor: 0x828790,
        }}
      >
        <ScrollView testID="personalization-themes">
          {on >= 0 ? null : (
            <>
              <GroupHead label="My Themes (1)" />
              <View style={row}>
                <ThemeTile
                  name="Unsaved Theme"
                  picture={
                    <Picture wallpaper={theme.wallpaper} w={82} h={54} />
                  }
                  front={glass(theme.accent, theme.intensity)}
                  on
                  onClick={() => {}}
                  testID="theme-unsaved"
                />
              </View>
            </>
          )}
          <GroupHead label={`Aero Themes (${all.length})`} />
          <View style={row}>
            {all.map((t, i) => (
              <ThemeTile
                key={t.name}
                name={t.name}
                picture={<Picture wallpaper={t.wallpaper} w={82} h={54} />}
                front={glass(t.accent)}
                on={i === on}
                onClick={() => {
                  log("display", `theme ${t.name}`);
                  setTheme({
                    ...theme,
                    accent: t.accent,
                    intensity: undefined,
                    wallpaper: t.wallpaper,
                  });
                }}
                testID={`theme-${t.name}`}
              />
            ))}
          </View>
          <GroupHead label={`Other Looks (${OTHERS.length})`} />
          <View style={row}>
            {OTHERS.map(({ look, name }) => {
              const t = themeIn(look);
              return (
                <ThemeTile
                  key={look}
                  name={name}
                  picture={<Picture wallpaper={t.wallpaper} w={82} h={54} />}
                  front={<LookWindow theme={t} />}
                  on={false}
                  onClick={() => {
                    log("display", `look ${look}`);
                    setTheme(t);
                  }}
                  testID={`look-${look}`}
                />
              );
            })}
          </View>
        </ScrollView>
      </View>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "space-around",
          flexShrink: 0,
          paddingTop: 15,
          paddingBottom: 13,
        }}
      >
        <Part
          picture={<Picture wallpaper={theme.wallpaper} w={64} h={43} />}
          label="Desktop Background"
          now={theme.wallpaper.name.replace(/\.[a-z]+$/i, "")}
          onClick={() => go("background")}
          testID="personalization-background"
        />
        <Part
          picture={
            <View style={{ width: 44, height: 44, overflow: "hidden" }}>
              <View
                image={smallTile(theme.accent, theme.intensity)}
                style={{ width: 44, height: 44 }}
              />
            </View>
          }
          label="Window Color"
          now={mine.name}
          onClick={() => go("color")}
          testID="personalization-color"
        />
        <Part
          picture={<AppIcon icon="pipes" size={48} />}
          label="Screen Saver"
          now={SAVERS_7.find((x) => x.kind === kind)?.name ?? ""}
          onClick={saver}
          testID="personalization-saver"
        />
      </View>
    </View>
  );
}
const smallTile = (accent: number, intensity?: number): Surface =>
  fitSurface(glassTile(faceOf(accent, intensity)), 44, 44);

// ------------------------------------------------------------ Window Color

function ColorTile({
  color,
  name,
  on,
  onClick,
  testID,
}: {
  color: number;
  name: string;
  on: boolean;
  onClick: () => void;
  testID: string;
}) {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        width: 72,
        height: 72,
        alignItems: "center",
        justifyContent: "center",
        ...(on
          ? CHOSEN
          : hover
            ? {
                borderWidth: 1,
                borderRadius: 3,
                borderColor: HOT.edge,
                gradient: HOT.gradient,
              }
            : { borderWidth: 1, borderColor: 0xffffff, borderAlpha: 0 }),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      <View style={{ width: 54, height: 54, shadow: 3, borderRadius: 4 }} />
      <View
        key={name}
        image={glassTile(faceOf(color))}
        style={{
          position: "absolute",
          left: 7,
          top: 7,
          width: 56,
          height: 56,
        }}
      />
    </View>
  );
}
function WindowColor() {
  const { theme, setTheme } = useTheme();
  const now = glassColor(theme.accent);
  return (
    <View style={{ paddingLeft: 109, paddingTop: 19 }}>
      <PageTitle>
        Change the color of your window borders, Start menu, and taskbar
      </PageTitle>
      <View style={{ height: 10 }} />
      <View
        style={{
          width: 8 * 72 + 5,
          marginLeft: 5,
          flexDirection: "row",
          flexWrap: "wrap",
        }}
      >
        {GLASS_COLORS.map((g) => (
          <ColorTile
            key={g.name}
            color={g.color}
            name={g.name}
            on={g.color === theme.accent}
            onClick={() => {
              log("display", `window color ${g.name}`);
              setTheme({ ...theme, accent: g.color, intensity: undefined });
            }}
            testID={`window-color-${g.name}`}
          />
        ))}
      </View>
      <View style={{ height: 4 }} />
      <View style={{ flexDirection: "row", marginLeft: 5, gap: 4 }}>
        <PageText>Current color:</PageText>
        <PageText gray testID="window-color-name">
          {now.name}
        </PageText>
      </View>
      <View style={{ height: 14 }} />
      <CheckBox
        label="Enable transparency"
        on={theme.opaque !== true}
        onToggle={() =>
          setTheme({
            ...theme,
            opaque: theme.opaque === true ? undefined : true,
          })
        }
        testID="window-color-transparency"
      />
      <View style={{ height: 20 }} />
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <View style={{ width: 103 }}>
          <PageText>Color intensity:</PageText>
        </View>
        <PageSlider
          value={(theme.intensity ?? now.intensity) / 255}
          width={260}
          onChange={(v) =>
            setTheme({ ...theme, intensity: Math.round(v * 255) })
          }
          testID="window-color-intensity"
        />
      </View>
    </View>
  );
}

// ------------------------------------------------------------ Desktop Background

const POSITIONS = ["Tile", "Center"];
function PictureTile({
  wallpaper,
  on,
  onClick,
  testID,
}: {
  wallpaper: Wallpaper;
  on: boolean;
  onClick: () => void;
  testID: string;
}) {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        width: 109,
        height: 71,
        alignItems: "center",
        justifyContent: "center",
        ...(on
          ? CHOSEN
          : hover
            ? {
                borderWidth: 1,
                borderRadius: 3,
                borderColor: HOT.edge,
                gradient: HOT.gradient,
              }
            : { borderWidth: 1, borderColor: 0xffffff, borderAlpha: 0 }),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      <Picture wallpaper={wallpaper} w={88} h={55} />
    </View>
  );
}
function Background() {
  const { theme, setTheme } = useTheme();
  const now = theme.wallpaper;
  const [first] = wallpapersFor("aero");
  const ready = useDecoders();
  const pictures = useMemo(
    () =>
      IMAGE_FILES.flatMap((name): Wallpaper[] => {
        const image = loadImage(name);
        return image === null ? [] : [{ name, colors: first.colors, image }];
      }),
    [ready],
  );
  // The wallpaper that's one's own (a picture Paint or Files made it of) is there while it's on.
  const own =
    now.image !== undefined && !pictures.some((p) => p.name === now.name)
      ? [now]
      : [];
  const groups: [string, Wallpaper[]][] = [
    ["TypeScriptOS", wallpapersFor("aero")],
    ["Pictures", [...own, ...pictures]],
  ];
  const choose = (w: Wallpaper): void => {
    log("display", `wallpaper ${w.name}`);
    setTheme({
      ...theme,
      wallpaper: w.image === undefined ? w : { ...w, tile: now.tile === true },
    });
  };
  return (
    <View
      style={{
        width: 600,
        marginLeft: 97,
        paddingTop: 14,
        paddingBottom: 14,
      }}
    >
      <PageTitle>Choose your desktop background</PageTitle>
      <View style={{ height: 6 }} />
      <PageText>Click a picture to make it your desktop background.</PageText>
      <View style={{ height: 14 }} />
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          borderWidth: 1,
          borderColor: 0x828790,
        }}
      >
        <ScrollView testID="background-pictures">
          {groups.map(([name, list]) => (
            <View key={name} style={{ paddingTop: 6 }}>
              <GroupHead label={`${name} (${list.length})`} />
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  paddingLeft: 10,
                  gap: 4,
                }}
              >
                {list.map((w) => (
                  <PictureTile
                    key={w.name}
                    wallpaper={w}
                    on={
                      w.name === now.name &&
                      (w.image === undefined) === (now.image === undefined)
                    }
                    onClick={() => choose(w)}
                    testID={`background-${w.name}`}
                  />
                ))}
              </View>
            </View>
          ))}
        </ScrollView>
      </View>
      {now.image === undefined ? null : (
        <>
          <View style={{ height: 10 }} />
          <PageText>Picture position:</PageText>
          <View style={{ height: 5 }} />
          <ComboBox
            testID="background-position"
            items={POSITIONS}
            value={now.tile === true ? 0 : 1}
            width={170}
            onChange={(i) =>
              setTheme({ ...theme, wallpaper: { ...now, tile: i === 0 } })
            }
          />
        </>
      )}
    </View>
  );
}

// ------------------------------------------------------------ Screen Resolution

const DEPTHS: Record<number, string> = {
  15: "High Color (15 bit)",
  16: "High Color (16 bit)",
  24: "True Color (24 bit)",
  32: "True Color (32 bit)",
};
function Resolution({
  mode,
  scale,
  set,
  advanced,
}: {
  mode: Mode;
  scale: number;
  set: (p: { mode?: Mode; scale?: number }) => void;
  /** Opens the adapter's and the monitor's settings. */
  advanced: () => void;
}) {
  const adapter = useDisplay((d) => d.adapter);
  const monitor = useDisplay((d) => d.monitor);
  const modes = sizesOf(adapter !== null ? adapter.modes : [mode]);
  const depths = [...new Set(modes.map((m) => m.bpp))].sort((a, b) => a - b);
  const sizes = modes
    .filter((m) => m.bpp === mode.bpp)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  const scales = SCALES.filter((p) => usableScale(mode, p));
  const pick = (m: Mode): void =>
    set({
      mode: m,
      scale: usableScale(m, scale)
        ? scale
        : Math.max(...SCALES.filter((p) => p <= scale && usableScale(m, p))),
    });
  /** The mode of `bpp` bits nearest in size. */
  const atDepth = (bpp: number): Mode => {
    const area = (m: Mode): number => m.width * m.height;
    return modes
      .filter((m) => m.bpp === bpp)
      .reduce((a, b) =>
        Math.abs(area(b) - area(mode)) < Math.abs(area(a) - area(mode)) ? b : a,
      );
  };
  const row = (label: string, what: ReactNode): ReactNode => (
    <View style={{ flexDirection: "row", alignItems: "center", height: 35 }}>
      <View style={{ width: 104 }}>
        <PageText>{label}</PageText>
      </View>
      {what}
    </View>
  );
  const h = 74;
  const w = Math.max(
    60,
    Math.min(130, Math.round((h * mode.width) / mode.height)),
  );
  return (
    <View style={{ width: 566, marginLeft: 109, paddingTop: 19 }}>
      <PageTitle>Change the appearance of your display</PageTitle>
      <View style={{ height: 11 }} />
      <View
        style={{
          height: 114,
          borderWidth: 1,
          borderColor: 0x828790,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View
          style={{
            width: w,
            height: h,
            borderWidth: 3,
            borderColor: 0x6cc0f0,
            borderRadius: 3,
            gradient: [
              { at: 0, color: 0x4a86d8, alpha: 255 },
              { at: 0.5, color: 0x2a5cb8, alpha: 255 },
              { at: 1, color: 0x1a3c90, alpha: 255 },
            ],
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ fontSize: 34, fontWeight: "bold", color: 0xffffff }}>
            1
          </Text>
        </View>
      </View>
      <View style={{ height: 10 }} />
      {row(
        "Display:",
        <PageText testID="resolution-display">
          {`1. ${monitorName(monitor ?? null)}`}
        </PageText>,
      )}
      {row(
        "Resolution:",
        <ComboBox
          testID="display-area"
          items={sizes.map((m) => `${m.width} \u00d7 ${m.height}`)}
          value={Math.max(
            0,
            sizes.findIndex(
              (m) => m.width === mode.width && m.height === mode.height,
            ),
          )}
          width={183}
          disabled={sizes.length < 2}
          onChange={(i) => pick(sizes[i])}
        />,
      )}
      {row(
        "Colors:",
        <ComboBox
          testID="display-depth"
          items={depths.map((d) => DEPTHS[d] ?? `${d} bit`)}
          value={Math.max(0, depths.indexOf(mode.bpp))}
          width={183}
          disabled={depths.length < 2}
          onChange={(i) => pick(atDepth(depths[i]))}
        />,
      )}
      {row(
        "Text size:",
        <ComboBox
          testID="display-scale"
          items={scales.map((p) =>
            p === 100
              ? "Smaller - 100% (default)"
              : p === 125
                ? "Medium - 125%"
                : p === 150
                  ? "Larger - 150%"
                  : `${p}%`,
          )}
          value={Math.max(0, scales.indexOf(scale))}
          width={183}
          onChange={(i) => set({ scale: scales[i] })}
        />,
      )}
      {adapter === null ? null : (
        <>
          <View style={{ height: 14 }} />
          <View
            style={{ flexDirection: "row", justifyContent: "space-between" }}
          >
            <PageText gray>{`Adapter: ${adapter.name}`}</PageText>
            {mode.rate === undefined ? null : (
              <PageLink onClick={advanced} testID="display-advanced-open">
                Advanced settings
              </PageLink>
            )}
          </View>
        </>
      )}
    </View>
  );
}

// ------------------------------------------------------------ Screen Saver Settings

function SaverSettings({
  preview,
  onClose,
}: {
  /** The monitor showing it. */
  preview: (kind: SaverKind) => ReactNode;
  onClose: () => void;
}) {
  const saver = useSystem((s) => s.saver);
  const minutes = useSystem((s) => s.saverMinutes);
  const setSaver = useSystem((s) => s.setSaver);
  const previewSaver = useSystem((s) => s.previewSaver);
  const [kind, setKind] = useState(saver);
  const [wait, setWait] = useState(minutes);
  const none = kind === "none";
  const apply = (): void => {
    log("display", `screen saver ${kind} ${wait} min`);
    setSaver(kind, wait);
  };
  const ok = (): void => {
    if (kind !== saver || wait !== minutes) apply();
    onClose();
  };
  return (
    <Dialog
      title="Screen Saver Settings"
      area={{ w: 0, h: 0 }}
      width={414}
      height={398}
      onClose={onClose}
      onEnter={ok}
      testID="saver-settings"
    >
      <View
        style={{
          flexGrow: 1,
          backgroundColor: 0xffffff,
          borderWidth: 1,
          borderColor: 0x898c95,
          padding: 12,
          gap: 10,
        }}
      >
        {preview(kind)}
        <Ground.Provider value={0xffffff}>
          <Group label="Screen saver">
            <View
              style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
            >
              <ComboBox
                testID="display-saver"
                items={SAVERS_7.map((x) => x.name)}
                value={SAVERS_7.findIndex((x) => x.kind === kind)}
                width={190}
                onChange={(i) => setKind(SAVERS_7[i].kind)}
              />
              <PushButton
                label="Preview"
                disabled={none}
                onClick={() => previewSaver(kind)}
                testID="display-saver-preview"
              />
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingTop: 8,
              }}
            >
              <PageText gray={none}>Wait:</PageText>
              <Spinner
                testID="display-wait"
                value={wait}
                min={1}
                max={60}
                width={50}
                disabled={none}
                onChange={setWait}
              />
              <PageText gray={none}>minutes</PageText>
            </View>
          </Group>
        </Ground.Provider>
      </View>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "end",
          gap: 6,
          paddingTop: 8,
          flexShrink: 0,
        }}
      >
        <PushButton label="OK" isDefault onClick={ok} testID="saver-ok" />
        <PushButton label="Cancel" onClick={onClose} testID="saver-cancel" />
        <PushButton
          label="Apply"
          disabled={kind === saver && wait === minutes}
          onClick={apply}
          testID="saver-apply"
        />
      </View>
    </Dialog>
  );
}

// ------------------------------------------------------------ the window

export function Personalization({
  width,
  mode,
  scale,
  set,
  changed,
  reset,
  apply,
  preview,
}: {
  width: number;
  /** What Screen Resolution says, not in effect until it's applied. */
  mode: Mode;
  scale: number;
  set: (p: { mode?: Mode; scale?: number }) => void;
  changed: boolean;
  /** Puts back what's in effect. */
  reset: () => void;
  /** `mode`: that one, rather than what Screen Resolution says. */
  apply: (done: () => void, mode?: Mode) => void;
  preview: (kind: SaverKind) => ReactNode;
}) {
  const wm = useWM();
  const { theme, setTheme } = useTheme();
  const pages = usePages<Page>("display", PAGES);
  const { page } = pages;
  /** What there was when the page was come to, for its Cancel. */
  const [before, setBefore] = useState(theme);
  const [saver, setSaver] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const go = (p: Page): void => {
    setBefore(theme);
    pages.go(p);
  };
  const panel = (): void => wm.open("settings");
  const crumbs = [
    { label: "Control Panel", go: panel },
    { label: PAGE_NAMES.home, go: () => go("home") },
    ...(page === "home"
      ? []
      : [{ label: PAGE_NAMES[page], go: () => go(page) }]),
  ];
  return (
    <View testID="personalization" style={{ flexGrow: 1 }}>
      <PageBar
        width={width}
        icon={APPEARANCE}
        crumbs={crumbs}
        back={pages.back}
        forward={pages.forward}
        testID="personalization"
      />
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          flexDirection: "row",
          backgroundColor: 0xffffff,
        }}
      >
        {page === "home" ? (
          <>
            <PagePane
              home={{
                label: "Control Panel Home",
                go: panel,
                testID: "personalization-panel",
              }}
              links={[]}
              also={[
                {
                  label: "Display",
                  go: () => go("resolution"),
                  testID: "personalization-display",
                },
              ]}
            />
            <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}>
              <Home go={go} saver={() => setSaver(true)} />
            </View>
          </>
        ) : page === "color" ? (
          <WindowColor />
        ) : page === "background" ? (
          <Background />
        ) : (
          <Resolution
            mode={mode}
            scale={scale}
            set={set}
            advanced={() => setAdvanced(true)}
          />
        )}
      </View>
      {page === "home" ? null : page === "resolution" ? (
        <PageStrip to={675}>
          <PushButton
            label="OK"
            isDefault
            onClick={() => (changed ? apply(() => go("home")) : go("home"))}
            testID="display-ok"
          />
          <PushButton
            label="Cancel"
            onClick={() => {
              reset();
              go("home");
            }}
            testID="display-cancel"
          />
          <PushButton
            label="Apply"
            disabled={!changed}
            onClick={() => apply(() => {})}
            testID="display-apply"
          />
        </PageStrip>
      ) : (
        <PageStrip to={page === "color" ? 700 : 713}>
          <PushButton
            label="Save changes"
            width={101}
            isDefault
            onClick={() => go("home")}
            testID="personalization-save"
          />
          <PushButton
            label="Cancel"
            onClick={() => {
              setTheme(before);
              go("home");
            }}
            testID="personalization-cancel"
          />
        </PageStrip>
      )}
      {saver ? (
        <SaverSettings preview={preview} onClose={() => setSaver(false)} />
      ) : null}
      {advanced ? (
        <AdvancedDisplay
          area={{ w: 0, h: 0 }}
          mode={mode}
          // (At once, as Windows does it, with a resolution that's picked.)
          onOk={(m) => {
            setAdvanced(false);
            apply(() => {}, m);
          }}
          onClose={() => setAdvanced(false)}
        />
      ) : null}
    </View>
  );
}
