// The way to the card (README.md), without it: card.c by a made-up driver and
// the simulated card (stand-in.c, stand-in.mjs), run.mjs with what may go
// wrong, and that nothing's run where it mustn't be. What there is to run on
// the card is tried by prepare.mjs, all of it; here it's the first two steps.
//
//   node tests/xe2/card/card.test.mjs [--boxed]     (from kernel/)
//
// It can't come to the real card: the program it runs has no way to one. With
// --boxed the real one (linux.c) is started, too, in a place without /dev/dri
// and /sys/class, and with a home of its own that has a CARD-OK in it, to see
// it refuse: only for whoever may do that.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KERNEL, counting } from "../load.mjs";
import { FACTS } from "../state/gpu.mjs";
import { there } from "../state/mesa.mjs";
import { compare, compareBytes, ulps } from "./compare.mjs";
import { placeOf, readJob, writeJob } from "./job.mjs";
import { together } from "./result.mjs";

if (!there) {
  console.log("card: skipped, Mesa's tools aren't built (YARDSTICK.md)");
  process.exit(0);
}
const { ok, done } = counting("card");
const here = path.join(KERNEL, "tests/xe2/card");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xe2-card-"));
process.on("exit", () => fs.rmSync(tmp, { recursive: true, force: true }));
const yes = path.join(tmp, "yes");
fs.writeFileSync(yes, "");

// ---------------------------------------------------------------- comparing

{
  ok(ulps(0x3f800000, 0x3f800001) === 1, "floats next to each other");
  ok(ulps(0x80000000, 0) === 0, "both zeros");
  ok(ulps(0x80000001, 1) === 2, "over zero");
  ok(ulps(0x7fc00000, 0x3f800000) === Infinity, "no number, and one");
  const t = { format: 192, width: 4, height: 2, pitch: 32, pixel: 4 };
  const a = Buffer.alloc(64, 100);
  const b = Buffer.from(a);
  b[33] = 101;
  b[20] = 0; // (That's no pixel's.)
  ok(compare(t, a, b).far === 0, "one step of 256 is too far");
  b[37] = 90;
  const r = compare(t, a, b);
  ok(r.far === 1 && r.first.x === 1 && r.first.y === 1, JSON.stringify(r));
  const w = { format: 2, width: 1, height: 1, pitch: 16, pixel: 16 };
  const of = (...x) => Buffer.from(Uint32Array.from(x).buffer);
  const far = (x, y, o) => compare(w, of(...x), of(...y), o).far;
  ok(far([5, 0, 0, 0], [6, 0, 0, 0]) === 1, "5 is like 6");
  ok(far([0x3f800000, 1, 2, 3], [0x3f800001, 1, 2, 3]) === 0, "nearly 1");
  const strict = { ulps: [0, 1, 0, 0] };
  ok(far([7, 7, 7, 7], [7, 8, 7, 7], strict) === 0, "one float off");
  ok(far([7, 7, 7, 7], [8, 7, 7, 7], strict) === 1, "off, where it mayn't be");
}

// ---------------------------------------------------------------- jobs

const G4 = 2 ** 32;
const NUMBER = 0x12345678;
const words = (...all) => Buffer.from(Uint32Array.from(all).buffer);
/** One that writes a number, with something changed. */
function job(name, change = () => {}, limit = 300) {
  const file = path.join(tmp, name);
  const j = {
    ...{ batch: G4, limit },
    pieces: [
      {
        ...{ address: G4 + 65536, size: 65536, bytes: words(1, 2, 3, 4) },
        ...{ back: 16, system: false, pat: 0, write: true },
      },
      {
        ...{ address: G4, size: 4096, back: 0, system: true, pat: 1 },
        bytes: words(0x10000002, 65536 + 4, 1, NUMBER, 0x05000000, 0),
        write: true,
      },
    ],
  };
  change(j);
  writeJob(file, j);
  return file;
}
{
  const { batch, limit, pieces } = readJob(job("there-and-back"));
  ok(batch === G4 && limit === 300 && pieces.length === 2, "a job is another");
  ok(
    pieces[0].address === G4 && pieces[1].back === 16,
    "its pieces are others",
  );
  ok(pieces[1].bytes.length === 65536 && pieces[1].bytes[4] === 2, "its bytes");
  ok(placeOf(pieces, G4 + 65536 + 8) === 8, "what comes back is elsewhere");
}

