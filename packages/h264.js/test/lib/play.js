// Playing a stream with our decoder, as a program would.
import { load } from "../dist.js";
import { frames, toAvc } from "./stream.js";

/** A plane as it's seen: rows put together, 16 bits little endian if that's what they are. */
function packed(plane) {
  const { data, stride, width, height } = plane;
  if (data.length < (height - 1) * stride + width)
    throw new Error("a plane that's shorter than it says");
  const out = new data.constructor(width * height);
  for (let y = 0; y < height; y++)
    out.set(data.subarray(y * stride, y * stride + width), y * width);
  return Buffer.from(out.buffer);
}

/** What's in a frame, apart from its memory: `frame` is index, in output order. */
function picture(frame) {
  const pic = frame.picture;
  return {
    time: frame.time,
    damaged: frame.damaged,
    format: {
      width: frame.width,
      height: frame.height,
      chroma: frame.chroma,
      depth: Math.max(frame.bitDepthY, frame.chroma ? frame.bitDepthC : 0),
    },
    planes: frame.planes.map(packed),
    // For telling macroblocks; nothing fails without them.
    mbs: {
      width: pic.mbWidth,
      height: pic.mbHeight,
      coding: pic.coding,
      type: pic.mbType.slice(),
      cropLeft: pic.cropLeft,
      cropTop: pic.cropTop,
    },
  };
}

/**
 * Decode the Annex B stream `data`. `onPicture` gets every picture, in
 * output order: { time, damaged, format, planes, mbs }: `time` counts the
 * frames as they're coded. Options:
 *   deblock  false: no loop filter
 *   feed     "frame" (default): a frame at a time; "all": at once; "avc":
 *            as an MP4 file has it; "avc2": with lengths of 2 bytes
 *   samples  the frames themselves, rather than what `data` is made of
 *   hold     so many pictures are kept before they're given back: their
 *            memory may not change meanwhile
 *   until    stop after so many frames, without `flush`
 *   onError  is given the H264Errors `decode` throws, and it goes on with
 *            the next frame; without it they're thrown
 *   onDamage
 * Returns the decoder.
 */
export async function play(data, options, onPicture) {
  const { Decoder } = await load("index.js");
  const { feed = "frame", hold = 0, until = Infinity } = options;
  const decoder = new Decoder({
    deblock: options.deblock ?? true,
    onDamage: options.onDamage,
  });
  const held = [];
  const give = (count) => {
    while (held.length > count) {
      const frame = held.shift();
      onPicture(picture(frame));
      decoder.release(frame);
    }
  };
  const take = () => {
    for (let f = decoder.next(); f !== null; f = decoder.next()) {
      held.push(f);
      give(hold);
    }
  };
  if (feed === "all") {
    decoder.decode(data, 0);
    take();
  } else {
    const list = options.samples ? [] : frames(data);
    let samples;
    if (feed === "avc" || feed === "avc2") {
      const avc = toAvc(data, list, feed === "avc" ? 4 : 2);
      decoder.configure(avc.avcC);
      samples = avc.samples;
    } else
      samples =
        options.samples ?? list.map((f) => data.subarray(f.start, f.end));
    for (let i = 0; i < samples.length && i < until; i++) {
      try {
        decoder.decode(samples[i], i);
      } catch (e) {
        if (!options.onError || e.name !== "H264Error") throw e;
        options.onError(e);
      }
      take();
    }
  }
  if (until === Infinity) {
    decoder.flush();
    take();
  }
  give(0);
  return decoder;
}
