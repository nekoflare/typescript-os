// The fonts and scripts the kernel can draw: TrueType, shaped, bidi. In the aero look
// it's Windows 7's Fonts folder (./font-folder.tsx).
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { AppProps } from "@/shell/app-list";
import { accentText, useTheme, useColors } from "@/shell/theme";
import { FILL } from "@/shell/ui";
import { useSeven } from "@/shell/aero/controls";
import { FontFolder } from "./font-folder";

function Sample({ label, children }: { label: string; children?: ReactNode }) {
  const C = useColors();
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      <View style={{ width: 96 }}>
        <Text style={{ color: C.subtext }}>{label}</Text>
      </View>
      <View style={FILL}>{children}</View>
    </View>
  );
}

export function Fonts(_props: AppProps) {
  return useSeven() ? <FontFolder /> : <Samples />;
}

function Samples() {
  const { theme } = useTheme();
  const b = { fontWeight: "bold" } as const;
  const i = { fontStyle: "italic" } as const;
  return (
    <View style={{ flexGrow: 1, padding: 14, gap: 6 }}>
      {(
        ["sans-serif", "serif", "monospace", "pixel", "pixel-mono"] as const
      ).map((family) => (
        <Sample key={family} label={family}>
          <Text style={{ fontFamily: family }}>
            regular, <Text style={b}>bold</Text>, <Text style={i}>italic</Text>,{" "}
            <Text style={{ ...b, ...i, color: accentText(theme) }}>
              bold italic
            </Text>
          </Text>
        </Sample>
      ))}
      <Sample label="sizes">
        <View style={{ flexDirection: "row", gap: 8, alignItems: "end" }}>
          {[12, 16, 20, 28].map((size) => (
            <Text key={size} style={{ fontSize: size }}>
              {size}px
            </Text>
          ))}
        </View>
      </Sample>
      <Sample label="marks">
        <Text>{"café, naïve, ñ, office, AVATAR"}</Text>
      </Sample>
      <Sample label="Arabic">
        <Text>مرحبا بالعالم</Text>
      </Sample>
      <Sample label="Hebrew">
        <Text>שלום עולם, גרסה 19!</Text>
      </Sample>
      <Sample label="mixed">
        <Text>
          React <Text style={{ color: accentText(theme) }}>يعمل في النواة</Text>{" "}
          on bare metal
        </Text>
      </Sample>
      <Sample label="Devanagari">
        <Text>नमस्ते दुनिया, हिन्दी</Text>
      </Sample>
      <Sample label="Thai">
        <Text>สวัสดีชาวโลก</Text>
      </Sample>
      <Sample label="wrapping">
        <Text style={{ fontFamily: "serif" }}>
          A paragraph long enough to wrap: words move to the next line at
          spaces, in <Text style={i}>any</Text> <Text style={b}>style</Text>.
        </Text>
      </Sample>
    </View>
  );
}
