// What the decoder makes of units it can't use, of parameter sets that ask
// for too much, and of slices that are lost or out of order: the rest is
// decoded, to the bit, and what it costs is bounded by what there is.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { load } from "./dist.js";
import { BitWriter, nal } from "./generate/bits.js";
import { Stream } from "./generate/stream.js";
import { md5 } from "./lib/judge.js";
import { readManifest, VIDEOS } from "./lib/manifest.js";
import { frames, nalUnits, toAvc } from "./lib/stream.js";

const { Decoder } = await load("index.js");

// ---- Units by hand

const unit = (refIdc, type, w) => {
  w.end();
  return nal(refIdc, type, w.bytes);
};

/** An SPS of `width` * `height` macroblocks. */
function sps(width, height, options = {}) {
  const { id = 0, chroma = 1, depth = 8, vui = null, refs = 16 } = options;
  const w = new BitWriter();
  w.bits(244, 8);
  w.bits(0, 8);
  w.bits(62, 8);
  w.ue(id);
  w.ue(chroma);
  if (chroma === 3) w.bit(0);
  w.ue(depth - 8);
  w.ue(depth - 8);
  w.bits(0, 2);
  w.ue(0); // log2_max_frame_num_minus4
  w.ue(2); // pic_order_cnt_type
  w.ue(refs);
  w.bit(1); // gaps_in_frame_num_value_allowed_flag
  w.ue(width - 1);
  w.ue(height - 1);
  w.bit(1);
  w.bit(1);
  w.bit(0);
  w.bit(vui !== null);
  if (vui) vui(w);
  return unit(3, 7, w);
}

function pps({ redundant = false } = {}) {
  const w = new BitWriter();
  w.ue(0);
  w.ue(0);
  w.bits(0, 2);
  w.ue(0); // one slice group
  w.ue(0);
  w.ue(0);
  w.bits(0, 3);
  w.se(0);
  w.se(0);
  w.se(0);
  w.bits(2, 2); // deblocking_filter_control_present_flag
  w.bit(redundant);
  return unit(3, 8, w);
}

/** An I slice (or one of another `type`), of a macroblock of I_PCM whose samples are all `pcm`, or of nothing. */
function slice(options) {
  const { idr = false, frameNum = 0, type = 2, ref = 1, pcm = -1 } = options;
  const w = new BitWriter();
  w.ue(0);
  w.ue(type);
  w.ue(0);
  w.bits(frameNum, 4);
  if (idr) w.ue(0);
  if (options.redundant !== undefined) w.ue(options.redundant);
  if (ref && idr) w.bits(0, 2);
  else if (ref) {
    w.bit(options.reset ?? false);
    if (options.reset) {
      w.ue(5);
      w.ue(0);
    }
  }
  w.se(0);
  w.ue(1);
  if (pcm >= 0) {
    w.ue(25);
    w.align(0);
    for (let i = 0; i < 384; i++) w.bits(pcm, 8);
  }
  return unit(ref ? 3 : 0, idr ? 5 : 1, w);
}

/** A unit as it's in an avcC box: without its start code. */
const bare = (u) => u.subarray(u.indexOf(1) + 1);

function avcC(spss, ppss) {
  const box = [1, 100, 0, 30, 0xff, 0xe0 | spss.length];
  for (const s of spss) box.push(s.length >> 8, s.length & 255, ...s);
  box.push(ppss.length);
  for (const s of ppss) box.push(s.length >> 8, s.length & 255, ...s);
  return Uint8Array.from(box);
}

/** Decode `samples`: each picture's planes' sum, and what was told and thrown. */
function decode(samples, decoder = null, options = {}) {
  const told = [];
  const thrown = [];
  const pictures = [];
  const d =
    decoder ?? new Decoder({ onDamage: (m) => told.push(m), ...options });
  const take = () => {
    for (let f = d.next(); f !== null; f = d.next()) {
      const rows = f.planes.flatMap((p) =>
        Array.from({ length: p.height }, (_, y) =>
          p.data.slice(y * p.stride, y * p.stride + p.width),
        ),
      );
      pictures.push(md5(Buffer.concat(rows.map((r) => Buffer.from(r.buffer)))));
      d.release(f);
    }
  };
  samples.forEach((s, i) => {
    try {
      d.decode(s, i);
    } catch (e) {
      if (e.name !== "H264Error") throw e;
      thrown.push(e);
    }
    take();
  });
  d.flush();
  take();
  return { pictures, told, thrown, decoder: d };
}

