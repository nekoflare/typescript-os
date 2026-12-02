// WAV (RIFF WAVE) files, read as they arrive: bytes go in in whatever
// pieces they come (an HTTP body), samples come out, whole frames at a time,
// ready for an AudioStream.
//
//   const wav = new WavReader();
//   for await (const bytes of res.body) {
//     const samples = wav.push(bytes);          // null until the header is in
//     if (samples !== null) await stream.write(samples);
//   }
//
// Takes PCM (8-bit unsigned, 16, 24 and 32-bit signed), IEEE float (32 and
// 64-bit) and WAVE_FORMAT_EXTENSIBLE wrapping either; any rate and channel
// count. A data chunk that says 0 or 0xFFFFFFFF bytes (a file written to a
// pipe, its header never finished) runs to the end of the input.

export type WavFormat = {
  /** 1: PCM, 3: IEEE float (an extensible file's subformat). */
  codec: number;
  rate: number;
  channels: number;
  bits: number;
  /** Bytes a frame. */
  blockAlign: number;
  /** Bytes of samples, or null when the header doesn't say (to the end). */
  dataBytes: number | null;
};

export class WavError extends Error {}

const PCM = 1;
const FLOAT = 3;
const EXTENSIBLE = 0xfffe;

function u16(b: Uint8Array, i: number): number {
  return b[i] | (b[i + 1] << 8);
}
function u32(b: Uint8Array, i: number): number {
  return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
}
function tag(b: Uint8Array, i: number): string {
  return String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
}

export class WavReader {
  /** The format, once the header has been read. */
  format: WavFormat | null = null;
  /** Bytes of samples read so far. */
  read = 0;
  /** Where in the file the samples start (once the header's been read). */
  dataStart = 0;
  /** Bytes of the file consumed. */
  private consumed = 0;
  private buf: Uint8Array = new Uint8Array(0);
  private state: "riff" | "chunks" | "data" | "done" = "riff";
  private skip = 0;
  // A float's bytes, copied in to be read through a Float32Array/Float64Array view.
  private readonly f8 = new Uint8Array(8);
  private readonly f32 = new Float32Array(this.f8.buffer, 0, 1);
  private readonly f64 = new Float64Array(this.f8.buffer, 0, 1);

  /** True once the data chunk has all been read (what comes after it is ignored). */
  get done(): boolean {
    return this.state === "done";
  }

  /** Seconds of sound, if the header says how much there is. */
  get duration(): number | null {
    const f = this.format;
    return f === null || f.dataBytes === null
      ? null
      : f.dataBytes / f.blockAlign / f.rate;
  }

  /**
   * Takes the next bytes; gives the samples they finish (interleaved:
   * Int16Array for 8 and 16-bit files, Float32Array for the rest), or null
   * when there are none yet. Throws WavError on what isn't a WAV it reads.
   */
  push(bytes: Uint8Array): Int16Array | Float32Array | null {
    this.append(bytes);
    if (this.state === "riff") {
      if (this.buf.length < 12) return null;
      if (tag(this.buf, 0) !== "RIFF" || tag(this.buf, 8) !== "WAVE")
        throw new WavError("not a WAV file (no RIFF WAVE header)");
      this.consume(12);
      this.state = "chunks";
    }
    while (this.state === "chunks") {
      if (this.skip > 0) {
        const n = Math.min(this.skip, this.buf.length);
        this.consume(n);
        this.skip -= n;
        if (this.skip > 0) return null;
      }
      if (this.buf.length < 8) return null;
      const id = tag(this.buf, 0);
      const size = u32(this.buf, 4);
      if (id === "fmt ") {
        if (this.buf.length < 8 + size) return null;
        this.readFmt(this.buf.subarray(8, 8 + size));
        this.consume(8);
        this.skip = size + (size & 1);
      } else if (id === "data") {
        if (this.format === null)
          throw new WavError("a data chunk before the fmt chunk");
        this.consume(8);
        this.format.dataBytes = size === 0 || size === 0xffffffff ? null : size;
        this.dataStart = this.consumed;
        this.state = "data";
      } else {
        // LIST, fact, cue, ...: not needed.
        this.consume(8);
        this.skip = size + (size & 1);
      }
    }
    if (this.state !== "data") return null;
    return this.samples();
  }

