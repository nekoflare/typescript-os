#!/usr/bin/env node
// jsosc's tests, and the kernel's that its code takes part in.
//
//   node tests/run.ts [--only cases,modules,...] [--filter SUBSTRING] [-j N] [--toolchain llvm|gnu]
//
// What there is (all of it, unless --only picks):
//
// - cases: each tests/cases/*.js compiled with jsosc to C, built with the
//   host runtime, run, its stdout compared with `<name>.expected`.
//   A case with a line `// expect-trap MESSAGE` must exit abnormally after
//   printing `jsos trap: MESSAGE` (or any trap, if MESSAGE is empty).
//   Natively with debug information (-g), and on aarch64, riscv64 and
//   loongarch64 under qemu-user (cases-aarch64, ...; skipped, with a note,
//   without it): the runtime built for that Linux without libc
//   (kernel/runtime/host/host_nolibc.c), linked statically.
// - modules: each tests/modules/NAME/ is a program of several ES modules,
//   each `.js` file in it compiled on its own with `--module-id` (its path
//   without `.js`; `main.js` is the `--entry`), linked together; stdout
//   must match `NAME/expected`. Natively and on aarch64 (modules-aarch64).
//   Where one uses import(), all are compiled with `--dynamic`. Those in a
//   directory NAME.dll are a library, which the program links in while it
//   runs (compiler/src/late.ts): here it's in the program's file, and there
//   once libraryRegister says so.
// - split: the modules again, natively, each compiled with `--split 1` (a
//   file for each function) and its files made one object (`ld -r`, then
//   `objcopy --localize-hidden`), as main.ts says a split module is built.
// - errors: each tests/errors/*.js must be rejected by jsosc. Its first
//   line is `// error LINE:COL: MESSAGE`, and stderr must contain
//   `:LINE:COL: error: MESSAGE`.
// - runtime: each kernel/tests/runtime/*.c is a C program (defining
//   jsos_main) linked with the runtime; it must exit successfully.
// - asm: the inline assembly intrinsic (tests/asm/*.js), natively.
// - kernel: what boots in QEMU on x86-64, made and run by one make
//   (`make -k -j`) at the top level, as two in test-x86_64/ at once would
//   race: the scripted session (`test`), each case as a kernel of its own
//   (`cases`, whose serial output must be what the host run printed), and
//   the POSIX kernel's programs (`posix`, `posix-amd`). Skipped, with a
//   note, without /dev/kvm or the kernel's npm packages.
// - posix-aarch64: the POSIX kernel's programs on aarch64 (emulated).
// - abi: ports/abi/ is what kernel/tools/abi.mjs makes of the interface.
// - typecheck: jsosc's own TypeScript, by tsc.
//
// The toolchain is LLVM's (`--toolchain llvm`, the default, as the top-level
// GNUmakefile's: clang, ld.lld, and that make with its own defaults,
// ThinLTO included) or GNU's (`--toolchain gnu`: cc natively,
// ARCH-linux-gnu-gcc and its linker elsewhere, and the make with
// TOOLCHAIN= natively and TOOLCHAIN=ARCH-linux-gnu elsewhere, without LTO).
//
// JSOS_CFLAGS in the environment adds flags for the runtime:
// `-DJSOS_GC_STRESS -DJSOS_GC_VERIFY` runs everything with collections
// every few allocations, each minor one checking the write barrier first.
// Everything is built in build/jsosc-tests/ (at the top).
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Links, linksLine, programSide } from "../src/late.ts";

const REPO = path.resolve(import.meta.dirname, "../..");
const JSOSC = path.join(REPO, "compiler/src/main.ts");
const OUT = path.join(REPO, "build/jsosc-tests");
const RUNTIME = path.join(REPO, "kernel/runtime");

interface Result {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

function run(cmd: string, args: string[], opts: { cwd?: string; timeout?: number } = {}): Promise<Result> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const errs: Buffer[] = [];
    p.stdout.on("data", (b) => out.push(b));
    p.stderr.on("data", (b) => errs.push(b));
    const timer = opts.timeout ? setTimeout(() => p.kill("SIGKILL"), opts.timeout) : null;
    p.on("error", (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 127, signal: null, stdout: "", stderr: String(e) });
    });
    p.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code, signal, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(errs).toString() });
    });
  });
}

