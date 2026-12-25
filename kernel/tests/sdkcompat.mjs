// What the driver SDK promises (../packages/driver-sdk/), on the host: a driver
// that's built once goes on working. Four things, each quick:
//
// - An interface that's recorded (sdk/N.txt: its functions of abi.txt, its
//   built-ins, its types, and what's said of them) is still what it was, and each
//   has all that the one before it has. The kernel's modules that run in a driver's
//   agent have no more of the built-ins than the driver has.
// - sdk/1/language.sys, a driver that uses all that a driver's compiled code has
//   of the kernel, was built once and says what it said then: linked by the
//   kernel's own linker into a runtime of today's (sdk/host.c), into one that
//   keeps everything in another way (sdk/scramble.mjs), collects its
//   garbage all the time and has no symbols, and into one with a newer interface.
//   So does what the SDK of today makes of its source (sdk/language/). Three of the
//   SDK's examples are kept in sdk/1/ too: sdkboot.mjs starts those.
// - What this kernel can't have is refused, and says why.
// - The SDK's build refuses what a driver might use by mistake that no kernel
//   promises.
//
//   node tests/sdkcompat.mjs             (from kernel/)
//   node tests/sdkcompat.mjs --record    records the interfaces there are and builds
//                                        sdk/N/ anew, but for those that are frozen
//   node tests/sdkcompat.mjs --freeze N  from now on interface N stays as it's recorded
//
// Needs Clang and LLD. What it keeps is in tests/obj-x86_64/sdk/.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import esbuild from "esbuild";
import { unpromised } from "../../packages/driver-sdk/src/promised.ts";
import { readAbi, readNames } from "../tools/sdk.mjs";
import { scramble } from "./sdk/scramble.mjs";

const HERE = path.resolve("tests/sdk");
const SDK = path.resolve("../packages/driver-sdk");
const OBJ = path.resolve("tests/obj-x86_64/sdk");
const NEWEST = readNames().length;
/** The names of a kernel with an interface more than there is. */
const LATER = [...readNames().at(-1), "later"];
const [command, argument] = process.argv.slice(2);

let checks = 0;
let failures = 0;
function fail(message) {
  failures++;
  console.log(`FAIL: ${message}`);
}
function same(what, got, want) {
  checks++;
  if (got === want) return;
  const [g, w] = [got.split("\n"), want.split("\n")];
  const i = g.findIndex((l, n) => l !== w[n]);
  const at = i < 0 ? g.length : i;
  fail(`${what}: line ${at + 1} is\n  ${g[at]}\nnot\n  ${w[at]}`);
}
/** `f` has to throw something with that message. */
function refused(what, message, f) {
  checks++;
  let got = "";
  try {
    f();
  } catch (e) {
    got = e.message;
  }
  if (got !== message)
    fail(`${what}: ${got ? `says "${got}"` : "taken"}, not "${message}"`);
}

/** The drivers that are built once for each interface and kept, in sdk/N/: sdk/language/, and the SDK's examples, which sdkboot.mjs starts. */
const KEPT = ["language", "edu", "pro1000", "ft232"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "jsos-sdkcompat-"));
process.on("exit", () => fs.rmSync(temporary, { recursive: true }));

// ---------------------------------------------------------------- what's recorded

/** Declarations, one a line, and the comments: what's said there is as much of a promise. */
const declarations = (text) =>
  text
    .replace(/^ *\/\/.*/gm, "")
    .replace(/\n\s*(?:\*(?!\/))?\s*/g, " ")
    .split(/(\/\*.*?\*\/)/)
    .flatMap((s) =>
      s.startsWith("/*") ? [s] : s.replace(/[;{}] /g, "$&\n").split("\n"),
    )
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l !== "" && l !== "}");

/** A file's lines that came with interface n, and the comments before each. */
function linesOf(file, n) {
  const out = [];
  let said = [];
  for (const l of fs.readFileSync(path.join(SDK, file), "utf8").split("\n")) {
    if (l === "") continue;
    if (l.startsWith("#")) {
      said.push(l);
      continue;
    }
    if (l.startsWith(`${n} `)) out.push(...said, l.slice(`${n} `.length));
    said = [];
  }
  return out;
}

const builtinsText = () =>
  fs.readFileSync(path.join(SDK, "api/builtins.txt"), "utf8");