/** A stream's units, start codes included. */
function split(data) {
  const units = nalUnits(data);
  return units.map((u, i) => ({
    ...u,
    bytes: data.subarray(u.start - 3, (units[i + 1]?.start ?? Infinity) - 3),
  }));
}

const isSlice = (u) => u.type === 1 || u.type === 5;

// ---- Units that aren't supported

/** nal_unit_type 2: slice data partition A. */
const PARTITION = Uint8Array.of(0, 0, 1, 0x42, 0x88, 0x80);
const STRAYS = {
  "a partition": PARTITION,
  "an SP slice": slice({ type: 3 }),
  "an SPS that isn't supported": sps(2000, 2000, { id: 5 }),
  "all of them": Buffer.concat([
    PARTITION,
    slice({ type: 3 }),
    sps(2000, 2000, { id: 5 }),
  ]),
};

for (const [name, stray] of Object.entries(STRAYS))
  test(`${name} takes nothing else with it`, () => {
    const data = new Stream({ frames: 6, idrEvery: 3, slices: 3 }).make();
    const samples = frames(data).map((f) => data.subarray(f.start, f.end));
    const want = decode(samples).pictures;
    assert.equal(want.length, 6);
    // Before each slice of the second IDR picture, among them.
    const changed = samples.slice();
    changed[3] = Buffer.concat(
      split(samples[3]).flatMap((u) =>
        isSlice(u) ? [stray, u.bytes] : [u.bytes],
      ),
    );
    for (const list of [changed, [Buffer.concat(changed)]]) {
      const r = decode(list);
      assert.deepEqual(r.thrown, []);
      assert.deepEqual(r.pictures, want);
      assert.equal(r.told.length > 0, !name.includes("SPS"));
    }
  });

test("a stream that isn't supported at all says so", () => {
  const start = [sps(4, 4), pps()];
  for (const [units, message] of [
    [[...start, PARTITION], /partitioning/],
    [[...start, slice({ type: 3 })], /SP and SI/],
    [[sps(2000, 2000), pps(), slice({ idr: true })], /beyond every level/],
  ]) {
    const { thrown } = decode([Buffer.concat(units)]);
    assert.equal(thrown.length, 1);
    assert.equal(thrown[0].kind, "unsupported");
    assert.match(thrown[0].message, message);
  }
});

// ---- Memory

test("frames of gaps take no memory for samples", () => {
  const units = [sps(20, 20), pps(), slice({ idr: true }), slice({})];
  units[3] = slice({ frameNum: 12 });
  const d = new Decoder();
  d.decode(Buffer.concat(units));
  const made = d.dpb.frames.filter((p) => p.nonExisting);
  assert.equal(made.length, 11);
  for (const p of made)
    assert.equal(p.px.length + p.mv.length + p.ref.length, 0);
});

test("pictures of which nothing was decoded aren't given, nor kept", () => {
  for (const ref of [0, 1]) {
    const units = [sps(20, 20, { refs: 2 }), pps(), slice({ idr: true })];
    for (let i = 1; i < 100; i++)
      units.push(slice({ frameNum: ref ? i & 15 : 1 + (i & 1), ref }));
    const d = new Decoder();
    d.decode(Buffer.concat(units));
    assert.equal(d.dpb.ready.length, 0);
    const { free, frames } = d.dpb;
    assert.ok(free.length + frames.length <= 5, `${free.length} are free`);
    d.flush();
    assert.equal(d.next(), null);
  }
  // Those around one are as they'd be without it.
  const start = [sps(1, 1), pps(), slice({ idr: true, pcm: 10 })];
  const end = slice({ frameNum: 1, pcm: 20 });
  const nothing = slice({ frameNum: 1, ref: 0 });
  const r = decode([Buffer.concat(start), nothing, end]);
  assert.deepEqual(r.pictures, decode([...start, end]).pictures);
  assert.equal(r.pictures.length, 2);
  assert.equal(r.told.length, 2);
});

