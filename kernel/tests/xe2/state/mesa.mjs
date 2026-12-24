// Mesa's tools as the tests of the state use them (../YARDSTICK.md): its code
// for our shaders, as if compile.ts had made it, and its decoder. Where
// they aren't built, `there` is false, and what needs them is skipped. No
// GPU is opened by any of it.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { load } from "../load.mjs";

export const MESA =
  process.env.XE2_MESA ??
  path.join(os.homedir(), ".cache/jsos-staged/xe2-mesa");
const INTEL = path.join(MESA, "build/src/intel");
const XE2C = path.join(INTEL, "yardstick/xe2c");
const DECODE = path.join(INTEL, "yardstick/xe2decode");
const LIBISL = path.join(INTEL, "isl/libisl.a");
export const there = [XE2C, DECODE, LIBISL].every((f) => fs.existsSync(f));

/** Files made here, once for each thing they're made of. */
const kept = path.join(MESA, "state");
const run = (tool, args, env = {}) =>
  execFileSync(tool, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
    maxBuffer: 1 << 28,
  });
const named = (...parts) =>
  crypto
    .createHash("sha256")
    .update(parts.join("\0"))
    .digest("hex")
    .slice(0, 16);

// ---------------------------------------------------------------- C

const FLAGS = (
  "-O1 -w -D_GNU_SOURCE -DHAVE_ENDIAN_H -DHAVE___BUILTIN_CLZ -DHAVE___BUILTIN_FFS " +
  "-DHAVE_FUNC_ATTRIBUTE_PACKED -DHAVE_STRUCT_TIMESPEC -DHAVE_PTHREAD " +
  "-DUSE_GCC_ATOMIC_BUILTINS -DHAVE_TIMESPEC_GET -DHAVE_SECURE_GETENV"
).split(" ");
const archives = (folder) =>
  fs
    .readdirSync(path.join(MESA, "build/src", folder), { recursive: true })
    .filter((f) => f.endsWith(".a"))
    .map((f) => path.join(MESA, "build/src", folder, f));
/** A program of C on Mesa's libraries: where it is. */
export function program(source) {
  const [src, made] = [path.join(MESA, "src"), path.join(MESA, "build")];
  const out = path.join(kept, `c-${named(source)}`);
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(kept, { recursive: true });
  fs.writeFileSync(`${out}.c`, source);
  const include = [
    `${src}/include`,
    `${src}/src`,
    `${src}/src/intel`,
    `${src}/src/intel/genxml`,
    `${made}/src`,
    `${made}/src/intel`,
    `${made}/src/compiler`,
    // (Those that blorp's own headers want.)
    `${src}/src/compiler/nir`,
    `${made}/src/compiler/nir`,
    `${made}/src/intel/compiler/gen`,
  ];
  const libraries = [
    "intel/isl",
    "intel/dev",
    "intel/common",
    "util",
    "c11",
    "compiler",
  ].flatMap(archives);
  const r = spawnSync(
    "gcc",
    [
      ...FLAGS,
      ...include.map((i) => `-I${i}`),
      `${out}.c`,
      "-o",
      out,
      "-Wl,--start-group",
      ...libraries,
      "-Wl,--end-group",
      ..."-lm -lpthread -ldl -lz -lzstd -lexpat -ldrm".split(" "),
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`gcc: ${r.stderr.slice(0, 3000)}`);
  return out;
}

// ---------------------------------------------------------------- shaders

const { glsl } = await load(
  `export { glsl } from "./tests/xe2/yardstick/glsl";`,
);

/** The first entry of the other stage that's in the same module (they're compiled in pairs). */
function other(source, entry) {
  const all = [...source.matchAll(/@(vertex|fragment)\s+fn\s+(\w+)/g)].map(
    ([, stage, name]) => ({ stage, name }),
  );
  const it = all.find((e) => e.name === entry);
  return { stage: it.stage, others: all.filter((e) => e.stage !== it.stage) };
}
/**
 * A pair of shaders by Mesa's jay, as compile.ts would have them: their code,
 * and what the state has to be told, taken from its prog_data. Each goes with
 * any other that has its varyings (--apart), as with our compiler.
 */
function pair(source, vertex, fragment, samples, targets, turns) {
  const counted = turns === null ? [] : [`${turns} turns`];
  const at = path.join(
    kept,
    `s-${named(source, vertex, fragment, samples, targets, "apart", ...counted)}`,
  );
  if (!fs.existsSync(`${at}.json`)) {
    fs.mkdirSync(kept, { recursive: true });
    for (const [stage, entry] of [
      ["vert", vertex],
      ["frag", fragment],
    ]) {
      fs.writeFileSync(`${at}.${stage}`, glsl(source, entry, turns).code);
      const o = ["-V", "--target-env", "vulkan1.3", "-S", stage];
      run("glslangValidator", [
        ...o,
        "-o",
        `${at}.${stage}.spv`,
        `${at}.${stage}`,
      ]);
    }
    run(
      XE2C,
      `--vs ${at}.vert.spv --fs ${at}.frag.spv --out ${at} --samples ${samples} --targets ${targets} --pull --apart`.split(
        " ",
      ),
      { INTEL_DEBUG: "nocompact", INTEL_SIMD_DEBUG: "fs16" },
    );
  }
  return {
    about: JSON.parse(fs.readFileSync(`${at}.json`, "utf8")),
    vs: fs.readFileSync(`${at}.vs.bin`),
    fs: fs.readFileSync(`${at}.fs.bin`),
  };
}
const words = (b) =>
  new Uint32Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~3)));
