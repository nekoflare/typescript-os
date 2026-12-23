import { Boxes, fourcc, i32, u16, u32, u64 } from "./bytes.js";
import type { Entry } from "./codec.js";
import { Samples } from "./samples.js";
import type { Budget, Problems } from "./types.js";

/** Where a table's entries are in the bytes of `moov`, and how many there really are. */
class Table {
  at = 0;
  count = 0;
  /** The box is there, though it may have no entries. */
  there = false;

  set(
    at: number,
    end: number,
    claimed: number,
    bytes: number,
    name: string,
    problems: Problems,
  ): void {
    this.there = true;
    this.at = at;
    this.count = Math.min(claimed, Math.max(0, Math.floor((end - at) / bytes)));
    if (this.count < claimed) {
      problems.add(`${name} has fewer entries than it says`);
    }
  }
}

/** The boxes of a `stbl` that say where samples are and when. */
export class Tables {
  readonly times = new Table();
  readonly compositions = new Table();
  readonly runs = new Table();
  readonly sizes = new Table();
  readonly chunks = new Table();
  readonly syncs = new Table();
  readonly partialSyncs = new Table();
  readonly accessPoints = new Table();
  /** Bits of each entry of `sizes`: 4, 8, 16 or 32. */
  sizeBits = 32;
  /** The size all samples have, and how many there are of it; else 0. */
  size = 0;
  sizeCount = 0;
  wideChunks = false;
}

export function readTables(
  data: Uint8Array,
  at: number,
  end: number,
  problems: Problems,
): Tables {
  const tables = new Tables();
  const boxes = new Boxes(data, at, end);
  while (boxes.next()) {
    const type = boxes.type;
    const body = boxes.body;
    const stop = boxes.end;
    const count = stop - body >= 8 ? u32(data, body + 4) : 0;
    if (type === "stts") {
      tables.times.set(body + 8, stop, count, 8, type, problems);
    } else if (type === "ctts") {
      tables.compositions.set(body + 8, stop, count, 8, type, problems);
    } else if (type === "stsc") {
      tables.runs.set(body + 8, stop, count, 12, type, problems);
    } else if (type === "stss") {
      tables.syncs.set(body + 8, stop, count, 4, type, problems);
    } else if (type === "stps") {
      // QuickTime's: pictures one can start at, though what's shown before
      // them, after them in the file, can't be decoded then.
      tables.partialSyncs.set(body + 8, stop, count, 4, type, problems);
    } else if (type === "stco" || type === "co64") {
      tables.wideChunks = type === "co64";
      const bytes = tables.wideChunks ? 8 : 4;
      tables.chunks.set(body + 8, stop, count, bytes, type, problems);
    } else if (type === "stsz" && stop - body >= 12) {
      tables.size = count;
      if (count > 0) tables.sizeCount = u32(data, body + 8);
      else {
        const claimed = u32(data, body + 8);
        tables.sizeBits = 32;
        tables.sizes.set(body + 12, stop, claimed, 4, type, problems);
      }
    } else if (type === "stz2" && stop - body >= 12) {
      const bits = data[body + 7]!;
      if (bits !== 4 && bits !== 8 && bits !== 16) {
        problems.add("stz2 has sizes of a width there isn't");
        continue;
      }
      tables.size = 0;
      tables.sizeBits = bits;
      const claimed = u32(data, body + 8);
      tables.sizes.set(body + 12, stop, claimed, bits / 8, type, problems);
    } else if (type === "sbgp" && fourcc(data, body + 4) === "rap ") {
      // Samples of open groups of pictures one can start at.
      const skip = data[body]! === 1 ? 4 : 0;
      const groups = u32(data, body + 8 + skip);
      const first = body + 12 + skip;
      tables.accessPoints.set(first, stop, groups, 8, type, problems);
    }
  }
  if (boxes.damaged) problems.add("stbl has a box of a wrong size");
  return tables;
}

