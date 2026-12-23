// The reference buffer, picture order counts and lists, by hand: what
// ffmpeg can't judge (refs.test.js has what it can), as the specification
// has it.
import assert from "node:assert/strict";
import test from "node:test";
import { load } from "./dist.js";

const { Dpb } = await load("dpb.js");
const { PocState, setPoc } = await load("poc.js");
const { buildRefLists } = await load("refs.js");
const { Context } = await load("context.js");
const { SliceHeader, Sps } = await load("params.js");

const [TOP, BOTTOM, FRAME] = [1, 2, 3];
const [P, B, I] = [0, 1, 2];

/** A decoder without its macroblocks: `code` takes a header's fields, and gives the picture and its lists, as "id.structure". */
function buffer(fields = {}) {
  const ctx = new Context();
  const sps = Object.assign(new Sps(), {
    mbWidth: 1,
    mbHeight: 2,
    frameMbsOnly: false,
    maxRefFrames: 4,
    dpbFrames: 5,
    pocLsbBits: 8,
    ...fields,
  });
  const dpb = new Dpb();
  const poc = new PocState();
  ctx.sps = sps;
  dpb.activate(sps);
  const out = [];
  const code = (header) => {
    const sh = new SliceHeader();
    const { mmco = [], mods0 = [], mods1 = [], ...rest } = header;
    Object.assign(sh, { refIdc: 1, structure: FRAME, type: I }, rest);
    sh.nalType = sh.idr ? 5 : 1;
    sh.fieldPic = sh.structure !== FRAME;
    sh.bottomField = sh.structure === BOTTOM;
    sh.refCount1 = sh.type === B ? sh.refCount1 : 0;
    sh.adaptiveMarking = mmco.length > 0;
    sh.mmcoCount = mmco.length;
    mmco.forEach((op, i) => sh.mmco.set(op, 3 * i));
    sh.modificationCount0 = mods0.length;
    sh.modificationCount1 = mods1.length;
    mods0.forEach((op, i) => sh.modifications.set(op, 2 * i));
    mods1.forEach((op, i) => sh.modifications.set(op, 132 + 2 * i));
    const pic = dpb.begin(sps, sh, 0, poc);
    setPoc(poc, sps, sh, pic);
    ctx.sh = sh;
    ctx.pic = pic;
    pic.fields |= sh.structure;
    let missing = 0;
    const lists = [[], []];
    if (sh.type !== I) {
      missing = buildRefLists(ctx, dpb);
      for (let l = 0; l < 2; l++)
        for (let i = 0; i < (l ? sh.refCount1 : sh.refCount0); i++)
          lists[l].push(
            `${ctx.refs[l * 32 + i].id}.${ctx.refStructure[l * 32 + i]}`,
          );
    }
    const poc0 = [pic.pocTop, pic.pocBottom];
    dpb.finish(sps, sh, pic);
    out.push(...dpb.ready.splice(0).map((p) => p.id));
    return { pic, id: pic.id, lists, missing, poc: poc0 };
  };
  const marks = () =>
    dpb.frames
      .filter((p) => p.shortRef | p.longRef)
      .map((p) => `${p.id}:${p.shortRef}${p.longRef}`)
      .join(" ");
  return { code, ctx, dpb, out, marks, sps };
}

test("operation 6 for both fields of a frame: both are long-term", () => {
  const { code, marks, dpb } = buffer();
  code({ idr: true });
  code({
    ...{ structure: TOP, frameNum: 1, pocLsb: 2 },
    mmco: [
      [4, 1],
      [6, 0],
    ],
  });
  code({ structure: BOTTOM, frameNum: 1, pocLsb: 3, mmco: [[6, 0]] });
  assert.equal(marks(), "1:30 2:03");
  assert.equal(dpb.frames[1].longTermFrameIdx, 0);
  const next = code({
    ...{ structure: TOP, frameNum: 2, pocLsb: 4, type: P, refCount0: 4 },
    mods0: [[2, 1]],
  });
  assert.deepEqual(next.lists[0], ["2.1", "1.1", "1.2", "2.2"]);
});

test("an IDR picture's long-term fields", () => {
  const { code, marks } = buffer();
  code({ idr: true, structure: TOP, longTermReference: true });
  assert.equal(marks(), "1:01");
  code({ structure: BOTTOM, type: P, refCount0: 1, pocLsb: 1, mmco: [[6, 0]] });
  assert.equal(marks(), "1:03");
});

