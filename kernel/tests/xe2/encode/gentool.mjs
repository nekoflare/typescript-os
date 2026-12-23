// Mesa's assembler, disassembler and validator, which ../yardstick/build.sh
// has built: they only read and write files.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MESA =
  process.env.XE2_MESA ??
  path.join(os.homedir(), ".cache/jsos-staged/xe2-mesa");
const GENTOOL = path.join(MESA, "build/src/intel/compiler/gen/gentool");
export const there = fs.existsSync(GENTOOL);

function run(args, input) {
  const { stdout, stderr, status, signal } = spawnSync(
    GENTOOL,
    [args[0], "-p", "bmg", ...args.slice(1), "-"],
    // (Its assembler compacts what it can if it isn't told not to.)
    {
      input,
      env: { ...process.env, INTEL_DEBUG: "nocompact" },
      maxBuffer: 2 ** 30,
    },
  );
  if (signal !== null)
    throw new Error(`gentool ${args[0]}: ${signal} ${stderr}`);
  return { stdout, stderr: String(stderr), status };
}
const bytesOf = (words) =>
  Buffer.from(words.buffer, words.byteOffset, words.byteLength);

/** Instructions in Mesa's words, 16 bytes each. */
export function assembled(text) {
  const { stdout, stderr, status } = run(["asm"], text);
  if (status !== 0) {
    const lines = stderr.split("\n");
    const at = Math.max(
      lines.findIndex((l) => l.includes("ERROR:")),
      1,
    );
    throw new Error(`gentool asm: ${lines.slice(at - 1, at + 4).join("\n")}`);
  }
  return new Uint32Array(new Uint8Array(stdout).buffer);
}

/** What Mesa reads in them: each one's text, without comments and with one space where there are more, and what its validator has against it. */
export function disassembled(words) {
  const { stdout, stderr } = run(
    ["disasm", "-v", "--program-subset"],
    bytesOf(words),
  );
  const all = [];
  for (const line of String(stdout).split("\n")) {
    const error = /^\s+ERROR: (.*)/.exec(line);
    if (error) all.at(-1).errors.push(error[1]);
    else if (line.trim() !== "") all.push({ text: plain(line), errors: [] });
  }
  if (all.length === 0) throw new Error(`gentool disasm: ${stderr}`);
  return all;
}

/** What Intel's disassembler (iga64, of intel-graphics-compiler) has against instructions of 16 bytes; nothing if it isn't here. */
export function ofIntel(words) {
  const file = path.join(os.tmpdir(), `xe2-iga-${process.pid}.krn`);
  fs.writeFileSync(file, bytesOf(words));
  const { stderr } = spawnSync("iga64", ["-d", "-p=2", file], {
    maxBuffer: 2 ** 30,
  });
  fs.unlinkSync(file);
  return [...String(stderr ?? "").matchAll(/0x([0-9A-F]+): error: (.*)/gi)].map(
    ([, at, error]) => ({ at: parseInt(at, 16) >> 4, error }),
  );
}

export const plain = (line) =>
  line
    .replace(/\/\/.*/, "")
    .replace(/\s+/g, " ")
    .replace(/ ,/g, ",")
    .toLowerCase()
    .trim();

/** Mesa's code for the desktop's shaders, by name. */
export function corpus() {
  const all = [];
  for (const dir of ["out", "out-pull"]) {
    const at = path.join(MESA, dir);
    if (!fs.existsSync(at)) continue;
    for (const f of fs.readdirSync(at).sort())
      if (f.endsWith(".code")) {
        const bytes = new Uint8Array(fs.readFileSync(path.join(at, f)));
        all.push({
          name: `${dir}/${f}`,
          words: new Uint32Array(bytes.buffer),
          compacted: dir === "out",
        });
      }
  }
  return all;
}
