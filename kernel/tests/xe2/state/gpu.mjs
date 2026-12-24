// A GPU for the tests of the state, as its driver's client has it
// (src/gpu/native/client.ts), with nothing behind it: it has memory, address
// spaces and a table of what's bound in them, does copies, and shows batches
// to whoever asks (`onBatch`), without drawing anything. What it's asked for
// that the driver would refuse, or that comes too early, throws or is told.
// Copies go by the driver's own commands (drivers/arc/copy.ts), with all it
// can't put into one.
import { load } from "../load.mjs";

const { partsOf, rowCommands } = await load(
  `export { partsOf, rowCommands } from "../drivers/arc/copy";`,
);
export const PAGE = 4096;

/** The hardware's table as GuC has it, of an Arc B580 (its debugfs' hwconfig). */
const TABLE = [
  [1, 5],
  [70, 20],
  [71, 8],
  [4, 2],
  [63, 1],
  [64, 768],
  [15, 8],
  [16, 546],
  [17, 312],
  [18, 336],
  [19, 546],
  [21, 96],
  [23, 1],
  [24, 2],
  [68, 768],
  [29, 64],
  [30, 5888],
  [34, 1548],
  [35, 2],
  [36, 1952],
  [37, 50],
  [38, 4480],
  [39, 32768],
  [41, 8192],
  [42, 64],
  [44, 192],
  [45, 324],
  [47, 127],
];
export const FACTS = {
  device: 0xe20b,
  revision: 0,
  subsystem: [0x1849, 0x6020],
  gmdid: (20 << 22) | (1 << 14) | 4,
  pci: "0000:0c:00.0",
  clockHz: 19200000,
  vram: { total: 2 ** 33, visible: 2 ** 33 },
  engines: [
    { kind: 0, instance: 0 },
    { kind: 1, instance: 0 },
    { kind: 4, instance: 0 },
  ],
  topology: {
    geometry: Uint32Array.of(0xf0fff, 0, 0),
    compute: Uint32Array.of(0xf0fff, 0, 0),
    eus: 0xff,
    nodes: 0x2f,
    banks: 0xf,
  },
  table: new Uint8Array(
    Uint32Array.from(TABLE.flatMap(([key, value]) => [key, 1, value])).buffer,
  ),
  submission: [1, 38, 1],
};

