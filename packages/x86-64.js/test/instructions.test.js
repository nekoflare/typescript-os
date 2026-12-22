// Each instruction, in random forms from random states, does here what it
// does on the CPU this runs on: `node test/instructions.test.js [name] [n]`
// tells of one, `node --test` of all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MIDDLE, SIZE, difference, here, native, random } from "./native.js";
import { AVX, INTEGER, LATER, VECTOR, X87 } from "./instructions.js";

const DOUBLES = [
  0,
  -0,
  1,
  -1,
  1.5,
  2.5,
  -2.5,
  0.1,
  1e10,
  -1e10,
  1e300,
  -1e300,
  1e-310,
  2 ** 31,
  2 ** 63,
  -(2 ** 63),
  4294967295.5,
  Infinity,
  -Infinity,
  NaN,
  3,
  1e-5,
];

/** `n` cases of an instruction. */
function cases(name, make, n, kind) {
  const r = random(
    [...name].reduce((a, c) => (Math.imul(a, 31) + c.charCodeAt(0)) | 0, 7),
  );
  const all = new Uint8Array(n * SIZE);
  const about = [];
  const f64 = new Float64Array(1);
  const f32 = new Float32Array(1);
  const f64b = new Uint8Array(f64.buffer);
  const f32b = new Uint8Array(f32.buffer);
  /** 8 bytes: an integer, a double or two floats. */
  const fill = (to, at) => {
    const v = new DataView(to.buffer, to.byteOffset);
    const how = r.below(kind === "integer" ? 1 : 4);
    if (how === 1 || how === 3) {
      f64[0] = r.below(4)
        ? r.pick(DOUBLES)
        : (r.u32() - 2 ** 31) / 2 ** r.below(40);
      to.set(f64b, at);
    } else if (how === 2)
      for (const k of [0, 4]) {
        f32[0] = r.below(4)
          ? r.pick(DOUBLES)
          : (r.u32() - 2 ** 31) / 2 ** r.below(40);
        to.set(f32b, at + k);
      }
    else v.setBigUint64(at, r.u64(), true);
  };
  for (let i = 0; i < n; i++) {
    const t = all.subarray(i * SIZE, (i + 1) * SIZE);
    const v = new DataView(t.buffer, t.byteOffset, SIZE);
    const [bytes, flags] = make(r);
    for (let k = 0; k < 16; k++) v.setBigUint64(8 * k, r.u64(), true);
    const near = () =>
      BigInt(MIDDLE + (kind === "integer" ? r.below(100) - 50 : 0));
    for (const k of [3, 4, 5, 7]) v.setBigUint64(8 * k, near(), true);
    v.setBigInt64(8 * 6, BigInt(r.below(17) - 8), true);
    if (/string/.test(name)) v.setBigUint64(8 * 6, near(), true);
    v.setUint32(136, 0x202 | (r.u32() & 0x8d5), true);
    v.setUint16(148, bytes.length, true);
    // (Now and then on two pages.)
    v.setUint16(150, r.below(8) ? 256 : 4096 - 1 - r.below(bytes.length), true);
    t.set(bytes, 152);
    for (let k = 0; k < 16; k++)
      for (const h of [0, 8]) fill(t, 256 + 32 * k + h);
    v.setUint32(
      768,
      0x1f80 |
        (/cvtp[sd]2dq|cvt2si|3a [89ab]|v [13] 0f (5b|e6)|2ph/.test(name)
          ? r.below(4) << 13
          : 0),
      true,
    );
    v.setUint16(784, 0x37f, true);
    for (let k = 0; k < 512; k += 8) fill(t, 1024 + k);
    if (kind === "x87")
      v.setUint16(
        1024 + 256 + 112,
        0x7f | (r.pick([0, 2, 3]) << 8) | (r.below(4) << 10),
        true,
      );
    about.push({ bytes, flags });
  }
  return { all, about };
}

function check(name, make, n, kind, options) {
  const { all, about } = cases(name, make, n, kind);
  const real = native(all);
  if (real === null) return null;
  const mine = here(all, options);
  const wrong = [];
  about.forEach(({ bytes, flags }, i) => {
    const [a, b, c] = [mine, real, all].map((x) =>
      x.subarray(i * SIZE, (i + 1) * SIZE),
    );
    const d = difference(a, b, { flags, fp: kind === "x87" });
    if (d.length)
      wrong.push({ bytes: Buffer.from(bytes).toString("hex"), d, before: c });
  });
  return wrong;
}

const only = process.argv[2];
const groups = [
  [INTEGER, "integer"],
  [VECTOR, "vector"],
  [LATER, "later"],
  [AVX, "avx"],
  [X87, "x87"],
];
const mode =
  process.env.MODE === "jit"
    ? { threshold: 0 }
    : process.env.MODE === "strays"
      ? { threshold: 0, strays: 100 }
      : {};
if (process.env.NODE_TEST_CONTEXT === undefined) {
  let bad = 0;
  for (const [group, kind] of groups)
    for (const [name, make] of Object.entries(group)) {
      if (only && only !== name && only !== kind) continue;
      const n = Number(process.argv[3] ?? 400);
      let wrong;
      try {
        wrong = check(name, make, n, kind, mode);
      } catch (e) {
        wrong = [
          {
            bytes: "",
            d: [String(e.stack).split("\n").slice(0, 4).join(" | ")],
          },
        ];
      }
      if (!wrong.length) continue;
      bad++;
      console.log(`${name}: ${wrong.length} of ${n}`);
      for (const w of wrong.slice(0, only === name ? 8 : 2))
        console.log(`   ${w.bytes}\n      ${w.d.slice(0, 6).join("\n      ")}`);
    }
  console.log(bad ? `${bad} instructions differ` : "all the same");
} else
  for (const [group, kind] of groups)
    for (const [name, make] of Object.entries(group))
      test(`${kind}: ${name}`, (t) => {
        for (const [how, options] of [
          ["interpreted", {}],
          ["compiled", { threshold: 0 }],
          ["compiled, as what strays", { threshold: 0, strays: 100 }],
        ]) {
          const wrong = check(name, make, 80, kind, options);
          if (wrong === null) return t.skip("not on this CPU");
          assert.deepEqual(
            wrong.map((w) => `${how}: ${w.bytes}: ${w.d.join(", ")}`),
            [],
          );
        }
      });
