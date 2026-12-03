// Makes test/uacpi/ from uACPI's test cases (github.com/uACPI/uACPI, MIT),
// at the commit below: each case compiled as uACPI's runner compiles it
// (its tests/utilities/asl.py: iasl -oa), the buffer field cases generated
// (its tests/generated_test_cases, which ask acpiexec for the answers), and
// what \MAIN is expected to return. Cases that test uACPI's C API rather
// than \MAIN are left out. Needs git, python3, iasl and acpiexec.
//
//   node scripts/uacpi-cases.mjs
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const COMMIT = "c0edecef62bcac6ce3f783540099190bafadadda";
const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "test", "uacpi");

const work = mkdtempSync(join(tmpdir(), "uacpi-"));
try {
  const repo = join(work, "uACPI");
  execFileSync(
    "git",
    ["clone", "--quiet", "https://github.com/uACPI/uACPI.git", repo],
    { stdio: "inherit" },
  );
  execFileSync("git", ["-C", repo, "checkout", "--quiet", COMMIT], {
    stdio: "inherit",
  });
  const tests = join(repo, "tests");
  const build = join(work, "build");
  mkdirSync(build);
  for (const f of readdirSync(join(tests, "test-cases"))) {
    if (f.endsWith(".asl")) {
      copyFileSync(join(tests, "test-cases", f), join(build, f));
    }
  }
  // uACPI's own Python, from its directory (it's what's being run): the
  // generated cases, then everything compiled.
  const script = `
import os, sys
sys.path.insert(0, ${JSON.stringify(tests)})
import generated_test_cases.buffer_field as bf
from utilities.asl import ASLSource
build = ${JSON.stringify(build)}
bf.generate_buffer_reads_test("iasl", build)
bf.generate_buffer_writes_test("iasl", build)
for f in sorted(os.listdir(build)):
    if f.endswith(".asl") and not f.endswith("-answers.asl"):
        ASLSource.compile(os.path.join(build, f), "iasl", build)
`;
  execFileSync("python3", ["-I", "-c", script], {
    cwd: build,
    stdio: ["ignore", "ignore", "inherit"],
  });

  rmSync(join(out, "cases"), { recursive: true, force: true });
  mkdirSync(join(out, "cases"), { recursive: true });
  const cases = [];
  for (const f of readdirSync(build).sort()) {
    if (!f.endsWith(".asl") || f.endsWith("-answers.asl")) continue;
    const [first, second] = readFileSync(join(build, f), "utf8").split("\n");
    const name = first.slice(first.indexOf(":") + 1).trim();
    const [type, value] = second
      .slice(second.indexOf(":") + 1)
      .split("=>")
      .map((s) => s.trim());
    if (type === "str" && value.startsWith("check-")) continue;
    const aml = f.replace(/\.asl$/, ".aml");
    copyFileSync(join(build, aml), join(out, "cases", aml));
    cases.push({ file: aml, name, type, value });
  }
  writeFileSync(
    join(out, "cases.json"),
    JSON.stringify({ commit: COMMIT, cases }, null, 2) + "\n",
  );
  copyFileSync(join(repo, "LICENSE"), join(out, "LICENSE"));
  console.log(`${cases.length} cases in ${out}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