test("maxPixels", () => {
  const data = Buffer.concat([sps(4, 4), pps(), slice({ idr: true })]);
  assert.deepEqual(decode([data], null, { maxPixels: 4096 }).thrown, []);
  const [error] = decode([data], null, { maxPixels: 4095 }).thrown;
  assert.equal(error.kind, "unsupported");
  assert.match(error.message, /64x64/);
  assert.throws(
    () =>
      new Decoder({ maxPixels: 4095 }).configure(
        avcC([bare(sps(4, 4))], [bare(pps())]),
      ),
    /64x64/,
  );
});

test("no memory for a picture is an H264Error, and passes", () => {
  const data = Buffer.concat([sps(8, 8), pps(), slice({ idr: true })]);
  const whole = new Stream({ frames: 3 }).make();
  const want = decode([whole]).pictures;
  for (const kind of ["Uint8Array", "Int32Array", "Int16Array"]) {
    const real = globalThis[kind];
    const decoder = new Decoder();
    globalThis[kind] = new Proxy(real, {
      construct(target, args) {
        if (args[0] > 400)
          throw new RangeError("Array buffer allocation failed");
        return new target(...args);
      },
    });
    let error = null;
    try {
      decoder.decode(data);
    } catch (e) {
      error = e;
    } finally {
      globalThis[kind] = real;
    }
    assert.equal(error?.name, "H264Error", kind);
    assert.equal(error.kind, "memory");
    assert.match(error.message, /128x128/);
    assert.deepEqual(decode([whole], decoder).pictures, want);
  }
});

// ---- configure

test("configure forgets the parameter sets before", () => {
  const { file } = readManifest(VIDEOS).get("p-cabac-all");
  const data = readFileSync(new URL(file, VIDEOS));
  const { avcC: good, samples } = toAvc(data, frames(data));
  const want = decode([data]).pictures;
  const decoder = new Decoder();
  const bad = avcC([bare(sps(2000, 2000, { id: 5 }))], [bare(pps())]);
  assert.throws(() => decoder.configure(bad), /beyond every level/);
  decoder.configure(good);
  assert.deepEqual(decode(samples, decoder).pictures, want);
});

test("configure wants a sequence parameter set it can use, or none at all", () => {
  const told = [];
  const decoder = new Decoder({ onDamage: (m) => told.push(m) });
  const cut = Uint8Array.of(0x67, 100, 0, 30);
  assert.throws(() => decoder.configure(avcC([cut], [])), {
    name: "H264Error",
    kind: "damaged",
  });
  assert.deepEqual(told, ["a sequence parameter set that's cut short"]);
  // One of two is enough.
  decoder.configure(avcC([bare(sps(1, 1)), cut], []));
  // avc3: they're in the stream.
  decoder.configure(avcC([], []));
  const units = [sps(1, 1), pps(), slice({ idr: true, pcm: 7 })].map(bare);
  const lengths = units.flatMap((u) => [
    Buffer.of(0, 0, u.length >> 8, u.length & 255),
    u,
  ]);
  assert.equal(decode([Buffer.concat(lengths)], decoder).pictures.length, 1);
});

test("an avcC that ends inside a length", async () => {
  const { parseAvcC } = await load("nal.js");
  for (const box of [
    [1, 100, 0, 30, 0xff, 0xe1, 0],
    [1, 100, 0, 30, 0xff, 0xe1, 0, 9],
    [1, 100, 0, 30, 0xff, 0xe2, 0, 1, 0x67],
  ])
    assert.throws(
      () => parseAvcC(Uint8Array.from(box)),
      /ends in a parameter set/,
    );
});

test("a sequence parameter set that ends in its VUI is read no further", async () => {
  const { parseSps } = await load("sps.js");
  const { unescape, stopBit } = await load("nal.js");
  const data = sps(1, 1, {
    vui(w) {
      w.bits(0, 5);
      w.bit(1); // nal_hrd_parameters_present_flag
      w.ue(31);
      w.bits(0, 8);
    },
  });
  const from = data.indexOf(1) + 1;
  const rbsp = new Uint8Array(data.length + 64);
  const length = unescape(data, from, data.length, rbsp);
  const bits = Int32Array.of(8, stopBit(rbsp, length));
  assert.equal(parseSps(rbsp, bits).mbWidth, 1);
  assert.ok(bits[0] <= bits[1] + 200, `${bits[0]} of ${bits[1]}`);
});

