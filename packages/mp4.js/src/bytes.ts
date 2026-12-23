// Numbers and boxes in bytes that are in memory. Nothing here reads out of
// bounds: what isn't there is 0.

export function u16(data: Uint8Array, at: number): number {
  return ((data[at]! << 8) | data[at + 1]!) & 0xffff;
}

export function i32(data: Uint8Array, at: number): number {
  return (
    (data[at]! << 24) |
    (data[at + 1]! << 16) |
    (data[at + 2]! << 8) |
    data[at + 3]!
  );
}

export function u32(data: Uint8Array, at: number): number {
  return i32(data, at) >>> 0;
}

/** Exact below 2^53; above, it's more than any file has. */
export function u64(data: Uint8Array, at: number): number {
  return u32(data, at) * 0x100000000 + u32(data, at + 4);
}

/** Four characters, a byte each. */
export function fourcc(data: Uint8Array, at: number): string {
  return String.fromCharCode(
    data[at]! | 0,
    data[at + 1]! | 0,
    data[at + 2]! | 0,
    data[at + 3]! | 0,
  );
}

/** The boxes in a stretch of bytes, one after another. */
export class Boxes {
  /** The box `next` has come to: its type, and where what's in it is. */
  type = "";
  body = 0;
  end = 0;
  /** A box said it's longer than what it's in (it was cut), or shorter than its own header (there's nothing after it). */
  damaged = false;
  private at: number;
  private readonly data: Uint8Array;
  private readonly stop: number;

  constructor(data: Uint8Array, at: number, stop: number) {
    this.data = data;
    this.at = at;
    this.stop = Math.min(stop, data.length);
  }

  next(): boolean {
    const at = this.at;
    // Less than a header is left: QuickTime ends some lists with a 0.
    if (at + 8 > this.stop) return false;
    let size = u32(this.data, at);
    let body = at + 8;
    if (size === 1 && at + 16 <= this.stop) {
      size = u64(this.data, at + 8);
      body = at + 16;
    } else if (size === 0) {
      size = this.stop - at;
    }
    if (size < body - at) {
      this.damaged = true;
      this.at = this.stop;
      return false;
    }
    let end = at + size;
    if (end > this.stop) {
      this.damaged = true;
      end = this.stop;
    }
    this.type = fourcc(this.data, at + 4);
    this.body = body;
    this.end = end;
    this.at = end;
    return true;
  }
}
