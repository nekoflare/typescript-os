// A directory of videos, and what's expected of them: manifest.json, a list
// of { name, what, file, width, height, chroma, depth, kinds, pictures }:
// `pictures` has a line for each picture in output order, the MD5s of its
// planes (Y, Cb, Cr) as they're seen, 16 bits little endian where `depth` is
// more than 8. A video that's others joined has `parts`, their names,
// instead; one that ffmpeg can't decode has `twin`, the file that it can, which
// comes to the same pictures (not in git).
import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** What corpus.mjs makes; not in git. */
export const MADE = new URL("../../tmp/corpus/", import.meta.url);
/** The few that are. */
export const VIDEOS = new URL("../videos/", import.meta.url);

/** The manifest of `directory`: name to entry. */
export function readManifest(directory) {
  const file = new URL("manifest.json", directory);
  if (!existsSync(file)) return new Map();
  const { videos } = JSON.parse(readFileSync(file, "utf8"));
  return new Map(videos.map((v) => [v.name, v]));
}

export function writeManifest(directory, entries) {
  writeFileSync(
    new URL("manifest.json", directory),
    `${JSON.stringify({ videos: [...entries.values()] }, null, 1)}\n`,
  );
}

/** What's expected of `entry`: a { format, sums } for each picture. */
export function expected(manifest, entry) {
  if (entry.parts)
    return entry.parts.flatMap((p) => expected(manifest, manifest.get(p)));
  const { width, height, chroma, depth } = entry;
  const format = { width, height, chroma, depth };
  return entry.pictures.map((line) => ({ format, sums: line.split(" ") }));
}
