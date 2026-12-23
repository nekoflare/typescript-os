// What files are, as people see them: by their types, and their names' endings.
import type { Entry } from "@/fs/client";
import { extension } from "@/fs/names";
import {
  DEVICE_FILE,
  DISK,
  FILE,
  FOLDER,
  INTERNET_SHORTCUT,
  PICTURE_FILE,
  PROGRAM_FILE,
  SCRIPT_FILE,
  SETUP_FILE,
  SOUND_FILE,
  SYSTEM_FILE,
  TEXT_FILE,
  VIDEO_FILE,
  linked,
} from "./art";
import type { Art } from "./art";

/** shortcut: an Internet Shortcut (.url), which Internet Explorer opens. */
export type Kind =
  | "folder"
  | "text"
  | "picture"
  | "video"
  | "sound"
  | "shortcut"
  | "program"
  | "file"
  | "other"
  | "broken";

const PICTURES = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"];
const VIDEOS = [".webm"];
const SOUNDS = [".wav", ".aac", ".ogg", ".oga"];
/** What the Audio Player opens, as sounds are: lists of streams. */
const PLAYLISTS = [".m3u", ".m3u8", ".pls"];
const TEXTS: Record<string, string> = {
  ".txt": "Text Document",
  ".md": "Markdown Document",
  ".log": "Log",
  ".conf": "Settings",
  ".cfg": "Settings",
  ".ini": "Settings",
  ".inf": "Setup Information",
  ".json": "JSON File",
  ".xml": "XML File",
  ".html": "HTML Document",
  ".htm": "HTML Document",
  ".css": "Style Sheet",
  ".c": "C Source",
  ".h": "C Header",
  ".cpp": "C++ Source",
  ".hpp": "C++ Header",
  ".ts": "TypeScript Source",
  ".tsx": "TypeScript Source",
  ".js": "JavaScript Source",
  ".py": "Python Source",
  ".rs": "Rust Source",
  ".lua": "Lua Source",
  ".s": "Assembly Source",
  ".sh": "Shell Script",
  ".desktop": "Desktop Entry",
  ".diff": "Patch",
  ".patch": "Patch",
  ".csv": "Table",
  ".tex": "TeX Document",
  ".m4": "M4 Macros",
};

export const TEXT_ENDINGS = Object.keys(TEXTS);
export const PICTURE_ENDINGS = PICTURES;
export const VIDEO_ENDINGS = VIDEOS;
export const SOUND_ENDINGS = [...SOUNDS, ...PLAYLISTS];

const S_IFMT = 0o170000;
type Seen = Pick<Entry, "name" | "leads" | "target"> & {
  stat: { mode: number };
};

/** The mode of what's there, through a link. */
const reached = (e: Seen): number =>
  (e.stat.mode & S_IFMT) === 0o120000 ? e.leads : e.stat.mode;
export const isLinkEntry = (e: Seen): boolean =>
  (e.stat.mode & S_IFMT) === 0o120000;

export function kindOf(e: Seen): Kind {
  const mode = reached(e);
  if (mode === 0) return "broken";
  if ((mode & S_IFMT) === 0o040000) return "folder";
  if ((mode & S_IFMT) !== 0o100000) return "other";
  const ext = extension(e.name);
  if (PICTURES.includes(ext)) return "picture";
  if (VIDEOS.includes(ext)) return "video";
  if (SOUNDS.includes(ext) || PLAYLISTS.includes(ext)) return "sound";
  if (ext === ".url") return "shortcut";
  // Libraries, and a driver's two (/boot/drivers): never programs, though on FAT everything may be run.
  if (ext === ".inf") return "text";
  if (ext === ".sys" || ext === ".dll") return "file";
  if (mode & 0o111) return "program";
  return ext in TEXTS ? "text" : "file";
}

