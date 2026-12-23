// tsos-driver build: a driver's folder made into its two files,
// dist/NAME.sys and dist/NAME.inf, which go into /boot/drivers/other of any kernel
// that has the driver interface it's made for, or a later one.
//
//   src/main.ts --tsc: its types--
//               --esbuild--> one module, which imports only tsos:driver
//               --jsosc--> C --Clang, LLD--> NAME.sys (NAME.sys.debug: with
//                                            debug information)
//               --run here, with a tsos:driver that does nothing--> NAME.inf
//
// Then the two are checked by the kernel's own code that reads them.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import vm from "node:vm";
import type { BuildFailure } from "esbuild";
import type { Driver, UsbDriver } from "tsos:driver";
import { Locator, parseSourceMap } from "../../../compiler/src/debug.ts";
import { defined } from "../../../kernel/src/hw/sdk/definition.ts";
import { NAMES, NEWEST } from "../../../kernel/src/loader/sdk-names.ts";
import { SDK, checkFiles } from "./check.ts";
import { infOf } from "./inf.ts";
import { unpromised } from "./promised.ts";
import { BuildError, run, tool } from "./tools.ts";

const require = createRequire(import.meta.url);

export type Project = {
  dir: string;
  interface: number;
  provider: string;
  version: string;
  /** QEMU's arguments for the device it's tried with. */
  qemu: string[];
};

export function readProject(dir: string): Project {
  const file = path.join(dir, "package.json");
  let json: {
    version?: unknown;
    tsos?: { interface?: unknown; provider?: unknown; qemu?: unknown };
  };
  try {
    json = JSON.parse(fs.readFileSync(file, "utf8")) as typeof json;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      throw new BuildError(
        `error: there's no package.json in ${dir}: tsos-driver new NAME makes a driver's folder`,
      );
    throw new BuildError(`${file}: error: ${(e as Error).message}`);
  }
  const { interface: n, provider, qemu = [] } = json.tsos ?? {};
  if (!Number.isInteger(n) || (n as number) < 1)
    throw new BuildError(
      `${file}: error: "tsos" says no driver interface: { "interface": ${NEWEST}, "provider": "..." }`,
    );
  if ((n as number) > NEWEST)
    throw new BuildError(
      `${file}: error: this SDK has driver interfaces up to ${NEWEST}, not ${String(n)}`,
    );
  if (typeof provider !== "string")
    throw new BuildError(
      `${file}: error: "tsos" has no "provider": whose driver it is`,
    );
  if (!Array.isArray(qemu) || !qemu.every((a) => typeof a === "string"))
    throw new BuildError(
      `${file}: error: "qemu" in "tsos" is a list of QEMU's arguments: ["-device", "edu"]`,
    );
  return {
    dir,
    interface: n as number,
    provider,
    version: typeof json.version === "string" ? json.version : "0.0.0",
    qemu: qemu as string[],
  };
}

/** tsc's errors as everybody else's here: "src/main.ts:2:7: error: ...". */
const asErrors = (tsc: string): string =>
  tsc
    .replace(/^(.+?)\((\d+),(\d+)\): error (TS\d+: )/gm, "$1:$2:$3: error: $4")
    // (What it says of @types/node is no help here.)
    .replace(
      /(error: TS(?:2580|2591): Cannot find name '[^']*'\.).*/g,
      "$1 It's Node's, and a driver has nothing of Node's.",
    );

const ofNode = (text: string): string =>
  isBuiltin(/^Could not resolve "(.*)"$/.exec(text)?.[1] ?? "")
    ? ": it's Node's, and a driver has nothing of Node's"
    : "";

/** Where the driver's code threw that was run here, if the stack says: "src/main.ts:2:7: ". */
function whereIn(dir: string, file: string, e: unknown): string {
  if (!(e instanceof Error) || e.stack === undefined) return "";
  const at = e.stack
    .split("\n")
    .find((l) => l.includes(`${file}:`))
    ?.match(/:(\d+):(\d+)\)?$/);
  if (!at) return "";
  const text = fs.readFileSync(file, "utf8");
  const map = parseSourceMap(fs.readFileSync(`${file}.map`, "utf8"));
  const files = map.sources.map((_, i) => i);
  let offset = Number(at[2]) - 1;
  for (const line of text.split("\n").slice(0, Number(at[1]) - 1))
    offset += line.length + 1;
  const loc = Locator.mapped(text, map, files).locate(offset);
  if (loc === null) return "";
  const source = path.resolve(path.dirname(file), map.sources[loc.file]);
  return `${path.relative(dir, source)}:${loc.line}:${loc.col}: `;
}

