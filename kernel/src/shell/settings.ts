// What somebody's desktop looks like, kept in their home (~/.config/tsos/settings.json), so
// that it's there again when they log on; and what else of theirs is kept there, by name
// (where the desktop's icons are: desktop.json; the display's mode and scale: display.json);
// and their keyboard layouts (./layouts.ts), which the logon screen keeps typing with after.
import { bootOption, print } from "jsos:intrinsics";
import { clearTimeout, setTimeout } from "@/globals";
import { IMAGE_FILES, loadDecoders, loadImage } from "@/image";
import { currentUser, onSession, sessionFiles } from "@/session";
import type { SaverKind } from "@/store";
import { useSystem } from "@/store";
import { decodeBmp, encodeBmp } from "@/bmp";
import { FsError, join } from "@/fs/client";
import type { Files } from "@/fs/client";
import { chooseKeyboards, loadLayouts } from "./layouts";
import { log } from "./log";
import {
  DEFAULT_THEME,
  LOOK_NAMES,
  isLook,
  themeFor,
  wallpapersFor,
} from "./theme";
import type { ArtName, Look, Theme, Wallpaper } from "./theme";

const FOLDER = ".config/tsos";
const FILE_MAX = 1 << 16;
const PICTURE_MAX = 64 << 20;
/** How long after a change it's written (ms). */
const DELAY = 800;

type SavedLook = {
  accent: number;
  intensity?: number;
  opaque?: boolean;
  wallpaper: {
    name: string;
    colors: [number, number];
    picture?: string;
    tile?: boolean;
    pattern?: { name: string; bits: number[] };
    art?: ArtName;
  };
};
type Saved = SavedLook & {
  look: Look;
  /** What the other looks had when they were last on. */
  looks?: Partial<Record<Look, SavedLook>>;
  clock24: boolean;
  saver: SaverKind;
  saverMinutes: number;
  keyboard: { layouts: string[]; current: string };
};

/** The look the system was told to start in, if it was. */
function lookAsked(): Look | null {
  const asked = bootOption("look");
  return isLook(asked) ? asked : null;
}
const startTheme = (): Theme => {
  const asked = lookAsked();
  return asked === null ? DEFAULT_THEME : themeFor(asked);
};

/** The theme of the session that begins, or of the last one: the logon screen has it too. */
let theme: Theme = startTheme();
export const sessionTheme = (): Theme => theme;
/** The themes the looks had when they were last on, in this session or one before. */
const had = new Map<Look, Theme>();
/** A look as it was when it was last on: its accent and its wallpaper (its own first ones, if it never was). */
export const themeIn = (look: Look): Theme =>
  look === theme.look ? theme : (had.get(look) ?? themeFor(look));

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
  had.clear();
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
  const was = isLook(s.look) ? s.look : null;
  for (const look of LOOK_NAMES) {
    const l = look === was ? s : s.looks?.[look];
    if (typeof l === "object" && l !== null)
      had.set(look, await lookFrom(files, home, look, l));
  }
  const look = lookAsked() ?? was;
  if (look !== null) theme = had.get(look) ?? themeFor(look);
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
/** What's kept of a look, as far as it's what it should be. */
async function lookFrom(
  files: Files,
  home: string,
  look: Look,
  s: Partial<SavedLook>,
): Promise<Theme> {
  const t = themeFor(look);
  const accent = isColor(s.accent) ? s.accent : t.accent;
  const glass = {
    ...(isNumber(s.intensity) && s.intensity >= 0 && s.intensity <= 255
      ? { intensity: s.intensity }
      : {}),
    ...(s.opaque === true ? { opaque: true } : {}),
  };
  const w = s.wallpaper;
  if (
    typeof w !== "object" ||
    w === null ||
    typeof w.name !== "string" ||
    !Array.isArray(w.colors) ||
    !isColor(w.colors[0]) ||
    !isColor(w.colors[1])
  )
    return { ...t, accent, ...glass };
  const { pattern } = w;
  const bits =
    typeof pattern === "object" &&
    pattern !== null &&
    Array.isArray(pattern.bits) &&
    pattern.bits.length === 8 &&
    pattern.bits.every(isNumber)
      ? { name: String(pattern.name), bits: pattern.bits }
      : undefined;
  const image =
    typeof w.picture === "string"
      ? await picture(files, home, w.picture)
      : null;
  if (image !== null && w.picture === pictureFile(look)) kept.set(look, image);
  const art = wallpapersFor(look).find((v) => v.art === w.art)?.art;
  const wallpaper: Wallpaper = {
    name: w.name,
    colors: [w.colors[0], w.colors[1]],
    ...(typeof w.picture !== "string"
      ? {}
      : {
          ...(image === null ? { unread: w.picture } : { image }),
          tile: w.tile === true,
        }),
    ...(bits === undefined ? {} : { pattern: bits }),
    ...(art === undefined ? {} : { art }),
  };
  return { look, accent, wallpaper, ...glass };
}
/** The file a look's own picture is kept in. */
const pictureFile = (look: Look): string =>
  look === "classic" ? "wallpaper.bmp" : `wallpaper-${look}.bmp`;
