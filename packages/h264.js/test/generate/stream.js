// Random streams that are as they should be: everything the syntax allows,
// in combinations no encoder makes. What their pictures look like nobody
// knows before they're decoded; ffmpeg says what's right. Field pictures,
// long-term references, memory management, lists put in another order, slices
// of different kinds in a picture, scaling lists, weights and so on: what
// x264 doesn't do. The same options and seed give the same stream.
import { random } from "../lib/random.js";
import { BitWriter, nal } from "./bits.js";
import { Cabac } from "./cabac.js";
import { Cavlc } from "./cavlc.js";
import { decide, emptyMacroblock, write } from "./macroblock.js";
import {
  firstLists,
  FRAME,
  manage,
  modify,
  picNum,
  Reference,
  slide,
} from "./refs.js";

const range = (n) => Array.from({ length: n }, (_, i) => i);
const TOP = 1;
const BOTTOM = 2;

/** What a stream is like, if it isn't said. */
const DEFAULTS = {
  seed: 1,
  mbWidth: 6,
  /** Of frames. */
  mbHeight: 4,
  frames: 12,
  /** ChromaArrayType, and the bit depth. */
  chroma: 1,
  depth: 8,
  cabac: false,
  /** "frame", or "field": field pictures; "mbaff"; "paff": frames and field pictures; "mixed": MBAFF frames and field pictures. Not "frame": frame_mbs_only_flag is 0. */
  coding: "frame",
  transform8: false,
  /** B pictures in a row, at most; and whether they may be references. */
  bframes: 0,
  pyramid: false,
  /** max_num_ref_frames. */
  refs: 3,
  weightedP: false,
  /** weighted_bipred_idc. */
  weightedB: 0,
  /** "spatial", "temporal" or "both". */
  direct: "spatial",
  /** direct_8x8_inference_flag (always 1 with fields). */
  direct8x8: true,
  constrainedIntra: false,
  /** Slices in a picture, at most; and whether they may be of other types than the picture. */
  slices: 1,
  sliceTypes: false,
  /** Memory management: long-term references, references that go early. MMCO 5, too. */
  marking: false,
  reset: false,
  /**
   * What ffmpeg doesn't do as it's specified, so that it can't be the judge:
   *   - fields that make themselves long-term references: when the second
   *     of a frame does (which it has to), ffmpeg forgets the first; by
   *     8.2.5.4.6 it stays
   *   - B pictures after MMCO 5: the picture that has it counts from 0 then
   *     (8.2.1); ffmpeg's lists go on with what it was
   *   - frames of which one field is no reference any more, when a frame is
   *     decoded: they're in no list (8.2.4.2.1); in ffmpeg's they are
   *   - a gap in frame_num after a picture that's no reference: it counts
   *     from the last reference (7.4.3), ffmpeg from the last picture; and
   *     one before a field picture, whose frames ffmpeg has one field of
   *   - slices of a picture with other PPSs: ffmpeg refuses some, and filters
   *     all of it with one's chroma_qp_index_offset
   *   - I_PCM macroblocks of more than 8 bits, where they're filtered: their
   *     QP counts as 0 (8.7.2.2), in ffmpeg as the lowest there is, -6 for
   *     each bit more
   *   - lossless macroblocks (QP'Y 0) where QP'C isn't 0, or the other way
   *     round: only QP'Y counts (7.4.5), in ffmpeg each plane's own
   *   - B pictures while there are frames of a gap: with POC type 0 these are
   *     in no list of theirs (8.2.4.2.3); in ffmpeg's they are. With the
   *     other types, and pictures out of order, it loses some of these
   *   - MBAFF with constrained intra prediction, where of the pair on the
   *     left one macroblock may be used and the other not: Intra_8x8's
   *     corner sample of the block at the lower left (Table 6-4), the
   *     vertical mode of chroma (macroblock.js), and 4:2:2's chroma DC,
   *     which ffmpeg only gets right in the first 4x4 block
   *   - the loop filter between a P and a B slice of a picture: it matters
   *     which pictures are referred to, not by which list (8.7.2.1, note
   *     1); in a P slice ffmpeg only looks at list 0
   *   - temporal direct prediction where the co-located picture's slices
   *     have other lists: ffmpeg keeps the last slice's
   */
  beyond: false,
  /** ref_pic_list_modification. */
  reorder: false,
  /** Frame numbers left out (gaps_in_frame_num_value_allowed_flag). */
  gaps: false,
  pocType: 0,
  /** An IDR picture after so many frames. */
  idrEvery: 0,
  /** Scaling lists, in the SPS and in PPSs. */
  scaling: false,
  /** PPSs, that slices choose from. */
  ppss: 1,
  chromaQp: [0, 0],
  /** Percents of macroblocks: I_PCM, intra ones in P and B slices, skipped ones. */
  pcm: 1,
  intra: 12,
  skip: 20,
  /** QPY, from and to. */
  qp: [18, 38],
  lossless: false,
  /** "off", "on" (idc 0), or "all": idc 0 to 2, with offsets. */
  deblock: "on",
  /** The longest motion vector differences, in quarter samples. */
  farthest: 200,
  /** Units that say nothing about pictures, and parameter sets again. */
  noise: false,
  /** Slices again as redundant pictures. */
  redundant: false,
  /** num_slice_groups and slice_group_map_type: Baseline only. */
  groups: 1,
  groupType: 0,
  /** Every macroblock in a slice of its own, in the order of the picture: the same pictures as with slice groups, for macroblocks whose neighbours are all in others. */
  single: false,
  /** Slices in any order. */
  shuffled: false,
  /** Slices of one picture use several picture parameter sets, by where they start. */
  slicePpss: false,
  pcmOnly: false,
  /** In samples: left, right, top, bottom, as the crop units have it. */
  crop: null,
};

