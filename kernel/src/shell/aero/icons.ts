// The aero look's icons: which of Windows 7's stands for which of the other
// looks' (Windows 95's), and their images, of any size. This is the one
// place where a look chooses its icons: whatever draws one (AppIcon, in
// ../ui) asks here by the name it has always had, so that switching looks
// switches them. What isn't in the map keeps its picture.
import { fbIconFile } from "jsos:intrinsics";
import { ICONS, iconImage } from "@/fb";
import type { IconName, Surface } from "@/fb";
import { fillSurface } from "@/scale";

const AERO: Partial<Record<IconName, IconName>> = {
  msdos: "aero_console",
  notepad: "aero_notepad",
  calculator: "aero_calculator",
  minesweeper: "aero_minesweeper",
  sysmon: "aero_monitor",
  chip: "aero_chip",
  package: "aero_package",
  fonts: "aero_fonts",
  settings: "aero_control_panel",
  help: "aero_help",
  programs: "aero_program",
  shutdown: "aero_power",
  paint: "aero_paint",
  pipes: "aero_screensaver",
  ie: "aero_ie",
  dev_computer: "aero_computer",
  dev_cdrom: "aero_cdrom",
  dev_disk: "aero_disk",
  dev_display: "aero_display",
  dev_monitor: "aero_computer",
  dev_floppy: "aero_floppy",
  dev_hdc: "aero_disk",
  dev_keyboard: "aero_keyboard",
  dev_modem: "aero_modem",
  dev_mouse: "aero_mouse",
  dev_network: "aero_network",
  dev_ports: "aero_plug",
  dev_printer: "aero_printer",
  dev_scsi: "aero_chip",
  dev_sound: "aero_speaker",
  dev_system: "aero_computer",
  dev_usb: "aero_usb",
  dev_hid: "aero_devices",
  dev_processor: "aero_chip",
  dev_infrared: "aero_infrared",
  dev_pcmcia: "aero_card",
  dev_other: "aero_devices",
  speaker: "aero_speaker",
  mixer: "aero_speaker",
  keys: "aero_key",
  users: "aero_users",
  user: "aero_user",
  no: "aero_no",
  folder: "aero_folder",
  folder_open: "aero_folder_open",
  file: "aero_file",
  text_file: "aero_text_file",
  script_file: "aero_script_file",
  setup_file: "aero_setup_file",
  system_file: "aero_system_file",
  picture_file: "aero_picture_file",
  video_file: "aero_video_file",
  sound_file: "aero_sound_file",
  program_file: "aero_program",
  disk: "aero_disk",
  home: "aero_user_folder",
  shortcut: "aero_shortcut",
  recycle_empty: "aero_recycle_empty",
  recycle_full: "aero_recycle_full",
  dialup: "aero_network_connections",
  dialup_conn: "aero_connection",
  dialup_new: "aero_connection_new",
  dialup_idle: "aero_connection",
  dialup_tx: "aero_connection",
  dialup_rx: "aero_connection",
  dialup_both: "aero_connection",
  graphics_card: "aero_display",
  joystick: "aero_games",
};
/** Icons that are another with a small one over its corner (bottom right). */
const BADGED: Partial<Record<IconName, [IconName, IconName]>> = {
  speaker_muted: ["aero_speaker", "aero_cross"],
  admin: ["aero_user", "aero_shield"],
};

const rd16 = (f: Uint8Array, p: number): number => f[p] | (f[p + 1] << 8);
const rd32 = (f: Uint8Array, p: number): number =>
  (rd16(f, p) | (rd16(f, p + 2) << 16)) >>> 0;

