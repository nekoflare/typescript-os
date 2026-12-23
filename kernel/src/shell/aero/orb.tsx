// The start orb, which stands out of the taskbar at its left end: Windows
// 7's own picture of it, at rest, lit under the pointer, and pressed or while
// the start menu is open.
import { useState } from "react";
import type { ReactNode } from "react";
import { View } from "@/react-fb";
import { useMotion } from "@/motion";
import { ORB, TASKBAR_H } from "./glass";
import { aeroIcon } from "./icons";

export function StartOrb({
  open,
  toggle,
}: {
  open: boolean;
  toggle: () => void;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const light = useMotion(hover || open ? 1 : 0, 250);
  const picture = (name: Parameters<typeof aeroIcon>[0]) =>
    aeroIcon(name, ORB.size) ?? undefined;
  const place = {
    position: "absolute",
    left: ORB.left,
    bottom: TASKBAR_H - ORB.top - ORB.size,
    width: ORB.size,
    height: ORB.size,
  } as const;
  return (
    <>
      <View layer image={picture("aero_start_orb")} style={place} />
      {/* (The light comes and goes over it.) */}
      <View
        testID="start"
        layer
        image={picture(open ? "aero_start_orb_pressed" : "aero_start_orb_hot")}
        style={{ ...place, opacity: light }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onMouseDown={(e) => {
          e.stopPropagation();
          if (e.button === 0) toggle();
        }}
      />
    </>
  );
}