/** A slice while it's written: what macroblock.js and the writers ask. */
class Slice {
  constructor(stream, pic, type, pps) {
    Object.assign(this, {
      type,
      pps,
      pic,
      options: stream.options,
      pcm: stream.pcm,
      r: stream.r,
      cabac: stream.options.cabac,
      chroma: stream.options.chroma,
      depth: stream.options.depth,
      lossless: stream.options.lossless,
      constrainedIntra: stream.options.constrainedIntra,
      direct8x8: stream.direct8x8,
      maxWeight: stream.maxWeight,
      mbaff: pic.mbaff,
      fieldPic: pic.structure !== FRAME,
      mbs: pic.mbs,
      width: stream.options.mbWidth,
      active: [0, 0],
      valid: [[], []],
      lastQpDelta: 0,
      cabacInitIdc: 0,
      qp: 0,
      qpNow: 0,
    });
  }

  /** The macroblock `addr` if it's one of this slice that's been written. */
  got(addr) {
    const mb = this.mbs[addr];
    return mb !== undefined && mb.slice === this ? mb : null;
  }

  /** The top macroblocks of the pairs (MBAFF) around `mb`'s: A, B, C, D. */
  pairsAround(mb) {
    const w = this.width;
    const p = mb.addr >> 1;
    const x = p % w;
    const top = (q, there) => (there && q >= 0 ? this.got(2 * q) : null);
    return [
      top(p - 1, x > 0),
      top(p - w, true),
      top(p - w + 1, x < w - 1),
      top(p - w - 1, x > 0),
    ];
  }

  /**
   * What's at (x, y) relative to `mb` (6.4.12): { mb, x, y } in the
   * macroblock it's in, or null. w and h: a macroblock's size in the plane
   * that's meant.
   */
  neighbour(mb, x, y, w, h) {
    if (x >= 0 && x < w && y >= 0 && y < h) return { mb, x, y };
    if (y >= h || (x >= w && y >= 0)) return null;
    if (this.mbaff) return this.neighbourMbaff(mb, x, y, w, h);
    const width = this.width;
    const column = mb.addr % width;
    let addr = mb.addr;
    if (y < 0) addr -= width;
    if (x < 0) {
      if (column === 0) return null;
      addr--;
    }
    if (x >= w) {
      if (column === width - 1) return null;
      addr++;
    }
    const n = addr < 0 ? null : this.got(addr);
    return n === null ? null : { mb: n, x: (x + w) % w, y: (y + h) % h };
  }

  /** Table 6-4, row by row. */
  neighbourMbaff(mb, x, y, w, h) {
    const [A, B, C, D] = this.pairsAround(mb);
    const frame = !mb.field;
    const top = (mb.addr & 1) === 0;
    const at = (pair, second, yM) => {
      if (pair === null) return null;
      const n = second ? this.mbs[pair.addr + 1] : pair;
      return { mb: n, x: (x + w) % w, y: (yM + h) % h };
    };
    const above = (pair) => {
      if (frame || !top) return at(pair, true, y);
      if (pair === null) return null;
      return pair.field ? at(pair, false, y) : at(pair, true, 2 * y);
    };
    if (y < 0) {
      if (x < 0) {
        if (!frame || top) return above(D);
        if (A === null) return null;
        return A.field ? at(A, true, (y + h) >> 1) : at(A, false, y);
      }
      if (x < w) {
        if (frame && !top)
          return { mb: this.mbs[mb.addr - 1], x, y: (y + h) % h };
        return above(B);
      }
      return frame && !top ? null : above(C);
    }
    if (A === null) return null;
    if (frame === !A.field) return at(A, !top, y);
    if (frame) return at(A, (y & 1) === 1, (y + (top ? 0 : h)) >> 1);
    const line = 2 * y + (top ? 0 : 1);
    return line < h ? at(A, false, line) : at(A, true, line - h);
  }
}

export class Stream {
  constructor(options) {
    const o = { ...DEFAULTS, ...options };
    // What lossless macroblocks have may not leave the samples' range
    // (8.5.1), which weights would lead to.
    if (o.lossless) o.weightedP = false;
    if (o.lossless) o.weightedB = 0;
    if (o.pocType !== 0 && o.bframes > 0) o.gaps &&= o.beyond;
    if (o.chroma === 2 && ["mbaff", "mixed"].includes(o.coding))
      o.constrainedIntra &&= o.beyond;
    this.options = o;
    this.r = random(o.seed);
    // What a stream's twin doesn't have doesn't disturb what they share.
    this.rGroups = random(o.seed + 1000);
    this.pcm = o.pcm;
    if (o.depth > 8 && o.deblock !== "off" && !o.beyond) this.pcm = 0;
    this.units = [];
    /** Each slice, as it's written: its type, and its lists as [{ structure, long, frameNum, poc, nonExisting }]. */
    this.slices = [];
    /** Each frame, as it's written: [the sequence it's in, its place there]: the order they're to come out in. */
    this.shown = [];
    this.sequences = 0;
    this.fields = o.coding !== "frame";
    this.direct8x8 = this.fields || o.direct8x8;
    this.frameNumBits = 4;
    this.pocBits = 5 + this.r(4);
    this.maxLong = 0;
    /** What's kept for reference. */
    this.refs = [];
    this.nextId = 1;
    this.frameNumBefore = 0;
    this.idrId = 0;
    /** The heaviest of any scaling list. */
    this.maxWeight = o.scaling ? 42 : 16;
    /** POC type 1's offsets. */
    this.offsets = {
      nonRef: this.r(5) - 2,
      topToBottom: this.r(4) - 1,
      ref: range(1 + this.r(3)).map(() => 1 + this.r(5)),
    };
    this.frameNumOffset = 0;
    this.frameNumLast = 0;
    this.reorder = o.bframes > 0 ? Math.min(3, o.bframes) + 1 : 0;
  }