const types = (n) => fs.readFileSync(path.join(SDK, `api/${n}.d.ts`), "utf8");

/** What came with interface n: a line each. */
function interfaceNow(n) {
  return [
    ...linesOf("abi.txt", n).map((l) => `abi ${l}`),
    ...linesOf("api/builtins.txt", n).map((l) => `built-in ${l}`),
    ...declarations(types(n)).map((l) => `type ${l}`),
    ...KEPT.flatMap((name) => [`${name}.sys`, `${name}.inf`])
      .map((f) => [f, path.join(HERE, String(n), f)])
      .filter(([, at]) => fs.existsSync(at))
      .map(([f, at]) => `file ${f} ${sha256(fs.readFileSync(at))}`),
  ];
}

const recordFile = (n) => path.join(HERE, `${n}.txt`);
const head = (n, frozen) =>
  `# Driver interface ${n}, as recorded by tests/sdkcompat.mjs. ${frozen ? "Frozen: it stays so." : "Not frozen yet."}`;
function readRecord(n) {
  if (!fs.existsSync(recordFile(n))) return null;
  const [first, ...lines] = fs
    .readFileSync(recordFile(n), "utf8")
    .trimEnd()
    .split("\n");
  const frozen = first === head(n, true);
  if (!frozen && first !== head(n, false))
    throw new Error(`${recordFile(n)}: what's its first line?`);
  return { frozen, lines };
}
const writeRecord = (n, frozen) =>
  fs.writeFileSync(
    recordFile(n),
    `${[head(n, frozen), ...interfaceNow(n)].join("\n")}\n`,
  );

/** What's different of `now` from what's recorded; the first few lines of it. */
function difference(was, now) {
  const some = (l, sign) => l.map((x) => `  ${sign} ${x}`);
  const out = [
    ...some(
      was.filter((l) => !now.includes(l)),
      "-",
    ),
    ...some(
      now.filter((l) => !was.includes(l)),
      "+",
    ),
  ];
  if (out.length === 0 && was.join("\n") !== now.join("\n"))
    out.push("  (another order)");
  return out.slice(0, 12).join("\n");
}

function recorded() {
  for (let n = 1; n <= NEWEST; n++) {
    checks++;
    const r = readRecord(n);
    if (r === null) {
      fail(`interface ${n} isn't recorded: node tests/sdkcompat.mjs --record`);
      continue;
    }
    const d = difference(r.lines, interfaceNow(n));
    if (d !== "")
      fail(
        `interface ${n} isn't what's recorded:\n${d}\n` +
          (r.frozen
            ? `It's frozen: drivers that are built already count on it. What's new belongs to interface ${n + 1}. (Of a comment that means what it meant, change sdk/${n}.txt by hand.)`
            : "If that's meant: node tests/sdkcompat.mjs --record"),
      );
  }
  for (const f of fs.readdirSync(HERE)) {
    const n = /^(\d+)\.txt$/.exec(f)?.[1];
    checks++;
    if (n !== undefined && Number(n) > NEWEST)
      fail(`interface ${n} is recorded, and there's no api/${n}.d.ts`);
  }
}

/** Whether what has the types `after` can be given to who knows only `before`: tsc's errors. */
function grown(before, after) {
  const dir = fs.mkdtempSync(path.join(temporary, "types-"));
  const as = (text, name) =>
    text.replace('declare module "tsos:driver"', `declare module "${name}"`);
  fs.writeFileSync(path.join(dir, "before.d.ts"), as(before, "before"));
  fs.writeFileSync(path.join(dir, "after.d.ts"), as(after, "after"));
  const names = [...before.matchAll(/^ {2}export interface (\w+)/gm)].map(
    (m) => m[1],
  );
  fs.writeFileSync(
    path.join(dir, "grown.ts"),
    `/// <reference path="before.d.ts" />
/// <reference path="after.d.ts" />
import type { ${names.join(", ")} } from "after";
declare const after: typeof import("after");
export const before: typeof import("before") = after;
export type Names = [${names.join(", ")}];
`,
  );
  const r = spawnSync(
    path.resolve("node_modules/.bin/tsc"),
    `--ignoreConfig --noEmit --strict --target es2022 --module esnext --moduleResolution bundler --types  --pretty false grown.ts`.split(
      " ",
    ),
    { cwd: dir, encoding: "utf8" },
  );
  if (r.status === null) throw r.error;
  return r.stdout;
}

