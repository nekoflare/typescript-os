// Mesa's annotations beside ours, for the same instructions: its code for the
// desktop's shaders (../YARDSTICK.md), by both of its compilers.
//
// - check.ts finds nothing in Mesa's: so it knows pipes and registers as they
//   do.
// - Mesa's waits are taken out and waits/ puts in its own: nothing is found in
//   those either, though it's looked at more strictly.
// - Whatever Mesa waits for has a reason that's known here: the two
//   instructions have a register in common. Else there would be something that
//   instructions touch and reads() and writes() don't say. So where ours waits
//   for less than Mesa's, it's that Mesa takes registers as wholes, or that a
//   distance has more with it than was needed.
// - Mesa's assembler reads our annotations as they were meant, and its
//   validator has nothing against them.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { counting, load, random } from "../load.mjs";

const { addWaits, decode, encode, c } = await load(`
  export { addWaits } from "./src/gfx/xe2/waits";
  export { decode, encode } from "./src/gfx/xe2/encode";
  export * as c from "./tests/xe2/waits/check";`);
const { ok, done } = counting("waits, and Mesa's");

const mesa =
  process.env.XE2_MESA ??
  path.join(os.homedir(), ".cache/jsos-staged/xe2-mesa");
const gentool = path.join(mesa, "build/src/intel/compiler/gen/gentool");
const dir = path.join(mesa, "out-pull");
const files = fs.existsSync(dir)
  ? fs.readdirSync(dir).filter((f) => f.endsWith(".code"))
  : [];
if (files.length === 0) {
  console.log("(Mesa's code isn't here: ../YARDSTICK.md says how it's made.)");
  done();
}
const chance = random(1);
const read = (words) => {
  const { insts, at } = decode(words);
  const end = insts.findLastIndex((i) => i.send?.eot === true) + 1;
  return c.withLoops(insts.slice(0, end), at);
};
const temporary = path.join(os.tmpdir(), `xe2-waits-${process.pid}.code`);

