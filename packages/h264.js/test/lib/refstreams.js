// Makes streams that ask everything of the reference buffer: frames and
// field pictures mixed, all three types of picture order count, sliding
// window and memory management operations, long-term references, modified
// lists, gaps in frame_num, operation 5. No encoder at hand makes most of
// that. The pictures are only flat macroblocks, but each inter one is of a
// random entry of the lists, with its entry's own weight offset: a wrong
// list, picture or order shows in the samples, and ffmpeg is the judge.
//
// It keeps no model of the buffer of its own, but looks at what the decoder
// that's tested has in its: if that's wrong, the stream asks for what isn't
// there, and ffmpeg says so, or decodes something else.
import { load } from "../dist.js";
import { random } from "./random.js";

const W = 8;
const H = 8;
const I_SLICE = 7;

/** Writes the bits of a NAL unit. */
export class Writer {
  bytes = [];
  acc = 0;
  n = 0;
  u(v, n) {
    for (let i = n - 1; i >= 0; i--) {
      this.acc = this.acc * 2 + (Math.floor(v / 2 ** i) % 2);
      if (++this.n === 8) {
        this.bytes.push(this.acc);
        this.acc = this.n = 0;
      }
    }
  }
  flag(v) {
    this.u(v ? 1 : 0, 1);
  }
  ue(v) {
    const n = Math.floor(Math.log2(v + 1));
    this.u(0, n);
    this.u(v + 1, n + 1);
  }
  se(v) {
    this.ue(v > 0 ? 2 * v - 1 : -2 * v);
  }
  align() {
    while (this.n !== 0) this.u(0, 1);
  }
  /** The NAL unit, with its start code and the emulation prevention bytes. */
  unit(refIdc, type) {
    this.u(1, 1);
    this.align();
    const out = [0, 0, 0, 1, (refIdc << 5) | type];
    let zeros = 0;
    for (const b of this.bytes) {
      if (zeros === 2 && b < 4) {
        out.push(3);
        zeros = 0;
      }
      out.push(b);
      zeros = b === 0 ? zeros + 1 : 0;
    }
    return out;
  }
}

/**
 * A stream of `count` frames for `options`:
 *   pocType, fields (0 to 1: how often field pictures), refs
 *   (max_num_ref_frames), reorder (B pictures between others, at most),
 *   mmco, long, gaps, reset (operation 5), modify: how often, 0 to 1
 */
