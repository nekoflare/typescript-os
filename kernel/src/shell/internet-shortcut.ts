// Internet Shortcuts: .url files, as Windows has them (an [InternetShortcut]
// section with the address, URL=). Internet Explorer puts them on the desktop
// (File > Send > Shortcut to Desktop, Create Shortcut, a page or link dragged
// there); opening one opens it in Internet Explorer.
import { basename, join } from "@/fs/client";
import { currentUser, sessionFiles } from "@/session";
import type { WM } from "./wm";

export const SHORTCUT_ENDING = ".url";

/** What's in a shortcut to `url`, as IE writes it. */
export const shortcutText = (url: string): string =>
  `[InternetShortcut]\r\nURL=${url}\r\n`;

/** The address in a shortcut's text (null: none). */
export function urlOf(text: string): string | null {
  let ours = false;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith("[")) ours = l.toLowerCase() === "[internetshortcut]";
    else if (ours && /^url\s*=/i.test(l))
      return l.slice(l.indexOf("=") + 1).trim() || null;
  }
  return null;
}

/** The address a shortcut file leads to (null: it has none). */
export async function readShortcut(path: string): Promise<string | null> {
  return urlOf(await sessionFiles().readText(path, 64 << 10));
}

/** A shortcut's file name: the page's title (or its address) without what can't be in a name. */
export function shortcutName(title: string, url: string): string {
  const clean = (s: string) =>
    s
      .replace(/[\u0000-\u001f/\\:*?"<>|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^\.+/, "")
      .slice(0, 100)
      .trim();
  const name =
    clean(title) ||
    clean(url.replace(/^[a-z]+:\/\//i, "").replace(/\/$/, "")) ||
    "Shortcut";
  return name + SHORTCUT_ENDING;
}

/**
 * Puts a shortcut to `url` on the desktop of who's logged on, named after
 * `title` (another name like it if that's taken; `named` hears it before
 * it's there); its name, or null without anyone logged on.
 */
export async function shortcutOnDesktop(
  title: string,
  url: string,
  named?: (name: string) => void,
): Promise<string | null> {
  const user = currentUser();
  if (user === null) return null;
  const files = sessionFiles();
  const dir = join(user.home, "Desktop");
  // Made as theirs (the session's files are), if it isn't there.
  await files.mkdir(dir).catch(() => {});
  const path = await files.freeName(dir, shortcutName(title, url));
  named?.(basename(path));
  await files.writeFile(path, shortcutText(url), { exclusive: true });
  return basename(path);
}

/** Opens a shortcut file in Internet Explorer; `fail` hears why if it can't be. */
export function openShortcut(
  wm: Pick<WM, "open">,
  path: string,
  fail: (why: string) => void,
): void {
  readShortcut(path)
    .then((url) => {
      if (url === null) fail(`${basename(path)} has no address in it.`);
      else wm.open("ie", url);
    })
    .catch((e: unknown) =>
      fail(
        `${basename(path)} can't be read.\n${e instanceof Error ? e.message : String(e)}`,
      ),
    );
}