// ---- Slices

test("a slice whose header is damaged doesn't make a picture three", () => {
  const { file } = readManifest(VIDEOS).get("s-rows");
  const data = readFileSync(new URL(file, VIDEOS));
  const samples = frames(data)
    .slice(0, 6)
    .map((f) => data.subarray(f.start, f.end));
  const want = decode(samples).pictures.length;
  const units = split(samples[3]);
  let more = 0;
  let tried = 0;
  units.forEach((u, k) => {
    // Not the first: that one's header is what the others are compared with.
    if (!isSlice(u) || k === units.findIndex(isSlice)) return;
    for (let bit = 0; bit < 48; bit++) {
      const bytes = Uint8Array.from(u.bytes);
      bytes[3 + (bit >> 3)] ^= 128 >> (bit & 7);
      const changed = samples.slice();
      changed[3] = Buffer.concat(units.map((v) => (v === u ? bytes : v.bytes)));
      const r = decode(changed);
      assert.deepEqual(r.thrown, []);
      assert.ok(r.told.length > 0 || r.pictures.length === want);
      tried++;
      if (r.pictures.length > want) more++;
    }
  });
  // Where first_mb_in_slice itself is another there's no telling.
  assert.ok(more * 20 < tried, `${more} of ${tried}`);
});

test("slices in any order, that use several picture parameter sets", () => {
  for (const coding of ["frame", "field"])
    for (let seed = 1; seed <= 6; seed++) {
      const options = {
        ...{ single: true, ppss: 3, slicePpss: true, coding, seed },
        frames: 4,
      };
      const inOrder = decode([new Stream(options).make()]);
      const shuffled = decode([
        new Stream({ ...options, shuffled: true }).make(),
      ]);
      assert.equal(inOrder.pictures.length, 4);
      assert.deepEqual(inOrder.told, []);
      assert.deepEqual(shuffled.told, []);
      assert.deepEqual(shuffled.pictures, inOrder.pictures);
    }
});

test("a slice group map is made once for the slices that share it", () => {
  const options = { groups: 4, groupType: 1, slices: 2, frames: 3 };
  const data = new Stream(options).make();
  const decoder = new Decoder();
  const maps = new Set();
  for (const f of frames(data)) {
    decoder.decode(data.subarray(f.start, f.end));
    maps.add(decoder.ctx.sliceGroups);
  }
  assert.equal(maps.size, 1);
});

test("redundant slices stand in for primary ones that are lost", () => {
  for (const slices of [1, 4]) {
    const data = new Stream({
      redundant: true,
      pcm: 0,
      slices,
      frames: 4,
    }).make();
    const want = decode([data]);
    assert.deepEqual(want.told, []);
    const samples = frames(data).map((f) =>
      split(data.subarray(f.start, f.end)),
    );
    const bytes = (units) => Buffer.concat(units.map((u) => u.bytes));
    samples.forEach((units, k) => {
      const all = units.filter(isSlice);
      // As many redundant ones, after them.
      const primary = all.slice(0, all.length / 2);
      for (const lost of [...primary.map((u) => [u]), primary]) {
        const list = samples.map((s, i) =>
          bytes(i === k ? s.filter((u) => !lost.includes(u)) : s),
        );
        const r = decode(list);
        assert.deepEqual(r.pictures, want.pictures, `${slices}, ${k}`);
        assert.equal(r.told.length, lost.length);
        assert.deepEqual(decode([Buffer.concat(list)]).pictures, want.pictures);
      }
    });
  }
});

test("an IDR picture's redundant one that isn't IDR isn't another picture", () => {
  const start = [sps(1, 1), pps({ redundant: true })];
  const first = slice({ idr: true, redundant: 0, pcm: 10 });
  const again = slice({ redundant: 1, reset: true, pcm: 200, frameNum: 3 });
  const next = slice({ redundant: 0, frameNum: 1, pcm: 30 });
  const want = decode([Buffer.concat([...start, first]), next]).pictures;
  assert.equal(want.length, 2);
  const r = decode([Buffer.concat([...start, first, again]), next]);
  assert.deepEqual(r.told, []);
  assert.deepEqual(r.pictures, want);
});
