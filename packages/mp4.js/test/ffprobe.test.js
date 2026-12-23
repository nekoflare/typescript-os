// Files ffmpeg makes, and ffprobe the judge of what's in them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { find, join, u16, u32, u64, withMoov } from "./boxes.js";
import { load, memory } from "./dist.js";
import { dir, make, probe, there } from "./ffmpeg.js";

const { openMp4 } = await load("index.js");

const VIDEO = ["-f", "lavfi", "-i", "testsrc2=s=160x120:r=25:d=2"];
const TONE = ["-f", "lavfi", "-i", "sine=440:r=44100:d=2"];
const X264 = ["-c:v", "libx264", "-preset", "veryfast", "-g", "12"];
X264.push("-bf", "3");
const AAC = ["-c:a", "aac"];
const BOTH = [...VIDEO, ...TONE, ...X264, ...AAC];
const FRAGMENTS = "+frag_keyframe+empty_moov";

/** Everything ffprobe says of each packet, and its bytes, against ours. `options.shift`: by how much ffprobe's times are later. */
async function compare(path, options = {}) {
  const bytes = readFileSync(path);
  const movie = await openMp4(memory(bytes));
  assert.deepEqual(movie.problems, []);
  const streams = probe(
    path,
    ...["-show_data_hash", "MD5"],
    ...(options.probe ?? []),
  );
  assert.equal(movie.tracks.length, streams.length);
  for (const [k, stream] of streams.entries()) {
    const track = movie.tracks[k];
    const { packets } = stream;
    const base = Number(stream.time_base.split("/")[1]);
    assert.equal(track.id, Number(stream.id));
    assert.equal(track.timescale, base);
    assert.equal(track.language, stream.tags?.language ?? "und");
    assert.equal(track.codec.format, stream.codec_tag_string);
    if (stream.codec_type === "video") {
      assert.equal(track.kind, "video");
      assert.equal(track.width, stream.width);
      assert.equal(track.height, stream.height);
    } else if (stream.codec_type === "audio") {
      assert.equal(track.kind, "audio");
      assert.equal(track.channels, stream.channels);
      assert.equal(track.sampleRate, Number(stream.sample_rate));
    }
    // ffprobe leaves out what a text track has where nothing is said.
    if (track.kind !== "text") assert.equal(track.sampleCount, packets.length);
    let i = 0;
    for (const [j, packet] of packets.entries()) {
      while (track.offsets[i] !== Number(packet.pos)) {
        assert.equal(track.kind, "text");
        i++;
      }
      const where = `${path}: track ${k}, sample ${i}`;
      const { decodeTimes, compositionOffsets } = track;
      const time = track.time(i) * base;
      assert.ok(Math.abs(time - Math.round(time)) < 1e-4, where);
      const shift = options.shift?.[k] ?? 0;
      assert.equal(Math.round(time) + shift, packet.pts, where);
      if (!options.decodeTimes) {
        const decoded = Math.round(track.decodeTime(i) * base);
        assert.equal(decoded, packet.dts, where);
      } else {
        // ffmpeg moves decoding times to before the times they're shown at.
        assert.equal(
          decodeTimes[i] - decodeTimes[0],
          packet.dts - packets[0].dts,
          where,
        );
      }
      assert.equal(typeof compositionOffsets[i], "number");
      const next = i + 1 < track.sampleCount ? decodeTimes[i + 1] : null;
      if (options.unknown && track.durations[i] === 0) {
        // The file doesn't say, and the next one's time doesn't either:
        // ffprobe guesses.
        assert.ok(next === null || next === decodeTimes[i], where);
        i++;
        continue;
      }
      // The last frame's is cut in the file; ffprobe takes a whole one's.
      if (!(options.lastWhole && j === packets.length - 1)) {
        assert.equal(track.durations[i], packet.duration, where);
      }
      assert.equal(track.sizes[i], Number(packet.size), where);
      assert.equal(track.sync[i] === 1, packet.flags[0] === "K", where);
      // (Of two samples of one time it leaves one out.)
      if (!options.probe && !options.unknown) {
        assert.equal(!track.shown(i), packet.flags[1] === "D", where);
      }
      const data = await movie.read(track, i);
      const hash = createHash("md5").update(data).digest("hex");
      assert.equal(`MD5:${hash}`, packet.data_hash, where);
      i++;
    }
  }
  return { movie, streams, bytes };
}