const notInstalled = (name: string): BuildError =>
  new BuildError(`error: ${name} isn't installed: run npm install`);

/** The package's module as text: `cjs` for running it here. */
async function bundle(
  p: Project,
  format: "esm" | "cjs",
  outfile: string,
): Promise<void> {
  // (Here, as the commands that build nothing work without it.)
  const { build } = await import("esbuild").catch(() => {
    throw notInstalled("esbuild");
  });
  try {
    await build({
      absWorkingDir: p.dir,
      entryPoints: ["src/main.ts"],
      outfile,
      bundle: true,
      format,
      platform: "neutral",
      mainFields: ["module", "main"],
      target: "es2022",
      // jsosc has none for a driver (the first two), or none yet.
      supported: {
        "async-generator": false,
        "for-await": false,
        "class-static-blocks": false,
      },
      external: ["tsos:driver"],
      inject: [path.join(SDK, "dist/globals.js")],
      define: { "process.env.NODE_ENV": '"production"' },
      sourcemap: true,
      sourcesContent: false,
      charset: "utf8",
      logLevel: "silent",
    });
  } catch (e) {
    const { errors } = e as BuildFailure;
    if (errors === undefined) throw e;
    throw new BuildError(
      errors
        .map((m) =>
          m.location
            ? `${m.location.file}:${m.location.line}:${m.location.column + 1}: error: ${m.text}${ofNode(m.text)}`
            : `error: ${m.text}`,
        )
        .join("\n"),
    );
  }
}

/** What a driver gives defineDriver or defineUsbDriver, and which. */
export type Defined =
  | ({ bus: "PCI" } & Omit<Driver, "start">)
  | ({ bus: "USB" } & Omit<UsbDriver, "start">);

/** What the driver defines: it's run here, up to the end of its top level. */
function definition(dir: string, file: string, version: number): Defined {
  let driver: Defined | null = null;
  const define = (d: Defined): void => {
    if (driver !== null) throw new Error("the driver is defined already");
    driver = d;
  };
  const nothing = (name: string) => (): never => {
    throw new Error(`${name}: not at the top level, before start is called`);
  };
  const module = Object.fromEntries(
    NAMES[version].map((n) => [n, nothing(n)]),
  ) as Record<string, unknown>;
  Object.assign(module, {
    kernelInterface: version,
    log: () => {},
    now: () => 0,
    barrier: () => {},
    defineDriver: (d: Driver) => {
      defined("defineDriver", d);
      define({ ...d, bus: "PCI" });
    },
    defineUsbDriver: (d: UsbDriver) => {
      defined("defineUsbDriver", d);
      define({ ...d, bus: "USB" });
    },
  });
  try {
    const run = vm.compileFunction(
      fs.readFileSync(file, "utf8"),
      ["require", "module", "exports"],
      { filename: file },
    ) as (...args: unknown[]) => void;
    run(() => module, { exports: {} }, {});
  } catch (e) {
    throw new BuildError(
      `${whereIn(dir, file, e)}error: the driver's top level threw: ${String(e)}`,
    );
  }
  if (driver === null)
    throw new BuildError(
      "error: the driver calls neither defineDriver nor defineUsbDriver",
    );
  return driver as Defined;
}

/**
 * The C with every line of it said to be of the TypeScript it's for. jsosc says
 * it once, where it changes, and C would count on from there. (Paths are from
 * the driver's folder: where that is isn't to be in what's made of it.)
 */
