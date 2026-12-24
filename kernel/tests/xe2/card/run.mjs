// Runs the jobs that prepare.mjs made, one at a time, and says what came of
// each. run.sh starts it, and has seen to it that the card may be used; this
// looks again before every job, and so does the program that runs them
// (linux.c).
//
//   node run.mjs [--stand-in] [--go-on] [STEP...]
//
// Without steps: from the first that hasn't passed to the last. A step is only
// run once all before it have passed, with the same jobs. The first thing
// that's wrong ends the run. With --go-on a wrong picture doesn't: it's for
// whoever wants to know what else is wrong. A batch that doesn't end, or
// anything Linux's driver complains of, ends it in any case, and nothing's run
// any more until the file HUNG is taken away (README.md). That file is there
// from the first job on, and only goes when the run comes to its own end: so
// it's there, too, if the computer had to be switched off.
//
// All that's said goes to a log as well, which is on the disk before a job
// is begun: if the computer stops there, its last line says at which.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FACTS } from "../state/gpu.mjs";
import { rowsOf } from "../state/tiles.mjs";
import { apart, compare, compareBytes } from "./compare.mjs";
import { placeOf, readJob, sources } from "./job.mjs";
import { save } from "./picture.mjs";
import { summary, timesOf } from "./result.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA =
  process.env.XE2_CARD ??
  path.join(os.homedir(), ".cache/jsos-staged/xe2-card");
const standIn = process.argv.includes("--stand-in");
const goOn = process.argv.includes("--go-on");
const asked = process.argv
  .slice(2)
  .filter((a) => !a.startsWith("--"))
  .map(Number);
/** How long the program may take for a job (ms): it ends itself before that (card_life). */
const LONGEST = standIn ? 310000 : 25000;
/** And how long it may take to be gone when it's killed. */
const GOING = 5000;
/** A job whose shaders are timed is run so often: the shortest of its times counts. */
const OFTEN = standIn ? 1 : 5;
/** The kernel's log may be a bit behind. */
const LATE = standIn ? 0 : 500;

/** The stand-in's own yes, or the real one: linux.c has the same path, and no way to another. */
const OK = standIn
  ? (process.env.XE2_STAND_IN_OK ?? "")
  : path.join(os.homedir(), ".cache/jsos-staged/arc-notes/CARD-OK");
const allowed = () => fs.existsSync(OK);
const kind = standIn ? "-stand-in" : "";
const HUNG = path.join(DATA, `HUNG${kind}`);
const PASSED = path.join(DATA, `passed${kind}.json`);

const bye = (status, why) => {
  console.log(why);
  process.exit(status);
};
if (!allowed()) bye(2, "The card mustn't be used: there's no CARD-OK.");
if (fs.existsSync(HUNG))
  bye(
    2,
    `The last run was stopped by the card, or never came to its end:\n  ${fs.readFileSync(HUNG, "utf8").trim()}\nLook into that first. ${HUNG} has to go before anything's run again.`,
  );
const listFile = path.join(DATA, "jobs.json");
if (!fs.existsSync(listFile)) bye(2, "There are no jobs yet: run.sh prepare");
const made = JSON.parse(fs.readFileSync(listFile, "utf8"));
const { jobs } = made;
{
  const now = sources();
  const old = [...new Set(jobs.map((j) => j.step))].filter(
    (n) => made.sources[n] !== now,
  );
  if (old.length > 0)
    bye(
      2,
      `What the jobs of step ${old.join(", ")} are made of has changed since: run.sh prepare`,
    );
}

// ---------------------------------------------------------------- the log

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const folder = path.join(DATA, `results${kind}`, stamp);
fs.mkdirSync(folder, { recursive: true });
const log = fs.openSync(path.join(folder, "log.txt"), "a");
/** On the screen, and on the disk for certain. */
function say(line) {
  console.log(line);
  note(line);
}
function note(line) {
  fs.writeSync(log, `${new Date().toISOString()} ${line}\n`);
  fs.fsyncSync(log);
}
/** On the disk for certain, too. */
function keep(file, text) {
  const f = fs.openSync(file, "w");
  fs.writeSync(f, text);
  fs.fsyncSync(f);
  fs.closeSync(f);
}

