// The top of a wizard's window in the aero look (Windows 7's Aero Wizard):
// Back, and what the wizard is for, on the window's glass. The page below it
// is ./controls-pages.tsx's WizardPage.
import type { ReactNode } from "react";
import type { IconName, Surface } from "@/fb";
import { Text, View } from "@/react-fb";
import { AppIcon } from "../ui";
import { SEVEN_TEXT } from "./controls";
import { Ball } from "./controls-explorer";

/** How high it is: what ./windows.ts's useTitleBar is to be told (`glassTop`). */
export const WIZARD_BAR_H = 33;
/** Around the title, for the light behind it. */
const GLOW = 12;

export function WizardBar({
  icon,
  title,
  back,
  testID,
}: {
  icon: IconName | Surface;
  title: string;
  /** Null: there's no page to go back to. */
  back: (() => void) | null;
  testID: string;
}): ReactNode {
  return (
    <View style={{ height: WIZARD_BAR_H, flexShrink: 0 }}>
      <View style={{ position: "absolute", left: 2, top: 1 }}>
        <Ball
          way="back"
          disabled={back === null}
          onClick={() => back?.()}
          testID={testID}
        />
      </View>
      <View style={{ position: "absolute", left: 36, top: 6 }}>
        <AppIcon icon={icon} size={16} />
      </View>
      <View style={{ position: "absolute", left: 57 - GLOW, top: 6 - GLOW }}>
        <Text
          numberOfLines={1}
          style={{
            ...SEVEN_TEXT,
            padding: GLOW,
            textGlow: { color: 0xffffff, alpha: 240, radius: GLOW },
          }}
        >
          {title}
        </Text>
      </View>
    </View>
  );
}