function tests(name, file, args, options, more) {
  test(name, { skip: !there && "there's no ffmpeg" }, async () => {
    const result = await compare(make(file, args), options);
    await more?.(result);
  });
}

tests("H.264 with B pictures, and AAC", "plain.mp4", BOTH, {}, (r) => {
  const [video, audio] = r.movie.tracks;
  assert.equal(r.movie.brand, "isom");
  assert.equal(r.movie.duration, 2);
  assert.equal(video.codec.name, "avc1.64000b");
  assert.equal(video.codec.config[0], 1);
  assert.equal(audio.codec.name, "mp4a.40.2");
  assert.equal(video.time(0), 0);
  assert.ok(video.decodeTime(0) < 0);
  // An encoder's delay, which the edit list takes off.
  assert.equal(audio.time(0), -1024 / 44100);
  assert.equal(audio.shown(0), false);
  assert.equal(audio.time(1), 0);
});
tests(
  "moov before mdat",
  "faststart.mp4",
  [...BOTH, "-movflags", "+faststart"],
  {},
  async (r) => {
    // And the media isn't read for it.
    const source = memory(r.bytes);
    await openMp4(source);
    assert.ok(source.reads.reduce((sum, [, n]) => sum + n, 0) < 9000);
  },
);
tests(
  "without B pictures",
  "nob.mp4",
  [...VIDEO, ...X264, "-bf", "0"],
  {},
  ({ movie }) => {
    const track = movie.tracks[0];
    for (let i = 0; i < track.sampleCount; i++) {
      assert.equal(track.syncSampleAt(track.time(i)), i - (i % 12));
      assert.equal(track.syncSampleAt(track.time(i) - 0.001) < i, i > 0);
    }
    assert.equal(track.syncSampleAt(-5), 0);
    assert.equal(track.syncSampleAt(1e9), 48);
  },
);
tests(
  "offsets below 0 (ctts of version 1)",
  "negcts.mp4",
  [...BOTH, "-movflags", "+negative_cts_offsets"],
  { decodeTimes: true },
);
tests("no edit list", "noedit.mp4", [...BOTH, "-use_editlist", "0"]);
tests("a track that starts later (an empty edit)", "late.mp4", [
  ...["-itsoffset", "0.7"],
  ...BOTH,
]);
tests("other timescales", "scales.mp4", [
  ...[...BOTH, "-video_track_timescale", "90000", "-movie_timescale", "600"],
]);
for (const [name, flags, ...more] of [
  ["frag", FRAGMENTS],
  ["fragbase", `${FRAGMENTS}+default_base_moof`],
  ["fragmoov", "+frag_keyframe"],
  ["fragomit", `${FRAGMENTS}+omit_tfhd_offset`],
  ["fragsep", `${FRAGMENTS}+separate_moof`, "-frag_duration", "300000"],
  ["dash", `${FRAGMENTS}+dash+global_sidx`],
  ["dash2", `${FRAGMENTS}+dash`, "-frag_duration", "500000"],
]) {
  tests(`fragments: ${flags}`, `${name}.mp4`, [
    ...(flags.includes("dash") ? [...VIDEO, ...X264] : BOTH),
    ...["-movflags", flags, ...more],
  ]);
}
tests(
  "fragments with offsets below 0 (CMAF)",
  "cmaf.mp4",
  [...VIDEO, ...X264, "-movflags", `${FRAGMENTS}+cmaf`],
  // The file has the first picture shown at 0. ffprobe makes it later, so
  // that none is shown before it's decoded.
  { shift: [1024] },
);
tests(
  "fragments whose times only a sidx has",
  "sidx.mp4",
  [...VIDEO, ...X264, "-movflags", `${FRAGMENTS}+dash`],
  {},
  async ({ movie, bytes }) => {
    const text = Buffer.from(bytes).toString("latin1");
    const changed = new Uint8Array(bytes);
    let count = 0;
    for (let at = text.indexOf("tfdt"); at >= 0; count++) {
      changed.set(Buffer.from("free"), at);
      at = text.indexOf("tfdt", at + 4);
    }
    assert.ok(count > 2);
    const again = await openMp4(memory(changed));
    const [a, b] = [movie.tracks[0], again.tracks[0]];
    assert.equal(a.sampleCount, b.sampleCount);
    for (let i = 0; i < a.sampleCount; i++) assert.equal(a.time(i), b.time(i));
  },
);

