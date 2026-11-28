// The fonts and scripts the kernel can draw: TrueType, shaped, bidi.
import type { ReactNode } from "react";
import { Text, View } from "../../react-fb";
import type { AppProps } from "../apps";
import { C, useTheme } from "../theme";

function Sample({ label, width, children }: { label: string; width: number; children?: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      <View style={{ width: 96 }}>
        <Text style={{ color: C.subtext }}>{label}</Text>
      </View>
      {/* A fixed width: flex items don't shrink, so text wouldn't wrap to fit. */}
      <View style={{ width: Math.max(80, width - 96 - 8 - 28) }}>{children}</View>
    </View>
  );
}

export function Fonts({ width }: AppProps) {
  const { theme } = useTheme();
  const b = { fontWeight: "bold" } as const;
  const i = { fontStyle: "italic" } as const;
  return (
    <View style={{ flexGrow: 1, padding: 14, gap: 6 }}>
      {(["sans-serif", "serif", "monospace"] as const).map((family) => (
        <Sample key={family} label={family} width={width}>
          <Text style={{ fontFamily: family }}>
            regular, <Text style={b}>bold</Text>, <Text style={i}>italic</Text>,{" "}
            <Text style={{ ...b, ...i, color: theme.accent }}>bold italic</Text>
          </Text>
        </Sample>
      ))}
      <Sample label="sizes" width={width}>
        <View style={{ flexDirection: "row", gap: 8, alignItems: "end" }}>
          {[12, 16, 20, 28].map((size) => (
            <Text key={size} style={{ fontSize: size }}>
              {size}px
            </Text>
          ))}
        </View>
      </Sample>
      <Sample label="marks" width={width}>
        <Text>{"café, naïve, ñ, office, AVATAR"}</Text>
      </Sample>
      <Sample label="Arabic" width={width}>
        <Text>مرحبا بالعالم</Text>
      </Sample>
      <Sample label="Hebrew" width={width}>
        <Text>שלום עולם, גרסה 19!</Text>
      </Sample>
      <Sample label="mixed" width={width}>
        <Text>
          React <Text style={{ color: theme.accent }}>يعمل في النواة</Text> on bare metal
        </Text>
      </Sample>
      <Sample label="Devanagari" width={width}>
        <Text>नमस्ते दुनिया, हिन्दी</Text>
      </Sample>
      <Sample label="Thai" width={width}>
        <Text>สวัสดีชาวโลก</Text>
      </Sample>
      <Sample label="wrapping" width={width}>
        <Text style={{ fontFamily: "serif" }}>
          A paragraph long enough to wrap: words move to the next line at spaces, in <Text style={i}>any</Text>{" "}
          <Text style={b}>style</Text>.
        </Text>
      </Sample>
    </View>
  );
}