  /** The whole stream. */
  make() {
    const o = this.options;
    const bframes = o.reset && !o.beyond ? 0 : o.bframes;
    this.parameterSets();
    let left = o.frames;
    /** Since the last IDR picture: how many frames, in output order. */
    let shown = 0;
    let since = Infinity;
    while (left > 0) {
      if (since >= (o.idrEvery || Infinity) || since === Infinity) {
        shown = 0;
        since = 0;
        this.picture({ type: "I", idr: true, ref: true, shown });
        shown++;
        since++;
        left--;
        continue;
      }
      // Not in a picture whose frame_num is 1: the next one couldn't be told
      // from it (7.4.1.2.4, note 1).
      const reset =
        o.reset && (this.frameNumBefore & 15) !== 0 && this.r(4) === 0;
      const b = reset ? 0 : Math.min(left - 1, this.r(bframes + 1));
      // With POC type 2 no two pictures in a row may be no references.
      const ref = b > 0 || reset || this.r(4) !== 0 || !this.lastRef;
      const type = this.r(10) === 0 ? "I" : "P";
      this.picture({ type, idr: false, ref, shown: shown + b, reset });
      if (reset) {
        shown = 1;
      } else {
        this.between(shown, b);
        shown += b + 1;
      }
      since += b + 1;
      left -= b + 1;
    }
    if (o.noise && this.r(2)) this.units.push(nal(0, 11, []));
    return Buffer.concat(this.units);
  }

  /** `count` B pictures from `shown` on, in output order. */
  between(shown, count) {
    if (count === 0) return;
    const middle = this.options.pyramid ? count >> 1 : 0;
    const ref = this.options.pyramid && count > 1 && this.r(4) !== 0;
    this.picture({ type: "B", idr: false, ref, shown: shown + middle });
    this.between(shown, middle);
    this.between(shown + middle + 1, count - middle - 1);
  }

  // ---- Parameter sets

  /** The scaling lists of a parameter set, `count` of them. */
  writeScaling(w, count) {
    const { r } = this;
    for (let i = 0; i < count; i++) {
      const present = r(3) !== 0;
      w.bit(present);
      if (!present) continue;
      const size = i < 6 ? 16 : 64;
      const how = r(4);
      if (how === 0) {
        // The default list: next is 0 at once.
        w.se(-8);
        continue;
      }
      // Ends early, or not: the last value goes on.
      const end = how === 1 ? 1 + r(size - 1) : size;
      let last = 8;
      for (let j = 0; j < size; j++) {
        if (j === end) {
          w.se(last > 128 ? 256 - last : -last);
          break;
        }
        const next = 5 + Math.floor((j * 24) / size) + r(12);
        w.se(next - last);
        last = next;
      }
    }
  }

  parameterSets() {
    const { r, options: o } = this;
    const w = new BitWriter();
    const high =
      o.transform8 || o.scaling || o.chroma !== 1 || o.depth > 8 || o.lossless;
    let profile;
    if (o.groups > 1 || o.redundant || o.shuffled) profile = 66;
    else if (o.chroma === 3 || o.lossless) profile = 244;
    else if (o.chroma === 2) profile = 122;
    else if (o.depth > 8) profile = 110;
    else profile = high || o.chroma === 0 ? 100 : 77;
    w.bits(profile, 8);
    w.bits(0, 8);
    w.bits(40, 8);
    w.ue(0);
    if (profile >= 100) {
      w.ue(o.chroma);
      if (o.chroma === 3) w.bit(0);
      w.ue(o.depth - 8);
      w.ue(o.depth - 8);
      w.bit(o.lossless);
      const scaling = o.scaling && r(3) !== 0;
      w.bit(scaling);
      if (scaling) this.writeScaling(w, o.chroma === 3 ? 12 : 8);
    }
    w.ue(this.frameNumBits - 4);
    w.ue(o.pocType);
    if (o.pocType === 0) w.ue(this.pocBits - 4);
    else if (o.pocType === 1) {
      const { nonRef, topToBottom, ref } = this.offsets;
      w.bit(0);
      w.se(nonRef);
      w.se(topToBottom);
      w.ue(ref.length);
      for (const v of ref) w.se(v);
    }
    w.ue(o.refs);
    w.bit(o.gaps);
    w.ue(o.mbWidth - 1);
    w.ue((this.fields ? o.mbHeight / 2 : o.mbHeight) - 1);
    w.bit(!this.fields);
    if (this.fields) w.bit(["mbaff", "mixed"].includes(o.coding));
    w.bit(this.direct8x8);
    w.bit(o.crop !== null);
    if (o.crop) for (const v of o.crop) w.ue(v);
    // The VUI: only how far pictures are reordered.
    w.bit(1);
    w.bits(0, 8);
    w.bit(1);
    w.bit(1);
    w.ue(0);
    w.ue(0);
    w.ue(12);
    w.ue(12);
    w.ue(this.reorder);
    w.ue(Math.min(16, o.refs + this.reorder + 1));
    w.end();
    this.sps = w.bytes;

    this.ppss = range(o.ppss).map((id) => {
      const p = new BitWriter();
      const vary = o.ppss > 1;
      const pps = {
        id,
        bottomPoc: this.fields && o.pocType !== 2,
        defaults: [1 + r(3), 1 + r(3)],
        weightedP: o.weightedP && (!vary || r(3) !== 0),
        weightedB: vary && o.weightedB ? r(3) : o.weightedB,
        initQp: 20 + r(12),
        chromaQp: vary ? [r(25) - 12, r(25) - 12] : o.chromaQp,
        transform8: o.transform8 && (!vary || r(3) !== 0),
        redundant: o.redundant,
      };
      if (o.lossless && !o.beyond) pps.chromaQp = [0, 0];
      p.ue(id);
      p.ue(0);
      p.bit(o.cabac);
      p.bit(pps.bottomPoc);
      p.ue(o.groups - 1);
      if (o.groups > 1) this.writeGroups(p);
      p.ue(pps.defaults[0] - 1);
      p.ue(pps.defaults[1] - 1);
      p.bit(pps.weightedP);
      p.bits(pps.weightedB, 2);
      p.se(pps.initQp - 26);
      p.se(0);
      if (profile < 100) pps.chromaQp = [pps.chromaQp[0], pps.chromaQp[0]];
      p.se(pps.chromaQp[0]);
      p.bit(1);
      p.bit(o.constrainedIntra);
      p.bit(pps.redundant);
      if (profile >= 100) {
        p.bit(pps.transform8);
        const scaling = o.scaling && r(3) !== 0;
        p.bit(scaling);
        if (scaling)
          this.writeScaling(
            p,
            6 + (pps.transform8 ? (o.chroma === 3 ? 6 : 2) : 0),
          );
        p.se(pps.chromaQp[1]);
      }
      p.end();
      pps.bytes = p.bytes;
      return pps;
    });
    this.sendSets();
  }

