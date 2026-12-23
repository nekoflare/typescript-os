// The desktop's files: what's in the Desktop folder of who's logged on (~/Desktop), as
// icons, kept up to date by watching it. Pictures show their thumbnails.
import { useEffect, useState } from "react";
import type { Entry } from "@/fs/client";
import { join } from "@/fs/names";
import type { Surface } from "@/fb";
import { fitSurface, readImage } from "@/image";
import { currentUser, sessionFiles } from "@/session";
import { kindOf } from "./filetypes";
import { framedThumbnail } from "./aero/thumbnail";
import { log } from "./log";

export type DeskFile = {
  name: string;
  path: string;
  entry: Entry;
  thumb?: Surface;
};

/** A picture's bytes are read for its thumbnail up to this size. */
const THUMB_MAX = 16 << 20;

/** Thumbnails by path and what they're like, with the file's size and time they were made for. */
const thumbs = new Map<
  string,
  { size: number; mtime: number; thumb: Surface | null }
>();

const keyOf = (path: string, size: number, framed: boolean): string =>
  `${framed ? "framed " : ""}${size} ${path}`;

/** A picture file's thumbnail, no more than `size` pixels wide and high; `framed`: in a white frame with a shadow, as Windows 7's are (the aero look's). Undefined: it can't be read. */
export async function thumbOf(
  path: string,
  e: Entry,
  size: number,
  framed: boolean,
): Promise<Surface | undefined> {
  const key = keyOf(path, size, framed);
  const was = thumbs.get(key);
  if (
    was !== undefined &&
    was.size === e.stat.size &&
    was.mtime === e.stat.mtime
  )
    return was.thumb ?? undefined;
  let thumb: Surface | null = null;
  if (e.stat.size <= THUMB_MAX)
    try {
      const picture = await readImage(
        await sessionFiles().readFile(path, THUMB_MAX),
      );
      thumb = framed
        ? framedThumbnail(picture, size)
        : fitSurface(picture, size, size);
    } catch (err) {
      log(
        "shell",
        `no thumbnail for ${path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  thumbs.set(key, { size: e.stat.size, mtime: e.stat.mtime, thumb });
  return thumb ?? undefined;
}

/** The Desktop folder's path. */
function desktopFolder(): string | null {
  const user = currentUser();
  return user === null ? null : join(user.home, "Desktop");
}

/** What's in the Desktop folder, pictures with a thumbnail as big as an icon is in the look; empty while it's read, or without one. */
export function useDesktopFolder(aero: boolean): DeskFile[] {
  const size = aero ? 48 : 32;
  const [files, setFiles] = useState<DeskFile[]>([]);
  useEffect(() => {
    let alive = true;
    let stop: (() => void) | null = null;
    /** Reads are numbered, so an older one finishing late is dropped. */
    let reads = 0;
    const load = async (dir: string): Promise<void> => {
      const n = ++reads;
      let list: Entry[];
      try {
        list = (await sessionFiles().list(dir)).filter(
          (e) => !e.name.startsWith("."),
        );
      } catch {
        list = [];
      }
      // The icons at once (with thumbnails already made), then each picture's as it's made.
      const cached = (path: string, e: Entry) => {
        const t = thumbs.get(keyOf(path, size, aero));
        return t !== undefined &&
          t.size === e.stat.size &&
          t.mtime === e.stat.mtime
          ? (t.thumb ?? undefined)
          : undefined;
      };
      let out: DeskFile[] = list.map((entry) => {
        const path = join(dir, entry.name);
        return { name: entry.name, path, entry, thumb: cached(path, entry) };
      });
      if (!alive || n !== reads) return;
      setFiles(out);
      for (const f of out) {
        if (f.thumb !== undefined || kindOf(f.entry) !== "picture") continue;
        const thumb = await thumbOf(f.path, f.entry, size, aero);
        if (!alive || n !== reads) return;
        if (thumb === undefined) continue;
        out = out.map((x) => (x === f ? { ...f, thumb } : x));
        setFiles(out);
      }
    };
    void (async () => {
      const dir = desktopFolder();
      if (dir === null) return;
      await load(dir);
      try {
        const unwatch = await sessionFiles().watch(dir, () => void load(dir));
        if (alive) stop = unwatch;
        else unwatch();
      } catch {
        // (There's no such folder.)
      }
    })();
    return () => {
      alive = false;
      stop?.();
    };
  }, [aero]);
  return files;
}
