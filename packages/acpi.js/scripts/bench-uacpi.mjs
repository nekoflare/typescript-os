// Builds bench/uacpi/build/uacpi-bench, uACPI's side of the benchmarks
// (bench/uacpi/bench.c), for `node bench/run.mjs --uacpi`: uACPI at the
// commit test/uacpi/ was made from, built as a kernel would build it (-O2,
// no sanitizers, frees not checked), on its test runner's host
// (tests/runner/interface_impl.c, whose malloc and calloc are counted).
// Needs git and a C compiler (cc, or $CC).
//
//   node scripts/bench-uacpi.mjs
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const COMMIT = "c0edecef62bcac6ce3f783540099190bafadadda";
const here = dirname(fileURLToPath(import.meta.url));
const build = join(here, "..", "bench", "uacpi", "build");
const repo = join(build, "uACPI");
const cc = process.env.CC ?? "cc";
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: ["ignore", "inherit", "inherit"] });

mkdirSync(build, { recursive: true });
if (!existsSync(repo)) {
  run("git", ["clone", "--quiet", "https://github.com/uACPI/uACPI", repo]);
}
run("git", ["checkout", "--quiet", COMMIT], repo);

const flags = [
  "-O2",
  "-std=gnu17",
  "-D_GNU_SOURCE",
  "-DNDEBUG",
  // As its test runner's build has it: the host's fake I/O ports (the PM1
  // and GPE registers) are made when uACPI calls uacpi_kernel_initialize().
  "-DUACPI_KERNEL_INITIALIZATION",
  "-I",
  join(repo, "include"),
  "-I",
  join(repo, "tests", "runner"),
];
const sources = readdirSync(join(repo, "source"))
  .filter((f) => f.endsWith(".c"))
  .map((f) => join(repo, "source", f));
const objects = [];
const compile = (source, extra = []) => {
  const object = join(build, source.replace(/[/\\]/g, "_") + ".o");
  run(cc, [...flags, ...extra, "-c", source, "-o", object]);
  objects.push(object);
};
for (const s of sources) compile(s);
compile(join(repo, "tests", "runner", "helpers.c"));
compile(join(repo, "tests", "runner", "interface_impl.c"), [
  "-Dmalloc=bench_malloc",
  "-Dcalloc=bench_calloc",
]);
compile(join(here, "..", "bench", "uacpi", "bench.c"));
run(cc, [...objects, "-lpthread", "-o", join(build, "uacpi-bench")]);
console.log(join(build, "uacpi-bench"));
