// Settings: the look (classic, original, modern or aero), the accent color (classic: the
// title bars) and the wallpaper, through the theme context; the clock (12 or
// 24 hours), and the keyboard layouts that are one's own (which Meta+Space
// and the taskbar's indicator go between), through the system store. The
// page scrolls when the window is too short for it. In the aero look it's
// Windows 7's Control Panel instead (./control-panel.tsx).
import { Text, View } from "@/react-fb";
import type { AppProps } from "@/shell/app-list";
import { ControlPanel } from "./control-panel";
import { log } from "@/shell/log";
import { useSystem } from "@/store";
import {
  accentsFor,
  useAero,
  useTheme,
  wallpapersFor,
  useColors,
} from "@/shell/theme";
import type { Look } from "@/shell/theme";
import { themeIn } from "@/shell/settings";
import { Button, Heading, ScrollView } from "@/shell/ui";

const LOOKS: { look: Look; label: string }[] = [
  { look: "classic", label: "Classic" },
  { look: "original", label: "Original" },
  { look: "modern", label: "Modern" },
  { look: "aero", label: "Aero" },
];

const CLOCKS: { h24: boolean; label: string }[] = [
  { h24: false, label: "12-hour" },
  { h24: true, label: "24-hour" },
];

export function Settings(props: AppProps) {
  return useAero() ? <ControlPanel {...props} /> : <Parts />;
}

function Parts() {
  const C = useColors();
  const { theme, setTheme } = useTheme();
  const classic = theme.look === "classic";
  const clock24 = useSystem((s) => s.clock24);
  const setClock24 = useSystem((s) => s.setClock24);
  const layouts = useSystem((s) => s.layouts);
  const keyboards = useSystem((s) => s.keyboards);
  const keyboard = useSystem((s) => s.keyboard);
  const setKeyboards = useSystem((s) => s.setKeyboards);
  const toggle = (id: string): void => {
    const on = keyboards.includes(id);
    if (on && keyboards.length === 1) return;
    const next = on ? keyboards.filter((k) => k !== id) : [...keyboards, id];
    log("settings", `keyboard ${on ? "-" : "+"}${id}`);
    setKeyboards(next, next.includes(keyboard) ? keyboard : next[0]);
  };
  return (
    <View style={{ flexGrow: 1, padding: classic ? 0 : 8 }}>
      <ScrollView testID="settings">
        <View style={{ padding: 16, gap: 10 }}>
          <Heading>Look</Heading>
          <View style={{ flexDirection: "row", gap: 10 }}>
            {LOOKS.map((l) => (
              <Button
                key={l.look}
                testID={`look-${l.look}`}
                color={theme.look === l.look ? theme.accent : C.surface0}
                textColor={theme.look === l.look && !classic ? C.crust : C.text}
                style={{ width: 80 }}
                onClick={() => {
                  if (theme.look === l.look) return;
                  log("settings", `look ${l.look}`);
                  setTheme(themeIn(l.look));
                }}
              >
                <Text
                  style={{
                    fontWeight: theme.look === l.look ? "bold" : "normal",
                  }}
                >
                  {l.label}
                </Text>
              </Button>
            ))}
          </View>
          <View style={{ height: 4 }} />
          <Heading>{classic ? "Title bars" : "Accent color"}</Heading>
          <View style={{ flexDirection: "row", gap: 10 }}>
            {accentsFor(theme.look).map((color, i) => (
              <View
                key={color}
                testID={`accent-${i}`}
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: classic ? 0 : 16,
                  backgroundColor: color,
                  borderWidth: theme.accent === color ? 3 : classic ? 1 : 0,
                  borderColor:
                    classic && theme.accent !== color ? 0x000000 : C.text,
                }}
                onClick={() => {
                  log("settings", `accent #${color.toString(16)}`);
                  setTheme({ ...theme, accent: color });
                }}
              />
            ))}
          </View>
          <View style={{ height: 4 }} />
          <Heading>Wallpaper</Heading>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
            {wallpapersFor(theme.look).map((w) => (
              <View
                key={w.name}
                testID={`wallpaper-${w.name}`}
                style={{ gap: 4, alignItems: "center" }}
                onClick={() => {
                  log("settings", `wallpaper ${w.name}`);
                  setTheme({ ...theme, wallpaper: w });
                }}
              >
                <View
                  style={{
                    width: 64,
                    height: 44,
                    backgroundGradient: w.colors,
                    borderWidth: theme.wallpaper.name === w.name ? 2 : 1,
                    borderColor:
                      theme.wallpaper.name === w.name
                        ? classic
                          ? 0x000000
                          : theme.accent
                        : C.surface2,
                  }}
                />
                <Text
                  style={{
                    fontSize: 12,
                    color: theme.wallpaper.name === w.name ? C.text : C.subtext,
                  }}
                >
                  {w.name}
                </Text>
              </View>
            ))}
          </View>
          <View style={{ height: 4 }} />
          <Heading>Clock</Heading>
          <View style={{ flexDirection: "row", gap: 10 }}>
            {CLOCKS.map((k) => (
              <Button
                key={k.label}
                testID={`clock-${k.h24 ? 24 : 12}`}
                color={clock24 === k.h24 ? theme.accent : C.surface0}
                textColor={clock24 === k.h24 && !classic ? C.crust : C.text}
                style={{ width: 110 }}
                onClick={() => {
                  if (clock24 === k.h24) return;
                  log("settings", `clock ${k.h24 ? 24 : 12}h`);
                  setClock24(k.h24);
                }}
              >
                <Text
                  style={{ fontWeight: clock24 === k.h24 ? "bold" : "normal" }}
                >
                  {k.label}
                </Text>
              </Button>
            ))}
          </View>
          <View style={{ height: 4 }} />
          <Heading>Keyboard layouts</Heading>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
            {layouts.map((l) => {
              const on = keyboards.includes(l.id);
              return (
                <Button
                  key={l.id}
                  testID={`keyboard-${l.id}`}
                  color={on ? theme.accent : C.surface0}
                  textColor={on && !classic ? C.crust : C.text}
                  style={{ width: 180 }}
                  onClick={() => toggle(l.id)}
                >
                  <Text
                    style={{
                      fontWeight: l.id === keyboard ? "bold" : "normal",
                    }}
                  >{`${l.short}  ${l.name}`}</Text>
                </Button>
              );
            })}
          </View>
          <Text style={{ fontSize: 12, color: C.subtext }}>
            Meta+Space or the taskbar goes to the next of those chosen; the one
            typed with is in bold.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}
