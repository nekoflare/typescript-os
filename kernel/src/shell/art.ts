// Pictures of files, places and people: Windows 95's icons (and Windows 98's where 95 had
// none), from kernel/icons (see fb.ts's ICONS), as surfaces for AppIcon; and the aero look's for the
// same things (./aero/icons.ts), which it shows instead while that look is on.
import type { Account } from "@/accounts";
import { iconImage } from "@/fb";
import type { IconName, Surface } from "@/fb";
import { aeroIcon, blend } from "./aero/icons";
import { MIRC_ICON } from "./apps/irc/art";

/** A picture in both sizes: `small` is what AppIcon shows at 16 pixels. */
export type Art = Surface & {
  small: Surface;
  /** The aero look's, that many pixels wide (null: it has none, and this one stands). */
  aero?: (size: number) => Surface | null;
};

const blank = (n: number): Surface => ({
  pixels: new Uint32Array(n * n),
  width: n,
  height: n,
});

function ico(name: IconName): Art {
  return {
    ...(iconImage(name, 32) ?? blank(32)),
    small: iconImage(name, 16) ?? blank(16),
    aero: (size) => aeroIcon(name, size),
  };
}
/** An icon of its own in the aero look, where the others have one that many share. */
export const themed = (name: IconName, aero: IconName): Art => ({
  ...ico(name),
  aero: (size) => aeroIcon(aero, size),
});

/** What makes an aero icon of others, which keeps what it made. */
function composed(
  make: (size: number) => Surface | null,
): (size: number) => Surface | null {
  const made = new Map<number, Surface | null>();
  return (size) => {
    let s = made.get(size);
    if (s === undefined) made.set(size, (s = make(size)));
    return s;
  };
}
/** An aero icon with another over it, at (x, y) of 32. */
const badged = (
  a: Art,
  badge: (size: number) => Surface | null,
  x: number,
  y: number,
): ((size: number) => Surface | null) =>
  composed((size) => {
    const base = a.aero?.(size) ?? null;
    const top = badge(size);
    return base === null || top === null
      ? base
      : blend(
          base,
          top,
          Math.round((x * size) / 32),
          Math.round((y * size) / 32),
        );
  });

/** `top` over `base`, its top left at (x, y); pixels are premultiplied. */
function over(base: Surface, top: Surface, x: number, y: number): Surface {
  const out = blank(base.width);
  out.pixels.set(base.pixels);
  for (let j = 0; j < top.height; j++)
    for (let i = 0; i < top.width; i++) {
      const tx = x + i;
      const ty = y + j;
      if (tx < 0 || ty < 0 || tx >= out.width || ty >= out.height) continue;
      const t = top.pixels[j * top.width + i];
      if (t >>> 24 === 0) continue;
      out.pixels[ty * out.width + tx] = t; // .ico pixels are opaque or clear
    }
  return out;
}

/** Every other pixel. */
function half(s: Surface): Surface {
  const out = blank(s.width / 2);
  for (let y = 0; y < out.height; y++)
    for (let x = 0; x < out.width; x++)
      out.pixels[y * out.width + x] = s.pixels[y * 2 * s.width + x * 2];
  return out;
}

// ------------------------------------------------------------ folders and files

export const FOLDER = ico("folder");
export const FOLDER_OPEN = ico("folder_open");
export const FILE = ico("file");
export const TEXT_FILE = ico("text_file");
export const SCRIPT_FILE = ico("script_file");
/** A driver's .inf, "Setup Information", and its .sys. */
export const SETUP_FILE = ico("setup_file");
export const SYSTEM_FILE = ico("system_file");
export const PICTURE_FILE = ico("picture_file");
export const VIDEO_FILE = ico("video_file");
export const SOUND_FILE = ico("sound_file");
export const PROGRAM_FILE = ico("program_file");
/** Windows 95's for a RAM chip, as Device Manager's System devices. */
export const DEVICE_FILE = ico("chip");

