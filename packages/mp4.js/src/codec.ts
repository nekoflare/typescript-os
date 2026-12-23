import { readAudioConfig } from "./audio.js";
import { Boxes, u16, u32 } from "./bytes.js";
import type { Codec, Problems } from "./types.js";

/** What a sample entry says, for a track to take. */
export class Entry {
  codec: Codec = { format: "", name: "", config: new Uint8Array(0) };
  /** Which of `dref`'s entries says where the samples are; from 1. */
  dataReference = 1;
  /** Video: the coded size, and a pixel's shape (pasp). */
  width = 0;
  height = 0;
  pixelWidth = 1;
  pixelHeight = 1;
  /** Audio. */
  channels = 0;
  sampleRate = 0;
  /** QuickTime's description of audio that isn't cut into samples: so many frames of it are so many bytes. 0 if it isn't given. */
  packetFrames = 0;
  packetBytes = 0;
  /** Of audio that isn't compressed, or a byte a sample: how long a frame of it is, all channels. 0 of other audio. */
  frameBytes = 0;
}

/** Bytes of a sample of uncompressed audio, by what it's called; 0: as many as its description says. */
const PCM: Record<string, number> = {
  "raw ": 0,
  twos: 0,
  sowt: 0,
  lpcm: 0,
  ipcm: 0,
  fpcm: 0,
  in24: 3,
  in32: 4,
  fl32: 4,
  fl64: 8,
  ulaw: 1,
  alaw: 1,
};

/** Boxes that say how a codec is set up, by what they're of. */
const CONFIGS = [
  "avcC",
  "hvcC",
  "lvcC",
  "vvcC",
  "av1C",
  "vpcC",
  "esds",
  "dOps",
  "dfLa",
  "dac3",
  "dec3",
  "dac4",
  "alac",
  "mhaC",
  "pcmC",
  "glbl",
];

function hex(value: number, digits: number): string {
  return value.toString(16).padStart(digits, "0");
}

function decimal(value: number): string {
  return value.toString().padStart(2, "0");
}

/** HEVC's name (ISO/IEC 14496-15, annex E.3). */
function hevcName(format: string, c: Uint8Array): string {
  // The flags of what it's compatible with are named lowest bit first:
  // turned round, bytes and all.
  let compatible = 0;
  for (let i = 3; i >= 0; i--) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte |= ((c[2 + i]! >> b) & 1) << (7 - b);
    compatible = compatible * 256 + byte;
  }
  const space = ["", "A", "B", "C"][c[1]! >> 6]!;
  const tier = c[1]! & 0x20 ? "H" : "L";
  let name = `${format}.${space}${c[1]! & 31}.${compatible.toString(16)}.${tier}${c[12]!}`;
  let last = 11;
  while (last >= 6 && c[last] === 0) last--;
  for (let i = 6; i <= last; i++) name += `.${c[i]!.toString(16)}`;
  return name;
}

function nameOf(format: string, box: string, c: Uint8Array): string {
  if (box === "avcC" && c.length >= 4) {
    return `${format}.${hex(c[1]!, 2)}${hex(c[2]!, 2)}${hex(c[3]!, 2)}`;
  }
  if (box === "hvcC" && c.length >= 13) return hevcName(format, c);
  if (box === "av1C" && c.length >= 3) {
    const depth = c[2]! & 0x40 ? (c[2]! & 0x20 ? 12 : 10) : 8;
    const tier = c[2]! & 0x80 ? "H" : "M";
    return `${format}.${c[1]! >> 5}.${decimal(c[1]! & 31)}${tier}.${decimal(depth)}`;
  }
  if (box === "vpcC" && c.length >= 7) {
    return `${format}.${decimal(c[4]!)}.${decimal(c[5]!)}.${decimal(c[6]! >> 4)}`;
  }
  return format;
}

/** The descriptors of an esds (ISO/IEC 14496-1, 7.2.6), one after another. */
class Descriptors {
  tag = 0;
  body = 0;
  end = 0;
  constructor(
    private readonly data: Uint8Array,
    private at: number,
    private readonly stop: number,
  ) {}

  next(): boolean {
    if (this.at + 2 > this.stop) return false;
    this.tag = this.data[this.at++]!;
    let size = 0;
    for (let i = 0; i < 4 && this.at < this.stop; i++) {
      const byte = this.data[this.at++]!;
      size = size * 128 + (byte & 127);
      if (byte < 128) break;
    }
    this.body = this.at;
    this.end = Math.min(this.at + size, this.stop);
    this.at = this.end;
    return true;
  }
}

function readEsds(
  data: Uint8Array,
  at: number,
  end: number,
  entry: Entry,
  problems: Problems,
): void {
  const codec = entry.codec;
  const outer = new Descriptors(data, at + 4, end);
  while (outer.next()) {
    if (outer.tag !== 3) continue;
    // ES_Descriptor: an ID, and flags that say what else comes first.
    const flags = data[outer.body + 2]! | 0;
    let inside = outer.body + 3;
    if (flags & 0x80) inside += 2;
    if (flags & 0x40) inside += 1 + (data[inside]! | 0);
    if (flags & 0x20) inside += 2;
    const parts = new Descriptors(data, inside, outer.end);
    while (parts.next()) {
      if (parts.tag !== 4 || parts.end - parts.body < 13) continue;
      const type = data[parts.body]!;
      codec.name = `${codec.format}.${hex(type, 2).toUpperCase()}`;
      const special = new Descriptors(data, parts.body + 13, parts.end);
      while (special.next()) {
        if (special.tag !== 5) continue;
        codec.config = data.slice(special.body, special.end);
        break;
      }
      if (type !== 0x40 || codec.config.length < 2) return;
      let first = codec.config[0]! >> 3;
      if (first === 31) first = 32 + ((u16(codec.config, 0) >> 5) & 63);
      codec.name += `.${first}`;
      try {
        const audio = readAudioConfig(codec.config);
        entry.sampleRate = audio.sampleRate;
        if (audio.channels > 0) entry.channels = audio.channels;
      } catch {
        problems.add("an AudioSpecificConfig is damaged");
      }
      return;
    }
  }
}