  sendSets() {
    this.units.push(nal(3, 7, this.sps));
    for (const pps of this.ppss) this.units.push(nal(3, 8, pps.bytes));
  }

  /** The slice groups' map (8.2.2), and its syntax. */
  writeGroups(p) {
    const { rGroups: r, options: o } = this;
    const { mbWidth: w, mbHeight: h, groups, groupType } = o;
    const size = w * h;
    p.ue(groupType);
    let map = new Array(size).fill(groups - 1);
    if (groupType === 0) {
      const runs = range(groups).map(() => (o.pcmOnly ? 1 + r(5) : 1));
      for (const n of runs) p.ue(n - 1);
      let i = 0;
      while (i < size)
        for (let g = 0; g < groups && i < size; i += runs[g++])
          for (let j = 0; j < runs[g] && i + j < size; j++) map[i + j] = g;
    } else if (groupType === 1) {
      map = map.map(
        (_, i) => ((i % w) + ((Math.floor(i / w) * groups) >> 1)) % groups,
      );
    } else if (groupType === 2) {
      const boxes = range(groups - 1).map(() => {
        const x0 = r(w);
        const y0 = r(h);
        return [x0, y0, x0 + r(w - x0), y0 + r(h - y0)];
      });
      for (const [x0, y0, x1, y1] of boxes) {
        p.ue(y0 * w + x0);
        p.ue(y1 * w + x1);
      }
      for (let g = groups - 2; g >= 0; g--) {
        const [x0, y0, x1, y1] = boxes[g];
        for (let y = y0; y <= y1; y++)
          for (let x = x0; x <= x1; x++) map[y * w + x] = g;
      }
    } else if (groupType === 6) {
      p.ue(size - 1);
      map = map.map((_, i) =>
        o.pcmOnly ? r(groups) : ((i % w) + 2 * Math.floor(i / w)) % groups,
      );
      const bits = groups > 4 ? 3 : groups > 2 ? 2 : 1;
      for (const g of map) p.bits(g, bits);
    } else {
      // Two groups, whose sizes slices say (slice_group_change_cycle).
      this.direction = r(2);
      this.changeRate = 1 + r(size >> 1);
      p.bit(this.direction);
      p.ue(this.changeRate - 1);
      map = null;
    }
    this.map = map;
  }

  /** The map of types 3 to 5 for one slice_group_change_cycle. */
  changingMap(cycle) {
    const { mbWidth: w, mbHeight: h, groupType } = this.options;
    const size = w * h;
    const d = this.direction;
    const units = Math.min(cycle * this.changeRate, size);
    const upper = d ? size - units : units;
    if (groupType === 4) return range(size).map((i) => (i < upper ? d : 1 - d));
    if (groupType === 5) {
      const map = new Array(size);
      let k = 0;
      for (let x = 0; x < w; x++)
        for (let y = 0; y < h; y++) map[y * w + x] = k++ < upper ? d : 1 - d;
      return map;
    }
    const map = new Array(size).fill(1);
    let x = (w - d) >> 1;
    let y = (h - d) >> 1;
    let [left, top, right, bottom] = [x, y, x, y];
    let [dx, dy] = [d - 1, d];
    for (let k = 0, vacant; k < units; k += vacant ? 1 : 0) {
      vacant = map[y * w + x] === 1;
      if (vacant) map[y * w + x] = 0;
      if (dx === -1 && x === left) {
        left = Math.max(left - 1, 0);
        x = left;
        [dx, dy] = [0, 2 * d - 1];
      } else if (dx === 1 && x === right) {
        right = Math.min(right + 1, w - 1);
        x = right;
        [dx, dy] = [0, 1 - 2 * d];
      } else if (dy === -1 && y === top) {
        top = Math.max(top - 1, 0);
        y = top;
        [dx, dy] = [1 - 2 * d, 0];
      } else if (dy === 1 && y === bottom) {
        bottom = Math.min(bottom + 1, h - 1);
        y = bottom;
        [dx, dy] = [2 * d - 1, 0];
      } else {
        x += dx;
        y += dy;
      }
    }
    return map;
  }

  // ---- Pictures

