// EDID (VESA's Extended Display Identification Data, 1.3 and 1.4): what a
// monitor says of itself, in a 128-byte block and extension blocks after
// it, that a display adapter reads from it (DDC) or, in a virtual
// machine, the host makes up (virtio-gpu's GET_EDID, the Bochs display's
// BAR 2), or the firmware read at boot (fbEdid). What's taken from it:
// who made it and its name, its size, the mode it prefers (its first
// detailed timing: its native one) and the others it lists (the
// established and standard timings, and the other detailed ones), as
// sizes; and from CTA-861 extensions (a TV's, an HDMI monitor's), their
// detailed timings and the sizes of the video formats they list by code
// (VICs). What's timed whole (the detailed timings) is kept so, too, for a
// driver that times the picture itself (drivers/arc), and of the rest what
// they're called (size and refresh rate, or code). Other kinds of extension block are skipped.
//
// A display adapter's driver reads it, gives it to ../../display with the
// adapter (`monitor`), and puts the monitor in the tree under the adapter
// (addMonitor), where Devices lists it under Monitors.
import { Device, addDevice } from "@/hw/device";

/** A mode as a display's own registers want it (a detailed timing descriptor's), in pixels and lines from the picture's first. */
export type Timing = {
  /** Pixels a second, in thousands. */
  clock: number;
  width: number;
  hsyncStart: number;
  hsyncEnd: number;
  htotal: number;
  height: number;
  vsyncStart: number;
  vsyncEnd: number;
  vtotal: number;
  hsyncPositive: boolean;
  vsyncPositive: boolean;
};

/** A monitor, as its EDID describes it. */
export type Monitor = {
  /** Its name (the monitor name descriptor: "QEMU Monitor"), or null if it gives none. */
  name: string | null;
  /** Who made it: a PNP ID, three letters ("RHT"). */
  manufacturer: string;
  product: number;
  /** Its serial number, the descriptor's if it has one, else the number's (null if 0). */
  serial: string | null;
  /** The year it was made (or the model's, for EDID 1.4's model years). */
  year: number;
  /** Its picture's size, in millimeters (0 if it doesn't say: a projector). */
  widthMm: number;
  heightMm: number;
  /** Its native mode, if it says. */
  preferred: { width: number; height: number } | null;
  /** The sizes it lists, the preferred one first. */
  sizes: { width: number; height: number }[];
  /** The modes it gives whole, in its order, interlaced ones not (for drivers/arc, which sets modes itself). */
  timings?: Timing[];
  /** The modes it only names, by size and pictures a second (the established and standard timings), as VESA or whoever timed them. */
  named?: { width: number; height: number; rate: number }[];
  /** CTA-861's video formats it lists, by their codes, in its order. */
  vics?: number[];
  /** The most it takes by HDMI, in thousands of pixels a second (of 8 bits a color), if it says. */
  maxClock?: number;
  /** Whether it speaks HDMI (a data block of HDMI's), not only DVI (the same). */
  hdmi?: boolean;
  /** Whether it heeds what it's told of RGB's range, 0 to 255 or 16 to 235 (CTA-861's video capabilities; the same). */
  selectableRange?: boolean;
};

const HEADER = [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00];
const BLOCK = 128;
/** CTA-861's extension block, and its data blocks' tag for video. */
const CTA = 0x02;
const VIDEO_DATA = 2;
/** Its others': a vendor's, by its IEEE number (HDMI's here), and those with a second tag, of which video capabilities are 0. */
const VENDOR_DATA = 3;
const HDMI_OUI = 0x000c03;
/** HDMI Forum's, for what HDMI 2.0 added. */
const FORUM_OUI = 0xc45dd8;
const EXTENDED_DATA = 7;
const VIDEO_CAPABILITY = 0;

/**
 * CTA-861's video formats by code (VIC), as ranges [first, last, width,
 * height]: a frame's pixels (interlaced ones' too). Those that repeat
 * pixels (720 or 1440 drawn as 1440 or 2880) aren't sizes a desktop would
 * take, and aren't listed.
 */
