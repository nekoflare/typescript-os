// Settings: the accent color and the wallpaper, through the theme context.
import { Text, View } from "../../react-fb";
import type { AppProps } from "../apps";
import { log } from "../log";
import { ACCENTS, C, WALLPAPERS, useTheme } from "../theme";
import { Heading } from "../ui";

export function Settings(_props: AppProps) {
  const { theme, setTheme } = useTheme();
  return (
    <View style={{ flexGrow: 1, padding: 16, gap: 10 }}>
      <Heading>Accent color</Heading>
      <View style={{ flexDirection: "row", gap: 10 }}>
        {ACCENTS.map((color, i) => (
          <View
            key={color}
            testID={`accent-${i}`}
            style={{
              width: 32,
              height: 32,
              borderRadius: 16,
              backgroundColor: color,
              borderWidth: theme.accent === color ? 3 : 0,
              borderColor: C.text,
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
      <View style={{ flexDirection: "row", gap: 10 }}>
        {WALLPAPERS.map((w) => (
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
                borderColor: theme.wallpaper.name === w.name ? theme.accent : C.surface2,
              }}
            />
            <Text style={{ fontSize: 12, color: theme.wallpaper.name === w.name ? C.text : C.subtext }}>{w.name}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}
