// An About box in the aero look, as Windows 7's About Windows: the system's
// badge and name over a line, then what's said of the program, and OK.
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import { SEVEN_TEXT } from "@/shell/aero/controls";
import { OurBadge } from "@/shell/aero/controls-pages";
import { FormView, useForm } from "@/shell/form";
import { PushButton } from "./paint/widgets";

/** How big what's in such a window is. */
export const ABOUT_W = 446;
export const ABOUT_H = 366;

/** The box's text, a paragraph each; a list is lines without a gap between. */
export function AboutBox({
  lines,
  onClose,
  testID,
}: {
  lines: (string | string[])[];
  onClose: () => void;
  testID: string;
}): ReactNode {
  const form = useForm(["ok"]);
  return (
    <FormView
      form={form}
      onEnter={onClose}
      onEscape={onClose}
      style={{
        width: ABOUT_W,
        height: ABOUT_H,
        backgroundColor: 0xf0f0f0,
        ...SEVEN_TEXT,
      }}
    >
      <View
        style={{
          height: 81,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 12,
        }}
      >
        <OurBadge size={44} />
        <Text style={{ fontFamily: "segoe", fontSize: 34, color: 0x1a1a1a }}>
          TypeScriptOS
        </Text>
      </View>
      <View style={{ height: 1, marginX: 16, backgroundColor: 0xa0a0a0 }} />
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          paddingLeft: 52,
          paddingRight: 46,
          paddingTop: 16,
          gap: 14,
        }}
      >
        {lines.map((l, i) => (
          <View key={i}>
            {(typeof l === "string" ? [l] : l).map((t) => (
              <Text key={t} style={SEVEN_TEXT}>
                {t}
              </Text>
            ))}
          </View>
        ))}
      </View>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "end",
          paddingRight: 15,
          paddingBottom: 12,
        }}
      >
        <PushButton label="OK" isDefault onClick={onClose} testID={testID} />
      </View>
    </FormView>
  );
}