const varying = (name) => Number(/^VARYING_SLOT_VAR(\d+)$/.exec(name)[1]);

const made = new Map();
/** device.ts's `compile`, by Mesa. `turns`: its loops count them (glsl.ts), as they have to on a card. */
export function compile(source, entryPoint, samples, turns = null) {
  const key = `${named(source)} ${entryPoint} ${samples} ${turns}`;
  if (made.has(key)) return made.get(key);
  const { stage, others } = other(source, entryPoint);
  const targets =
    stage === "fragment" ? targetsOf(source, entryPoint).length : 1;
  // One that goes with it: not every pair does.
  let why = null;
  for (const o of others) {
    const [v, f] =
      stage === "vertex" ? [entryPoint, o.name] : [o.name, entryPoint];
    let p;
    try {
      p = pair(source, v, f, samples, stage === "vertex" ? 1 : targets, turns);
    } catch (e) {
      why = e;
      continue;
    }
    const s =
      stage === "vertex" ? vertexOf(p, entryPoint) : fragmentOf(p, entryPoint);
    made.set(key, s);
    return s;
  }
  throw why ?? new Error(`${entryPoint} is alone`);
}
/** Locations a fragment shader returns, by GLSL's outputs. */
const targetsOf = (source, entry) =>
  [...glsl(source, entry).code.matchAll(/layout\(location = (\d+)\) out/g)].map(
    ([, n]) => Number(n),
  );
const common = (about, code) => ({
  code: words(code),
  surfaces: [
    ...Array.from({ length: about.render_targets }, (_, index) => ({
      kind: "target",
      index,
    })),
    // (Our compiler has no arrays of constants in memory. Mesa's: nothing's
    // drawn here, so what's in the uniforms does as well.)
    ...about.binding_table.map(({ kind, group, binding }) =>
      kind === "constants"
        ? { kind: "uniform", group: 0, binding: 0 }
        : { kind, group, binding },
    ),
  ],
  samplers: about.samplers.map(({ group, binding }) => ({ group, binding })),
  scratch: about.total_scratch,
  lines: new Uint16Array(code.length / 16),
  statistics: { registers: about.grf_used, spilled: 0 },
  text: null,
});
function vertexOf({ about: { vs }, vs: code }, entryPoint) {
  const system =
    vs.uses_vertexid +
      vs.uses_instanceid +
      vs.uses_firstvertex +
      vs.uses_baseinstance >
    0;
  // (VERT_ATTRIB_GENERIC0 is 15.)
  const attributes = [];
  for (let i = 0; i < 16; i++)
    if (Math.floor(vs.inputs_read / 2 ** (15 + i)) % 2 === 1)
      attributes.push(i);
  return {
    ...common(vs, code),
    stage: "vertex",
    entryPoint,
    start: vs.dispatch_grf_start_reg,
    vertex: {
      attributes,
      system,
      outputs: vs.vue_slots.slice(2).map(varying),
      entrySlots: vs.vue_slots.length,
    },
    fragment: null,
    mesa: vs,
  };
}
function fragmentOf({ about: { fs: f }, fs: code }, entryPoint) {
  // Varyings by location, in the order of their setup.
  const inputs = [];
  for (let i = 0; i < 32; i++)
    if (Math.floor(f.inputs / 2 ** (32 + i)) % 2 === 1)
      inputs.push({
        location: i,
        flat: ((f.flat_inputs >>> inputs.length) & 1) === 1,
      });
  return {
    ...common(f, code),
    stage: "fragment",
    entryPoint,
    start: f.dispatch_grf_start_reg_16,
    vertex: null,
    fragment: {
      perspective: (f.barycentric_interp_modes & 1) !== 0,
      linear: (f.barycentric_interp_modes & 8) !== 0,
      depth: f.uses_src_depth !== 0,
      w: f.uses_src_w !== 0,
      inputs,
      kills: f.uses_kill !== 0,
      sampleMask: f.uses_omask !== 0,
      targets: f.render_targets,
    },
    mesa: f,
  };
}

// ---------------------------------------------------------------- the decoder

/** What Mesa's decoder says of a batch of an engine's ("render", "copy"): pieces of memory, [address, bytes], the batch first. */
export function decode(pieces, engine = "render") {
  const file = path.join(os.tmpdir(), `xe2-batch-${process.pid}`);
  const out = [];
  for (const [address, bytes] of pieces) {
    const head = Buffer.alloc(16);
    head.writeBigUInt64LE(BigInt(address), 0);
    head.writeBigUInt64LE(BigInt(bytes.length), 8);
    out.push(head, bytes);
  }
  fs.writeFileSync(file, Buffer.concat(out));
  try {
    return run(DECODE, [file, "--engine", engine]);
  } finally {
    fs.unlinkSync(file);
  }
}
