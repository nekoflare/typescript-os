// Playlists: HLS's (RFC 8216: a multivariant playlist's variants, a media
// playlist's segments), and the plain lists internet radios hand out (M3U,
// PLS) that only say where the stream is. URIs are as written; the caller
// resolves them against where the playlist came from.

export class PlaylistError extends Error {}

export type Variant = { uri: string; bandwidth: number; codecs: string };

export type Segment = {
  uri: string;
  /** Seconds. */
  duration: number;
  /** Its media sequence number. */
  sequence: number;
  /** A #EXT-X-DISCONTINUITY before it: its timestamps, maybe its format, start over. */
  discontinuity: boolean;
};

export type Playlist =
  | { kind: "variants"; variants: Variant[] }
  | {
      kind: "media";
      /** Seconds; how often a live playlist is loaded again. */
      targetDuration: number;
      segments: Segment[];
      /** #EXT-X-ENDLIST: no more will come (not live). */
      ended: boolean;
      /** Why it can't be played, if so (encryption, fMP4). */
      unsupported: string | null;
    }
  | { kind: "list"; entries: { uri: string; title: string }[] };

/** The most lines, and segments or entries, a playlist may have. */
const LINES_MAX = 100000;

/** An HLS playlist, an M3U or a PLS file, by its content. */
export function parsePlaylist(text: string): Playlist {
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n|\r/)
    .map((l) => l.trim());
  if (lines.length > LINES_MAX) throw new PlaylistError("a playlist too long");
  if (lines.some((l) => /^\[playlist\]$/i.test(l))) return parsePls(lines);
  const hls =
    lines[0] === "#EXTM3U" && lines.some((l) => l.startsWith("#EXT-X-"));
  if (!hls) {
    // A plain M3U: URIs, each maybe after an #EXTINF with its title.
    const entries: { uri: string; title: string }[] = [];
    let title = "";
    for (const l of lines) {
      if (l.startsWith("#EXTINF:")) title = l.slice(l.indexOf(",") + 1).trim();
      else if (l !== "" && !l.startsWith("#")) {
        entries.push({ uri: l, title });
        title = "";
      }
    }
    if (entries.length === 0) throw new PlaylistError("an empty playlist");
    return { kind: "list", entries };
  }
  if (lines.some((l) => l.startsWith("#EXT-X-STREAM-INF:"))) {
    const variants: Variant[] = [];
    for (let k = 0; k < lines.length; k++) {
      if (!lines[k].startsWith("#EXT-X-STREAM-INF:")) continue;
      const attrs = attributes(lines[k].slice(18));
      let j = k + 1;
      while (j < lines.length && (lines[j] === "" || lines[j].startsWith("#")))
        j++;
      if (j < lines.length)
        variants.push({
          uri: lines[j],
          bandwidth: Number(attrs.BANDWIDTH) || 0,
          codecs: attrs.CODECS ?? "",
        });
    }
    if (variants.length === 0)
      throw new PlaylistError("a multivariant playlist without variants");
    return { kind: "variants", variants };
  }
  let targetDuration = 10,
    sequence = 0,
    ended = false,
    unsupported: string | null = null;
  let duration = 0,
    discontinuity = false;
  const segments: Segment[] = [];
  for (const l of lines) {
    if (l.startsWith("#EXT-X-TARGETDURATION:"))
      targetDuration = Math.max(1, Number(l.slice(22)) || 10);
    else if (l.startsWith("#EXT-X-MEDIA-SEQUENCE:"))
      sequence = Number(l.slice(22)) || 0;
    else if (l.startsWith("#EXTINF:")) duration = parseFloat(l.slice(8)) || 0;
    else if (l === "#EXT-X-DISCONTINUITY") discontinuity = true;
    else if (l === "#EXT-X-ENDLIST") ended = true;
    else if (l.startsWith("#EXT-X-KEY:")) {
      const m = attributes(l.slice(11)).METHOD;
      if (m !== undefined && m !== "NONE")
        unsupported = `encrypted segments (${m})`;
    } else if (l.startsWith("#EXT-X-MAP:"))
      unsupported = "fragmented MP4 segments";
    else if (l !== "" && !l.startsWith("#")) {
      segments.push({
        uri: l,
        duration,
        sequence: sequence + segments.length,
        discontinuity,
      });
      duration = 0;
      discontinuity = false;
    }
  }
  return { kind: "media", targetDuration, segments, ended, unsupported };
}

/** A PLS file: File1=..., Title1=... */
function parsePls(lines: string[]): Playlist {
  const files = new Map<number, string>(),
    titles = new Map<number, string>();
  for (const l of lines) {
    const m = /^(File|Title)(\d+)=(.*)$/i.exec(l);
    if (m === null) continue;
    (m[1].toLowerCase() === "file" ? files : titles).set(
      Number(m[2]),
      m[3].trim(),
    );
  }
  const entries = [...files.keys()]
    .sort((a, b) => a - b)
    .map((k) => ({ uri: files.get(k)!, title: titles.get(k) ?? "" }));
  if (entries.length === 0) throw new PlaylistError("an empty playlist");
  return { kind: "list", entries };
}

/** An attribute list: NAME=value,NAME="quoted, value",... */
function attributes(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  for (let m = re.exec(s); m !== null; m = re.exec(s))
    out[m[1]] = m[2].startsWith('"') ? m[2].slice(1, -1) : m[2];
  return out;
}

/**
 * The variant to play: of those that are only audio (by their codecs, when
 * they say), the one with the most bandwidth: AAC-LC rather than HE-AAC,
 * whose high band isn't decoded.
 */
export function pickVariant(variants: Variant[]): Variant {
  const audio = variants.filter(
    (v) =>
      v.codecs !== "" &&
      v.codecs.split(",").every((c) => c.trim().startsWith("mp4a")),
  );
  const pool = audio.length ? audio : variants;
  return pool.reduce((a, b) => (b.bandwidth > a.bandwidth ? b : a));
}