const SHORTCUT = ico("shortcut");
/** Windows 7's arrow for an icon that big. One of up to 48 pixels has the arrow of 32, as it is, in its bottom left corner. */
function aeroArrow(size: number): Surface | null {
  if (size <= 32 || size > 48) return aeroIcon("shortcut", size);
  const arrow = aeroIcon("shortcut", 32);
  return arrow === null ? null : over(blank(size), arrow, 0, size - 32);
}
const links = new Map<Art, Art>();
/** The same, with the arrow of a shortcut in its corner, as Windows draws a link. */
export function linked(a: Art): Art {
  let l = links.get(a);
  if (l === undefined)
    links.set(
      a,
      (l = {
        ...over(a, SHORTCUT, 0, 0),
        small: over(a.small, SHORTCUT.small, 0, 0),
        aero: badged(a, aeroArrow, 0, 0),
      }),
    );
  return l;
}

/** An Internet Shortcut: Internet Explorer's, with a shortcut's arrow. */
export const INTERNET_SHORTCUT = linked(ico("ie"));

// ------------------------------------------------------------ places

export const RECYCLE_EMPTY = ico("recycle_empty");
export const RECYCLE_FULL = ico("recycle_full");

export const DISK = ico("disk");
export const DISC = ico("dev_cdrom");

/** A light, so many pixels across. */
function light(n: number): Surface {
  const out = blank(n);
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const d = Math.hypot(x - (n - 1) / 2, y - (n - 1) / 2);
      if (d < n / 2)
        out.pixels[y * n + x] =
          d > n / 2 - 1.3
            ? 0xff004000
            : x + y < n * 0.7
              ? 0xff80ff80
              : 0xff00c000;
    }
  return out;
}
const lit = new Map<Art, Art>();
/** The same, with a green light on: it's mounted. */
export function mounted(a: Art): Art {
  let l = lit.get(a);
  if (l === undefined)
    lit.set(
      a,
      (l = {
        ...over(a, light(10), 1, 21),
        small: over(a.small, light(6), 0, 10),
        aero: badged(a, (size) => light(Math.round((size * 10) / 32)), 1, 21),
      }),
    );
  return l;
}
export const HOME = ico("home");

// ------------------------------------------------------------ people

export const USER = ico("user");
export const ADMIN = ico("admin");
const NO = ico("no");
/** A user who can't log on: theirs, with the "no" sign over its corner. */
export const DISABLED_USER: Art = {
  ...over(USER, NO.small, 16, 16),
  small: over(USER.small, half(NO.small), 8, 8),
  aero: badged(USER, (size) => aeroIcon("no", size >> 1), 16, 16),
};
/** The picture of whom an account is for. */
export const pictureOf = (a: Account): Art =>
  a.password === "disabled" ? DISABLED_USER : a.uid === 0 ? ADMIN : USER;
export const USERS = ico("users");
export const KEYS = ico("keys");

// ------------------------------------------------------------ apps

export const EXPLORER = themed("folder", "aero_explorer");
export const CHESS = themed("programs", "aero_chess");
export const PICTURES = themed("paint", "aero_pictures");
export const SOUNDS = themed("mixer", "aero_music_cd");
export const VIDEOS = themed("dev_cdrom", "aero_media");
/** Bash's, beside the Terminal's: the other looks have one console icon, Windows 7 has PowerShell's too. */
export const BASH = themed("msdos", "aero_powershell");
/** System Monitor's is Performance Monitor's there; the Task Manager's is the graph. */
export const PERFORMANCE = themed("sysmon", "aero_performance");
/** mIRC's: its icon of the nineties, and in the aero look a newer mIRC's. */
export const MIRC: Art = {
  ...MIRC_ICON,
  aero: (size) => aeroIcon("aero_mirc", size),
};
export const APPEARANCE = themed("dev_display", "aero_personalization");
export const ABOUT = themed("help", "aero_info");
/** Windows 7's flag, on its orb, for the looks that have no icons of its kind. */
export const SWITCH_TO_AERO: Art = {
  ...(aeroIcon("aero_flag", 32) ?? blank(32)),
  small: aeroIcon("aero_flag", 16) ?? blank(16),
  aero: (size) => aeroIcon("aero_flag", size),
};
export const SWITCH_TO_CLASSIC = ico("windows_flag");
