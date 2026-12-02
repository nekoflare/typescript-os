// Sound, whatever it's in: WAV, AAC (ADTS), Ogg Vorbis, or an MPEG
// transport stream with AAC in it (HLS's segments). What it is is told by
// its first bytes (after an ID3 tag, if there's one), not by a name or a
// Content-Type. Bytes go in as they come; samples come out, with their
// rate, ready for an AudioStream, and what's playing, as tags say it.
//
//   const dec = new AudioDecoder();
//   for await (const bytes of body) for (const pcm of dec.push(bytes)) await stream.write(pcm.samples);
//   for (const pcm of dec.end()) ...

import { WavReader } from "@/aud/wav";
import { AacDecoder, AacError, AdtsReader, id3Length } from "./aac";
import type { AdtsFrame } from "./aac";
import { readId3 } from "./id3";
import type { Tags } from "./id3";
import { TsDemuxer } from "./mpegts";
import { OggReader, vorbisComments } from "./ogg";
import type { OggPacket } from "./ogg";
import { VorbisDecoder, vorbisToStereo } from "./vorbis";

export class AudioError extends Error {}

/** Samples, interleaved (1 or 2 channels; a WAV's may be more), at a rate; and what they're of, as it was said when they were decoded (a chained Ogg's next song, a station's next title). */
export type Pcm = {
  samples: Float32Array | Int16Array;
  rate: number;
  channels: number;
  description: string;
  tags: Tags;
};

export type Format = "wav" | "aac" | "ogg" | "ts";

/** Damaged frames in a row before the stream is given up on (each plays as silence). */
const DAMAGED_MAX = 50;
/** The most of a leading ID3 tag that's kept to be read (pictures can make them megabytes). */
const TAG_MAX = 1 << 20;

export class AudioDecoder {
  format: Format | null = null;
  /** What it is, once that's known: "AAC 48 kHz", "Vorbis 44.1 kHz mono", "WAV 16-bit 44.1 kHz". */
  description = "";
  /** What's playing, from tags (the samples carry what it was when they were decoded). */
  tags: Tags = {};
  /** Seconds given out, and the bytes they came from: the stream's bytes a second, for estimating. */
  seconds = 0;
  bytes = 0;
  /** Where the first byte of sound is (after a leading tag, or a WAV's header). */
  start = 0;
  /** Frames that couldn't be decoded (played as silence). */
  damaged = 0;
  private damagedRun = 0;
  private head = new Uint8Array(0);
  private skipTag = 0;
  private wav: WavReader | null = null;
  private adts: AdtsReader | null = null;
  private aac: AacDecoder | null = null;
  private ts: TsDemuxer | null = null;
  private ogg: OggReader | null = null;
  private vorbis: VorbisDecoder | null = null;
  private vorbisHeaders: Uint8Array[] = [];

  push(bytes: Uint8Array): Pcm[] {
    const out: Pcm[] = [];
    if (this.format === null) {
      bytes = this.sniff(bytes, false);
      if (this.format === null) return out;
    }
    this.bytes += bytes.length;
    this.feed(bytes, out, false);
    return out;
  }

  /** What's left at the stream's end. */
  end(): Pcm[] {
    const out: Pcm[] = [];
    if (this.format === null) {
      const rest = this.sniff(new Uint8Array(0), true);
      if (this.format === null) {
        if (this.head.length || this.start > 0)
          throw new AudioError(
            "this isn't a sound file it plays (WAV, AAC, Ogg Vorbis, MPEG-TS)",
          );
        return out;
      }
      this.feed(rest, out, true);
    }
    this.feed(new Uint8Array(0), out, true);
    return out;
  }

  /** The next bytes are from elsewhere in the stream (a seek): what's half read goes, and its sync is found again. */
  seek(): void {
    this.adts = this.adts !== null ? new AdtsReader() : null;
    this.aac?.reset();
    this.ts = this.ts !== null ? new TsDemuxer() : null;
    this.ogg?.seek();
    this.vorbis?.reset();
    this.damagedRun = 0;
  }