function fillSizes(
  sizes: Uint32Array,
  count: number,
  data: Uint8Array,
  at: number,
  bits: number,
): void {
  if (bits === 32) {
    for (let i = 0; i < count; i++) sizes[i] = u32(data, at + i * 4);
  } else if (bits === 16) {
    for (let i = 0; i < count; i++) sizes[i] = u16(data, at + i * 2);
  } else if (bits === 8) {
    for (let i = 0; i < count; i++) sizes[i] = data[at + i]!;
  } else {
    for (let i = 0; i < count; i++) {
      const two = data[at + (i >> 1)]!;
      sizes[i] = i & 1 ? two & 15 : two >> 4;
    }
  }
}

/** Decoding times and durations by `stts`; the last duration goes on if it ends early. */
function fillTimes(
  times: Float64Array,
  durations: Uint32Array,
  count: number,
  data: Uint8Array,
  at: number,
  runs: number,
  problems: Problems,
): void {
  let time = 0;
  let i = 0;
  let delta = 0;
  for (let run = 0; run < runs && i < count; run++) {
    const end = Math.min(count, i + u32(data, at + run * 8));
    delta = u32(data, at + run * 8 + 4);
    if (delta >= 0x80000000) {
      problems.add("stts has a duration below 0");
      delta = 0;
    }
    for (; i < end; i++) {
      times[i] = time;
      durations[i] = delta;
      time += delta;
    }
  }
  if (i < count) problems.add("stts has fewer samples than there are");
  for (; i < count; i++) {
    times[i] = time;
    durations[i] = delta;
    time += delta;
  }
}

function fillCompositions(
  offsets: Int32Array,
  count: number,
  data: Uint8Array,
  at: number,
  runs: number,
): void {
  let i = 0;
  for (let run = 0; run < runs && i < count; run++) {
    const end = Math.min(count, i + u32(data, at + run * 8));
    // Version 0 has them unsigned, but offsets below 0 are written so too,
    // and none is above 2^31.
    offsets.fill(i32(data, at + run * 8 + 4), i, end);
    i = end;
  }
}

function markSyncs(
  sync: Uint8Array,
  count: number,
  data: Uint8Array,
  at: number,
  entries: number,
): void {
  for (let i = 0; i < entries; i++) {
    const sample = u32(data, at + i * 4);
    if (sample >= 1 && sample <= count) sync[sample - 1] = 1;
  }
}

function markGroups(
  sync: Uint8Array,
  count: number,
  data: Uint8Array,
  at: number,
  runs: number,
): void {
  let i = 0;
  for (let run = 0; run < runs && i < count; run++) {
    const end = Math.min(count, i + u32(data, at + run * 8));
    if (u32(data, at + run * 8 + 4) !== 0) sync.fill(1, i, end);
    i = end;
  }
}

/** Goes through the chunks: where each is, and how many samples `stsc` gives it. */
class Chunks {
  offset = 0;
  samples = 0;
  description = 0;
  private chunk = 0;
  private run = 0;

  constructor(
    private readonly data: Uint8Array,
    private readonly tables: Tables,
  ) {}

  next(): boolean {
    const { chunks, runs, wideChunks } = this.tables;
    if (this.chunk >= chunks.count) return false;
    const data = this.data;
    this.offset = wideChunks
      ? u64(data, chunks.at + this.chunk * 8)
      : u32(data, chunks.at + this.chunk * 4);
    this.chunk++;
    while (this.run < runs.count) {
      const at = runs.at + this.run * 12;
      if (u32(data, at) > this.chunk) break;
      this.samples = u32(data, at + 4);
      this.description = Math.max(1, u32(data, at + 8)) - 1;
      this.run++;
    }
    return true;
  }
}

const TOO_MANY = "there are more samples than are read";

/** Audio that isn't cut into samples is given in blocks of so many frames. */
const BLOCK = 1024;

/**
 * Audio of which every frame is a sample, a few bytes long (PCM, and
 * QuickTime's old codecs): blocks of it are the samples here, since there'd
 * be as many as there are bytes else.
 */
