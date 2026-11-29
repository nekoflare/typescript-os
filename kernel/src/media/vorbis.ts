// Vorbis audio decoding, packet by packet, as a container (WebM) gives
// them: the three headers (identification, comment, setup), then audio
// packets, each giving the samples from the middle of the last block to the
// middle of this one. After the Vorbis I specification
// (https://xiph.org/vorbis/doc/Vorbis_I_spec.html); floor 0 (used by no
// encoder since 2002) isn't supported. The IMDCT is a DCT-IV done with an
// FFT of a quarter of the block size.
//
//   const dec = VorbisDecoder.fromXiphLaced(track.codecPrivate);
//   const pcm = dec.decode(packet);   // interleaved floats, -1..1 (empty for the first)

export class VorbisError extends Error {}

/** The floor's curve, from its 8-bit values (the spec's table, 10.1). */
const INVERSE_DB = new Float32Array([
  1.0649863e-7, 1.1341951e-7, 1.2079015e-7, 1.2863978e-7, 1.3699951e-7, 1.4590251e-7, 1.5538408e-7, 1.6548181e-7, 1.7623575e-7, 1.8768855e-7,
  1.9988561e-7, 2.128753e-7, 2.2670913e-7, 2.4144197e-7, 2.5713223e-7, 2.7384213e-7, 2.9163793e-7, 3.1059021e-7, 3.3077411e-7, 3.5226968e-7,
  3.7516214e-7, 3.9954229e-7, 4.255068e-7, 4.5315863e-7, 4.8260743e-7, 5.1396998e-7, 5.4737065e-7, 5.8294187e-7, 6.2082472e-7, 6.6116941e-7,
  7.0413592e-7, 7.4989464e-7, 7.9862701e-7, 8.505263e-7, 9.0579828e-7, 9.6466216e-7, 1.0273513e-6, 1.0941144e-6, 1.1652161e-6, 1.2409384e-6,
  1.3215816e-6, 1.4074654e-6, 1.4989305e-6, 1.5963394e-6, 1.7000785e-6, 1.8105592e-6, 1.9282195e-6, 2.0535261e-6, 2.1869758e-6, 2.3290978e-6,
  2.4804557e-6, 2.6416497e-6, 2.813319e-6, 2.9961443e-6, 3.1908506e-6, 3.3982101e-6, 3.6190449e-6, 3.8542308e-6, 4.1047004e-6, 4.371447e-6,
  4.6555282e-6, 4.9580707e-6, 5.280274e-6, 5.623416e-6, 5.9888572e-6, 6.3780469e-6, 6.7925283e-6, 7.2339451e-6, 7.7040476e-6, 8.2047e-6,
  8.7378876e-6, 9.3057248e-6, 9.9104632e-6, 1.0554501e-5, 1.1240392e-5, 1.1970856e-5, 1.2748789e-5, 1.3577278e-5, 1.4459606e-5, 1.5399272e-5,
  1.6400004e-5, 1.7465768e-5, 1.8600792e-5, 1.9809576e-5, 2.1096914e-5, 2.2467911e-5, 2.3928002e-5, 2.5482978e-5, 2.7139006e-5, 2.8902651e-5,
  3.0780908e-5, 3.2781225e-5, 3.4911534e-5, 3.7180282e-5, 3.9596466e-5, 4.2169667e-5, 4.491009e-5, 4.7828601e-5, 5.0936773e-5, 5.4246931e-5,
  5.7772202e-5, 6.1526565e-5, 6.5524908e-5, 6.9783085e-5, 7.4317983e-5, 7.9147585e-5, 8.429104e-5, 8.9768747e-5, 9.5602426e-5, 0.00010181521,
  0.00010843174, 0.00011547824, 0.00012298267, 0.00013097477, 0.00013948625, 0.00014855085, 0.00015820453, 0.00016848555, 0.00017943469, 0.00019109536,
  0.00020351382, 0.00021673929, 0.00023082423, 0.00024582449, 0.00026179955, 0.00027881276, 0.00029693158, 0.00031622787, 0.00033677814, 0.00035866388,
  0.00038197188, 0.00040679456, 0.00043323036, 0.00046138411, 0.00049136745, 0.00052329927, 0.00055730621, 0.00059352311, 0.00063209358, 0.00067317058,
  0.000716917, 0.0007635063, 0.00081312324, 0.00086596457, 0.00092223983, 0.00098217216, 0.0010459992, 0.0011139742, 0.0011863665, 0.0012634633,
  0.0013455702, 0.0014330129, 0.0015261382, 0.0016253153, 0.0017309374, 0.0018434235, 0.0019632195, 0.0020908006, 0.0022266726, 0.0023713743,
  0.0025254795, 0.0026895994, 0.0028643847, 0.0030505286, 0.0032487691, 0.0034598925, 0.0036847358, 0.0039241906, 0.0041792066, 0.004450795,
  0.0047400328, 0.0050480668, 0.0053761186, 0.0057254891, 0.0060975636, 0.0064938176, 0.0069158225, 0.0073652516, 0.0078438871, 0.0083536271,
  0.0088964928, 0.009474637, 0.010090352, 0.01074608, 0.011444421, 0.012188144, 0.012980198, 0.013823725, 0.014722068, 0.015678791,
  0.016697687, 0.017782797, 0.018938423, 0.020169149, 0.021479854, 0.022875735, 0.02436233, 0.025945531, 0.027631618, 0.029427276,
  0.031339626, 0.033376252, 0.035545228, 0.037855157, 0.040315199, 0.042935108, 0.045725273, 0.048696758, 0.051861348, 0.055231591,
  0.05882085, 0.062643361, 0.066714279, 0.071049749, 0.075666962, 0.080584227, 0.085821044, 0.091398179, 0.097337747, 0.1036633,
  0.11039993, 0.11757434, 0.12521498, 0.13335215, 0.14201813, 0.15124727, 0.16107617, 0.1715438, 0.18269168, 0.19456402,
  0.20720788, 0.22067342, 0.23501402, 0.25028656, 0.26655159, 0.28387361, 0.30232132, 0.32196786, 0.34289114, 0.36517414,
  0.38890521, 0.41417847, 0.44109412, 0.4697589, 0.50028648, 0.53279791, 0.56742212, 0.6042964, 0.64356699, 0.68538959,
  0.72993007, 0.77736504, 0.8278826, 0.88168307, 0.9389798, 1.0,
]);

