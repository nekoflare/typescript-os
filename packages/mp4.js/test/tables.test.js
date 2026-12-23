// What no file at hand has, in files of our own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { box, join, movie, u8, u16, u32, u64 } from "./boxes.js";
import { load, memory } from "./dist.js";

const { Mp4Error, openMp4, readAudioConfig } = await load("index.js");

const open = (bytes) => openMp4(memory(bytes));
const times = (track, what = "time") =>
  Array.from({ length: track.sampleCount }, (_, i) => track[what](i));
const list = (array, track) => Array.from(array.subarray(0, track.sampleCount));

const stsd = (...entries) => box("stsd", u32(0, entries.length), ...entries);
const visual = (type, ...boxes) =>
  box(
    type,
    u8(0, 0, 0, 0, 0, 0, 0, 1),
    new Uint8Array(16),
    u16(64, 48),
    new Uint8Array(50),
    ...boxes,
  );
const sound = (type, ...boxes) =>
  box(
    type,
    u8(0, 0, 0, 0, 0, 0, 0, 1),
    u32(0, 0),
    u16(2, 16, 0, 0),
    u32(48000 * 65536),
    ...boxes,
  );
const avcC = (level) => box("avcC", u8(1, 100, 0, level, 255, 224, 0));
const stts = (...runs) => box("stts", u32(0, runs.length / 2, ...runs));
const stsc = (...runs) => box("stsc", u32(0, runs.length / 3, ...runs));
const stco = (...offsets) => box("stco", u32(0, offsets.length, ...offsets));
const stsz = (...sizes) => box("stsz", u32(0, 0, sizes.length, ...sizes));
const elst = (...edits) =>
  box("edts", box("elst", u32(0, edits.length / 3, ...edits)));

/** Four samples in two chunks. */
const FOUR = [
  stsd(visual("avc1", avcC(30))),
  stts(4, 10),
  stsc(1, 2, 1),
  stco(100, 200),
  stsz(1, 2, 3, 4),
];

test("a small file", async () => {
  const source = memory(movie(FOUR));
  const { tracks, duration, problems, read } = await openMp4(source);
  assert.equal(typeof read, "function");
  assert.deepEqual(problems, []);
  assert.equal(duration, 0.4);
  const [track] = tracks;
  assert.equal(track.codec.name, "avc1.64001e");
  assert.deepEqual([track.width, track.height], [64, 48]);
  assert.deepEqual([track.displayWidth, track.displayHeight], [64, 48]);
  assert.deepEqual(list(track.offsets, track), [100, 101, 200, 203]);
  assert.deepEqual(times(track), [0, 0.1, 0.2, 0.3]);
  assert.deepEqual(list(track.sync, track), [1, 1, 1, 1]);
  assert.equal(track.syncSampleAt(0.25), 2);
});

test("stz2 of 4 and 8 bits", async () => {
  const sizes = [
    box("stz2", u32(0, 4, 5), u8(0x12, 0x3f, 0x50)),
    box("stz2", u32(0, 8, 5), u8(1, 2, 3, 15, 5)),
  ];
  for (const size of sizes) {
    const stbl = [FOUR[0], stts(5, 1), stsc(1, 5, 1), stco(100), size];
    const { tracks, problems } = await open(movie(stbl));
    assert.deepEqual(problems, []);
    assert.deepEqual(list(tracks[0].sizes, tracks[0]), [1, 2, 3, 15, 5]);
    assert.deepEqual(
      list(tracks[0].offsets, tracks[0]),
      [100, 101, 103, 106, 121],
    );
  }
});

test("samples of one size, that aren't audio", async () => {
  const size = box("stsz", u32(0, 7, 3));
  const { tracks } = await open(movie([...FOUR.slice(0, 4), size]));
  assert.deepEqual(list(tracks[0].offsets, tracks[0]), [100, 107, 200]);
});

test("runs of chunks, and more than one sample entry", async () => {
  const stbl = [
    stsd(visual("avc1", avcC(30)), visual("avc1", avcC(40))),
    stts(6, 10),
    stsc(1, 1, 1, 3, 2, 2),
    stco(100, 200, 300, 400),
    stsz(1, 1, 1, 1, 1, 1),
  ];
  const [track] = (await open(movie(stbl))).tracks;
  assert.deepEqual(list(track.offsets, track), [100, 200, 300, 301, 400, 401]);
  assert.equal(track.codecs.length, 2);
  assert.equal(track.codec.name, "avc1.64001e");
  assert.equal(track.codecAt(1).name, "avc1.64001e");
  assert.equal(track.codecAt(2).name, "avc1.640028");
});

