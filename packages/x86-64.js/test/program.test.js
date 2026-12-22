// A static program of the machine's own compiler and C library (program.c)
// prints here what it prints there, for the baseline and for x86-64-v3.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "./linux.js";

const dir = mkdtempSync(`${tmpdir()}/x86-64-program-`);
after(() => rmSync(dir, { recursive: true }));
const source = fileURLToPath(new URL("program.c", import.meta.url));

for (const level of ["x86-64", "x86-64-v3"])
  for (const [name, options] of [
    ["compiled early", { threshold: 20 }],
    ["compiled", { threshold: 1000 }],
    ["interpreted", { threshold: Infinity }],
  ])
    test(`${level}, ${name}`, (t) => {
      if (process.arch !== "x64" || process.platform !== "linux")
        return t.skip("not on this machine");
      const program = `${dir}/${level}`;
      try {
        execFileSync(
          "cc",
          ["-O2", `-march=${level}`, "-static", "-o", program, source, "-lm"],
          { stdio: "ignore" },
        );
      } catch {
        return t.skip("no static C library");
      }
      const real = spawnSync(program, { maxBuffer: 1 << 26 });
      if (real.signal) return t.skip("not on this CPU");
      const mine = run(program, [], options);
      assert.equal(mine.why, "exit");
      assert.equal(mine.status, real.status);
      assert.equal(mine.out.toString(), real.stdout.toString());
    });