/** What Linux's driver has said since the last time, as far as it's bad news. */
const BAD =
  /\bxe\b.*(timed ?out|\breset\b|cat error|coredump|\bfaults?\b|wedged|\bhang\b|\bhung\b|banned|failed)/i;
let cursor = null;
function complaints() {
  if (standIn) return [];
  const r = spawnSync(
    "journalctl",
    [
      ...["-k", "-b", "-o", "short-iso", "--no-pager", "--show-cursor"],
      ...(cursor === null ? ["-n", "1"] : [`--after-cursor=${cursor}`]),
    ],
    { encoding: "utf8", timeout: 10000, killSignal: "SIGKILL" },
  );
  if (r.status !== 0) throw new Error("the kernel's log can't be read");
  const at = /^-- cursor: (.*)$/m.exec(r.stdout);
  const first = cursor === null;
  // (Where nothing's new there's none.)
  if (at !== null) cursor = at[1];
  else if (first) throw new Error("the kernel's log has no end");
  return first ? [] : r.stdout.split("\n").filter((l) => BAD.test(l));
}

// ---------------------------------------------------------------- the program

const bin = path.join(DATA, `card${kind}`);
const built = spawnSync(
  "gcc",
  [
    ...["-O1", "-Wall", "-o", bin],
    ...["card.c", "allowed.c", standIn ? "stand-in.c" : "linux.c"].map((f) =>
      path.join(here, f),
    ),
  ],
  { encoding: "utf8" },
);
if (built.status !== 0) bye(4, `gcc: ${built.stderr}`);

/** What's running now; and whether somebody has said that it's enough. */
let running = null;
let enough = false;
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(s, () => {
    enough = true;
    running?.kill("SIGKILL");
  });
/**
 * One run of it: what it says. It's killed if it doesn't end by itself, which
 * takes its memory and its queue off the card; and not waited for any longer
 * if it doesn't end even then, as it may be stuck in the driver.
 */
function card(args, about = "") {
  return new Promise((resolve) => {
    const start = performance.now();
    const p = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(standIn && {
          XE2_STAND_IN: `node '${path.join(here, "stand-in.mjs")}'`,
          XE2_STAND_IN_ABOUT: about,
          XE2_STAND_IN_TABLE: Buffer.from(FACTS.table).toString("hex"),
        }),
      },
    });
    running = p;
    const said = { stdout: "", stderr: "" };
    for (const k of ["stdout", "stderr"]) {
      p[k].setEncoding("utf8");
      p[k].on("data", (d) => (said[k] += d));
    }
    const timers = [];
    const after = (ms, f) => timers.push(setTimeout(f, ms));
    const over = (r) => {
      timers.forEach(clearTimeout);
      running = null;
      if (said.stderr) note(said.stderr.trim());
      const lasted = performance.now() - start;
      // (Gone by itself; and what a quick end by somebody's word was isn't a hang.)
      resolve({ ms: 0, ...r, lasted });
    };
    after(LONGEST, () => p.kill("SIGKILL"));
    after(LONGEST + GOING, () => {
      p.unref();
      p.stdout.destroy();
      p.stderr.destroy();
      const why = `AND THE PROGRAM CAN'T BE ENDED (process ${p.pid})`;
      over({ end: "hung", why });
    });
    p.on("error", (e) => over({ end: "failed", why: e.message }));
    p.on("close", (status, signal) => {
      try {
        over(JSON.parse(said.stdout));
      } catch {
        const why = `it ended by ${signal ?? status}, and said "${said.stdout}"`;
        over({ end: signal === null ? "failed" : "hung", why });
      }
    });
  });
}

// ---------------------------------------------------------------- the end

