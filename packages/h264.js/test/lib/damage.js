// Damaged streams: the same damage for the same number.

import { random } from "./random.js";

/** What's done to a stream's frames (Uint8Arrays), by a name. */
export const KINDS = {
  /** Some bits are others. */
  bits(samples, below) {
    const some = 1 + below(12);
    for (let i = 0; i < some; i++) {
      const s = samples[below(samples.length)];
      if (s.length > 0) s[below(s.length)] ^= 1 << below(8);
    }
    return samples;
  },
  /** Bits in the first bytes of units, where headers are. */
  headers(samples, below) {
    const some = 1 + below(4);
    for (let i = 0; i < some; i++) {
      const s = samples[below(samples.length)];
      const at = 4 + below(20);
      if (at < s.length) s[at] ^= 1 << below(8);
    }
    return samples;
  },
  /** Some bytes are nonsense. */
  bytes(samples, below) {
    const s = samples[below(samples.length)];
    let at = below(s.length);
    for (let n = below(200); n > 0 && at < s.length; n--) s[at++] = below(256);
    return samples;
  },
  /** Frames end early. */
  short(samples, below) {
    const some = 1 + below(3);
    for (let i = 0; i < some; i++) {
      const k = below(samples.length);
      samples[k] = samples[k].slice(0, below(samples[k].length + 1));
    }
    return samples;
  },
  /** Frames are missing (never the first, which has the parameter sets). */
  missing(samples, below) {
    return samples.filter((_, i) => i === 0 || below(4) !== 0);
  },
  /** Frames are out of their order. */
  swapped(samples, below) {
    for (let i = 0; i < 3; i++) {
      const a = below(samples.length);
      const b = below(samples.length);
      [samples[a], samples[b]] = [samples[b], samples[a]];
    }
    return samples;
  },
  /** It starts in the middle: the parameter sets, then references that aren't there. */
  midway(samples, below) {
    const first = samples[0];
    // Up to the first slice's start code.
    let end = 0;
    for (let i = 0; i + 3 < first.length && end === 0; i++)
      if (
        first[i] === 0 &&
        first[i + 1] === 0 &&
        first[i + 2] === 1 &&
        [1, 5].includes(first[i + 3] & 31)
      )
        end = i;
    const from = 1 + below(samples.length - 1);
    return [first.slice(0, end), ...samples.slice(from)];
  },
};

/** `samples` damaged in the way `kind`, by the number `seed`; copies. */
export function damaged(samples, kind, seed) {
  const copies = samples.map((s) => Uint8Array.from(s));
  return KINDS[kind](copies, random(seed));
}
