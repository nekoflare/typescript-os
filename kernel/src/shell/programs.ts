// The userland's programs that have windows: those whose desktop entries
// (/usr/share/applications) are in the initramfs, for the menus to start, and
// the icons of their windows.
import { initramfs, print } from "jsos:intrinsics";
import type { Surface } from "../fb";
import { decodeImage } from "../image";
import { launch } from "../posix/service";
import { entries } from "../posix/tar";

export type Program = {
  /** Its desktop entry's name, which is what its windows say they are (xdg_toplevel's app_id). */
  id: string;
  title: string;
  blurb: string;
  icon: Surface | null;
  start(): void;
};

/** An icon's sizes, from the best on. */
const SIZES = ["48x48", "32x32", "64x64", "128x128", "256x256", "24x24", "16x16"];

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

let found: Program[] | null = null;

function find(): Program[] {
  const tar = initramfs();
  if (tar === undefined) return [];
  const texts = new Map<string, string>();
  const icons = new Map<string, Uint8Array>();
  const there = new Set<string>();
  for (const e of entries(tar, false)) {
    const name = e.name.replace(/^\.?\//, "");
    if (name.startsWith("usr/bin/")) there.add(`/${name}`);
    if (e.type !== "0" && e.type !== "\0") continue;
    if (name.startsWith("usr/share/applications/") && name.endsWith(".desktop")) texts.set(name.slice(23, -8), new TextDecoder().decode(e.data));
    else if (name.startsWith("usr/share/icons/hicolor/") && name.endsWith(".png") && name.includes("/apps/")) icons.set(name.slice(24), e.data);
  }
  const iconOf = (name: string): Surface | null => {
    for (const size of SIZES) {
      const png = icons.get(`${size}/apps/${name}.png`);
      if (png === undefined) continue;
      try {
        return decodeImage(png);
      } catch (e) {
        print(`icon ${name}: ${String(e)}`);
      }
    }
    return null;
  };
  const out: Program[] = [];
  for (const [id, text] of texts) {
    const k = keys(text);
    const exec = words(k.get("Exec") ?? "");
    if (k.get("Type") !== "Application" || k.get("NoDisplay") === "true" || k.get("Terminal") === "true" || exec.length === 0) continue;
    const path = exec[0].startsWith("/") ? exec[0] : `/usr/bin/${exec[0]}`;
    if (path.startsWith("/usr/bin/") && !there.has(path)) continue;
    out.push({ id, title: k.get("Name") ?? id, blurb: k.get("Comment") ?? exec[0], icon: iconOf(k.get("Icon") ?? ""), start: () => launch(path, exec) });
  }
  return out.sort((a, b) => (a.title < b.title ? -1 : 1));
}

/** The programs there are. */
export function programs(): Program[] {
  found ??= find();
  return found;
}
