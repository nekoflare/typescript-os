// Mesa's code for every pipeline the desktop draws with, to measure ours by:
// ../YARDSTICK.md says how it's built, and what comes out. No GPU is touched.
//
//   node tests/xe2/yardstick/yardstick.mjs [OPTIONS] [NAME...]     (from kernel/)
//
//   NAME          only pipelines whose name has this in it (compositor-, -direct)
//   --out DIR     where it goes (default: $XE2_MESA/out)
//   --mesa DIR    what build.sh made (default: $XE2_MESA, ~/.cache/jsos-staged/xe2-mesa)
//   --pull        uniforms are loaded, not pushed
//   --any         SIMD32 as well, where the compiler has it (default: SIMD16 only)
//   --nocompact   every instruction in its 16 bytes, none in 8 (to compare an encoder's with)
//   --glsl        only GLSL and SPIR-V: nothing of Mesa's is needed
import { execFileSync, spawnSync } from "child_process";
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";

const here = import.meta.dirname;
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && args.splice(i, 1).length > 0;
};
const option = (name, otherwise) => {
  const i = args.indexOf(name);
  return i < 0 ? otherwise : args.splice(i, 2)[1];
};
const [pull, any, nocompact, only] = [
  "--pull",
  "--any",
  "--nocompact",
  "--glsl",
].map(flag);
const mesa = option(
  "--mesa",
  process.env.XE2_MESA ??
    path.join(os.homedir(), ".cache/jsos-staged/xe2-mesa"),
);
const out = path.resolve(option("--out", path.join(mesa, "out")));
const XE2C = path.join(mesa, "build/src/intel/yardstick/xe2c");
const GENTOOL = path.join(mesa, "build/src/intel/compiler/gen/gentool");
fs.mkdirSync(out, { recursive: true });

const bundle = path.join(os.tmpdir(), `jsos-yardstick-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `export { pipelines } from "./corpus"; export { glsl } from "./glsl";`,
    resolveDir: here,
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: bundle,
  logLevel: "error",
  tsconfig: path.join(here, "../../../tsconfig.json"),
  define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
  plugins: [
    {
      name: "stand-ins",
      setup(b) {
        b.onResolve({ filter: /^(jsos:intrinsics|[@.]+\/globals)$/ }, () => ({
          path: "globals",
          namespace: "stand-in",
        }));
        b.onLoad({ filter: /.*/, namespace: "stand-in" }, () => ({
          contents: "module.exports = globalThis;",
          loader: "js",
        }));
      },
    },
  ],
});
const { pipelines, glsl } = await import(pathToFileURL(bundle));
fs.unlinkSync(bundle);

const run = (file, list, env = {}) => {
  try {
    return execFileSync(file, list, {
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 1 << 28,
    });
  } catch (e) {
    throw new Error(
      `${path.basename(file)}: ${e.stdout ?? ""}${e.stderr || e.message}`,
    );
  }
};

/**
 * Code as text, checked by gentool's rules for what the EU takes. One is
 * taken no notice of: it wants a stride of sync's destination, which has none,
 * and neither of Mesa's compilers gives it one.
 */
function disassemble(from, to) {
  const { status, stdout, stderr } = spawnSync(
    GENTOOL,
    ["disasm", "-p", "bmg", from],
    {
      encoding: "utf8",
      maxBuffer: 1 << 28,
    },
  );
  const lines = stdout.split("\n");
  const kept = lines.filter(
    (l, i) =>
      l.trim() !== "ERROR: Destination horizontal stride must not be 0." ||
      !/\bsync\.\w+ /.test(lines[i - 1]),
  );
  fs.writeFileSync(to, kept.join("\n"));
  const wrong = kept.filter((l) => l.includes("ERROR:"));
  if (wrong.length > 0 || (status !== 0 && kept.length === lines.length))
    throw new Error(`gentool: ${wrong.join("\n") || stderr || status}`);
}

const all = pipelines();
const wanted = all.filter(
  (p) => args.length === 0 || args.some((a) => p.name.includes(a)),
);
const table = [];
let failures = 0;
for (const p of wanted) {
  const at = (more) => path.join(out, p.name + more);
  try {
    fs.writeFileSync(at(".wgsl"), p.source);
    const { source, ...rest } = p;
    fs.writeFileSync(
      at(".pipeline.json"),
      JSON.stringify(rest, null, 2) + "\n",
    );
    for (const [stage, entry] of [
      ["vert", p.vertex],
      ["frag", p.fragment],
    ]) {
      fs.writeFileSync(at(`.${stage}`), glsl(source, entry).code);
      run("glslangValidator", [
        "-V",
        "--target-env",
        "vulkan1.3",
        "-S",
        stage,
        "-o",
        at(`.${stage}.spv`),
        at(`.${stage}`),
      ]);
      run("spirv-val", ["--target-env", "vulkan1.3", at(`.${stage}.spv`)]);
    }
  } catch (e) {
    failures++;
    console.log(`FAIL: ${p.name}: ${e.message}`);
    continue;
  }
  if (only) continue;
  for (const compiler of ["jay", "brw"]) {
    try {
      const prefix = at(`.${compiler}`);
      run(
        XE2C,
        [
          "--vs",
          at(".vert.spv"),
          "--fs",
          at(".frag.spv"),
          "--out",
          prefix,
          "--samples",
          String(p.samples),
          "--targets",
          String(p.descriptor.targets.length),
          ...(pull ? ["--pull"] : []),
        ],
        {
          INTEL_DEBUG: [
            ...(compiler === "brw" ? ["no-jay"] : []),
            ...(nocompact ? ["nocompact"] : []),
          ].join(","),
          ...(any ? {} : { INTEL_SIMD_DEBUG: "fs16" }),
        },
      );
      const about = JSON.parse(fs.readFileSync(`${prefix}.json`, "utf8"));
      for (const stage of ["vs", "fs"]) {
        // (What's after the code is constants, if there are any.)
        const s = about[stage];
        const code = fs.readFileSync(`${prefix}.${stage}.bin`);
        const end = s.const_data_size > 0 ? s.const_data_offset : code.length;
        fs.writeFileSync(`${prefix}.${stage}.code`, code.subarray(0, end));
        disassemble(`${prefix}.${stage}.code`, `${prefix}.${stage}.asm`);
        for (const x of s.stats)
          table.push([
            p.name,
            stage === "vs" ? p.vertex : p.fragment,
            compiler,
            x.simd,
            x.instructions,
            x.bytes,
            x.sends,
            x.loops,
            x.cycles,
            `${x.spills}:${x.fills}`,
            s.total_scratch,
            s.grf_used,
            s.push_sizes[0],
          ]);
      }
    } catch (e) {
      failures++;
      console.log(`FAIL: ${p.name}, ${compiler}: ${e.message}`);
    }
  }
}
if (table.length > 0) {
  const lines = [
    [
      "pipeline",
      "entry",
      "by",
      "simd",
      "instr",
      "bytes",
      "sends",
      "loops",
      "cycles",
      "spill:fill",
      "scratch",
      "grf",
      "push",
    ],
    ...table,
  ];
  const wide = lines[0].map((_, i) =>
    Math.max(...lines.map((l) => String(l[i]).length)),
  );
  const text = lines
    .map((l) =>
      l
        .map((x, i) =>
          i < 3 ? String(x).padEnd(wide[i]) : String(x).padStart(wide[i]),
        )
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
  fs.writeFileSync(path.join(out, "table.txt"), text + "\n");
  console.log(text);
}
console.log(`${wanted.length} pipelines, ${failures} failures; ${out}`);
process.exitCode = failures > 0 ? 1 : 0;
