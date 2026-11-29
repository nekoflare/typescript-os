// Image Viewer: shows one of the kernel's image files (src/image.ts),
// decoded in JavaScript, centered and shrunk to fit its window (never
// enlarged), with its size in a status bar. Opened without a file (the
// start menu), it lists the files to open.
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { timeNow } from "jsos:intrinsics";
import { Text, View } from "../../react-fb";
import { clearTimeout, setTimeout } from "../../globals";
import { IMAGE_FILES, fitSurface, loadAnimation, loadImage } from "../../image";
import type { AppProps } from "../apps";
import { useColors } from "../theme";
import { Button } from "../ui";
import { useWM } from "../wm";

const STATUS_H = 22;

export function ImageViewer({ id, arg, width, height }: AppProps) {
  const C = useColors();
  const wm = useWM();
  const img = useMemo(() => (arg === undefined ? null : loadImage(arg)), [arg]);
  const anim = useMemo(() => (arg === undefined ? null : loadAnimation(arg)), [arg]);
  const [frame, setFrame] = useState(0);
  const [fps, setFps] = useState(0);
  // A GIF: the next frame after the current one's delay, and frames shown a second counted for the FPS.
  useEffect(() => {
    if (anim === null) return;
    let shown = 0;
    let since = timeNow();
    let t: number | undefined;
    const step = (i: number) => {
      const now = timeNow();
      shown++;
      if (now - since >= 1000) {
        setFps(Math.round((shown * 1000) / (now - since)));
        shown = 0;
        since = now;
      }
      setFrame(i);
      t = setTimeout(() => step((i + 1) % anim.frames.length), anim.delays[i]);
    };
    step(0);
    return () => clearTimeout(t);
  }, [anim]);
  // The window starts at the image's size, as much of it as the desktop has room for.
  useLayoutEffect(() => {
    if (arg === undefined) return;
    wm.setTitle(id, `${arg} - Image Viewer`);
    if (img === null) return;
    const area = wm.state().area;
    wm.fit(id, Math.max(240, Math.min(img.width, area.w - 60)), Math.max(120, Math.min(img.height, area.h - 80)) + STATUS_H);
  }, []);
  const viewH = Math.max(1, height - STATUS_H);
  const fitted = useMemo(
    () => (anim !== null ? anim.frames.map((f) => fitSurface(f, Math.max(1, width), viewH)) : img === null ? null : [fitSurface(img, Math.max(1, width), viewH)]),
    [anim, img, width, viewH],
  );
  const shown = fitted === null ? null : fitted[frame % fitted.length];

  if (arg === undefined)
    return (
      <View style={{ flexGrow: 1, padding: 12, gap: 8 }}>
        <Text>Open a picture:</Text>
        {IMAGE_FILES.map((f) => (
          <Button key={f} testID={`imageview-open-${f}`} onClick={() => wm.open("imageview", f)} style={{ alignItems: "start" }}>
            {f}
          </Button>
        ))}
      </View>
    );
  return (
    <View style={{ flexGrow: 1 }}>
      <View testID="imageview-picture" style={{ flexGrow: 1, alignItems: "center", justifyContent: "center", backgroundColor: C.crust }}>
        {shown === null ? (
          <Text style={{ color: C.red }}>Can't read {arg}</Text>
        ) : (
          <View image={shown} style={{ width: shown.width, height: shown.height }} />
        )}
      </View>
      <View style={{ height: STATUS_H, paddingX: 8, justifyContent: "center", backgroundColor: C.mantle }}>
        <Text testID="imageview-status" style={{ color: C.subtext, fontSize: 12 }}>
          {img === null || shown === null
            ? ""
            : `${img.width} × ${img.height}${shown.width === img.width ? "" : `, shown at ${Math.round((shown.width / img.width) * 100)}%`}${anim === null ? "" : `, ${fps} FPS`}`}
        </Text>
      </View>
    </View>
  );
}