/** Bits a number needs (the spec's ilog): 0 -> 0, 1 -> 1, 2..3 -> 2, 4..7 -> 3, ... */
function ilog(x: number): number {
  let n = 0;
  while (x > 0) {
    n++;
    x = Math.floor(x / 2);
  }
  return n;
}

/** The spec's float32_unpack: 21-bit mantissa, 10-bit exponent biased by 788, sign. */
function float32Unpack(x: number): number {
  const mantissa = x % 0x200000;
  const exp = Math.floor(x / 0x200000) % 0x400;
  return (x >= 0x80000000 ? -mantissa : mantissa) * Math.pow(2, exp - 788);
}

/** The packet's bits, least significant first. Reading past its end gives zeros and sets `over` (the spec: the packet ends there). */
class Bits {
  private pos = 0;
  private acc = 0;
  private n = 0;
  /** Zero bytes fed in past the end. */
  private extra = 0;
  over = false;

  constructor(private readonly d: Uint8Array) {}

  private need(k: number): void {
    while (this.n < k) {
      if (this.pos < this.d.length) this.acc |= this.d[this.pos++] << this.n;
      else this.extra++;
      this.n += 8;
    }
  }

  /** The next k (at most 24) bits, without taking them. */
  peek(k: number): number {
    this.need(k);
    return this.acc & ((1 << k) - 1);
  }

  skip(k: number): void {
    this.need(k);
    this.acc >>>= k;
    this.n -= k;
    if (this.extra * 8 > this.n) this.over = true;
  }

  read(k: number): number {
    const v = this.peek(k);
    this.skip(k);
    return v;
  }

  read32(): number {
    const lo = this.read(16);
    return lo + this.read(16) * 0x10000;
  }
}

/** Fast Huffman lookups: this many bits at a time. */
const FAST = 10;

class Codebook {
  readonly dimensions: number;
  readonly entries: number;
  /** FAST bits (as read) -> entry << 5 | length, or -1. */
  private fast = new Int32Array(1 << FAST).fill(-1);
  /** Longer codes: node i's children at 2i (bit 0) and 2i+1; > 0 a node, < 0 ~entry, 0 none. */
  private tree: Int32Array;
  /** The entries' vectors (lookup types 1 and 2), dimensions floats each; null for a scalar book. */
  readonly vq: Float32Array | null = null;

  constructor(b: Bits) {
    if (b.read(24) !== 0x564342) throw new VorbisError("a codebook without its sync pattern");
    const dim = b.read(16);
    const entries = b.read(24);
    this.dimensions = dim;
    this.entries = entries;
    const lengths = new Uint8Array(entries);
    if (b.read(1)) {
      // Ordered: runs of entries of each length, from the shortest.
      let len = b.read(5) + 1;
      for (let e = 0; e < entries; len++) {
        const count = b.read(ilog(entries - e));
        if (e + count > entries || len > 32) throw new VorbisError("an ordered codebook with too many entries");
        lengths.fill(len, e, e + count);
        e += count;
      }
    } else {
      const sparse = b.read(1);
      for (let e = 0; e < entries; e++) if (!sparse || b.read(1)) lengths[e] = b.read(5) + 1;
    }
    this.tree = new Int32Array(4 * Math.max(1, entries));
    this.build(lengths);

    const lookup = b.read(4);
    if (lookup === 1 || lookup === 2) {
      if (dim === 0) throw new VorbisError("a codebook of vectors with no dimensions");
      const min = float32Unpack(b.read32());
      const delta = float32Unpack(b.read32());
      const bits = b.read(4) + 1;
      const sequence = b.read(1);
      let count: number;
      if (lookup === 1) {
        // The most values with values^dimensions <= entries.
        count = 0;
        while (Math.pow(count + 1, dim) <= entries) count++;
      } else count = entries * dim;
      const mult = new Float32Array(count);
      for (let i = 0; i < count; i++) mult[i] = b.read(bits);
      const vq = new Float32Array(entries * dim);
      for (let e = 0; e < entries; e++) {
        let last = 0, div = 1;
        for (let i = 0; i < dim; i++) {
          const k = lookup === 1 ? Math.floor(e / div) % count : e * dim + i;
          const v = mult[k] * delta + min + last;
          vq[e * dim + i] = v;
          if (sequence) last = v;
          div *= count;
        }
      }
      this.vq = vq;
    } else if (lookup !== 0) throw new VorbisError(`a codebook of lookup type ${lookup}`);
    if (b.over) throw new VorbisError("the setup header ended in a codebook");
  }