test("frames' lists have only frames both fields of which are references", () => {
  const { code, marks } = buffer();
  code({ idr: true });
  code({ frameNum: 1, pocLsb: 4 });
  // The bottom field of 1: 2 * 2 + 1 - 5 is 2 * 0, the other parity.
  code({ structure: TOP, frameNum: 2, pocLsb: 8, mmco: [[1, 4]] });
  code({ structure: BOTTOM, frameNum: 2, pocLsb: 9 });
  assert.equal(marks(), "1:10 2:30 3:30");
  const p = code({ frameNum: 3, pocLsb: 12, type: P, refCount0: 2 });
  assert.deepEqual(p.lists[0], ["3.3", "2.3"]);
  assert.equal(p.missing, 0);
});

test("operation 5: the picture counts from 0, for what comes after it", () => {
  for (const pocType of [0, 1, 2]) {
    const { code, out } = buffer({
      ...{ pocType, offsetForRefFrame: Int32Array.of(2) },
      reorderFrames: 2,
    });
    code({ idr: true });
    code({ frameNum: 1, pocLsb: 2 });
    const reset = code({
      ...{ frameNum: 2, pocLsb: 20, deltaPocBottom: 1 },
      mmco: [[5]],
    });
    const pic = reset.pic;
    assert.ok(reset.poc[0] > 0);
    assert.deepEqual([pic.pocTop, pic.poc, pic.frameNum], [0, 0, 0]);
    assert.equal(pic.pocBottom, pocType === 0 ? 1 : 0);
    // Both before it are out, it isn't yet.
    assert.deepEqual(out, pocType === 2 ? [1, 2, 3] : [1, 2]);
    // Its frame_num is 0 now, and so is what's counted on.
    const next = code({ frameNum: 1, pocLsb: 8, deltaPoc0: 6 });
    assert.equal(next.poc[0], [8, 8, 2][pocType]);
    if (pocType === 2) continue;
    const b = code({
      ...{ frameNum: 2, pocLsb: 4, deltaPoc0: 0, refIdc: 0, type: B },
      ...{ refCount0: 2, refCount1: 2 },
    });
    assert.deepEqual(b.lists, [
      ["3.3", "4.3"],
      ["4.3", "3.3"],
    ]);
  }
});

test("operation 5 in a bottom field, type 0: PicOrderCntLsb goes on from 0", () => {
  const { code } = buffer();
  code({ idr: true });
  code({ structure: BOTTOM, frameNum: 1, pocLsb: 200, mmco: [[5]] });
  const second = code({ structure: TOP, frameNum: 0, pocLsb: 1 });
  assert.deepEqual(second.poc, [1, 0]);
});

test("picture order count type 0 wraps both ways", () => {
  const { code } = buffer({ pocLsbBits: 4 });
  code({ idr: true });
  const lsbs = [6, 12, 2, 14, 4, 12, 3];
  const want = [6, 12, 18, 14, 20, 28, 35];
  lsbs.forEach((pocLsb, i) =>
    assert.equal(code({ frameNum: i + 1, pocLsb }).poc[0], want[i]),
  );
  // One that isn't for reference isn't counted from.
  assert.equal(code({ frameNum: 8, pocLsb: 9, refIdc: 0 }).poc[0], 41);
  assert.equal(code({ frameNum: 8, pocLsb: 1 }).poc[0], 33);
});

test("picture order count type 1, by the formula, over a wrap and a gap", () => {
  const { code, dpb } = buffer({
    ...{ pocType: 1, offsetForRefFrame: Int32Array.of(2, 4, 6) },
    ...{ offsetForNonRef: -1, offsetForTopToBottom: 1, gapsAllowed: true },
  });
  code({ idr: true });
  // Cycles of 12: the 5th reference picture is 12 + 2 + 4.
  assert.deepEqual(code({ frameNum: 5 }).poc, [18, 19]);
  assert.equal(dpb.lost, 0);
  // absFrameNum 6 is 5 for one that isn't for reference, less 1.
  assert.deepEqual(code({ frameNum: 6, refIdc: 0 }).poc, [17, 18]);
  // frame_num 14, then 2 (18) with a gap across the wrap: 6 * 12.
  assert.equal(code({ frameNum: 14, deltaPoc0: 3 }).poc[0], 4 * 12 + 6 + 3);
  assert.equal(code({ frameNum: 2 }).poc[0], 6 * 12);
});