  /** A frame: one picture, or two fields. */
  picture(plan) {
    const { r, options: o } = this;
    this.noise();
    if (plan.idr) this.sequences++;
    this.shown.push([this.sequences, plan.shown]);
    // MMCO 5 begins another one, after this picture.
    if (plan.reset) this.sequences++;
    const frames = ["mbaff", "mixed"].includes(o.coding) ? "mbaff" : "frame";
    let coding = o.coding;
    if (coding === "mixed" || coding === "paff")
      coding = r(2) ? "field" : frames;
    // MMCO 5 is only in frames here.
    if (plan.reset) coding = frames;
    const maxFrameNum = 1 << this.frameNumBits;
    let frameNum = 0;
    if (plan.idr) {
      this.refs = [];
      this.maxLong = 0;
      this.idrId = (this.idrId + 1) & 7;
      this.frameNumBefore = 0;
      this.frameNumOffset = 0;
      this.frameNumLast = 0;
    } else {
      frameNum = (this.frameNumBefore + 1) % maxFrameNum;
      const mayGap =
        (o.beyond || (this.lastRef && coding !== "field")) &&
        // Something has to be there that can slide out.
        (this.refs.length < o.refs || this.refs.some((f) => f.short));
      if (o.gaps && mayGap && r(4) === 0)
        for (let n = 1 + r(2); n > 0; n--) {
          const f = new Reference(this.nextId++, frameNum, [
            Infinity,
            Infinity,
          ]);
          slide(this.refs, { frameNum, maxFrameNum }, o.refs);
          f.short = 3;
          f.nonExisting = true;
          this.refs = this.refs.filter((g) => g.short | g.long);
          this.refs.push(f);
          this.frameNumBefore = frameNum;
          if (frameNum < this.frameNumLast) this.frameNumOffset += maxFrameNum;
          this.frameNumLast = frameNum;
          // Of types 1 and 2 they have counts, as if nothing were written.
          const count = this.frameNumOffset + frameNum;
          if (o.pocType === 2) f.poc = [2 * count, 2 * count];
          if (o.pocType === 1) {
            const top = this.expectedCount(count, true);
            f.poc = [top, top + this.offsets.topToBottom];
          }
          frameNum = (frameNum + 1) % maxFrameNum;
        }
    }
    const bottomFirst = this.fields && r(3) === 0;
    let poc = this.orderCounts(
      plan,
      frameNum,
      maxFrameNum,
      bottomFirst,
      coding,
    );
    const own = new Reference(this.nextId++, frameNum, [Infinity, Infinity]);
    const common = {
      ...plan,
      frameNum,
      maxFrameNum,
      pocType: o.pocType,
      sequence: this,
      own,
      counts: poc,
    };
    if (coding === "field") {
      const first = bottomFirst ? BOTTOM : TOP;
      this.codePicture({ ...common, structure: first, second: false });
      // An IDR picture's second field is a P or I field that isn't IDR.
      let type = plan.type;
      if (type === "I" && r(3) !== 0) type = "P";
      this.codePicture({
        ...common,
        type,
        idr: false,
        structure: 3 - first,
        second: true,
      });
    } else
      this.codePicture({
        ...common,
        structure: FRAME,
        mbaff: coding === "mbaff",
        second: false,
      });
    this.lastRef = plan.ref;
    if (plan.ref) this.frameNumBefore = frameNum;
    this.frameNumLast = frameNum;
    if (plan.reset) {
      // As if it had been an IDR picture (7.4.3, 8.2.1).
      const least = Math.min(...own.poc);
      own.poc = own.poc.map((v) => v - least);
      own.frameNum = 0;
      this.frameNumBefore = 0;
      this.frameNumLast = 0;
      this.frameNumOffset = 0;
    }
  }

  /** expectedPicOrderCnt of POC type 1 (8.2.1.2): `n` is FrameNumOffset + frame_num. */
  expectedCount(n, isRef) {
    const { nonRef, ref } = this.offsets;
    const count = !isRef && n > 0 ? n - 1 : n;
    let expected = isRef ? 0 : nonRef;
    if (count > 0) {
      const sum = ref.reduce((a, b) => a + b, 0);
      expected += Math.floor((count - 1) / ref.length) * sum;
      for (let i = 0; i <= (count - 1) % ref.length; i++) expected += ref[i];
    }
    return expected;
  }

  /** TopFieldOrderCnt and BottomFieldOrderCnt, as wanted, or as the type has them; and what's written for that. */
  orderCounts(plan, frameNum, maxFrameNum, bottomFirst, coding) {
    const o = this.options;
    let top = 2 * plan.shown;
    let bottom = top;
    if (this.fields) bottomFirst ? top++ : bottom++;
    if (o.pocType === 0) return { top, bottom, delta: [0, 0] };
    if (!plan.idr && frameNum < this.frameNumLast)
      this.frameNumOffset += maxFrameNum;
    const n = this.frameNumOffset + frameNum;
    if (o.pocType === 2) {
      top = plan.idr ? 0 : 2 * n - (plan.ref ? 0 : 1);
      return { top, bottom: top, delta: [0, 0] };
    }
    const { topToBottom } = this.offsets;
    const expected = this.expectedCount(n, plan.ref);
    // An IDR picture has to have a count of 0: min(top, bottom).
    const delta = [top - expected, 0];
    if (coding === "field") delta[1] = bottom - expected - topToBottom;
    else if (this.fields) delta[1] = bottom - top - topToBottom;
    else bottom = top + topToBottom;
    if (plan.idr && !this.fields && topToBottom < 0) {
      delta[0] -= topToBottom;
      top -= topToBottom;
      bottom -= topToBottom;
    }
    return { top, bottom, delta };
  }

  /** One picture: a frame or a field. */
  codePicture(pic) {
    const { r, options: o } = this;
    const { own, structure } = pic;
    pic.mbaff = pic.mbaff ?? false;
    pic.mbs = [];
    pic.pps = null;
    pic.poc =
      structure === FRAME
        ? Math.min(pic.counts.top, pic.counts.bottom)
        : structure === TOP
          ? pic.counts.top
          : pic.counts.bottom;
    const size = (o.mbWidth * o.mbHeight) / (structure === FRAME ? 1 : 2);
    pic.marks = pic.ref ? this.planMarking(pic) : null;
    pic.changeCycle = 0;
    if (o.groups > 1 && o.groupType >= 3 && o.groupType <= 5) {
      pic.changeCycle = this.rGroups(Math.ceil(size / this.changeRate) + 1);
      this.map = this.changingMap(pic.changeCycle);
    }

    // What's by chance in a macroblock depends only on where it is, if the
    // stream has a twin that has it in another slice.
    const twin = o.single || o.groups > 1 || o.shuffled;
    const seeds = twin ? range(size).map(() => r(1 << 30)) : null;
    const shared = twin ? r(1 << 30) : 0;

    // Which macroblocks (or pairs) each slice has.
    const unit = pic.mbaff ? 2 : 1;
    const all = range(size / unit);
    let runs = [];
    if (o.single) runs = all.map((a) => [a]);
    else {
      const groups =
        o.groups > 1
          ? range(o.groups).map((g) => all.filter((a) => this.map[a] === g))
          : [all];
      for (const group of groups) {
        const cuts = new Set();
        for (let n = r(o.slices); n > 0; n--) cuts.add(r(group.length));
        let from = 0;
        for (const cut of [...cuts].sort((a, b) => a - b)) {
          if (cut > from) runs.push(group.slice(from, cut));
          from = cut;
        }
        if (group.length > from) runs.push(group.slice(from));
      }
    }
    // (By numbers of its own: a twin in order has the same others.)
    if (o.shuffled)
      for (let i = runs.length - 1; i > 0; i--) {
        const j = this.rGroups(i + 1);
        [runs[i], runs[j]] = [runs[j], runs[i]];
      }
    this.later = [];
    for (const run of runs) {
      if (twin) this.r = random(shared);
      this.slice(
        pic,
        run.map((a) => a * unit),
        seeds,
      );
    }
    if (twin) this.r = random(shared + 1);
    // Redundant pictures come after the primary one.
    this.units.push(...this.later);

    // It's decoded: now it's one to refer to.
    own.poc[0] = structure & TOP ? pic.counts.top : own.poc[0];
    own.poc[1] = structure & BOTTOM ? pic.counts.bottom : own.poc[1];
    if (pic.ref) this.mark(pic);
  }

