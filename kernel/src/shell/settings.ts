// What somebody's desktop looks like, kept in their home (~/.config/tsos/settings.json), so
// that it's there again when they log on; and what else of theirs is kept there, by name
// (where the desktop's icons are: desktop.json; the display's mode and scale: display.json);
// and their keyboard layouts (./layouts.ts), which the logon screen keeps typing with after.
import { bootOption, print } from "jsos:intrinsics";
import { clearTimeout, setTimeout } from "@/globals";
import { IMAGE_FILES, loadImage } from "@/image";
import { currentUser, onSession, sessionFiles } from "@/session";
import type { SaverKind } from "@/store";
import { useSystem } from "@/store";
import { decodeBmp, encodeBmp } from "@/bmp";
import { FsError, join } from "@/fs/client";
import type { Files } from "@/fs/client";
import { chooseKeyboards, loadLayouts } from "./layouts";
import { DEFAULT_THEME, themeFor } from "./theme";
import type { Look, Theme } from "./theme";

const FOLDER = ".config/tsos";
const FILE_MAX = 1 << 16;
const PICTURE_MAX = 64 << 20;
/** How long after a change it's written (ms). */
const DELAY = 800;

type Saved = {
  look: Look;
  accent: number;
  wallpaper: {
    name: string;
    colors: [number, number];
    picture?: string;
    tile?: boolean;
    pattern?: { name: string; bits: number[] };
  };
  clock24: boolean;
  saver: SaverKind;
  saverMinutes: number;
  keyboard: { layouts: string[]; current: string };
};

/** The look the system was told to start in, if it was. */
function lookAsked(): Look | null {
  const asked = bootOption("look");
  return asked === "classic" || asked === "original" || asked === "modern"
    ? asked
    : null;
}
const startTheme = (): Theme => {
  const asked = lookAsked();
  return asked === null ? DEFAULT_THEME : themeFor(asked);
};

/** The theme of the session that begins, or of the last one: the logon screen has it too. */
let theme: Theme = startTheme();
export const sessionTheme = (): Theme => theme;

// ------------------------------------------------------------ by name