const failures: string[] = [];
let jobs = os.availableParallelism();

/** Runs `check` on every item, `jobs` at a time; reports them in order. */
async function runAll<T>(suite: string, items: T[], name: (t: T) => string, check: (t: T) => Promise<string | null>): Promise<void> {
  const results: (string | null)[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = await check(items[i]);
      } catch (e) {
        results[i] = String((e as Error).stack ?? e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, worker));
  let bad = 0;
  items.forEach((t, i) => {
    const r = results[i];
    if (r === null) return;
    bad++;
    failures.push(`${suite}: ${name(t)}`);
    process.stderr.write(`FAIL ${suite}: ${name(t)}\n${r}\n`);
  });
  process.stderr.write(`${suite}: ${items.length - bad} of ${items.length} passed\n`);
}

// ------------------------------------------------------------ targets

interface Target {
  arch: string;
  /** Run natively, with libc (host.c); else under qemu-user (host_nolibc.c). */
  native: boolean;
}

const NATIVE: Target = { arch: "x86_64", native: true };
let toolchain: "gnu" | "llvm" = "llvm";
const CROSS = ["aarch64", "riscv64", "loongarch64"].map((arch) => ({ arch, native: false }));

/** The C compiler for a target. */
function cc(t: Target): string {
  return toolchain === "llvm" ? "clang" : t.native ? "cc" : `${t.arch}-linux-gnu-gcc`;
}

/** What the runtime and jsosc's C are built with, as the kernel's are: no
 * errno for the square root, no fused multiply-adds. */
function cflags(t: Target): string[] {
  const f = ["-O2", "-Wall", "-std=gnu11", "-I", path.join(RUNTIME, "src"), "-fno-omit-frame-pointer", "-fno-math-errno", "-ffp-contract=off"];
  f.push(...(process.env.JSOS_CFLAGS ?? "").split(/\s+/).filter(Boolean));
  if (t.native) f.push("-march=x86-64");
  else {
    if (toolchain === "llvm") f.push(`--target=${t.arch}-unknown-linux-gnu`);
    f.push("-ffreestanding", "-fno-stack-protector");
    // Outline atomics need the C library's getauxval.
    if (t.arch === "aarch64") f.push("-mno-outline-atomics");
  }
  return f;
}

/** The top-level make's toolchain for an architecture (LLVM's is its default). */
function makeToolchain(arch: string): string[] {
  return toolchain === "llvm" ? [] : [`TOOLCHAIN=${arch === NATIVE.arch ? "" : `${arch}-linux-gnu`}`];
}

async function available(t: Target): Promise<boolean> {
  if (t.native) return true;
  for (const tool of [`qemu-${t.arch}`, cc(t)]) {
    if ((await run(tool, ["--version"])).code !== 0) {
      process.stderr.write(`skipping the ${t.arch} cases: no ${tool}\n`);
      return false;
    }
  }
  return true;
}

const runtimeObjects = new Map<string, Promise<string[]>>();

/** The runtime's object files, compiled once per target and shared by every case. */
function runtimeFor(t: Target): Promise<string[]> {
  let p = runtimeObjects.get(t.arch);
  if (!p) {
    p = (async () => {
      const dir = path.join(OUT, `runtime-${toolchain}-${t.arch}`);
      fs.mkdirSync(dir, { recursive: true });
      const src = fs
        .readdirSync(path.join(RUNTIME, "src"))
        .filter((f) => f.endsWith(".c"))
        .map((f) => path.join(RUNTIME, "src", f));
      src.push(path.join(RUNTIME, "host", t.native ? "host.c" : "host_nolibc.c"));
      return Promise.all(
        src.map(async (c) => {
          const o = path.join(dir, path.basename(c, ".c") + ".o");
          const r = await run(cc(t), [...cflags(t), "-c", c, "-o", o]);
          if (r.code !== 0) throw new Error(`${cc(t)} failed on ${c}:\n${r.stderr}`);
          return o;
        }),
      );
    })();
    runtimeObjects.set(t.arch, p);
  }
  return p;
}

