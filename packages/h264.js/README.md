# h264.js

An H.264 (AVC, ITU-T H.264 | ISO/IEC 14496-10) decoder in TypeScript, written
from the specification. It depends on nothing: no packages, no Node.js, no
DOM, no WebAssembly. H.264 says exactly what a stream's pictures are, and
these are that, to the last bit: `ffmpeg` is the judge of it in the tests.

## Use

This decodes a raw stream (Annex B: a `.h264` file) to raw pictures, with
Node.js:

```js
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { accessUnitEnd, Decoder } from "h264.js";

const stream = readFileSync(process.argv[2]);
const out = openSync(process.argv[3], "w");
const decoder = new Decoder({ onDamage: (message) => console.error(message) });

function show() {
  for (let frame = decoder.next(); frame; frame = decoder.next()) {
    for (const { data, stride, width, height } of frame.planes) {
      for (let y = 0; y < height; y++)
        writeSync(out, data.subarray(y * stride, y * stride + width));
    }
    decoder.release(frame); // its memory is used again
  }
}

for (let at = 0; at < stream.length;) {
  const end = accessUnitEnd(stream, at);
  decoder.decode(stream.subarray(at, end));
  show();
  at = end;
}
decoder.flush();
show();
closeSync(out);
```

An MP4 file's samples are access units already, with lengths instead of start
codes: `decoder.configure(avcC)` takes what's in the track's `avcC` box, once,
and `decoder.decode(sample, time)` each sample. `mp4.js` reads such files; an
example with both is in its README.

- `decode(data, time)` takes an access unit; `time` comes back with its
  picture. It can take several, or a whole stream, but then all their
  pictures wait in memory.
- `next()` gives the next picture in the order they're shown, or null if none
  is due yet: `width`, `height`, `planes` (Y, Cb, Cr; Y alone if `chroma` is
  0), `time`, `key`, `damaged`, the bit depths, a sample's shape (`sarWidth`,
  `sarHeight`) and what the stream says of its colours. Planes are cropped,
  and have a `stride`; they're `Uint8Array`s, or `Uint16Array`s if the stream
  has more than 8 bits.
- `release(frame)` gives its memory back. A frame is yours until then, however
  long that is.
- `flush()` at the end makes all pictures due that are left; `reset()` is for
  going on somewhere else (a seek), at a picture decoding can start at.
- `accessUnitEnd` goes by the slice that starts at macroblock 0. A stream
  whose slices come in any order, as Baseline allows and hardly any has, is
  to be given to `decode` whole.

## What it decodes

- The profiles Constrained Baseline, Main, High, High 10, High 4:2:2 and High
  4:4:4 Predictive, and their intra ones: CAVLC and CABAC, I, P and B slices,
  8x8 transforms, scaling matrices, weighted prediction, long-term references,
  lossless macroblocks, 4:0:0 to 4:4:4, 8 to 14 bits.
- Interlaced video: field pictures, MBAFF frames, and both in one stream. The
  two fields of a frame come as one picture, interleaved; it isn't
  deinterlaced.
- Of Baseline, slice groups, slices in any order and redundant slices too; of
  Extended, what it has in common with the others.
- Annex B, and lengths of 1, 2 or 4 bytes (avcC).

It doesn't decode data partitioning, SP and SI slices (Extended's), 4:4:4 with
separate colour planes, nor what SVC and MVC add (of such a stream it decodes
the base layer or view). It doesn't convert colours, and doesn't read SEI
messages: captions, HDR's metadata, film grain.

## Streams that aren't as they should be

`onDamage` hears of everything that's damaged, missing or not supported, a NAL
unit at a time; the others are decoded. Macroblocks that are missing are
copied from another picture, or grey if there's none, and their picture is
`damaged`. A redundant slice stands in for a primary one that's lost. A
picture of which nothing could be decoded may not be given: go by `time`, not
by how many come.

`decode` throws an `H264Error` only if none of the slices it was given could
be decoded and there was something it doesn't support (`kind` "unsupported")
or no memory ("memory"); it can go on with the next access unit. `configure`
throws one if none of the parameter sets can be used.

What a stream may ask for is large, whatever its own size: pictures of 139264
macroblocks (8192x4352), and 16 of them kept. `maxPixels` sets a limit.

## Speed

A picture is decoded by one thread. Milliseconds a picture, for x264's
defaults (High, CABAC, B pictures, CRF 23), on one core of a desktop computer
of 2026 in use by others: a drawn film (Bad Apple), and dense synthetic video
(ffmpeg's `mandelbrot`). At 30 pictures a second there are 33 ms for each.

|           | Node.js      | compiled to C by `jsosc` |
| --------- | ------------ | ------------------------ |
| 640x480   | 2.3 to 3.9   | 4 to 8                   |
| 1280x720  | 7.1 to 10.6  | 11 to 20                 |
| 1920x1080 | not measured | 30 to 42                 |

Interlaced video, and that of more than 8 bits or 4:2:0, wasn't measured.

`src/context.ts` tells the way of a picture and of a macroblock through the
decoder, how everything is kept, and what makes it fast.

## Tests

`npm test` builds it and runs them. `test/videos/` has 73 small videos with
the MD5 of every plane of every picture as ffmpeg decodes them, so that takes
no ffmpeg; most were made by x264, the others by a generator of random streams
(`test/generate/`), which writes what x264 doesn't: field pictures of all
kinds, memory management, lists put in another order, slice groups, gaps.

What takes ffmpeg, in this repository:

- `node test/corpus.mjs` makes 170 videos (again until it says it's done), and
  `node test/run.mjs` plays them: all 2112 pictures are the same. For 9 of
  them (slice groups, redundant slices, slices in any order) ffmpeg can't be
  asked itself, as it doesn't decode them right or at all: they're compared
  with its pictures of a stream that has the same ones, coded without that.
- `node test/soak.mjs` compares random streams for as long as it's let.
- `node test/damage.mjs` damages videos in many ways: the decoder may not
  hang, nor throw anything but `H264Error`s. `node test/bounds.mjs` makes a
  build that looks at every index of an array, to run that with.

Where ffmpeg isn't as the specification says, the specification counts: the
list is in `test/generate/stream.js` (`beyond`). `test/beyond.test.js` has the
reference lists and the output order of such streams compared with the
generator's; their samples nobody checks. Not tested, for want of streams:
fields without their other one, and slice groups with fields.

`src/samples16/`, for more than 8 bits, is made of `src/samples/` by `npm run
samples16`.

## License

MIT
