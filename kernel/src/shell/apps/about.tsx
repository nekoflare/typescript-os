// What TypeScriptOS is.
import { machineInfo } from "jsos:intrinsics";
import { version as reactVersion } from "react";
import { Text, View } from "@/react-fb";
import { screen } from "@/fb";
import type { AppProps } from "@/shell/apps";
import { useTheme, useColors } from "@/shell/theme";
import { Row, bytes } from "@/shell/ui";
import { ARCH_NAME } from "@/archname";

export function About(_props: AppProps) {
  const C = useColors();
  const { theme } = useTheme();
  const m = machineInfo();
  const s = screen();
  return (
    <View style={{ flexGrow: 1, padding: 18, gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <View
          style={{
            width: 56,
            height: 56,
            borderRadius: 14,
            backgroundGradient: [theme.accent, C.mauve],
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: C.crust, fontSize: 30, fontWeight: "bold" }}>
            js
          </Text>
        </View>
        <View style={{ gap: 2 }}>
          <Text style={{ fontSize: 26, fontWeight: "bold" }}>TypeScriptOS</Text>
          <Text style={{ color: C.subtext }}>
            an operating system in TypeScript
          </Text>
        </View>
      </View>
      <Text>
        Everything on this screen is TypeScript, compiled ahead of time to
        native {ARCH_NAME}. There is no interpreter and no JIT compiler:{" "}
        <Text style={{ color: theme.accent }}>tsc</Text> makes JavaScript,
        esbuild bundles it with React,{" "}
        <Text style={{ color: theme.accent }}>jsosc</Text> compiles it to LLVM
        IR, and clang does the rest.
      </Text>
      <Text>
        The desktop is React {reactVersion}, unmodified from npm, rendered onto
        the framebuffer by react-fb with flexbox layout, TrueType text and
        damage-tracked repaints.
      </Text>
      <View style={{ height: 2 }} />
      <Row label="React">{reactVersion}</Row>
      <Row label="Screen">
        {s === null ? "none" : `${s.width} × ${s.height}`}
      </Row>
      <Row label="CPU">{m.cpu}</Row>
      <Row label="Memory">{bytes(m.memory)}</Row>
    </View>
  );
}