const begun = performance.now();
/** What came of each step in this run: { right, wrong, first, by: shaders whose pictures were right }. */
const came = new Map();
/** Of what's timed: result.mjs has it. */
const times = [];
/** The run's own end: what came of it, on the screen and in result.txt. Nothing of it is on the card any more. */
function finish(status, headline, { hung = false } = {}) {
  if (!hung) fs.rmSync(HUNG, { force: true });
  const text = summary({
    ...{ status, headline, standIn, made, came, times, folder },
    passed: isPassed,
    seconds: (performance.now() - begun) / 1000,
  });
  keep(path.join(folder, "result.txt"), text.plain);
  if (times.length > 0)
    keep(path.join(folder, "times.json"), JSON.stringify(times, null, 1));
  note(headline);
  console.log(process.stdout.isTTY ? text.colored : text.plain);
  process.exit(status);
}
function stop(why) {
  keep(HUNG, `${new Date().toISOString()} ${why}\n${folder}\n`);
  finish(3, `STOPPED: ${why}`, { hung: true });
}

const passed = fs.existsSync(PASSED)
  ? JSON.parse(fs.readFileSync(PASSED, "utf8"))
  : {};
const steps = [...new Set(jobs.map((j) => j.step))].sort((a, b) => a - b);
const hashOf = (n) =>
  crypto
    .createHash("sha256")
    .update(
      jobs
        .filter((j) => j.step === n)
        .map((j) => j.sha)
        .join(),
    )
    .digest("hex");
function isPassed(n) {
  return passed[n] === hashOf(n);
}

/** What it is has to be what the jobs are made for: threads and the URB are by these numbers. What its clock does in a second. */
async function look() {
  note("asking the card what it is");
  const l = await card(["--look"]);
  if (l.end !== "done") bye(2, `The card isn't used: ${l.why}`);
  const words = (b) =>
    Array.from({ length: b.length >> 2 }, (_, i) => b.readUInt32LE(i * 4));
  const table = (all) => {
    const by = new Map();
    for (let at = 0; at + 2 < all.length; at += 2 + all[at + 1])
      by.set(all[at], all.slice(at + 2, at + 2 + all[at + 1]).join());
    return by;
  };
  const its = table(words(Buffer.from(l.table, "hex")));
  const wrong = [];
  for (const [k, v] of table(words(Buffer.from(FACTS.table))))
    if (its.get(k) !== v)
      wrong.push(`${k} of its table is ${its.get(k)}, not ${v}`);
  for (const [type, mask] of [
    [1, FACTS.topology.geometry],
    [2, FACTS.topology.compute],
  ]) {
    const t = l.topology.find((t) => t.gt === 0 && t.type === type);
    const has = t === undefined ? [] : words(Buffer.from(t.mask, "hex"));
    if (mask.some((w, i) => (has[i] ?? 0) !== w))
      wrong.push(`its cores are ${has.map((w) => w.toString(16))}`);
  }
  if (l.revision !== FACTS.revision)
    wrong.push(`its revision is ${l.revision}, not ${FACTS.revision}`);
  if (l.clock !== FACTS.clockHz)
    wrong.push(`its clock has ${l.clock} Hz, not ${FACTS.clockHz}`);
  if (wrong.length > 0) bye(4, `It isn't as expected: ${wrong.join("; ")}`);
  say(
    `an Arc B580, revision ${l.revision}, graphics ${l.graphics / 100}: as expected`,
  );
  return l.clock;
}

// ---------------------------------------------------------------- one job

const pictureOf = (t, b) => {
  const out = new Uint32Array(t.width * t.height);
  for (let y = 0; y < t.height; y++)
    for (let x = 0; x < t.width; x++)
      out[y * t.width + x] = b.readUInt32LE(y * t.pitch + x * 4);
  return out;
};
/** The shaders that have drawn a target. (Everything's cleared first.) */
const drawnBy = (t) =>
  (t.by ?? []).filter((x, _, all) => x !== "clear" || all.length === 1);
