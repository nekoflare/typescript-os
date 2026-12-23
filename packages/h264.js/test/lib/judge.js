// The judge: what ffmpeg decodes of a stream, to the last bit.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { frames } from "./stream.js";

const LIMIT = 1 << 30;

/** Run a program; what it wrote to its standard output and error. */
export function run(program, args, input) {
  const done = spawnSync(program, args, { maxBuffer: LIMIT, input });
  if (done.error) throw done.error;
  return {
    ok: done.status === 0,
    out: done.stdout,
    err: done.stderr.toString(),
  };
}

export function haveFfmpeg() {
  return spawnSync("ffmpeg", ["-version"]).error === undefined;
}

export const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");

/** The planes of a picture as `format` ({ width, height, chroma, depth }) has them: { name, width, height }. */
export function planesOf(format) {
  const { width, height, chroma } = format;
  const planes = [{ name: "Y", width, height }];
  if (chroma !== 0) {
    const w = chroma === 3 ? width : width >> 1;
    const h = chroma === 1 ? height >> 1 : height;
    planes.push({ name: "Cb", width: w, height: h });
    planes.push({ name: "Cr", width: w, height: h });
  }
  return planes;
}

/** The format of the frames of an SPS (stream.js's). ffmpeg has one bit depth for all planes. */
export function formatOf(sps) {
  return {
    width: sps.width,
    height: sps.height,
    chroma: sps.chroma,
    depth: Math.max(sps.depthY, sps.depthC),
  };
}

/**
 * What ffmpeg decodes of the Annex B stream in `file`, in output order:
 * for each picture its planes' samples (Buffers, without padding; 16 bits
 * little endian where the stream has more than 8). `deblock` false: before
 * the loop filter. Throws if ffmpeg finds anything wrong with the stream,
 * unless `damaged`.
 */
export function judge(file, { deblock = true, damaged = false } = {}) {
  const list = frames(readFileSync(file));
  const format = formatOf(list[0].sps);
  for (const f of list)
    if (JSON.stringify(formatOf(f.sps)) !== JSON.stringify(format))
      throw new Error(`${file}: its pictures aren't all of one format`);
  const done = run("ffmpeg", [
    ...["-v", "error", "-nostdin", "-threads", "1"],
    // Its C code: the assembly isn't exact for all weights in high bit depths.
    ...["-cpuflags", "0"],
    // unaligned: crop to the sample on the left. strict: pictures wait as
    // long as the specification lets them, rather than as ffmpeg guesses.
    ...["-flags", "+bitexact+unaligned", "-strict", "1"],
    ...(deblock ? [] : ["-skip_loop_filter", "all"]),
    ...["-f", "h264", "-i", file],
    ...["-map", "0:v", "-fps_mode", "passthrough", "-f", "rawvideo", "-"],
  ]);
  // It says this of a frame that slides out of the references with only one
  // field left: it takes both away. Nothing's wrong.
  const err = done.err.replace(
    /.*(mmco: unref short failure|Last message repeated \d+ times)\n/g,
    "",
  );
  if (!damaged && (!done.ok || err !== ""))
    throw new Error(`${file}: ffmpeg says: ${err.trim()}`);
  const planes = planesOf(format);
  const bytes = format.depth > 8 ? 2 : 1;
  const size = (p) => p.width * p.height * bytes;
  // Of monochrome streams ffmpeg makes grey 4:2:0 ones.
  const extra =
    format.chroma === 0
      ? 2 * ((format.width + 1) >> 1) * ((format.height + 1) >> 1) * bytes
      : 0;
  const whole = planes.reduce((sum, p) => sum + size(p), extra);
  if (done.out.length % whole !== 0)
    throw new Error(
      `${file}: ${done.out.length} bytes aren't pictures of ${whole} each`,
    );
  const pictures = [];
  for (let at = 0; at < done.out.length; at += whole) {
    let from = at;
    pictures.push(
      planes.map((p) => done.out.subarray(from, (from += size(p)))),
    );
  }
  return { format, frames: list.length, pictures };
}

/** The expected pictures as manifests have them: a line for each, its planes' MD5s. */
export const sums = (pictures) =>
  pictures.map((planes) => planes.map(md5).join(" "));
