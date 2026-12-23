// The simulated card's monitor: its EDID, made here, and what answers on its
// DDC (I2C): 0x50 the EDID, 0x30 its segment, 0x54 SCDC (HDMI 2.0's
// scrambling, for more than 340 MHz).

/** Timings as detailed descriptors have them: [clock in kHz, h active, front, sync, back, v..., signs]. */
export const MODES = {
  "1920x1080": [148500, 1920, 88, 44, 148, 1080, 4, 5, 36, 1, 1],
  "1280x720": [74250, 1280, 110, 40, 220, 720, 5, 5, 20, 1, 1],
  "2560x1440": [241500, 2560, 48, 32, 80, 1440, 3, 5, 33, 1, 0],
  // One of our own for each of the faster rates.
  "1920x1080@85": [200380, 1920, 60, 40, 100, 1080, 3, 5, 24, 1, 0],
  "1920x1080@100": [237440, 1920, 60, 40, 100, 1080, 3, 5, 32, 1, 0],
  "3840x2160": [594000, 3840, 176, 88, 296, 2160, 8, 10, 72, 1, 1],
};
/** One of them as a timing's parts. */
export function timing(name) {
  const [clock, w, hf, hs, hb, h, vf, vs, vb, hp, vp] = MODES[name];
  return {
    clock,
    width: w,
    hsyncStart: w + hf,
    hsyncEnd: w + hf + hs,
    htotal: w + hf + hs + hb,
    height: h,
    vsyncStart: h + vf,
    vsyncEnd: h + vf + vs,
    vtotal: h + vf + vs + vb,
    hsyncPositive: hp === 1,
    vsyncPositive: vp === 1,
  };
}

function detailed(name) {
  const [clock, w, hf, hs, hb, h, vf, vs, vb, hp, vp] = MODES[name];
  const c = clock / 10;
  const hblank = hf + hs + hb;
  const vblank = vf + vs + vb;
  return [
    c & 0xff,
    c >> 8,
    w & 0xff,
    hblank & 0xff,
    ((w >> 8) << 4) | (hblank >> 8),
    h & 0xff,
    vblank & 0xff,
    ((h >> 8) << 4) | (vblank >> 8),
    hf & 0xff,
    hs & 0xff,
    ((vf & 15) << 4) | (vs & 15),
    ((hf >> 8) << 6) | ((hs >> 8) << 4) | ((vf >> 4) << 2) | (vs >> 4),
    0x58, // 600 x 340 mm
    0x54,
    0x21,
    0,
    0,
    0x18 | (vp ? 4 : 0) | (hp ? 2 : 0),
  ];
}
const text = (tag, s) => [
  0,
  0,
  0,
  tag,
  0,
  ...[...`${s}\n`.padEnd(13, " ")].map((c) => c.charCodeAt(0)),
];

const sum = (b) => {
  b[127] = 0;
  b[127] = (256 - (b.reduce((a, v) => a + v, 0) % 256)) % 256;
  return b;
};

/** 256 bytes: `modes` whole ones, the first the native one; `vics` and `standard` (two bytes each) others it names; `hdmi`: with HDMI's data block, `most` its fastest clock in MHz; `range`: RGB's can be chosen. */
export function edid({
  name = "SIM 27",
  modes = ["1920x1080", "1280x720", "2560x1440"],
  vics = [0x90, 0x04],
  standard = [],
  hdmi = true,
  most = 340,
  range = false,
} = {}) {
  const a = new Array(128).fill(0);
  a.splice(0, 8, 0, 255, 255, 255, 255, 255, 255, 0);
  // "SIM", product, serial, week 1 of 2024, EDID 1.3, digital, 60 x 34 cm.
  a.splice(
    8,
    17,
    0x4d,
    0x2d,
    0x34,
    0x12,
    1,
    0,
    0,
    0,
    1,
    34,
    1,
    3,
    0x80,
    60,
    34,
    120,
    0x0e,
  );
  a.splice(25, 10, 0xee, 0x91, 0xa3, 0x54, 0x4c, 0x99, 0x26, 0x0f, 0x50, 0x54);
  a.splice(35, 3, 0x21, 0x08, 0); // 640x480, 800x600, 1024x768
  a.fill(1, 38, 54);
  a.splice(38, standard.length, ...standard);
  a.splice(54, 18, ...detailed(modes[0]));
  a.splice(72, 18, ...(modes[1] ? detailed(modes[1]) : text(0x10, "")));
  a.splice(90, 18, ...text(0xfc, name));
  a.splice(
    108,
    18,
    0,
    0,
    0,
    0xfd,
    0,
    48,
    75,
    30,
    160,
    60,
    10,
    32,
    32,
    32,
    32,
    32,
    32,
  );
  a[126] = 1;
  const b = new Array(128).fill(0);
  // CTA-861: video formats, 16 (native) and 4 if nothing else is said; HDMI's block.
  const data = [0x40 + vics.length, ...vics];
  if (hdmi) data.push(0x67, 0x03, 0x0c, 0x00, 0x10, 0x00, 0x00, most / 5);
  if (range) data.push(0xe2, 0x00, 0x40);
  b.splice(0, 4, 2, 3, 4 + data.length, 0x40);
  b.splice(4, data.length, ...data);
  let at = 4 + data.length;
  for (const m of modes.slice(2)) {
    b.splice(at, 18, ...detailed(m));
    at += 18;
  }
  return Uint8Array.from([...sum(a.slice(0, 128)), ...sum(b.slice(0, 128))]);
}

/** What's on the other end of an I2C bus: start(addr, read) says whether anybody answers, then get() and put(v). */
export class Ddc {
  constructor(bytes) {
    this.edid = bytes;
    this.segment = 0;
    this.offset = 0;
    this.scdc = new Uint8Array(256);
    this.at = null;
    this.first = true;
  }
  start(addr, read) {
    if (addr !== 0x50 && addr !== 0x54 && !(addr === 0x30 && !read))
      return false;
    this.at = addr;
    this.first = !read;
    return true;
  }
  get() {
    if (this.at === 0x54) return this.scdc[this.offset++ & 0xff];
    // (Past its end a monitor's memory reads as ones.)
    return this.edid[this.segment * 256 + (this.offset++ & 0xff)] ?? 0xff;
  }
  put(v) {
    if (this.at === 0x30) this.segment = v;
    else if (this.first) this.offset = v;
    else if (this.at === 0x54) this.scdc[this.offset++ & 0xff] = v;
    else return false;
    this.first = false;
    return true;
  }
  stop() {
    this.at = null;
    this.segment = 0;
  }
}