tests(
  "a fragment for each frame, whose durations only the next ones tell",
  "fragevery.mp4",
  [...BOTH, "-movflags", "+frag_every_frame+empty_moov"],
  { unknown: true },
  ({ movie }) => {
    const video = movie.tracks[0];
    const zeros = video.durations.subarray(0, video.sampleCount);
    assert.ok(zeros.filter((d) => d === 0).length < 5);
  },
);

tests("QuickTime: AAC", "aac.mov", BOTH, {}, ({ movie }) => {
  assert.equal(movie.brand, "qt  ");
  assert.equal(movie.tracks[1].codec.name, "mp4a.40.2");
});
const PCM = {
  "sowt.mov": ["pcm_s16le"],
  "in24.mov": ["pcm_s24be", "-ac", "2"],
  "ulaw.mov": ["pcm_mulaw"],
  "ima4.mov": ["adpcm_ima_qt", "-ac", "2"],
  "lpcm.mov": ["pcm_f32le", "-ar", "96000", "-ac", "2"],
  "ipcm.mp4": ["pcm_s16le"],
};
for (const [file, codec] of Object.entries(PCM)) {
  tests(`audio in blocks: ${file}`, file, [...TONE, "-c:a", ...codec]);
}
for (const [file, codec, ...options] of [
  ["s16be.mov", "pcm_s16be", "-ac", "2"],
  ["u8.mov", "pcm_u8"],
  ["alaw.mov", "pcm_alaw", "-ac", "2"],
]) {
  const args = [...TONE, "-c:a", codec, ...options];
  /** The file as ffmpeg makes it, but for `change` of its stbl. */
  const changed = (name, change) => {
    const bytes = readFileSync(make(file, args));
    const path = `${dir}${name}-${file}`;
    writeFileSync(
      path,
      withMoov(bytes, (moov) =>
        change(find(moov, "trak/mdia/minf/stbl").inside),
      ),
    );
    return path;
  };
  test(`frames whose size stsz says is 1: ${file}`, { skip: !there }, () =>
    compare(
      changed("one", (stbl) => {
        const stsz = find(stbl, "stsz");
        stsz.body = Buffer.from(stsz.body);
        stsz.body.writeUInt32BE(1, 4);
      }),
    ),
  );
  test(
    `frames of one tick in two runs: ${file}`,
    { skip: !there },
    async () => {
      const path = changed("runs", (stbl) => {
        const stts = find(stbl, "stts");
        const count = Buffer.from(stts.body).readUInt32BE(8);
        stts.body = u32(0, 2, count - 5, 1, 5, 1);
      });
      // (ffprobe has a packet for each frame then.)
      const [a, b] = await Promise.all(
        [make(file, args), path].map((p) => openMp4(memory(readFileSync(p)))),
      );
      const [one, two] = [a.tracks[0], b.tracks[0]];
      assert.deepEqual(two.offsets, one.offsets);
      assert.deepEqual(two.sizes, one.sizes);
      assert.deepEqual(two.durations, one.durations);
      assert.equal(two.sampleCount, one.sampleCount);
    },
  );
}
const AUDIO = {
  "alac.mov": ["alac"],
  "alac.m4a": ["alac", "-ac", "2"],
  "polish.m4a": ["aac", "-metadata:s:a:0", "language=pol"],
  "8k.m4a": ["aac", "-ar", "8000"],
  "51.m4a": ["aac", "-ac", "6"],
  "mp3.mp4": ["libmp3lame"],
  "ac3.mp4": ["ac3"],
  "opus.mp4": ["libopus", "-ar", "48000"],
  "flac.mp4": ["flac"],
};
for (const [file, codec] of Object.entries(AUDIO)) {
  tests(`audio: ${file}`, file, [...TONE, "-c:a", ...codec], {
    lastWhole: file === "mp3.mp4" || file === "ac3.mp4",
  });
}
tests("HEVC", "hevc.mp4", [
  ...[...VIDEO, "-c:v", "libx265", "-x265-params", "log-level=none"],
]);
tests(
  "text",
  "text.mp4",
  [
    ...["-f", "srt", "-i"],
    "data:text/plain;base64," +
      Buffer.from(
        "1\n00:00:00,200 --> 00:00:00,900\nHello\n\n" +
          "2\n00:00:01,200 --> 00:00:01,900\nWorld\n",
      ).toString("base64"),
    ...[...VIDEO, ...X264, "-c:s", "mov_text", "-map", "1", "-map", "0"],
  ],
  {},
  ({ movie }) => assert.equal(movie.tracks[1].kind, "text"),
);
tests(
  "pixels that aren't square",
  "sar.mp4",
  [...VIDEO, ...X264, "-vf", "setsar=4/3"],
  {},
  ({ movie: { tracks } }) => {
    assert.equal(tracks[0].displayWidth, 213);
    assert.equal(tracks[0].displayHeight, 120);
  },
);
test(
  "an edit that starts inside a group of pictures",
  { skip: !there },
  async () => {
    const plain = make("plain.mp4", BOTH);
    const cut = make("cut.mp4", ["-ss", "0.9", "-i", plain, "-c", "copy"]);
    // ffprobe's times are the file's only without its own rule for edits,
    // which moves what's shown so that a whole picture is the first.
    const { movie } = await compare(cut, {
      probe: ["-advanced_editlist", "0"],
    });
    const video = movie.tracks[0];
    assert.equal(video.shown(0), false);
    assert.equal(video.syncSampleAt(0), 0);
    assert.ok(Math.abs(movie.duration - 1.1) < 1e-9);
  },
);

