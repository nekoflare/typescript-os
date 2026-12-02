// More than two channels, mixed down to stereo. A layout names each channel
// in the order they're interleaved: L and R the front's sides, C the centre,
// S a single surround (into both sides), F the LFE (dropped). An L or R seen
// before is a surround (or a back) channel; it and C go in at -3 dB, and the
// sum is scaled so a channel at full scale can't clip.

/** Interleaved samples of `layout.length` channels, as stereo. */
export function downmix(pcm: Float32Array, layout: string): Float32Array {
  const channels = layout.length;
  const wl: number[] = [],
    wr: number[] = [];
  for (let c = 0; c < channels; c++) {
    const k = layout[c],
      g = layout.indexOf(k) < c ? 0.7071 : 1;
    wl.push((k === "L" ? 1 : k === "C" || k === "S" ? 0.7071 : 0) * g);
    wr.push((k === "R" ? 1 : k === "C" || k === "S" ? 0.7071 : 0) * g);
  }
  const norm =
    1 /
    Math.max(
      1,
      wl.reduce((a, w) => a + w, 0),
    );
  const frames = Math.floor(pcm.length / channels);
  const out = new Float32Array(frames * 2);
  for (let f = 0; f < frames; f++) {
    let l = 0,
      r = 0;
    for (let c = 0; c < channels; c++) {
      const v = pcm[f * channels + c];
      l += v * wl[c];
      r += v * wr[c];
    }
    out[2 * f] = l * norm;
    out[2 * f + 1] = r * norm;
  }
  return out;
}