/** The boxes in a sample entry, after its fields. */
function readExtensions(
  data: Uint8Array,
  at: number,
  end: number,
  entry: Entry,
  problems: Problems,
): void {
  const codec = entry.codec;
  const boxes = new Boxes(data, at, end);
  while (boxes.next()) {
    const type = boxes.type;
    if (type === "wave") {
      // QuickTime's: the codec's box is one further in.
      const inner = new Boxes(data, boxes.body, boxes.end);
      while (inner.next()) {
        if (codec.config.length > 0 || !CONFIGS.includes(inner.type)) continue;
        if (inner.type === "esds") {
          readEsds(data, inner.body, inner.end, entry, problems);
        } else codec.config = data.slice(inner.body, inner.end);
      }
    } else if (type === "pasp" && boxes.end - boxes.body >= 8) {
      const across = u32(data, boxes.body);
      const down = u32(data, boxes.body + 4);
      if (across > 0 && down > 0) {
        entry.pixelWidth = across;
        entry.pixelHeight = down;
      }
    } else if (type === "srat" && boxes.end - boxes.body >= 8) {
      entry.sampleRate = u32(data, boxes.body + 4);
    } else if (codec.config.length === 0 && CONFIGS.includes(type)) {
      if (type === "esds") {
        readEsds(data, boxes.body, boxes.end, entry, problems);
      } else {
        codec.config = data.slice(boxes.body, boxes.end);
        codec.name = nameOf(codec.format, type, codec.config);
      }
    }
  }
}

/** A double, as QuickTime has the sample rate of a description of version 2. */
function f64(data: Uint8Array, at: number): number {
  if (at + 8 > data.length) return 0;
  return new DataView(data.buffer, data.byteOffset + at, 8).getFloat64(0);
}

/** Read a sample entry, `at` its header, of a track with this handler; `version` is stsd's. */
export function readEntry(
  data: Uint8Array,
  type: string,
  at: number,
  end: number,
  handler: string,
  version: number,
  problems: Problems,
): Entry {
  const entry = new Entry();
  entry.codec.format = type;
  entry.codec.name = type;
  if (end - at >= 8) entry.dataReference = u16(data, at + 6);
  if (handler === "vide") {
    if (end - at < 78) {
      problems.add("a video sample entry is cut short");
      return entry;
    }
    entry.width = u16(data, at + 24);
    entry.height = u16(data, at + 26);
    readExtensions(data, at + 78, end, entry, problems);
  } else if (handler === "soun") {
    if (end - at < 28) {
      problems.add("an audio sample entry is cut short");
      return entry;
    }
    entry.channels = u16(data, at + 16);
    // (Of TrueHD, whose rates don't fit in 16 bits, it's a whole number.)
    const rate = u32(data, at + 24);
    entry.sampleRate = type === "mlpa" ? rate : rate / 65536;
    if (Object.hasOwn(PCM, type)) {
      const bytes = PCM[type] || Math.ceil(u16(data, at + 18) / 8);
      entry.frameBytes = bytes * entry.channels;
    }
    let boxes = at + 28;
    // QuickTime's versions of the description, which have more fields. ISO's
    // version 1 has none, and says it's meant by the version of stsd.
    const layout = version === 0 ? u16(data, at + 8) : 0;
    if (layout === 1 && end - at >= 44) {
      entry.packetFrames = u32(data, at + 28);
      entry.packetBytes = u32(data, at + 36);
      boxes = at + 44;
    } else if (layout === 2 && end - at >= 64) {
      const rate = f64(data, at + 32);
      entry.sampleRate = rate > 0 && rate < 1e9 ? rate : 0;
      entry.channels = u32(data, at + 40);
      entry.packetBytes = u32(data, at + 56);
      entry.packetFrames = u32(data, at + 60);
      boxes = at + 64;
    }
    readExtensions(data, boxes, end, entry, problems);
  }
  return entry;
}

/** The entries of a `stsd`. */
export function readEntries(
  data: Uint8Array,
  at: number,
  end: number,
  handler: string,
  most: number,
  problems: Problems,
): Entry[] {
  const entries: Entry[] = [];
  const boxes = new Boxes(data, at + 8, end);
  while (entries.length < most && boxes.next()) {
    entries.push(
      readEntry(
        data,
        boxes.type,
        boxes.body,
        boxes.end,
        handler,
        data[at]!,
        problems,
      ),
    );
  }
  return entries;
}

/** Whether each of `dref`'s entries has its data in another file. */
export function readReferences(
  data: Uint8Array,
  at: number,
  end: number,
  most: number,
): boolean[] {
  const elsewhere: boolean[] = [];
  const boxes = new Boxes(data, at + 8, end);
  while (elsewhere.length < most && boxes.next()) {
    // Only one that says where that is counts: the flag for "in this file"
    // is forgotten by some.
    elsewhere.push(
      (data[boxes.body + 3]! & 1) === 0 && boxes.end - boxes.body > 5,
    );
  }
  return elsewhere;
}