const VICS: [number, number, number, number][] = [
  [1, 1, 640, 480],
  [2, 3, 720, 480],
  [4, 4, 1280, 720],
  [5, 5, 1920, 1080],
  [14, 15, 1440, 480],
  [16, 16, 1920, 1080],
  [17, 18, 720, 576],
  [19, 19, 1280, 720],
  [20, 20, 1920, 1080],
  [29, 30, 1440, 576],
  [31, 34, 1920, 1080],
  [39, 40, 1920, 1080],
  [41, 41, 1280, 720],
  [42, 43, 720, 576],
  [46, 46, 1920, 1080],
  [47, 47, 1280, 720],
  [48, 49, 720, 480],
  [52, 53, 720, 576],
  [56, 57, 720, 480],
  [60, 62, 1280, 720],
  [63, 64, 1920, 1080],
  [65, 71, 1280, 720],
  [72, 78, 1920, 1080],
  [79, 85, 1680, 720],
  [86, 92, 2560, 1080],
  [93, 97, 3840, 2160],
  [98, 102, 4096, 2160],
  [103, 107, 3840, 2160],
  [108, 109, 1280, 720],
  [110, 110, 1680, 720],
  [111, 112, 1920, 1080],
  [113, 113, 2560, 1080],
  [114, 114, 3840, 2160],
  [115, 115, 4096, 2160],
  [116, 120, 3840, 2160],
  [121, 127, 5120, 2160],
  [193, 193, 5120, 2160],
  [194, 209, 7680, 4320],
  [210, 217, 10240, 4320],
  [218, 219, 4096, 2160],
];

/** A detailed timing descriptor's size (a frame's lines, where it's interlaced), or null if `d` is another kind of descriptor. */
function detailed(d: Uint8Array): { width: number; height: number } | null {
  if (d[0] === 0 && d[1] === 0) return null;
  const w = d[2] | ((d[4] & 0xf0) << 4);
  const h = d[5] | ((d[7] & 0xf0) << 4);
  return { width: w, height: d[17] & 0x80 ? h * 2 : h };
}

/** A detailed timing descriptor's timing, whole; null if `d` is another kind, interlaced, in stereo, or makes no sense. */
function wholeTiming(d: Uint8Array): Timing | null {
  const clock = (d[0] | (d[1] << 8)) * 10;
  if (clock === 0 || (d[17] & 0x80) !== 0 || (d[17] & 0x60) !== 0) return null;
  const width = d[2] | ((d[4] & 0xf0) << 4);
  const hblank = d[3] | ((d[4] & 0x0f) << 8);
  const height = d[5] | ((d[7] & 0xf0) << 4);
  const vblank = d[6] | ((d[7] & 0x0f) << 8);
  const hsyncStart = width + (d[8] | ((d[11] & 0xc0) << 2));
  const hsyncEnd = hsyncStart + (d[9] | ((d[11] & 0x30) << 4));
  const vsyncStart = height + ((d[10] >> 4) | ((d[11] & 0x0c) << 2));
  const vsyncEnd = vsyncStart + ((d[10] & 0x0f) | ((d[11] & 0x03) << 4));
  const [htotal, vtotal] = [width + hblank, height + vblank];
  if (
    width === 0 ||
    height === 0 ||
    hsyncEnd === hsyncStart ||
    vsyncEnd === vsyncStart ||
    hsyncEnd > htotal ||
    vsyncEnd > vtotal
  )
    return null;
  return {
    clock,
    width,
    hsyncStart,
    hsyncEnd,
    htotal,
    height,
    vsyncStart,
    vsyncEnd,
    vtotal,
    hsyncPositive: (d[17] & 0x02) !== 0,
    vsyncPositive: (d[17] & 0x04) !== 0,
  };
}

/** The established timings (bytes 35-37), bit 7 of byte 35 first: size, and pictures a second (0: interlaced). */
const ESTABLISHED: [number, number, number][] = [
  [720, 400, 70],
  [720, 400, 88],
  [640, 480, 60],
  [640, 480, 67],
  [640, 480, 72],
  [640, 480, 75],
  [800, 600, 56],
  [800, 600, 60],
  [800, 600, 72],
  [800, 600, 75],
  [832, 624, 75],
  [1024, 768, 0],
  [1024, 768, 60],
  [1024, 768, 70],
  [1024, 768, 75],
  [1280, 1024, 75],
  [1152, 870, 75],
];

