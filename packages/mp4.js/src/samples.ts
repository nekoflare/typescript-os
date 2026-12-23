import { Limit } from "./types.js";
import type { Budget } from "./types.js";

/** A track's samples, as they're found. */
export class Samples {
  count = 0;
  offsets = new Float64Array(0);
  sizes = new Uint32Array(0);
  decodeTimes = new Float64Array(0);
  compositionOffsets = new Int32Array(0);
  durations = new Uint32Array(0);
  sync = new Uint8Array(0);
  /** Which sample entry each is coded by, from 0; not kept (empty) if there's only one. */
  descriptions = new Uint8Array(0);

  constructor(
    private readonly many: boolean,
    /** Where the room for samples is taken from, before they're added. */
    readonly budget: Budget,
  ) {}

  /** Make room for `count` in all. */
  reserve(count: number): void {
    const had = this.offsets.length;
    if (count <= had) return;
    const room = Math.min(
      Math.max(count, had * 2, 64),
      Math.max(count, Limit.SAMPLES),
    );
    const offsets = new Float64Array(room);
    offsets.set(this.offsets);
    this.offsets = offsets;
    const sizes = new Uint32Array(room);
    sizes.set(this.sizes);
    this.sizes = sizes;
    const decodeTimes = new Float64Array(room);
    decodeTimes.set(this.decodeTimes);
    this.decodeTimes = decodeTimes;
    const compositionOffsets = new Int32Array(room);
    compositionOffsets.set(this.compositionOffsets);
    this.compositionOffsets = compositionOffsets;
    const durations = new Uint32Array(room);
    durations.set(this.durations);
    this.durations = durations;
    const sync = new Uint8Array(room);
    sync.set(this.sync);
    this.sync = sync;
    if (this.many) {
      const descriptions = new Uint8Array(room);
      descriptions.set(this.descriptions);
      this.descriptions = descriptions;
    }
  }
}