  /** Codewords from the lengths (the spec, 3.2.1: each entry the lowest code free at its length), into the tables. */
  private build(lengths: Uint8Array): void {
    const used: number[] = [];
    for (let e = 0; e < lengths.length; e++) if (lengths[e]) used.push(e);
    if (used.length === 0) return;
    if (used.length === 1) {
      // A single entry: whatever the bit, it's that one.
      const e = used[0];
      this.fast.fill((e << 5) | lengths[e]);
      return;
    }
    // available[len]: the free code at that length, as the top bits of a 32-bit number (0: none).
    const available = new Array<number>(33).fill(0);
    let nodes = 1;
    for (const e of used) {
      const len = lengths[e];
      let z = len;
      let code: number;
      if (e === used[0]) {
        code = 0;
        for (let i = 1; i <= len; i++) available[i] = Math.pow(2, 32 - i);
      } else {
        while (z > 0 && available[z] === 0) z--;
        if (z === 0) throw new VorbisError("an overspecified codebook");
        code = available[z];
        available[z] = 0;
        for (let y = len; y > z; y--) available[y] = code + Math.pow(2, 32 - y);
      }
      const word = code / Math.pow(2, 32 - len); // len bits, first one read at the top
      // Into the tree, a bit at a time.
      let node = 0;
      for (let i = len - 1; i >= 0; i--) {
        const slot = 2 * node + (Math.floor(word / Math.pow(2, i)) & 1);
        if (i === 0) this.tree[slot] = ~e;
        else {
          if (this.tree[slot] <= 0) {
            if (2 * nodes + 1 >= this.tree.length) {
              const t = new Int32Array(this.tree.length * 2);
              t.set(this.tree);
              this.tree = t;
            }
            this.tree[slot] = nodes++;
          }
          node = this.tree[slot];
        }
      }
      if (len <= FAST) {
        let r = 0;
        for (let i = 0; i < len; i++) r |= (Math.floor(word / Math.pow(2, len - 1 - i)) & 1) << i;
        for (let p = r; p < 1 << FAST; p += 1 << len) this.fast[p] = (e << 5) | len;
      }
    }
  }

  /** The next entry, or -1 (the packet ended, or a code that isn't there). */
  decode(b: Bits): number {
    const f = this.fast[b.peek(FAST)];
    if (f >= 0) {
      b.skip(f & 31);
      return b.over ? -1 : f >> 5;
    }
    let node = 0;
    for (;;) {
      const next = this.tree[2 * node + b.read(1)];
      if (b.over || next === 0) return -1;
      if (next < 0) return ~next;
      node = next;
    }
  }
}

type Floor1 = {
  partitionClass: number[];
  classDims: number[];
  classSubs: number[];
  classMaster: number[];
  subBooks: number[][];
  multiplier: number;
  /** X of each point, in the order the packet gives their Y. */
  x: Int32Array;
  /** Point indices by X. */
  sorted: Int32Array;
  low: Int32Array;
  high: Int32Array;
};

type Residue = {
  type: number;
  begin: number;
  end: number;
  partitionSize: number;
  classifications: number;
  classbook: number;
  /** books[class][pass], -1 for none. */
  books: number[][];
};

type Mapping = {
  coupling: { magnitude: number; angle: number }[];
  /** Each channel's submap. */
  mux: number[];
  submapFloor: number[];
  submapResidue: number[];
};

type Mode = { blockflag: number; mapping: number };

/** An inverse MDCT of size n: n/2 coefficients in, n samples out (the spec's, with no scaling). */
class Imdct {
  private readonly m: number;
  private readonly preCos: Float32Array;
  private readonly preSin: Float32Array;
  private readonly postCos: Float32Array;
  private readonly postSin: Float32Array;
  private readonly fftCos: Float32Array;
  private readonly fftSin: Float32Array;
  private readonly rev: Int32Array;
  private readonly re: Float32Array;
  private readonly im: Float32Array;
  private readonly u: Float32Array;

