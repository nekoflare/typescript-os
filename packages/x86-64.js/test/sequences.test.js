// Random sequences of instructions, some of them in loops, do here what they
// do on the CPU this runs on, compiled: what one instruction leaves for the
// next (flags, what's known of registers), which those alone don't show.
// `node test/sequences.test.js [n] [seed]`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MIDDLE, SIZE, difference, here, native, random } from "./native.js";
import { AVX, INTEGER, LATER, VECTOR, vexed } from "./instructions.js";

/** What fits in a case. */
const ROOM = 100;
/** Those that go elsewhere, or whose address matters. */
const ALONE =
  /^(jcc|loop|call|fault|pushf|leave|enter|string|rep string|xlat|push|pop)/;
const integer = Object.entries(INTEGER).filter(([name]) => !ALONE.test(name));
const vector = Object.entries(VECTOR).filter(
  ([name]) => !/cvt|rcp|rsqrt/.test(name),
);
const later = Object.entries(LATER);
const avx = Object.entries(AVX);

function sequence(r) {
  const code = [];
  const names = [];
  const parts = [];
  const add = (bytes, name) => {
    code.push(...bytes);
    names.push(name);
    parts.push(bytes);
  };
  // (What counts the loop is in memory, where none of them writes: a register
  // they might set again each time round.)
  const loop = r.below(3) === 0;
  const counter = [0, 8, 16, 24].map((n) => ((MIDDLE + 0x800) >>> n) & 255);
  if (loop)
    add(
      [0xc7, 0x04, 0x25, ...counter, 1 + r.below(5), 0, 0, 0],
      "mov dword [counter], n",
    );
  const top = code.length;
  for (let n = 1 + r.below(10); n > 0; n--) {
    const [name, make] = r.pick(
      r.pick([integer, integer, integer, vector, later, avx, avx]),
    );
    const [bytes, flags] = make(r);
    if (code.length + bytes.length + 24 > ROOM) break;
    add(bytes, name);
    // What it leaves undefined nobody may read; often, nobody reads any.
    if ((flags !== undefined && (~flags & 0x8d5) !== 0) || r.below(2))
      add([0x48, 0x39, 0xc0 | r.below(64)], "cmp");
    if (r.below(3) === 0)
      if (r.below(2))
        add([0x0f, 0x90 | r.below(16), 0xc0 | r.pick([0, 1, 2])], "setcc");
      else {
        // Over an instruction of 3 bytes.
        add([0x70 | r.below(16), 3], "jcc");
        add(
          [
            0x48,
            r.pick([0x01, 0x29, 0x31, 0x89]),
            0xc0 | (r.below(8) << 3) | r.pick([0, 1, 2]),
          ],
          "over",
        );
      }
  }
  if (loop) {
    add([0xff, 0x0c, 0x25, ...counter], "dec dword [counter]");
    add([0x75, (top - (code.length + 2)) & 255], "jnz");
  }
  return { code, names, parts };
}

/**
 * A shuffle in a loop, whose mask stays the same (what's compiled counts on
 * it), or is another the last time.
 */
function shuffles(r) {
  const [d, v, mask] = r.pick([
    [1, 2, 3],
    [1, 1, 3],
    [9, 12, 9],
    [10, 9, 10],
    [0, 0, 0],
  ]);
  const long = r.below(2);
  const permute = r.below(3) === 0;
  const counter = [0, 8, 16, 24].map((n) => ((MIDDLE + 0x800) >>> n) & 255);
  const loop = [
    // vpshufb d, v, mask (or vpermd d, mask, v); vpaddb ymm5, ymm5, d
    // (vpermd has it the other way round, and only of 32 bytes.)
    ...(permute
      ? vexed({
          map: 2,
          pp: 1,
          long: 1,
          op: 0x36,
          reg: d,
          other: mask,
          ...(r.below(2) ? { rm: v } : { mem: { base: 3, disp: -64 } }),
        })
      : vexed({
          map: 2,
          pp: 1,
          long,
          op: 0,
          reg: d,
          other: v,
          ...(r.below(2) ? { rm: mask } : { mem: { base: 3, disp: -64 } }),
        })),
    ...vexed({ pp: 1, long: 1, op: 0xfc, reg: 5, other: 5, rm: d }),
  ];
  // vpaddb mask, mask, ymm7, unless it isn't the last time
  const last = vexed({
    pp: 1,
    long: 1,
    op: 0xfc,
    reg: mask,
    other: mask,
    rm: 7,
  });
  if (r.below(2))
    loop.push(
      ...[0x83, 0x3c, 0x25, ...counter, 2],
      ...[0x75, last.length],
      ...last,
    );
  loop.push(0xff, 0x0c, 0x25, ...counter);
  loop.push(0x75, -(loop.length + 2) & 255);
  const code = [0xc7, 0x04, 0x25, ...counter, 6, 0, 0, 0, ...loop];
  return { code, names: ["counter", "vpshufb"], parts: [code] };
}

