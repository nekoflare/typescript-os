// What the tests need to know of a stream themselves, without the decoder
// that's tested: its NAL units, which of them are a frame, and how large
// and of which kind its pictures are.

/** Reads bits of a NAL unit whose emulation prevention bytes are out. */
class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.at = 8;
  }
  bit() {
    const b = (this.bytes[this.at >> 3] >> (7 - (this.at & 7))) & 1;
    this.at++;
    return b;
  }
  bits(n) {
    let v = 0;
    while (n-- > 0) v = v * 2 + this.bit();
    return v;
  }
  ue() {
    let n = 0;
    while (n < 32 && this.bit() === 0) n++;
    return 2 ** n - 1 + this.bits(n);
  }
  se() {
    const v = this.ue();
    return v & 1 ? (v + 1) / 2 : -v / 2;
  }
}

function unescape(unit) {
  const out = [];
  for (let i = 0; i < unit.length; i++) {
    if (i >= 2 && unit[i] === 3 && unit[i - 1] === 0 && unit[i - 2] === 0)
      continue;
    out.push(unit[i]);
  }
  return Uint8Array.from(out);
}

/** The NAL units of an Annex B stream: { start, end, type, refIdc }, without start codes and the zeros after them. */
export function nalUnits(data) {
  const starts = [];
  for (let i = 0; i + 3 <= data.length; i++)
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      starts.push(i);
      i += 2;
    }
  const units = [];
  for (let k = 0; k < starts.length; k++) {
    const start = starts[k] + 3;
    let end = k + 1 < starts.length ? starts[k + 1] : data.length;
    while (end > start && data[end - 1] === 0) end--;
    if (end > start)
      units.push({
        start,
        end,
        type: data[start] & 31,
        refIdc: (data[start] >> 5) & 3,
      });
  }
  return units;
}

const HIGH = [100, 110, 122, 244, 44, 83, 86, 118, 128];

function parseSps(unit) {
  const r = new Reader(unescape(unit));
  const profile = r.bits(8);
  r.bits(16);
  const id = r.ue();
  const sps = { id, profile, chroma: 1, depthY: 8, depthC: 8, planes: false };
  if (HIGH.includes(profile)) {
    sps.chroma = r.ue();
    if (sps.chroma === 3) sps.planes = r.bit() === 1;
    sps.depthY = r.ue() + 8;
    sps.depthC = r.ue() + 8;
    r.bit();
    if (r.bit())
      for (let i = 0; i < (sps.chroma === 3 ? 12 : 8); i++)
        if (r.bit()) {
          let last = 8;
          let next = 8;
          for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
            if (next !== 0) next = (last + r.se() + 256) & 255;
            last = next === 0 ? last : next;
          }
        }
  }
  sps.frameNumBits = r.ue() + 4;
  sps.pocType = r.ue();
  if (sps.pocType === 0) sps.pocBits = r.ue() + 4;
  else if (sps.pocType === 1) {
    sps.noDelta = r.bit() === 1;
    r.se();
    r.se();
    for (let n = r.ue(); n > 0; n--) r.se();
  }
  r.ue();
  r.bit();
  const width = (r.ue() + 1) * 16;
  let height = (r.ue() + 1) * 16;
  sps.frameMbsOnly = r.bit() === 1;
  if (!sps.frameMbsOnly) {
    height *= 2;
    r.bit();
  }
  r.bit();
  const crop = [0, 0, 0, 0];
  if (r.bit()) {
    const x = sps.chroma === 1 || sps.chroma === 2 ? 2 : 1;
    const y = (sps.chroma === 1 ? 2 : 1) * (sps.frameMbsOnly ? 1 : 2);
    crop[0] = r.ue() * x;
    crop[1] = r.ue() * x;
    crop[2] = r.ue() * y;
    crop[3] = r.ue() * y;
  }
  sps.mbWidth = width / 16;
  sps.mbHeight = height / 16;
  sps.cropLeft = crop[0];
  sps.cropTop = crop[2];
  sps.width = width - crop[0] - crop[1];
  sps.height = height - crop[2] - crop[3];
  return sps;
}

/** A picture parameter set; whether pictures may be redundant only if there are no slice groups. */
function parsePps(unit) {
  const r = new Reader(unescape(unit));
  const pps = { id: r.ue(), sps: r.ue(), redundant: false };
  r.bit();
  pps.bottomPoc = r.bit() === 1;
  if (r.ue() > 0) return pps;
  r.ue();
  r.ue();
  r.bits(3);
  r.se();
  r.se();
  r.se();
  r.bits(2);
  pps.redundant = r.bit() === 1;
  return pps;
}