  constructor(readonly n: number) {
    const m = n >> 1, h = m >> 1;
    this.m = m;
    this.preCos = new Float32Array(h);
    this.preSin = new Float32Array(h);
    this.postCos = new Float32Array(h);
    this.postSin = new Float32Array(h);
    for (let k = 0; k < h; k++) {
      const p = (-Math.PI * (k + 0.25)) / m, q = (-Math.PI * k) / m;
      this.preCos[k] = Math.cos(p);
      this.preSin[k] = Math.sin(p);
      this.postCos[k] = Math.cos(q);
      this.postSin[k] = Math.sin(q);
    }
    this.fftCos = new Float32Array(h >> 1);
    this.fftSin = new Float32Array(h >> 1);
    for (let k = 0; k < h >> 1; k++) {
      const a = (-2 * Math.PI * k) / h;
      this.fftCos[k] = Math.cos(a);
      this.fftSin[k] = Math.sin(a);
    }
    const bits = ilog(h) - 1;
    this.rev = new Int32Array(h);
    for (let i = 0; i < h; i++) {
      let r = 0;
      for (let j = 0; j < bits; j++) r |= ((i >> j) & 1) << (bits - 1 - j);
      this.rev[i] = r;
    }
    this.re = new Float32Array(h);
    this.im = new Float32Array(h);
    this.u = new Float32Array(m);
  }

  run(x: Float32Array, out: Float32Array): void {
    const m = this.m, h = m >> 1, re = this.re, im = this.im, u = this.u;
    // DCT-IV of x (size m), by an FFT of size m/2.
    for (let k = 0; k < h; k++) {
      const a = x[2 * k], b = x[m - 1 - 2 * k], c = this.preCos[k], s = this.preSin[k];
      const j = this.rev[k];
      re[j] = a * c - b * s;
      im[j] = a * s + b * c;
    }
    for (let size = 2; size <= h; size <<= 1) {
      const half = size >> 1, step = h / size;
      for (let start = 0; start < h; start += size) {
        for (let k = 0; k < half; k++) {
          const c = this.fftCos[k * step], s = this.fftSin[k * step];
          const i = start + k, j = i + half;
          const tr = re[j] * c - im[j] * s, ti = re[j] * s + im[j] * c;
          re[j] = re[i] - tr;
          im[j] = im[i] - ti;
          re[i] += tr;
          im[i] += ti;
        }
      }
    }
    for (let k = 0; k < h; k++) {
      const c = this.postCos[k], s = this.postSin[k];
      u[2 * k] = re[k] * c - im[k] * s;
      u[m - 1 - 2 * k] = -(re[k] * s + im[k] * c);
    }
    // The IMDCT is the DCT-IV, a quarter in, folded with its symmetries.
    const q = m >> 1;
    for (let i = 0; i < q; i++) out[i] = u[i + q];
    for (let i = q; i < 3 * q; i++) out[i] = -u[3 * q - 1 - i];
    for (let i = 3 * q; i < 2 * m; i++) out[i] = -u[i - 3 * q];
  }
}

export class VorbisDecoder {
  readonly channels: number;
  readonly rate: number;
  private readonly blocksize: [number, number];
  private books: Codebook[] = [];
  private floors: Floor1[] = [];
  private residues: Residue[] = [];
  private mappings: Mapping[] = [];
  private modes: Mode[] = [];
  /** Half-windows (the rising side) for each block size, n/2 long. */
  private windows: [Float32Array, Float32Array];
  private imdcts: [Imdct, Imdct];
  /** Per channel: the spectrum (n/2), the IMDCT's output (n), the last block's right half (to overlap). */
  private spectrum: Float32Array[] = [];
  private block: Float32Array[] = [];
  private overlap: Float32Array[] = [];
  /** The last block's size, 0 before the first. */
  private prevN = 0;
  // Scratch.
  private floorY: Int32Array[] = [];
  private floorStep: Uint8Array;
  private curve: Int32Array;
  private interleaved: Float32Array;
  private classes: Int32Array[] = [];

  /** From the identification, comment and setup headers. */
  constructor(id: Uint8Array, comment: Uint8Array, setup: Uint8Array) {
    const b = this.header(id, 1);
    if (b.read32() !== 0) throw new VorbisError("not Vorbis I");
    this.channels = b.read(8);
    this.rate = b.read32();
    b.read32();
    b.read32();
    b.read32();
    const bs = b.read(8);
    this.blocksize = [1 << (bs & 15), 1 << (bs >> 4)];
    const [b0, b1] = this.blocksize;
    if (this.channels < 1 || this.rate < 1 || b0 < 64 || b1 < b0 || b1 > 8192 || !b.read(1))
      throw new VorbisError(`an identification header with ${this.channels} channels, ${this.rate} Hz, blocks of ${b0} and ${b1}`);
    this.header(comment, 3);
    this.setup(this.header(setup, 5));

    this.windows = [this.window(b0 >> 1), this.window(b1 >> 1)];
    this.imdcts = [new Imdct(b0), new Imdct(b1)];
    for (let c = 0; c < this.channels; c++) {
      this.spectrum.push(new Float32Array(b1 >> 1));
      this.block.push(new Float32Array(b1));
      this.overlap.push(new Float32Array(b1 >> 1));
    }
    let points = 2;
    for (const f of this.floors) points = Math.max(points, f.x.length);
    for (let c = 0; c < this.channels; c++) this.floorY.push(new Int32Array(points));
    this.floorStep = new Uint8Array(points);
    this.curve = new Int32Array(b1 >> 1);
    this.interleaved = new Float32Array((b1 >> 1) * this.channels);
  }

