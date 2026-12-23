// An icon's label on the desktop: at most two lines, each in the middle,
// white with a soft dark shadow, so that it's read on any wallpaper.
import type { ReactNode } from "react";
import { font, textWidth } from "@/fb";
import { Text, View } from "@/react-fb";

const SIZE = 12;
const FONT = font("segoe", false, false);

/** `title` in lines no wider than `width`, broken at spaces (or, a word that's too long, anywhere); the second has all the rest. Several words go on one line only if that's `gap` narrower still, which keeps them off a neighbour's. */
export function labelLines(title: string, width: number, gap = 0): string[] {
  const fits = (s: string): boolean =>
    textWidth(s, SIZE, FONT) <= width - (s.includes(" ") ? gap : 0);
  if (fits(title)) return [title];
  const words = title.split(" ");
  let first = "";
  while (words.length > 0) {
    const next = first === "" ? words[0] : `${first} ${words[0]}`;
    if (!fits(next)) break;
    first = next;
    words.shift();
  }
  if (first === "") {
    const letters = [...words[0]];
    let n = letters.length - 1;
    while (n > 1 && !fits(letters.slice(0, n).join(""))) n--;
    first = letters.slice(0, n).join("");
    words[0] = letters.slice(n).join("");
  }
  return [first, words.join(" ")];
}

export function DesktopLabel({
  title,
  width,
}: {
  title: string;
  width: number;
}): ReactNode {
  return (
    <View style={{ width, height: 36, alignItems: "center", paddingTop: 1 }}>
      {labelLines(title, width - 2 * ROOM, 6).map((line, i) => {
        const style = {
          fontFamily: "segoe",
          fontSize: SIZE,
          paddingHorizontal: ROOM,
          paddingVertical: 3,
        } as const;
        return (
          <View key={i} style={{ marginTop: i === 0 ? -2 : -7 }}>
            {/* The shadow, which falls a pixel down and to the right. */}
            <Text
              numberOfLines={1}
              style={{
                ...style,
                left: 1,
                top: 1,
                color: 0x000000,
                textAlpha: 150,
                textGlow: { color: 0x000000, alpha: 105, radius: 3 },
              }}
            >
              {line}
            </Text>
            <Text
              numberOfLines={1}
              style={{
                ...style,
                position: "absolute",
                left: 0,
                top: 0,
                color: 0xffffff,
              }}
            >
              {line}
            </Text>
          </View>
        );
      })}
    </View>
  );
}
/** Room for the cloud, on each side. */
const ROOM = 3;
