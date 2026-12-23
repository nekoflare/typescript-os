// FAT's on-disk formats, after Microsoft's FAT specification (1.03) and
// what Linux's vfat does where the two differ: the boot sector (BPB),
// directory entries (8.3 and VFAT long names), names and times.
import { civil } from "@/shell/clock";

export type FatKind = 12 | 16 | 32;

/** The most clusters a mounted volume may have (the FAT is kept in memory: 64 MiB). */
export const MAX_CLUSTERS = 16 << 20;

/** What the boot sector says, worked out: where everything is, in bytes from the volume's start. */
export type Geometry = {
  kind: FatKind;
  bytesPerSector: number;
  clusterSize: number;
  /** Clusters 2 .. clusters + 1 hold data. */
  clusters: number;
  totalSectors: number;
  fats: number;
  /** The first FAT, and bytes per FAT. */
  fatStart: number;
  fatBytes: number;
  /** FAT12/16's fixed root directory. */
  rootStart: number;
  rootBytes: number;
  /** Cluster 2. */
  dataStart: number;
  /** FAT32's root directory. */
  rootCluster: number;
  /** FAT32: the FSInfo sector and the boot sector's backup (0: none). */
  fsInfoSector: number;
  backupSector: number;
  /** Whether every FAT is written (else only `activeFat`, FAT32's ExtFlags). */
  mirrored: boolean;
  activeFat: number;
  media: number;
  serial: number;
  label: string;
  /** Where the boot sector's "volume dirty" bit is (-1: no extended boot signature). */
  stateByte: number;
};

const u16 = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8);
const u32 = (b: Uint8Array, at: number): number =>
  (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const pow2 = (n: number): boolean => n > 0 && (n & (n - 1)) === 0;

export function put16(b: Uint8Array, at: number, v: number): void {
  b[at] = v & 0xff;
  b[at + 1] = (v >>> 8) & 0xff;
}
export function put32(b: Uint8Array, at: number, v: number): void {
  put16(b, at, v & 0xffff);
  put16(b, at + 2, (v >>> 16) & 0xffff);
}
export { u16, u32 };

/** The boot sector's geometry, or what's wrong with it. FAT32 is the BPB without a 16-bit FAT size (as Linux decides); FAT12 and 16 go by the cluster count. */
export function parseBoot(
  b: Uint8Array,
  volumeBytes: number,
): Geometry | string {
  if (b[0] !== 0xeb && b[0] !== 0xe9) return "no jump instruction";
  const bps = u16(b, 11);
  const spc = b[13];
  const reserved = u16(b, 14);
  const fats = b[16];
  const rootEntries = u16(b, 17);
  const total = u16(b, 19) || u32(b, 32);
  const media = b[21];
  const fat16Size = u16(b, 22);
  const is32 = fat16Size === 0;
  const fatSectors = is32 ? u32(b, 36) : fat16Size;
  if (!pow2(bps) || bps < 512 || bps > 4096) return `${bps} bytes per sector`;
  if (!pow2(spc) || spc * bps > 65536) return `${spc} sectors per cluster`;
  if (reserved === 0) return "no reserved sectors";
  if (fats === 0 || fats > 4) return `${fats} FATs`;
  if (fatSectors === 0) return "no FAT";
  if (is32 && rootEntries !== 0)
    return "a FAT32 BPB with a fixed root directory";
  if (!is32 && rootEntries === 0) return "no root directory";
  if (media < 0xf0 && media !== 0) return `media byte ${media.toString(16)}`;
  const rootSectors = Math.ceil((rootEntries * 32) / bps);
  const dataSector = reserved + fats * fatSectors + rootSectors;
  if (total <= dataSector) return "no room for data";
  if (total * bps > volumeBytes)
    return `${total} sectors on a disk of ${Math.floor(volumeBytes / bps)}`;
  let clusters = Math.floor((total - dataSector) / spc);
  const kind: FatKind = is32 ? 32 : clusters <= 4084 ? 12 : 16;
  // A FAT too small for the clusters: only what it can say is used.
  const fatBytes = fatSectors * bps;
  clusters = Math.min(clusters, Math.floor((fatBytes * 8) / kind) - 2);
  if (kind === 32 && clusters > 0x0ffffff5) clusters = 0x0ffffff5;
  // (More than FAT16 has numbers for: some would be "bad" or "the end".)
  if (kind === 16 && clusters > 65524) return `${clusters} clusters in a FAT16`;
  if (clusters < 1) return "no clusters";
  const ext = is32 ? 64 : 36;
  const hasExt = b[ext + 2] === 0x29 || b[ext + 2] === 0x28;
  const extFlags = is32 ? u16(b, 40) : 0;
  const rootCluster = is32 ? u32(b, 44) : 0;
  if (is32 && (rootCluster < 2 || rootCluster >= clusters + 2))
    return `root cluster ${rootCluster}`;
  let label = "";
  if (b[ext + 2] === 0x29)
    label = decodeShort(b.subarray(ext + 7, ext + 18), 0, true);
  return {
    kind,
    bytesPerSector: bps,
    clusterSize: spc * bps,
    clusters,
    totalSectors: total,
    fats,
    fatStart: reserved * bps,
    fatBytes,
    rootStart: (reserved + fats * fatSectors) * bps,
    rootBytes: rootEntries * 32,
    dataStart: dataSector * bps,
    rootCluster,
    fsInfoSector: is32 ? u16(b, 48) : 0,
    backupSector: is32 ? u16(b, 50) : 0,
    mirrored: !(extFlags & 0x80),
    activeFat: extFlags & 0x80 ? Math.min(extFlags & 0x0f, fats - 1) : 0,
    media,
    serial: hasExt ? u32(b, ext + 3) : 0,
    label: label === "NO NAME" ? "" : label,
    stateByte: hasExt ? ext + 1 : -1,
  };
}

// ---------------------------------------------------------------- directory entries

export const ENTRY = 32;
export const ATTR_READONLY = 0x01;
export const ATTR_HIDDEN = 0x02;
export const ATTR_SYSTEM = 0x04;
export const ATTR_VOLUME = 0x08;
export const ATTR_DIR = 0x10;
export const ATTR_ARCHIVE = 0x20;
export const ATTR_LFN = 0x0f;
/** NT's byte 12: the 8.3 name's base and extension are lowercase. */
export const LOWER_BASE = 0x08;
export const LOWER_EXT = 0x10;
export const DELETED = 0xe5;

/** A directory entry as parsed: its name and where its slots are. */
export type Entry = {
  name: string;
  /** The 8.3 name's 11 bytes ("README  TXT"), and as it's typed ("README.TXT"). */
  short: string;
  alias: string;
  /** Its first slot (a long name's, else the 8.3 entry's) and its 8.3 entry's slot. */
  first: number;
  slot: number;
  attr: number;
  cluster: number;
  size: number;
};

/** Long name slots' checksum of the 11-byte 8.3 name. */
export function checksum(name11: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < 11; i++)
    sum = (((sum & 1) << 7) + (sum >> 1) + name11[i]) & 0xff;
  return sum;
}