/** What's wrong with what came back; and in a few words how it was. */
function judge(j, pieces, back) {
  const want = fs.readFileSync(j.files[1]);
  const wrong = [];
  const told = [];
  if (j.mark !== null && back.readUInt32LE(placeOf(pieces, j.mark)) !== 0)
    wrong.push("the batch wasn't run: its first command has left nothing");
  j.targets.forEach((t, n) => {
    const at = placeOf(pieces, t.address);
    const memory = back.subarray(at, at + t.size);
    if (t.exact) {
      const r = compareBytes(t, want.subarray(t.from, t.from + t.size), memory);
      if (r.far > 0)
        wrong.push(`${r.far} of ${r.bytes} bytes are wrong: ${r.first}`);
      return;
    }
    // (As it lies in memory; and what it has to be is rows.)
    const a = want.subarray(t.from, t.from + t.pitch * t.height);
    const b = Buffer.from(rowsOf(memory, t.lay).buffer);
    const r = compare(t, a, b, j);
    const by = drawnBy(t).join(" and ");
    const name = j.targets.length > 1 ? `${n + 1}${by && ` (${by})`}: ` : "";
    if (r.ulps) told.push(`${name}${r.ulps.join("/")} floats off`);
    else if (r.far > 0) told.push(`${name}${r.far} of ${r.pixels} pixels off`);
    if (r.far > t.allowed)
      wrong.push(
        `${name}${r.far} of ${r.pixels} pixels are wrong (${t.allowed} may be), first ${r.first.x}, ${r.first.y}: ${r.first.got}, not ${r.first.want}`,
      );
    if (t.format !== 192) return;
    const [mine, other] = [pictureOf(t, b), pictureOf(t, a)];
    const all = [mine, other];
    if (j.picture?.target === n) {
      const f = fs.readFileSync(j.picture.file);
      const hel = new Uint32Array(Uint8Array.from(f).buffer);
      const d = apart(mine, hel);
      told.push(
        `${d.mean.toFixed(2)} of 255 from the software rasterizer's, ${(d.far * 100).toFixed(1)}% far`,
      );
      if (d.mean > j.picture.mean || d.far > j.picture.far)
        wrong.push(
          `it's too far from the software rasterizer's (${j.picture.mean.toFixed(2)}, ${(j.picture.far * 100).toFixed(1)}%)`,
        );
      all.push(hel);
    }
    save(path.join(folder, `${j.id}-${n + 1}.png`), t.width, t.height, all);
  });
  return { wrong, told };
}

/** Whatever isn't as it should be ends the run here; else what came back of memory. */
async function once(j, name, back) {
  if (!allowed()) finish(5, "STOPPED: CARD-OK is gone.");
  if (enough) finish(5, `STOPPED by hand, before ${name}`);
  fs.rmSync(back, { force: true });
  const r = await card([j.files[0], back], j.files[2]);
  let said;
  try {
    said = complaints();
  } catch (e) {
    stop(`${name}: ${e.message}`);
  }
  for (const l of said) say(`   the kernel: ${l}`);
  if (enough) {
    // (Who says so after a while may have seen the screen stand still.)
    if (r.lasted > 2000 && !standIn) stop(`${name}: ended by hand`);
    finish(5, `STOPPED by hand, at ${name}`);
  }
  if (r.end === "hung") stop(`${name}: ${r.why}`);
  if (r.end === "stopped") finish(5, `STOPPED: ${r.why}`);
  if (said.length > 0) stop(`${name}: the driver complained`);
  if (r.end !== "done")
    finish(r.end === "forbidden" ? 2 : 4, `${name}: ${r.why}`);
  return { ms: r.ms, back: fs.readFileSync(back) };
}

