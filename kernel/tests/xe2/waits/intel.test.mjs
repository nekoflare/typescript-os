// Intel's annotations beside ours, for the same instructions: iga64, from
// intel-graphics-compiler, finds out by itself what has to be waited for
// (-Xauto-deps). It's neither Mesa's code nor made after it, so it knows of
// rules that waits/ and check.ts could both have missed: that what comes after
// a read of sr0 has to wait is from here.
//
// - Whatever Intel waits for has a reason that check.ts knows.
// - What check.ts finds in Intel's is only what's listed here (chances()).
//
// Programs by chance, and the desktop's shaders, all without their control
// flow, as Intel's looks at no more than what's between: they mean nothing
// then, but have the same instructions.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { counting, load, random } from "../load.mjs";

const { addWaits, compileShader, decode, encode, refuses, shaders, c, p } =
  await load(`
  export { addWaits } from "./src/gfx/xe2/waits";
  export { compileShader } from "./src/gfx/xe2/compile";
  export { decode, encode, refuses } from "./src/gfx/xe2/encode";
  export { shaders } from "./tests/xe2/shaders";
  export * as c from "./tests/xe2/waits/check";
  export * as p from "./tests/xe2/waits/programs";`);
const { ok, done } = counting("waits, and Intel's");
if (spawnSync("iga64", ["-h"]).error !== undefined) {
  console.log("(iga64 isn't here: it's of intel-graphics-compiler.)");
  done();
}

const temporary = path.join(os.tmpdir(), `xe2-intel-${process.pid}`);
const iga = (...args) =>
  execFileSync("iga64", ["-p=2", ...args], { encoding: "utf8", stdio: "pipe" });
const none = { distance: 0, pipe: "", token: 0, mode: "" };
const isLast = (i) => i.send?.eot === true;
const setsToken = (i) => i.send !== null && !isLast(i);
const bare = (i) => ({
  ...i,
  wait: setsToken(i) ? { ...none, mode: "set" } : none,
});
/** What it says of waiting is left out of its text, and the rest in braces kept. */
const withoutWaits = (text) =>
  text.replace(/\{([^}]*)\}/g, (_, all) => {
    const kept = all
      .split(",")
      .filter((w) => !/^(\$|[FILMA]?@)/.test(w.trim()));
    return kept.length === 0 ? "" : `{${kept.join(",")}}`;
  });
function intel(insts) {
  const [code, text] = [`${temporary}.code`, `${temporary}.asm`];
  try {
    fs.writeFileSync(code, new Uint8Array(encode(insts.map(bare)).buffer));
    const read = iga("-d", code).replace(/\/\/.*/g, "");
    fs.writeFileSync(text, withoutWaits(read));
    iga("-a", "-Xauto-deps", text, "-o", code);
    const words = new Uint32Array(new Uint8Array(fs.readFileSync(code)).buffer);
    const all = decode(words).insts;
    // (After the end it waits for all there is.)
    return c.apart(all.slice(0, all.findIndex(isLast) + 1));
  } finally {
    for (const f of [code, text]) fs.rmSync(f, { force: true });
  }
}

/** Accumulators, by their numbers, as they're written there: check.ts has them all as one. */
const accumulators = (bytes) => {
  const all = [];
  for (const [from, to] of bytes)
    for (let r = from >> 6; r < to / 64; r++)
      if (r >= 0x220 && r < 0x230) all.push(r);
  return all;
};
/** Whether one writes an accumulator that the other has, too. */
const shareOne = (a, b) => {
  const [x, y] = [c.touched(a, false), c.touched(b, false)];
  const meet = (p, q) => {
    const has = accumulators(q);
    return accumulators(p).some((r) => has.includes(r));
  };
  return meet(x.writes, [...y.reads, ...y.writes]) || meet(x.reads, y.writes);
};
/** So many of a pipe back that it's done, to Intel's: whichever pipe waits (as brw has it). jay and ours count on that in the pipe itself only. */
const SURE = { F: 10, I: 10, L: 14, M: 18 };
/** Where Intel's doesn't wait, and Mesa's compilers do, or one of them. */
const chances = (insts, { n, on, back, what }) => {
  if (back > SURE[c.pipeOf(insts[on])]) return "so far back that it's done";
  if (
    insts[n].send !== null &&
    insts[on].send !== null &&
    /being read/.test(what)
  )
    return "a message that writes another's payload";
  if (/^the end/.test(what)) return "what's still on its way at the end";
  if (/ a\d/.test(what) && insts[n].send === null && insts[on].send === null)
    return "a0 within its pipe";
  if (/ acc\d/.test(what) && !shareOne(insts[on], insts[n]))
    return "accumulators that are apart";
  return null;
};
/** Which ARFs it has to do with: 0x30 is f0, 0x70 sr0. */
const arfs = (i) => {
  const { reads, writes } = c.touched(i);
  return [...reads, ...writes]
    .map(([from]) => (from >> 6) - 0x200)
    .filter((nr) => nr >= 0);
};
const namesFlag = (i) =>
  i.condition !== "" || arfs(i).some((nr) => (nr & 0xf0) === 0x30);
