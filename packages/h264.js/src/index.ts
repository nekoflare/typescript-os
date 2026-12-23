// h264.js: an H.264 decoder.
//
//   const decoder = new Decoder({ onDamage: (m) => log(m) });
//   decoder.configure(avcC);              // an MP4 file's; not for Annex B
//   for (const sample of samples) {
//     decoder.decode(sample.data, sample.time);
//     for (let f; (f = decoder.next()); decoder.release(f)) show(f);
//   }
//   decoder.flush();                      // and next() again
//
// How it's made is told in context.ts.
export { Decoder } from "./decoder.js";
export type { DecoderOptions } from "./decoder.js";
export { H264Error } from "./errors.js";
export type { H264ErrorKind } from "./errors.js";
export { Frame } from "./frame.js";
export type { Plane } from "./frame.js";
export { accessUnitEnd } from "./nal.js";