  /** Seconds the stream lasts, if a header says, or else as estimated from its size and what's been decoded (null: no idea yet). */
  duration(size: number): number | null {
    const w = this.wav?.format;
    if (w != null && w.dataBytes !== null)
      return w.dataBytes / w.blockAlign / w.rate;
    if (this.seconds < 1 || this.bytes === 0) return null;
    return ((size - this.start) * this.seconds) / this.bytes;
  }

  /** Where to read from to play from `fraction` of the way (0 to 1) of `size` bytes, and when that is. */
  seekTarget(fraction: number, size: number): { offset: number; time: number } {
    const w = this.wav?.format;
    if (this.wav !== null && w != null && w.dataBytes !== null) {
      const at =
        Math.floor((fraction * w.dataBytes) / w.blockAlign) * w.blockAlign;
      this.wav.seekData(at);
      return {
        offset: this.wav.dataStart + at,
        time: at / w.blockAlign / w.rate,
      };
    }
    const d = this.duration(size) ?? 0;
    this.seek();
    return {
      offset: this.start + Math.floor(fraction * (size - this.start)),
      time: fraction * d,
    };
  }

  /** Bytes buffered until what they are can be told; the rest of them once it can. */
  private sniff(bytes: Uint8Array, end: boolean): Uint8Array {
    // A leading ID3 tag: read (if it isn't huge), and skipped.
    if (this.skipTag > 0) {
      const n = Math.min(this.skipTag, bytes.length);
      this.skipTag -= n;
      bytes = bytes.subarray(n);
      if (this.skipTag > 0) return bytes;
    }
    const d = this.head.length ? concat(this.head, bytes) : bytes;
    const tag = id3Length(d, 0);
    if (tag === -1 && !end) {
      this.head = d.slice();
      return new Uint8Array(0);
    }
    if (tag > 0) {
      if (tag <= TAG_MAX && d.length < tag && !end) {
        this.head = d.slice();
        return new Uint8Array(0);
      }
      if (d.length >= tag) this.setTags(readId3(d.subarray(0, tag)));
      this.start += tag;
      this.head = new Uint8Array(0);
      if (d.length < tag) {
        this.skipTag = tag - d.length;
        return new Uint8Array(0);
      }
      return this.sniff(d.slice(tag), end);
    }
    if (d.length < 376 && !end) {
      this.head = d.slice();
      return new Uint8Array(0);
    }
    this.head = new Uint8Array(0);
    const str = (at: number, n: number) =>
      String.fromCharCode(...d.subarray(at, at + n));
    if (str(0, 4) === "RIFF" && str(8, 4) === "WAVE") {
      this.format = "wav";
      this.wav = new WavReader();
    } else if (str(0, 4) === "OggS") {
      this.format = "ogg";
      this.ogg = new OggReader();
    } else if (d[0] === 0x47 && (d.length < 189 || d[188] === 0x47)) {
      this.format = "ts";
      this.ts = new TsDemuxer();
      this.adts = new AdtsReader();
    } else {
      // Frames: ADTS (layer 0) or MPEG audio, at the start or soon after (a stream joined mid-frame).
      for (let k = 0; k + 1 < Math.min(d.length, 8192); k++) {
        if (d[k] !== 0xff || (d[k + 1] & 0xe0) !== 0xe0) continue;
        if ((d[k + 1] & 0x16) === 0x10) {
          this.format = "aac";
          this.adts = new AdtsReader();
          break;
        }
        if (
          (d[k + 1] & 0x06) !== 0 &&
          (d[k + 2] & 0xf0) !== 0xf0 &&
          (d[k + 2] & 0x0c) !== 0x0c
        )
          throw new AudioError("MP3 isn't supported yet");
      }
      if (this.format === null) {
        if (d.length === 0) return d;
        throw new AudioError(
          "this isn't a sound file it plays (WAV, AAC, Ogg Vorbis, MPEG-TS)",
        );
      }
    }
    return d;
  }