function onlyGrows() {
  const names = readNames();
  for (let n = 1; n < NEWEST; n++) {
    checks++;
    const wrong = grown(types(n), types(n + 1));
    if (wrong !== "")
      fail(`interface ${n + 1} hasn't all that ${n} has:\n${wrong}`);
    for (const x of names[n - 1])
      if (!names[n].includes(x)) fail(`interface ${n + 1} has no ${x}`);
  }
  // That tsc would notice: what may come with a later one, and what may not.
  const now = types(NEWEST);
  const change = (from, to) => {
    if (!now.includes(from)) throw new Error(`api has no "${from}"`);
    return now.replace(from, to);
  };
  const more = change(
    "export function barrier(): void;",
    "export function barrier(): void; export function later(): void;",
  ).replace("mtu?: number;", "mtu?: number; offload?: boolean;");
  checks++;
  const wrong = grown(now, more);
  if (wrong !== "") fail(`an interface that only grew is refused:\n${wrong}`);
  for (const [what, text] of [
    ["a function less", change("export function barrier(): void;", "")],
    ["another result", change("now(): number", "now(): string")],
    [
      "something more to give",
      change("mtu?: number;", "mtu?: number; offload: boolean;"),
    ],
    [
      "another argument",
      change("dropped: (frames: number)", "dropped: ()").replace(
        "dropped: ()",
        "dropped: (frames: string)",
      ),
    ],
    [
      "another value to expect",
      change(
        'readonly kind: "msix" | "msi" | "intx";',
        'readonly kind: "msix" | "msi" | "intx" | "ims";',
      ),
    ],
  ]) {
    checks++;
    if (grown(now, text) === "") fail(`${what} isn't noticed`);
  }
}

/**
 * The kernel's modules in a driver's agent use only built-ins of interface 1's, as
 * they run after the others are gone (src/hw/sdk/hide.ts), and a driver's polyfill
 * would be in their place. What globals.ts takes before that is its own.
 */
async function ownModules() {
  const outfile = path.join(temporary, "agent.js");
  await esbuild.build({
    entryPoints: ["src/hw/sdk/agent.ts"],
    outfile,
    bundle: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: ["jsos:intrinsics"],
    inject: ["src/globals.ts"],
    define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
    sourcemap: true,
    // (What's of another architecture goes.)
    minifySyntax: true,
    logLevel: "error",
  });
  checks++;
  const wrong = unpromised(outfile, process.cwd(), builtinsText(), 1).filter(
    (l) => !/^src\/globals\.ts:.* Text(En|De)coder /.test(l),
  );
  if (wrong.length > 0)
    fail(
      `a driver's agent hasn't what the kernel uses in it:\n${wrong.join("\n")}`,
    );
}

// ---------------------------------------------------------------- the kernel's side