/** Links C files with the host runtime into `exe`. */
async function link(t: Target, files: string[], exe: string): Promise<string | null> {
  const objects = await runtimeFor(t);
  if (t.native) {
    const r = await run(cc(t), [...cflags(t), "-o", exe, ...files, ...objects]);
    return r.code === 0 ? null : `building failed:\n${r.stderr}`;
  }
  const objs: string[] = [];
  for (const [i, f] of files.entries()) {
    const o = `${exe}.${i}.o`;
    const r = await run(cc(t), [...cflags(t), "-c", f, "-o", o]);
    if (r.code !== 0) return `${cc(t)} failed:\n${r.stderr}`;
    objs.push(o);
  }
  // Without the C library (host_nolibc.c has the entry), but with GCC's
  // runtime, which GCC calls where Clang doesn't (riscv64's clz). GNU ld
  // relaxes riscv64's addresses to gp, which nothing sets up (as for the
  // kernel).
  const relax = t.arch === "riscv64" ? ["-Wl,--no-relax-gp"] : [];
  const r =
    toolchain === "llvm"
      ? await run("ld.lld", ["-static", "-o", exe, ...objs, ...objects])
      : await run(cc(t), ["-nostdlib", "-static", ...relax, "-o", exe, ...objs, ...objects, "-lgcc"]);
  return r.code === 0 ? null : `linking failed:\n${r.stderr}`;
}

function runExe(t: Target, exe: string): Promise<Result> {
  return t.native ? run(exe, [], { timeout: 120000 }) : run(`qemu-${t.arch}`, [exe], { timeout: 300000 });
}

function jsosc(args: string[]): Promise<Result> {
  return run(process.execPath, [JSOSC, ...args]);
}

// ------------------------------------------------------------ suites

function filesIn(dir: string, ext: string, filter: string | null): string[] {
  const files = fs
    .readdirSync(path.join(REPO, dir))
    .filter((f) => f.endsWith(ext))
    .sort()
    .map((f) => path.join(REPO, dir, f));
  return filter ? files.filter((f) => f.includes(filter)) : files;
}

async function caseOn(t: Target, js: string, outDir: string): Promise<string | null> {
  const name = path.basename(js, ".js");
  const c = path.join(outDir, `${name}.c`);
  const exe = path.join(outDir, name);
  // Natively with `#line`s (-g), elsewhere without: both are compiled.
  const r = await jsosc(["--arch", t.arch, ...(t.native ? ["-g"] : []), js, "-o", c]);
  if (r.code !== 0) return `jsosc failed:\n${r.stderr}`;
  const l = await link(t, [c], exe);
  if (l) return l;
  const out = await runExe(t, exe);
  const source = fs.readFileSync(js, "utf8");
  const trap = source.split("\n").find((l) => l.startsWith("// expect-trap"));
  const msg = trap?.slice("// expect-trap".length).trim();
  const ok = out.code === 0;
  if (ok === (trap !== undefined)) {
    return `exit status ${out.code ?? out.signal} (expected ${trap !== undefined ? "a trap" : "success"}); stderr:\n${out.stderr}`;
  }
  if (msg && !out.stderr.includes(`jsos trap: ${msg}`)) return `expected trap \`${msg}\`; stderr:\n${out.stderr}`;
  let expected = "";
  try {
    expected = fs.readFileSync(js.replace(/\.js$/, ".expected"), "utf8");
  } catch {
    expected = "";
  }
  if (out.stdout !== expected) return `stdout mismatch\n--- expected\n${expected}--- actual\n${out.stdout}`;
  return null;
}

async function cases(t: Target, filter: string | null): Promise<void> {
  if (!(await available(t))) return;
  const outDir = path.join(OUT, t.native ? "cases" : `cases-${t.arch}`);
  fs.mkdirSync(outDir, { recursive: true });
  await runAll(t.native ? "cases" : `cases-${t.arch}`, filesIn("tests/cases", ".js", filter), (f) => path.basename(f), (js) => caseOn(t, js, outDir));
}

function jsFilesUnder(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel)).sort()) {
    const name = path.join(rel, e);
    if (fs.statSync(path.join(dir, name)).isDirectory()) out.push(...jsFilesUnder(dir, name));
    else if (e.endsWith(".js")) out.push(name);
  }
  return out;
}