  /** From Matroska's CodecPrivate: the three headers, Xiph-laced. */
  static fromXiphLaced(data: Uint8Array): VorbisDecoder {
    if (data.length < 3 || data[0] !== 2) throw new VorbisError("the codec private data isn't three laced headers");
    let p = 1;
    const sizes: number[] = [];
    for (let i = 0; i < 2; i++) {
      let n = 0;
      while (p < data.length && data[p] === 255) n += data[p++];
      if (p >= data.length) throw new VorbisError("the headers' lacing is cut off");
      sizes.push(n + data[p++]);
    }
    const a = p, bb = a + sizes[0], c = bb + sizes[1];
    if (c > data.length) throw new VorbisError("the headers are cut off");
    return new VorbisDecoder(data.subarray(a, bb), data.subarray(bb, c), data.subarray(c));
  }

  private header(d: Uint8Array, type: number): Bits {
    const b = new Bits(d);
    // Type, then "vorbis".
    const want = [type, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73];
    for (const x of want) if (b.read(8) !== x) throw new VorbisError(`not a Vorbis header of type ${type}`);
    return b;
  }

  private setup(b: Bits): void {
    const ch = this.channels;
    const nBooks = b.read(8) + 1;
    for (let i = 0; i < nBooks; i++) this.books.push(new Codebook(b));
    const book = (n: number) => {
      if (n >= nBooks) throw new VorbisError(`codebook ${n} of ${nBooks}`);
      return n;
    };

    const times = b.read(6) + 1;
    for (let i = 0; i < times; i++) if (b.read(16) !== 0) throw new VorbisError("a time domain transform");

    const nFloors = b.read(6) + 1;
    for (let i = 0; i < nFloors; i++) {
      const type = b.read(16);
      if (type !== 1) throw new VorbisError(type === 0 ? "floor 0 isn't supported" : `a floor of type ${type}`);
      const partitions = b.read(5);
      const partitionClass: number[] = [];
      let maxClass = -1;
      for (let p = 0; p < partitions; p++) {
        partitionClass.push(b.read(4));
        maxClass = Math.max(maxClass, partitionClass[p]);
      }
      const classDims: number[] = [], classSubs: number[] = [], classMaster: number[] = [], subBooks: number[][] = [];
      for (let c = 0; c <= maxClass; c++) {
        classDims.push(b.read(3) + 1);
        classSubs.push(b.read(2));
        classMaster.push(classSubs[c] ? book(b.read(8)) : -1);
        const s: number[] = [];
        for (let j = 0; j < 1 << classSubs[c]; j++) {
          const k = b.read(8) - 1;
          s.push(k < 0 ? -1 : book(k));
        }
        subBooks.push(s);
      }
      const multiplier = b.read(2) + 1;
      const rangebits = b.read(4);
      const xs = [0, 1 << rangebits];
      for (const c of partitionClass) for (let j = 0; j < classDims[c]; j++) xs.push(b.read(rangebits));
      if (xs.length > 65) throw new VorbisError(`a floor of ${xs.length} points`);
      const x = Int32Array.from(xs);
      const sorted = Int32Array.from(xs.map((_, k) => k).sort((p, q) => x[p] - x[q]));
      // Each point's neighbours among those before it: the nearest X below and above.
      const low = new Int32Array(xs.length), high = new Int32Array(xs.length);
      for (let k = 2; k < xs.length; k++) {
        let lo = 0, hi = 1;
        for (let j = 0; j < k; j++) {
          if (x[j] < x[k] && x[j] > x[lo]) lo = j;
          if (x[j] > x[k] && x[j] < x[hi]) hi = j;
        }
        low[k] = lo;
        high[k] = hi;
      }
      this.floors.push({ partitionClass, classDims, classSubs, classMaster, subBooks, multiplier, x, sorted, low, high });
    }

    const nResidues = b.read(6) + 1;
    for (let i = 0; i < nResidues; i++) {
      const type = b.read(16);
      if (type > 2) throw new VorbisError(`a residue of type ${type}`);
      const begin = b.read(24), end = b.read(24), partitionSize = b.read(24) + 1;
      const classifications = b.read(6) + 1;
      const classbook = book(b.read(8));
      const cascade: number[] = [];
      for (let c = 0; c < classifications; c++) {
        const lowBits = b.read(3);
        cascade.push((b.read(1) ? b.read(5) : 0) * 8 + lowBits);
      }
      const books = cascade.map((bits) => {
        const row: number[] = [];
        for (let pass = 0; pass < 8; pass++) row.push(bits & (1 << pass) ? book(b.read(8)) : -1);
        return row;
      });
      for (const row of books) for (const k of row) if (k >= 0 && this.books[k].vq === null) throw new VorbisError("a residue with a scalar codebook");
      this.residues.push({ type, begin, end, partitionSize, classifications, classbook, books });
    }

    const nMappings = b.read(6) + 1;
    for (let i = 0; i < nMappings; i++) {
      if (b.read(16) !== 0) throw new VorbisError("a mapping of a type other than 0");
      const submaps = b.read(1) ? b.read(4) + 1 : 1;
      const coupling: { magnitude: number; angle: number }[] = [];
      if (b.read(1)) {
        const steps = b.read(8) + 1;
        const bits = ilog(ch - 1);
        for (let s = 0; s < steps; s++) {
          const magnitude = b.read(bits), angle = b.read(bits);
          if (magnitude === angle || magnitude >= ch || angle >= ch) throw new VorbisError("a mapping coupling a channel that isn't there");
          coupling.push({ magnitude, angle });
        }
      }
      if (b.read(2) !== 0) throw new VorbisError("a mapping's reserved bits are set");
      const mux: number[] = [];
      for (let c = 0; c < ch; c++) {
        const m = submaps > 1 ? b.read(4) : 0;
        if (m >= submaps) throw new VorbisError("a channel in a submap that isn't there");
        mux.push(m);
      }
      const submapFloor: number[] = [], submapResidue: number[] = [];
      for (let s = 0; s < submaps; s++) {
        b.read(8);
        const f = b.read(8), r = b.read(8);
        if (f >= nFloors || r >= nResidues) throw new VorbisError("a submap of a floor or residue that isn't there");
        submapFloor.push(f);
        submapResidue.push(r);
      }
      this.mappings.push({ coupling, mux, submapFloor, submapResidue });
    }

    const nModes = b.read(6) + 1;
    for (let i = 0; i < nModes; i++) {
      const blockflag = b.read(1);
      if (b.read(16) !== 0 || b.read(16) !== 0) throw new VorbisError("a mode with a window or transform type other than 0");
      const mapping = b.read(8);
      if (mapping >= nMappings) throw new VorbisError("a mode of a mapping that isn't there");
      this.modes.push({ blockflag, mapping });
    }
    if (!b.read(1) || b.over) throw new VorbisError("the setup header is cut off");
  }

