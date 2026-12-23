// A disk image of TypeScriptOS (what the repository's make gives:
// tsos-x86_64.hdd): its first partition, at 1 MiB, is the boot partition, a FAT
// one, whose /drivers has the system's drivers, and /drivers/other those from
// outside. mtools puts files there.
import fs from "node:fs";
import path from "node:path";
import { BuildError, run } from "./tools.ts";

const DRIVERS = "::/drivers";
const OTHER = `${DRIVERS}/other`;

/** The image that's meant: --image's, or TSOS_IMAGE's. */
export function imageOf(option: string | undefined): string {
  const image = option ?? process.env.TSOS_IMAGE;
  if (!image)
    throw new BuildError(
      "error: which image? --image FILE, or TSOS_IMAGE, is a disk image of TypeScriptOS (tsos-x86_64.hdd)",
    );
  if (!fs.existsSync(image))
    throw new BuildError(`error: there's no image ${image}`);
  return path.resolve(image);
}

/** Puts a driver's two files among the image's drivers from outside. The system's own aren't touched. */
export function putInto(
  image: string,
  d: { name: string; sys: string; inf: string },
): void {
  const at = ["-i", `${image}@@1M`];
  const cwd = path.dirname(d.sys);
  const what = "putting the driver into the image";
  let drivers: string;
  try {
    drivers = run("mdir", ["-b", ...at, DRIVERS], what, cwd);
  } catch (e) {
    if (!(e instanceof BuildError) || e.message.includes("isn't installed"))
      throw e;
    throw new BuildError(
      `error: ${image} has no boot partition with /drivers at 1 MiB: it isn't an image of TypeScriptOS, or of one that has no drivers as files yet\n${e.message}`,
    );
  }
  let there = "";
  if (/^::\/drivers\/other\/\s*$/im.test(drivers))
    there = run("mdir", ["-b", ...at, OTHER], what, cwd);
  else run("mmd", [...at, OTHER], what, cwd);
  // Two drivers of one name can't be told apart.
  for (const inf of there.split(/\r?\n/).filter((f) => /\.inf$/i.test(f))) {
    const text = run("mtype", [...at, inf], what, cwd);
    const file = path.basename(inf, path.extname(inf)).toLowerCase();
    const names = [...text.matchAll(/^\s*Driver\s*=\s*"?([^\s";]+)/gim)];
    if (
      file !== d.name &&
      names.some(([, name]) => name.toLowerCase() === d.name)
    )
      throw new BuildError(
        `error: ${path.basename(inf)} has a driver called ${d.name} already: give yours another name`,
      );
  }
  run("mcopy", ["-o", ...at, d.sys, d.inf, `${OTHER}/`], what, cwd);
}