function withLines(c: string, dir: string): string {
  const out: string[] = [];
  let line = "";
  let at = 0; // where the function began
  for (const text of c.split("\n")) {
    if (text.startsWith("#line ")) {
      const first = line === "";
      const m = /^#line (\d+) "(.*)"$/.exec(text)!;
      const file = path.relative(dir, m[2]).replace(/^(\.\.\/)+/, "");
      line = `#line ${m[1]} "${file}"`;
      if (first && at > 0) out.splice(at, 0, line);
      continue;
    }
    if (/^static .*\{$/.test(text)) {
      line = "";
      at = out.length;
    }
    if (line !== "") out.push(line);
    out.push(text);
  }
  return out.join("\n");
}

/** Builds it: the driver's name, and its files. */
export async function build(
  p: Project,
): Promise<{ name: string; sys: string; inf: string }> {
  const out = path.join(p.dir, "dist");
  const obj = path.join(out, "obj");
  if (!fs.existsSync(path.join(p.dir, "src/main.ts")))
    throw new BuildError(`error: there's no src/main.ts in ${p.dir}`);
  fs.mkdirSync(obj, { recursive: true });
  const at = (name: string): string => path.join(obj, name);

  let tsc: string;
  try {
    const typescript = require.resolve("typescript/package.json");
    tsc = path.join(path.dirname(typescript), "bin/tsc");
  } catch {
    throw notInstalled("typescript");
  }
  try {
    run(
      process.execPath,
      [tsc, "-p", p.dir, "--noEmit", "--pretty", "false"],
      "checking its types",
      p.dir,
    );
  } catch (e) {
    throw new BuildError(asErrors((e as Error).message));
  }

  await bundle(p, "esm", at("driver.js"));
  const builtins = fs.readFileSync(path.join(SDK, "api/builtins.txt"), "utf8");
  const wrong = unpromised(at("driver.js"), p.dir, builtins, p.interface);
  if (wrong.length > 0) throw new BuildError(wrong.join("\n"));
  run(
    process.execPath,
    [
      path.join(import.meta.dirname, "jsosc.js"),
      "--sdk",
      "-g",
      at("driver.js"),
      "-o",
      at("driver.c"),
    ],
    "compiling",
    p.dir,
  );

  fs.writeFileSync(
    at("driver.c"),
    withLines(fs.readFileSync(at("driver.c"), "utf8"), p.dir),
  );

  await bundle(p, "cjs", at("run.cjs"));
  const driver = definition(p.dir, at("run.cjs"), p.interface);

  const c = path.join(SDK, "c");
  const flags = [
    `@${path.join(c, "cflags.txt")}`,
    `-DTSOS_INTERFACE=${p.interface}`,
    "-I",
    c,
    "-fdebug-compilation-dir=.",
    `-ffile-prefix-map=${obj}/=dist/obj/`,
    `-ffile-prefix-map=${c}/=tsos-driver/`,
  ];
  const clang = tool.clang();
  const lld = tool.lld();
  run(
    clang,
    [...flags, "-c", at("driver.c"), "-o", at("driver.o")],
    "compiling the C",
    obj,
  );
  run(
    clang,
    [...flags, "-c", path.join(c, "support.c"), "-o", at("support.o")],
    "compiling the C",
    obj,
  );
  const { name } = driver;
  const objects = [at("driver.o"), at("support.o")];
  run(lld, ["-r", ...objects, "-o", at("debug")], "linking", obj);
  run(
    lld,
    ["-r", "-T", path.join(c, "driver.lds"), ...objects, "-o", at("sys")],
    "linking",
    obj,
  );

  const bytes = fs.readFileSync(at("sys"));
  let inf: string;
  try {
    inf = infOf({
      driver,
      provider: p.provider,
      version: p.version,
      interface: p.interface,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  } catch (e) {
    throw new BuildError(`error: ${(e as Error).message}`);
  }
  const sys = path.join(out, `${name}.sys`);
  const infFile = path.join(out, `${name}.inf`);
  checkFiles(
    `${name}.sys`,
    bytes,
    `${name}.inf`,
    new TextEncoder().encode(inf),
  );
  // (Only what's right gets there, all of it at once.)
  fs.renameSync(at("debug"), `${sys}.debug`);
  fs.renameSync(at("sys"), sys);
  fs.writeFileSync(infFile, inf);
  return { name, sys, inf: infFile };
}