test("sync samples, whole and partial", async () => {
  const stss = box("stss", u32(0, 1, 1));
  const stps = box("stps", u32(0, 1, 3));
  const sbgp = join(u32(0), Buffer.from("rap "), u32(2, 3, 0, 1, 1));
  const sync = async (...more) => {
    const [track] = (await open(movie([...FOUR, ...more]))).tracks;
    return list(track.sync, track);
  };
  assert.deepEqual(await sync(stss), [1, 0, 0, 0]);
  assert.deepEqual(await sync(stss, stps), [1, 0, 1, 0]);
  assert.deepEqual(await sync(stss, box("sbgp", sbgp)), [1, 0, 0, 1]);
  assert.deepEqual(await sync(box("stss", u32(0, 0))), [0, 0, 0, 0]);
});

test("a sync sample that's shown later than what's asked for", async () => {
  const stbl = [
    ...FOUR,
    box("ctts", u32(0, 4, 1, 0, 1, 30, 1, 0, 1, 0)),
    box("stss", u32(0, 2, 1, 2)),
  ];
  const [track] = (await open(movie(stbl))).tracks;
  assert.deepEqual(times(track), [0, 0.4, 0.2, 0.3]);
  assert.equal(track.syncSampleAt(0.35), 0);
  assert.equal(track.syncSampleAt(0.4), 1);
});

test("edits", async () => {
  // The movie's timescale is 1000, the track's 100.
  const edited = async (...edits) =>
    open(movie(FOUR, 1000, { trak: [elst(...edits)] }));
  const at = async (...edits) => times((await edited(...edits)).tracks[0]);
  const near = (a, b) => {
    assert.equal(a.length, b.length);
    a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) < 1e-9, `${a}`));
  };
  const ONE = 0x10000;
  const EMPTY = 0xffffffff;
  near(await at(500, EMPTY, ONE, 400, 0, ONE), [0.5, 0.6, 0.7, 0.8]);
  near(await at(300, 10, ONE), [-0.1, 0, 0.1, 0.2]);
  // Without a length: to the end, as fragmented files have it.
  near(await at(0, 10, ONE), [-0.1, 0, 0.1, 0.2]);
  // Two that go on from each other are one.
  near(await at(100, 0, ONE, 300, 10, ONE), [0, 0.1, 0.2, 0.3]);
  // Turned round.
  near(await at(200, 20, ONE, 200, 0, ONE), [0, 0.1, 0.2, 0.3]);
  const turned = (await edited(200, 20, ONE, 200, 0, ONE)).tracks[0];
  assert.deepEqual(list(turned.sizes, turned), [3, 4, 1, 2]);
  assert.equal(turned.syncSampleAt(0.25), 2);
  assert.equal(turned.syncSampleAt(0.15), 1);
  // A picture that stands still.
  const still = await edited(400, 0, ONE, 2000, 30, 0);
  assert.equal(still.duration, 2.4);
  assert.equal(still.tracks[0].syncSampleAt(2), 4);
  // What's cut off at the end is there, but isn't shown.
  const [short] = (await edited(200, 0, ONE)).tracks;
  assert.deepEqual(times(short, "shown"), [true, true, false, false]);
  assert.equal(short.duration, 0.2);
  // An edit of what isn't there.
  const wrong = await edited(200, 5000, ONE);
  assert.equal(wrong.problems.length, 1);
  near(times(wrong.tracks[0]), [0, 0.1, 0.2, 0.3]);
});

test("languages", async () => {
  const language = async (code) =>
    (await open(movie(FOUR, 1000, { language: code }))).tracks[0].language;
  assert.equal(await language(0x55c4), "und");
  assert.equal(await language(0x15c7), "eng");
  assert.equal(await language(0), "eng");
  assert.equal(await language(25), "pol");
  assert.equal(await language(0x7fff), "und");
});

test("a box of 64 bits' size, and one to the end of the file", async () => {
  const bytes = movie(FOUR);
  const text = Buffer.from(bytes).toString("latin1");
  const moov = bytes.subarray(text.indexOf("moov") - 4);
  const start = join(box("ftyp", Buffer.from("mp42"), u32(0)));
  const wide = join(u32(1), Buffer.from("mdat"), u64(316), new Uint8Array(300));
  const { tracks, brand } = await open(join(start, wide, moov));
  assert.equal(brand, "mp42");
  assert.equal(tracks[0].sampleCount, 4);
  const open64 = join(
    ...[start, moov, u32(0), Buffer.from("mdat"), new Uint8Array(300)],
  );
  assert.equal((await open(open64)).tracks[0].sampleCount, 4);
});