/** A module's C, split into a file for each function, as one object of its own. */
async function splitModule(t: Target, args: string[], c: string): Promise<string> {
  const r = await jsosc([...args, "-o", c, "--split", "1"]);
  if (r.code !== 0) throw new Error(`jsosc failed:\n${r.stderr}`);
  const parts = [c];
  for (let i = 1; fs.existsSync(c.replace(/\.c$/, `.${i}.c`)); i++) parts.push(c.replace(/\.c$/, `.${i}.c`));
  const objs: string[] = [];
  for (const part of parts) {
    const o = part.replace(/\.c$/, ".o");
    const cr = await run(cc(t), [...cflags(t), "-c", part, "-o", o]);
    if (cr.code !== 0) throw new Error(`${cc(t)} failed on ${part}:\n${cr.stderr}`);
    objs.push(o);
  }
  const all = c.replace(/\.c$/, ".all.o");
  const one = c.replace(/\.c$/, ".o");
  const lr = await run(toolchain === "llvm" ? "ld.lld" : "ld", ["-r", "-o", all, ...objs]);
  if (lr.code !== 0) throw new Error(`ld -r failed:\n${lr.stderr}`);
  const or = await run(toolchain === "llvm" ? "llvm-objcopy" : "objcopy", ["--localize-hidden", all, one]);
  if (or.code !== 0) throw new Error(`objcopy failed:\n${or.stderr}`);
  return one;
}

async function modulesOn(t: Target, dir: string, outDir: string, split = false): Promise<string | null> {
  const build = path.join(outDir, path.basename(dir));
  fs.mkdirSync(build, { recursive: true });
  const expected = fs.readFileSync(path.join(dir, "expected"), "utf8");
  const cs: string[] = [];
  const files = jsFilesUnder(dir);
  const libraries = [...new Set(files.map(libraryOf).filter((l) => l !== null))];
  if (libraries.length) {
    if (split) return null;
    cs.push(linkLate(dir, files, libraries, build));
    dir = path.join(build, "src");
  }
  const dynamic = files.some((m) => /\bimport\s*\(/.test(fs.readFileSync(path.join(dir, m), "utf8")));
  for (const m of files) {
    const id = m.replace(/\.js$/, "");
    const c = path.join(build, `${id.replaceAll("/", "__")}.c`);
    const args = ["--arch", t.arch, "-g", "--module-id", id, ...(id === "main" ? ["--entry"] : []), ...(dynamic ? ["--dynamic"] : []), path.join(dir, m)];
    if (split) {
      try {
        cs.push(await splitModule(t, args, c));
      } catch (e) {
        return `${id}: ${(e as Error).message}`;
      }
      continue;
    }
    const r = await jsosc([...args, "-o", c]);
    if (r.code !== 0) return `jsosc failed on ${id}:\n${r.stderr}`;
    const l = libraries.indexOf(libraryOf(m) ?? "");
    if (l < 0) {
      cs.push(c);
      continue;
    }
    // A library's module isn't one of the program's: its records are elsewhere.
    const o = c.replace(/\.c$/, ".o");
    const cr = await run(cc(t), [...cflags(t), "-c", c, "-o", o]);
    if (cr.code !== 0) return `${cc(t)} failed on ${c}:\n${cr.stderr}`;
    const renamed = ["modules", "namespaces"].flatMap((n) => ["--rename-section", `jsos_${n}=library${l}_${n}`]);
    const or = await run(toolchain === "llvm" ? "llvm-objcopy" : t.native ? "objcopy" : `${t.arch}-linux-gnu-objcopy`, [...renamed, o]);
    if (or.code !== 0) return `objcopy failed:\n${or.stderr}`;
    cs.push(o);
  }
  const exe = path.join(build, "program");
  const l = await link(t, cs, exe);
  if (l) return l;
  const out = await runExe(t, exe);
  if (out.code !== 0) return `exit status ${out.code ?? out.signal}; stderr:\n${out.stderr}`;
  if (out.stdout !== expected) return `stdout mismatch\n--- expected\n${expected}--- actual\n${out.stdout}`;
  return null;
}

/** The library a module's in ("a.dll/x.js": a.dll), or null. */
const libraryOf = (file: string): string | null => /^(\w+\.dll)\//.exec(file)?.[1] ?? null;

/**
 * What kernel/tools/modules.mjs does for the kernel: the modules, in
 * build/src/, say what's late of their imports. Gives the C of the
 * program's side, and libraryRegister(FILE), which has a library there.
 */
function linkLate(dir: string, files: string[], libraries: string[], build: string): string {
  const links = new Map<string, Links>(files.map((f) => [f, { late: [], outward: [] }]));
  const texts = new Map(files.map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));
  for (const [file, text] of texts)
    for (const [, names, a, b] of text.matchAll(/^import (?:\{([^}]*)\} from )?"(\.[^"]*)";|\bimport\("(\.[^"]*)"\)/gm)) {
      const to = path.join(path.dirname(file), a ?? b);
      if (libraryOf(to) === null || libraryOf(to) === libraryOf(file)) continue;
      const late = links.get(file)!.late;
      if (!late.includes(to.replace(/\.js$/, ""))) late.push(to.replace(/\.js$/, ""));
      const outward = links.get(to)!.outward;
      for (const n of (names ?? "").split(",").map((n) => n.trim().split(" as ")[0])) if (n && !outward.includes(n)) outward.push(n);
    }
  for (const [file, text] of texts) {
    const to = path.join(build, "src", file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, text + linksLine(links.get(file)!));
  }
  const imported = new Set([...links.values()].flatMap((l) => l.late));
  const modules = [...imported].map((id) => ({ id, file: `/libraries/${libraryOf(id)}`, outward: links.get(`${id}.js`)!.outward }));
  const c = path.join(build, "late.c");
  const kinds = ["module", "namespace"];
  fs.writeFileSync(
    c,
    `${programSide(modules)}
${libraries.flatMap((_, i) => kinds.map((k) => `extern const struct jsos_${k} __start_library${i}_${k}s[], __stop_library${i}_${k}s[];`)).join("\n")}
static const struct jsos_library libraries[] = {
${libraries.map((l, i) => `  {"/libraries/${l}", ${kinds.map((k) => `__start_library${i}_${k}s, __stop_library${i}_${k}s`).join(", ")}, 0, 0, 0, 0, 0},\n`).join("")}};
jsval jsos_intrinsic_libraryRegister(jsval name, jsval where) {
  for (int i = 0; i < ${libraries.length}; i++)
    if (jsos_string_eq(name, jsos_string_latin1((const uint8_t *)libraries[i].name, (uint32_t)__builtin_strlen(libraries[i].name))))
      return js_bool(jsos_library_register(&libraries[i]));
  return js_bool(0);
}
`,
  );
  return c;
}