test("turned and mirrored", { skip: !there }, async () => {
  const { execFileSync } = await import("node:child_process");
  const plain = make("nob.mp4", [...VIDEO, ...X264, "-bf", "0"]);
  const [w, h] = [160, 120];
  const frame = (path, ...options) =>
    execFileSync("ffmpeg", [
      ...["-loglevel", "error", "-nostdin", ...options, "-i", path],
      ...["-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-"],
    ]);
  for (const [name, rotation, mirrored, ...options] of [
    ["turn0", 0, false, "-display_rotation", "0"],
    ["turn90", 270, false, "-display_rotation", "90"],
    ["turn180", 180, false, "-display_rotation", "180"],
    ["turn270", 90, false, "-display_rotation", "-90"],
    ["flip", 0, true, "-display_hflip"],
    ["flip90", 90, true, "-display_rotation", "90", "-display_hflip"],
    ["vflip", 180, true, "-display_vflip"],
  ]) {
    const path = make(`${name}.mp4`, [...options, "-i", plain, "-c", "copy"]);
    const track = (await openMp4(memory(readFileSync(path)))).tracks[0];
    assert.equal(track.rotation, rotation, name);
    assert.equal(track.mirrored, mirrored, name);
    // What ffmpeg shows is what ours comes to.
    const from = frame(path, "-noautorotate");
    const to = frame(path);
    const across = rotation % 180 ? h : w;
    let wrong = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const mx = mirrored ? w - 1 - x : x;
        let [tx, ty] = [mx, y];
        if (rotation === 90) [tx, ty] = [h - 1 - y, mx];
        else if (rotation === 180) [tx, ty] = [w - 1 - mx, h - 1 - y];
        else if (rotation === 270) [tx, ty] = [y, w - 1 - mx];
        if (from[y * w + x] !== to[ty * across + tx]) wrong++;
      }
    }
    assert.equal(wrong, 0, name);
  }
});

