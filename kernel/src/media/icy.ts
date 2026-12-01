// SHOUTcast's and Icecast's metadata, in a stream asked for with
// "Icy-MetaData: 1": after every `icy-metaint` bytes of sound, a byte
// saying how many 16-byte blocks of text follow (StreamTitle='...';), most
// often none. The sound comes out without it; the titles, as they change.
//
//   const icy = new IcySplitter(Number(res.header("icy-metaint")));
//   const { audio, title } = icy.push(bytes);

export class IcySplitter {
  /** Sound bytes before the next metadata. */
  private left: number;
  /** The metadata being read: its length (-1: its length byte is next), and what's come of it. */
  private metaLen = -1;
  private meta: number[] = [];

  constructor(private readonly interval: number) {
    this.left = interval;
  }

  /** The sound in `bytes`, and the last title they finish (null if none). */
  push(bytes: Uint8Array): { audio: Uint8Array[]; title: string | null } {
    const audio: Uint8Array[] = [];
    let title: string | null = null;
    let at = 0;
    while (at < bytes.length) {
      if (this.left > 0) {
        const n = Math.min(this.left, bytes.length - at);
        audio.push(bytes.subarray(at, at + n));
        this.left -= n;
        at += n;
        continue;
      }
      if (this.metaLen < 0) {
        this.metaLen = bytes[at++] * 16;
        this.meta = [];
      }
      const n = Math.min(this.metaLen - this.meta.length, bytes.length - at);
      for (let k = 0; k < n; k++) this.meta.push(bytes[at + k]);
      at += n;
      if (this.meta.length === this.metaLen) {
        if (this.metaLen > 0) title = streamTitle(this.meta) ?? title;
        this.metaLen = -1;
        this.left = this.interval;
      }
    }
    return { audio, title };
  }
}

/** StreamTitle='...'; out of a metadata block: UTF-8 if it is that, else Latin-1. */
function streamTitle(meta: number[]): string | null {
  let end = meta.length;
  while (end > 0 && meta[end - 1] === 0) end--;
  const bytes = new Uint8Array(meta.slice(0, end));
  let text = new TextDecoder().decode(bytes);
  if (text.includes("\uFFFD")) text = String.fromCharCode(...bytes);
  const m = /StreamTitle='([\s\S]*?)';/.exec(text);
  return m === null ? null : m[1].trim();
}