async function modules(t: Target, filter: string | null, split = false): Promise<void> {
  if (!(await available(t))) return;
  const suite = split ? "split" : t.native ? "modules" : `modules-${t.arch}`;
  const outDir = path.join(OUT, suite);
  const dirs = fs
    .readdirSync(path.join(REPO, "tests/modules"))
    .map((d) => path.join(REPO, "tests/modules", d))
    .filter((d) => fs.statSync(d).isDirectory() && (!filter || d.includes(filter)))
    .sort();
  await runAll(suite, dirs, (d) => path.basename(d), (d) => modulesOn(t, d, outDir, split));
}

async function errors(filter: string | null): Promise<void> {
  await runAll("errors", filesIn("tests/errors", ".js", filter), (f) => path.basename(f), async (js) => {
    const first = fs.readFileSync(js, "utf8").split("\n")[0];
    if (!first.startsWith("// error ")) return "first line must be `// error LINE:COL: MESSAGE`";
    const spec = first.slice("// error ".length);
    const i = spec.indexOf(": ");
    if (i < 0) return "missing `: ` after LINE:COL";
    const want = `:${spec.slice(0, i)}: error: ${spec.slice(i + 2)}`;
    const r = await jsosc([js, "-o", "/dev/null"]);
    if (r.code === 0) return "jsosc accepted the program";
    if (!r.stderr.includes(want)) return `expected stderr to contain\n  ${want}\ngot\n  ${r.stderr}`;
    return null;
  });
}

async function runtimeTests(filter: string | null): Promise<void> {
  const outDir = path.join(OUT, "runtime");
  fs.mkdirSync(outDir, { recursive: true });
  await runAll("runtime", filesIn("kernel/tests/runtime", ".c", filter), (f) => path.basename(f), async (c) => {
    const exe = path.join(outDir, path.basename(c, ".c"));
    const l = await link(NATIVE, [c], exe);
    if (l) return l;
    const r = await run(exe, [], { timeout: 300000 });
    return r.code === 0 ? null : `exit status ${r.code ?? r.signal}\nstdout:\n${r.stdout}stderr:\n${r.stderr}`;
  });
}