/** Where a long name slot keeps its 13 UTF-16 units. */
const LFN_UNITS = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];

/** An 8.3 name of a volume that may be damaged, as a name that can be shown and asked for. */
const shown = (name: string): string => name.replace(/[\0-\x1f/]/g, "_") || "_";

/** The cluster an entry leads to: only FAT32's has an upper half (what's there in FAT12's and 16's is others', OS/2's). */
export const clusterAt = (b: Uint8Array, at: number, kind: FatKind): number =>
  kind === 32
    ? (((u16(b, at + 20) & 0x0fff) << 16) | u16(b, at + 26)) >>> 0
    : u16(b, at + 26);
export function setCluster(
  b: Uint8Array,
  at: number,
  kind: FatKind,
  c: number,
): void {
  if (kind === 32) put16(b, at + 20, c >>> 16);
  put16(b, at + 26, c & 0xffff);
}

/**
 * The entries of a directory's bytes, up to the end marker: long names
 * checked (order, count, checksum, and that it can be a name; a broken one
 * falls back to the 8.3 name), volume labels and "." / ".." left out.
 */
export function parseDir(raw: Uint8Array, kind: FatKind): Entry[] {
  const out: Entry[] = [];
  let lfn: number[][] = [];
  let lfnFirst = -1;
  let lfnSum = -1;
  let lfnNext = 0;
  /** Whether the long name slots so far are in order. */
  let lfnOk = false;
  const slots = raw.length / ENTRY;
  for (let i = 0; i < slots; i++) {
    const at = i * ENTRY;
    const b0 = raw[at];
    if (b0 === 0) break;
    const attr = raw[at + 11];
    if (b0 === DELETED) {
      lfnOk = false;
      continue;
    }
    if ((attr & 0x3f) === ATTR_LFN) {
      const ord = b0 & 0x1f;
      if (b0 & 0x40) {
        lfn = [];
        lfnFirst = i;
        lfnSum = raw[at + 13];
        lfnNext = ord;
        lfnOk = true;
      }
      if (!lfnOk || ord === 0 || ord !== lfnNext || raw[at + 13] !== lfnSum) {
        lfnOk = false;
        continue;
      }
      const units: number[] = [];
      for (const o of LFN_UNITS) units.push(u16(raw, at + o));
      lfn[ord - 1] = units;
      lfnNext = ord - 1;
      continue;
    }
    const hadLfn =
      lfnOk && lfnNext === 0 && checksum(raw.subarray(at, at + 11)) === lfnSum;
    const first = hadLfn ? lfnFirst : i;
    const units = hadLfn ? lfn.flat() : null;
    lfnOk = false;
    if (attr & ATTR_VOLUME && !(attr & ATTR_DIR)) continue;
    const short = String.fromCharCode(...raw.subarray(at, at + 11));
    if (short === ".          " || short === "..         ") continue;
    const n11 = raw.subarray(at, at + 11);
    let name = "";
    if (units !== null) {
      let end = units.indexOf(0);
      if (end < 0) end = units.length;
      while (end > 0 && units[end - 1] === 0xffff) end--;
      name = String.fromCharCode(...units.slice(0, end));
      if (name === "." || name === ".." || name.includes("/")) name = "";
    }
    out.push({
      name: name || shown(decodeShort(n11, raw[at + 12], false)),
      short,
      alias: shown(decodeShort(n11, 0, false)),
      first,
      slot: i,
      attr,
      cluster: clusterAt(raw, at, kind),
      size: u32(raw, at + 28),
    });
  }
  return out;
}