/** A wallpaper: one of the system's, or a picture of somebody's own. */
async function picture(
  files: Files,
  home: string,
  name: string,
): Promise<ReturnType<typeof loadImage>> {
  try {
    if ((IMAGE_FILES as readonly string[]).includes(name)) {
      if (name.endsWith(".webp")) await loadDecoders();
      return loadImage(name);
    }
    return decodeBmp(
      await files.readFile(
        join(
          home,
          `${FOLDER}/${/^wallpaper-[a-z]+\.bmp$/.test(name) ? name : "wallpaper.bmp"}`,
        ),
        PICTURE_MAX,
      ),
    );
  } catch (e) {
    print(`settings: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

// ------------------------------------------------------------ writing

let timer: number | undefined;
/** The wallpapers that are in the looks' files. */
const kept = new Map<Look, unknown>();

/** A picture that isn't the system's, which has to be kept with the settings. */
const isOwn = ({ name, image }: Wallpaper): boolean =>
  image !== undefined && !(IMAGE_FILES as readonly string[]).includes(name);
function saved({
  look,
  accent,
  wallpaper,
  intensity,
  opaque,
}: Theme): SavedLook {
  const { name, colors, image, unread, tile, pattern, art } = wallpaper;
  const picture =
    image === undefined ? unread : isOwn(wallpaper) ? pictureFile(look) : name;
  return {
    accent,
    ...(intensity === undefined ? {} : { intensity }),
    ...(opaque === true ? { opaque } : {}),
    wallpaper: {
      name,
      colors,
      ...(picture === undefined ? {} : { picture, tile: tile === true }),
      ...(pattern === undefined ? {} : { pattern }),
      ...(art === undefined ? {} : { art }),
    },
  };
}

async function write(): Promise<void> {
  const user = currentUser();
  if (user === null) return;
  const files = sessionFiles();
  const { clock24, saver, saverMinutes, keyboards, keyboard } =
    useSystem.getState();
  const others = [...had.values()].filter((t) => t.look !== theme.look);
  const s: Saved = {
    look: theme.look,
    ...saved(theme),
    clock24,
    saver,
    saverMinutes,
    keyboard: { layouts: keyboards, current: keyboard },
    ...(others.length === 0
      ? {}
      : { looks: Object.fromEntries(others.map((t) => [t.look, saved(t)])) }),
  };
  try {
    const dir = await folder(files, user.home);
    for (const { look, wallpaper } of [theme, ...others]) {
      const { image } = wallpaper;
      if (image === undefined || !isOwn(wallpaper) || kept.get(look) === image)
        continue;
      await files.writeFile(join(dir, pictureFile(look)), encodeBmp(image));
      kept.set(look, image);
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

/** Who shows the theme, and changes it when it's asked to: the desktop, while it's there. */
let show: ((t: Theme) => void) | null = null;
export function themeShown(by: (t: Theme) => void): () => void {
  show = by;
  return () => {
    if (show === by) show = null;
  };
}
/** Switch to W7 and Switch to W95: where that goes from the look that's on. */
export const otherLook = (look: Look): Look =>
  look === "aero" ? "classic" : "aero";
/** Goes there, as that look was when it was last on: the whole desktop at once. */
export function switchLook(): void {
  const look = otherLook(theme.look);
  log("shell", `look ${look}`);
  show?.(themeIn(look));
}

/** The desktop has that theme now. */
export function keepTheme(t: Theme): void {
  if (t === theme) return;
  // (The look that goes keeps what it had.)
  had.set(theme.look, theme);
  had.set(t.look, t);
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
    kept.clear();
    await read(sessionFiles(), user.home);
  },
  end: async () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    await write();
  },
});
