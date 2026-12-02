// MPEG transport streams (ISO/IEC 13818-1), as HLS cuts them into
// segments: 188-byte packets, the program association and map tables
// saying which packet IDs carry what, and PES packets on those. What it
// gives out is the audio stream's bytes (ADTS AAC, or MPEG audio), as they
// come, and timed ID3 metadata (stream type 0x15), a PES at a time.
// Scrambled packets and the tables' CRCs aren't checked.
//
//   const ts = new TsDemuxer();
//   for (const p of ts.push(bytes)) if (p.kind === "audio") adts.push(p.data);

export class TsError extends Error {}

/** What a stream type says of the audio's codec. */
export type TsAudio = "aac" | "mpeg";

export type TsPacket =
  | { kind: "audio"; codec: TsAudio; data: Uint8Array }
  | { kind: "id3"; data: Uint8Array };

const PACKET = 188;
/** A metadata PES's most (they're tags of a few hundred bytes). */
const ID3_MAX = 256 * 1024;

/** A PES packet's header: how long, so its payload's start. */
function pesPayload(d: Uint8Array): number {
  if (d.length < 9 || d[0] !== 0 || d[1] !== 0 || d[2] !== 1) return -1;
  const id = d[3];
  // Streams without the optional header (padding, private stream 2, ...).
  if (
    id === 0xbc ||
    id === 0xbe ||
    id === 0xbf ||
    id === 0xf0 ||
    id === 0xf1 ||
    id === 0xff ||
    id === 0xf2 ||
    id === 0xf8
  )
    return 6;
  return 9 + d[8];
}

export class TsDemuxer {
  private rest = new Uint8Array(0);
  private pmtPid = -1;
  private audioPid = -1;
  private audioCodec: TsAudio = "aac";
  private id3Pid = -1;
  /** The audio PES whose header hasn't all come yet. */
  private audioHead: Uint8Array | null = null;
  private id3: Uint8Array[] = [];
  private id3Size = 0;
  /** What the program map said was there that isn't played. */
  other: number[] = [];

  /** The packets the bytes finish, in their order. */
  push(bytes: Uint8Array): TsPacket[] {
    let d = bytes;
    if (this.rest.length) {
      d = new Uint8Array(this.rest.length + bytes.length);
      d.set(this.rest);
      d.set(bytes, this.rest.length);
    }
    const out: TsPacket[] = [];
    let at = 0;
    while (at + PACKET <= d.length) {
      if (d[at] !== 0x47) {
        // Lost sync: the next place two packets start in a row.
        let k = at + 1;
        while (
          k + PACKET < d.length &&
          !(d[k] === 0x47 && d[k + PACKET] === 0x47)
        )
          k++;
        if (k + PACKET >= d.length) {
          at = k;
          break;
        }
        at = k;
        continue;
      }
      this.packet(d.subarray(at, at + PACKET), out);
      at += PACKET;
    }
    this.rest = d.slice(at);
    return out;
  }

  /** What's left at the stream's end: the last metadata PES. */
  end(): TsPacket[] {
    const out: TsPacket[] = [];
    this.flushId3(out);
    return out;
  }

  private packet(p: Uint8Array, out: TsPacket[]): void {
    if (p[1] & 0x80) return; // transport error
    const start = (p[1] & 0x40) !== 0;
    const pid = ((p[1] & 0x1f) << 8) | p[2];
    const afc = (p[3] >> 4) & 3;
    if ((p[3] & 0xc0) !== 0) return; // scrambled
    if (!(afc & 1)) return; // no payload
    let at = 4;
    if (afc & 2) at += 1 + p[4];
    if (at >= PACKET) return;
    const payload = p.subarray(at);

    if (pid === 0 || pid === this.pmtPid) {
      if (!start) return; // tables that span packets aren't (and needn't be) followed
      const ptr = payload[0];
      const sec = payload.subarray(1 + ptr);
      if (pid === 0) this.pat(sec);
      else this.pmt(sec);
      return;
    }
    if (pid === this.audioPid) {
      if (start) this.audioHead = payload.slice();
      else if (this.audioHead !== null) {
        const h = new Uint8Array(this.audioHead.length + payload.length);
        h.set(this.audioHead);
        h.set(payload, this.audioHead.length);
        this.audioHead = h;
      } else {
        out.push({
          kind: "audio",
          codec: this.audioCodec,
          data: payload.slice(),
        });
        return;
      }
      const skip = pesPayload(this.audioHead);
      if (skip < 0) {
        if (this.audioHead.length >= 9) this.audioHead = null; // not a PES: dropped up to the next
        return;
      }
      if (this.audioHead.length < skip) return;
      const data = this.audioHead.subarray(skip);
      this.audioHead = null;
      if (data.length)
        out.push({ kind: "audio", codec: this.audioCodec, data });
      return;
    }
    if (pid === this.id3Pid) {
      if (start) {
        this.flushId3(out);
      } else if (this.id3.length === 0) return;
      if (this.id3Size + payload.length > ID3_MAX) {
        this.id3 = [];
        this.id3Size = 0;
        return;
      }
      this.id3.push(payload.slice());
      this.id3Size += payload.length;
    }
  }

  private flushId3(out: TsPacket[]): void {
    if (this.id3.length === 0) return;
    const all = new Uint8Array(this.id3Size);
    let at = 0;
    for (const c of this.id3) {
      all.set(c, at);
      at += c.length;
    }
    this.id3 = [];
    this.id3Size = 0;
    const skip = pesPayload(all);
    if (skip >= 0 && skip < all.length)
      out.push({ kind: "id3", data: all.subarray(skip) });
  }

  /** The program association table: the first program's map. */
  private pat(s: Uint8Array): void {
    if (s.length < 8 || s[0] !== 0) return;
    const len = ((s[1] & 0x0f) << 8) | s[2];
    const end = Math.min(s.length, 3 + len - 4);
    for (let k = 8; k + 4 <= end; k += 4) {
      const program = (s[k] << 8) | s[k + 1];
      if (program === 0) continue; // the network PID
      this.pmtPid = ((s[k + 2] & 0x1f) << 8) | s[k + 3];
      return;
    }
  }

  /** The program map: which PID is the audio, and which the metadata. */
  private pmt(s: Uint8Array): void {
    if (s.length < 12 || s[0] !== 2) return;
    const len = ((s[1] & 0x0f) << 8) | s[2];
    const end = Math.min(s.length, 3 + len - 4);
    let k = 12 + (((s[10] & 0x0f) << 8) | s[11]);
    const other: number[] = [];
    let audio = -1,
      codec: TsAudio = "aac",
      id3 = -1;
    while (k + 5 <= end) {
      const type = s[k];
      const pid = ((s[k + 1] & 0x1f) << 8) | s[k + 2];
      const info = ((s[k + 3] & 0x0f) << 8) | s[k + 4];
      if (audio < 0 && type === 0x0f) audio = pid;
      else if (audio < 0 && (type === 0x03 || type === 0x04)) {
        audio = pid;
        codec = "mpeg";
      } else if (type === 0x15 && id3 < 0) id3 = pid;
      else other.push(type);
      k += 5 + info;
    }
    if (audio !== this.audioPid) this.audioHead = null;
    this.audioPid = audio;
    this.audioCodec = codec;
    this.id3Pid = id3;
    this.other = other;
  }
}