function layOutBlocks(
  data: Uint8Array,
  tables: Tables,
  entry: Entry,
  fileSize: number,
  samples: Samples,
  problems: Problems,
): void {
  // Of packets, which have so many frames in so many bytes.
  const described = entry.packetFrames > 0 && entry.packetBytes > 0;
  const frames = described ? entry.packetFrames : 1;
  // (Some old files say 1 for the size of a sample whatever a frame's is.)
  const bytes = described
    ? entry.packetBytes
    : Math.max(tables.size, entry.frameBytes);
  const packets = Math.max(1, Math.floor(BLOCK / frames));
  const most = Math.ceil(fileSize / bytes) * frames;
  const total = Math.min(tables.sizeCount, most);
  const chunks = new Chunks(data, tables);
  let time = 0;
  while (time < total && chunks.next()) {
    let at = chunks.offset;
    let left = Math.min(chunks.samples, total - time);
    while (left > 0) {
      const long = Math.min(left, packets * frames);
      const size = Math.ceil(long / frames) * bytes;
      if (size > 0xffffffff) return;
      if (samples.budget.take(1) === 0) {
        problems.add(TOO_MANY);
        return;
      }
      const i = samples.count;
      samples.reserve(i + 1);
      samples.offsets[i] = at;
      samples.sizes[i] = size;
      samples.decodeTimes[i] = time;
      samples.durations[i] = long;
      samples.sync[i] = 1;
      if (samples.descriptions.length > 0) {
        samples.descriptions[i] = chunks.description;
      }
      samples.count++;
      at += size;
      time += long;
      left -= long;
    }
  }
}

/** Whether each sample lasts one tick, as audio's do of which every frame is one. */
function allLastOne(data: Uint8Array, times: Table): boolean {
  for (let i = 0; i < times.count; i++) {
    if (u32(data, times.at + i * 8 + 4) !== 1) return false;
  }
  return times.count > 0;
}

/** Make the samples of what the tables say. */
export function layOut(
  data: Uint8Array,
  tables: Tables,
  entries: Entry[],
  audio: boolean,
  fileSize: number,
  budget: Budget,
  problems: Problems,
): Samples {
  const samples = new Samples(entries.length > 1, budget);
  const constant = tables.size;
  const times = tables.times;
  if (audio && constant > 0 && entries.length > 0 && allLastOne(data, times)) {
    layOutBlocks(data, tables, entries[0]!, fileSize, samples, problems);
    return samples;
  }

  // Samples of one size: no more than the file has room for.
  const claimed =
    constant > 0
      ? Math.min(tables.sizeCount, Math.ceil(fileSize / constant))
      : tables.sizes.count;
  if (constant > 0 && claimed < tables.sizeCount) {
    problems.add("a track has more samples than there can be");
  }
  // And no more than its chunks have, before there's memory for them.
  let inChunks = 0;
  const walk = new Chunks(data, tables);
  while (inChunks < claimed && walk.next()) inChunks += walk.samples;
  if (inChunks < claimed) {
    problems.add("a track's chunks have fewer samples than it");
  }
  const wanted = Math.min(claimed, inChunks);
  const count = budget.take(wanted);
  if (count < wanted) problems.add(TOO_MANY);
  if (count === 0) return samples;
  samples.reserve(count);
  if (constant > 0) samples.sizes.fill(constant, 0, count);
  else {
    fillSizes(samples.sizes, count, data, tables.sizes.at, tables.sizeBits);
  }
  const chunks = new Chunks(data, tables);
  const { offsets, sizes, descriptions } = samples;
  let i = 0;
  while (i < count && chunks.next()) {
    let at = chunks.offset;
    const end = Math.min(count, i + chunks.samples);
    if (descriptions.length > 0) descriptions.fill(chunks.description, i, end);
    for (; i < end; i++) {
      offsets[i] = at;
      at += sizes[i]!;
    }
  }
  samples.count = i;

  fillTimes(
    samples.decodeTimes,
    samples.durations,
    i,
    data,
    times.at,
    times.count,
    problems,
  );
  const compositions = tables.compositions;
  fillCompositions(
    samples.compositionOffsets,
    i,
    data,
    compositions.at,
    compositions.count,
  );
  const { syncs, partialSyncs, accessPoints } = tables;
  if (!syncs.there) samples.sync.fill(1, 0, i);
  else {
    markSyncs(samples.sync, i, data, syncs.at, syncs.count);
    markSyncs(samples.sync, i, data, partialSyncs.at, partialSyncs.count);
    markGroups(samples.sync, i, data, accessPoints.at, accessPoints.count);
  }
  return samples;
}