  /** The Vorbis window's rising half, `len` samples. */
  private window(len: number): Float32Array {
    const w = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const s = Math.sin((((i + 0.5) / len) * Math.PI) / 2);
      w[i] = Math.sin((Math.PI / 2) * s * s);
    }
    return w;
  }

  /** Forget the last block (after a seek): the next packet gives no samples. */
  reset(): void {
    this.prevN = 0;
  }

  /**
   * Decodes an audio packet: its samples, interleaved, -1..1. The first
   * packet (and one after reset()) gives none; it only primes the overlap.
   */
  decode(packet: Uint8Array): Float32Array {
    const b = new Bits(packet);
    if (b.read(1) !== 0) return new Float32Array(0); // not audio (a header again)
    const mode = this.modes[b.read(ilog(this.modes.length - 1))];
    if (mode === undefined) throw new VorbisError("a packet of a mode that isn't there");
    const long = mode.blockflag;
    const n = this.blocksize[long], n2 = n >> 1;
    let prevLong = long, nextLong = long;
    if (long) {
      prevLong = b.read(1);
      nextLong = b.read(1);
    }
    const map = this.mappings[mode.mapping];
    const ch = this.channels;

    // Floors: each channel's points, or nothing (no sound in it this block).
    const floored: boolean[] = [];
    for (let c = 0; c < ch; c++) {
      const fl = this.floors[map.submapFloor[map.mux[c]]];
      floored.push(this.readFloor(b, fl, this.floorY[c]));
      this.spectrum[c].fill(0, 0, n2);
    }
    // Coupled channels have a residue if either has a floor (a channel with none still comes out silent).
    const nonzero = floored.slice();
    for (const { magnitude, angle } of map.coupling)
      if (nonzero[magnitude] || nonzero[angle]) nonzero[magnitude] = nonzero[angle] = true;

    // Residues, submap by submap.
    for (let s = 0; s < map.submapResidue.length; s++) {
      const vs: Float32Array[] = [];
      const decode: boolean[] = [];
      for (let c = 0; c < ch; c++)
        if (map.mux[c] === s) {
          vs.push(this.spectrum[c]);
          decode.push(nonzero[c]);
        }
      this.readResidue(b, this.residues[map.submapResidue[s]], vs, decode, n2);
    }

    // Undo the coupling, last step first.
    for (let i = map.coupling.length - 1; i >= 0; i--) {
      const M = this.spectrum[map.coupling[i].magnitude], A = this.spectrum[map.coupling[i].angle];
      for (let j = 0; j < n2; j++) {
        const m = M[j], a = A[j];
        if (m > 0) {
          if (a > 0) A[j] = m - a;
          else {
            A[j] = m;
            M[j] = m + a;
          }
        } else if (a > 0) A[j] = m + a;
        else {
          A[j] = m;
          M[j] = m - a;
        }
      }
    }

    // Floor times residue, the IMDCT, the window.
    const leftN = long && !prevLong ? this.blocksize[0] >> 1 : n2;
    const rightN = long && !nextLong ? this.blocksize[0] >> 1 : n2;
    const leftWin = this.windows[leftN === n2 ? long : 0], rightWin = this.windows[rightN === n2 ? long : 0];
    const leftStart = (n >> 2) - (leftN >> 1), rightStart = n2 + (n >> 2) - (rightN >> 1);
    for (let c = 0; c < ch; c++) {
      const out = this.block[c];
      if (!floored[c]) {
        out.fill(0, 0, n);
        continue;
      }
      const fl = this.floors[map.submapFloor[map.mux[c]]];
      this.renderFloor(fl, this.floorY[c], n2);
      const v = this.spectrum[c], curve = this.curve;
      for (let j = 0; j < n2; j++) v[j] *= INVERSE_DB[curve[j]];
      this.imdcts[long].run(v, out);
      for (let i = 0; i < leftStart; i++) out[i] = 0;
      for (let i = 0; i < leftN; i++) out[leftStart + i] *= leftWin[i];
      for (let i = 0; i < rightN; i++) out[rightStart + i] *= rightWin[rightN - 1 - i];
      for (let i = rightStart + rightN; i < n; i++) out[i] = 0;
    }

    // From the middle of the last block to the middle of this one: the last block's right half plus this one's left.
    const prevN = this.prevN;
    this.prevN = n;
    let pcm: Float32Array;
    if (prevN === 0) pcm = new Float32Array(0);
    else {
      const len = (prevN >> 2) + (n >> 2);
      pcm = new Float32Array(len * ch);
      const shift = (n >> 2) - (prevN >> 2); // this block's sample at output j is j + shift
      const prevHalf = prevN >> 1;
      for (let c = 0; c < ch; c++) {
        const prev = this.overlap[c], cur = this.block[c];
        for (let j = 0; j < len; j++) {
          const i = j + shift;
          pcm[j * ch + c] = (j < prevHalf ? prev[j] : 0) + (i >= 0 ? cur[i] : 0);
        }
      }
    }
    for (let c = 0; c < ch; c++) this.overlap[c].set(this.block[c].subarray(n2, n));
    return pcm;
  }

  /** A floor 1's points (7.2.3) into y; false if the channel is silent. */
  private readFloor(b: Bits, fl: Floor1, y: Int32Array): boolean {
    if (!b.read(1)) return false;
    const range = [256, 128, 86, 64][fl.multiplier - 1];
    const bits = ilog(range - 1);
    y[0] = b.read(bits);
    y[1] = b.read(bits);
    let at = 2;
    for (const cls of fl.partitionClass) {
      const dims = fl.classDims[cls], cbits = fl.classSubs[cls], csub = (1 << cbits) - 1;
      let cval = 0;
      if (cbits) {
        cval = this.books[fl.classMaster[cls]].decode(b);
        if (cval < 0) return false;
      }
      for (let j = 0; j < dims; j++) {
        const k = fl.subBooks[cls][cval & csub];
        cval >>= cbits;
        if (k >= 0) {
          const v = this.books[k].decode(b);
          if (v < 0) return false;
          y[at + j] = v;
        } else y[at + j] = 0;
      }
      at += dims;
    }
    return !b.over;
  }

  /** A floor 1's curve (7.2.4) from its points, into this.curve as indices into INVERSE_DB. */
  private renderFloor(fl: Floor1, y: Int32Array, n2: number): void {
    const range = [256, 128, 86, 64][fl.multiplier - 1];
    const x = fl.x, step = this.floorStep, count = x.length;
    step[0] = step[1] = 1;
    for (let i = 2; i < count; i++) {
      const lo = fl.low[i], hi = fl.high[i];
      const predicted = renderPoint(x[lo], y[lo], x[hi], y[hi], x[i]);
      const val = y[i];
      const highroom = range - predicted, lowroom = predicted;
      const room = highroom < lowroom ? highroom * 2 : lowroom * 2;
      if (val !== 0) {
        step[lo] = step[hi] = step[i] = 1;
        if (val >= room) y[i] = highroom > lowroom ? val - lowroom + predicted : predicted - val + highroom - 1;
        else y[i] = val & 1 ? predicted - ((val + 1) >> 1) : predicted + (val >> 1);
      } else {
        step[i] = 0;
        y[i] = predicted;
      }
    }
    const mult = fl.multiplier, curve = this.curve;
    let lx = 0, ly = y[0] * mult, hx = 0, hy = 0;
    for (let k = 1; k < count; k++) {
      const i = fl.sorted[k];
      if (!step[i]) continue;
      hx = x[i];
      hy = y[i] * mult;
      renderLine(lx, ly, hx, hy, curve, n2);
      lx = hx;
      ly = hy;
    }
    if (hx < n2) renderLine(hx, hy, n2, hy, curve, n2);
  }

  /** A residue (8.6) into the channels' vectors (`decode` false: left zero). */
  private readResidue(b: Bits, r: Residue, vs: Float32Array[], decode: boolean[], n2: number): void {
    if (r.type === 2) {
      // The channels interleaved into one vector, read as type 1.
      const ch = vs.length;
      if (!decode.some((d) => d)) return;
      const v = this.interleaved.subarray(0, n2 * ch);
      v.fill(0);
      this.readResidueVectors(b, r, [v], [true], n2 * ch, 1);
      for (let c = 0; c < ch; c++) {
        const out = vs[c];
        for (let j = 0; j < n2; j++) out[j] = v[j * ch + c];
      }
    } else this.readResidueVectors(b, r, vs, decode, n2, r.type);
  }

  private readResidueVectors(b: Bits, r: Residue, vs: Float32Array[], decode: boolean[], size: number, type: number): void {
    const begin = Math.min(r.begin, size), end = Math.min(r.end, size);
    const psize = r.partitionSize;
    const partitions = Math.floor((end - begin) / psize);
    if (partitions <= 0) return;
    const classbook = this.books[r.classbook];
    const perWord = classbook.dimensions;
    while (this.classes.length < vs.length) this.classes.push(new Int32Array(0));
    for (let j = 0; j < vs.length; j++)
      if (this.classes[j].length < partitions + perWord) this.classes[j] = new Int32Array(partitions + perWord);
    for (let pass = 0; pass < 8; pass++) {
      for (let p = 0; p < partitions; ) {
        if (pass === 0)
          for (let j = 0; j < vs.length; j++) {
            if (!decode[j]) continue;
            let t = classbook.decode(b);
            if (t < 0) return;
            const cls = this.classes[j];
            for (let i = perWord - 1; i >= 0; i--) {
              cls[p + i] = t % r.classifications;
              t = Math.floor(t / r.classifications);
            }
          }
        for (let i = 0; i < perWord && p < partitions; i++, p++)
          for (let j = 0; j < vs.length; j++) {
            if (!decode[j]) continue;
            const k = r.books[this.classes[j][p]][pass];
            if (k < 0) continue;
            const bk = this.books[k], vq = bk.vq!, dim = bk.dimensions, v = vs[j];
            const off = begin + p * psize;
            if (type === 0) {
              const step = Math.floor(psize / dim);
              for (let s = 0; s < step; s++) {
                const e = bk.decode(b);
                if (e < 0) return;
                for (let d = 0; d < dim; d++) v[off + s + d * step] += vq[e * dim + d];
              }
            } else
              for (let s = 0; s < psize; ) {
                const e = bk.decode(b);
                if (e < 0) return;
                for (let d = 0; d < dim && s < psize; d++, s++) v[off + s] += vq[e * dim + d];
              }
          }
      }
    }
  }
}