/** Whether it came to what it has to. */
async function run(j, clock) {
  const file = fs.readFileSync(j.files[0]);
  if (crypto.createHash("sha256").update(file).digest("hex") !== j.sha)
    finish(4, `${j.files[0]} isn't what was tried.`);
  const { pieces } = readJob(j.files[0]);
  const name = `${j.id} ${j.name}, by ${j.by}`;
  note(`running ${name}`);
  const back = path.join(folder, "back");
  const timed = j.times.length > 0;
  let ms = Infinity;
  const all = [];
  for (let n = 0; n < (timed ? OFTEN : 1); n++) {
    const r = await once(j, name, back);
    ms = Math.min(ms, r.ms);
    const { wrong, told } = judge(j, pieces, r.back);
    if (wrong.length > 0) {
      say(`WRONG ${name}: ${ms.toFixed(1)} ms${["", ...told].join("; ")}`);
      for (const w of wrong) say(`   ${w}`);
      fs.renameSync(back, path.join(folder, `${j.id}.back`));
      return `${name}: ${wrong[0]}`;
    }
    if (timed) all.push(timesOf(j, pieces, r.back, clock));
    if (n === 0)
      say(`right ${name}: ${ms.toFixed(1)} ms${["", ...told].join("; ")}`);
    fs.rmSync(back);
  }
  j.times.forEach((t, i) =>
    times.push({
      ...{ job: j.id, frame: j.name, by: t.instead ? "ours" : j.by },
      ...{ ...t, address: undefined, ns: all.map((one) => one[i]) },
    }),
  );
  return null;
}

async function main() {
  complaints();
  say(
    `${standIn ? "The stand-in, not the card. " : ""}${jobs.length} jobs, results in ${folder}`,
  );
  const clock = await look();
  const first = steps.find((n) => !isPassed(n));
  const todo =
    asked.length > 0
      ? steps.filter((n) => asked.includes(n))
      : steps.filter((n) => first !== undefined && n >= first);
  const strange = asked.filter((n) => !steps.includes(n));
  if (strange.length > 0)
    finish(2, `There are no jobs of step ${strange.join(", ")}.`);
  if (todo.length > 0)
    keep(HUNG, `${new Date().toISOString()} a run began\n${folder}\n`);

  let bad = null;
  for (const n of todo) {
    const before = steps.find(
      (m) => m < n && !isPassed(m) && !(goOn && came.has(m)),
    );
    if (before !== undefined)
      finish(2, `Step ${n} isn't run before ${before} has passed.`);
    delete passed[n];
    keep(PASSED, JSON.stringify(passed, null, 1));
    const step = { right: 0, wrong: 0, first: null, by: new Set() };
    came.set(n, step);
    say(`-- step ${n}: ${made.steps.find((s) => s.n === n).name}`);
    for (const j of jobs.filter((j) => j.step === n)) {
      const why = await run(j, clock);
      if (why === null) {
        step.right++;
        for (const t of j.targets) for (const x of drawnBy(t)) step.by.add(x);
        continue;
      }
      step.wrong++;
      step.first ??= why;
      bad ??= `WRONG in step ${n}: ${why}`;
      if (!goOn) break;
    }
    await new Promise((r) => setTimeout(r, LATE));
    const said = complaints();
    for (const l of said) say(`   the kernel: ${l}`);
    if (said.length > 0) stop(`at the end of step ${n}: the driver complained`);
    if (step.wrong > 0 && !goOn) finish(1, bad);
    if (step.wrong > 0) continue;
    passed[n] = hashOf(n);
    keep(PASSED, JSON.stringify(passed, null, 1));
  }
  if (bad !== null) finish(1, bad);
  const left = made.steps.map((s) => s.n).filter((n) => !isPassed(n));
  finish(
    0,
    left.length === 0
      ? "ALL RIGHT"
      : `RIGHT so far: steps ${left.join(", ")} haven't been run`,
  );
}
main().catch((e) => {
  note(e.stack);
  // (Nobody knows what's on the card if something of it was running.)
  if (running !== null) stop(e.message);
  finish(4, `It came to nothing: ${e.message}`);
});