  /** What dec_ref_pic_marking( ) will say. */
  planMarking(pic) {
    const { r, options: o } = this;
    if (pic.idr) {
      const long =
        o.marking && r(3) === 0 && (o.beyond || pic.structure === FRAME);
      return { idr: true, long };
    }
    if (pic.reset) return { ops: [[5]] };
    const { own, structure } = pic;
    const copy = () => this.refs.map((f) => Object.assign(new Reference(), f));
    const count = (refs) => refs.filter((f) => f.short | f.long).length;
    const now = structure === FRAME ? pic.frameNum : 2 * pic.frameNum + 1;
    // A second field goes where the first one went.
    const with6 = pic.second && own.long !== 0;
    const room = pic.second ? 0 : 1;
    const halves =
      structure !== FRAME && (o.beyond || (o.coding === "field" && !o.reset));
    const sliding =
      !with6 &&
      (count(this.refs) + room <= o.refs || this.refs.some((f) => f.short));
    if (sliding && (!o.marking || r(3) === 0)) return { ops: null };
    for (let attempt = 0; attempt < 50; attempt++) {
      const refs = copy();
      // A copy of the first field, for the second one's commands.
      const mine =
        refs.find((f) => f.id === own.id) ??
        Object.assign(new Reference(), own);
      const state = { ...pic, own: mine, sequence: { maxLong: this.maxLong } };
      const ops = [];
      const done = (op) => {
        manage(refs, state, mine, [op]);
        ops.push(op);
      };
      const others = () =>
        refs.filter((f) => f.id !== own.id && (f.short | f.long) !== 0);
      const parts = structure === FRAME ? [FRAME] : [1, 2];
      const numbers = (frame, long) =>
        parts
          .filter((s) => ((long ? frame.long : frame.short) & s) === s)
          .map((s) => picNum({ frame, structure: s, long }, pic));
      const drop = (frame, some) => {
        const long = frame.long !== 0;
        let which = numbers(frame, long);
        if (some && which.length > 1) which = [which[r(2)]];
        for (const n of which) done(long ? [2, n] : [1, now - n - 1]);
        return which.length > 0;
      };
      try {
        const some = o.marking ? r(4) : 0;
        if (o.marking && (state.sequence.maxLong === 0 || r(6) === 0))
          done([4, r(3) === 0 ? 0 : 1 + r(Math.min(3, o.refs))]);
        for (let i = 0; i < some; i++) {
          const list = others().filter((f) => !f.nonExisting);
          if (list.length === 0) break;
          const f = list[r(list.length)];
          const what = r(4);
          if (what === 0) drop(f, halves && r(2) === 0);
          else if (what < 3 && f.short === 3 && state.sequence.maxLong > 0) {
            const idx = r(state.sequence.maxLong);
            for (const n of numbers(f, false)) done([3, now - n - 1, idx]);
          }
        }
        if (with6) {
          if (own.longIdx >= state.sequence.maxLong || mine.long === 0)
            continue;
          done([6, own.longIdx]);
        } else if (
          o.marking &&
          !pic.second &&
          (o.beyond || structure === FRAME) &&
          state.sequence.maxLong > 0 &&
          r(4) === 0
        )
          done([6, r(state.sequence.maxLong)]);
        let stuck = false;
        while (others().length + 1 > o.refs && !stuck) {
          const list = others();
          stuck = !drop(list[r(list.length)], false);
        }
        if (stuck) continue;
        return { ops };
      } catch {
        // Something was in the way of something else: another try.
      }
    }
    if (sliding) return { ops: null };
    throw new Error("no way to mark this picture was found");
  }

  mark(pic) {
    const { own, marks, structure } = pic;
    if (marks.idr) {
      if (marks.long) {
        own.long = structure;
        own.longIdx = 0;
        this.maxLong = 1;
      } else own.short = structure;
    } else if (marks.ops === null) {
      if (!pic.second) slide(this.refs, pic, this.options.refs);
      own.short |= structure;
    } else if (marks.ops[0]?.[0] === 5) {
      this.refs = [];
      this.maxLong = 0;
      own.short |= structure;
    } else {
      manage(this.refs, pic, own, marks.ops);
      if (!marks.ops.some((op) => op[0] === 6)) own.short |= structure;
    }
    if (!this.refs.includes(own)) this.refs.push(own);
    this.refs = this.refs.filter((f) => (f.short | f.long) !== 0);
    if (this.refs.length > this.options.refs)
      throw new Error("more references than there may be");
  }

  /** Units that decoders leave out. */
  noise() {
    const { r } = this;
    if (!this.options.noise) return;
    if (r(2)) this.units.push(nal(0, 9, [0xf0], 3));
    if (r(3) === 0) this.sendSets();
    if (r(3) === 0) {
      // SEI: user_data_unregistered.
      const bytes = range(16 + r(20)).map(() => r(4) * r(80));
      this.units.push(nal(0, 6, [5, bytes.length, ...bytes, 0x80], 2 + r(3)));
    }
    if (r(4) === 0) this.units.push(nal(0, 24 + r(8), [1 + r(255), 0, 0, 1]));
  }

  // ---- Slices

