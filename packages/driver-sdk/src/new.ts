// tsos-driver new: a driver's folder, of a template (../templates/): each is a
// whole driver, for a device QEMU has, that builds and runs as it is.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SDK } from "./check.ts";
import { BuildError } from "./tools.ts";

const TEMPLATES = path.join(SDK, "templates");
/** What the templates' drivers are called. */
const NAME = /"mydriver"/g;

export const templates = (): string[] => fs.readdirSync(TEMPLATES).sort();

/** Who makes it, for the .inf, which can't have every character. */
function provider(): string {
  const git = spawnSync("git", ["config", "user.name"], { encoding: "utf8" });
  const name = (git.stdout ?? "").trim() || os.userInfo().username;
  return name.replace(/["%\p{Cc}]/gu, "").trim() || "Somebody";
}

/** The folder's `tsos-driver`, as package.json is to have it: from where this one was installed. */
function spec(): string {
  const { version } = JSON.parse(
    fs.readFileSync(path.join(SDK, "package.json"), "utf8"),
  ) as { version: string };
  const modules = path.dirname(SDK);
  // (A checkout of the repository, not installed.)
  if (path.basename(modules) !== "node_modules") return `file:${SDK}`;
  try {
    const lock = JSON.parse(
      fs.readFileSync(path.join(modules, ".package-lock.json"), "utf8"),
    ) as { packages: Record<string, { resolved?: string } | undefined> };
    const from = lock.packages["node_modules/tsos-driver"]?.resolved;
    // Relative to the folder that has node_modules.
    if (from?.startsWith("file:")) {
      const base = pathToFileURL(`${path.dirname(modules)}/`);
      return `file:${decodeURIComponent(new URL(from.slice(5), base).pathname)}`;
    }
  } catch {
    // npm says nothing of it.
  }
  return `^${version}`;
}

/** Makes the folder `name` in `where`. */
export function newDriver(where: string, name: string, template: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name))
    throw new BuildError(
      `error: a driver's name is a-z, 0-9 and -, at most 32, not ${name}`,
    );
  if (/^(version|manufacturer|models|strings)$/.test(name))
    throw new BuildError(`error: a driver can't be called ${name}`);
  if (!templates().includes(template))
    throw new BuildError(
      `error: there's no template ${template}: there are ${templates().join(", ")}`,
    );
  const dir = path.join(where, name);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0)
    throw new BuildError(`error: ${dir} is there already`);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  const from = path.join(TEMPLATES, template);
  fs.writeFileSync(
    path.join(dir, "src/main.ts"),
    fs
      .readFileSync(path.join(from, "main.ts"), "utf8")
      .replace(NAME, JSON.stringify(name)),
  );
  const { qemu } = JSON.parse(
    fs.readFileSync(path.join(from, "template.json"), "utf8"),
  ) as { qemu: string[] };
  const json = (file: string, value: unknown): void =>
    fs.writeFileSync(
      path.join(dir, file),
      `${JSON.stringify(value, null, 2)}\n`,
    );
  json("package.json", {
    name,
    version: "1.0.0",
    private: true,
    type: "module",
    tsos: { interface: 1, provider: provider(), qemu },
    scripts: {
      build: "tsos-driver build",
      try: "tsos-driver try",
    },
    devDependencies: { "tsos-driver": spec() },
  });
  json("tsconfig.json", {
    compilerOptions: {
      strict: true,
      target: "es2022",
      module: "esnext",
      moduleResolution: "bundler",
      lib: ["es2022"],
      types: ["tsos-driver/api/1", "tsos-driver/api/globals"],
      noEmit: true,
    },
    include: ["src"],
  });
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\ndist/\n");
}
