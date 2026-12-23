// Files that are damaged, cut short, or lie.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { box, join, movie, u32 } from "./boxes.js";
import { load, memory } from "./dist.js";
import { make, there } from "./ffmpeg.js";

const { Mp4Error, openMp4 } = await load("index.js");

const stbl = (count, size, ...more) => [
  box("stsd", u32(0, 0)),
  box("stts", u32(0, 1, count, 10)),
  box("stsc", u32(0, 1, 1, count, 1)),
  box("stco", u32(0, 1, 100)),
  box("stsz", u32(0, size, count, ...more)),
];

/** Opens it if it can be; whatever is in it, what's given has to make sense. */
async function survive(bytes) {
  let opened;
  try {
    opened = await openMp4(memory(bytes));
  } catch (error) {
    // `memory` throws an Error of its own for reads outside the file.
    assert.ok(error instanceof Mp4Error, String(error.stack));
    return null;
  }
  assert.ok(Number.isFinite(opened.duration) && opened.duration >= 0);
  for (const track of opened.tracks) {
    const { sampleCount: count, offsets, sizes, sync } = track;
    assert.ok(Number.isFinite(track.duration) && track.duration >= 0);
    assert.ok(track.timescale > 0);
    for (const array of [
      ...[offsets, sizes, sync, track.decodeTimes, track.durations],
      track.compositionOffsets,
    ]) {
      assert.ok(array.length >= count);
    }
    const step = Math.max(1, Math.floor(count / 50));
    for (let i = 0; i < count; i += step) {
      assert.ok(Number.isFinite(track.time(i)));
      assert.ok(Number.isFinite(track.decodeTime(i)));
      assert.equal(typeof track.shown(i), "boolean");
      assert.equal(typeof track.codecAt(i).format, "string");
      const from = track.syncSampleAt(track.time(i));
      assert.ok(from >= 0 && from < count);
      try {
        const data = await opened.read(track, i);
        assert.equal(data.length, sizes[i]);
      } catch (error) {
        assert.ok(error instanceof Mp4Error, String(error.stack));
      }
    }
    if (count === 0) assert.equal(track.syncSampleAt(0), -1);
    assert.ok(Number.isNaN(track.time(count)));
    await assert.rejects(opened.read(track, count), Mp4Error);
    await assert.rejects(opened.read(track, -1), Mp4Error);
    await assert.rejects(opened.read(track, NaN), Mp4Error);
  }
  return opened;
}

test("what isn't one", async () => {
  for (const bytes of [
    new Uint8Array(0),
    new Uint8Array(5),
    new Uint8Array(100000),
    Buffer.from("\x1aE\xdf\xa3 this is a WebM file, say, and not ours"),
    Buffer.from("RIFF\0\0\0\0AVI LIST and so on and so on"),
  ]) {
    await assert.rejects(openMp4(memory(new Uint8Array(bytes))), Mp4Error);
  }
  const start = box("ftyp", Buffer.from("isom"), u32(0));
  await assert.rejects(openMp4(memory(start)), /no moov/);
  const empty = join(start, box("moov"));
  await assert.rejects(openMp4(memory(empty)), /no tracks/);
});

test("counts that lie cost nothing", async () => {
  const before = process.memoryUsage().arrayBuffers;
  for (const [count, size, ...more] of [
    [0xffffffff, 0, 1, 2, 3],
    [0xffffffff, 1],
    [0xffffffff, 100],
  ]) {
    const opened = await survive(movie(stbl(count, size, ...more)));
    assert.ok(opened.problems.length > 0);
    assert.ok(opened.tracks[0].offsets.length < 3000);
    const audio = movie(stbl(count, size, ...more), 1000, { handler: "soun" });
    assert.ok((await survive(audio)).tracks[0].offsets.length < 3000);
  }
  // A run of samples that take no bytes to tell of.
  for (const size of [0, 1]) {
    const bytes = movie(stbl(0, 0), 1000, {
      moov: [box("mvex", box("trex", u32(0, 1, 1, 10, size, 0)))],
      after: [
        box(
          "moof",
          box(
            "traf",
            box("tfhd", u32(0x20000, 1)),
            box("trun", u32(0, 0xffffffff)),
          ),
        ),
      ],
    });
    const opened = await survive(bytes);
    assert.ok(opened.tracks[0].offsets.length < 3000);
    assert.ok(opened.problems.length > 0);
  }
  assert.ok(process.memoryUsage().arrayBuffers - before < 1 << 24);
});