async function asmTests(filter: string | null): Promise<void> {
  const outDir = path.join(OUT, "asm");
  fs.mkdirSync(outDir, { recursive: true });
  await runAll("asm", filesIn("tests/asm", ".js", filter), (f) => path.basename(f), (js) => caseOn(NATIVE, js, outDir));
}

// ------------------------------------------------------------ what boots

function kernelReady(): boolean {
  if (!fs.existsSync("/dev/kvm")) {
    process.stderr.write("skipping the kernel boot tests: no /dev/kvm\n");
    return false;
  }
  if (!fs.existsSync(path.join(REPO, "kernel/node_modules/.bin/tsc"))) {
    process.stderr.write("skipping the kernel boot tests: run `npm install` in kernel/ first\n");
    return false;
  }
  return true;
}

let depsFetched = false;

/** `make` at the top level, in parallel. The kernel's dependencies are fetched first, once. */
async function make(args: string[]): Promise<Result> {
  if (!depsFetched) {
    await run("make", ["-C", REPO, "kernel/.deps-obtained"]);
    depsFetched = true;
  }
  return run("make", ["-C", REPO, `-j${os.availableParallelism()}`, ...args]);
}

const results = (arch: string) => path.join(REPO, `test-${arch}`);

function expectedOf(js: string): string {
  try {
    return fs.readFileSync(js.replace(/\.js$/, ".expected"), "utf8");
  } catch {
    return "";
  }
}

function checkPosix(serial: string, log: string): string | null {
  let printed: string;
  try {
    printed = fs.readFileSync(serial, "utf8").replaceAll("\r", "");
  } catch {
    return `no ${serial} (make said:\n${log})`;
  }
  const expected = fs.readFileSync(path.join(REPO, "kernel/tests/posix/expected"), "utf8");
  return printed === expected ? null : `${serial} has:\n${printed}--- expected:\n${expected}`;
}

async function kernel(filter: string | null): Promise<void> {
  if (!kernelReady()) return;
  // What each check reads is removed first, so that only this run's results count.
  const res = results("x86_64");
  fs.rmSync(path.join(res, "test.passed"), { force: true });
  for (const f of ["posix/serial", "posix/serial-amd"]) fs.rmSync(path.join(res, f), { force: true });
  try {
    for (const e of fs.readdirSync(path.join(res, "cases"))) {
      if (e.endsWith(".status") || e.endsWith(".serial")) fs.rmSync(path.join(res, "cases", e));
    }
  } catch {
    // none yet
  }
  const out = await make([...makeToolchain(NATIVE.arch), "-k", "test", "cases", "posix", "posix-amd"]);
  const log = out.stdout + out.stderr;
  await runAll("kernel", ["session"], (n) => n, async () =>
    fs.existsSync(path.join(res, "test.passed")) ? null : `kernel boot test failed:\n${log}`,
  );
  await runAll("cases-in-kernel", filesIn("tests/cases", ".js", filter), (f) => path.basename(f), async (js) => {
    const name = path.basename(js, ".js");
    const source = fs.readFileSync(js, "utf8");
    const trapLine = source.split("\n").find((l) => l.startsWith("// expect-trap"));
    const trap = trapLine === undefined ? null : trapLine.slice("// expect-trap".length).trim();
    const expected = expectedOf(js);
    let status: string;
    try {
      status = fs.readFileSync(path.join(res, "cases", `${name}.status`), "utf8").trim();
    } catch {
      return "not built or not run (see the make output)";
    }
    let serial = "";
    try {
      serial = fs.readFileSync(path.join(res, "cases", `${name}.serial`), "utf8");
    } catch {
      serial = "";
    }
    // isa-debug-exit: QEMU exits with 1 when jsos_main returns, 3 on a trap.
    const want = trap !== null ? "3" : "1";
    if (status !== want) return `QEMU exit status ${status} (expected ${want}); serial:\n${serial}`;
    const ok =
      trap === null
        ? serial === expected
        : trap === ""
          ? serial.startsWith(expected) && serial.slice(expected.length).startsWith("jsos trap: ")
          : serial === `${expected}jsos trap: ${trap}\n`;
    return ok ? null : `serial output differs from the host's\n--- expected\n${expected}${trap ? `jsos trap: ${trap}\n` : ""}--- actual\n${serial}`;
  });
  await runAll("posix", ["serial", "serial-amd"], (n) => n, async (n) => checkPosix(path.join(res, "posix", n), log));
}

