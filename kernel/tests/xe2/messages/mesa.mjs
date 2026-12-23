// Writes mesa.txt: every message there is in Mesa's code for the desktop's
// shaders (../YARDSTICK.md), by both of its compilers, each once for a shader.
//
//   node tests/xe2/yardstick/yardstick.mjs --pull --nocompact --out DIR
//   node tests/xe2/messages/mesa.mjs [DIR]     (~/.cache/jsos-staged/xe2-mesa/out-pull)
//
// A shader has a line of its own (its pipeline, and vs or fs), and then a line
// for each: the instruction, for how many lanes, "all" if whatever lanes run,
// registers of the first and second half of its payload and of its result, the
// extended descriptor (or what's added to a0's), the descriptor, "end" if the
// thread ends with it, and what gentool says it is.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir =
  process.argv[2] ??
  path.join(
    process.env.XE2_MESA ??
      path.join(os.homedir(), ".cache/jsos-staged/xe2-mesa"),
    "out-pull",
  );
const shaders = new Map();
for (const f of fs.readdirSync(dir).sort()) {
  const name = /^(.*)\.(jay|brw)\.(vs|fs)\.asm$/.exec(f);
  if (name === null) continue;
  const shader = `${name[1]} ${name[3]}`;
  if (!shaders.has(shader)) shaders.set(shader, new Set());
  for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
    if (!/\bsendc?\./.test(line)) continue;
    const m =
      /^(\([^)]*\))?\s*(sendc?\.\w+) \((\d+)\)\s+\S+\s+\S+\s+[^\s:]+:(\d+)\s+(\S+)\s+(0x\w+)\s+(\{[^}]*\})?\s*\/\/ (.*)$/.exec(
        line,
      );
    if (m === null) throw new Error(`${f}: ${line}`);
    const [, how, op, lanes, second, ex, desc, options, what] = m;
    const bits = Number(desc);
    const lengths = [(bits >>> 25) & 15, second, (bits >>> 20) & 31];
    shaders
      .get(shader)
      .add(
        [
          op,
          lanes,
          /^\(W/.test(how ?? "") ? "all" : "own",
          lengths.join("+"),
          ex.replace(/a0\.\d+/, "a0"),
          desc,
          /\bEOT\b/.test(options ?? "") ? "end" : "on",
          what.replace(/^wr:\S+, rd:\d+; /, "").replace(/a0\.\d+/, "a0"),
        ].join(" "),
      );
  }
}
const out = [];
for (const [shader, all] of shaders)
  out.push(`= ${shader}`, ...[...all].sort());
fs.writeFileSync(
  path.join(import.meta.dirname, "mesa.txt"),
  `${out.join("\n")}\n`,
);
console.log(`${shaders.size} shaders, ${out.length - shaders.size} messages`);