/** Bytes of the arrays of all tracks. */
const kept = (opened) =>
  opened.tracks.reduce(
    (sum, t) =>
      sum +
      t.offsets.byteLength +
      t.sizes.byteLength +
      t.decodeTimes.byteLength +
      t.compositionOffsets.byteLength +
      t.durations.byteLength +
      t.sync.byteLength,
    0,
  );

test("what's kept is bounded by the file, for all runs and tracks together", async () => {
  // Every run says that all of the file is its own.
  const lying = box(
    "moof",
    box("traf", box("tfhd", u32(0x20000, 1)), box("trun", u32(0, 0xffffffff))),
  );
  const runs = movie(stbl(0, 0), 1000, {
    moov: [box("mvex", box("trex", u32(0, 1, 1, 10, 1, 0)))],
    after: new Array(1000).fill(lying),
  });
  let opened = await survive(runs);
  assert.ok(opened.problems.length > 0);
  assert.ok(opened.tracks[0].sampleCount <= runs.length);
  assert.ok(kept(opened) < 64 * runs.length);

  // Tracks that all have the same, and chunks that aren't there.
  const [start, trak] = (() => {
    const bytes = movie(stbl(0xffffffff, 1), 1e5);
    const at = Buffer.from(bytes).indexOf("trak") - 4;
    return [bytes.subarray(0, at), bytes.subarray(at)];
  })();
  const many = join(start, ...new Array(16).fill(trak));
  const moov = Buffer.from(many).indexOf("moov") - 4;
  new DataView(many.buffer).setUint32(moov, many.length - moov);
  opened = await survive(many);
  assert.equal(opened.tracks.length, 16);
  assert.ok(opened.problems.length > 0);
  assert.ok(kept(opened) < 64 * many.length);
  const none = stbl(0xffffffff, 1);
  none[3] = box("stco", u32(0, 0));
  opened = await survive(movie(none, 1e6));
  assert.ok(kept(opened) < 10000);

  // Edits that each show all of it.
  const edits = [];
  for (let i = 0; i < 1000; i++) edits.push(9e6, i % 2, 0x10000);
  const elst = box("edts", box("elst", u32(0, 1000, ...edits)));
  const shown = movie(stbl(90000, 1), 1e5, { trak: [elst] });
  opened = await survive(shown);
  assert.ok(
    opened.problems.includes("the edits show more samples than are read"),
  );
  assert.ok(opened.tracks[0].sampleCount >= 90000);
  assert.ok(kept(opened) < 64 * shown.length);
});

test("edits that each go back over all samples", async () => {
  const count = 1 << 21;
  const bytes = (many) => {
    const edits = [];
    for (let i = 0; i < many; i++) {
      edits.push(100, (count - 100 - 50 * (i % 2)) * 10, 0x10000);
    }
    return movie([...stbl(count, 1), box("stss", u32(0, 0))], count + 1000, {
      trak: [box("edts", box("elst", u32(0, many, ...edits)))],
    });
  };
  const time = async (many) => {
    const source = memory(bytes(many));
    const began = performance.now();
    const opened = await openMp4(source);
    assert.ok(opened.problems.some((p) => /edits/.test(p)));
    return performance.now() - began;
  };
  await time(4);
  const few = await time(4);
  // Once over them all takes some milliseconds, a thousand times a second.
  assert.ok((await time(1024)) < 10 * few + 100);
});

test("a moof or sidx that's too long takes nothing of what's before it", async () => {
  const run = box(
    "moof",
    box("traf", box("tfhd", u32(0x20000, 1)), box("trun", u32(1, 3, 100))),
  );
  for (const type of ["moof", "sidx"]) {
    const bytes = movie(stbl(0, 0), 1000, {
      moov: [box("mvex", box("trex", u32(0, 1, 1, 10, 5, 0)))],
      after: [run, box("mdat", new Uint8Array(200))],
    });
    const lying = join(bytes, u32(0x7fffffff), Buffer.from(type));
    const small = memory(join(lying, new Uint8Array(5000)));
    for (const size of [small.size, 3e8]) {
      let most = 0;
      const opened = await openMp4({
        size,
        async read(at, length) {
          most = Math.max(most, length);
          const out = new Uint8Array(length);
          out.set(lying.subarray(at, at + length));
          return out;
        },
      });
      assert.equal(opened.tracks[0].sampleCount, 3);
      const last = opened.problems.at(-1);
      if (size === 3e8) assert.equal(last, `${type} is too long to be read`);
      assert.ok(most < 1e4);
    }
  }
});

