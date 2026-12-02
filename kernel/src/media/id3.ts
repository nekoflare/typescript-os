// ID3v2 tags (2.2, 2.3 and 2.4): what's playing, from an MP3's or an AAC
// file's start, or HLS's timed metadata. Only the title, the artist and the
// album are read (TIT2, TPE1, TALB; TT2, TP1, TAL in 2.2), and a TXXX
// "StreamTitle" as some radios send it.

export type Tags = { title?: string; artist?: string; album?: string };

/** The text frames of a whole tag ("ID3" and all); {} for what isn't one. */
export function readId3(d: Uint8Array): Tags {
  const tags: Tags = {};
  if (d.length < 10 || d[0] !== 0x49 || d[1] !== 0x44 || d[2] !== 0x33)
    return tags;
  const version = d[3],
    flags = d[5];
  if (version < 2 || version > 4) return tags;
  let body = d.subarray(10, Math.min(d.length, 10 + syncsafe(d, 6)));
  // Unsynchronisation of the whole tag (2.2, 2.3): FF 00 is FF.
  if (flags & 0x80 && version < 4) body = resync(body);
  let at = 0;
  if (flags & 0x40 && version === 3 && body.length >= 4)
    at = 4 + ((body[0] << 24) | (body[1] << 16) | (body[2] << 8) | body[3]);
  else if (flags & 0x40 && version === 4 && body.length >= 4)
    at = syncsafe(body, 0);
  const idLen = version === 2 ? 3 : 4,
    headLen = version === 2 ? 6 : 10;
  while (at + headLen <= body.length && body[at] !== 0) {
    let id = "";
    for (let k = 0; k < idLen; k++) id += String.fromCharCode(body[at + k]);
    const size =
      version === 2
        ? (body[at + 3] << 16) | (body[at + 4] << 8) | body[at + 5]
        : version === 4
          ? syncsafe(body, at + 4)
          : ((body[at + 4] << 24) |
              (body[at + 5] << 16) |
              (body[at + 6] << 8) |
              body[at + 7]) >>>
            0;
    const frameFlags = version === 2 ? 0 : body[at + 9];
    const start = at + headLen;
    if (size <= 0 || start + size > body.length) break;
    let f = body.subarray(start, start + size);
    at = start + size;
    // 2.4's per frame: a data length indicator, unsynchronisation; compressed and encrypted frames are left.
    if (version === 4) {
      if (frameFlags & 0x0c) continue;
      if (frameFlags & 0x01) f = f.subarray(4);
      if (frameFlags & 0x02) f = resync(f);
    } else if (version === 3 && frameFlags & 0xc0) continue;
    if (id === "TIT2" || id === "TT2") tags.title = text(f);
    else if (id === "TPE1" || id === "TP1") tags.artist = text(f);
    else if (id === "TALB" || id === "TAL") tags.album = text(f);
    else if (id === "TXXX" || id === "TXX") {
      // A description, then the value, each ended as the encoding ends strings.
      const [desc, value] = text(f).split("\0");
      if (
        desc !== undefined &&
        value !== undefined &&
        desc.toLowerCase() === "streamtitle"
      )
        tags.title = value;
    }
  }
  return tags;
}

function syncsafe(d: Uint8Array, at: number): number {
  return (
    ((d[at] & 0x7f) << 21) |
    ((d[at + 1] & 0x7f) << 14) |
    ((d[at + 2] & 0x7f) << 7) |
    (d[at + 3] & 0x7f)
  );
}

function resync(d: Uint8Array): Uint8Array {
  const out = new Uint8Array(d.length);
  let n = 0;
  for (let k = 0; k < d.length; k++) {
    out[n++] = d[k];
    if (d[k] === 0xff && d[k + 1] === 0) k++;
  }
  return out.subarray(0, n);
}

/** A text frame's text: its encoding byte, then Latin-1, UTF-16 (with a BOM, or big-endian) or UTF-8. Strings it holds are joined with NULs; the trailing ones go. */
function text(f: Uint8Array): string {
  if (f.length === 0) return "";
  const enc = f[0],
    d = f.subarray(1);
  let s = "";
  if (enc === 1 || enc === 2) {
    let little = false,
      k = 0;
    for (; k + 1 < d.length; k += 2) {
      const c = little ? d[k] | (d[k + 1] << 8) : (d[k] << 8) | d[k + 1];
      if (c === 0xfeff && (enc === 1 || k === 0)) continue;
      if (c === 0xfffe) {
        little = !little;
        continue;
      }
      s += String.fromCharCode(c);
    }
  } else if (enc === 3) s = new TextDecoder().decode(d);
  else for (let k = 0; k < d.length; k++) s += String.fromCharCode(d[k]);
  return s.replace(/\0+$/, "").trim();
}
