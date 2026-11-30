// The desktop's files: what's in the Desktop folder of the first disk volume
// (C:\DESKTOP, /mnt/sda1/Desktop; its name in any case), as icons in the folder's
// order, kept up to date by watching it. Pictures show their thumbnails.
import { useEffect, useState } from "react";
import type { Entry } from "../fs/client";
import { join } from "../fs/names";
import type { Surface } from "../fb";
import { decodeImage, fitSurface } from "../image";
import { sessionFiles } from "../session";
import { firstVolume } from "./disk-settings";
import { kindOf } from "./filetypes";
import { log } from "./log";

export type DeskFile = { name: string; path: string; entry: Entry; thumb?: Surface };

/** A picture's bytes are read for its thumbnail up to this size. */
const THUMB_MAX = 16 << 20;

/** Thumbnails by path, with the size and time they were made for. */
const thumbs = new Map<string, { size: number; mtime: number; thumb: Surface | null }>();

async function thumbOf(path: string, e: Entry): Promise<Surface | undefined> {
  const was = thumbs.get(path);
  if (was !== undefined && was.size === e.stat.size && was.mtime === e.stat.mtime) return was.thumb ?? undefined;
  let thumb: Surface | null = null;
  if (e.stat.size <= THUMB_MAX)
    try {
      thumb = fitSurface(decodeImage(await sessionFiles().readFile(path, THUMB_MAX)), 32, 32);
    } catch (err) {
      log("shell", `no thumbnail for ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  thumbs.set(path, { size: e.stat.size, mtime: e.stat.mtime, thumb });
  return thumb ?? undefined;
}

/** The Desktop folder's path, or null (no disk, or no such folder). */
async function desktopFolder(): Promise<string | null> {
  const root = await firstVolume();
  if (root === null) return null;
  try {
    const e = (await sessionFiles().list(root)).find((x) => x.name.toLowerCase() === "desktop" && kindOf(x) === "folder");
    return e === undefined ? null : join(root, e.name);
  } catch {
    return null;
  }
}

/** What's in the Desktop folder; empty while it's read, or without one. */
export function useDesktopFolder(): DeskFile[] {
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
        list = (await sessionFiles().list(dir)).filter((e) => !e.name.startsWith("."));
      } catch {
        list = [];
      }
      // The icons at once (with thumbnails already made), then each picture's as it's made.
      const cached = (path: string, e: Entry) => {
        const t = thumbs.get(path);
        return t !== undefined && t.size === e.stat.size && t.mtime === e.stat.mtime ? (t.thumb ?? undefined) : undefined;
      };
      let out: DeskFile[] = list.map((entry) => {
        const path = join(dir, entry.name);
        return { name: entry.name, path, entry, thumb: cached(path, entry) };
      });
      if (!alive || n !== reads) return;
      setFiles(out);
      for (const f of out) {
        if (f.thumb !== undefined || kindOf(f.entry) !== "picture") continue;
        const thumb = await thumbOf(f.path, f.entry);
        if (!alive || n !== reads) return;
        if (thumb === undefined) continue;
        out = out.map((x) => (x === f ? { ...f, thumb } : x));
        setFiles(out);
      }
    };
    void desktopFolder().then(async (dir) => {
      if (dir === null || !alive) return;
      await load(dir);
      try {
        const unwatch = await sessionFiles().watch(dir, () => void load(dir));
        if (alive) stop = unwatch;
        else unwatch();
      } catch {}
    });
    return () => {
      alive = false;
      stop?.();
    };
  }, []);
  return files;
}
