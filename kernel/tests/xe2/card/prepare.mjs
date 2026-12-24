// Makes all jobs for the card, and tries each on the simulated one
// (prove.mjs). It doesn't need the card, nor opens it: any time will do, and
// it's to be done again whenever the compiler or the device has changed.
//
//   node tests/xe2/card/prepare.mjs [STEP...]     (from kernel/)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { KERNEL } from "../load.mjs";
import { sources } from "./job.mjs";
import { DATA, g, JOBS, mesaIsThere, nameOf, Prover } from "./prove.mjs";
import { STEPS } from "./steps.mjs";

if (!mesaIsThere) {
  console.log(
    "Mesa's tools aren't built (../YARDSTICK.md): no job is made without them",
  );
  process.exit(1);
}
const began = performance.now();
const since = (start) => ((performance.now() - start) / 1000).toFixed(0);
const wanted = process.argv.slice(2).map(Number);
const list = path.join(DATA, "jobs.json");
let made = { jobs: [], skipped: [], sources: {} };
const before = fs.existsSync(list)
  ? JSON.parse(fs.readFileSync(list, "utf8"))
  : {};
// (An older kit's has none.)
if (wanted.length > 0 && before.steps !== undefined) made = before;
else fs.rmSync(JOBS, { recursive: true, force: true });
// (If they change while it runs, nobody runs what comes of it.)
const from = sources();
made.steps = STEPS.map(({ n, name, wrong }) => ({ n, name, wrong }));
/** Every shader there is, by what jobs call it. */
made.names = Object.fromEntries(
  g.shaders().map((s) => [nameOf(s.source, s.entryPoint, s.samples), s.name]),
);

/** (Nobody is to run what's only half there.) */
const save = () => fs.writeFileSync(list, JSON.stringify(made, null, 1));
for (const s of STEPS) {
  if (wanted.length > 0 && !wanted.includes(s.n)) continue;
  const start = performance.now();
  for (const j of made.jobs.filter((j) => j.step === s.n))
    for (const f of j.files) fs.rmSync(f, { force: true });
  made.jobs = made.jobs.filter((j) => j.step !== s.n);
  delete made.sources[s.n];
  save();
  const p = new Prover(s.n);
  await s.make(p);
  made.jobs.push(...p.jobs);
  made.skipped = made.skipped.filter((j) => j.step !== s.n);
  made.skipped.push(...p.skipped);
  made.sources[s.n] = from;
  const threads = p.jobs.reduce((n, j) => n + j.threads, 0);
  console.log(
    `${s.n} ${s.name}: ${p.jobs.length} jobs, ${threads} threads, ${since(start)} s`,
  );
  for (const { name, by, why } of p.skipped)
    console.log(`  not ${name} by ${by}: ${why}`);
}
made.jobs.sort((a, b) => (a.id < b.id ? -1 : 1));

// That there's a job for each of them. (Faint reflections are only looked for
// apart where a pixel has several samples: nothing's ever drawn with the
// other pipeline.)
const NEVER = new Set(["triangles1-faint_mirror"]);
if (STEPS.every((s) => made.jobs.some((j) => j.step === s.n))) {
  const all = Object.entries(made.names).filter(([, n]) => !NEVER.has(n));
  const by = (who) => {
    const drawn = new Set(
      made.jobs.filter((j) => j.by === who).flatMap((j) => j.drawn),
    );
    return all.filter(([id]) => !drawn.has(id)).map(([, name]) => name);
  };
  for (const who of ["all", "ours"]) {
    const missing = by(who);
    if (missing.length === 0) continue;
    made.sources = {};
    save();
    console.log(`No job draws with these ("${who}"): ${missing.join(", ")}`);
    process.exit(1);
  }
  const without = by("mesa");
  console.log(
    `every one of the desktop's ${all.length} shaders is in some, by Mesa ${all.length - without.length}`,
  );
}

made.commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
  ...{ cwd: KERNEL, encoding: "utf8" },
}).trim();
save();
const bytes = made.jobs.reduce((n, j) => n + fs.statSync(j.files[0]).size, 0);
console.log(
  `${made.jobs.length} jobs in ${JOBS}, ${(bytes / 2 ** 20).toFixed(0)} MiB, ${since(began)} s`,
);