/** Puts a file in place of another at once. */
async function put(
  files: Files,
  dir: string,
  name: string,
  text: string,
): Promise<void> {
  const next = join(dir, `${name}+`);
  await files.writeFile(next, text);
  await files.rename(next, join(dir, name));
}
/** The folder, which is made if it isn't there. */
async function folder(files: Files, home: string): Promise<string> {
  const dir = join(home, FOLDER);
  for (const d of [join(home, ".config"), dir])
    if ((await files.find(d)) === null) await files.mkdir(d, 0o700);
  return dir;
}
/** What's kept as `name` of who's logged on, or logs on (null: nothing). */
export async function loadSettings(
  name: string,
  user = currentUser(),
  max = FILE_MAX,
): Promise<unknown> {
  if (user === null) return null;
  try {
    return JSON.parse(
      await sessionFiles().readText(
        join(user.home, `${FOLDER}/${name}.json`),
        max,
      ),
    );
  } catch {
    return null;
  }
}
/** Keeps it as that: whether that worked. */
export async function saveSettings(
  name: string,
  value: unknown,
): Promise<boolean> {
  const user = currentUser();
  if (user === null) return false;
  const files = sessionFiles();
  try {
    await put(
      files,
      await folder(files, user.home),
      `${name}.json`,
      `${JSON.stringify(value, null, 1)}\n`,
    );
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ reading

const isNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v);
const isColor = (v: unknown): v is number =>
  isNumber(v) && v >= 0 && v <= 0xffffff;

async function read(files: Files, home: string): Promise<void> {
  const system = useSystem.getState();
  theme = startTheme();
  system.setClock24(true);
  system.setSaver("pipes", 2);
  await loadLayouts(files, home);
  chooseKeyboards(null, null);
  let s: Partial<Saved>;
  try {
    s = JSON.parse(
      await files.readText(join(home, `${FOLDER}/settings.json`), FILE_MAX),
    ) as Partial<Saved>;
  } catch (e) {
    if (!(e instanceof FsError))
      print(`settings: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  if (typeof s !== "object" || s === null) return;
  if (typeof s.keyboard === "object" && s.keyboard !== null)
    chooseKeyboards(s.keyboard.layouts, s.keyboard.current);
  const look = lookAsked() ?? s.look;
  if (look === "classic" || look === "original" || look === "modern")
    theme = themeFor(look);
  // (Another look's colors aren't this one's.)
  if (look === s.look) {
    if (isColor(s.accent)) theme = { ...theme, accent: s.accent };
    const w = s.wallpaper;
    if (
      w !== undefined &&
      w !== null &&
      typeof w.name === "string" &&
      Array.isArray(w.colors) &&
      isColor(w.colors[0]) &&
      isColor(w.colors[1])
    ) {
      const { pattern } = w;
      const bits =
        pattern !== undefined &&
        Array.isArray(pattern.bits) &&
        pattern.bits.length === 8 &&
        pattern.bits.every(isNumber)
          ? { name: String(pattern.name), bits: pattern.bits }
          : undefined;
      const image =
        typeof w.picture === "string"
          ? await picture(files, home, w.picture)
          : null;
      theme = {
        ...theme,
        wallpaper: {
          name: w.name,
          colors: [w.colors[0], w.colors[1]],
          ...(image === null ? {} : { image, tile: w.tile === true }),
          ...(bits === undefined ? {} : { pattern: bits }),
        },
      };
    }
  }
  if (typeof s.clock24 === "boolean") system.setClock24(s.clock24);
  if (
    (s.saver === "none" ||
      s.saver === "blank" ||
      s.saver === "pipes" ||
      s.saver === "pipes-rt") &&
    isNumber(s.saverMinutes) &&
    s.saverMinutes > 0
  )
    system.setSaver(s.saver, s.saverMinutes);
}
/** A wallpaper: one of the system's, or a picture of somebody's own. */
async function picture(
  files: Files,
  home: string,
  name: string,
): Promise<ReturnType<typeof loadImage>> {
  if ((IMAGE_FILES as readonly string[]).includes(name)) return loadImage(name);
  try {
    return decodeBmp(
      await files.readFile(join(home, `${FOLDER}/wallpaper.bmp`), PICTURE_MAX),
    );
  } catch (e) {
    print(`settings: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

// ------------------------------------------------------------ writing

let timer: number | undefined;
/** The wallpaper that's in the file. */
let kept: unknown = null;

async function write(): Promise<void> {
  const user = currentUser();
  if (user === null) return;
  const files = sessionFiles();
  const { clock24, saver, saverMinutes, keyboards, keyboard } =
    useSystem.getState();
  const { name, colors, image, tile, pattern } = theme.wallpaper;
  const own =
    image !== undefined && !(IMAGE_FILES as readonly string[]).includes(name);
  const s: Saved = {
    look: theme.look,
    accent: theme.accent,
    clock24,
    saver,
    saverMinutes,
    keyboard: { layouts: keyboards, current: keyboard },
    wallpaper: {
      name,
      colors,
      ...(image === undefined
        ? {}
        : { picture: own ? "wallpaper.bmp" : name, tile: tile === true }),
      ...(pattern === undefined ? {} : { pattern }),
    },
  };
  try {
    const dir = await folder(files, user.home);
    if (own && kept !== image) {
      await files.writeFile(join(dir, "wallpaper.bmp"), encodeBmp(image));
      kept = image;
    }
    await put(files, dir, "settings.json", `${JSON.stringify(s, null, 2)}\n`);
  } catch (e) {
    // (Whose home can't be written has them as they are by default.)
    print(`settings: ${e instanceof Error ? e.message : String(e)}`);
  }
}
function changed(): void {
  if (currentUser() === null) return;
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    void write();
  }, DELAY);
}

/** The desktop has that theme now. */
export function keepTheme(t: Theme): void {
  if (t === theme) return;
  theme = t;
  changed();
}
useSystem.subscribe((s, was) => {
  if (
    s.clock24 !== was.clock24 ||
    s.saver !== was.saver ||
    s.saverMinutes !== was.saverMinutes ||
    s.keyboards !== was.keyboards ||
    s.keyboard !== was.keyboard
  )
    changed();
});

onSession({
  begin: async (user) => {
    kept = null;
    await read(sessionFiles(), user.home);
    kept = theme.wallpaper.image ?? null;
  },
  end: async () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    await write();
  },
});
