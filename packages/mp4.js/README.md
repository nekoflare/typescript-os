# mp4.js

A reader of MP4 files (the ISO base media file format, and QuickTime's,
which it's of: MP4, MOV, M4A, M4V), in TypeScript: which tracks there are,
how they're coded, and where each sample is and when it's shown. It depends
on nothing (no packages, no Node.js, no DOM), and reads through a `Source`
you give it, no more of the file than it needs. It decodes nothing.

## Use

This plays an MP4 file's H.264 video from a time on with `h264.js`, with
Node.js (`node play.js film.mp4 1.5`, in seconds):

```js
import { open } from "node:fs/promises";
import { Decoder } from "h264.js";
import { openMp4 } from "mp4.js";

const file = await open(process.argv[2]);
const movie = await openMp4({
  size: (await file.stat()).size,
  async read(at, length) {
    const bytes = new Uint8Array(length);
    const { bytesRead } = await file.read(bytes, 0, length, at);
    return bytes.subarray(0, bytesRead);
  },
});
for (const { kind, codec, duration } of movie.tracks)
  console.log(kind, codec.name, duration); // video avc1.64001f 12.5

const track = movie.tracks.find((t) => t.codec.format === "avc1");
const from = Number(process.argv[3] ?? 0);
const decoder = new Decoder();
decoder.configure(track.codec.config);

function show() {
  for (let frame = decoder.next(); frame; frame = decoder.next()) {
    if (frame.time >= from)
      console.log(frame.time, frame.width, frame.height, frame.planes[0].data);
    decoder.release(frame);
  }
}

for (let i = track.syncSampleAt(from); i < track.sampleCount; i++) {
  decoder.decode(await movie.read(track, i), track.time(i));
  show();
}
decoder.flush();
show();
```

## What it gives

- `movie.tracks`: each with its `kind`, `codec` (the sample entry's four
  characters, RFC 6381's name as `avc1.64001f` or `mp4a.40.2`, and what the
  decoder has to be told: what's in `avcC`, AAC's AudioSpecificConfig, or
  the codec's own box), language, size, shape and rotation, channels and
  sample rate.
- The samples, in decoding order, a typed array of each thing (`offsets`,
  `sizes`, `decodeTimes`, `compositionOffsets`, `durations`, `sync`), and
  their times in seconds of the movie: `time(i)`, `decodeTime(i)`. Edit
  lists are applied to those: a track that starts later, an encoder's delay
  (its samples are before 0, and `shown(i)` is false), cuts.
- `syncSampleAt(time)`: from which sample to decode for what's shown then.
  Decode from there, and leave out what's before `time`.
- `movie.read(track, i)`: a sample, by one read of the source. Where a read
  is costly, let the source read ahead: samples of a file are one after
  another, the tracks' in turns.
- `movie.problems`: what's wrong with the file that it could be read in
  spite of.
- `readAudioConfig(config)`: what an AudioSpecificConfig says.

## What it reads

- `moov` before or after the media, boxes of 64 bits' size, files of more
  than 4 GiB.
- Movie fragments (`moof`: fragmented files, DASH's and CMAF's in one
  file), all of which are read when the file's opened. Times are `tfdt`'s,
  or `sidx`'s where there's none.
- `stts`, `ctts` (offsets below 0 too), `stsc`, `stsz`, `stz2`, `stco`,
  `co64`, `stss`, `stps`, `sbgp`'s `rap `.
- QuickTime's descriptions of audio. PCM and QuickTime's old codecs, whose
  every frame is a sample in the file, are given in blocks of at most 1024
  frames.

It doesn't read compressed `moov`s, encrypted samples (they're given as
they are), fragments' own sample groups, or samples in other files.

## Files that aren't as they should be

What a file says is checked and bounded. `openMp4` throws an `Mp4Error` for
what isn't an MP4 file, has no `moov`, or no tracks. Anything else is read
as far as it goes, and `problems` tells: tables are as long as they really
are, whatever they say, a fragment that can't be read is left out, and
samples at the end that a cut file doesn't have aren't there. No memory is
allocated by a count alone: a movie has no more samples than its file has
bytes, and at most 8388608, all tracks together (29 bytes of memory each);
what edits show beyond that is left out. `read` throws an `Mp4Error` for a
sample that isn't in the file. What the source throws comes through as it
is.

## Tests

`npm test`. Files made by ffmpeg are compared with what ffprobe says of
them, each packet's times, duration, size, place, flags and bytes (these
are left out where there's no ffmpeg); files of the tests' own have what
ffmpeg doesn't write; and files are cut and changed at random. Where
ffprobe moves times from where the file has them (offsets below 0, edits
that don't start with a picture), the file's count.

## License

MIT