  private feed(bytes: Uint8Array, out: Pcm[], end: boolean): void {
    switch (this.format) {
      case "wav": {
        const w = this.wav!;
        const s = w.push(bytes);
        const f = w.format;
        if (f !== null && this.description === "") {
          this.description = `WAV ${f.codec === 3 ? "float" : `${f.bits}-bit`} ${khz(f.rate)}${chans(f.channels)}`;
          this.start = w.dataStart;
        }
        if (s !== null && f !== null) this.emit(out, s, f.rate, f.channels);
        return;
      }
      case "aac":
        this.frames(this.adts!.push(bytes, end), out);
        this.takeAdtsTags();
        return;
      case "ts": {
        const packets = this.ts!.push(bytes);
        if (end) packets.push(...this.ts!.end());
        for (const p of packets) {
          if (p.kind === "id3") this.setTags(readId3(p.data));
          else if (p.codec === "mpeg")
            throw new AudioError("MP3 isn't supported yet");
          else this.frames(this.adts!.push(p.data), out);
        }
        if (end) this.frames(this.adts!.push(new Uint8Array(0), true), out);
        return;
      }
      case "ogg":
        for (const p of this.ogg!.push(bytes)) this.oggPacket(p, out);
        return;
    }
  }

  private frames(frames: AdtsFrame[], out: Pcm[]): void {
    for (const f of frames) {
      if (
        this.aac === null ||
        this.aac.rate !== f.header.rate ||
        (f.header.channelConfig === 1) !== (this.aac.channels === 1)
      ) {
        this.aac = new AacDecoder(f.header);
        this.description = `AAC ${khz(this.aac.rate)}${chans(this.aac.channels)}`;
      }
      let pcm: Float32Array;
      try {
        pcm = this.aac.decode(f);
        this.damagedRun = 0;
      } catch (e) {
        if (!(e instanceof AacError)) throw e;
        if (++this.damagedRun > DAMAGED_MAX)
          throw new AudioError(`the AAC is damaged: ${e.message}`);
        this.damaged++;
        this.aac.reset();
        pcm = new Float32Array(1024 * this.aac.channels);
      }
      if (this.aac.sbr && !this.description.includes("HE-AAC"))
        this.description = `HE-AAC ${khz(this.aac.rate)}${chans(this.aac.channels)} (no SBR: its high band isn't decoded)`;
      this.emit(out, pcm, this.aac.rate, this.aac.channels);
    }
  }

  private takeAdtsTags(): void {
    const r = this.adts!;
    for (const t of r.tags) this.setTags(readId3(t));
    r.tags = [];
  }

  private oggPacket(p: OggPacket, out: Pcm[]): void {
    const d = p.data;
    if (p.bos) {
      // A new stream: its codec, by its first packet.
      this.vorbis = null;
      this.vorbisHeaders = [];
      const magic = String.fromCharCode(...d.subarray(0, 8));
      if (magic.startsWith("OpusHead"))
        throw new AudioError("Opus isn't supported yet");
      if (magic.startsWith("\x7fFLAC") || magic.startsWith("fLaC"))
        throw new AudioError("FLAC isn't supported yet");
      if (!magic.startsWith("\x01vorbis"))
        throw new AudioError("an Ogg stream of a codec it doesn't know");
    }
    if (this.vorbis === null) {
      this.vorbisHeaders.push(d);
      if (this.vorbisHeaders.length < 3) return;
      const [id, comment, setup] = this.vorbisHeaders;
      this.vorbis = new VorbisDecoder(id, comment, setup);
      const c = vorbisComments(comment, 7);
      this.setTags({ title: c.TITLE, artist: c.ARTIST, album: c.ALBUM });
      this.description = `Vorbis ${khz(this.vorbis.rate)}${chans(this.vorbis.channels)}`;
      return;
    }
    const v = this.vorbis;
    const pcm = vorbisToStereo(v.decode(d), v.channels);
    if (pcm.length) this.emit(out, pcm, v.rate, Math.min(2, v.channels));
  }

  private emit(
    out: Pcm[],
    samples: Float32Array | Int16Array,
    rate: number,
    channels: number,
  ): void {
    this.seconds += samples.length / channels / rate;
    out.push({
      samples,
      rate,
      channels,
      description: this.description,
      tags: this.tags,
    });
  }

  private setTags(t: Tags): void {
    if (t.title === undefined && t.artist === undefined) return;
    if (t.title === this.tags.title && t.artist === this.tags.artist) return;
    this.tags = t;
  }
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

const khz = (rate: number) => `${rate / 1000} kHz`;
const chans = (n: number) => (n === 1 ? " mono" : n === 2 ? "" : ` ${n} ch`);
