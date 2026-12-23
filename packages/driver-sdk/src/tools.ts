// What the commands have in common: what goes wrong for people to read, and
// other programs being run.
import { spawnSync } from "node:child_process";

/** What went wrong, for people: no stack. */
export class BuildError extends Error {}

/** Clang's and LLVM's programs, and QEMU: others by the environment, as `clang-21`. */
export const tool = {
  clang: () => process.env.TSOS_CLANG || "clang",
  lld: () => process.env.TSOS_LLD || "ld.lld",
  symbolizer: () => process.env.TSOS_SYMBOLIZER || "llvm-symbolizer",
  qemu: () => process.env.TSOS_QEMU || "qemu-system-x86_64",
};

const PACKAGES: [RegExp, string][] = [
  [
    /clang|lld|llvm/,
    "Clang and LLD, of LLVM; TSOS_CLANG and TSOS_LLD say which",
  ],
  [/^m\w+$/, "the package mtools has it"],
  [/qemu/, "TSOS_QEMU says which"],
];

/** Why a program couldn't be started. */
export function whyNot(command: string, what: string, e: Error): BuildError {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT")
    return new BuildError(`error: ${what} needs ${command}: ${e.message}`);
  const hint = PACKAGES.find(([of]) => of.test(command))?.[1];
  return new BuildError(
    `error: ${what} needs ${command}, which isn't installed${hint ? ` (${hint})` : ""}`,
  );
}

/** Runs a program to its end, and gives what it printed. */
export function run(
  command: string,
  args: string[],
  what: string,
  cwd: string,
  input = "",
): string {
  const r = spawnSync(command, args, {
    encoding: "utf8",
    cwd,
    input,
    maxBuffer: 256 << 20,
  });
  if (r.error) throw whyNot(command, what, r.error);
  if (r.status !== 0)
    throw new BuildError(
      `${r.stdout}${r.stderr}`.trim() || `error: ${what} failed`,
    );
  return r.stdout;
}