test("a file of more than 4 GiB isn't read for its samples", async () => {
  const far = 0x123456789a;
  const co64 = box("co64", u32(0, 1), u64(far));
  const bytes = movie([FOUR[0], stts(1, 10), stsc(1, 1, 1), co64, stsz(5)]);
  const at = Buffer.from(bytes).indexOf("moov") - 4;
  const ftyp = bytes.subarray(0, 16);
  const mdat = join(u32(1), Buffer.from("mdat"), u64(far));
  const head = join(ftyp, mdat);
  const moov = bytes.subarray(at);
  const end = 16 + far;
  let most = 0;
  const source = {
    size: end + moov.length,
    async read(from, length) {
      most = Math.max(most, length);
      const out = new Uint8Array(length);
      for (const [place, part] of [
        [0, head],
        [end, moov],
      ]) {
        for (let i = 0; i < length; i++) {
          const byte = part[from + i - place];
          if (byte !== undefined) out[i] = byte;
        }
      }
      return out;
    },
  };
  const opened = await openMp4(source);
  assert.deepEqual(opened.problems, []);
  assert.equal(opened.tracks[0].offsets[0], far);
  assert.equal((await opened.read(opened.tracks[0], 0)).length, 5);
  assert.ok(most <= 4096);
});

test("samples that are in another file", async () => {
  const dref = (...flags) =>
    box("dinf", box("dref", u32(0, 1), box("url ", ...flags)));
  const count = async (minf) =>
    (await open(movie(FOUR, 1000, { minf: [minf] }))).tracks[0].sampleCount;
  assert.equal(await count(dref(u32(1))), 4);
  assert.equal(await count(dref(u32(0))), 4);
  assert.equal(await count(dref(u32(0), Buffer.from("other.mp4\0"))), 0);
});

test("fragments without a file's help", async () => {
  // trex says all there is to say of the samples but how many.
  const trex = box("mvex", box("trex", u32(0, 1, 1, 10, 5, 0x10000)));
  const none = [stsd(visual("avc1", avcC(30))), stts(), stsc(), stco(), stsz()];
  const moof = (...trafs) =>
    box("moof", box("mfhd", u32(0, 1)), ...trafs.map((t) => box("traf", ...t)));
  const tfhd = (flags, ...more) => box("tfhd", u32(flags, 1, ...more));
  const run = (flags, ...more) => box("trun", u32(flags, ...more));
  const data = box("mdat", new Uint8Array(100));
  const first = moof([tfhd(0x20000), run(5, 3, 100, 0)]);
  // The next has its own time, and two runs, one after the other's data.
  const second = moof([
    tfhd(0x20000),
    box("tfdt", u32(0x01000000), u64(100)),
    run(0x301, 2, 60, 7, 8, 9, 6),
    run(0, 1),
  ]);
  const bytes = movie(none, 20, {
    moov: [trex],
    after: [first, data, second, data],
  });
  const start = movie(none, 20, { moov: [trex] }).length;
  const next = start + first.length + data.length;
  const { tracks, problems } = await open(bytes);
  assert.deepEqual(problems, []);
  const [track] = tracks;
  assert.deepEqual(times(track), [0, 0.1, 0.2, 1, 1.07, 1.16]);
  assert.deepEqual(list(track.sync, track), [1, 0, 0, 0, 0, 0]);
  assert.deepEqual(list(track.sizes, track), [5, 5, 5, 8, 6, 5]);
  assert.deepEqual(
    list(track.offsets, track).map((at, i) => at - (i < 3 ? start : next)),
    [100, 105, 110, 60, 68, 74],
  );
});

test("a duration that only the next fragment tells", async () => {
  const trex = box("mvex", box("trex", u32(0, 1, 1, 0, 5, 0)));
  const none = [stsd(visual("avc1", avcC(30))), stts(), stsc(), stco(), stsz()];
  const moof = (time) =>
    box(
      "moof",
      box(
        "traf",
        box("tfhd", u32(0x20000, 1)),
        box("tfdt", u32(0, time)),
        box("trun", u32(0x101, 2, 100, 7, 0)),
      ),
    );
  const after = [0, 20, 27, 30].map(moof);
  after.push(box("mdat", new Uint8Array(100)));
  const bytes = movie(none, 300, { moov: [trex], after });
  const [track] = (await open(bytes)).tracks;
  assert.deepEqual(
    list(track.decodeTimes, track),
    [0, 7, 20, 27, 27, 34, 30, 37],
  );
  // The third's is before what it would end at: nothing's known of it.
  assert.deepEqual(list(track.durations, track), [7, 13, 7, 0, 7, 0, 7, 0]);
});