// ---------------------------------------------------------------- card.c

const bin = path.join(tmp, "card");
execFileSync("gcc", [
  ...["-O1", "-Wall", "-Wextra", "-Werror", "-o", bin],
  ...["card.c", "allowed.c", "stand-in.c"].map((f) => path.join(here, f)),
]);
{
  // What counts as a yes, for the real card's program and for this one.
  const asks = path.join(tmp, "asks");
  fs.writeFileSync(
    `${asks}.c`,
    `#include <stdio.h>
#include "card.h"
int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    const char *why = forbidden_by(argv[i]);
    puts(why == NULL ? "yes" : why);
  }
}`,
  );
  const all = [`${asks}.c`, path.join(here, "allowed.c")];
  execFileSync("gcc", ["-Wall", "-Werror", `-I${here}`, "-o", asks, ...all]);
  const [old, link] = ["old", "link"].map((f) => path.join(tmp, f));
  fs.writeFileSync(old, "");
  const then = Date.now() / 1000 - 4 * 3600;
  fs.utimesSync(old, then, then);
  fs.symlinkSync(yes, link);
  const said = execFileSync(
    asks,
    [yes, "/nowhere", old, link, tmp, "/etc/fstab"],
    {
      encoding: "utf8",
    },
  );
  const mine = "CARD-OK isn't a file of yours";
  const none = "there's no CARD-OK";
  ok(
    said ===
      ["yes", none, "CARD-OK is hours old", mine, mine, mine, ""].join("\n"),
    `what a yes is: ${said}`,
  );
}
{
  const symbols = execFileSync("nm", ["-D", bin], { encoding: "utf8" });
  ok(!/\bioctl\b/.test(symbols), "the stand-in's program could talk to a card");
  ok(
    !fs.readFileSync(bin).includes("/dev/dri"),
    "the stand-in's program knows where the card is",
  );
}
const about = path.join(tmp, "about.json");
fs.writeFileSync(about, JSON.stringify({ shaders: [], by: "nobody" }));
const environment = (fault = "") => ({
  ...process.env,
  XE2_STAND_IN: `node '${path.join(here, "stand-in.mjs")}'`,
  XE2_STAND_IN_OK: yes,
  XE2_STAND_IN_ABOUT: about,
  XE2_STAND_IN_FAULT: fault,
  XE2_STAND_IN_TABLE: Buffer.from(FACTS.table).toString("hex"),
});
const back = path.join(tmp, "back");
function card(file, fault, env = {}) {
  fs.rmSync(back, { force: true });
  const r = spawnSync(bin, [file, back], {
    ...{ encoding: "utf8", env: { ...environment(fault), ...env } },
  });
  const said = r.stdout === "" ? { why: "" } : JSON.parse(r.stdout);
  return { status: r.status, stderr: r.stderr, ...said };
}
const is = (name, r, status, why) =>
  ok(
    r.status === status && why.test(r.why),
    () => `${name}: ${JSON.stringify(r)}`,
  );
{
  const r = card(job("number"));
  is("a number", r, 0, /^$/);
  const came = fs.readFileSync(back);
  ok(came.equals(words(1, NUMBER, 3, 4)), `it came to ${came.toString("hex")}`);
  is("hang", card(job("a"), "hang"), 3, /within 300 ms; it was taken off/);
  is("deaf", card(job("a"), "deaf"), 3, /CAN'T BE TAKEN OFF/);
  is("reset", card(job("a"), "reset"), 3, /the driver stopped it/);
  is("stuck", card(job("a"), "stuck"), null, /^$/);
  is("refuse", card(job("a"), "refuse"), 4, /running it: /);
  is("memory", card(job("a"), "memory"), 4, /^memory: /);
  is("other", card(job("a"), "other"), 2, /56a0, no Arc B580/);
  is("no yes", card(job("a"), "", { XE2_STAND_IN_OK: "/no" }), 2, /no CARD-OK/);
}
for (const [name, change, why] of [
  ["nothing at its batch", (j) => (j.batch = G4 + 2 ** 30), /nowhere/],
  ["a batch at 4 of 8", (j) => (j.batch = G4 + 4), /nowhere/],
  ["pieces over each other", (j) => (j.pieces[0].address = G4), /piece 1/],
  ["low addresses", (j) => (j.pieces[1].address = 4096), /piece 0/],
  ["half a page", (j) => (j.pieces[1].size = 2048), /piece 0/],
  ["compressed memory", (j) => (j.pieces[0].pat = 12), /PAT 12/],
  ["too much back", (j) => (j.pieces[0].back = 65537), /piece 1/],
  ["too much memory", (j) => (j.pieces[0].size = 2 ** 30), /piece 1/],
])
  is(name, card(job("bad", change)), 4, why);
is("no limit", card(job("bad", () => {}, 0)), 4, /a limit of 0/);
is("a long one", card(job("bad", () => {}, 60000)), 4, /a limit of 60000/);
{
  const file = job("cut");
  fs.truncateSync(file, 100);
  is("a job cut short", card(file), 4, /is no job/);
}

// ---------------------------------------------------------------- run.mjs

const data = path.join(tmp, "data");
fs.mkdirSync(data);
const node = (script, args, fault, more = {}) => {
  const r = spawnSync("node", [path.join(here, script), ...args], {
    ...{ cwd: KERNEL, encoding: "utf8", timeout: 90000 },
    env: { ...environment(fault), XE2_CARD: data, ...more },
  });
  return { status: r.status, said: r.stdout + r.stderr };
};
const run = (fault = "", args = [], more) =>
  node("run.mjs", ["--stand-in", ...args], fault, more);
const says = (name, r, status, what) =>
  ok(
    r.status === status && what.test(r.said),
    () => `${name}: ${r.status}, ${r.said}`,
  );
says("no jobs", run(), 2, /There are no jobs yet/);
says("prepare", node("prepare.mjs", ["1", "3"], ""), 0, /11 jobs/);
says("no yes", run("", [], { XE2_STAND_IN_OK: "/no" }), 2, /mustn't be used/);
says("step 3 first", run("", ["3"]), 2, /isn't run before 1 has passed/);
says("step 1", run("", ["1"]), 0, /1 no shader at all +right, all 2/);
{
  // The first that's wrong is the last that's run, if nobody wants it otherwise.
  const r = run("wrong", ["3"]);
  says("a wrong one", r, 1, /WRONG 03-001[^]*WRONG in step 3: 03-001/);
  ok(!/03-002/.test(r.said), `it went on: ${r.said}`);
  const all = run("wrong", ["3", "--go-on"]);
  says(
    "wrong ones",
    all,
    1,
    /WRONG 03-001[^]*WRONG 03-009[^]*WRONG: 9, right: 0/,
  );
}
says("the rest", run(), 0, /RIGHT so far[^]*in a run before[^]*right, all 9/);
says("again", run("", ["1"]), 0, /right, all 2/);
says(
  "nothing's left",
  run(),
  0,
  /RIGHT so far: steps 2, 4, [^]*in a run before/,
);
says("no such step", run("", ["15"]), 2, /no jobs of step 15/);
{
  // A picture's there for each of those that have one, and what was said.
  const all = fs.readdirSync(path.join(data, "results-stand-in"), {
    recursive: true,
  });
  ok(
    all.some((f) => f.endsWith("03-004-1.png")),
    "there's no picture",
  );
}
{
  const { files } = JSON.parse(
    fs.readFileSync(path.join(data, "jobs.json"), "utf8"),
  ).jobs.at(-9);
  const was = fs.readFileSync(files[0]);
  const other = Buffer.from(was);
  other[other.length - 1] ^= 1;
  fs.writeFileSync(files[0], other);
  says("another job than was tried", run("", ["3"]), 4, /isn't what was tried/);
  fs.writeFileSync(files[0], was);
}
says("stopped by the driver", run("reset", ["1"]), 3, /STOPPED: 01-001/);
says("after that", run("", ["1"]), 2, /The last run was stopped by the card/);
const hung = path.join(data, "HUNG-stand-in");
fs.rmSync(hung);
says("a call that's stuck", run("stuck", ["1"]), 3, /ended by SIGALRM/);
fs.rmSync(hung);
/** A run whose batches never end; and what's done to it a moment after the first has begun. */
async function whileItHangs(what) {
  const p = spawn("node", [path.join(here, "run.mjs"), "--stand-in", "1"], {
    ...{ cwd: KERNEL, env: { ...environment("hang"), XE2_CARD: data } },
  });
  let said = "";
  p.stdout.on("data", (d) => (said += d));
  const gone = new Promise((r) => p.on("exit", (status) => r(status)));
  while (!/-- step 1/.test(said)) await new Promise((r) => setTimeout(r, 20));
  // (On a busy computer it takes a while to begin.)
  let child = 0;
  for (let n = 0; n < 200 && child === 0; n++) {
    await new Promise((r) => setTimeout(r, 50));
    const own = spawnSync("pgrep", ["-P", String(p.pid)], { encoding: "utf8" });
    child = Number(own.stdout.split("\n")[0]);
  }
  await new Promise((r) => setTimeout(r, 300));
  ok(child > 0, "nothing's running");
  const start = performance.now();
  what(p);
  const status = await gone;
  const took = performance.now() - start;
  await new Promise((r) => setTimeout(r, 300));
  ok(!fs.existsSync(`/proc/${child}`), "the batch is still on the card");
  return { status, said, took };
}
{
  // Ctrl-C; and somebody ends the runner so that it can't do anything.
  const r = await whileItHangs((p) => p.kill("SIGINT"));
  says("Ctrl-C", r, 5, /STOPPED by hand, at 01-001/);
  ok(!fs.existsSync(hung), "a run that was ended is one that hung");
  await whileItHangs((p) => p.kill("SIGKILL"));
  says(
    "after that",
    run("", ["1"]),
    2,
    /never came to its end:[^]*a run began/,
  );
  fs.rmSync(hung);
}
{
  // The yes is taken back while something runs.
  const p = spawn("node", [path.join(here, "run.mjs"), "--stand-in", "1"], {
    ...{ cwd: KERNEL, env: { ...environment("hang"), XE2_CARD: data } },
  });
  let said = "";
  let taken = 0;
  p.stdout.on("data", (d) => {
    said += d;
    // (Soon after the first job has begun.)
    if (/-- step 1/.test(said) && taken === 0) {
      taken = 1;
      setTimeout(() => {
        fs.rmSync(yes);
        taken = performance.now();
      }, 700);
    }
  });
  const status = await new Promise((r) => p.on("exit", r));
  const took = performance.now() - taken;
  ok(status === 5 && /no CARD-OK/.test(said), `${status}: ${said}`);
  ok(took < 3000, `it went on for ${took.toFixed(0)} ms`);
}

// ---------------------------------------------------------------- what's sent

process.env.XE2_CARD = data;
const { ends, g, Prover } = await import("./prove.mjs");
const { compile: mesa } = await import("../state/mesa.mjs");
{
  // A shader that only ends if what's in a buffer is right.
  const source = `
@group(0) @binding(0) var<storage, read> links: array<u32>;
@vertex fn v(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.5, 1.0);
}
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4u {
  var at = u32(p.x);
  loop {
    if (at == 5u) { break; }
    at = links[at & 63u];
  }
  return vec4u(at, 1u, 2u, 3u);
}`;
  const links = Uint32Array.from({ length: 64 }, (_, i) => (i < 6 ? 5 : i - 1));
  // (In squares of two by two.)
  const given = Array.from({ length: 16 }, (_, i) => (x) => {
    const at = [(i >> 2) * 2 + (i & 1) + 0.5, ((i >> 1) & 1) + 0.5, 0.5, 1];
    return new Uint32Array(Float32Array.of(at[x.comp]).buffer)[0];
  });
  const began = (shader) => ({
    ...{ shader, given, samples: 1 },
    outputs: [0, 1, 2, 3].map((comp) => ({
      ...{ kind: "color", location: 0, comp, type: "u32" },
    })),
    world: {
      ...{ textures: new Map(), samplers: new Map() },
      buffers: new Map([["0.0", links]]),
    },
  });
  const tried = (by, shader, few = shader) => {
    try {
      ends(began(shader), by, few);
      return "it ends";
    } catch (e) {
      return e.message;
    }
  };
  const ours = (turns) =>
    g.compileShader(g.parseWgsl(source), "f", { samples: 1, turns });
  const mesas = (turns) => mesa(source, "f", 1, turns);
  for (const [by, made] of [
    ["ours", ours],
    ["mesa", mesas],
  ]) {
    const counted = tried(by, made(4096), made(128));
    ok(counted === "it ends", `${by} doesn't end: ${counted}`);
    const never = tried(by, made(null));
    ok(/^more than/.test(never), `${by}, if nobody counts: ${never}`);
    const another = tried(by, made(4095), made(128));
    ok(/is another/.test(another), `${by}, with other code: ${another}`);
  }
}
{
  // What's drawn often to be timed changes nothing of the picture, and all of
  // it is counted; but with blending it isn't the same again.
  const { SMALLEST, TEXTURES } = await import("./small.mjs");
  const p = new Prover(98);
  const { run } = SMALLEST.find((s) => s.name === "each pixel's place");
  const [plain] = await p.record("plain", "ours", run);
  const [timed] = await p.record("timed", "ours", run, { timed: true });
  const [t] = timed.times;
  ok(timed.times.length === 1 && t.draws === 313 && t.pixels === 40 * 24, () =>
    JSON.stringify(timed.times),
  );
  ok(
    timed.threads === plain.threads * (t.draws + 2),
    `${timed.threads} threads, ${plain.threads} for the picture`,
  );
  const picture = (j) => {
    const t = j.targets.at(-1);
    const all = fs.readFileSync(j.files[1]);
    return all.subarray(t.from, t.from + t.pitch * t.height);
  };
  ok(timed.targets.length === 2, "it isn't drawn onto something else");
  ok(picture(timed).equals(picture(plain)), "the picture's another");
  const blended = TEXTURES.find((s) => /blending, one/.test(s.name));
  const twice = (device) => {
    const encode = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = () => {
      const { beginRenderPass } = encode();
      return {
        beginRenderPass(d) {
          const pass = beginRenderPass(d);
          const { draw } = Object.getPrototypeOf(pass);
          pass.draw = (...a) => (draw.apply(pass, a), draw.apply(pass, a));
          return pass;
        },
      };
    };
    return blended.run(device);
  };
  const [two] = await p.record("twice", "ours", twice);
  const [one] = await p.record("once", "ours", blended.run);
  ok(two.draws === one.draws + 1, `${two.draws} draws, not ${one.draws} + 1`);
  ok(two.threads > one.threads, "the second was left out");
}
{
  // The copy engine's: from a job to its bytes, by way of card.c.
  fs.writeFileSync(yes, "");
  const { copyOf } = await import("./steps.mjs");
  const p = new Prover(97);
  const kind = await copyOf(p, "bgra8unorm", [75, 70], [3, 5, 20, 9], "in");
  const [j] = p.jobs;
  const [t] = j.targets;
  ok(kind === "TILE4" && t.size === 384 * 96, `${kind}, ${t.size} bytes`);
  const { pieces } = readJob(j.files[0]);
  const came = (fault) => {
    is(`a copy, ${fault}`, card(j.files[0], fault), 0, /^$/);
    const all = fs.readFileSync(back);
    ok(all.readUInt32LE(placeOf(pieces, j.mark)) === 0, "it has no end");
    const at = placeOf(pieces, t.address);
    return all.subarray(at, at + t.size);
  };
  const want = fs.readFileSync(j.files[1]);
  const [right, wrong] = [came(""), came("wrong")];
  ok(compareBytes(t, want, right).far === 0, "it's copied wrongly");
  const all = compareBytes(t, want, wrong);
  ok(all.far === t.size / 4, () => JSON.stringify(all));
  // Texels of 4 bytes: the second row's third is 16 + 8 bytes into the tile.
  const one = Buffer.from(want);
  one[24] ^= 1;
  const r = compareBytes(t, want, one);
  ok(r.far === 1 && /byte 24 \(texel 2, 1\)/.test(r.first), r.first);
  // (And all of it was written nowhere but in its rectangle.)
  const before = pieces.find((p) => p.address === t.address).bytes;
  ok(compareBytes(t, before, want).far > 20 * 9 * 3, "nothing's written");
  ok(compareBytes(t, before, want).far <= 20 * 9 * 4, "too much is written");
}
{
  const of = (by, ns) => ({
    ...{ by, ns, shader: "x", fragment: "f", frame: "a, timed" },
    ...{ pixels: 10, steps: 8, threads: 2 },
  });
  const rows = together(
    [of("ours", [5, 4]), of("ours", [6]), of("mesa", [5])],
    {
      x: "hal-f",
    },
  );
  ok(
    rows.length === 1 &&
      rows[0].shader === "hal-f" &&
      rows[0].ours.ns === 10 &&
      rows[0].ours.pixels === 20 &&
      rows[0].mesa.ns === 5,
    () => JSON.stringify(rows),
  );
}

// ---------------------------------------------------------------- the real one

// Where there's neither a card nor a yes; and then a yes, but no card. (Not
// where /dev/dri can't be hidden: nothing here may come near the real one.)
const box = ["--dev-bind", "/", "/", "--tmpfs", "/dev/dri", "--tmpfs"];
box.push("/sys/class", "--setenv", "HOME", tmp, "--setenv", "XE2_CARD", data);
const boxed = (...args) =>
  spawnSync("bwrap", [...box, ...args], { cwd: KERNEL, encoding: "utf8" });
const hidden = boxed(
  "sh",
  "-c",
  "ls /dev/dri /sys/class | grep -c 'card\\|render\\|drm'",
);
if (!process.argv.includes("--boxed"))
  console.log("card: (the real one isn't tried, in a box: --boxed)");
else if (hidden.error || hidden.stdout?.trim() !== "0")
  console.log("card: (the real one isn't tried: there's no bwrap)");
else {
  const real = path.join(tmp, "real");
  execFileSync("gcc", [
    ...["-O1", "-Wall", "-Wextra", "-Werror", "-o", real],
    ...["card.c", "allowed.c", "linux.c"].map((f) => path.join(here, f)),
  ]);
  const r = boxed(path.join(here, "run.sh"));
  ok(r.status === 2 && /isn't touched/.test(r.stdout), `run.sh: ${r.stdout}`);
  const said = (name, why) => {
    const r = boxed(real, job("a"), back);
    ok(
      r.status === 2 && why.test(r.stdout),
      () => `${name}: ${r.status} ${r.stdout}${r.stderr}`,
    );
  };
  said("no yes", /there's no CARD-OK/);
  const folder = path.join(tmp, ".cache/jsos-staged/arc-notes");
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, "CARD-OK");
  fs.writeFileSync(file, "");
  said("no card", /there's no Arc B580/);
}
done();
