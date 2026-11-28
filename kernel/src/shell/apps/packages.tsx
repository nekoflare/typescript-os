// Every npm package in jsOS: the ones compiled into the kernel (with how
// much of it they are) and the ones that build it. The build puts the list
// in (__JSOS_PACKAGES__, from esbuild's metafile and package-lock.json).
import { Text, View } from "../../react-fb";
import type { AppProps } from "../apps";
import { C, mix, useClassic, useTheme } from "../theme";
import { ScrollView, bytes, cardEdges, cardStyle, scrollContentWidth } from "../ui";

/** What jsOS uses each one for. */
const ROLE: Record<string, string> = {
  react: "Every window, the taskbar: all of this desktop",
  "react-reconciler": "The renderers: react-fb (this screen) and react-text (serial)",
  scheduler: "React's scheduler: decides when renders run",
  clsx: "The clsx demo at boot: class name strings",
  mitt: "The mitt demo at boot: an event emitter",
  tinyqueue: "The tinyqueue demo at boot: a priority run queue",
  typescript: "tsc: the kernel's TypeScript to JavaScript",
  esbuild: "Bundles the kernel and these packages into one file",
  "@types/react": "Types for tsc",
  "@types/react-reconciler": "Types for tsc",
  csstype: "Types for tsc (through @types/react)",
};

function License({ name }: { name: string }) {
  return (
    <View style={{ backgroundColor: C.surface0, borderRadius: 4, paddingX: 6 }}>
      <Text style={{ fontSize: 11, color: C.subtext }}>{name}</Text>
    </View>
  );
}

function Bundled({ p, biggest, width }: { p: BundledPackage; biggest: number; width: number }) {
  const { theme } = useTheme();
  const classic = useClassic();
  const inner = width - 20 - cardEdges(classic);
  const bar = Math.max(2, Math.round((p.bytes / biggest) * inner));
  const needed = p.dependents.filter((d) => d !== "jsos-kernel");
  return (
    <View testID={`pkg-${p.name}`} style={{ ...cardStyle(classic), padding: 10, gap: 3 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ fontWeight: "bold" }}>
          {p.name}
          <Text style={{ color: C.subtext, fontWeight: "normal" }}>@{p.version}</Text>
        </Text>
        <License name={p.license} />
        <View style={{ flexGrow: 1 }} />
        <Text style={{ fontFamily: "monospace", fontSize: 13, color: theme.accent }}>{bytes(p.bytes)}</Text>
      </View>
      <View style={{ height: 4, width: inner, backgroundColor: C.surface0, borderRadius: 2 }}>
        <View style={{ height: 4, width: bar, backgroundColor: theme.accent, borderRadius: 2 }} />
      </View>
      <View style={{ width: inner }}>
        <Text style={{ fontSize: 14, color: C.text }}>{p.description}</Text>
      </View>
      <View style={{ width: inner }}>
        <Text style={{ fontSize: 13, color: C.subtext }}>
          {ROLE[p.name] ?? ""}
          {needed.length ? `  ·  needed by ${needed.join(", ")}` : ""}
          {p.author ? `  ·  by ${p.author}` : ""}
        </Text>
      </View>
    </View>
  );
}

function BuildTool({ p, width }: { p: NpmPackage; width: number }) {
  return (
    <View testID={`pkg-${p.name}`} style={{ paddingX: 10, paddingY: 4, gap: 1 }}>
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        <Text style={{ fontWeight: "bold", fontSize: 14 }}>
          {p.name}
          <Text style={{ color: C.subtext, fontWeight: "normal" }}>@{p.version}</Text>
        </Text>
        <License name={p.license} />
      </View>
      <View style={{ width: width - 20 }}>
        <Text style={{ fontSize: 13, color: C.subtext }}>{ROLE[p.name] ?? p.description}</Text>
      </View>
    </View>
  );
}

export function Packages({ width }: AppProps) {
  const { theme } = useTheme();
  const pkgs = __JSOS_PACKAGES__;
  // The content's width: the window's, less the padding around and inside the ScrollView and its bar.
  const w = scrollContentWidth(width - 16, useClassic()) - 12;
  const npmBytes = pkgs.bundled.reduce((sum, p) => sum + p.bytes, 0);
  const share = Math.round((npmBytes / pkgs.totalBytes) * 100);
  return (
    <View style={{ flexGrow: 1, padding: 8 }}>
      <ScrollView testID="packages">
        <View style={{ padding: 6, gap: 8 }}>
          <View style={{ backgroundColor: mix(theme.accent, C.base, 0.85), borderRadius: 8, padding: 10, gap: 2 }}>
            <Text style={{ fontSize: 20, fontWeight: "bold" }}>
              {pkgs.bundled.length + pkgs.build.length} npm packages
            </Text>
            <View style={{ width: w - 20 }}>
              <Text style={{ color: C.subtext, fontSize: 14 }}>
                {pkgs.bundled.length} compiled into the kernel, unmodified: {bytes(npmBytes)} of its {bytes(pkgs.totalBytes)} of
                JavaScript ({share}%), next to {bytes(pkgs.ownBytes)} of jsOS's own TypeScript. {pkgs.build.length} more build it.
              </Text>
            </View>
          </View>
          <Text style={{ color: theme.accent, fontWeight: "bold" }}>In the kernel</Text>
          {pkgs.bundled.map((p) => (
            <Bundled key={p.name} p={p} biggest={pkgs.bundled[0].bytes} width={w} />
          ))}
          <Text style={{ color: theme.accent, fontWeight: "bold" }}>Building it</Text>
          {pkgs.build.map((p) => (
            <BuildTool key={p.name} p={p} width={w} />
          ))}
        </View>
      </ScrollView>
    </View>
  );
}