/** What a slice's header begins with. `picture`: what's the same in all slices of a picture, as text. */
function parseSlice(unit, spss, ppss) {
  const r = new Reader(unescape(unit.subarray(0, 60)));
  const idr = (unit[0] & 31) === 5;
  const ref = (unit[0] >> 5) & 3 ? 1 : 0;
  const first = r.ue();
  const type = "PBI"[r.ue() % 5];
  const pps = ppss[r.ue()];
  const sps = spss[pps?.sps];
  if (sps === undefined) throw new Error("a slice without parameter sets");
  if (sps.planes) r.bits(2);
  const frameNum = r.bits(sps.frameNumBits);
  // 1 the top field, 2 the bottom one.
  const field = !sps.frameMbsOnly && r.bit() === 1 ? 1 + r.bit() : 0;
  const same = [idr, ref, frameNum, field];
  if (idr) same.push(r.ue());
  if (sps.pocType === 0) {
    same.push(r.bits(sps.pocBits));
    if (pps.bottomPoc && !field) same.push(r.se());
  } else if (sps.pocType === 1 && !sps.noDelta) {
    same.push(r.se());
    if (pps.bottomPoc && !field) same.push(r.se());
  }
  const redundant = pps.redundant && r.ue() > 0;
  const picture = same.join(" ");
  return { first, type, sps, idr, ref, frameNum, field, picture, redundant };
}

/**
 * The frames of an Annex B stream, in the order they're coded: { start,
 * end, sps, kind }: from the first NAL unit that belongs to it (parameter
 * sets before it, too) to the next one's; two fields that follow each other
 * are one frame, as a sample of an MP4 file has them. `kind`: the slice
 * types in it, and "field" or "frame".
 */
export function frames(data) {
  const spss = [];
  const ppss = [];
  const list = [];
  let from = 0; // where the next frame's units start
  let pending = false; // units that belong to what comes next
  for (const u of nalUnits(data)) {
    const unit = data.subarray(u.start, u.end);
    if (u.type === 7) {
      const sps = parseSps(unit);
      spss[sps.id] = sps;
    } else if (u.type === 8) {
      const pps = parsePps(unit);
      ppss[pps.id] = pps;
    }
    if (u.type !== 1 && u.type !== 5) {
      if (!pending && u.type !== 10 && u.type !== 11 && u.type !== 12) {
        pending = true;
        from = u.start;
      }
      continue;
    }
    const slice = parseSlice(unit, spss, ppss);
    const last = list.at(-1);
    // Slices may be in any order, so the first macroblock's says nothing by
    // itself; but there's only one that has it.
    const next =
      slice.picture !== last?.picture || (slice.first === 0 && last.begun);
    if (!slice.redundant && next) {
      // The other field of the frame before (3.30, 7.4.1.2.4).
      const second =
        last !== undefined &&
        last.field + slice.field === 3 &&
        last.field !== 0 &&
        slice.field !== 0 &&
        !last.whole &&
        last.frameNum === slice.frameNum &&
        !slice.idr &&
        (last.ref || !slice.ref);
      if (second) {
        last.whole = true;
        last.begun = false;
        last.picture = slice.picture;
      } else {
        const start = pending ? from : u.start;
        list.push({ ...slice, start, whole: false, begun: false, types: "" });
      }
    }
    const frame = list.at(-1);
    if (frame === undefined) throw new Error("a stream that starts midway");
    if (!slice.redundant && slice.first === 0) frame.begun = true;
    if (!frame.types.includes(slice.type)) frame.types += slice.type;
    pending = false;
  }
  // From start code to start code.
  const code = (at) => {
    let p = at - 3;
    while (p > 0 && data[p - 1] === 0) p--;
    return p;
  };
  return list.map((f, i) => ({
    start: code(f.start),
    end: i + 1 < list.length ? code(list[i + 1].start) : data.length,
    sps: f.sps,
    kind: `${f.types} ${f.field ? "fields" : "frame"}`,
  }));
}

/** An Annex B stream as an MP4 file has it: the avcC box, and `data`'s frames (`frames`) with `size` bytes of length before each NAL unit, without the parameter sets (they're all in the box, so streams that change them can't be made so). */
export function toAvc(data, list, size = 4) {
  const units = nalUnits(data);
  const sets = [new Map(), new Map()];
  const samples = list.map((f) => {
    const parts = [];
    for (const u of units) {
      if (u.start < f.start || u.start >= f.end) continue;
      const bytes = data.subarray(u.start, u.end);
      if (u.type === 7 || u.type === 8) {
        sets[u.type - 7].set(Buffer.from(bytes).toString("hex"), bytes);
        continue;
      }
      for (let i = size - 1; i >= 0; i--)
        parts.push([Math.floor(bytes.length / 256 ** i) & 255]);
      parts.push(bytes);
    }
    return new Uint8Array(Buffer.concat(parts.map((p) => Buffer.from(p))));
  });
  const [spss, ppss] = sets.map((s) => [...s.values()]);
  const box = [1, spss[0][1], spss[0][2], spss[0][3], 0xfc | (size - 1)];
  box.push(0xe0 | spss.length);
  for (const s of spss) box.push(s.length >> 8, s.length & 255, ...s);
  box.push(ppss.length);
  for (const s of ppss) box.push(s.length >> 8, s.length & 255, ...s);
  return { avcC: Uint8Array.from(box), samples };
}