test("gaps: made up frames slide the others out, and are never put out", () => {
  const { code, dpb, marks, out } = buffer({ maxRefFrames: 3 });
  code({ idr: true });
  code({ frameNum: 1, pocLsb: 2 });
  code({ frameNum: 3, pocLsb: 6 });
  assert.equal(dpb.lost, 1);
  assert.equal(dpb.frames.filter((p) => p.nonExisting).length, 1);
  assert.equal(marks(), "2:30 3:30 4:30");
  const far = code({ frameNum: 2, pocLsb: 40, type: P, refCount0: 2 });
  assert.equal(dpb.lost, 14);
  // Neither exists: what's nearest stands in.
  assert.deepEqual(far.lists[0], ["4.3", "4.3"]);
  dpb.flush();
  out.push(...dpb.ready.splice(0).map((p) => p.id));
  assert.deepEqual(out, [1, 2, 4, far.id]);
});

test("a gap's frames in a list: what stands in for them isn't taken for itself", () => {
  // Temporal direct prediction and the loop filter tell pictures by refId.
  const { ctx, code } = buffer({ gapsAllowed: true, frameNumBits: 4 });
  const first = code({ idr: true, frameNum: 0 });
  // Frame 1 is left out: made up, and the first in the list.
  const { lists, missing } = code({
    type: P,
    frameNum: 2,
    pocLsb: 4,
    refCount0: 2,
  });
  assert.equal(missing, 0);
  assert.deepEqual(lists[0], [`${first.id}.3`, `${first.id}.3`]);
  assert.equal(ctx.refId[1], first.id * 4 + FRAME);
  assert.notEqual(ctx.refId[0], ctx.refId[1]);
});

test("nothing to refer to at all: grey", () => {
  const { code } = buffer({ bitDepthY: 10, bitDepthC: 10 });
  const p = code({ frameNum: 7, pocLsb: 9, type: P, refCount0: 2 });
  assert.equal(p.missing, 2);
  assert.equal(p.lists[0].length, 2);
});

test("operations that can't be change nothing else", () => {
  const { code, dpb, marks } = buffer({ maxRefFrames: 2 });
  code({ idr: true });
  code({
    frameNum: 1,
    pocLsb: 2,
    mmco: [
      [1, 7],
      [2, 3],
      [3, 9, 1],
    ],
  });
  assert.equal(dpb.wrong, 3);
  assert.equal(marks(), "1:30 2:30");
  // An operation that leaves too many references.
  code({ frameNum: 2, pocLsb: 4, mmco: [[4, 0]] });
  assert.equal(marks(), "2:30 3:30");
  assert.equal(dpb.wrong, 1);
});

test("the first field's order count is its own in the second one's lists", () => {
  const { code } = buffer();
  code({ idr: true, deltaPocBottom: 1 });
  code({ structure: BOTTOM, frameNum: 1, pocLsb: 11 });
  // The current field, 10, is before its first one, 11: that's list 1's.
  const top = code({
    ...{ structure: TOP, frameNum: 1, pocLsb: 10, type: B },
    ...{ refCount0: 3, refCount1: 3 },
  });
  // (With the frame's, 10, it would be before in both.)
  assert.deepEqual(top.lists, [
    ["1.1", "1.2", "2.2"],
    ["1.1", "2.2", "1.2"],
  ]);
});

test("a field for reference after one that isn't is another frame's", () => {
  // 3.36, 3.37: both are, or neither.
  for (const [first, second, frames] of [
    [0, 0, 1],
    [1, 1, 1],
    [0, 1, 2],
  ]) {
    const { code, dpb, out } = buffer();
    code({ idr: true });
    const top = { structure: TOP, frameNum: 1, pocLsb: 2 };
    const bottom = { structure: BOTTOM, frameNum: 1, pocLsb: 3 };
    const a = code({ ...top, refIdc: first });
    const b = code({ ...bottom, refIdc: second });
    assert.equal(a.pic === b.pic, frames === 1);
    dpb.flush();
    out.push(...dpb.ready.splice(0).map((p) => p.id));
    assert.equal(out.length, 1 + frames);
  }
});

test("memory goes round, and what's held isn't written to", () => {
  const { code, dpb } = buffer({ pocType: 2 });
  const made = new Set();
  const held = [];
  for (let i = 0; i < 60; i++) {
    const { pic } = code({ idr: i % 16 === 0, frameNum: i % 16 });
    made.add(pic);
    assert.ok(!held.includes(pic));
    held.push(pic);
    // (`code` took it from `ready`.)
    if (held.length > 3) dpb.release(held.shift());
  }
  assert.ok(made.size <= 10, `${made.size} pictures`);
  // Given back twice.
  const pic = held[0];
  dpb.release(pic);
  dpb.release(pic);
  const next = [16, 17, 18, 19, 20].map(
    (n) => code({ idr: n === 16, frameNum: n % 16 }).pic,
  );
  assert.equal(new Set(next).size, 5);
});