const count = {
  files: 0,
  left: 0,
  instructions: 0,
  less: 0,
  waits: 0,
  refused: 0,
  wholeJay: 0,
  wholeBrw: 0,
};
const syncs = { jay: [0, 0], brw: [0, 0] };
const unknown = [];
/** Where Mesa's code doesn't wait, though it should as we see it: known ways of its compilers, that ours doesn't follow. */
const taken = new Map();
const chances = (isJay, base, { n, on, back, what }) => {
  if ([n, on].some((k) => base[k].src.some((s) => s.address >= 0)))
    return "both: by address, where it knows which registers it may be";
  if (!isJay) return back > 10 ? "brw: more than 10 back, any pipe" : null;
  if (/ a\d/.test(what)) return "jay: a0";
  const ends = base.slice(on, n).some((i) => /else|endif|while/.test(i.op));
  return ends ? "jay: from before the end of a block" : null;
};
for (const file of files) {
  const bytes = fs.readFileSync(path.join(dir, file));
  const theirs = read(new Uint32Array(new Uint8Array(bytes).buffer));
  if (theirs.some((i) => i.op === "halt")) {
    count.left++;
    continue;
  }
  const code = {
    insts: theirs.filter((i) => i.op !== "sync").map((i) => ({ ...i })),
  };
  addWaits(code, "needed");
  const [a, b] = [c.apart(theirs), c.apart(code.insts)];
  count.files++;
  count.instructions += a.length;
  const isJay = file.includes(".jay.");
  const by = syncs[isJay ? "jay" : "brw"];
  by[0] += theirs.length - a.length;
  by[1] += code.insts.length - b.length;

  const base = a.map((x) => x.inst);
  const show = (n) => `${file}, ${base[n].op} at ${n}`;
  const seen = new Set();
  for (let k = 0; k < 8; k++) {
    const events = c.way(base, chance, false);
    const wrong = (program, strict) =>
      c.hazards(program, events, { branches: true, strict });
    const say = ({ n, on, what }) =>
      `${show(n)} ${what} by ${base[on].op} at ${on}`;
    const ours = wrong(b, true);
    ok(ours.length === 0, () => `ours: ${ours.length}; ${say(ours[0])}`);
    for (const h of wrong(a, false)) {
      const why = chances(isJay, base, h);
      ok(why !== null, () => `Mesa's: ${say(h)}`);
      const list = taken.get(why) ?? new Set();
      taken.set(why, list.add(`${file} ${h.n}`));
    }

    const how = { branches: true, strict: false };
    const [their, our] = [new c.Machine(a, how), new c.Machine(b, how)];
    for (const e of events) {
      const before = e.jumped
        ? their.running.filter((r) => r.pipe === "")
        : their.running;
      their.arrive(e);
      our.arrive(e);
      const waited = before.filter((r) => !their.running.includes(r));
      if (waited.length > 0 && !seen.has(e.n)) {
        seen.add(e.n);
        count.waits++;
        // (A payload that has been read is nothing any more.)
        const still = new Set(
          our.running
            .filter((r) => r.reads.length + r.writes.length > 0)
            .map((r) => r.n),
        );
        const less = waited.filter((r) => still.has(r.n));
        if (less.length > 0) count.less++;
        if (less.some((r) => c.haveInCommon(base[r.n], base[e.n])))
          count[isJay ? "wholeJay" : "wholeBrw"]++;
        // (Of brw's distances nothing can be said: it counts instructions of
        // its own, which may be several, or none, in the end.)
        const { before: syncs, wait } = a[e.n];
        const tokens = [...syncs, wait]
          .filter((w) => w.mode === "dst" || w.mode === "src")
          .map((w) => w.token);
        // (What had the token on another way may be what's meant.)
        const named = waited
          .filter((r) => (r.pipe === "" ? tokens.includes(r.token) : isJay))
          .flatMap((r) =>
            r.pipe !== ""
              ? [r.n]
              : [...a.keys()].filter(
                  (n) =>
                    a[n].wait.mode === "set" && a[n].wait.token === r.token,
                ),
          );
        if (
          named.length > 0 &&
          !named.some((n) => c.haveInCommon(base[n], base[e.n]))
        )
          unknown.push(`${show(e.n)} for ${base[named[0]].op} at ${named[0]}`);
      }
      their.begin(e);
      our.begin(e);
    }
  }

  // And as words: read again, by us and by Mesa. (Some of Mesa's instructions
  // ours never are, as those with operands by address: encode/ takes none.)
  let words;
  try {
    words = encode(code.insts);
  } catch (e) {
    if (e.name !== "CompilerError") throw e;
    count.refused++;
    continue;
  }
  const again = read(words);
  ok(
    again.length === code.insts.length &&
      again.every((x, n) => c.said(x.wait) === c.said(code.insts[n].wait)),
    `${file}: other waits when it's read again`,
  );
  fs.writeFileSync(temporary, new Uint8Array(words.buffer));
  let text = "";
  try {
    const args = ["disasm", "-p", "bmg", temporary];
    text = execFileSync(gentool, args, { encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    text = `${e.stdout}`;
  }
  // (What it says of every sync, Mesa's own as well, isn't about waits.)
  const errors = text
    .split("\n")
    .filter((l, n, all) => l.includes("ERROR:") && !/sync\./.test(all[n - 1]));
  ok(errors.length === 0, () => `${file}: ${errors[0]}`);
}
fs.rmSync(temporary, { force: true });
console.log(
  `${count.files} files, ${count.instructions} instructions (${count.left} files with halt left out); ${count.files - count.refused} as words, too`,
);
console.log(
  `syncs: jay's ${syncs.jay[0]}, ours ${syncs.jay[1]}; brw's ${syncs.brw[0]}, ours ${syncs.brw[1]}`,
);
console.log(
  `Mesa waits at ${count.waits} instructions, at ${count.less} of them for something that ours doesn't, as it needn't: other bytes of the same register (brw ${count.wholeBrw}, jay ${count.wholeJay}), or nothing in common`,
);
for (const [why, list] of taken)
  console.log(`not waited for in Mesa's: ${why}: ${list.size} instructions`);
for (const what of unknown.slice(0, 20)) console.log(`no reason: ${what}`);
ok(unknown.length === 0, `Mesa waits ${unknown.length} times for no reason`);
done();
