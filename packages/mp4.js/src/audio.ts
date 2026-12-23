import { Mp4Error } from "./types.js";

/** What an AudioSpecificConfig (ISO/IEC 14496-3, 1.6.2.1) says. */
export interface AudioConfig {
  /** The audio object type of what's coded: 2 is AAC LC. */
  objectType: number;
  /** Of what's coded, without SBR. */
  coreSampleRate: number;
  /** Of what comes out: twice the core's with SBR, usually. */
  sampleRate: number;
  /** Of what comes out; 0 if the stream itself says (channel configuration 0). */
  channels: number;
  /** Spectral band replication (HE-AAC), and parametric stereo (v2), as far as it's said here: a stream may have them without. */
  sbr: boolean;
  ps: boolean;
  /** Samples a frame has, for each channel, without SBR: 1024 or 960 for AAC, 512 or 480 for its low delay kinds (LD, ELD). 0 for object types it isn't known of here. */
  frameLength: number;
}

const RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025,
  8000, 7350,
];
const CHANNELS = [0, 1, 2, 3, 4, 5, 6, 8, 0, 0, 0, 7, 8, 24, 8];

class Bits {
  /** In bits. */
  at = 0;
  constructor(private readonly data: Uint8Array) {}

  left(): number {
    return this.data.length * 8 - this.at;
  }

  read(n: number): number {
    let value = 0;
    for (let i = 0; i < n; i++) {
      const byte = this.data[this.at >> 3]! | 0;
      value = value * 2 + ((byte >> (7 - (this.at & 7))) & 1);
      this.at++;
    }
    return value;
  }
}

function readObjectType(bits: Bits): number {
  const type = bits.read(5);
  return type === 31 ? 32 + bits.read(6) : type;
}

function readRate(bits: Bits): number {
  const index = bits.read(4);
  return index === 15 ? bits.read(24) : (RATES[index] ?? 0);
}

/** Read an AudioSpecificConfig: `codec.config` of a track of AAC ("mp4a.40..."). */
export function readAudioConfig(config: Uint8Array): AudioConfig {
  const bits = new Bits(config);
  let objectType = readObjectType(bits);
  const coreSampleRate = readRate(bits);
  const configuration = bits.read(4);
  let sampleRate = coreSampleRate;
  let sbr = false;
  let ps = false;
  if (objectType === 5 || objectType === 29) {
    sbr = true;
    ps = objectType === 29;
    sampleRate = readRate(bits);
    objectType = readObjectType(bits);
  }
  if (bits.left() < 0 || coreSampleRate === 0 || sampleRate === 0) {
    throw new Mp4Error("the AudioSpecificConfig is damaged");
  }
  // The error resilient kinds of those below, BSAC and LD; and ELD, whose
  // own configuration begins with the same flag.
  const resilient = objectType === 17 || (objectType >= 19 && objectType <= 23);
  const low = objectType === 23 || objectType === 39;
  let frameLength = 0;
  // GASpecificConfig: AAC's main, LC, SSR, LTP, scalable, and TwinVQ.
  const general =
    (objectType >= 1 && objectType <= 4) ||
    objectType === 6 ||
    objectType === 7;
  if (general || resilient || low) {
    const shorter = bits.left() > 0 && bits.read(1) === 1;
    if (low) frameLength = shorter ? 480 : 512;
    else frameLength = shorter ? 960 : 1024;
  }
  if (general && bits.left() > 0) {
    if (bits.read(1)) bits.read(14); // coreCoderDelay
    const extension = bits.read(1);
    // What else can be told after it was added later, behind a sync word,
    // for decoders that don't know it. After a program config element
    // (configuration 0) or an extension it isn't looked for.
    if (!sbr && !extension && configuration !== 0 && bits.left() >= 16) {
      if (bits.read(11) === 0x2b7 && readObjectType(bits) === 5) {
        if (bits.read(1)) {
          const rate = readRate(bits);
          if (bits.left() >= 0 && rate > 0) {
            sbr = true;
            sampleRate = rate;
            if (bits.left() >= 12 && bits.read(11) === 0x548) {
              ps = bits.read(1) === 1;
            }
          }
        }
      }
    }
  }
  let channels = CHANNELS[configuration] ?? 0;
  if (ps && channels === 1) channels = 2;
  return {
    objectType,
    coreSampleRate,
    sampleRate,
    channels,
    sbr,
    ps,
    frameLength,
  };
}