  private readFmt(c: Uint8Array): void {
    if (c.length < 16) throw new WavError("a short fmt chunk");
    let codec = u16(c, 0);
    const channels = u16(c, 2);
    const rate = u32(c, 4);
    const blockAlign = u16(c, 12);
    const bits = u16(c, 14);
    if (codec === EXTENSIBLE) {
      // cbSize, valid bits, channel mask, then the subformat GUID: its first two bytes are the codec.
      if (c.length < 40)
        throw new WavError("a short WAVE_FORMAT_EXTENSIBLE fmt chunk");
      codec = u16(c, 24);
    }
    const ok =
      (codec === PCM &&
        (bits === 8 || bits === 16 || bits === 24 || bits === 32)) ||
      (codec === FLOAT && (bits === 32 || bits === 64));
    if (!ok)
      throw new WavError(
        `unsupported WAV encoding: ${codec === PCM ? "PCM" : codec === FLOAT ? "float" : `format ${codec}`}, ${bits}-bit (PCM 8/16/24/32-bit and float 32/64-bit play)`,
      );
    if (channels < 1 || channels > 8)
      throw new WavError(`${channels} channels`);
    if (!(rate >= 1000 && rate <= 384000))
      throw new WavError(`a rate of ${rate} Hz`);
    if (blockAlign !== channels * (bits / 8))
      throw new WavError(
        `a ${blockAlign}-byte frame for ${channels} channels of ${bits} bits`,
      );
    this.format = { codec, rate, channels, bits, blockAlign, dataBytes: null };
  }

  private samples(): Int16Array | Float32Array | null {
    const f = this.format!;
    let avail = this.buf.length;
    if (f.dataBytes !== null) avail = Math.min(avail, f.dataBytes - this.read);
    const frames = Math.floor(avail / f.blockAlign);
    const n = frames * f.channels;
    const b = this.buf;
    let out: Int16Array | Float32Array | null = null;
    if (frames > 0) {
      if (f.bits === 16) {
        const o = new Int16Array(n);
        for (let i = 0, j = 0; i < n; i++, j += 2)
          o[i] = ((b[j] | (b[j + 1] << 8)) << 16) >> 16;
        out = o;
      } else if (f.bits === 8) {
        const o = new Int16Array(n);
        for (let i = 0; i < n; i++) o[i] = (b[i] - 128) << 8;
        out = o;
      } else if (f.codec === PCM && f.bits === 24) {
        const o = new Float32Array(n);
        for (let i = 0, j = 0; i < n; i++, j += 3)
          o[i] =
            ((b[j] << 8) | (b[j + 1] << 16) | (b[j + 2] << 24)) / 2147483648;
        out = o;
      } else if (f.codec === PCM) {
        const o = new Float32Array(n);
        for (let i = 0, j = 0; i < n; i++, j += 4)
          o[i] =
            (b[j] | (b[j + 1] << 8) | (b[j + 2] << 16) | (b[j + 3] << 24)) /
            2147483648;
        out = o;
      } else {
        const o = new Float32Array(n);
        const w = f.bits / 8;
        for (let i = 0, j = 0; i < n; i++, j += w) {
          for (let k = 0; k < w; k++) this.f8[k] = b[j + k];
          o[i] = w === 4 ? this.f32[0] : this.f64[0];
        }
        out = o;
      }
      const used = frames * f.blockAlign;
      this.consume(used);
      this.read += used;
    }
    if (f.dataBytes !== null && f.dataBytes - this.read < f.blockAlign)
      this.state = "done";
    return out;
  }

  private append(bytes: Uint8Array): void {
    if (this.buf.length === 0) {
      this.buf = bytes;
      return;
    }
    const b = new Uint8Array(this.buf.length + bytes.length);
    b.set(this.buf, 0);
    b.set(bytes, this.buf.length);
    this.buf = b;
  }

  private consume(n: number): void {
    this.buf = this.buf.subarray(n);
    this.consumed += n;
  }

  /** The next bytes are the samples from `at` (a whole frame's) bytes into them: a seek, once the header's been read. */
  seekData(at: number): void {
    if (this.format === null) return;
    this.buf = new Uint8Array(0);
    this.read = at;
    this.consumed = this.dataStart + at;
    this.state = "data";
  }
}