  /** A slice of the macroblocks `addrs` (of MBAFF frames: the top ones of its pairs). */
  slice(pic, addrs, seeds) {
    const { r, options: o } = this;
    let type = pic.type;
    const mix = o.beyond || o.deblock === "off";
    if (o.sliceTypes && (o.direct === "spatial" || o.beyond) && r(4) === 0)
      type = type === "B" && mix && r(2) ? "P" : "I";
    const some = (t) =>
      firstLists(this.refs, pic, t)[0].some((e) => !e.frame.nonExisting);
    const gap = !o.beyond && this.refs.some((f) => f.nonExisting);
    if (type === "B" && (gap || !some("B"))) type = "P";
    if (type === "P" && !some("P")) type = "I";
    const chosen = this.ppss[r(this.ppss.length)];
    const pps = o.slicePpss
      ? this.ppss[addrs[0] % this.ppss.length]
      : o.beyond
        ? chosen
        : (pic.pps ??= chosen);
    const s = new Slice(this, pic, type, pps);
    const [low, high] = o.qp;
    s.qp = low + r(high - low + 1);
    s.qpNow = s.qp;
    s.cabacInitIdc = r(3);
    const w = new BitWriter();
    const again = o.redundant ? new BitWriter() : null;
    const header = this.header(s, pic, addrs[0]);
    header(w, 0);
    s.writer = o.cabac ? new Cabac(w) : new Cavlc(w);
    s.writer.start(s);
    if (again) {
      // The same data after the other header.
      header(again, 1);
      const both = new BitWriter();
      both.bit = (b) => {
        BitWriter.prototype.bit.call(w, b);
        again.bit(b);
      };
      both.align = (b) => {
        if (w.count !== again.count) throw new Error("I_PCM and redundancy");
        w.align(b);
        again.align(b);
      };
      both.end = () => {
        w.end();
        again.end();
      };
      s.writer.w = both;
    }
    this.macroblocks(s, addrs, seeds);
    const refIdc = pic.ref ? 1 + r(3) : 0;
    // cabac_zero_words may follow.
    const tail = o.noise && o.cabac && r(3) === 0 ? [0, 0] : [];
    const unit = pic.idr ? 5 : 1;
    this.units.push(
      nal(refIdc, unit, [...w.bytes, ...tail], o.noise ? 2 + r(3) : 2),
    );
    if (again) this.later.push(nal(refIdc, unit, again.bytes, 2));
  }

  /** slice_header( ), all chosen: a function that writes it, given the redundant_pic_cnt. */
  header(s, pic, first) {
    const { r, options: o } = this;
    const { type, pps } = s;
    // 5 more: all slices of the picture are of this type.
    const five = o.sliceTypes ? 0 : r(2) * 5;
    const number = { P: 0, B: 1, I: 2 }[type] + five;
    const spatial = this.chooseLists(s, pic);
    this.slices.push({
      type,
      lists: (s.lists ?? []).map((list) =>
        list.map(({ frame, structure, long }) => {
          const { frameNum, nonExisting } = frame;
          return {
            structure,
            long,
            frameNum,
            nonExisting,
            poc: [...frame.poc],
          };
        }),
      ),
    });
    const weights =
      (type === "P" && pps.weightedP) || (type === "B" && pps.weightedB === 1)
        ? this.weights(s)
        : null;
    const idc = o.deblock === "off" ? 1 : o.deblock === "on" ? 0 : r(3);
    const offsets = o.deblock === "all" ? [r(13) - 6, r(13) - 6] : [0, 0];
    return (w, redundant) => {
      w.ue(first / (pic.mbaff ? 2 : 1));
      w.ue(number);
      w.ue(pps.id);
      w.bits(pic.frameNum, this.frameNumBits);
      if (this.fields) {
        w.bit(pic.structure !== FRAME);
        if (pic.structure !== FRAME) w.bit(pic.structure === BOTTOM);
      }
      if (pic.idr) w.ue(this.idrId);
      const { top, bottom, delta } = pic.counts;
      const frame = pic.structure === FRAME;
      if (o.pocType === 0) {
        const count = pic.structure === BOTTOM ? bottom : top;
        const size = 2 ** this.pocBits;
        w.bits(((count % size) + size) % size, this.pocBits);
        if (pps.bottomPoc && frame) w.se(bottom - top);
      } else if (o.pocType === 1) {
        w.se(pic.structure === BOTTOM ? delta[1] : delta[0]);
        if (pps.bottomPoc && frame) w.se(delta[1]);
      }
      if (pps.redundant) w.ue(redundant);
      if (type === "B") w.bit(spatial);
      if (type !== "I") {
        const same =
          s.active[0] === pps.defaults[0] &&
          (type === "P" || s.active[1] === pps.defaults[1]);
        w.bit(!same);
        if (!same) {
          w.ue(s.active[0] - 1);
          if (type === "B") w.ue(s.active[1] - 1);
        }
        for (const changes of s.changes) {
          w.bit(changes.length > 0);
          if (changes.length === 0) continue;
          for (const [op, value] of changes) {
            w.ue(op);
            w.ue(value);
          }
          w.ue(3);
        }
      }
      if (weights) weights(w);
      if (pic.ref) {
        const { marks } = pic;
        if (pic.idr) {
          w.bit(0);
          w.bit(marks.long);
        } else {
          w.bit(marks.ops !== null);
          if (marks.ops) {
            for (const op of marks.ops) for (const v of op) w.ue(v);
            w.ue(0);
          }
        }
      }
      if (o.cabac && type !== "I") w.ue(s.cabacInitIdc);
      w.se(s.qp - pps.initQp);
      w.ue(idc);
      if (idc !== 1) {
        w.se(offsets[0]);
        w.se(offsets[1]);
      }
      if (o.groups > 1 && o.groupType >= 3 && o.groupType <= 5) {
        const size = o.mbWidth * o.mbHeight;
        w.bits(
          pic.changeCycle,
          Math.ceil(Math.log2(Math.ceil(size / this.changeRate) + 1)),
        );
      }
    };
  }