test("co64, stz2 and a moov of our own", { skip: !there }, async () => {
  const bytes = readFileSync(make("plain.mp4", BOTH));
  const changed = withMoov(bytes, (moov) => {
    const stbl = find(moov, "trak/mdia/minf/stbl").inside;
    const chunks = find(stbl, "stco");
    const view = Buffer.from(chunks.body);
    const offsets = [];
    for (let at = 8; at < view.length; at += 4) {
      offsets.push(view.readUInt32BE(at));
    }
    chunks.type = "co64";
    chunks.body = join(u32(0, offsets.length), u64(...offsets));
    const sizes = find(stbl, "stsz");
    const each = Buffer.from(sizes.body);
    const list = [];
    for (let at = 12; at < each.length; at += 4) {
      list.push(each.readUInt32BE(at));
    }
    sizes.type = "stz2";
    sizes.body = join(u32(0, 16, list.length), u16(...list));
  });
  writeFileSync(`${dir}rewritten.mp4`, changed);
  await compare(`${dir}rewritten.mp4`);
});

test("several edits", { skip: !there }, async () => {
  const bytes = readFileSync(make("plain.mp4", BOTH));
  // 0.2 s of nothing, 0.4 s from 1.0, 0.8 s from 0.2, then from 1.6 on.
  const path = `${dir}edits.mp4`;
  writeFileSync(
    path,
    withMoov(bytes, (moov) => {
      const elst = find(moov, "trak/edts/elst");
      const at = (seconds) => 1024 + Math.round(seconds * 12800);
      const scale = Buffer.from(find(moov, "mvhd").body).readUInt32BE(12);
      const edits = [
        [0.2 * scale, 0xffffffff],
        [0.4 * scale, at(1)],
        [0.8 * scale, at(0.2)],
        [0.4 * scale, at(1.6)],
      ];
      elst.body = join(
        u32(0, edits.length),
        ...edits.map(([length, media]) => u32(length, media, 0x10000)),
      );
    }),
  );
  const movie = await openMp4(memory(readFileSync(path)));
  assert.deepEqual(movie.problems, []);
  const track = movie.tracks[0];
  const ours = [];
  for (let i = 0; i < track.sampleCount; i++) {
    if (!track.shown(i)) continue;
    ours.push([Math.round(track.time(i) * 12800), track.offsets[i]]);
  }
  const theirs = probe(path)[0]
    .packets.filter((p) => p.flags[1] !== "D")
    .map((p) => [p.pts, Number(p.pos)]);
  for (const list of [ours, theirs]) list.sort((a, b) => a[0] - b[0]);
  const places = (list) => list.map(([, at]) => at);
  assert.deepEqual(places(ours), places(theirs));
  // The same pictures. ffprobe has the last edit's a picture late (at 1.44
  // s, not at 0.2 + 0.4 + 0.8); ours are where the edits say.
  assert.deepEqual(
    ours.map(([time]) => time),
    ours.map((_, i) => 0.2 * 12800 + i * 512),
  );
  for (const [i, [time]] of theirs.entries()) {
    assert.ok(time - ours[i][0] === 0 || time - ours[i][0] === 512);
  }
  assert.equal(ours.length, 40);
  assert.ok(Math.abs(track.duration - 1.8) < 1e-9);
  // From where to decode for each time: never from another edit's.
  for (let i = 0; i < track.sampleCount; i++) {
    if (!track.shown(i)) continue;
    const from = track.syncSampleAt(track.time(i));
    assert.ok(from <= i && track.sync[from] === 1);
    for (let j = from + 1; j <= i; j++) {
      assert.ok(track.decodeTimes[j] > track.decodeTimes[j - 1]);
    }
  }
});