// ---------------------------------------------------------------- names

// Code page 437's upper half: what 8.3 names' bytes above 0x7f are (as
// Linux's default codepage=437 has them).
const CP437 =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";

const byteChar = (c: number): string =>
  c < 0x80 ? String.fromCharCode(c) : CP437[c - 0x80];

/** An 8.3 name's 11 bytes as text: "README.TXT", or with NT's case bits "readme.txt"; a label's whole 11 bytes. */
export function decodeShort(b: Uint8Array, nt: number, label: boolean): string {
  const chars = [...b.subarray(0, 11)].map((c, i) =>
    i === 0 && c === 0x05 ? byteChar(0xe5) : byteChar(c),
  );
  if (label) return chars.join("").trimEnd();
  let base = chars.slice(0, 8).join("").trimEnd();
  let ext = chars.slice(8).join("").trimEnd();
  if (nt & LOWER_BASE) base = base.toLowerCase();
  if (nt & LOWER_EXT) ext = ext.toLowerCase();
  return ext ? `${base}.${ext}` : base;
}

/** Uppercase per UTF-16 unit, as Windows' upcase table compares names (no "ß" to "SS", and nothing to an ASCII letter that isn't one: not "ı" to "I"). */
export function upper(s: string): string {
  let out = "";
  for (const c of s) {
    const u = c.toUpperCase();
    out += u.length === c.length && (u > "\x7f" || c <= "\x7f") ? u : c;
  }
  return out;
}

/** What two names are equal in: Windows drops trailing dots and spaces, and case doesn't matter. */
export function fold(name: string): string {
  return upper(name.replace(/[. ]+$/, ""));
}

/** A name as stored (trailing dots and spaces dropped), or the error code for it. */
export function checkName(
  name: string,
): string | { code: "EINVAL" | "ENAMETOOLONG" } {
  const n = name.replace(/[. ]+$/, "");
  if (n === "") return { code: "EINVAL" };
  if (n.length > 255) return { code: "ENAMETOOLONG" };
  for (let i = 0; i < n.length; i++) {
    const c = n.charCodeAt(i);
    // (U+FFFF is what fills a long name's last slot.)
    if (c < 0x20 || c === 0xffff || '"*/:<>?\\|'.includes(n[i]))
      return { code: "EINVAL" };
  }
  return n;
}