const loader = path.join(temporary, "loader.mjs");
await esbuild.build({
  stdin: {
    contents: `export { linkDriver } from "./src/loader/elf";
export { parseInf } from "./src/loader/inf";`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: loader,
  logLevel: "error",
});
const { linkDriver, parseInf } = await import(loader);

const newestOf = (dir) =>
  Math.max(
    ...fs
      .readdirSync(dir)
      .filter((f) => /\.(c|h|mjs)$/.test(f))
      .map((f) => fs.statSync(path.join(dir, f)).mtimeMs),
  );

function run(command, args) {
  return new Promise((done, failed) => {
    const p = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    p.stderr.on("data", (d) => (errors += d));
    p.on("error", failed);
    p.on("close", (code) =>
      code === 0 ? done() : failed(new Error(`${command}: ${errors}`)),
    );
  });
}

/** sdk/host.c with a runtime of these flags (`other`: sdk/scramble.mjs's): made when something of it is newer. */
async function host(name, other, flags) {
  const exe = path.join(OBJ, name);
  const changed = Math.max(
    newestOf("runtime/src"),
    newestOf("runtime/host"),
    newestOf("sdk"),
    newestOf(HERE),
    fs.statSync("tests/sdkcompat.mjs").mtimeMs,
  );
  if (fs.existsSync(exe) && fs.statSync(exe).mtimeMs > changed) return exe;
  const dir = path.join(OBJ, `${name}.o`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  let runtime = "runtime";
  let sdk = "sdk";
  if (other) {
    runtime = path.join(dir, "runtime");
    fs.cpSync("runtime/src", path.join(runtime, "src"), { recursive: true });
    fs.cpSync("runtime/host", path.join(runtime, "host"), { recursive: true });
    // (Beside it, as here: it includes the runtime's headers from there.)
    sdk = path.join(dir, "sdk");
    fs.cpSync("sdk", sdk, { recursive: true });
    scramble(path.join(runtime, "src"));
    flags = [...flags, "-DJSOS_SCRAMBLE"];
  }
  const src = path.join(runtime, "src");
  const c = [
    ...fs
      .readdirSync(src)
      .flatMap((f) => (/\.c$/.test(f) ? `${src}/${f}` : [])),
    path.join(runtime, "host/host.c"),
    path.join(sdk, "sdk.c"),
    path.join(HERE, "host.c"),
  ];
  const objects = c.map((f, i) =>
    path.join(dir, `${i}-${path.basename(f, ".c")}.o`),
  );
  const all =
    `-O1 -std=gnu11 -march=x86-64 -fno-pie -fno-omit-frame-pointer -fno-math-errno -ffp-contract=off -I ${src} -I ${sdk}`.split(
      " ",
    );
  let next = 0;
  const some = async () => {
    while (next < c.length) {
      const i = next++;
      await run("clang", [...all, ...flags, "-c", c[i], "-o", objects[i]]);
    }
  };
  await Promise.all(Array.from({ length: os.availableParallelism() }, some));
  await run("clang", ["-no-pie", "-s", "-fuse-ld=lld", "-o", exe, ...objects]);
  return exe;
}

/** Links the file for that program's kernel, with `names` of tsos:driver, and runs it there: what it printed. */
function runIn(exe, sys, names) {
  return new Promise((done, failed) => {
    const p = spawn(exe, [], { stdio: "pipe", timeout: 60000 });
    let out = "";
    let errors = "";
    let linked = false;
    p.stdin.on("error", () => {});
    p.stderr.on("data", (d) => (errors += d));
    p.stdout.on("data", (d) => {
      out += d;
      if (linked || !out.includes("\nend\n")) return;
      linked = true;
      const [first, rest] = [out.slice(0, out.indexOf("\nend\n")), 5];
      out = out.slice(first.length + rest);
      const told = new Map(
        first.split("\n").map((l) => {
          const [name, value, more] = l.split(" ");
          return [name, [Number(value), Number(more)]];
        }),
      );
      try {
        const [at, room] = told.get("at");
        const [tlsEnd, tlsRoom] = told.get("tls");
        const lib = linkDriver(sys, {
          at,
          room,
          tlsEnd,
          tlsRoom,
          tlsAlign: 64,
          find: (name) => {
            const s = name.startsWith("tsos_") ? told.get(name) : undefined;
            return s ? { value: s[0], tls: s[1] === 2 } : null;
          },
          names,
        });
        const { data, dataSize, size, offset } = lib.tls;
        p.stdin.write(
          BigInt64Array.from(
            [lib.size, lib.record, data, dataSize, size, offset].map(BigInt),
          ),
        );
        const image = new Uint8Array(lib.size);
        for (const s of lib.segments) image.set(s.bytes, s.address - at);
        p.stdin.end(image);
      } catch (e) {
        p.kill();
        failed(e);
      }
    });
    p.on("error", failed);
    p.on("close", (code, signal) =>
      done(code === 0 ? out : `${out}(${signal ?? code}) ${errors}`),
    );
  });
}

// ---------------------------------------------------------------- the SDK

/** A folder somewhere else with a driver's sources, and the SDK as npm would install it. */
function outside(name, files) {
  const dir = path.join(temporary, name);
  const modules = path.join(dir, "node_modules");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(modules);
  const link = (to, from) => fs.symlinkSync(path.resolve(from), to);
  link(path.join(modules, "typescript"), "node_modules/typescript");
  link(path.join(modules, "esbuild"), "node_modules/esbuild");
  link(path.join(modules, "oxc-parser"), "../jsc/node_modules/oxc-parser");
  const sdk = path.join(modules, "tsos-driver");
  fs.mkdirSync(sdk);
  const { files: its } = JSON.parse(
    fs.readFileSync(path.join(SDK, "package.json"), "utf8"),
  );
  for (const f of ["package.json", ...its].filter((f) =>
    fs.existsSync(path.join(SDK, f)),
  ))
    fs.cpSync(path.join(SDK, f), path.join(sdk, f), { recursive: true });
  for (const f of ["package.json", "tsconfig.json"])
    fs.copyFileSync(path.join(HERE, "language", f), path.join(dir, f));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  return dir;
}
const tsosDriver = (dir) =>
  spawnSync(
    process.execPath,
    [path.join(dir, "node_modules/tsos-driver/dist/cli.js"), "build"],
    { cwd: dir, encoding: "utf8" },
  );

/** The driver's package.json says it's made for interface n. */
function madeFor(dir, n) {
  const file = path.join(dir, "package.json");
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  json.tsos.interface = n;
  fs.writeFileSync(file, JSON.stringify(json));
}
/** sdk/language/, built by the SDK of today: where. */
function buildLanguage(version) {
  const of1 = builtinsText()
    .split("\n")
    .filter((l) => /^\d/.test(l) && Number.parseInt(l) <= version);
  const read = (f) =>
    fs.readFileSync(path.join(HERE, "language/src", f), "utf8");
  const dir = outside("language", {
    "src/main.ts": read("main.ts"),
    "src/missing.ts": read("missing.ts"),
    "src/builtins.ts": `export const BUILTINS = ${JSON.stringify(of1)};\n`,
  });
  madeFor(dir, version);
  const r = tsosDriver(dir);
  if (r.status !== 0)
    throw new Error(`tsos-driver build: ${r.stdout}${r.stderr}`);
  return dir;
}
/** One of the SDK's examples, the same. */
function buildExample(name, version) {
  const from = path.join(SDK, "examples", name);
  const dir = outside(name, {
    "src/main.ts": fs.readFileSync(path.join(from, "src/main.ts"), "utf8"),
  });
  fs.copyFileSync(
    path.join(from, "package.json"),
    path.join(dir, "package.json"),
  );
  madeFor(dir, version);
  const r = tsosDriver(dir);
  if (r.status !== 0) throw new Error(`${name}: ${r.stdout}${r.stderr}`);
  return dir;
}
/** What node says of the same code, as the SDK bundled it. */
async function inNode(dir, version) {
  let out = "";
  let driver = null;
  const module = {
    kernelInterface: version,
    log: (s) => (out += `${s}\n`),
    defineDriver: (d) => (driver = d),
  };
  const code = fs.readFileSync(path.join(dir, "dist/obj/run.cjs"), "utf8");
  vm.compileFunction(code, ["require", "module", "exports"])(
    () => module,
    { exports: {} },
    {},
  );
  await driver.start();
  return out;
}

/** That a file uses all of the interface. */
function usesAll(sys, version) {
  const r = spawnSync("llvm-nm", ["-u", "-j", sys], { encoding: "utf8" });
  if (r.status !== 0) throw r.error ?? new Error(r.stderr);
  const used = r.stdout.split("\n");
  const not = readAbi()
    .filter((l) => l.since <= version && !used.includes(`tsos_${l.name}`))
    .map((l) => l.name);
  checks++;
  if (not.length > 0) fail(`${sys} doesn't use ${not.join(", ")}`);
}

// ---------------------------------------------------------------- all of it

if (process.arch !== "x64") {
  console.log("drivers from outside are for x86-64: nothing to do here");
  process.exit(0);
}

if (command === "--freeze") {
  const n = Number(argument);
  const r = readRecord(n);
  if (r === null) throw new Error(`interface ${argument} isn't recorded`);
  if (difference(r.lines, interfaceNow(n)) !== "")
    throw new Error(`interface ${n} isn't what's recorded: --record first`);
  writeRecord(n, true);
  process.exit(0);
}

const made = spawnSync(process.execPath, [path.join(SDK, "build.mjs")], {
  encoding: "utf8",
});
if (made.status !== 0) throw new Error(`the SDK isn't built: ${made.stderr}`);

if (command === "--record") {
  for (let n = 1; n <= NEWEST; n++) {
    if (readRecord(n)?.frozen) continue;
    // (The sources are the newest one's.)
    if (n === NEWEST) {
      fs.mkdirSync(path.join(HERE, String(n)), { recursive: true });
      const to = (f) => path.join(HERE, String(n), f);
      for (const name of KEPT) {
        const dir =
          name === "language" ? buildLanguage(n) : buildExample(name, n);
        for (const f of [`${name}.sys`, `${name}.inf`])
          fs.copyFileSync(path.join(dir, "dist", f), to(f));
        if (name === "language")
          fs.writeFileSync(to("language.expected"), await inNode(dir, n));
      }
    }
    writeRecord(n, false);
  }
  process.exit(0);
}

recorded();
onlyGrows();
await ownModules();

const [today, scrambled, newer] = await Promise.all([
  host("today", false, [`-DINTERFACE=${NEWEST}`]),
  host("scrambled", true, [`-DINTERFACE=${NEWEST}`, "-DJSOS_GC_STRESS"]),
  host("newer", true, [`-DINTERFACE=${NEWEST + 1}`, "-DLATER"]),
]);
const NAMES = [[], ...readNames()];
const kept = (n, f) => fs.readFileSync(path.join(HERE, String(n), f));
const kernels = [
  ["today's kernel", today, NAMES],
  ["a kernel that keeps everything in another way", scrambled, NAMES],
  ["a kernel with a newer interface", newer, [...NAMES, LATER]],
];
for (let n = 1; n <= NEWEST; n++) {
  if (!fs.existsSync(path.join(HERE, String(n)))) {
    fail(`there's no driver of interface ${n}'s: --record makes sdk/${n}/`);
    continue;
  }
  usesAll(path.join(HERE, `${n}/language.sys`), n);
  for (const [what, exe, names] of kernels)
    same(
      `sdk/${n}/language.sys on ${what}`,
      await runIn(exe, kept(n, "language.sys"), names),
      kept(n, "language.expected").toString(),
    );
  checks++;
  if (!fs.readFileSync("src/hw/sdk/agent.ts", "utf8").includes(`interface${n}`))
    fail(`src/hw/sdk/agent.ts has no interface ${n}`);
}

const again = buildLanguage(NEWEST);
const built = fs.readFileSync(path.join(again, "dist/language.sys"));
const said = await inNode(again, NEWEST);
for (const [what, exe, names] of kernels.slice(0, 2))
  same(`language, built now, on ${what}`, await runIn(exe, built, names), said);

const sys = kept(1, "language.sys");
// What this kernel can't have. (loadertest.mjs has files that are damaged.)
const linkHere = (file, without = "") =>
  linkDriver(file, {
    at: 1 << 30,
    room: 1 << 24,
    tlsEnd: -4096,
    tlsRoom: 1 << 20,
    tlsAlign: 64,
    find: (name) =>
      name === without
        ? null
        : { value: 4096, tls: /_(stack_limit|math_pristine)$/.test(name) },
    names: NAMES,
  });
/** language.sys with `to` in the place of `from`, which is there once. */
const changed = (from, to) => {
  const at = sys.indexOf(from);
  if (at < 0 || sys.indexOf(from, at + 1) >= 0)
    throw new Error(`language.sys has no ${from}, or more than one`);
  const out = Buffer.from(sys);
  Buffer.from(to).copy(out, at);
  return out;
};
/** What struct tsos_driver_file starts with, of interface n. */
const record = (n) =>
  Buffer.concat([
    Buffer.from("TSOSDRV\0"),
    Buffer.from(Uint32Array.of(40, 1, n).buffer),
  ]);
refused(
  "a driver that's made for the next interface",
  `needs driver interface ${NEWEST + 1}; this kernel has ${NEWEST}`,
  () => linkHere(changed(record(1), record(NEWEST + 1))),
);
refused(
  "one that calls what isn't there",
  "needs tsos_yield, which this kernel hasn't",
  () => linkHere(sys, "tsos_yield"),
);
refused(
  "one that imports what isn't there",
  "imports kernelInternals, which driver interface 1 hasn't",
  () => linkHere(changed("kernelInterface\0", "kernelInternals\0")),
);
const inf = parseInf(kept(1, "language.inf"));
same("language.inf's interface", String(inf.interface), "1");
for (let n = 1; n <= NEWEST; n++)
  for (const name of KEPT) {
    const { drivers } = parseInf(kept(n, `${name}.inf`));
    same(
      `${name}.inf's Sha256`,
      drivers[0].sha256,
      sha256(kept(n, `${name}.sys`)),
    );
  }

// What the build refuses.
/** A driver with these sources is refused, with each of these messages (none: it's built). */
function builds(name, files, messages, interface_ = 1) {
  const dir = outside(name, files);
  madeFor(dir, interface_);
  const r = tsosDriver(dir);
  const text = `${r.stdout}${r.stderr}`;
  checks++;
  if ((r.status === 0) !== (messages.length === 0))
    fail(`${name}: the build ends with ${r.status}:\n${text}`);
  const left = fs.existsSync(path.join(dir, "dist"))
    ? fs.readdirSync(path.join(dir, "dist"))
    : [];
  if (messages.length > 0 && left.some((f) => /\.(sys|inf)$/.test(f)))
    fail(`${name}: refused, and there's ${left.join(", ")}`);
  for (const m of messages) {
    checks++;
    if (typeof m === "string" ? !text.includes(m) : !m.test(text))
      fail(`${name}: no "${m}" in:\n${text}`);
  }
}
const driver = (
  more,
  start = "",
) => `import { defineDriver } from "tsos:driver";
${more}
defineDriver({
  name: "wrong", title: "Wrong", manufacturer: "Nobody", class: "System",
  matches: [{ vendor: 1, device: 2 }],
  start: () => { ${start} return {}; },
});
`;
const NO_PART =
  "is no part of driver interface 1: a driver has ECMAScript's built-ins and tsos:driver";
builds(
  "what isn't promised",
  {
    "src/main.ts": driver(
      `import { size } from "package";
declare const performance: { now(): number };
declare global { var crypto: { randomUUID(): string } }`,
      `performance.now();
    new Proxy({}, {});
    globalThis.crypto.randomUUID();
    size.toPrecision(3);`,
    ),
    "node_modules/package/package.json":
      '{ "main": "index.js", "types": "index.d.ts" }',
    "node_modules/package/index.d.ts": "export const size: number;",
    "node_modules/package/index.js": `const env = process.env;
const text = typeof TextEncoder === "undefined" ? null : new TextEncoder();
export const size = env.SIZE.localeCompare("") + (text ? 1 : 0);`,
  },
  [
    `src/main.ts:8:18: error: performance ${NO_PART}`,
    "src/main.ts:9:9: error: driver interface 1 has no Proxy",
    `src/main.ts:10:5: error: crypto ${NO_PART}`,
    "src/main.ts:11:10: error: driver interface 1 has no toPrecision()",
    `node_modules/package/index.js:1:13: error: process ${NO_PART}`,
  ],
);
builds(
  "what's the kernel's or Node's",
  {
    "src/main.ts": driver(
      `import { print } from "jsos:intrinsics";
import { addNic } from "@/net/nic";
import { readFileSync } from "node:fs";
import { dmaAlloc } from "tsos:driver";`,
      "print(addNic, readFileSync, dmaAlloc);",
    ),
  },
  // (A line each: 2 to 5.)
  [2, 3, 4, 5].map((line) => new RegExp(`^src/main\\.ts[(:]${line}[,:]`, "m")),
);
builds(
  "what a package has of the kernel or Node",
  {
    "src/main.ts": driver('import { a } from "package";', "a();"),
    "node_modules/package/package.json":
      '{ "main": "index.js", "types": "index.d.ts" }',
    "node_modules/package/index.d.ts": "export function a(): void;",
    "node_modules/package/index.js": `import { print } from "jsos:intrinsics";
import { readFileSync } from "node:fs";
export const a = () => print(readFileSync("a"));`,
  },
  ['"jsos:intrinsics"', '"node:fs"'],
);
builds(
  "a later interface",
  { "src/main.ts": driver("") },
  [`up to ${NEWEST}, not ${NEWEST + 1}`],
  NEWEST + 1,
);
builds(
  "what's looked for before it's used",
  {
    "src/main.ts": driver('import { a } from "package";', "a();"),
    "node_modules/package/package.json":
      '{ "main": "index.js", "types": "index.d.ts" }',
    "node_modules/package/index.d.ts": "export function a(): unknown;",
    "node_modules/package/index.js": `const now = typeof performance === "object" ? () => performance.now() : Date.now;
const env = globalThis.process?.env ?? {};
export const a = () => [now(), env.DEBUG, setTimeout(a, 1), "b".localeCompare("a")];`,
  },
  [],
);

console.log(`${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
