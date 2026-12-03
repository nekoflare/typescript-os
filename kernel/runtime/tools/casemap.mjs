// Writes runtime/src/casemap.h, the runtime's Unicode case mapping tables,
// from node's own toLowerCase and toUpperCase (V8's, which is right: node is
// the oracle), code point by code point, and its \p{Cased} and
// \p{Case_Ignorable} for the final sigma. Run from kernel/:
//   node runtime/tools/casemap.mjs
import { writeFileSync } from "node:fs";

/** One-to-one mappings as runs: `len` code points from `lo`, `stride` apart, each mapping to itself + `delta`. */
function ranges(simple) {
  const cps = [...simple.keys()].sort((a, b) => a - b);
  const out = [];
  let i = 0;
  while (i < cps.length) {
    const lo = cps[i];
    const delta = simple.get(lo) - lo;
    // A run a code point apart, or two apart (upper and lower case alternating) where those between map nowhere.
    const run = (stride) => {
      let n = 1;
      while (
        simple.get(lo + n * stride) === lo + n * stride + delta &&
        (stride === 1 || !simple.has(lo + n * stride - 1))
      )
        n++;
      return n;
    };
    const one = run(1);
    const two = run(2);
    const [len, stride] = two > one ? [two, 2] : [one, 1];
    out.push({ lo, len, stride, delta });
    // The next one not in this run (runs of stride 2 skip nothing that maps).
    const covered = new Set(
      Array.from({ length: len }, (_, k) => lo + k * stride),
    );
    while (i < cps.length && covered.has(cps[i])) i++;
  }
  return out;
}

function table(map) {
  const simple = new Map();
  const special = [];
  for (let c = 0; c <= 0x10ffff; c++) {
    if (c >= 0xd800 && c <= 0xdfff) continue;
    const s = String.fromCodePoint(c);
    const m = map(s);
    if (m === s) continue;
    const cps = [...m];
    if (cps.length === 1) simple.set(c, m.codePointAt(0));
    else {
      const units = [...m].flatMap((p) =>
        [...Array(p.length).keys()].map((k) => p.charCodeAt(k)),
      );
      if (units.length > 3)
        throw new Error(`U+${c.toString(16)} maps to ${units.length} units`);
      special.push({ c, units });
    }
  }
  return { ranges: ranges(simple), special };
}

/** The code points with a property, as [lo, hi] runs. */
function property(re) {
  const out = [];
  for (let c = 0; c <= 0x10ffff; c++) {
    if (!re.test(String.fromCodePoint(c))) continue;
    const last = out[out.length - 1];
    if (last !== undefined && last[1] === c - 1) last[1] = c;
    else out.push([c, c]);
  }
  return out;
}

const lower = table((s) => s.toLowerCase());
const upper = table((s) => s.toUpperCase());
const cased = property(/^\p{Cased}$/u);
const ignorable = property(/^\p{Case_Ignorable}$/u);

const hex = (n) => "0x" + n.toString(16).toUpperCase();
const rangeRows = (t) =>
  t.ranges
    .map((r) => `  {${hex(r.lo)}, ${r.len}, ${r.stride}, ${r.delta}},`)
    .join("\n");
const specialRows = (t) =>
  t.special
    .map(
      (s) =>
        `  {${hex(s.c)}, ${s.units.length}, {${s.units.map(hex).join(", ")}}},`,
    )
    .join("\n");
const propRows = (p) =>
  p.map(([a, b]) => `  {${hex(a)}, ${hex(b)}},`).join("\n");

writeFileSync(
  "runtime/src/casemap.h",
  `// Unicode case mapping, made by runtime/tools/casemap.mjs from node ${process.version}'s
// (ICU ${process.versions.icu}, Unicode ${process.versions.unicode}). Don't edit: run it again.
//
// One-to-one mappings are runs: \`len\` code points from \`lo\`, \`stride\` apart,
// each mapping to itself + \`delta\`, sorted by \`lo\` and not overlapping. Those
// to more than one (ß to SS) are the specials, as UTF-16. Cased and
// Case_Ignorable are for the final sigma.
#pragma once
#include <stdint.h>

typedef struct {
  uint32_t lo;
  uint16_t len;
  uint8_t stride;
  int32_t delta;
} jsos_case_run;

typedef struct {
  uint32_t cp;
  uint8_t n;
  uint16_t units[3];
} jsos_case_special;

static const jsos_case_run jsos_lower_runs[] = {
${rangeRows(lower)}
};
static const jsos_case_special jsos_lower_specials[] = {
${specialRows(lower)}
};
static const jsos_case_run jsos_upper_runs[] = {
${rangeRows(upper)}
};
static const jsos_case_special jsos_upper_specials[] = {
${specialRows(upper)}
};
static const uint32_t jsos_cased[][2] = {
${propRows(cased)}
};
static const uint32_t jsos_case_ignorable[][2] = {
${propRows(ignorable)}
};
`,
);
console.log(
  `lower: ${lower.ranges.length} runs, ${lower.special.length} specials; upper: ${upper.ranges.length} runs, ${upper.special.length} specials; cased ${cased.length}, case-ignorable ${ignorable.length} runs`,
);