const ART: Record<Kind, Art> = {
  folder: FOLDER,
  text: TEXT_FILE,
  picture: PICTURE_FILE,
  video: VIDEO_FILE,
  sound: SOUND_FILE,
  shortcut: INTERNET_SHORTCUT,
  program: PROGRAM_FILE,
  file: FILE,
  other: DEVICE_FILE,
  broken: FILE,
};
/** Those of a kind that have an icon of their own, by their endings. */
const ART_BY_ENDING: Record<string, Art> = {
  ".inf": SETUP_FILE,
  ".sys": SYSTEM_FILE,
  // (As in Windows, 95 and 7 alike.)
  ".dll": SYSTEM_FILE,
};
export function artOf(e: Seen): Art {
  const kind = kindOf(e);
  const ext = extension(e.name);
  const a =
    (kind === "text" || kind === "file") && ext in ART_BY_ENDING
      ? ART_BY_ENDING[ext]
      : kind === "program" && ext in TEXTS
        ? SCRIPT_FILE
        : kind === "other" && (reached(e) & S_IFMT) === 0o060000
          ? DISK
          : ART[kind];
  return isLinkEntry(e) ? linked(a) : a;
}

const OTHERS: Record<number, string> = {
  0o140000: "Socket",
  0o060000: "Block Device",
  0o020000: "Character Device",
  0o010000: "Pipe",
};
/** What it is, in a word or two. */
export function describeKind(e: Seen): string {
  const kind = kindOf(e);
  const ext = extension(e.name);
  const what =
    kind === "broken"
      ? "Broken Link"
      : kind === "folder"
        ? "Folder"
        : kind === "other"
          ? (OTHERS[reached(e) & S_IFMT] ?? "File")
          : kind === "picture"
            ? `${ext.slice(1).toUpperCase()} Picture`
            : kind === "video"
              ? "WebM Video"
              : kind === "sound"
                ? PLAYLISTS.includes(ext)
                  ? "Playlist"
                  : "Sound"
                : kind === "shortcut"
                  ? "Internet Shortcut"
                  : ext in TEXTS
                    ? TEXTS[ext]
                    : kind === "program"
                      ? "Program"
                      : ext === ".sys"
                        ? "System File"
                        : ext === ".dll"
                          ? "Application Extension"
                          : ext === ""
                            ? "File"
                            : `${ext.slice(1).toUpperCase()} File`;
  return isLinkEntry(e) && kind !== "broken" ? `Link to ${what}` : what;
}

/** Whether some bytes of a file are text's. */
export function looksLikeText(b: Uint8Array): boolean {
  for (let i = 0; i < b.length; i++)
    if (
      b[i] === 0 ||
      (b[i] < 32 &&
        b[i] !== 9 &&
        b[i] !== 10 &&
        b[i] !== 12 &&
        b[i] !== 13 &&
        b[i] !== 27)
    )
      return false;
  return true;
}

/** A size, as people read it: 1.5 MB; small ones in bytes. */
export function sizeText(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let u = -1;
  do {
    n /= 1024;
    u++;
  } while (n >= 1024 && u < units.length - 1);
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[u]}`;
}
/** rwxr-xr-x */
export function modeText(mode: number): string {
  const bits = "rwxrwxrwx"
    .split("")
    .map((c, i) => (mode & (0o400 >> i) ? c : "-"));
  if (mode & 0o4000) bits[2] = mode & 0o100 ? "s" : "S";
  if (mode & 0o2000) bits[5] = mode & 0o010 ? "s" : "S";
  if (mode & 0o1000) bits[8] = mode & 0o001 ? "t" : "T";
  return bits.join("");
}
/** The letter ls begins a line with. */
export const typeLetter = (mode: number): string =>
  ({
    0o040000: "d",
    0o120000: "l",
    0o140000: "s",
    0o060000: "b",
    0o020000: "c",
    0o010000: "p",
  })[mode & S_IFMT] ?? "-";

/** Folders first, then by name. */
export function byName(a: Seen, b: Seen): number {
  const [fa, fb] = [kindOf(a) === "folder", kindOf(b) === "folder"];
  if (fa !== fb) return fa ? -1 : 1;
  const [x, y] = [a.name.toLowerCase(), b.name.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : 1;
}