function renderPoint(x0: number, y0: number, x1: number, y1: number, x: number): number {
  const dy = y1 - y0, adx = x1 - x0;
  const off = Math.trunc((Math.abs(dy) * (x - x0)) / adx);
  return dy < 0 ? y0 - off : y0 + off;
}

/** The spec's integer line from (x0, y0) to (x1, y1), x1 not included, clipped at n. */
function renderLine(x0: number, y0: number, x1: number, y1: number, v: Int32Array, n: number): void {
  const dy = y1 - y0, adx = x1 - x0;
  if (adx <= 0) return;
  const base = Math.trunc(dy / adx);
  const sy = dy < 0 ? base - 1 : base + 1;
  const ady = Math.abs(dy) - Math.abs(base) * adx;
  let y = y0, err = 0;
  const end = Math.min(x1, n);
  if (x0 < n) v[x0] = clampDb(y);
  for (let x = x0 + 1; x < end; x++) {
    err += ady;
    if (err >= adx) {
      err -= adx;
      y += sy;
    } else y += base;
    v[x] = clampDb(y);
  }
}

function clampDb(y: number): number {
  return y < 0 ? 0 : y > 255 ? 255 : y;
}

/**
 * Where Vorbis puts each channel (4.3.9), for 3 to 8: L, R, C(entre), S
 * (surround: left and right in order), F(LFE, dropped).
 */
