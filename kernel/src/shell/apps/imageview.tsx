// Image Viewer: shows a picture, decoded in JavaScript (src/image.ts), centered and
// shrunk to fit its window (never enlarged), with its size in a status bar. Opened
// without one (the start menu), it lists those everybody has.
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { timeNow } from "jsos:intrinsics";
import { Text, View } from "@/react-fb";
import { clearTimeout, setTimeout } from "@/globals";
import type { Surface } from "@/fb";
import { basename, dirname, join } from "@/fs/client";
import { decodeAnimation, fitSurface, readImage } from "@/image";
import type { Gif } from "@/image";
import { PICTURES } from "@/pictures";
import { sessionFiles } from "@/session";
import { useSeven } from "@/shell/aero/controls";
import { PhotoViewer } from "@/shell/aero/photo";
import type { AppProps } from "@/shell/app-list";
import { ALL_FILES, FileDialog, homeFolder } from "@/shell/file-dialog";
import { PICTURE_ENDINGS } from "@/shell/filetypes";
import { useColors } from "@/shell/theme";
import { Button } from "@/shell/ui";
import { useWM } from "@/shell/wm";

const STATUS_H = 22;
const FILE_MAX = 64 << 20;

/** In the aero look it's Windows 7's Photo Viewer (../aero/photo.tsx), which shows other files in the same window. */
export function ImageViewer({ id, arg: given, width, height }: AppProps) {
  const C = useColors();
  const seven = useSeven();
  const [arg, setArg] = useState(given);
  const wm = useWM();
  const [img, setImg] = useState<Surface | null>(null);
  const [anim, setAnim] = useState<Gif | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [known, setKnown] = useState<string[]>([]);
  const [opening, setOpening] = useState(false);
  // (There's always a picture in Windows 7's: opened without one, the first of those everybody has.)
  useEffect(() => {
    if (seven && given === undefined && arg === undefined && known.length > 0)
      setArg(join(PICTURES, known[0]));
  }, [seven, known]);
  useEffect(() => {
    let gone = false;
    const load = async (): Promise<void> => {
      if (arg === undefined) {
        const all = await sessionFiles().list(PICTURES);
        if (!gone)
          setKnown(
            all
              .map((e) => e.name)
              .filter(
                (n) =>
                  !seven ||
                  PICTURE_ENDINGS.some((e) => n.toLowerCase().endsWith(e)),
              ),
          );
        return;
      }
      const b = await sessionFiles().readFile(arg, FILE_MAX);
      const a = decodeAnimation(b);
      const first = a === null ? await readImage(b) : a.frame(0);
      if (gone) return;
      setAnim(a);
      setImg(first);
    };
    load().catch((e: unknown) => {
      if (!gone) setError(e instanceof Error ? e.message : String(e));
    });
    return () => {
      gone = true;
    };
  }, [arg]);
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
      t = setTimeout(() => step((i + 1) % anim.count), anim.delay(i));
    };
    step(0);
    return () => clearTimeout(t);
  }, [anim]);
  // The window starts at the image's size, as much of it as the desktop has room for.
  useLayoutEffect(() => {
    if (arg === undefined) return;
    wm.setTitle(id, `${basename(arg)} - Image Viewer`);
    // (Windows 7's stays as big as it is.)
    if (img === null || seven) return;
    const area = wm.state().area;
    wm.fit(
      id,
      Math.max(240, Math.min(img.width, area.w - 60)),
      Math.max(120, Math.min(img.height, area.h - 80)) + STATUS_H,
    );
  }, [img]);
  const viewH = Math.max(1, height - STATUS_H);
  // A GIF's frames are decoded as they're shown, and only the one shown is fitted.
  const shown = useMemo(
    () =>
      seven
        ? null
        : anim !== null
          ? fitSurface(
              anim.frame(frame % anim.count),
              Math.max(1, width),
              viewH,
            )
          : img === null
            ? null
            : fitSurface(img, Math.max(1, width), viewH),
    [anim, img, frame, width, viewH],
  );

  if (seven)
    return (
      <>
        <PhotoViewer
          id={id}
          width={width}
          height={height}
          path={arg}
          open={(path) => {
            setAnim(null);
            setImg(null);
            setError(null);
            setArg(path);
          }}
          picture={anim !== null ? anim.frame(frame % anim.count) : img}
          error={error}
          openFile={() => setOpening(true)}
          busy={opening}
        />
        {opening ? (
          <FileDialog
            mode="open"
            folder={arg === undefined ? homeFolder() : dirname(arg)}
            filters={[
              { label: "Pictures", endings: PICTURE_ENDINGS },
              ALL_FILES,
            ]}
            onClose={() => setOpening(false)}
            onOk={(path) => {
              setOpening(false);
              setArg(path);
            }}
          />
        ) : null}
      </>
    );
  if (arg === undefined)
    return (
      <View style={{ flexGrow: 1, padding: 12, gap: 8 }}>
        <View style={{ alignItems: "start" }}>
          <Button testID="imageview-open-file" onClick={() => setOpening(true)}>
            Open a file...
          </Button>
        </View>
        {opening ? (
          <FileDialog
            mode="open"
            folder={homeFolder()}
            filters={[
              { label: "Pictures", endings: PICTURE_ENDINGS },
              ALL_FILES,
            ]}
            onClose={() => setOpening(false)}
            onOk={(path) => {
              setOpening(false);
              wm.open("imageview", path);
            }}
          />
        ) : null}
        <Text>Or one of these:</Text>
        {known.map((f) => (
          <Button
            key={f}
            testID={`imageview-open-${f}`}
            onClick={() => wm.open("imageview", join(PICTURES, f))}
            style={{ alignItems: "start" }}
          >
            {f}
          </Button>
        ))}
      </View>
    );
  return (
    <View style={{ flexGrow: 1 }}>
      <View
        testID="imageview-picture"
        style={{
          flexGrow: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: C.crust,
        }}
      >
        {shown === null ? (
          <Text style={{ color: C.red }}>{error ?? ""}</Text>
        ) : (
          <View
            image={shown}
            style={{ width: shown.width, height: shown.height }}
          />
        )}
      </View>
      <View
        style={{
          height: STATUS_H,
          paddingX: 8,
          justifyContent: "center",
          backgroundColor: C.mantle,
        }}
      >
        <Text
          testID="imageview-status"
          style={{ color: C.subtext, fontSize: 12 }}
        >
          {img === null || shown === null
            ? ""
            : `${img.width} × ${img.height}${shown.width === img.width ? "" : `, shown at ${Math.round((shown.width / img.width) * 100)}%`}${anim === null ? "" : `, ${fps} FPS`}`}
        </Text>
      </View>
    </View>
  );
}
