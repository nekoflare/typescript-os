// How pictures lie in the GPU's memory, for the tests: where a texel is in
// tiles, by the hardware's own tables (as Mesa has them, isl.c, "BSpec 44635"
// and "58767"; golden.test.mjs holds this against Mesa's), what each picture's
// rows and addresses have to be multiples of, and the copy engine, which
// carries out batches of copies and refuses those that make no sense.
//
// Nothing of src/gfx/xe2/ is used: commands are read by their bits.

/** From the lowest bit of a byte's place in a tile on: of its bytes from the left (x), or its rows (y). */
const swizzle = (text) =>
  text
    .split(" ")
    .reverse()
    .map((s) => ({ x: s[0] === "U", bit: Number(s.slice(1)) }));
const LINE = "V1 V0 U3 U2 U1 U0";
const TILES = {
  TILE4: () => swizzle(`V4 V3 U6 V2 U5 U4 ${LINE}`),
  TILE64: (bytes) =>
    swizzle(
      bytes >= 8
        ? `V5 U9 U8 U7 V4 V3 U6 V2 U5 U4 ${LINE}`
        : bytes >= 2
          ? `V6 V5 U8 U7 V4 V3 U6 V2 U5 U4 ${LINE}`
          : `V7 V6 V5 U7 V4 V3 U6 V2 U5 U4 ${LINE}`,
    ),
};
/** A tile's bytes from left to right, its rows, and how its bytes are strewn; texels of so many bytes, one sample. */
function tileOf(tiling, bytes) {
  const swiz = TILES[tiling](bytes);
  const bits = swiz.filter((s) => s.x).length;
  return { swiz, w: 2 ** bits, h: 2 ** (swiz.length - bits) };
}

/** Where the bytes of a picture are, from its beginning: at(x in bytes, y) is across[x] + down[y]. */
export function placesOf({ tiling, pitch, bytes, width, height }) {
  const across = new Float64Array(width * bytes);
  const down = new Float64Array(height);
  if (tiling === "LINEAR") {
    for (let x = 0; x < across.length; x++) across[x] = x;
    for (let y = 0; y < height; y++) down[y] = y * pitch;
    return { across, down };
  }
  const { swiz, w, h } = tileOf(tiling, bytes);
  const within = (n, x) =>
    swiz.reduce(
      (all, s, i) => all + (s.x === x ? ((n >> s.bit) & 1) * 2 ** i : 0),
      0,
    );
  for (let x = 0; x < across.length; x++)
    across[x] = Math.floor(x / w) * w * h + within(x % w, true);
  for (let y = 0; y < height; y++)
    down[y] = Math.floor(y / h) * h * pitch + within(y % h, false);
  return { across, down };
}
/** A picture's rows without anything between them, out of memory that begins with it. */
export function rowsOf(memory, lay) {
  const { across, down } = placesOf(lay);
  const row = across.length;
  const out = new Uint8Array(row * lay.height);
  for (let y = 0; y < lay.height; y++)
    for (let x = 0; x < row; x++)
      out[y * row + x] = memory[across[x] + down[y]];
  return out;
}

/**
 * What a picture's memory is: { tiling, pitch, bytes (of a texel), width,
 * height, samples, layer (rows from one sample's to the next's), address,
 * between (depth: a pixel's samples are next to each other) }. Throws if the
 * hardware has none like that; gives how many bytes it takes.
 */
export function sizeOf(p) {
  const no = (why) => {
    throw new Error(
      `${why}: ${p.tiling} of ${p.width} by ${p.height}, ${p.pitch} bytes a row, ${p.layer} rows, at 0x${p.address.toString(16)}`,
    );
  };
  const inside = p.between && p.samples > 1 ? 2 : 1;
  const [w, h] = [p.width * inside, p.height * inside];
  const pictures = inside > 1 ? 1 : p.samples;
  if (p.pitch < w * p.bytes) no("rows that overlap");
  if (p.layer < h || p.layer % 4 !== 0) no("samples that overlap");
  if (p.samples > 1 && p.tiling !== "TILE64") no("samples in no such tiles");
  if (p.tiling === "LINEAR") {
    if (p.between) no("depth that's linear");
    // (The hardware takes texels' multiples; ours begin with lines of the caches.)
    if (p.pitch % 64 !== 0 || p.address % 64 !== 0) no("odd rows");
    return p.pitch * h;
  }
  const area = p.tiling === "TILE4" ? 4096 : 65536;
  if (p.address % area !== 0) no("tiles that begin nowhere");
  let tile;
  if (pictures === 1) tile = tileOf(p.tiling, p.bytes);
  else {
    // Four samples: a quarter of a tile's bytes each.
    const wide = { 1: 128, 2: 128, 4: 64, 8: 64, 16: 32 }[p.bytes] * p.bytes;
    tile = { w: wide, h: area / 4 / wide };
  }
  if (p.pitch % tile.w !== 0) no("rows that end in a tile");
  if (p.tiling === "TILE64" && p.layer % tile.h !== 0) no("half a tile's rows");
  return p.pitch * Math.ceil(h / tile.h) * tile.h * pictures;
}