export function run(n, seed, options, make = sequence) {
  const r = random(seed);
  const all = new Uint8Array(n * SIZE);
  const about = [];
  for (let i = 0; i < n; i++) {
    const t = all.subarray(i * SIZE, (i + 1) * SIZE);
    const v = new DataView(t.buffer, t.byteOffset, SIZE);
    const s = make(r);
    for (let k = 0; k < 16; k++)
      // (Small ones and negative ones too, whose upper halves are known.)
      v.setBigInt64(
        8 * k,
        r.below(2) ? BigInt.asIntN(64, r.u64()) : BigInt(r.u32() | 0),
        true,
      );
    for (const k of [3, 4, 5, 7]) v.setBigUint64(8 * k, BigInt(MIDDLE), true);
    v.setBigInt64(8 * 6, BigInt(r.below(17) - 8), true);
    v.setUint32(136, 0x202 | (r.u32() & 0x8d5), true);
    v.setUint16(148, s.code.length, true);
    v.setUint16(
      150,
      r.below(8) ? 256 : 4096 - 1 - r.below(s.code.length),
      true,
    );
    t.set(s.code, 152);
    for (let k = 0; k < 64; k++)
      v.setFloat64(256 + 8 * k, (r.u32() - 2 ** 31) / 2 ** r.below(40), true);
    v.setUint32(768, 0x1f80, true);
    v.setUint16(784, 0x37f, true);
    for (let k = 0; k < 512; k += 8) v.setBigUint64(1024 + k, r.u64(), true);
    about.push(s);
  }
  const real = native(all);
  if (real === null) return null;
  const mine = here(all, options);
  const wrong = [];
  about.forEach(({ code, names, parts }, i) => {
    const [a, b] = [mine, real].map((x) =>
      x.subarray(i * SIZE, (i + 1) * SIZE),
    );
    // (Compiled code doesn't keep flags for a fault that the instructions after
    // it would have written over: only a signal's handler could see them.)
    const signal = new DataView(b.buffer, b.byteOffset).getUint32(144, true);
    const stale = options.threshold === 0 && (signal === 8 || signal === 11);
    const d = difference(a, b, stale ? { flags: 0 } : {});
    if (d.length)
      wrong.push({
        code: Buffer.from(code).toString("hex"),
        names,
        d,
        signal,
        parts,
        before: all.slice(i * SIZE, (i + 1) * SIZE),
      });
  });
  return wrong;
}

/** The fewest of its instructions (it has no loop) that still differ. */
function shorter(w, options) {
  let { parts, names, d } = w;
  const differs = (p) => {
    const t = w.before.slice();
    const code = p.flat();
    t.fill(0xcc, 152, 256);
    t.set(code, 152);
    new DataView(t.buffer).setUint16(148, code.length, true);
    return difference(here(t, options), native(t), { flags: 0 });
  };
  for (let k = parts.length - 1; k >= 0; k--) {
    const p = parts.filter((_, n) => n !== k);
    const e = p.length ? differs(p) : [];
    if (e.length) [parts, names, d] = [p, names.filter((_, n) => n !== k), e];
  }
  return {
    ...w,
    parts,
    names,
    d,
    code: parts.map((p) => Buffer.from(p).toString("hex")).join(" "),
  };
}

if (process.env.NODE_TEST_CONTEXT === undefined) {
  const n = Number(process.argv[2] ?? 2000);
  const seed = Number(process.argv[3] ?? 1);
  const options =
    process.env.MODE === "interpreter"
      ? {}
      : { threshold: 0, strays: process.env.MODE === "strays" ? 100 : 0 };
  const wrong = run(n, seed, options);
  wrong.sort((a, b) => a.code.length - b.code.length);
  const few = wrong
    .slice(0, 14)
    .map((w) => (/counter|jcc/.test(w.names.join()) ? w : shorter(w, options)));
  for (const { code, names, d } of few)
    console.log(`${names.join("; ")}\n  ${code}\n    ${d.join("\n    ")}`);
  console.log(`${wrong.length} of ${n} differ (seed ${seed})`);
} else {
  for (const [name, options] of [
    ["compiled", { threshold: 0 }],
    ["compiled, as what strays", { threshold: 0, strays: 100 }],
    ["interpreted", {}],
  ])
    test(`sequences, ${name}`, (t) => {
      const wrong = run(3000, 1, options);
      if (wrong === null) return t.skip("not on this CPU");
      assert.deepEqual(
        wrong.map((w) => `${w.code}: ${w.d.join(", ")}`),
        [],
      );
    });
  for (const strays of [0, 100])
    test(`shuffles by masks that were seen${strays ? ", as what strays" : ""}`, (t) => {
      const wrong = run(1000, 1, { threshold: 1, strays }, shuffles);
      if (wrong === null) return t.skip("not on this CPU");
      assert.deepEqual(
        wrong.map((w) => `${w.code}: ${w.d.join(", ")}`),
        [],
      );
    });
}