  /** How long the lists of `s` are, and how they're changed; what may be used of them. Returns direct_spatial_mv_pred_flag. */
  chooseLists(s, pic) {
    const { r, options: o } = this;
    s.changes = [];
    if (s.type === "I") return false;
    const alike = o.direct !== "spatial" && !o.beyond;
    if (alike && pic.lists) {
      Object.assign(s, pic.lists);
      return pic.lists.spatial;
    }
    const lists = firstLists(this.refs, pic, s.type);
    let temporal =
      s.type === "B" &&
      (o.direct === "temporal" || (o.direct === "both" && r(2) === 1));
    // Temporal direct needs all of list 0.
    const plain = temporal && r(2) === 0;
    s.lists = lists.map((list) => {
      const most = pic.structure === FRAME ? 16 : 32;
      const length = Math.min(list.length, most);
      let size = plain || r(3) === 0 ? length : 1 + r(length);
      const exists = list.filter((e) => !e.frame.nonExisting);
      const changes = [];
      let out = list;
      const want = o.reorder && !plain && r(3) !== 0 ? 1 + r(3) : 0;
      // The first has to be one that's there.
      const need = list[0].frame.nonExisting ? 1 : 0;
      const pictures = pic.structure === FRAME ? 1 : 2;
      const maxPicNum = pic.maxFrameNum * pictures;
      let before =
        pic.structure === FRAME ? pic.frameNum : 2 * pic.frameNum + 1;
      for (let i = 0; i < Math.max(want, need) && i < size; i++) {
        const e = exists[r(exists.length)];
        const n = picNum(e, pic);
        if (e.long) changes.push([2, n]);
        else {
          // It counts modulo maxPicNum: up or down is the same.
          const up = (((n - before - 1) % maxPicNum) + maxPicNum) % maxPicNum;
          changes.push(
            r(2) ? [1, up] : [0, (2 * maxPicNum - up - 2) % maxPicNum],
          );
          before = (n + maxPicNum) % maxPicNum;
        }
        out = modify(out, i, e, 1000);
      }
      size = Math.min(size, out.length);
      s.changes.push(changes);
      return out.slice(0, size);
    });
    s.active = [s.lists[0].length, s.lists[1]?.length ?? 0];
    s.valid = [0, 1].map((l) =>
      range(s.active[l]).filter((i) => !s.lists[l][i].frame.nonExisting),
    );
    for (const list of s.lists)
      for (const e of list) pic.own.used.add(e.frame.id);
    if (temporal) {
      // Whatever the co-located picture referred to has to be in list 0.
      const col = s.lists[1][0].frame;
      const has = (id, structure) =>
        s.lists[0].some((e) => e.frame.id === id && e.structure === structure);
      const parts = pic.structure === FRAME ? [FRAME] : [TOP, BOTTOM];
      temporal =
        !col.nonExisting &&
        [...col.used].every((id) => parts.every((p) => has(id, p)));
    }
    const { changes, active, valid } = s;
    pic.lists = { lists: s.lists, changes, active, valid, spatial: !temporal };
    return !temporal;
  }

  /** pred_weight_table( ). */
  weights(s) {
    const { r, options: o } = this;
    // Two weights of a bi-predicted block may add up to 128 at most.
    const most = s.type === "B" ? 6 : 7;
    const denominators = [r(most + 1), r(most + 1)];
    const lists = s.active.slice(0, s.type === "B" ? 2 : 1).map((n) =>
      range(n).map(() =>
        [0, 1].map((c) => {
          if (r(3) === 0) return null;
          const near = 1 << denominators[c];
          const one = () => [
            r(4) === 0 ? r(127) - 63 : Math.min(63, near + r(9) - 4),
            r(3) === 0 ? r(256) - 128 : r(21) - 10,
          ];
          return c === 0 ? [one()] : [one(), one()];
        }),
      ),
    );
    return (w) => {
      w.ue(denominators[0]);
      if (o.chroma !== 0) w.ue(denominators[1]);
      for (const list of lists)
        for (const entry of list)
          entry.forEach((of, c) => {
            if (c === 1 && o.chroma === 0) return;
            w.bit(of !== null);
            if (of) for (const pair of of) for (const v of pair) w.se(v);
          });
    };
  }

  // ---- slice_data( )

  macroblocks(s, addrs, seeds) {
    const o = this.options;
    const w = s.writer;
    const code = (mb) => {
      if (seeds) s.r = random(seeds[mb.addr]);
      decide(s, mb);
      s.mbs[mb.addr] = mb;
      write(s, mb);
      s.lastQpDelta = mb.qpDelta;
    };
    const skips = (addr) => {
      if (seeds) s.r = random(seeds[addr] ^ 0x5555);
      return s.type !== "I" && !o.pcmOnly && s.r(100) < o.skip;
    };
    if (!s.mbaff) {
      addrs.forEach((addr, i) => {
        const mb = emptyMacroblock(s, addr, false);
        mb.skip = skips(addr);
        if (s.type !== "I") w.skip(s, mb, mb.skip);
        if (mb.skip) {
          s.mbs[addr] = mb;
          s.lastQpDelta = 0;
        } else code(mb);
        w.endOfSlice(s, i === addrs.length - 1);
      });
      return;
    }
    addrs.forEach((addr, i) => {
      const skipped = [skips(addr), skips(addr + 1)];
      const pair = [0, 1].map((k) => emptyMacroblock(s, addr + k, false));
      const [A, B] = s.pairsAround(pair[0]);
      const guess = A !== null ? A.field : B !== null ? B.field : false;
      const field = skipped[0] && skipped[1] ? guess : s.r(2) === 1;
      let told = false;
      pair.forEach((mb, k) => {
        mb.skip = skipped[k];
        if (s.type !== "I") {
          // Before the flag is there, it's taken to be as the neighbours'.
          mb.field = told ? field : guess;
          if (k === 1 && !told) pair[0].field = guess;
          w.skip(s, mb, mb.skip);
        }
        mb.field = field;
        if (k === 1) pair[0].field = field;
        if (mb.skip) {
          s.mbs[mb.addr] = mb;
          s.lastQpDelta = 0;
        } else {
          if (!told) w.fieldFlag(s, mb);
          told = true;
          code(mb);
        }
        if (k === 1) w.endOfSlice(s, i === addrs.length - 1);
      });
    });
  }
}
