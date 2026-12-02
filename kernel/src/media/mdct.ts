// The inverse MDCT that Vorbis and AAC both use: n/2 coefficients in, n
// samples out, y[i] = sum X[k] cos(2pi/n (i + 1/2 + n/4)(k + 1/2)), with no
// scaling (each codec scales its own). It's a DCT-IV, done with a complex FFT
// of a quarter of n.

/** An inverse MDCT of size n: n/2 coefficients in, n samples out (the spec's, with no scaling). */
export class Imdct {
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
    const m = n >> 1,
      h = m >> 1;
    this.m = m;
    this.preCos = new Float32Array(h);
    this.preSin = new Float32Array(h);
    this.postCos = new Float32Array(h);
    this.postSin = new Float32Array(h);
    for (let k = 0; k < h; k++) {
      const p = (-Math.PI * (k + 0.25)) / m,
        q = (-Math.PI * k) / m;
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
    let bits = 0;
    while (1 << bits < h) bits++;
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
    const m = this.m,
      h = m >> 1,
      re = this.re,
      im = this.im,
      u = this.u;
    // DCT-IV of x (size m), by an FFT of size m/2.
    for (let k = 0; k < h; k++) {
      const a = x[2 * k],
        b = x[m - 1 - 2 * k],
        c = this.preCos[k],
        s = this.preSin[k];
      const j = this.rev[k];
      re[j] = a * c - b * s;
      im[j] = a * s + b * c;
    }
    for (let size = 2; size <= h; size <<= 1) {
      const half = size >> 1,
        step = h / size;
      for (let start = 0; start < h; start += size) {
        for (let k = 0; k < half; k++) {
          const c = this.fftCos[k * step],
            s = this.fftSin[k * step];
          const i = start + k,
            j = i + half;
          const tr = re[j] * c - im[j] * s,
            ti = re[j] * s + im[j] * c;
          re[j] = re[i] - tr;
          im[j] = im[i] - ti;
          re[i] += tr;
          im[i] += ti;
        }
      }
    }
    for (let k = 0; k < h; k++) {
      const c = this.postCos[k],
        s = this.postSin[k];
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
