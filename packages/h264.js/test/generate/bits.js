// Writing bits, Exp-Golomb codes and NAL units.

export class BitWriter {
  bytes = [];
  /** The bits of the byte that's begun, and how many. */
  part = 0;
  count = 0;

  bit(b) {
    this.part = (this.part << 1) | (b ? 1 : 0);
    if (++this.count === 8) {
      this.bytes.push(this.part);
      this.part = 0;
      this.count = 0;
    }
  }
  bits(value, n) {
    for (let i = n - 1; i >= 0; i--) this.bit(Math.floor(value / 2 ** i) & 1);
  }
  /** "0010" */
  code(text) {
    for (const c of text) this.bit(c === "1");
  }
  ue(value) {
    const n = Math.floor(Math.log2(value + 1));
    this.bits(0, n);
    this.bits(value + 1, n + 1);
  }
  se(value) {
    this.ue(value > 0 ? 2 * value - 1 : -2 * value);
  }
  te(value, most) {
    if (most > 1) this.ue(value);
    else this.bit(value === 0);
  }
  align(b) {
    while (this.count !== 0) this.bit(b);
  }
  /** rbsp_trailing_bits. */
  end() {
    this.bit(1);
    this.align(0);
  }
}

/** A NAL unit with its start code, `zeros` (2 or more) zero bytes long, and its emulation prevention bytes. */
export function nal(refIdc, type, bytes, zeros = 3) {
  const out = new Array(zeros).fill(0);
  out.push(1, (refIdc << 5) | type);
  let run = 0;
  for (const b of bytes) {
    if (run >= 2 && b <= 3) {
      out.push(3);
      run = 0;
    }
    out.push(b);
    run = b === 0 ? run + 1 : 0;
  }
  // A unit may not end in a zero (cabac_zero_words).
  if (run > 0) out.push(3);
  return Uint8Array.from(out);
}