test("empty boxes without end", async () => {
  const start = box("ftyp", Buffer.from("isom"), u32(0));
  const free = new Uint8Array(8 << 20);
  const view = new DataView(free.buffer);
  for (let at = 0; at < free.length; at += 8) {
    view.setUint32(at, 8);
    view.setUint32(at + 4, 0x66726565);
  }
  const began = performance.now();
  await assert.rejects(openMp4(memory(join(start, free))), Mp4Error);
  assert.ok(performance.now() - began < 5000);
});

test("a source that fails, or gives less than it has", async () => {
  const bytes = movie(stbl(2, 0, 5, 5));
  const failing = {
    size: bytes.length,
    read: () => Promise.reject(new Error("the disk's gone")),
  };
  await assert.rejects(openMp4(failing), /the disk's gone/);
  const short = { size: bytes.length + 1e6, read: memory(bytes).read };
  short.read = async (at, length) =>
    new Uint8Array(bytes.subarray(at, at + length));
  const opened = await openMp4(short);
  assert.equal(opened.tracks[0].sampleCount, 2);
  opened.tracks[0].offsets[1] = bytes.length + 10;
  await assert.rejects(opened.read(opened.tracks[0], 1), Mp4Error);
});

const VIDEO = ["-f", "lavfi", "-i", "testsrc2=s=160x120:r=25:d=2"];
const TONE = ["-f", "lavfi", "-i", "sine=440:r=44100:d=2"];
const CODED = ["-c:v", "libx264", "-preset", "veryfast", "-g", "12"];
CODED.push("-bf", "3", "-c:a", "aac");
const FILES = [
  ["faststart.mp4", "+faststart"],
  ["frag.mp4", "+frag_keyframe+empty_moov"],
];
const file = ([name, flags]) =>
  new Uint8Array(
    readFileSync(make(name, [...VIDEO, ...TONE, ...CODED, "-movflags", flags])),
  );

test("cut short anywhere", { skip: !there }, async () => {
  for (const each of FILES) {
    const bytes = file(each);
    let least = -1;
    for (let length = 0; length < bytes.length; length += 397) {
      const opened = await survive(bytes.slice(0, length));
      if (!opened) continue;
      assert.ok(opened.problems.length > 0 || each[0] === "frag.mp4");
      // Its samples are all there, and the more, the longer it is.
      let count = 0;
      for (const track of opened.tracks) {
        count += track.sampleCount;
        for (let i = 0; i < track.sampleCount; i++) {
          assert.ok(track.offsets[i] + track.sizes[i] <= length);
        }
      }
      assert.ok(count >= least);
      least = count;
    }
    assert.ok(least > 100);
  }
});

/** The same numbers every time. */
function random(seed) {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return Math.floor((state / 0x100000000) * below);
  };
}

test("bytes changed at random", { skip: !there }, async () => {
  const rounds = Number(process.env.MP4_ROUNDS ?? 1500);
  for (const each of FILES) {
    const bytes = file(each);
    const text = Buffer.from(bytes).toString("latin1");
    // Where the boxes are, not the media: moov, or a fragment's.
    const places = [];
    for (const type of ["moov", "moof"]) {
      for (let at = text.indexOf(type); at >= 0;) {
        const size = Buffer.from(bytes).readUInt32BE(at - 4);
        places.push([at - 4, size]);
        at = text.indexOf(type, at + 4);
      }
    }
    const next = random(1);
    let opened = 0;
    for (let round = 0; round < rounds; round++) {
      const changed = bytes.slice();
      const changes = 1 + next(6);
      for (let i = 0; i < changes; i++) {
        const [at, size] = places[next(places.length)];
        const where = at + next(size);
        const kind = next(4);
        if (kind === 0) changed[where] = next(256);
        else if (kind === 1) changed[where] = 255;
        else if (kind === 2) changed[where] ^= 1 << next(8);
        else changed.fill(next(2) * 255, where, where + 4);
      }
      if (await survive(changed)) opened++;
    }
    assert.ok(opened > rounds / 3, `${opened} of ${rounds}`);
  }
});
