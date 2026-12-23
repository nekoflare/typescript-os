#!/usr/bin/env node
// tsos-driver: makes drivers for TypeScriptOS (USAGE).
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { build, readProject } from "./build.ts";
import type { Project } from "./build.ts";
import { checkInf } from "./check.ts";
import { imageOf, putInto } from "./image.ts";
import { newDriver, templates } from "./new.ts";
import { symbolize } from "./symbolize.ts";
import { BuildError } from "./tools.ts";
import { tryDriver } from "./try.ts";

const USAGE = `tsos-driver: makes drivers for TypeScriptOS

  tsos-driver new NAME [--template ${templates().join("|")}]
      a folder NAME with a driver that works, to begin with (edu)
  tsos-driver build
      this folder's driver: dist/NAME.sys and dist/NAME.inf
  tsos-driver try [--image FILE] [--headless [--timeout S] [--stay S]] [-- QEMU's arguments]
      builds it, and starts a copy of the image in QEMU with it. --headless:
      without a window, until the driver has started (and S seconds more), or
      failed, or hasn't started after S seconds (60)
  tsos-driver install [--image FILE]
      builds it, and puts it into the image itself
  tsos-driver check [FILE.inf...]
      whether a kernel would take these drivers (dist/*.inf)
  tsos-driver symbolize [LOG]
      a system's log (standard input) with the driver's lines for its addresses

  -C DIR       the driver's folder, if it isn't the current one
  TSOS_IMAGE   the image, without --image
  TSOS_CLANG, TSOS_LLD, TSOS_SYMBOLIZER, TSOS_QEMU   other programs than clang,
               ld.lld, llvm-symbolizer and qemu-system-x86_64`;

class UsageError extends Error {}

const OPTIONS = {
  C: { type: "string", short: "C" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
  template: { type: "string" },
  image: { type: "string" },
  headless: { type: "boolean" },
  timeout: { type: "string" },
  stay: { type: "string" },
} as const;
type Option = keyof typeof OPTIONS;
/** The options each command has, and how many arguments. */
const COMMANDS: Record<string, { options: Option[]; most: number }> = {
  new: { options: ["template"], most: 1 },
  build: { options: [], most: 0 },
  try: { options: ["image", "headless", "timeout", "stay"], most: 0 },
  install: { options: ["image"], most: 0 },
  check: { options: [], most: Infinity },
  symbolize: { options: [], most: 1 },
};

function seconds(name: Option, given: string | undefined, otherwise: number) {
  const n = given === undefined ? otherwise : Number(given);
  if (!(n >= 0 && n <= 86400) || given === "")
    throw new UsageError(`--${name} is a number of seconds, not ${given}`);
  return n;
}

/** Builds it, and says so. */
async function built(p: Project): ReturnType<typeof build> {
  const d = await build(p);
  const size = Math.ceil(fs.statSync(d.sys).size / 1024);
  console.log(`${d.name}.sys: ${size} KB, driver interface ${p.interface}`);
  return d;
}

async function main(argv: string[]): Promise<number> {
  // (What's after -- is QEMU's.)
  const end = argv.includes("--") ? argv.indexOf("--") : argv.length;
  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(0, end),
      options: OPTIONS,
      allowPositionals: true,
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const { values: o, positionals } = parsed;
  const [name, ...args] = positionals;
  if (o.help || name === "help") {
    console.log(USAGE);
    return 0;
  }
  if (o.version) {
    const file = path.join(import.meta.dirname, "../package.json");
    const json = JSON.parse(fs.readFileSync(file, "utf8")) as {
      version: string;
    };
    console.log(json.version);
    return 0;
  }
  if (name === undefined) {
    console.error(USAGE);
    return 2;
  }
  if (!Object.hasOwn(COMMANDS, name))
    throw new UsageError(`there's no command ${name}`);
  const command = COMMANDS[name];
  for (const k of Object.keys(o) as Option[])
    if (k !== "C" && !command.options.includes(k))
      throw new UsageError(`${name} has no --${k}`);
  if (args.length > command.most)
    throw new UsageError(`${name}: what's ${args[command.most]}?`);
  if (end < argv.length && name !== "try")
    throw new UsageError(`${name} doesn't run QEMU`);
  const dir = path.resolve(o.C ?? ".");

  switch (name) {
    case "new": {
      if (args.length === 0) throw new UsageError("new: what's it called?");
      newDriver(dir, args[0], o.template ?? "edu");
      const cd = path.relative(".", path.join(dir, args[0]));
      console.log(`${cd}/src/main.ts is the driver. Next:

  cd ${cd}
  npm install
  npm run build
  npm run try -- --image tsos-x86_64.hdd`);
      return 0;
    }
    case "build":
      await built(readProject(dir));
      return 0;
    case "try": {
      const image = imageOf(o.image);
      if (!o.headless && (o.timeout ?? o.stay) !== undefined)
        throw new UsageError("--timeout and --stay go with --headless");
      const options = {
        image,
        headless: o.headless === true,
        timeout: seconds("timeout", o.timeout, 60),
        stay: seconds("stay", o.stay, 0),
        args: argv.slice(end + 1),
      };
      const p = readProject(dir);
      return tryDriver(p, await built(p), options);
    }
    case "install": {
      const image = imageOf(o.image);
      const d = await built(readProject(dir));
      putInto(image, d);
      console.log(`${d.name}.sys and ${d.name}.inf are in ${image}`);
      return 0;
    }
    case "check": {
      const dist = path.join(dir, "dist");
      const files =
        args.length > 0
          ? args.map((a) => path.resolve(a))
          : fs.existsSync(dist)
            ? fs
                .readdirSync(dist)
                .filter((f) => f.endsWith(".inf"))
                .map((f) => path.join(dist, f))
            : [];
      if (files.length === 0)
        throw new BuildError(`error: there's no .inf in ${dist}`);
      let wrong = 0;
      for (const f of files) {
        try {
          console.log(checkInf(path.relative(".", f)).join("\n"));
        } catch (e) {
          if (!(e instanceof BuildError)) throw e;
          console.error(e.message);
          wrong = 1;
        }
      }
      return wrong;
    }
    default: {
      let log: string;
      try {
        log = fs.readFileSync(args[0] ?? 0, "utf8");
      } catch (e) {
        throw new BuildError(`error: ${(e as Error).message}`);
      }
      process.stdout.write(symbolize(log, dir));
      return 0;
    }
  }
}

// (What the driver's top level left behind, which build() runs.)
process.on("unhandledRejection", (e) => {
  console.error(`error: the driver's top level threw: ${String(e)}`);
  process.exit(1);
});
try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  if (e instanceof UsageError)
    console.error(`tsos-driver: ${e.message} (tsos-driver help)`);
  else if (e instanceof BuildError) console.error(e.message);
  else throw e;
  process.exitCode = e instanceof UsageError ? 2 : 1;
}