export async function makeStream(seed, options) {
  const { Decoder } = await load("index.js");
  const rnd = random(seed);
  const chance = (p) => rnd(1 << 20) < p * (1 << 20);
  const { pocType, refs: maxRefs, reorder } = options;
  const o = { fields: 0, mmco: 0, long: 0, gaps: 0, reset: 0, modify: 0 };
  Object.assign(o, options);
  const problems = [];
  const decoder = new Decoder({ onDamage: (m) => problems.push(m) });
  const { dpb } = decoder;
  const FRAME_BITS = 4;
  const MAX_FRAME = 1 << FRAME_BITS;
  const LSB_BITS = 8;
  const interlaced = o.fields > 0;
  const stream = [];
  const send = (bytes) => {
    stream.push(...bytes);
    decoder.decode(Uint8Array.from(bytes));
    for (let f; (f = decoder.next()); decoder.release(f));
  };

  // ---- Parameter sets
  const cycle = Array.from({ length: rnd(4) }, () => rnd(9) - 2);
  const offsets = { nonRef: rnd(5) - 3, bottom: rnd(5) - 2 };
  const sps = new Writer();
  sps.u(77, 8);
  sps.u(0, 8);
  sps.u(40, 8);
  sps.ue(0);
  sps.ue(FRAME_BITS - 4);
  sps.ue(pocType);
  if (pocType === 0) sps.ue(LSB_BITS - 4);
  if (pocType === 1) {
    sps.flag(0);
    sps.se(offsets.nonRef);
    sps.se(offsets.bottom);
    sps.ue(cycle.length);
    for (const c of cycle) sps.se(c);
  }
  sps.ue(maxRefs);
  sps.flag(o.gaps > 0);
  sps.ue(W - 1);
  sps.ue((interlaced ? H / 2 : H) - 1);
  sps.flag(!interlaced);
  if (interlaced) sps.flag(0);
  sps.flag(1);
  sps.flag(0);
  sps.flag(1); // vui_parameters_present_flag, all but the restrictions 0
  sps.u(0, 8);
  sps.flag(1);
  sps.flag(1);
  for (let i = 0; i < 4; i++) sps.ue(0);
  sps.ue(pocType === 2 ? 0 : reorder);
  sps.ue(Math.min(16, maxRefs + reorder + 1));
  const pps = new Writer();
  pps.ue(0);
  pps.ue(0);
  pps.flag(0);
  pps.flag(1); // bottom_field_pic_order_in_frame_present_flag
  pps.ue(0);
  pps.ue(0);
  pps.ue(0);
  pps.flag(1);
  pps.u(1, 2);
  pps.se(0);
  pps.se(0);
  pps.se(0);
  pps.flag(1);
  pps.flag(0);
  pps.flag(0);
  send([...sps.unit(3, 7), ...pps.unit(3, 8)]);

  // ---- What the headers count on
  /** The frame_num of the last reference picture; -1 at the start. */
  let prevRef = -1;
  let lastNonRef = false;
  /** The time that picture order counts are counted from. */
  let origin = 0;
  let prevNum = 0;
  let numOffset = 0;
  let maxLong = 0;
  /** The ids of pictures with operation 5. */
  const restarted = new Set();

  /** 8.2.1.2: what's expected before the deltas. */
  function expected(num, idr, reference) {
    if (idr) numOffset = 0;
    else if (prevNum > num) numOffset += MAX_FRAME;
    prevNum = num;
    let abs = cycle.length ? numOffset + num : 0;
    if (!reference && abs > 0) abs--;
    let poc = 0;
    for (let i = 0; i < abs; i++) poc += cycle[i % cycle.length];
    return poc + (reference ? 0 : offsets.nonRef);
  }

  /** Marks as they are now: copies, to be changed as operations are chosen. */
  const marks = () =>
    dpb.frames
      .filter((p) => p.shortRef | p.longRef)
      .map((p) => ({
        short: p.shortRef,
        long: p.longRef,
        idx: p.longTermFrameIdx,
        num: p.frameNum,
        made: p.nonExisting,
        id: p.id,
      }));

  /** The references a picture of `structure` may use, with their numbers. */
  function usable(structure, num) {
    const list = [];
    for (const m of marks()) {
      if (m.made) continue;
      const wrap = m.num > num ? m.num - MAX_FRAME : m.num;
      if (structure === 3) {
        if (m.short === 3) list.push({ long: false, picNum: wrap });
        if (m.long === 3) list.push({ long: true, picNum: m.idx });
      } else
        for (const parity of [1, 2]) {
          const same = parity === structure ? 1 : 0;
          if (m.short & parity)
            list.push({ long: false, picNum: 2 * wrap + same });
          if (m.long & parity)
            list.push({ long: true, picNum: 2 * m.idx + same });
        }
    }
    return list;
  }

  /** ref_pic_list_modification( ) that puts `wanted` first. */
  function modification(w, wanted, structure, num) {
    w.flag(wanted.length > 0);
    if (wanted.length === 0) return;
    const max = structure === 3 ? MAX_FRAME : 2 * MAX_FRAME;
    let pred = structure === 3 ? num : 2 * num + 1;
    for (const r of wanted) {
      if (r.long) {
        w.ue(2);
        w.ue(r.picNum);
        continue;
      }
      const to = r.picNum < 0 ? r.picNum + max : r.picNum;
      const up = to > pred ? to - pred : to - pred + max;
      if (chance(0.5)) {
        w.ue(1);
        w.ue(up - 1);
      } else {
        w.ue(0);
        w.ue(up === max ? max - 1 : max - up - 1);
      }
      pred = to;
    }
    w.ue(3);
  }

  /** Choose operations that leave room for the current picture. `second`: its frame's other field is there. Null for the sliding window. */
  function operations(structure, num, second) {
    const ops = [];
    const curr = structure === 3 ? num : 2 * num + 1;
    const all = marks();
    const mine = second ? all.at(-1) : null;
    const others = second ? all.slice(0, -1) : all;
    const wrap = (m) => (m.num > num ? m.num - MAX_FRAME : m.num);
    const fields = structure === 3 ? [3] : [1, 2];
    const number = (base, f) =>
      structure === 3 ? base : 2 * base + (f === structure ? 1 : 0);
    const drop = (m) => {
      for (const f of fields) {
        if ((m.short & f) === f) ops.push([1, curr - number(wrap(m), f) - 1]);
        if ((m.long & f) === f) ops.push([2, number(m.idx, f)]);
      }
      if (structure !== 3 || m.short === 3 || m.long === 3)
        m.short = m.long = 0;
    };
    const left = () => others.filter((m) => m.short | m.long);
    const freeIdx = () => {
      const idx = rnd(maxLong);
      for (const m of left()) if (m.long && m.idx === idx) m.short = m.long = 0;
      return idx;
    };
    const full = !second && left().length >= maxRefs;
    const allLong = full && !left().some((m) => m.short);
    if (!allLong && !chance(o.mmco)) return null;
    if (maxLong === 0 && chance(o.long)) {
      maxLong = 1 + rnd(maxRefs);
      ops.push([4, maxLong]);
    } else if (maxLong > 0 && chance(0.05)) {
      maxLong = rnd(maxLong + 1);
      ops.push([4, maxLong]);
      for (const m of left())
        if (m.long && m.idx >= maxLong) m.short = m.long = 0;
    }
    if (chance(0.4) && left().length) drop(left()[rnd(left().length)]);
    if (structure !== 3 && chance(0.3)) {
      // One field of a frame only.
      const m = left().find((p) => p.short === 3);
      if (m) {
        const f = 1 + rnd(2);
        ops.push([1, curr - number(wrap(m), f) - 1]);
        m.short &= ~f;
      }
    }
    if (maxLong > 0 && chance(o.long)) {
      const from = left().filter(
        (m) => !m.made && !m.long && (structure !== 3 || m.short === 3),
      );
      if (from.length) {
        const m = from[rnd(from.length)];
        const { short } = m;
        const idx = freeIdx();
        for (const f of fields)
          if ((short & f) === f)
            ops.push([3, curr - number(wrap(m), f) - 1, idx]);
        m.long = short;
        m.short = 0;
        m.idx = idx;
      }
    }
    // (Operation 6 for both fields of a frame leaves ffmpeg with the second
    // one alone: test/dpb.test.js has that.)
    const long = structure === 3 && maxLong > 0 && chance(o.long / 2);
    let idx = 0;
    if (long) idx = freeIdx();
    // Frames can't unmark what has one field left: those have to be few.
    while (!second && left().length >= maxRefs) {
      const m = left().find(
        (p) => structure !== 3 || p.short === 3 || p.long === 3,
      );
      if (!m) return undefined;
      drop(m);
    }
    if (long) ops.push([6, idx]);
    if (mine === undefined) return undefined;
    return ops;
  }

  /** A picture: the frame or field `structure` at `time` (its fields' times). */
  function picture(p) {
    const { structure, num, idr, reference, kind, time, second } = p;
    const w = new Writer();
    const frame = structure === 3;
    const list = idr || kind === "I" ? [] : usable(structure, num);
    const type = list.length === 0 ? "I" : kind;
    w.ue(0);
    w.ue(type === "I" ? I_SLICE : type === "P" ? 5 : 6);
    w.ue(0);
    w.u(num, FRAME_BITS);
    if (interlaced) {
      w.flag(!frame);
      if (!frame) w.flag(structure === 2);
    }
    if (idr) w.ue(p.idrId);

    const [top, bottom] = time.map((t) => t - origin);
    if (pocType === 0) {
      const poc = structure === 2 ? bottom : top;
      w.u(((poc % 256) + 256) % 256, LSB_BITS);
      if (frame) w.se(bottom - top);
    } else if (pocType === 1) {
      const base = expected(num, idr, reference);
      if (structure === 2) w.se(bottom - base - offsets.bottom);
      else w.se(top - base);
      if (frame) w.se(bottom - top - offsets.bottom);
    }

    const counts = [0, 0];
    if (type !== "I") {
      if (type === "B") w.flag(1); // direct_spatial_mv_pred_flag
      const wanted = [];
      for (let l = 0; l < (type === "B" ? 2 : 1); l++) {
        // Lists are only what's asked for where frames don't exist, and
        // where ffmpeg's first lists aren't the specification's: it has
        // frames in them of which only one field is a reference (it says
        // they're missing then), and the picture order counts of pictures
        // with operation 5 as they were before that.
        const made = marks().some(
          (m) =>
            m.made ||
            (type === "B" && restarted.has(m.id)) ||
            (frame && ((m.short | m.long) !== 3 || (m.short && m.long))),
        );
        let mods = [];
        if (made || chance(o.modify)) {
          const n = 1 + rnd(Math.min(6, list.length + 2));
          for (let i = 0; i < n; i++) mods.push(list[rnd(list.length)]);
        }
        counts[l] = made ? mods.length : 1 + rnd(list.length);
        mods = mods.slice(0, counts[l]);
        wanted.push(mods);
      }
      w.flag(1);
      w.ue(counts[0] - 1);
      if (type === "B") w.ue(counts[1] - 1);
      for (const mods of wanted) modification(w, mods, structure, num);
      w.ue(0);
      w.ue(0);
      for (const count of counts)
        for (let i = 0; i < count; i++) {
          w.flag(1);
          w.se(1);
          w.se(rnd(41) - 20);
          w.flag(0);
        }
    }
    if (reference) {
      if (idr) {
        w.flag(0);
        w.flag(p.longIdr);
        maxLong = p.longIdr ? 1 : 0;
      } else {
        const ops = p.reset ? [[5]] : p.ops;
        w.flag(ops !== null);
        if (ops !== null) {
          for (const op of ops) for (const v of op) w.ue(v);
          w.ue(0);
        }
        if (p.reset) maxLong = 0;
      }
    }
    w.se(0);
    w.ue(1);

    // Macroblocks: flat ones, copies with an offset, and skipped ones.
    let run = 0;
    const te = (v, count) => {
      if (count === 2) w.flag(v === 0);
      else if (count > 2) w.ue(v);
    };
    const mbs = frame ? W * H : (W * H) / 2;
    for (let mb = 0; mb < mbs; mb++) {
      if (type !== "I") {
        if (chance(0.1)) {
          run++;
          continue;
        }
        w.ue(run);
        run = 0;
        if (chance(0.75)) {
          const mode = type === "P" ? 0 : 1 + rnd(3);
          w.ue(mode);
          if (mode !== 2) te(rnd(counts[0]), counts[0]);
          if (mode >= 2) te(rnd(counts[1]), counts[1]);
          for (let i = mode === 3 ? 4 : 2; i > 0; i--) w.se(0);
          w.ue(0); // coded_block_pattern
          continue;
        }
      }
      w.ue(25 + (type === "I" ? 0 : type === "P" ? 5 : 23));
      w.align();
      for (const n of [256, 64, 64]) {
        const v = 40 + rnd(176);
        for (let i = 0; i < n; i++) w.bytes.push(v);
      }
    }
    if (run > 0) w.ue(run);
    send(w.unit(reference ? 1 + rnd(3) : 0, idr ? 5 : 1));
    if (problems.length)
      throw new Error(`seed ${seed}, ${p.name}: ${problems.join("; ")}`);

    if (second || frame || !p.pair) lastNonRef = !reference;
    if (reference) prevRef = num;
    if (p.reset) {
      restarted.add(dpb.frames.at(-1).id);
      origin = frame ? Math.min(...time) : structure === 1 ? time[0] : time[1];
      prevRef = prevNum = numOffset = 0;
    }
  }

  // ---- The frames, in the order they're coded
  let idrId = 0;
  function frame(slot, kind, reset = false) {
    const idr = kind === "IDR";
    const fields = chance(o.fields);
    // Which field is first, or both at once (frames only).
    const order = rnd(interlaced && !fields ? 3 : 2);
    const time = [2 * slot + (order & 1), 2 * slot + (order === 0 ? 1 : 0)];
    if (!interlaced) time[0] = time[1] = 2 * slot;
    if (idr) {
      origin = Math.min(...time);
      idrId = (idrId + 1) % 4;
    }
    let after = 0;
    let gapped = false;
    const reference = idr || kind === "P" || chance(0.4) || lastNonRef;
    let num = idr ? 0 : (prevRef + 1) % MAX_FRAME;
    const gap = 1 + rnd(maxRefs + 2);
    // (ffmpeg doesn't count it for picture order counts where frame_num
    // wraps inside a gap.)
    const wraps = pocType !== 0 && prevRef + gap >= MAX_FRAME;
    if (!idr && chance(o.gaps) && !wraps) {
      // (The made up frames count for the picture order counts, too.)
      for (let i = 0; i < gap && pocType === 1; i++)
        expected((num + i) % MAX_FRAME, false, true);
      num = (num + gap) % MAX_FRAME;
      prevRef = (num + MAX_FRAME - 1) % MAX_FRAME;
      gapped = true;
    }
    const first = time[0] <= time[1] ? 1 : 2;
    const structures = fields ? [first, 3 - first] : [3];
    const longIdr = idr && !fields && chance(o.long);
    after = num;
    for (const structure of structures) {
      const second = structure !== 3 && structure !== first;
      let ops = null;
      if (reference && !(idr && !second) && !(reset && !second)) {
        if (second || !gapped) ops = operations(structure, after, second);
        while (ops === undefined) ops = operations(structure, after, second);
      }
      picture({
        name: `frame ${slot} (${kind}, ${structure})`,
        structure,
        num: after,
        idr: idr && !second,
        idrId,
        longIdr,
        reference,
        // (Gaps are filled only when it comes: what's left then isn't known
        // here.)
        kind:
          (idr || gapped) && !second
            ? "I"
            : kind === "B"
              ? "B"
              : chance(0.1)
                ? "I"
                : "P",
        time,
        second,
        pair: fields,
        reset: reset && !second,
        ops,
      });
      if (reset && !second) after = 0;
    }
  }

  let slot = 0;
  frame(slot++, "IDR");
  while (slot < options.count) {
    const between = pocType === 2 ? 0 : rnd(reorder + 1);
    const last = slot + between;
    if (chance(0.04)) frame(slot++, "IDR");
    // (Nothing that comes after operation 5 is shown before its picture.)
    else if (chance(o.reset)) frame(slot++, "P", true);
    else {
      frame(last, "P");
      for (; slot < last; slot++) frame(slot, "B");
      slot++;
    }
  }
  return Uint8Array.from(stream);
}