/** The .ico's 32-bit image nearest to n x n: that size, or else the next bigger, or else the biggest. (Its PNGs, 256 pixels wide, are left out.) */
function decode(f: Uint8Array, n: number): Surface | null {
  let best = -1;
  let size = 0;
  for (let i = 0; i < rd16(f, 4); i++) {
    const e = 6 + 16 * i;
    const off = rd32(f, e + 12);
    if (rd32(f, off) !== 40 || rd16(f, off + 14) !== 32) continue;
    const w = f[e] || 256;
    if (best < 0 || (size < n ? w > size : w >= n && w < size)) {
      best = off;
      size = w;
    }
  }
  if (best < 0) return null;
  const pixels = new Uint32Array(size * size);
  // Bottom up, B, G, R and how opaque it is; ours are premultiplied.
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const p = best + 40 + ((size - 1 - y) * size + x) * 4;
      const a = f[p + 3];
      const mul = (v: number): number => Math.floor((v * a + 127) / 255);
      pixels[y * size + x] =
        ((a << 24) |
          (mul(f[p + 2]) << 16) |
          (mul(f[p + 1]) << 8) |
          mul(f[p])) >>>
        0;
    }
  return { pixels, width: size, height: size };
}

/** `top` blended over `base`, its top left at (x, y): premultiplied, both. */
export function blend(
  base: Surface,
  top: Surface,
  x: number,
  y: number,
): Surface {
  const pixels = base.pixels.slice();
  for (let j = 0; j < top.height; j++)
    for (let i = 0; i < top.width; i++) {
      if (x + i >= base.width || y + j >= base.height) continue;
      const c = top.pixels[j * top.width + i];
      const at = (y + j) * base.width + x + i;
      const under = pixels[at];
      const k = 255 - (c >>> 24);
      const ch = (s: number): number =>
        Math.min(
          255,
          ((c >>> s) & 255) + Math.round((((under >>> s) & 255) * k) / 255),
        );
      pixels[at] =
        ((ch(24) << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)) >>> 0;
    }
  return { pixels, width: base.width, height: base.height };
}

const made = new Map<string, Surface | null>();

/** Icon `name` of the aero look, `size` pixels wide; null: it has none, and the one there is stands. Shared: never draw into it. */
export function aeroIcon(name: IconName, size: number): Surface | null {
  const key = `${name} ${size}`;
  let s = made.get(key);
  if (s === undefined) made.set(key, (s = make(name, size)));
  return s;
}
function make(name: IconName, size: number): Surface | null {
  const badged = BADGED[name];
  if (badged !== undefined) {
    const base = aeroIcon(badged[0], size);
    const small = Math.ceil(size / 2);
    const badge = aeroIcon(badged[1], small);
    return base === null || badge === null
      ? null
      : blend(base, badge, size - badge.width, size - badge.height);
  }
  const file = name.startsWith("aero_") ? name : AERO[name];
  if (file === undefined) return null;
  const f = fbIconFile(ICONS.indexOf(file));
  const s = f === undefined ? null : decode(f, size);
  return s === null ? null : fillSurface(s, size);
}

const filled = new WeakMap<Uint32Array, Map<number, Surface>>();
/**
 * What stands for `icon` in the aero look, `size` pixels wide, as Windows 7
 * draws every icon as big as is asked for: the look's own, or else the
 * picture there is, made bigger if it's smaller (Windows 95's go to 32).
 */
export function aeroPicture(
  icon: IconName | Surface,
  size: number,
): Surface | null {
  const own =
    typeof icon === "string"
      ? aeroIcon(icon, size)
      : ((icon as { aero?: (n: number) => Surface | null }).aero?.(size) ??
        null);
  if (own !== null) return own;
  const small = (icon as { small?: Surface }).small;
  const s =
    typeof icon === "string"
      ? iconImage(icon, size <= 16 ? 16 : 32)
      : small !== undefined && size <= small.width
        ? small
        : icon;
  if (s === null || (s.width === size && s.height === size)) return s;
  let sizes = filled.get(s.pixels);
  if (sizes === undefined) filled.set(s.pixels, (sizes = new Map()));
  let out = sizes.get(size);
  if (out === undefined) sizes.set(size, (out = fillSurface(s, size)));
  return out;
}
