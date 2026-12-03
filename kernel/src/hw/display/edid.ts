// EDID (VESA's Extended Display Identification Data, 1.3 and 1.4): what a
// monitor says of itself, in a 128-byte block (and extensions, not read
// here) that a display adapter reads from it (DDC) or, in a virtual
// machine, the host makes up: virtio-gpu's GET_EDID, the Bochs display's
// BAR 2. What's taken from it: who made it and its name, its size, the
// mode it prefers (its first detailed timing: its native one) and the
// others it lists (the established and standard timings, and the other
// detailed ones), as sizes; refresh rates aren't kept, as nothing here
// sets one.
//
// A display adapter's driver reads it, gives it to ../../display with the
// adapter (`monitor`), and puts the monitor in the tree under the adapter
// (addMonitor), where Devices lists it under Monitors.
import { Device, addDevice } from "@/hw/device";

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
};

const HEADER = [0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00];
const BLOCK = 128;

/** The established timings (bytes 35-37), bit 7 of byte 35 first. */
const ESTABLISHED: [number, number][] = [
  [720, 400],
  [720, 400],
  [640, 480],
  [640, 480],
  [640, 480],
  [640, 480],
  [800, 600],
  [800, 600],
  [800, 600],
  [800, 600],
  [832, 624],
  [1024, 768], // (interlaced)
  [1024, 768],
  [1024, 768],
  [1024, 768],
  [1280, 1024],
  [1152, 870],
];

/** EDID block 0 in `b`, parsed; null if it isn't one (no header, a bad checksum, too short). */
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

  // The descriptors: detailed timings, or (pixel clock 0) text and the like.
  let name: string | null = null;
  let serialText: string | null = null;
  let preferred: { width: number; height: number } | null = null;
  // Centimeters (in 1.4 one of them 0 is an aspect ratio instead, no size).
  let widthMm = b[21] !== 0 && b[22] !== 0 ? b[21] * 10 : 0;
  let heightMm = widthMm !== 0 ? b[22] * 10 : 0;
  for (let at = 54; at < 126; at += 18) {
    const d = b.subarray(at, at + 18);
    if (d[0] !== 0 || d[1] !== 0) {
      const w = d[2] | ((d[4] & 0xf0) << 4);
      const h = d[5] | ((d[7] & 0xf0) << 4);
      // Interlaced timings give a field's lines: a frame has twice.
      const lines = d[17] & 0x80 ? h * 2 : h;
      if (preferred === null) {
        preferred = { width: w, height: lines };
        // Its image size, in millimeters, is finer than the centimeters above.
        const wm = d[12] | ((d[14] & 0xf0) << 4);
        const hm = d[13] | ((d[14] & 0x0f) << 8);
        if (wm > 0 && hm > 0 && wm < 4096 && hm < 4096) {
          widthMm = wm;
          heightMm = hm;
        }
      }
      add(w, lines);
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
    if (b[35 + (i >> 3)] & (0x80 >> (i & 7)))
      add(ESTABLISHED[i][0], ESTABLISHED[i][1]);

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
