// Whether a kernel with some driver interface would take a driver's two files:
// asked of the kernel's own code that reads them.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { linkDriver } from "../../../kernel/src/loader/elf.ts";
import type { LinkedDriver } from "../../../kernel/src/loader/elf.ts";
import { parseInf } from "../../../kernel/src/loader/inf.ts";
import type { Inf } from "../../../kernel/src/loader/inf.ts";
import { NAMES, NEWEST } from "../../../kernel/src/loader/sdk-names.ts";
import { BuildError } from "./tools.ts";

/** This package's folder. */
export const SDK = path.join(import.meta.dirname, "..");

/** The symbols a kernel with that interface has, and whether they're thread-local. */
function symbols(version: number): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const text = fs.readFileSync(path.join(SDK, "abi.txt"), "utf8");
  for (const line of text.split("\n")) {
    const m = /^(\d+) (=|own|tls) .*?(\w+)(?:\(.*)?$/.exec(line);
    if (m !== null && Number(m[1]) <= version)
      out.set(`tsos_${m[3]}`, m[2] === "tls");
  }
  return out;
}

/** Links a .sys as the kernel does, somewhere. */
export function link(sys: Uint8Array, version = NEWEST): LinkedDriver {
  const abi = symbols(version);
  return linkDriver(sys, {
    at: -0x40000000,
    room: 64 << 20,
    tlsEnd: -0x100000,
    tlsRoom: 16 << 20,
    tlsAlign: 64,
    find: (name) => {
      const tls = abi.get(name);
      return tls === undefined
        ? null
        : { value: tls ? -0x1000 : -0x7ff00000, tls };
    },
    names: NAMES,
  });
}

/** Checks both files as a kernel does that has the interface they're made for: what the .inf says. */
export function checkFiles(
  sysName: string,
  sys: Uint8Array,
  infName: string,
  inf: Uint8Array,
): Inf {
  const attempt = <T>(name: string, f: () => T): T => {
    try {
      return f();
    } catch (e) {
      throw new BuildError(`${name}: error: ${(e as Error).message}`);
    }
  };
  const read = attempt(infName, () => parseInf(inf));
  const { interface: version, drivers } = read;
  if (version === null)
    throw new BuildError(
      `${infName}: error: it's of a driver for one kernel, not made with this SDK`,
    );
  if (version > NEWEST)
    throw new BuildError(
      `${infName}: error: it's for driver interface ${version}; this SDK knows ${NEWEST}`,
    );
  const d = drivers.find((x) => x.file === path.basename(sysName));
  if (d === undefined)
    throw new BuildError(
      `${infName}: error: it's for ${drivers.map((x) => x.file).join(", ")}, not ${path.basename(sysName)}`,
    );
  const lib = attempt(sysName, () => link(sys, version));
  if (lib.interface !== version)
    throw new BuildError(
      `${sysName}: error: made for driver interface ${lib.interface}, not ${version}, as its .inf says`,
    );
  if (createHash("sha256").update(sys).digest("hex") !== d.sha256)
    throw new BuildError(
      `${sysName}: error: it isn't what its .inf's Sha256 says`,
    );
  return read;
}

/** Checks FILE.inf and the .sys files it names, next to it: a line for each. */
export function checkInf(file: string): string[] {
  const read = (name: string): Uint8Array => {
    try {
      return fs.readFileSync(name);
    } catch (e) {
      throw new BuildError(`error: ${(e as Error).message}`);
    }
  };
  const inf = read(file);
  let drivers;
  try {
    drivers = parseInf(inf).drivers;
  } catch (e) {
    throw new BuildError(`${file}: error: ${(e as Error).message}`);
  }
  return drivers.map((d) => {
    const name = path.join(path.dirname(file), d.file);
    const { interface: n, provider } = checkFiles(name, read(name), file, inf);
    const ids = d.models.flatMap((m) => m.ids);
    return `${name}: right, for driver interface ${n} and later; ${d.name}, by ${provider}, for ${ids.join(", ")}`;
  });
}