/** Characters an 8.3 name may have besides letters and digits. */
const SHORT_OK = "$%'-_@~`!(){}^#&";
const shortChar = (c: string): boolean =>
  (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || SHORT_OK.includes(c);

/** The 8.3 form of a name that is one already ("readme.txt": "README  TXT", lowercase bits), or is but for its case being mixed (it needs a long name too: `lfn`), or null. */
export function exact83(
  name: string,
): { short: string; nt: number; lfn: boolean } | null {
  const m = /^([^.]{1,8})(?:\.([^.]{1,3}))?$/.exec(name);
  if (m === null) return null;
  const base = m[1];
  const ext = m[2] ?? "";
  let nt = 0;
  let lfn = false;
  for (const [part, bit] of [
    [base, LOWER_BASE],
    [ext, LOWER_EXT],
  ] as const) {
    const up = upper(part);
    if (![...up].every(shortChar)) return null;
    if (part === up) continue;
    if (part !== part.toLowerCase()) lfn = true;
    nt |= bit;
  }
  return {
    short: upper(base).padEnd(8) + upper(ext).padEnd(3),
    nt: lfn ? 0 : nt,
    lfn,
  };
}

/**
 * An 8.3 alias for a long name, as Windows makes them: the basis name
 * (uppercased, spaces and leading dots dropped, other dots out of the
 * base, characters 8.3 can't have as "_"), then "~1".."~4", then two
 * characters, a hash and "~1".., until `taken` says no.
 */
export function makeShort(
  name: string,
  taken: (short: string) => boolean,
): string {
  const map = (s: string): string =>
    [...upper(s)].map((c) => (shortChar(c) ? c : "_")).join("");
  const s = name.replace(/ /g, "").replace(/^\.+/, "");
  const dot = s.lastIndexOf(".");
  let base = map((dot > 0 ? s.slice(0, dot) : s).replace(/\./g, "")) || "_";
  const ext = map(dot > 0 ? s.slice(dot + 1) : "").slice(0, 3);
  base = base.slice(0, 8);
  const with_ = (b: string, tail: string): string =>
    (b.slice(0, 8 - tail.length) + tail).padEnd(8) + ext.padEnd(3);
  for (let n = 1; n <= 4; n++) {
    const c = with_(base, `~${n}`);
    if (!taken(c)) return c;
  }
  let h = 0;
  for (let i = 0; i < name.length; i++)
    h = (h * 37 + name.charCodeAt(i)) & 0xffff;
  const hashed =
    base.slice(0, 2) + h.toString(16).toUpperCase().padStart(4, "0");
  for (let n = 1; n < 1000000; n++) {
    const c = with_(hashed, `~${n}`);
    if (!taken(c)) return c;
  }
  throw new Error("no 8.3 name left");
}

/** The slots for `name` with 8.3 name `short`: long name slots (last part first) unless `lfn` is false, then the 8.3 entry (`entry`'s fields, the name put in). */
export function nameSlots(
  name: string,
  short: string,
  nt: number,
  lfn: boolean,
  entry: Uint8Array,
): Uint8Array {
  const n11 = new Uint8Array(11);
  for (let i = 0; i < 11; i++) n11[i] = short.charCodeAt(i);
  if (n11[0] === 0xe5) n11[0] = 0x05;
  const count = lfn ? Math.ceil(name.length / 13) : 0;
  const out = new Uint8Array((count + 1) * ENTRY);
  const sum = checksum(n11);
  for (let k = count; k >= 1; k--) {
    const at = (count - k) * ENTRY;
    out[at] = k | (k === count ? 0x40 : 0);
    out[at + 11] = ATTR_LFN;
    out[at + 13] = sum;
    LFN_UNITS.forEach((o, j) => {
      const i = (k - 1) * 13 + j;
      put16(
        out,
        at + o,
        i < name.length ? name.charCodeAt(i) : i === name.length ? 0 : 0xffff,
      );
    });
  }
  const at = count * ENTRY;
  out.set(entry.subarray(0, ENTRY), at);
  out.set(n11, at);
  out[at + 12] = (out[at + 12] & ~(LOWER_BASE | LOWER_EXT)) | (lfn ? 0 : nt);
  return out;
}

// ---------------------------------------------------------------- times

// FAT keeps local time (the desktop's clock is local time, as the RTC
// keeps it): dates from 1980 to 2107, times to 2 s, creation to 10 ms.

function daysFromCivil(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

const FAT_EPOCH = daysFromCivil(1980, 1, 1) * 86400000;
const FAT_END = daysFromCivil(2108, 1, 1) * 86400000 - 1000;

/** Milliseconds as FAT's date, time and hundredths (0-199: 10 ms units past the 2 s). */
export function toFat(ms: number): {
  date: number;
  time: number;
  tenth: number;
} {
  const t = Math.min(Math.max(ms, FAT_EPOCH), FAT_END);
  const c = civil(t);
  return {
    date: ((c.year - 1980) << 9) | (c.month << 5) | c.day,
    time: (c.h << 11) | (c.m << 5) | (c.s >> 1),
    tenth: Math.floor((t % 2000) / 10),
  };
}

/** FAT's date and time as milliseconds (date 0, of what has none: the first day there is). */
export function fromFat(date: number, time: number, tenth = 0): number {
  if (date === 0) return FAT_EPOCH;
  const days = daysFromCivil(
    (date >> 9) + 1980,
    (date >> 5) & 15 || 1,
    date & 31 || 1,
  );
  return (
    days * 86400000 +
    ((time >> 11) * 3600 + ((time >> 5) & 63) * 60 + (time & 31) * 2) * 1000 +
    Math.min(tenth, 199) * 10
  );
}

/** A time as it's kept: to 2 s (when something was changed), or only its day (when it was read). */
export function kept(ms: number, day = false): number {
  const f = toFat(ms);
  return fromFat(f.date, day ? 0 : f.time);
}

/** A volume's ID, for a new filesystem: at random, as it names it (FATID=). */
export function newSerial(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0];
}
