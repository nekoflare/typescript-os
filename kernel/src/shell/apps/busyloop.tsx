// Busy Loop: an app that hangs on purpose, in an agent of its own, so the
// desktop's "Not Responding" and End Task can be seen working (the script
// does: open busyloop in the terminal). Hidden from the menus.
import { useState } from "react";
import { Text, View } from "@/react-fb";
import type { AppProps } from "@/shell/app-list";
import { useColors } from "@/shell/theme";
import { Button } from "@/shell/ui";

export function BusyLoop(_props: AppProps) {
  const C = useColors();
  const [spinning, setSpinning] = useState(false);
  const spin = () => {
    setSpinning(true);
    // Never returns: only this app's agent stops.
    for (;;) {}
  };
  return (
    <View
      style={{
        flexGrow: 1,
        padding: 16,
        gap: 12,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text style={{ color: C.text }}>
        {spinning ? "Spinning…" : "This app hangs when you press the button."}
      </Text>
      <Button testID="busyloop-spin" onClick={spin}>
        <Text>Hang</Text>
      </Button>
    </View>
  );
}
