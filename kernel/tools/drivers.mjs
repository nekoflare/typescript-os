// The drivers libraries.json lists: which are files (/boot/drivers), and
// what each says of itself, for the build's other tools.
//
//   {
//     "files": ["x86_64"],              the architectures where they're files;
//                                       elsewhere they're in the kernel
//     "drivers": {
//       "e1000": {},                    ../drivers/e1000/, whose main.ts is the
//                                       entry of its agent
//       "x": { "arch": ["x86_64"] }     one there's only for some architectures
//     }
//   }
//
// The kernel's own list of those that are in it (src/drivers/builtin.ts, and
// builtin-usb.ts for USB devices') is made here, of what their entries give
// serveDrivers: agent 0 has their names and matches, and none of their code.
import esbuild from "esbuild";
import fs from "fs";
import path from "path";
import { bundleOptions, kernelDir } from "./bundle.mjs";

/** `arch`'s: each one's name, its entry's path without .js from what tsc made of the repository, and whether it's a file. */
export function listedDrivers(arch) {
  const { files, drivers } = JSON.parse(
    fs.readFileSync("libraries.json", "utf8"),
  );
  return Object.entries(drivers)
    .filter(([, d]) => d.arch === undefined || d.arch.includes(arch))
    .map(([name]) => ({
      name,
      main: `drivers/${name}/main`,
      file: files.includes(arch),
    }));
}

/**
 * The drivers an entry serves (hw/device.ts's Driver): it's run here, with
 * intrinsics that do nothing.
 */
export async function servedBy(main, js, arch) {
  const agent = path.resolve(kernelDir(js), "hw/driver-agent.js");
  const stubs = {
    name: "stubs",
    setup(build) {
      build.onLoad({ filter: /hw\/driver-agent\.js$/ }, (args) =>
        args.path === agent
          ? {
              contents:
                "export const serveDrivers = (d) => served.push(...d);" +
                "export const bootScreen = () => null;",
              loader: "js",
            }
          : undefined,
      );
    },
  };
  const { outputFiles } = await esbuild.build({
    ...bundleOptions(js, arch, "null"),
    entryPoints: [path.resolve(js, `${main}.js`)],
    write: false,
    // (Imports of what's external are calls of `require` then.)
    format: "cjs",
    inject: [],
    plugins: [stubs],
  });
  const served = [];
  const intrinsics = new Proxy({}, { get: () => () => 0 });
  const run = new Function("require", "module", "served", outputFiles[0].text);
  run(() => intrinsics, { exports: {} }, served);
  if (!served.length) throw new Error(`${main}: serves no drivers`);
  return served;
}

/** Whether they're of USB devices, which only the USB controllers' agent finds: they join it. */
export function areUsb(drivers) {
  const usb = drivers.flatMap((d) => d.matches).map((m) => "usb" in m);
  if (usb.includes(true) && usb.includes(false))
    throw new Error("its drivers match USB's devices and others");
  return usb.includes(true);
}

/**
 * What builtin.js and builtin-usb.js (what tsc made of src/drivers/'s) are
 * for `arch`, by their paths: the drivers that aren't files there.
 */
export async function builtInModules(js, arch) {
  const dir = path.join(kernelDir(js), "drivers");
  const from = (main) => `./${path.relative(dir, path.join(js, `${main}.js`))}`;
  const own = [];
  const usb = [];
  for (const d of listedDrivers(arch)) {
    if (d.file) continue;
    const drivers = await servedBy(d.main, js, arch);
    if (areUsb(drivers)) {
      usb.push(`import ${JSON.stringify(from(d.main))};\n`);
      continue;
    }
    const what = drivers.map(({ name, matches }) => ({ name, matches }));
    own.push(`  {
    name: ${JSON.stringify(d.name)},
    spawn: () => new Worker(new URL(${JSON.stringify(from(d.main))}, import.meta.url), { name: ${JSON.stringify(d.name)}, driver: true }),
    drivers: ${JSON.stringify(what)},
  },
`);
  }
  return new Map([
    [
      path.join(dir, "builtin.js"),
      `import { Worker } from "../globals.js";\nexport const builtIn = [\n${own.join("")}];\n`,
    ],
    [path.join(dir, "builtin-usb.js"), usb.join("") || "export {};\n"],
  ]);
}