async function posixAarch64(): Promise<void> {
  if (!fs.existsSync(path.join(REPO, "kernel/node_modules/.bin/esbuild"))) {
    process.stderr.write("skipping the POSIX programs on aarch64: run `npm install` in kernel/ first\n");
    return;
  }
  if ((await run("qemu-system-aarch64", ["--version"])).code !== 0) {
    process.stderr.write("skipping the POSIX programs on aarch64: no qemu-system-aarch64\n");
    return;
  }
  const out = await make([...makeToolchain("aarch64"), "ARCH=aarch64", "posix"]);
  const log = out.stdout + out.stderr;
  await runAll("posix-aarch64", ["serial"], (n) => n, async () =>
    out.code !== 0 ? `make ARCH=aarch64 posix failed:\n${log}` : checkPosix(path.join(results("aarch64"), "posix/serial"), log),
  );
}

async function typecheck(): Promise<void> {
  await runAll("typecheck", ["compiler"], (n) => n, async () => {
    const r = await run(path.join(REPO, "compiler/node_modules/.bin/tsc"), ["-p", "."], { cwd: path.join(REPO, "compiler") });
    return r.code === 0 ? null : `tsc failed:\n${r.stdout}${r.stderr}`;
  });
}

async function abi(): Promise<void> {
  if (!fs.existsSync(path.join(REPO, "kernel/node_modules/.bin/esbuild"))) {
    process.stderr.write("skipping the ABI headers' check: run `npm install` in kernel/ first\n");
    return;
  }
  await runAll("abi", ["headers"], (n) => n, async () => {
    const r = await run("node", ["tools/abi.mjs", "--check"], { cwd: path.join(REPO, "kernel") });
    return r.code === 0 ? null : `abi.mjs --check failed:\n${r.stdout}${r.stderr}`;
  });
}

// ------------------------------------------------------------ main

const SUITES = ["typecheck", "cases", "cases-aarch64", "cases-riscv64", "cases-loongarch64", "modules", "modules-aarch64", "split", "errors", "runtime", "asm", "kernel", "posix-aarch64", "abi"];

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let only: string[] = SUITES;
  let filter: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--only") only = argv[++i].split(",");
    else if (argv[i] === "--filter") filter = argv[++i];
    else if (argv[i] === "-j") jobs = Number(argv[++i]);
    else if (argv[i] === "--toolchain" && (argv[i + 1] === "gnu" || argv[i + 1] === "llvm")) toolchain = argv[++i] as "gnu" | "llvm";
    else {
      process.stderr.write("usage: node tests/run.ts [--only SUITE,...] [--filter SUBSTRING] [-j N] [--toolchain llvm|gnu]\n");
      process.exit(2);
    }
  }
  for (const s of only) if (!SUITES.includes(s)) throw new Error(`no suite ${s} (there are ${SUITES.join(", ")})`);
  fs.mkdirSync(OUT, { recursive: true });
  // The kernel's make runs while the host's suites do.
  const kernelRun = only.includes("kernel") ? kernel(filter) : Promise.resolve();
  if (only.includes("typecheck")) await typecheck();
  if (only.includes("cases")) await cases(NATIVE, filter);
  for (const t of CROSS) if (only.includes(`cases-${t.arch}`)) await cases(t, filter);
  if (only.includes("modules")) await modules(NATIVE, filter);
  if (only.includes("modules-aarch64")) await modules(CROSS[0], filter);
  if (only.includes("split")) await modules(NATIVE, filter, true);
  if (only.includes("errors")) await errors(filter);
  if (only.includes("runtime")) await runtimeTests(filter);
  if (only.includes("asm")) await asmTests(filter);
  if (only.includes("abi")) await abi();
  await kernelRun;
  if (only.includes("posix-aarch64")) await posixAarch64();
  if (failures.length) {
    process.stderr.write(`FAIL: ${failures.length} failed:\n${failures.map((f) => "  " + f).join("\n")}\n`);
    process.exit(1);
  }
  process.stderr.write("PASS\n");
}

await main();