const hasState = (i) => arfs(i).some((nr) => nr >= 0x40);
/** The instructions before `n` that a distance or a token means. */
const named = (program, n, w) => {
  const found = [];
  const left = { F: w.distance, I: w.distance, L: w.distance, M: w.distance };
  for (let k = n - 1; k >= 0; k--) {
    const { inst, wait } = program[k];
    const pipe = c.pipeOf(inst);
    if (w.distance === 0) {
      if (pipe === "" && wait.token === w.token) found.push(k);
    } else if (pipe !== "" && (w.pipe === "A" || w.pipe === pipe)) {
      if (--left[pipe] === 0) found.push(k);
    }
  }
  return found;
};
/**
 * Where Intel's waits though nobody else does. All flags of 16 lanes are one
 * to it: Mesa's compilers both know f0 from f1. So is the flag that a minimum
 * names (sel.l), which it doesn't write. And before it reads state it waits
 * for all messages, too: neither Mesa's nor Intel's compiler does.
 */
const extra = (program, n, w) => {
  const { inst } = program[n];
  if (w.distance === 0 && hasState(inst)) return "messages, before state";
  const flags = named(program, n, w).some((k) => namesFlag(program[k].inst));
  return flags && namesFlag(inst) ? "another flag" : null;
};

/** A distance and a token, each by itself; one that's set is no wait. */
const apart = (w) => [
  ...(w.distance > 0 ? [{ ...w, token: 0, mode: "" }] : []),
  ...(w.mode === "dst" || w.mode === "src"
    ? [{ ...w, distance: 0, pipe: "" }]
    : []),
];

const count = { programs: 0, instructions: 0, waits: 0 };
const [less, more] = [new Map(), new Map()];
const add = (to, why) => to.set(why, (to.get(why) ?? 0) + 1);
const how = { branches: true, strict: true };
function look(name, insts) {
  const theirs = intel(insts);
  const same =
    theirs.length === insts.length &&
    theirs.every((x, n) => x.inst.op === insts[n].op);
  ok(same, `${name}: other instructions`);
  if (!same) return;
  const code = { insts: insts.map((i) => ({ ...i })) };
  addWaits(code, "needed");
  const events = insts.map((_, n) => ({ n, jumped: false, runs: true }));
  const ours = c.hazards(c.apart(code.insts), events, how);
  ok(ours.length === 0, () => `${name}: ours ${ours[0].what} at ${ours[0].n}`);
  count.programs++;
  count.instructions += insts.length;

  // Everything that ever ran is still running here, as Intel's says again what
  // has been waited for before.
  const never = theirs.map(({ inst, wait }) => ({
    ...{ inst, before: [], wait: setsToken(inst) ? wait : none },
  }));
  const [machine, all] = [
    new c.Machine(theirs, how),
    new c.Machine(never, how),
  ];
  /** Whether what's named is just where something is that's to be waited for. */
  const isFor = (w, { on, back }) =>
    w.distance > 0
      ? back > 0 &&
        (w.pipe === "A" || w.pipe === c.pipeOf(insts[on])) &&
        (back === w.distance || (w.distance === 7 && back > 7))
      : back === 0 && theirs[on].wait.token === w.token;
  for (const e of events) {
    const { before, wait } = theirs[e.n];
    const show = () =>
      `${name}: ${insts[e.n].op} at ${e.n}, ${[...before, wait].map(c.said).join(" ")}`;
    const reasons = all.wrong(e);
    for (const w of [...before, wait].flatMap(apart)) {
      count.waits++;
      if (reasons.some((h) => isFor(w, h))) continue;
      const why = extra(theirs, e.n, w);
      ok(
        why !== null,
        () => `no reason that's known: ${c.said(w)} of ${show()}`,
      );
      add(more, why);
    }
    for (const h of machine.arrive(e)) {
      const why = chances(insts, h);
      ok(why !== null, () => `not in Intel's: ${show()} ${h.what} by ${h.on}`);
      add(less, why);
    }
    machine.begin(e);
    all.begin(e);
  }
}

const BRANCHES = "do if else endif while break cont sync nop".split(" ");
const straight = (insts) =>
  insts.filter((i) => !BRANCHES.includes(i.op) && refuses(bare(i)) === null);
const seeds = Number(process.env.SEEDS ?? 40);
for (let seed = 1; seed <= seeds; seed++) {
  const chance = random(seed);
  const made = p.program(chance, 260, 8 + (seed % 5) * 8).map((i) => {
    if (i.send === null) return i;
    const [a, , b] = i.send.lengths;
    return { ...i, send: { ...i.send, desc: (a << 25) | (b << 20) } };
  });
  look(`${seed}`, straight(made));
}
for (const s of shaders()) {
  let insts = [];
  compileShader(s.module, s.entryPoint, {
    samples: s.samples,
    watch(part, code) {
      if (part === "waits") insts = code.insts;
    },
  });
  look(`${s.name} ${s.samples}`, straight(insts));
}
console.log(
  `${count.programs} programs, ${count.instructions} instructions; Intel's has ${count.waits} waits`,
);
for (const [why, n] of more) console.log(`only Intel's waits: ${why}: ${n}`);
for (const [why, n] of less) console.log(`Intel's doesn't: ${why}: ${n}`);
ok(count.waits > 5000, "too few to be a test");
done();