test("TrueHD's sample rate is a whole number", async () => {
  const mlpa = Buffer.from(sound("mlpa"));
  mlpa.writeUInt32BE(48000, mlpa.length - 4);
  const stbl = [stsd(mlpa), stts(1, 40), stsc(1, 1, 1), stco(100), stsz(9)];
  const [track] = (await open(movie(stbl, 1000, { handler: "soun" }))).tracks;
  assert.equal(track.sampleRate, 48000);
});

test("frame lengths of AudioSpecificConfigs", () => {
  // An object type, 48000 Hz, 2 channels, then the flag.
  const read = (type, flag) => {
    let bits = type < 31 ? type.toString(2).padStart(5, "0") : "11111";
    if (type >= 31) bits += (type - 32).toString(2).padStart(6, "0");
    bits = `${bits}00110010${flag}`.padEnd(40, "0");
    const bytes = bits.match(/.{8}/g).map((b) => parseInt(b, 2));
    const config = readAudioConfig(Uint8Array.from(bytes));
    assert.equal(config.objectType, type);
    return config.frameLength;
  };
  for (const [type, long, short] of [
    [2, 1024, 960],
    [17, 1024, 960],
    [20, 1024, 960],
    [23, 512, 480],
    [39, 512, 480],
    [34, 0, 0],
  ]) {
    assert.equal(read(type, 0), long, `${type}`);
    assert.equal(read(type, 1), short, `${type}`);
  }
});

test("AudioSpecificConfig", () => {
  const read = (...bytes) => readAudioConfig(u8(...bytes));
  const lc = read(0x12, 0x10);
  assert.deepEqual(lc, {
    objectType: 2,
    coreSampleRate: 44100,
    sampleRate: 44100,
    channels: 2,
    sbr: false,
    ps: false,
    frameLength: 1024,
  });
  // HE-AAC told outright: SBR (5), 24000 of core, 48000 out, LC.
  const he = read(0x2b, 0x11, 0x88, 0);
  assert.deepEqual(
    [he.objectType, he.coreSampleRate, he.sampleRate, he.sbr, he.channels],
    [2, 24000, 48000, true, 2],
  );
  // The second version: parametric stereo (29) of one channel.
  const v2 = read(0xeb, 0x09, 0x88, 0);
  assert.deepEqual([v2.ps, v2.sbr, v2.channels], [true, true, 2]);
  // And told behind the sync word: 22050 of core, 44100 out.
  const later = read(0x13, 0x90, 0x56, 0xe5, 0xa0);
  assert.deepEqual(
    [later.sbr, later.coreSampleRate, later.sampleRate],
    [true, 22050, 44100],
  );
  // A rate that isn't in the table.
  const own = read(0x17, 0x80, 0x1f, 0x40, 0x08);
  assert.deepEqual([own.sampleRate, own.channels], [16000, 1]);
  assert.throws(() => read(0x12), Mp4Error);
  assert.throws(() => read(), Mp4Error);
});

test("an esds with a descriptor's size in more bytes than it needs", async () => {
  const special = u8(5, 0x80, 0x80, 0x80, 2, 0x12, 0x10);
  const decoder = join(u8(4, 13 + 7, 0x40, 0x15, 0, 0, 0), u32(0, 0), special);
  const esds = box("esds", u32(0), u8(3, 3 + 22, 0, 1, 0), decoder);
  const stbl = [
    stsd(sound("mp4a", esds)),
    stts(2, 1024),
    stsc(1, 2, 1),
    stco(100),
    stsz(9, 9),
  ];
  const [track] = (await open(movie(stbl, 1000, { handler: "soun" }))).tracks;
  assert.equal(track.codec.name, "mp4a.40.2");
  assert.deepEqual([...track.codec.config], [0x12, 0x10]);
  assert.deepEqual([track.channels, track.sampleRate], [2, 44100]);
  // The same without anything in it that says how it's coded.
  stbl[0] = stsd(sound("mp4a"));
  const [bare] = (await open(movie(stbl, 1000, { handler: "soun" }))).tracks;
  assert.equal(bare.codec.name, "mp4a");
  assert.deepEqual([bare.channels, bare.sampleRate], [2, 48000]);
});
