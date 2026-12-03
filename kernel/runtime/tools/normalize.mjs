// Writes runtime/src/normalize.h, the runtime's Unicode normalization tables
// (String.prototype.normalize), from node's own normalize (V8's, which is
// right: node is the oracle), code point by code point. Run from kernel/:
//   node runtime/tools/normalize.mjs
//
// node doesn't say what a mark's canonical combining class is, but only their
// order matters to normalizing, and that it does say: two marks after a base
// are swapped by NFD exactly when the first one's class is the greater. The
// classes here are ranks, 1 up, in that order. Before writing anything, the
// algorithm the runtime uses (done here in JavaScript too) is checked against
// node for every code point and for runs of marks.
import { writeFileSync } from "node:fs";

const SBASE = 0xac00,
  SCOUNT = 11172;
const isHangul = (c) => c >= SBASE && c < SBASE + SCOUNT;
const isSurrogate = (c) => c >= 0xd800 && c <= 0xdfff;
const cps = (s) => [...s].map((p) => p.codePointAt(0));
const str = (a) => String.fromCodePoint(...a);

const all = [];
for (let c = 0; c <= 0x10ffff; c++)
  if (!isSurrogate(c) && !isHangul(c)) all.push(c);

// ---- What decomposes, and to what (fully: NFD's and NFKD's).
const canonical = new Map();
const compat = new Map();
for (const c of all) {
  const s = String.fromCodePoint(c);
  const d = s.normalize("NFD");
  const k = s.normalize("NFKD");
  if (d !== s) canonical.set(c, cps(d));
  if (k !== d) compat.set(c, cps(k));
}

// ---- Which code points are marks (class above 0), and their order.
const reorders = (x, y) => {
  const s = "a" + String.fromCodePoint(x, y);
  return s.normalize("NFD") !== s;
};
// U+0345's class is the greatest (240), U+0334's the least (1).
const marks = all.filter(
  (c) =>
    !canonical.has(c) &&
    (c === 0x345 || reorders(0x345, c) || reorders(c, 0x334)),
);
const classes = []; // a mark of each class, least first
const rank = new Map();
for (const m of marks) {
  // The first class not less than m's: x is less than m when "x m" stays (and "m x" doesn't).
  let lo = 0,
    hi = classes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (reorders(m, classes[mid])) lo = mid + 1;
    else hi = mid;
  }
  if (lo < classes.length && !reorders(classes[lo], m)) continue; // the same class: ranked below
  classes.splice(lo, 0, m);
}
for (const m of marks) {
  let lo = 0,
    hi = classes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (reorders(m, classes[mid])) lo = mid + 1;
    else hi = mid;
  }
  rank.set(m, lo + 1);
}
if (classes.length > 255) throw new Error(`${classes.length} classes`);
const ccc = (c) => rank.get(c) ?? 0;

// ---- What composes: pairs, from the composites NFC keeps (none it excludes).
const pairs = new Map(); // a -> Map(b -> c)
for (const [c, d] of canonical) {
  if (
    d.length < 2 ||
    String.fromCodePoint(c).normalize("NFC") !== String.fromCodePoint(c)
  )
    continue;
  let found = false;
  for (let i = d.length - 1; i >= 0 && !found; i--) {
    const rest = d.filter((_, j) => j !== i);
    const a = cps(str(rest).normalize("NFC"));
    if (
      a.length !== 1 ||
      str([a[0], d[i]]).normalize("NFC") !== String.fromCodePoint(c)
    )
      continue;
    if (!pairs.has(a[0])) pairs.set(a[0], new Map());
    pairs.get(a[0]).set(d[i], c);
    found = true;
  }
  if (!found) throw new Error(`U+${c.toString(16)}: no pair composes it`);
}

// ---- The algorithm, as the runtime does it.
const LBASE = 0x1100,
  VBASE = 0x1161,
  TBASE = 0x11a7,
  LCOUNT = 19,
  VCOUNT = 21,
  TCOUNT = 28,
  NCOUNT = VCOUNT * TCOUNT;
function normalize(input, compose, k) {
  const out = [];
  for (const c of input) {
    if (isHangul(c)) {
      const s = c - SBASE;
      out.push(
        LBASE + Math.floor(s / NCOUNT),
        VBASE + Math.floor((s % NCOUNT) / TCOUNT),
      );
      if (s % TCOUNT) out.push(TBASE + (s % TCOUNT));
      continue;
    }
    const d = (k && compat.get(c)) || canonical.get(c);
    if (d === undefined) out.push(c);
    else out.push(...d);
  }
  // Canonical order: marks sorted by class, stably, between starters.
  for (let i = 1; i < out.length; i++) {
    const c = out[i],
      cc = ccc(c);
    if (cc === 0) continue;
    let j = i;
    while (j > 0 && ccc(out[j - 1]) > cc) {
      out[j] = out[j - 1];
      j--;
    }
    out[j] = c;
  }
  if (!compose) return out;
  const res = [];
  let starter = -1; // index in res
  let last = 0; // the class of what was last added after the starter (-1: a starter, blocking)
  for (const c of out) {
    const cc = ccc(c);
    if (
      starter >= 0 &&
      (last < cc || (last === 0 && res.length - 1 === starter))
    ) {
      const s = res[starter];
      let m;
      if (s >= LBASE && s < LBASE + LCOUNT && c >= VBASE && c < VBASE + VCOUNT)
        m = SBASE + ((s - LBASE) * VCOUNT + (c - VBASE)) * TCOUNT;
      else if (
        isHangul(s) &&
        (s - SBASE) % TCOUNT === 0 &&
        c > TBASE &&
        c < TBASE + TCOUNT
      )
        m = s + (c - TBASE);
      else m = pairs.get(s)?.get(c);
      if (m !== undefined) {
        res[starter] = m;
        continue;
      }
    }
    if (cc === 0) {
      starter = res.length;
      last = 0;
    } else last = cc;
    res.push(c);
  }
  return res;
}

