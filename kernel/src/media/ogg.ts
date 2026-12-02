// Ogg (RFC 3533): pages, and the packets laced across them, of the first
// logical stream there is; a stream that ends and another that begins (a
// chained file, or an Ogg radio station's next song) is followed. Pages'
// CRCs aren't checked; a page that isn't where one should be is looked for.
//
//   const ogg = new OggReader();
//   for (const p of ogg.push(bytes)) if (p.bos) ...headers...; else decode(p.data);

export class OggError extends Error {}

export type OggPacket = {
  data: Uint8Array;
  /** The first packet of a logical stream: its codec's identification header. */
  bos: boolean;
  /** The granule position of the page the packet ends on (-1 if none ends there), for the last packet on it. */
  granule: number;
};

/** A packet's most (a Vorbis setup header can be tens of KB; an audio packet is a few). */
const PACKET_MAX = 1 << 20;
/** The most looked through for a page before it's said not to be Ogg. */
const SYNC_MAX = 64 * 1024;

export class OggReader {
  private buf = new Uint8Array(0);
  private serial = -1;
  private partial: Uint8Array[] = [];
  private partialSize = 0;
  private skipped = 0;
  /** After a seek: a packet continued from a page not read is dropped. */
  private resync = false;

  /** The packets the bytes finish. */
  push(bytes: Uint8Array): OggPacket[] {
    if (this.buf.length === 0) this.buf = bytes.slice();
    else {
      const b = new Uint8Array(this.buf.length + bytes.length);
      b.set(this.buf);
      b.set(bytes, this.buf.length);
      this.buf = b;
    }
    const out: OggPacket[] = [];
    const d = this.buf;
    let at = 0;
    while (at + 27 <= d.length) {
      if (
        d[at] !== 0x4f ||
        d[at + 1] !== 0x67 ||
        d[at + 2] !== 0x67 ||
        d[at + 3] !== 0x53 ||
        d[at + 4] !== 0
      ) {
        at++;
        if (++this.skipped > SYNC_MAX && this.serial < 0)
          throw new OggError("this isn't Ogg (no pages)");
        continue;
      }
      const segments = d[at + 26];
      if (at + 27 + segments > d.length) break;
      let bodyLen = 0;
      for (let k = 0; k < segments; k++) bodyLen += d[at + 27 + k];
      if (at + 27 + segments + bodyLen > d.length) break;
      this.page(d, at, segments, out);
      at += 27 + segments + bodyLen;
      this.skipped = 0;
    }
    this.buf = d.slice(at);
    return out;
  }

  /** The next bytes are from elsewhere in the stream: what's half read goes. */
  seek(): void {
    this.buf = new Uint8Array(0);
    this.partial = [];
    this.partialSize = 0;
    this.resync = true;
  }

  private page(
    d: Uint8Array,
    at: number,
    segments: number,
    out: OggPacket[],
  ): void {
    const type = d[at + 5];
    const granuleLo =
      (d[at + 6] | (d[at + 7] << 8) | (d[at + 8] << 16) | (d[at + 9] << 24)) >>>
      0;
    const granuleHi =
      (d[at + 10] |
        (d[at + 11] << 8) |
        (d[at + 12] << 16) |
        (d[at + 13] << 24)) >>>
      0;
    const granule =
      granuleHi === 0xffffffff && granuleLo === 0xffffffff
        ? -1
        : granuleHi * 0x100000000 + granuleLo;
    const serial =
      (d[at + 14] |
        (d[at + 15] << 8) |
        (d[at + 16] << 16) |
        (d[at + 17] << 24)) >>>
      0;
    const bos = (type & 2) !== 0;
    if (bos) {
      // A new stream (the first, or the next in a chain): it's the one followed.
      this.serial = serial;
      this.partial = [];
      this.partialSize = 0;
    } else if (serial !== this.serial) {
      if (this.serial >= 0 && !this.resync) return; // another stream, multiplexed: not ours
      this.serial = serial;
    }
    // A page that continues a packet from before a seek: that packet's rest goes.
    let dropping = this.resync && (type & 1) !== 0;
    this.resync = false;
    let body = at + 27 + segments;
    const packets: Uint8Array[] = [];
    for (let k = 0; k < segments; k++) {
      const len = d[at + 27 + k];
      const seg = d.subarray(body, body + len);
      body += len;
      if (!dropping) {
        this.partial.push(seg);
        this.partialSize += len;
        if (this.partialSize > PACKET_MAX)
          throw new OggError("an Ogg packet too large");
      }
      if (len < 255) {
        // The packet ends here.
        if (!dropping) packets.push(concat(this.partial, this.partialSize));
        this.partial = [];
        this.partialSize = 0;
        dropping = false;
      }
    }
    for (let k = 0; k < packets.length; k++)
      out.push({
        data: packets[k],
        bos: bos && k === 0,
        granule: k === packets.length - 1 ? granule : -1,
      });
  }
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1) return parts[0].slice();
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The last granule position in a stream's tail (its last page's), or -1: how long a file is. */
export function lastGranule(tail: Uint8Array): number {
  for (let at = tail.length - 27; at >= 0; at--) {
    if (
      tail[at] !== 0x4f ||
      tail[at + 1] !== 0x67 ||
      tail[at + 2] !== 0x67 ||
      tail[at + 3] !== 0x53 ||
      tail[at + 4] !== 0
    )
      continue;
    const lo =
      (tail[at + 6] |
        (tail[at + 7] << 8) |
        (tail[at + 8] << 16) |
        (tail[at + 9] << 24)) >>>
      0;
    const hi =
      (tail[at + 10] |
        (tail[at + 11] << 8) |
        (tail[at + 12] << 16) |
        (tail[at + 13] << 24)) >>>
      0;
    if (hi === 0xffffffff && lo === 0xffffffff) continue;
    return hi * 0x100000000 + lo;
  }
  return -1;
}

/** A Vorbis comment header's (or OpusTags') fields: TITLE, ARTIST, ..., keys in upper case. */
export function vorbisComments(
  d: Uint8Array,
  skip: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  const u32 = (at: number) =>
    (d[at] | (d[at + 1] << 8) | (d[at + 2] << 16) | (d[at + 3] << 24)) >>> 0;
  let at = skip;
  if (at + 4 > d.length) return out;
  at += 4 + u32(at); // the vendor
  if (at + 4 > d.length) return out;
  const n = u32(at);
  at += 4;
  const utf8 = new TextDecoder();
  for (let k = 0; k < n && at + 4 <= d.length; k++) {
    const len = u32(at);
    at += 4;
    if (at + len > d.length) break;
    const s = utf8.decode(d.subarray(at, at + len));
    at += len;
    const eq = s.indexOf("=");
    if (eq > 0) out[s.slice(0, eq).toUpperCase()] = s.slice(eq + 1);
  }
  return out;
}
