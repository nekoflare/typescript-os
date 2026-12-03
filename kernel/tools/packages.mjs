// Lists the npm packages in the kernel, for the Packages app and `npm ls`:
//   node tools/packages.mjs obj-x86_64/meta.json > obj-x86_64/packages.json
// "bundled" are the packages esbuild put in the kernel (from its metafile:
// which files went in and how many bytes each left in the output); "build"
// are the ones the build itself uses (devDependencies, from package-lock.json).
// Versions, licenses and descriptions come from each package's package.json.
import fs from "fs";
import path from "path";

const meta = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
const lockPackages = lock.packages ?? {};

/** "node_modules/@scope/name/x.js" -> "@scope/name" */
function packageOf(file) {
  const i = file.lastIndexOf("node_modules/");
  if (i < 0) return null;
  const parts = file.slice(i + "node_modules/".length).split("/");
  return parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
}

function describe(name) {
  const dir = path.join("node_modules", name);
  const pj = JSON.parse(
    fs.readFileSync(path.join(dir, "package.json"), "utf8"),
  );
  const repo =
    typeof pj.repository === "string" ? pj.repository : pj.repository?.url;
  const author =
    typeof pj.author === "string"
      ? pj.author.replace(/\s*<.*?>/g, "").replace(/\s*\(.*?\)/g, "")
      : pj.author?.name;
  return {
    name,
    version: pj.version,
    license:
      typeof pj.license === "string"
        ? pj.license
        : (pj.license?.type ?? "unknown"),
    description: pj.description ?? "",
    author: author ?? "",
    homepage: (pj.homepage ?? repo ?? "")
      .replace(/^git\+/, "")
      .replace(/\.git$/, ""),
  };
}

// Who depends on whom, by the lockfile.
const dependents = {};
for (const [key, entry] of Object.entries(lockPackages)) {
  const from = key === "" ? "jsos-kernel" : packageOf(key + "/");
  for (const dep of Object.keys({
    ...entry.dependencies,
    ...entry.devDependencies,
    ...entry.optionalDependencies,
  })) {
    (dependents[dep] ??= []).push(from);
  }
}

const output = Object.values(meta.outputs)[0];
const bytes = {};
const files = {};
let own = 0;
for (const [file, info] of Object.entries(output.inputs)) {
  const name = packageOf(file);
  if (name === null) {
    own += info.bytesInOutput;
    continue;
  }
  bytes[name] = (bytes[name] ?? 0) + info.bytesInOutput;
  files[name] = (files[name] ?? 0) + 1;
}

const bundled = Object.keys(bytes)
  .map((name) => ({
    ...describe(name),
    bytes: bytes[name],
    files: files[name],
    dependents: dependents[name] ?? [],
  }))
  .sort((a, b) => b.bytes - a.bytes);

const build = Object.entries(lockPackages)
  .filter(
    ([key, entry]) =>
      key !== "" &&
      (entry.dev || entry.devOptional) &&
      !bytes[packageOf(key + "/")],
  )
  .map(([key, entry]) => {
    const name = packageOf(key + "/");
    // Optional platform packages for other machines aren't installed.
    if (!fs.existsSync(path.join("node_modules", name, "package.json")))
      return null;
    return { ...describe(name), dependents: dependents[name] ?? [] };
  })
  .filter((p) => p !== null)
  .sort((a, b) => a.name.localeCompare(b.name));

process.stdout.write(
  JSON.stringify({ bundled, build, ownBytes: own, totalBytes: output.bytes }),
);