// ---- Checked against node.
const FORMS = [
  ["NFC", true, false],
  ["NFD", false, false],
  ["NFKC", true, true],
  ["NFKD", false, true],
];
let bad = 0;
let checked = 0;
const check = (input) => {
  checked++;
  const s = str(input);
  for (const [form, compose, k] of FORMS) {
    const want = s.normalize(form);
    const got = str(normalize(input, compose, k));
    if (got !== want && bad++ < 20)
      console.log(
        `${form} ${input.map((c) => c.toString(16)).join(" ")}: ${cps(got)
          .map((c) => c.toString(16))
          .join(" ")}, node ${cps(want)
          .map((c) => c.toString(16))
          .join(" ")}`,
      );
  }
};
for (let c = 0; c <= 0x10ffff; c++) if (!isSurrogate(c)) check([c]);
// Runs of marks after bases (and Hangul jamo), the same each time.
let seed = 1;
const rand = (n) => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return (seed >>> 8) % n;
};
const bases = [
  ...new Set([...pairs.keys(), 0x61, 0x1100, 0x1161, 0x11a8, 0xac00, 0xac01]),
];
const tails = [
  ...marks,
  ...new Set([...pairs.values()].flatMap((m) => [...m.keys()])),
  0x1161,
  0x11a8,
  0x61,
];
for (let i = 0; i < 200000; i++) {
  const run = [bases[rand(bases.length)]];
  for (let n = rand(5); n >= 0; n--) run.push(tails[rand(tails.length)]);
  if (rand(4) === 0)
    run.push(...cps(String.fromCodePoint(all[rand(all.length)])));
  check(run);
}
console.log(`${checked} inputs checked`);
if (bad) throw new Error(`${bad} differ from node`);

// ---- Written out.
const hex = (n) => "0x" + n.toString(16).toUpperCase();
const pool = [];
const decompRows = (map) =>
  [...map]
    .sort((x, y) => x[0] - y[0])
    .map(([c, d]) => {
      const off = pool.length;
      pool.push(...d);
      if (d.length > 255) throw new Error("long");
      return `  {${hex(c)}, ${off}, ${d.length}},`;
    })
    .join("\n");
const canonRows = decompRows(canonical);
const compatRows = decompRows(compat);
const cccRuns = [];
for (const m of [...marks].sort((x, y) => x - y)) {
  const r = cccRuns[cccRuns.length - 1];
  if (r !== undefined && r[1] === m - 1 && r[2] === ccc(m)) r[1] = m;
  else cccRuns.push([m, m, ccc(m)]);
}
const pairRows = [...pairs]
  .flatMap(([a, m]) => [...m].map(([b, c]) => [a, b, c]))
  .sort((x, y) => x[0] - y[0] || x[1] - y[1])
  .map(([a, b, c]) => `  {${hex(a)}, ${hex(b)}, ${hex(c)}},`);
if (pool.length > 65535) throw new Error("pool too big for uint16 offsets");
const poolRows = [];
for (let i = 0; i < pool.length; i += 12)
  poolRows.push(
    "  " +
      pool
        .slice(i, i + 12)
        .map(hex)
        .join(", ") +
      ",",
  );

writeFileSync(
  "runtime/src/normalize.h",
  `// Unicode normalization, made by runtime/tools/normalize.mjs from node ${process.version}'s
// (ICU ${process.versions.icu}, Unicode ${process.versions.unicode}). Don't edit: run it again.
//
// Decompositions are full ones (NFD's of a code point; NFKD's where that's
// another), as code points in the pool, sorted by code point. Marks' classes
// are ranks in canonical combining class order (not the classes themselves),
// as runs of code points with the same one. Pairs compose to what NFC keeps,
// sorted by both. Hangul syllables are left to arithmetic.
#pragma once
#include <stdint.h>

typedef struct {
  uint32_t cp;
  uint16_t off;
  uint8_t n;
} jsos_norm_decomp;

typedef struct {
  uint32_t lo, hi;
  uint8_t rank;
} jsos_norm_class;

typedef struct {
  uint32_t a, b, c;
} jsos_norm_pair;

static const uint32_t jsos_norm_pool[] = {
${poolRows.join("\n")}
};
static const jsos_norm_decomp jsos_norm_canonical[] = {
${canonRows}
};
static const jsos_norm_decomp jsos_norm_compat[] = {
${compatRows}
};
static const jsos_norm_class jsos_norm_classes[] = {
${cccRuns.map(([a, b, r]) => `  {${hex(a)}, ${hex(b)}, ${r}},`).join("\n")}
};
static const jsos_norm_pair jsos_norm_pairs[] = {
${pairRows.join("\n")}
};
`,
);
console.log(
  `canonical ${canonical.size}, compat ${compat.size}, pool ${pool.length}, marks ${marks.length} in ${classes.length} classes (${cccRuns.length} runs), pairs ${pairRows.length}`,
);
