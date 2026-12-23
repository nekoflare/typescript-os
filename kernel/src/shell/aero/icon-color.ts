// The color that stands out of an icon, which the taskbar's light under the
// pointer has: the mean of its pixels, the colorful ones counting most.
import { iconImage } from "@/fb";
import type { IconName, Surface } from "@/fb";
import type { Art } from "../art";
import { aeroIcon } from "./icons";

const byPicture = new WeakMap<Uint32Array, number>();

/** What there is to light up an icon without a color of its own (Windows 7's blue). */
const PLAIN = 0x7fc4f0;

export function iconColor(icon: IconName | Surface): number {
  const s =
    typeof icon === "string"
      ? (aeroIcon(icon, 32) ?? iconImage(icon, 32))
      : ((icon as Partial<Art>).aero?.(32) ?? icon);
  if (s === null) return PLAIN;
  let color = byPicture.get(s.pixels);
  if (color === undefined) byPicture.set(s.pixels, (color = dominant(s)));
  return color;
}

function dominant(s: Surface): number {
  let [r, g, b, n] = [0, 0, 0, 0];
  for (const p of s.pixels) {
    if (p >>> 24 < 128) continue;
    const [pr, pg, pb] = [(p >> 16) & 0xff, (p >> 8) & 0xff, p & 0xff];
    const high = Math.max(pr, pg, pb);
    const colorful = high - Math.min(pr, pg, pb);
    const weight = colorful * colorful;
    r += pr * weight;
    g += pg * weight;
    b += pb * weight;
    n += weight;
  }
  if (n < s.pixels.length * 200) return PLAIN;
  // As bright as a light is, whatever the icon's own color.
  const top = Math.max(r, g, b) / 255;
  const ch = (v: number): number => Math.round(64 + (v / top) * 0.75);
  return (ch(r) << 16) | (ch(g) << 8) | ch(b);
}