export class Gpu {
  facts = FACTS;
  lost = null;
  onLost = () => {};
  onBanned = () => {};
  /** Batches, as they're run: may be asynchronous. */
  onBatch = () => {};
  /** Its own faults, and the device's. */
  faults = [];
  /** By number: { bytes, where }. */
  buffers = new Map();
  /** What's bound: by address, { size, buffer, offset, pat, write }. */
  bound = new Map();
  #last = 0;
  #token = 0;
  #done = new Map();
  /** How long things take, in turns of the event loop. */
  constructor(late = () => 1) {
    this.late = late;
  }
  async #wait() {
    for (let n = this.late(); n > 0; n--)
      await new Promise((r) => setImmediate(r));
  }
  /** Does it after what it waits for. */
  #job(waits, what, done) {
    const n = ++this.#token;
    for (const w of waits)
      if (!this.#done.has(w)) throw new Error(`token ${w} is nobody's`);
    const came = Promise.all(waits.map((w) => this.#done.get(w))).then(
      async () => {
        await this.#wait();
        let error = this.lost;
        try {
          if (error === null) await what();
        } catch (e) {
          error = e.message;
          this.faults.push(e.stack);
        }
        done(error);
      },
    );
    this.#done.set(n, came);
    return n;
  }

  space() {
    return ++this.#last;
  }
  endSpace() {}
  async make(size, where) {
    if (!(size > 0 && size % PAGE === 0)) throw new RangeError(`${size} bytes`);
    const buffer = ++this.#last;
    await this.#wait();
    this.buffers.set(buffer, {
      bytes: Buffer.from(new ArrayBuffer(size)),
      where,
    });
    return { buffer, ranges: [{ phys: buffer * 2 ** 32, length: size }] };
  }
  adopt() {
    throw new Error("nobody adopts here");
  }
  free(buffer, done) {
    // (After all that was asked for before: a bind of it, too.)
    const unbind = () => {
      for (const [va, b] of this.bound)
        if (b.buffer === buffer) this.bound.delete(va);
      if (!this.buffers.delete(buffer))
        throw new Error("memory is freed twice");
    };
    this.#job([...this.#done.keys()], unbind, done);
  }
  queue(space, kind) {
    if (kind !== 0) throw new Error(`a queue of kind ${kind}`);
    return ++this.#last;
  }
  endQueue() {}
  bind(space, all, waits, done) {
    return this.#job(
      waits,
      () => {
        for (const { va, size, pat, write, what } of all) {
          if (va % PAGE !== 0 || size % PAGE !== 0)
            throw new Error(`a bind of ${size} at ${va}`);
          const b = this.buffers.get(what.buffer);
          if (what.offset + size > b.bytes.length)
            throw new Error("a bind beyond a buffer's end");
          // (Only this one sees what the CPU's caches have: cache.ts.)
          if (b.where === "system" && pat !== 1)
            throw new Error(`PAT ${pat} for the machine's memory`);
          for (const [at, o] of this.bound)
            if (at < va + size && va < at + o.size)
              throw new Error("a bind over another");
          this.bound.set(va, { size, ...what, pat, write });
        }
      },
      done,
    );
  }
  run(queue, batch, waits, done) {
    return this.#job(waits, () => this.onBatch(batch, this), done);
  }
  copy(from, to, r, waits, done) {
    return this.#job(
      waits,
      () => {
        const [a, b] = [from, to].map((n) => this.buffers.get(n));
        if (a === undefined || b === undefined)
          throw new Error("a copy of memory that's gone");
        if (r.pat === 12 && a.where !== "vram")
          throw new Error("only video memory is compressed");
        this.#rows(a.bytes, b.bytes, r);
      },
      done,
    );
  }
  /** As MEM_COPYs are carried out, which are given where both sides are. */
  #rows(from, to, r) {
    const piece = (b) => [{ at: 0, size: b.length, system: false }];
    const parts = partsOf(
      { pieces: piece(from), offset: r.offset, stride: r.stride },
      { pieces: piece(to), offset: r.toOffset, stride: r.toStride },
      r.width,
      r.height,
    );
    for (const p of parts) {
      const spans = p.sides.map((s) =>
        s.pieces.map(({ at, size }) => ({ va: at, size })),
      );
      for (const w of rowCommands(p, spans)) {
        // (By pages of 256 bytes, or by rows.)
        const pages = (w[0] & (1 << 19)) !== 0;
        const [width, height] = pages
          ? [(w[1] + 1) * 256, 1]
          : [w[1] + 1, w[2] + 1];
        const [i, o] = [w[5] + w[6] * 2 ** 32, w[7] + w[8] * 2 ** 32];
        for (let y = 0; y < height; y++) {
          const at = i + y * (w[3] + 1);
          from.copy(to, o + y * (w[4] + 1), at, at + width);
        }
      }
    }
  }
  flush() {}
  async used() {
    return 0;
  }
  close() {
    this.lost ??= "closed";
  }

  /** What's at an address, to the end of what's bound there; null: nothing. */
  at(address) {
    for (const [va, b] of this.bound)
      if (address >= va && address < va + b.size) {
        const from = b.offset + address - va;
        return this.buffers
          .get(b.buffer)
          .bytes.subarray(from, b.offset + b.size);
      }
    return null;
  }
  /** Memory as the CPU has it (device.ts' Reach). */
  reach = {
    mapped: 0,
    map: (ranges, size) => {
      const { bytes, where } = this.buffers.get(ranges[0].phys / 2 ** 32);
      if (where !== "system" || size !== bytes.length)
        throw new Error("that isn't mapped");
      this.reach.mapped++;
      return new Uint8Array(bytes.buffer, 0, size);
    },
    unmap: () => void this.reach.mapped--,
  };
  /** All that a batch may look at: pieces for Mesa's decoder, the batch first. (Not what's as big as pictures: that isn't decoded.) */
  pieces(batch) {
    const out = [[batch, this.at(batch)]];
    for (const [va, b] of this.bound)
      if (b.size <= 8 * 2 ** 20 && !(batch >= va && batch < va + b.size))
        out.push([va, this.at(va)]);
    // (Where the batch's states are, after it.)
    return out;
  }
}
