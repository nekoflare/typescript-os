// Asking how to end the session, in the aero look: over the darkened
// screen a window of glass, with a white pane and the ways to end as Windows
// 7's dialogs have choices (an arrow and what it does, in light blue under
// the pointer).
import { useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import type { End } from "../logon";
import { useTheme } from "../theme";
import { BORDER, HOT, SELECTED, TITLE_H } from "./glass";
import { AeroTitleBar, FrameLights, clientStyle, frameStyle } from "./titlebar";

const WAYS: { what: End; label: string; says: string }[] = [
  {
    what: "shutdown",
    label: "Shut down",
    says: "Closes all programs and turns the computer off.",
  },
  {
    what: "restart",
    label: "Restart",
    says: "Closes all programs and starts the computer again.",
  },
  {
    what: "logoff",
    label: "Log off",
    says: "Closes your programs, so somebody else can log on.",
  },
];
const W = 400;
const ROW_H = 58;
const H = TITLE_H + BORDER + 52 + WAYS.length * ROW_H + 20;

export function AeroEnd({
  width,
  height,
  what,
  setWhat,
  onDone,
  onCancel,
}: {
  width: number;
  height: number;
  /** The one that's chosen, which Enter does. */
  what: End;
  setWhat: (e: End) => void;
  onDone: () => void;
  onCancel: () => void;
}): ReactNode {
  const { theme } = useTheme();
  const [hover, setHover] = useState<End | null>(null);
  const keys = (e: KeyEvent): void => {
    const at = WAYS.findIndex((w) => w.what === what);
    const n = WAYS.length;
    if (e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey))
      setWhat(WAYS[(at + 1) % n].what);
    else if (e.key === "ArrowUp" || e.key === "Tab")
      setWhat(WAYS[(at + n - 1) % n].what);
    else if (e.key === "Enter") onDone();
    else if (e.key === "Escape") onCancel();
    else return;
    e.stopPropagation();
  };
  return (
    <>
      <View
        layer
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width,
          height,
          backgroundColor: 0x000000,
          backgroundAlpha: 120,
        }}
        onMouseDown={(e) => e.stopPropagation()}
      />
      <View
        testID="end-dialog"
        layer
        focusScope
        autoFocus
        style={{
          position: "absolute",
          left: Math.floor((width - W) / 2),
          top: Math.floor((height - H) / 2),
          width: W,
          height: H,
          ...frameStyle(theme, true, false),
          fontFamily: "segoe",
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <FrameLights active w={W} h={H} />
        <AeroTitleBar
          tid="end"
          title="Shut Down TypeScriptOS"
          icon="shutdown"
          active
          max={false}
          fixed
          dialog
          onMinimize={() => {}}
          onMaximize={() => {}}
          onClose={onCancel}
          handlers={{}}
          captions={{}}
        />
        <View style={clientStyle(false, 0xffffff)}>
          <View
            autoFocus
            onKeyDown={keys}
            style={{ flexGrow: 1, paddingHorizontal: 12, paddingTop: 12 }}
          >
            <Text style={{ fontSize: 16, color: 0x003399, paddingLeft: 8 }}>
              What do you want the computer to do?
            </Text>
            <View style={{ height: 14 }} />
            {WAYS.map((w) => {
              const lit =
                hover === w.what ? HOT : what === w.what ? SELECTED : null;
              return (
                <View
                  key={w.what}
                  testID={`end-${w.what}`}
                  style={{
                    height: ROW_H,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 10,
                    paddingLeft: 12,
                    borderWidth: 1,
                    borderColor: lit?.edge ?? 0,
                    borderAlpha:
                      lit === null ? 0 : hover === w.what ? 255 : 120,
                    borderRadius: 3,
                    innerBorder: lit?.light,
                    gradient: lit?.gradient.map((s) => ({
                      ...s,
                      alpha: hover === w.what ? 255 : 90,
                    })),
                  }}
                  onMouseEnter={() => setHover(w.what)}
                  onMouseLeave={() => setHover(null)}
                  onMouseDown={() => setWhat(w.what)}
                  onClick={onDone}
                >
                  <Text style={{ fontSize: 20, color: 0x2a9d2f }}>→</Text>
                  <View>
                    <Text style={{ fontSize: 16, color: 0x003399 }}>
                      {w.label}
                    </Text>
                    <Text style={{ fontSize: 12, color: 0x003399 }}>
                      {w.says}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>
        </View>
      </View>
    </>
  );
}