const LAYOUTS: Record<number, string> = { 3: "LCR", 4: "LRLR", 5: "LCRLR", 6: "LCRLRF", 7: "LCRLRCF", 8: "LCRLRLRF" };

/** Interleaved samples of more than two channels (Vorbis' order) mixed down to stereo; one or two are left as they are. */
export function vorbisToStereo(pcm: Float32Array, channels: number): Float32Array {
  const layout = LAYOUTS[channels];
  if (layout === undefined) return pcm;
  // Each channel's weight into the left and the right; then scaled so a channel at full scale can't clip.
  // A letter seen before is a surround (or rear centre): -3 dB.
  const wl: number[] = [], wr: number[] = [];
  for (let c = 0; c < layout.length; c++) {
    const k = layout[c], g = layout.indexOf(k) < c ? 0.7071 : 1;
    wl.push((k === "L" ? 1 : k === "C" ? 0.7071 : 0) * g);
    wr.push((k === "R" ? 1 : k === "C" ? 0.7071 : 0) * g);
  }
  const norm = 1 / wl.reduce((a, w) => a + w, 0);
  const frames = pcm.length / channels;
  const out = new Float32Array(frames * 2);
  for (let f = 0; f < frames; f++) {
    let l = 0, r = 0;
    for (let c = 0; c < channels; c++) {
      const v = pcm[f * channels + c];
      l += v * wl[c];
      r += v * wr[c];
    }
    out[2 * f] = l * norm;
    out[2 * f + 1] = r * norm;
  }
  return out;
}
