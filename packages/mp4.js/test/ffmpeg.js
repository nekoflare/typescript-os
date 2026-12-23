// Files made by ffmpeg, in ../tmp/files, and what ffprobe says of them.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const there =
  spawnSync("ffmpeg", ["-version"]).status === 0 &&
  spawnSync("ffprobe", ["-version"]).status === 0;

export const dir = fileURLToPath(new URL("../tmp/files/", import.meta.url));

/** The file `name`, made by ffmpeg with these arguments if it isn't there yet. */
export function make(name, args) {
  const path = dir + name;
  if (existsSync(path)) return path;
  mkdirSync(dir, { recursive: true });
  const partial = `${dir}partial-${name}`;
  const common = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];
  execFileSync(
    "ffmpeg",
    [...common, ...args, "-threads", "2", "-bitexact", partial],
    { timeout: 60000 },
  );
  renameSync(partial, path);
  return path;
}

/** Its streams, each with its packets. */
export function probe(path, ...options) {
  const json = execFileSync(
    "ffprobe",
    [
      ...["-hide_banner", "-loglevel", "error", ...options],
      ...["-show_streams", "-show_packets", "-of", "json", path],
    ],
    { maxBuffer: 1 << 28, timeout: 60000 },
  );
  const { streams, packets } = JSON.parse(json);
  for (const stream of streams) {
    stream.packets = packets.filter((p) => p.stream_index === stream.index);
  }
  return streams;
}