/** Who says how what's in video memory lies: a picture has to be the same to everybody, and none be where another is. */
export class Lays {
  #all;
  constructor(all = []) {
    this.#all = new Map(all);
  }
  /** The same, for who may come to say what's wrong. */
  copy() {
    return new Lays(this.#all);
  }
  /** `p` as sizeOf has it. */
  say(p) {
    const size = sizeOf(p);
    const end = p.address + size;
    const what = `${p.tiling} ${p.pitch} ${p.layer} ${p.bytes} ${p.samples} ${p.width} ${p.height}`;
    for (const [address, o] of this.#all)
      if (
        address < end &&
        p.address < address + o.size &&
        !(address === p.address && o.what === what)
      )
        throw new Error(
          `what's at 0x${address.toString(16)} lies as ${o.what}, not as ${what} at 0x${p.address.toString(16)}`,
        );
    this.#all.set(p.address, { size, what, linear: p.tiling === "LINEAR" });
    return size;
  }
  /** Rows of bytes are written to it, or read. */
  rows(address, size) {
    for (const [at, o] of this.#all)
      if (at < address + size && address < at + o.size && !o.linear)
        throw new Error(
          `rows of bytes at 0x${address.toString(16)}, where a picture lies as ${o.what}`,
        );
  }
  /** Nothing's there any more. */
  forget(address, size) {
    for (const at of this.#all.keys())
      if (at >= address && at < address + size) this.#all.delete(at);
  }
}

const TILING = ["LINEAR", "XMAJOR", "TILE4", "TILE64"];
const BYTES = [1, 2, 4, 8, 12, 16];
const signed = (n) => (n << 16) >> 16;
const FENCES = 0x61090001;
const COPY = 0x50400014;
const FLUSH = 0x13000003;
const END = 0x05000000;

/** Whether a command is an XY_BLOCK_COPY_BLT, by its first word. */
export const isCopy = (head) => (head & ~(7 << 19)) >>> 0 === COPY;
/**
 * What one's words say: how many texels it copies, and from and to which
 * pictures: as sizeOf has them, that one's bytes (`size`), where in them, and
 * whether it's told that they're in video memory. Throws if it makes no sense.
 */
export function copyOf(words) {
  const w = (i) => words[i];
  if (words.length !== 22 || !isCopy(w(0))) throw new Error("no copy");
  const bytes = BYTES[(w(0) >>> 19) & 7];
  const [left, top] = [signed(w(2)), signed(w(2) >>> 16)];
  const [wide, high] = [signed(w(3)) - left, signed(w(3) >>> 16) - top];
  if (!(wide >= 1 && high >= 1)) throw new Error("a copy of nothing");
  const side = (what, pitch, x, y, address, more, size) => {
    const no = (why) => {
      throw new Error(`a copy's ${what}: ${why}`);
    };
    const tiling = TILING[w(pitch) >>> 30];
    if (tiling === "XMAJOR") no("X tiles");
    const p = {
      ...{ tiling, bytes, samples: 1, between: false, x, y },
      // (Of tiles it's in words.)
      pitch: ((w(pitch) & 0x3ffff) + 1) * (tiling === "LINEAR" ? 1 : 4),
      width: ((w(size) >>> 14) & 0x3fff) + 1,
      height: (w(size) & 0x3fff) + 1,
      layer: ((w(size + 1) >>> 4) & 0x7fff) * 4,
      address: w(address) + w(address + 1) * 2 ** 32,
      vram: w(more) >>> 31 === 0,
    };
    if (((w(pitch) >>> 24) & 0xf) !== 1) no("it's cached otherwise");
    if ((w(pitch) & 0x30fc0000) !== 0) no("it's encrypted");
    if (w(size) >>> 29 !== 1) no("it isn't 2D");
    if ((w(size + 1) & 0xffe0000f) !== 0) no("another layer or level");
    // (HALIGN_128, VALIGN_4, which nobody looks at with one level.)
    if (w(size + 2) !== 0x10b) no("another level's alignment");
    if ((w(more) & 0x7fffffff) !== 0) no("it begins elsewhere");
    if (x < 0 || y < 0 || x + wide > p.width || y + high > p.height)
      no(`${wide} by ${high} texels at ${x}, ${y} of ${p.width}`);
    return { ...p, size: sizeOf(p) };
  };
  const to = side("target", 1, left, top, 4, 6, 16);
  const from = side("source", 8, signed(w(7)), signed(w(7) >>> 16), 9, 11, 19);
  for (const i of [12, 13, 14, 15])
    if (w(i) !== 0) throw new Error("a copy of what's compressed");
  return { from, to, wide, high, bytes };
}
/** Does it, from one picture's memory to the other's. */
export function carry({ from, to, wide, high, bytes }, source, target) {
  const [a, z] = [placesOf(from), placesOf(to)];
  for (let r = 0; r < high; r++) {
    const [i, o] = [a.down[from.y + r], z.down[to.y + r]];
    for (let c = 0; c < wide * bytes; c++)
      target[o + z.across[to.x * bytes + c]] =
        source[i + a.across[from.x * bytes + c]];
  }
}

/** Carries out a batch of the copy engine's: how many copies it was. Throws at the first thing that's wrong. */
export function copies(gpu, batch) {
  const memory = gpu.at(batch);
  if (memory === null || batch % 8 !== 0)
    throw new Error(`no batch is at 0x${batch.toString(16)}`);
  // (What a batch that's refused says of the memory isn't so.)
  const lays = gpu.lays.copy();
  /** What was written since the last flush. */
  let written = [];
  let n = 0;
  for (let at = 0; ;) {
    const w = (i) => memory.readUInt32LE(at + i * 4);
    const address = () => w(1) + (w(2) & 0xffff) * 2 ** 32;
    const head = w(0);
    if (at === 0) {
      // (Where memory's fences are, as Mesa's drivers say it to each engine.)
      if (head !== FENCES || w(1) % 4096 !== 0 || gpu.at(address()) === null)
        throw new Error("nobody said where fences are");
      at += 3 * 4;
      continue;
    }
    if (head === END) break;
    if ((head & ~0xc000) >>> 0 === FLUSH) {
      // (Without something that's written after it, nobody knows when it's done.)
      const waits = (head & 0xc000) === 0x4000 && w(1) % 8 === 0;
      const to = gpu.at(address());
      if (!waits || to === null || to.length < 8)
        throw new Error("a flush that says nothing");
      written = [];
      at += 5 * 4;
      continue;
    }
    if (!isCopy(head)) throw new Error(`0x${head.toString(16)} is no copy`);
    const copy = copyOf(Array.from({ length: 22 }, (_, i) => w(i)));
    const { from, to, wide, high } = copy;
    const [source, target] = [from, to].map((p) => {
      const there = gpu.at(p.address);
      const no = (why) => {
        throw new Error(
          `a copy's picture at 0x${p.address.toString(16)}${why}`,
        );
      };
      if (there === null || there.length < p.size) no(" isn't all there");
      if ((gpu.where(p.address) === "vram") !== p.vram)
        no(" is in the other memory");
      if (p.vram) lays.say(p);
      // It's done with several at once: what one wrote isn't there for another.
      for (const o of written)
        if (
          p.address === o.address &&
          p.x < o.x + o.wide &&
          p.x + wide > o.x &&
          p.y < o.y + o.high &&
          p.y + high > o.y
        )
          no(" isn't there yet");
      return there;
    });
    written.push({ address: to.address, x: to.x, y: to.y, wide, high });
    carry(copy, source, target);
    n++;
    at += 22 * 4;
  }
  if (written.length > 0)
    throw new Error("what's copied isn't written back at the end");
  gpu.lays = lays;
  return n;
}
