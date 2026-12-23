// The userland's programs that have windows: those with desktop entries
// (/usr/share/applications), for the menus to start, and the icons of their windows.
import { print } from "jsos:intrinsics";
import { create } from "zustand";
import type { Surface } from "@/fb";
import { Files, FsError, join } from "@/fs/client";
import { ROOT } from "@/fs/vnode";
import { readImage } from "@/image";
import { launch } from "@/posix/service";
import { currentUser } from "@/session";

const files = new Files(ROOT);

export type Program = {
  /** Its desktop entry's name, which is what its windows say they are (xdg_toplevel's app_id). */
  id: string;
  title: string;
  blurb: string;
  icon: Surface | null;
  start(): void;
};

/** An icon's sizes, from the best on. */
const SIZES = [
  "48x48",
  "32x32",
  "64x64",
  "128x128",
  "256x256",
  "24x24",
  "16x16",
];

/** The [Desktop Entry] group's keys. */
function keys(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let inside = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("[")) inside = line.trim() === "[Desktop Entry]";
    else if (inside && !line.startsWith("#")) {
      const i = line.indexOf("=");
      if (i > 0) out.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
    }
  }
  return out;
}
/** Exec's words, without what stands for files to open. */
function words(exec: string): string[] {
  const out: string[] = [];
  for (const m of exec.matchAll(/"((?:[^"\\]|\\.)*)"|\S+/g)) {
    const w = m[1] === undefined ? m[0] : m[1].replace(/\\(.)/g, "$1");
    if (!/^%[a-zA-Z]$/.test(w)) out.push(w.replaceAll("%%", "%"));
  }
  return out;
}

/** The programs there are, as far as they were looked for. */
export const usePrograms = create<{ programs: Program[] }>()(() => ({
  programs: [],
}));

const APPLICATIONS = "/usr/share/applications";
const ICONS = "/usr/share/icons/hicolor";
const ENTRY_MAX = 1 << 16;
const ICON_MAX = 1 << 20;

async function iconOf(name: string): Promise<Surface | null> {
  if (name === "" || name.includes("..")) return null;
  for (const path of name.startsWith("/")
    ? [name]
    : SIZES.map((size) => `${ICONS}/${size}/apps/${name}.png`)) {
    if ((await files.find(path)) === null) continue;
    try {
      return await readImage(await files.readFile(path, ICON_MAX));
    } catch (e) {
      print(`icon ${path}: ${String(e)}`);
    }
  }
  return null;
}

async function find(): Promise<Program[]> {
  if ((await files.find(APPLICATIONS)) === null) return [];
  const out: Program[] = [];
  for (const e of await files.list(APPLICATIONS)) {
    if (!e.name.endsWith(".desktop")) continue;
    let k: Map<string, string>;
    try {
      k = keys(await files.readText(join(APPLICATIONS, e.name), ENTRY_MAX));
    } catch (x) {
      if (x instanceof FsError) continue;
      throw x;
    }
    const exec = words(k.get("Exec") ?? "");
    if (
      k.get("Type") !== "Application" ||
      k.get("NoDisplay") === "true" ||
      k.get("Terminal") === "true" ||
      exec.length === 0
    )
      continue;
    const path = exec[0].startsWith("/") ? exec[0] : `/usr/bin/${exec[0]}`;
    if ((await files.find(path)) === null) continue;
    const start = (): void => {
      const user = currentUser();
      if (user !== null) launch(path, exec, user);
    };
    out.push({
      id: e.name.slice(0, -8),
      title: k.get("Name") ?? e.name,
      blurb: k.get("Comment") ?? exec[0],
      icon: await iconOf(k.get("Icon") ?? ""),
      start,
    });
  }
  return out.sort((a, b) => (a.title < b.title ? -1 : 1));
}

let looking = false;
let again = false;
async function look(): Promise<void> {
  if (looking) return void (again = true);
  looking = true;
  try {
    do {
      again = false;
      usePrograms.setState({ programs: await find() });
    } while (again);
  } catch (e) {
    print(`programs: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    looking = false;
  }
}
/** Looks for programs, now and when there are others. */
export async function startPrograms(): Promise<void> {
  await look();
  if ((await files.find(APPLICATIONS)) !== null)
    await files.watch(APPLICATIONS, () => void look());
}
