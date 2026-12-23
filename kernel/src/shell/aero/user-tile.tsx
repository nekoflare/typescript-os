// Somebody's picture in a frame of glass, as Windows 7's start menu and logon
// screen have it.
import type { ReactNode } from "react";
import { View } from "@/react-fb";
import type { IconName, Surface } from "@/fb";
import { AppIcon } from "../ui";

export function UserTile({
  icon,
  size,
}: {
  icon: IconName | Surface;
  size: number;
}): ReactNode {
  const edge = size < 64 ? 5 : Math.round(size / 9);
  const inside = size - 2 * edge;
  return (
    <View
      style={{
        width: size,
        height: size,
        flexShrink: 0,
        borderWidth: 1,
        borderColor: 0x000000,
        borderAlpha: 150,
        borderRadius: Math.max(4, Math.round(size / 14)),
        innerBorder: { color: 0xffffff, alpha: 200 },
        gradient: [
          { at: 0, color: 0xffffff, alpha: 215 },
          { at: 0.12, color: 0xf4faff, alpha: 175 },
          { at: 0.45, color: 0xd8ecf8, alpha: 80 },
          { at: 0.5, color: 0x9fc8e0, alpha: 55 },
          { at: 0.92, color: 0xd8f0fa, alpha: 130 },
          { at: 1, color: 0x2cc3dd, alpha: 200 },
        ],
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {/* (A white line around the picture's dark one.) */}
      <View
        style={{
          position: "absolute",
          left: edge - 2,
          top: edge - 2,
          width: inside + 2,
          height: inside + 2,
          borderWidth: 1,
          borderColor: 0xffffff,
          borderAlpha: 190,
        }}
      />
      <View
        style={{
          width: inside,
          height: inside,
          borderWidth: 1,
          borderColor: 0x000000,
          borderAlpha: 120,
          gradient: [
            { at: 0, color: 0xfdfeff, alpha: 255 },
            { at: 1, color: 0xb9d9ee, alpha: 255 },
          ],
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <AppIcon
          icon={icon}
          size={inside >= 60 ? Math.floor(inside * 0.88) : 48}
        />
      </View>
    </View>
  );
}