/** The EDID in `b` (block 0, and the extensions that are there whole and check), parsed; null if it isn't one (no header, a bad checksum, too short). */
export function parseEdid(b: Uint8Array): Monitor | null {
  if (b.length < BLOCK) return null;
  for (let i = 0; i < HEADER.length; i++) if (b[i] !== HEADER[i]) return null;
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += b[i];
  if ((sum & 0xff) !== 0) return null;

  const id = (b[8] << 8) | b[9];
  const letter = (v: number): string => String.fromCharCode(64 + (v & 0x1f));
  const manufacturer = letter(id >> 10) + letter(id >> 5) + letter(id);
  const product = b[10] | (b[11] << 8);
  const number = (b[12] | (b[13] << 8) | (b[14] << 16) | (b[15] << 24)) >>> 0;
  // Before 1.3, a standard timing's aspect ratio 0 was 1:1; since, 16:10.
  const since13 = b[18] > 1 || b[19] >= 3;

  const sizes: { width: number; height: number }[] = [];
  const add = (width: number, height: number): void => {
    if (width <= 0 || height <= 0) return;
    if (!sizes.some((s) => s.width === width && s.height === height))
      sizes.push({ width, height });
  };

  const timings: Timing[] = [];
  const keep = (d: Uint8Array): void => {
    const t = wholeTiming(d);
    if (t !== null) timings.push(t);
  };
  const named: { width: number; height: number; rate: number }[] = [];
  const vics: number[] = [];
  let maxClock: number | undefined;
  let hdmi = false;
  let selectableRange = false;

  // The descriptors: detailed timings, or (pixel clock 0) text and the like.
  let name: string | null = null;
  let serialText: string | null = null;
  let preferred: { width: number; height: number } | null = null;
  // Centimeters (in 1.4 one of them 0 is an aspect ratio instead, no size).
  let widthMm = b[21] !== 0 && b[22] !== 0 ? b[21] * 10 : 0;
  let heightMm = widthMm !== 0 ? b[22] * 10 : 0;
  for (let at = 54; at < 126; at += 18) {
    const d = b.subarray(at, at + 18);
    const t = detailed(d);
    if (t !== null) {
      if (preferred === null) {
        preferred = t;
        // Its image size, in millimeters, is finer than the centimeters above.
        const wm = d[12] | ((d[14] & 0xf0) << 4);
        const hm = d[13] | ((d[14] & 0x0f) << 8);
        if (wm > 0 && hm > 0 && wm < 4096 && hm < 4096) {
          widthMm = wm;
          heightMm = hm;
        }
      }
      add(t.width, t.height);
      keep(d);
      continue;
    }
    const text = (): string => {
      let s = "";
      for (let i = 5; i < 18 && d[i] !== 0x0a && d[i] !== 0; i++)
        s += String.fromCharCode(d[i]);
      return s.trim();
    };
    if (d[3] === 0xfc) name = (name ?? "") + text();
    else if (d[3] === 0xff) serialText = text();
  }
  for (let i = 0; i < ESTABLISHED.length; i++)
    if (b[35 + (i >> 3)] & (0x80 >> (i & 7))) {
      const [width, height, rate] = ESTABLISHED[i];
      add(width, height);
      if (rate !== 0) named.push({ width, height, rate });
    }

  // Standard timings: a width, and an aspect ratio.
  for (let at = 38; at < 54; at += 2) {
    const x = b[at];
    const y = b[at + 1];
    if ((x === 1 && y === 1) || x === 0) continue;
    const w = (x + 31) * 8;
    const aspect = y >> 6;
    const h =
      aspect === 0
        ? since13
          ? (w * 10) / 16
          : w
        : aspect === 1
          ? (w * 3) / 4
          : aspect === 2
            ? (w * 4) / 5
            : (w * 9) / 16;
    add(w, Math.round(h));
    const rate = (y & 0x3f) + 60;
    // (1366x768 can't be said: 1360 or 1368 across at 16:9 are taken for it, as Linux does.)
    named.push(
      aspect === 3 && (w === 1360 || w === 1368) && rate === 60
        ? { width: 1366, height: 768, rate }
        : { width: w, height: Math.round(h), rate },
    );
  }

  // Extension blocks (as many as block 0 says, and are there).
  const blocks = Math.min(b[126], Math.floor(b.length / BLOCK) - 1);
  for (let n = 1; n <= blocks; n++) {
    const e = b.subarray(n * BLOCK, (n + 1) * BLOCK);
    let esum = 0;
    for (let i = 0; i < BLOCK; i++) esum += e[i];
    if ((esum & 0xff) !== 0 || e[0] !== CTA || e[1] < 3) continue;
    // Data blocks from byte 4 to where the detailed timings start.
    const dtds = e[2];
    for (let at = 4; dtds > 4 && at < dtds && dtds <= 127;) {
      const tag = e[at] >> 5;
      const len = e[at] & 0x1f;
      if (tag === VIDEO_DATA)
        for (let i = at + 1; i <= at + len && i < dtds; i++) {
          // Codes 1-64 have a "native" bit (bit 7); others are whole.
          const v = e[i];
          const vic = v >= 129 && v <= 192 ? v & 0x7f : v;
          vics.push(vic);
          const r = VICS.find(([a, z]) => vic >= a && vic <= z);
          if (r !== undefined) add(r[2], r[3]);
        }
      const vendor =
        tag === VENDOR_DATA && len >= 5
          ? e[at + 1] | (e[at + 2] << 8) | (e[at + 3] << 16)
          : 0;
      if (vendor === HDMI_OUI) {
        hdmi = true;
        if (len >= 7 && e[at + 7] !== 0) maxClock ??= e[at + 7] * 5000;
      }
      if (vendor === FORUM_OUI && e[at + 5] !== 0) maxClock = e[at + 5] * 5000;
      if (tag === EXTENDED_DATA && len >= 2 && e[at + 1] === VIDEO_CAPABILITY)
        selectableRange = (e[at + 2] & 0x40) !== 0;
      at += 1 + len;
    }
    for (let at = dtds; dtds >= 4 && at + 18 <= 127; at += 18) {
      const t = detailed(e.subarray(at, at + 18));
      if (t === null) break;
      add(t.width, t.height);
      keep(e.subarray(at, at + 18));
    }
  }

  sizes.sort((a, c) =>
    preferred !== null &&
    a.width === preferred.width &&
    a.height === preferred.height
      ? -1
      : preferred !== null &&
          c.width === preferred.width &&
          c.height === preferred.height
        ? 1
        : a.width * a.height - c.width * c.height,
  );
  return {
    name: name !== null && name !== "" ? name : null,
    manufacturer,
    product,
    serial: serialText ?? (number !== 0 ? String(number) : null),
    year: 1990 + b[17],
    widthMm,
    heightMm,
    preferred,
    sizes,
    timings,
    named,
    vics,
    ...(maxClock === undefined ? {} : { maxClock }),
    hdmi,
    selectableRange,
  };
}

/** What Windows would call it: its name, or "Plug and Play Monitor". */
export function monitorName(m: Monitor | null): string {
  return m?.name ?? "Plug and Play Monitor";
}

/**
 * Puts monitor `m` in the tree under `adapter` (Devices lists it under
 * Monitors), as "Monitor" or "Monitor N" for scanout N's: the node.
 */
export function addMonitor(adapter: Device, m: Monitor, scanout = 0): Device {
  const node = new Device(
    "display",
    scanout === 0 ? "Monitor" : `Monitor ${scanout + 1}`,
    monitorName(m),
  );
  node.ids = [`monitor:${m.manufacturer}${hex4(m.product)}`];
  return addDevice(adapter, node);
}

const hex4 = (n: number): string =>
  n.toString(16).toUpperCase().padStart(4, "0");
