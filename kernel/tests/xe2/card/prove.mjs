// Makes jobs for the card, and lets none pass that wasn't tried first. The
// device (src/gfx/xe2/device.ts) draws with a GPU that has memory only
// (../state/gpu.mjs); each batch it would run is
//
//   1. read by Mesa's decoder, and judged (../state/judge.mjs);
//   2. looked at for what may never end: a loop is only let through where its
//      turns are counted, by our compiler, or for Mesa's by the text it's
//      given (../yardstick/glsl.ts); and each shader with one has to come to
//      its end on the simulated EU whatever is in its buffers;
//   3. drawn by the simulated card (simulated.ts), from the same bytes, whose
//      EU mustn't find a fault in it;
//   4. drawn there again by a math unit that's a bit off, which says how many
//      pixels hang on rounding: so many, and some, may be off on the card.
//
// Only then is it a job (job.mjs), with what has to come of it beside it. The
// copy engine's batches are carried out by a model of it instead, which knows
// how tiles lie (../state/tiles.mjs); what they come to has to be so to the
// last byte.
// Nothing here opens a GPU.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { load, random } from "../load.mjs";
import { Gpu } from "../state/gpu.mjs";
import { judge, parse } from "../state/judge.mjs";
import { placesOf, rowsOf } from "../state/tiles.mjs";
import { compile as mesa, decode, there } from "../state/mesa.mjs";
import { compare } from "./compare.mjs";
import { carryCopies, wordsOf, writeJob } from "./job.mjs";
import { time } from "./timing.mjs";

export const DATA =
  process.env.XE2_CARD ??
  path.join(os.homedir(), ".cache/jsos-staged/xe2-card");
export const JOBS = path.join(DATA, "jobs");
export const mesaIsThere = there;

/** So many turns a thread may do of all its loops, whoever's code it is: small pictures need no more than some 1700. It's never null here. */
export const TURNS = 4096;
/** The time a batch has (ms): the driver itself gives up after 5 s, and is to be the first. */
const LIMIT = 8000;
/** Instructions a thread may take here. The card does some hundred million a second in each. */
const LONGEST = 2e6;

export const g = await load(
  `
  export { createDevice } from "./src/gfx/xe2/device";
  export { compileShader, parseWgsl } from "./src/gfx/xe2/compile";
  export { decode as instructions } from "./src/gfx/xe2/encode";
  export { epilogue, prologue, timeAfter, timeBefore } from "./src/gfx/xe2/state/context";
  export { limitsOf } from "./src/gfx/xe2/state/limits";
  export * from "./src/gfx/xe2/state/copies";
  export { layOf, linearOf } from "./src/gfx/xe2/state/surfaces";
  export { Words } from "./src/gfx/xe2/state/pack";
  export { HalDevice } from "./src/gfx/hal";
  export { DeviceContext } from "./src/gfx/context";
  export { HelDevice } from "./src/gfx/hel";
  export { GpuCompositor } from "./src/compositor/gpu";
  export * from "./tests/xe2/scenes";
  export { randomFrames } from "./tests/xe2/random-frames";
  export { shaders } from "./tests/xe2/shaders";
  export { runThread } from "./tests/xe2/eu";
  export { simulate } from "./tests/xe2/card/simulated";`,
  { machineInfo: () => ({ cpu: "" }) },
);

/** It mustn't be sent, and nobody's to blame. */
export class Refused extends Error {}

/** What of Mesa's isn't sent, though nothing's wrong with it. */
function refuse(shader, samples) {
  if (shader.mesa.binding_table.some((b) => b.kind === "constants"))
    throw new Refused(`Mesa's ${shader.entryPoint} has constants in memory`);
  if (shader.fragment?.sampleMask && samples === 1)
    throw new Refused(`Mesa's ${shader.entryPoint} has a mask for one sample`);
}
/** Whether a shader may be sent, by its instructions alone; and whether it has a loop. */
export function look(shader, samples) {
  if (shader.mesa !== undefined) refuse(shader, samples);
  const { insts, at } = g.instructions(shader.code);
  const last = insts.at(-1);
  if (last?.send?.eot !== true)
    throw new Error("its last instruction isn't its end");
  const size = at.at(-1) + 16;
  let loops = false;
  insts.forEach((i, n) => {
    for (const to of [i.jip, i.uip]) {
      if (to === 0) continue;
      if (at[n] + to < 0 || at[n] + to > size)
        throw new Error(`instruction ${n} goes out of it`);
      if (to < 0) loops = true;
    }
  });
  return loops;
}

const modules = new Map();
const made = new Map();
/** Ours, which waits after everything ("all"), or as it is ("ours"): each once, however many jobs have it. */
const ours = (by) => (code, entryPoint, samples, turns) => {
  const key = `${by} ${turns} ${nameOf(code, entryPoint, samples)}`;
  let s = made.get(key);
  if (s !== undefined) return s;
  let m = modules.get(code);
  if (m === undefined) modules.set(code, (m = g.parseWgsl(code)));
  s = g.compileShader(m, entryPoint, {
    ...{ samples, turns, check: true },
    waits: by === "all" ? "all" : "needed",
  });
  made.set(key, s);
  return s;
};
/**
 * Who makes a job's shaders: ours(), or Mesa's compiler ("mesa"), in whose
 * place ours makes those of its that mustn't be sent, if they may be `mixed`:
 * `instead` has their names then.
 */
function compiler(by, mixed, instead) {
  const own = ours(by === "mesa" ? "ours" : by);
  if (by !== "mesa") return own;
  return (code, entryPoint, samples, turns) => {
    try {
      const s = mesa(code, entryPoint, samples, turns);
      look(s, samples);
      return s;
    } catch (e) {
      if (!mixed || !(e instanceof Refused)) throw e;
      instead.add(entryPoint);
      return own(code, entryPoint, samples, turns);
    }
  };
}

/** The turns a thread may do where it's tried whether it ends, and how many instructions the longest of them may have. */
const FEW = 128;
const TURN = 1000;
/** Whether one shader is another but for how many turns it may do: the number of them is all there is to it. */
function onlyCounts(shader, few) {
  const [a, b] = [shader.code, few.code];
  if (a.length !== b.length) return false;
  return a.every((x, i) => x === b[i] || x - b[i] === TURNS - FEW);
}
/** What may be in a buffer if something's wrong with it, a word each: nothing, ones, anything, and boxes that every ray meets, whose children are the first one again. */
const next = random(5);
const WRONG = [
  () => 0,
  () => 0xffffffff,
  () => Math.floor(next() * 2 ** 32),
  (i) => (i % 4 === 3 ? 0 : (i >> 2) % 2 === 0 ? 0xc9742400 : 0x49742400),
];
const ended = new Set();
/**
 * That a shader with a loop ends, whatever it reads: a thread of it that was
 * drawn is run again, with that in its place. It's `few` that is run, which is
 * the same with fewer turns: the simulated EU isn't fast.
 */
export function ends({ shader, outputs, world, given, samples }, by, few) {
  const key = crypto.createHash("sha256").update(shader.code).digest("hex");
  if (ended.has(key) || !look(shader, samples)) return;
  if (!onlyCounts(shader, few))
    throw new Error(`${shader.entryPoint} is another with fewer turns`);
  const most = few.code.length / 4 + FEW * TURN;
  for (const word of WRONG)
    for (const all of [false, true]) {
      const kinds = shader.surfaces.filter((s) => all || s.kind === "storage");
      const known = new Set(kinds.map((s) => `${s.group}.${s.binding}`));
      const buffers = [...world.buffers].map(([k, words]) => [
        k,
        known.has(k) ? words.map((_, i) => word(i)) : words,
      ]);
      const around = { ...world, buffers: new Map(buffers) };
      // (It throws at more than so many.)
      g.runThread(few, outputs, around, given, {
        ...{ samples, most, trusted: by === "mesa" },
      });
    }
  ended.add(key);
}

/** An entry point of a module's, for a target of so many samples. */
export const nameOf = (source, entryPoint, samples) =>
  `${crypto.createHash("sha256").update(source).digest("hex").slice(0, 8)} ${entryPoint} ${samples}`;
const same = (a, b) =>
  a.stage === b.stage && Buffer.compare(bytesOf(a), bytesOf(b)) === 0;
const bytesOf = ({ code }) =>
  Buffer.from(code.buffer, code.byteOffset, code.byteLength);

const facts = (s) => ({
  ...{ stage: s.stage, entryPoint: s.entryPoint, start: s.start },
  ...{ surfaces: s.surfaces, samplers: s.samplers, scratch: s.scratch },
  ...{ vertex: s.vertex, fragment: s.fragment },
  code: bytesOf(s).toString("base64"),
});
/** As it was, of a job's description. */
export function shaderOf({ code, ...rest }) {
  const bytes = Uint8Array.from(Buffer.from(code, "base64"));
  const words = new Uint32Array(bytes.buffer);
  return {
    ...{ ...rest, code: words, lines: new Uint16Array(words.length / 4) },
    ...{ statistics: { registers: 0, spilled: 0 }, text: null },
  };
}
const without = ({ bytes, ...t }) => t;

/** The bytes that a picture takes, from its beginning to its last texel. */
function spanOf(lay) {
  const { across, down } = placesOf(lay);
  return across.reduce((a, b) => Math.max(a, b)) + down.at(-1) + 1;
}
/** Runs a batch of a memory's on the simulated card, and leaves there what it did. */
export function carryOut(batch, pieces, memory, shaders, by) {
  const ran = g.simulate(parse(decode(pieces(batch))), memory, shaders, {
    ...{ places: placesOf, trusted: by === "mesa" },
  });
  for (const { address, lay, bytes, pitch } of ran.targets) {
    const [to, { across, down }] = [memory.at(address), placesOf(lay)];
    down.forEach((o, y) =>
      across.forEach((i, x) => (to[o + i] = bytes[y * pitch + x])),
    );
  }
  for (const { address, words } of ran.writes)
    words.forEach((w, i) => memory.at(address).writeUInt32LE(w >>> 0, i * 4));
  return ran;
}

/** What came of each the first time, in whatever step: by whose code, the targets' bytes, and how many pixels hang on rounding. */
const truth = new Map();

/** Something that has to be gone when a batch has ended: its first and last commands write 0 there. */
const MARK = 0x5ca1ab1e;

export class Prover {
  /** What became of each: { file, sha, step, name, by, ... }. */
  jobs = [];
  skipped = [];
  constructor(step) {
    this.step = step;
    fs.mkdirSync(JOBS, { recursive: true });
  }

  /**
   * What `draw` draws becomes jobs, one for each batch. `draw` is given a
   * device and its GPU (`raw`: the GPU alone). `o`: what compare() takes;
   * `also`: what's looked at besides what's drawn to; `edges`: the part of
   * pixels that may be off by where edges are; `quick`: it's drawn once less;
   * `mixed`: ours where Mesa's mustn't be sent; `timed`: what's drawn is
   * timed, too (timing.mjs); `like`: another's name, of which as many pixels
   * hang on rounding; `copies`: the jobs are the copy engine's batches, and not
   * those that draw.
   */
  async record(name, by, draw, o = {}) {
    const gpu = new Gpu(() => 0);
    const shaders = [];
    const instead = new Set();
    const names = new Map();
    const fewer = new Map();
    let times = [];
    const mine = [];
    let trouble = null;
    gpu.onBatch = (batch) => {
      try {
        // (Those of its own aren't what this is about.)
        if (o.copies)
          return carryOut(batch, (b) => gpu.pieces(b), gpu, shaders, by);
        const now = times.splice(0);
        const how = { ...o, instead, names, fewer, times: now };
        mine.push(this.prove(name, by, gpu, batch, shaders, how, mine.length));
      } catch (e) {
        trouble ??= e;
        throw e;
      }
    };
    gpu.onCopies = (batch) => {
      if (!o.copies) return;
      try {
        mine.push(this.copied(name, by, gpu, batch, mine.length));
      } catch (e) {
        trouble ??= e;
        throw e;
      }
    };
    const make = compiler(by, o.mixed, instead);
    let device = null;
    const compile = (...a) => {
      try {
        const s = make(...a, TURNS);
        look(s, a[2]);
        shaders.push(s);
        names.set(s, nameOf(...a));
        fewer.set(s, () => make(...a, FEW));
        return s;
      } catch (e) {
        trouble ??= e;
        throw e;
      }
    };
    try {
      if (o.raw) await draw(gpu);
      else {
        const options = { turns: TURNS };
        ({ device } = await g.createDevice(gpu, gpu.reach, options, compile));
        gpu.odds = device.odds.address;
        if (o.timed) times = time(device);
        await draw(device, gpu);
        device.destroy();
      }
    } catch (e) {
      trouble ??= e;
    }
    trouble ??= gpu.faults.length > 0 ? new Error(gpu.faults[0]) : null;
    if (trouble instanceof Refused) {
      for (const j of mine) for (const f of j.files) fs.rmSync(f);
      this.skipped.push({ step: this.step, name, by, why: trouble.message });
      return [];
    }
    if (trouble !== null) {
      trouble.message = `${this.step}, ${name}, by ${by}: ${trouble.message}`;
      throw trouble;
    }
    if (mine.length === 0) throw new Error(`${name}: nothing was drawn`);
    this.jobs.push(...mine);
    return mine;
  }

  /** The last target of a job is also held against a picture that was drawn in another way: so far apart they may be (compare.mjs' apart()). */
  beside(job, { width, height, pixels }, { mean, far }) {
    const t = job.targets.findLast(
      (t) => t.format === 192 && t.width === width && t.height === height,
    );
    if (t === undefined) throw new Error("it has no such picture");
    const file = job.files[2].replace(/json$/, "beside");
    fs.writeFileSync(file, Buffer.from(pixels.buffer));
    job.picture = { target: job.targets.indexOf(t), file, mean, far };
    job.files.push(file);
    const about = JSON.parse(fs.readFileSync(job.files[2], "utf8"));
    fs.writeFileSync(job.files[2], JSON.stringify({ ...about, ...job }));
  }

  prove(name, by, gpu, batch, shaders, o, nth) {
    const mark = gpu.odds === undefined ? null : gpu.at(gpu.odds);
    mark?.writeUInt32LE(MARK, 0);
    const commands = parse(decode(gpu.pieces(batch)));
    judge(commands, gpu, shaders);
    // (Nobody says that: it's what's left where a command got lost.)
    if (commands.some((c) => c.name === "MI_NOOP"))
      throw new Error("there's a gap in the batch");
    const trusted = by === "mesa";
    const nthOf = `${name} ${nth}`;
    const known = truth.get(nthOf);
    const like = known ?? truth.get(`${o.like} ${nth}`);
    const again = (how) =>
      g.simulate(commands, gpu, shaders, { places: placesOf, trusted, ...how });
    const shaken =
      like !== undefined
        ? []
        : [again({ shaky: 1 }), ...(o.quick ? [] : [again({ exact: true })])];
    // (Before anything's changed.)
    const pieces = piecesOf(gpu);
    const ran = carryOut(batch, (b) => gpu.pieces(b), gpu, shaders, by);
    if (ran.faults.length > 0) throw new Error(ran.faults.join("; "));
    if (ran.longest > LONGEST)
      throw new Error(`a thread took ${ran.longest} instructions`);
    for (const b of ran.began)
      if (look(b.shader, b.samples)) ends(b, by, o.fewer.get(b.shader)());

    const targets = [...ran.targets.map(without), ...(o.also ?? [])];
    if (targets.length === 0) throw new Error("nothing comes of it");
    const expected = [];
    let from = 0;
    for (const t of targets) {
      const bytes = Buffer.from(rowsOf(gpu.at(t.address), t.lay).buffer);
      // How many pixels hang on how things are rounded.
      let loose =
        known?.loose[targets.indexOf(t)] ?? Math.max(0, ...(like?.loose ?? []));
      if (o.ulps === undefined)
        for (const s of shaken) {
          const other = s.targets.find((x) => x.address === t.address);
          if (other !== undefined)
            loose = Math.max(
              loose,
              compare(t, bytes, Buffer.from(other.bytes), o).far,
            );
        }
      const pixels = t.width * t.height;
      // (Edges are at 256ths of a pixel on the card: whatever has some may be off at a few.)
      t.allowed =
        o.ulps !== undefined || ran.draws === 0
          ? 0
          : Math.ceil(3 * loose + pixels * (o.edges ?? 0.01));
      t.loose = loose;
      t.from = from;
      from += bytes.length;
      expected.push(bytes);
      t.size = spanOf(t.lay);
      want(pieces, t.address, t.size);
    }
    // What was timed, and what the simulated card says of it: one of them is drawn before the clock's looked at.
    const often = ran.drew.filter((d) => d.times > 1);
    const times = o.times.map((t, i) => {
      const d = often[i];
      if (d?.times !== t.draws + 1 || d.fragment !== t.fragment)
        throw new Error(`${t.fragment} is timed, and ${d?.fragment} drawn`);
      want(pieces, t.address, 16);
      const { pixels, threads, steps } = d;
      const instead = o.instead.has(t.fragment);
      return { ...t, pixels, threads, steps, instead };
    });
    if (often.length !== times.length) throw new Error("some aren't timed");

    // Two compilers that know nothing of each other have to agree on it.
    if (known === undefined)
      truth.set(nthOf, {
        by,
        expected,
        loose: targets.map((t) => t.loose),
      });
    else
      targets.forEach((t, i) => {
        const { far, first } = compare(t, known.expected[i], expected[i], o);
        if (far > t.width * t.height * 0.02)
          throw new Error(
            `${known.by}'s and ${by}'s aren't the same at ${far} pixels, first at ${JSON.stringify(first)}`,
          );
      });

    // (Whose shaders, and what of them the state was told: for the stand-in, and for whoever looks for a fault.)
    const used = shaders.filter((s) =>
      pieces.some((p) => p.bytes.includes(bytesOf(s))),
    );
    return this.keep(
      gpu,
      nth,
      { batch, pieces, expected },
      {
        ...{ name, by, targets },
        ...{ within: o.within, ulps: o.ulps ?? undefined },
        ...{ draws: ran.draws, threads: ran.threads, steps: ran.steps },
        ...{ longest: ran.longest, times, instead: [...o.instead] },
        // Whose threads ran, as nameOf() has them.
        drawn: [
          ...new Set(
            shaders
              .filter((s) => ran.began.some((b) => same(b.shader, s)))
              .map((s) => o.names.get(s)),
          ),
        ],
        shaders: used.map(facts),
      },
    );
  }

  /** A batch of the copy engine's: whatever it writes to has to come out as the model has it, to the last byte. */
  copied(name, by, gpu, batch, nth) {
    gpu.at(gpu.odds).writeUInt32LE(MARK, 0);
    const commands = parse(decode(gpu.pieces(batch), "copy"));
    if (commands.length !== [...wordsOf(gpu.at(batch))].length + 1)
      throw new Error("Mesa's decoder has other commands");
    const pieces = piecesOf(gpu);
    // (What the test's GPU does again after this comes to the same.)
    const { n, written } = carryCopies(batch, gpu);
    let from = 0;
    const expected = [];
    const targets = written.map((p) => {
      const { address, size, tiling, pitch, bytes, width, height } = p;
      const lay = { tiling, pitch, bytes, width, height };
      expected.push(Buffer.from(gpu.at(address).subarray(0, size)));
      want(pieces, address, size);
      const t = { address, size, lay, exact: true, from, allowed: 0 };
      from += size;
      return t;
    });
    if (n === 0) throw new Error(`${name}: nothing's copied`);
    return this.keep(
      gpu,
      nth,
      { batch, pieces, expected, engine: "copy" },
      {
        ...{ name, by, targets, copies: n },
        ...{ draws: 0, threads: 0, steps: 0, longest: 0 },
        ...{ times: [], instead: [], drawn: [], shaders: [] },
      },
    );
  }

  /** Writes a job down: the batch and its memory, what has to come of it, and what's to know about it. */
  keep(gpu, nth, { expected, ...batch }, { shaders, name, ...more }) {
    const mark = gpu.odds ?? null;
    if (mark !== null) want(batch.pieces, mark, 4);
    const id = `${String(this.step).padStart(2, "0")}-${String(this.jobs.length + nth + 1).padStart(3, "0")}`;
    const at = path.join(JOBS, id);
    const files = [`${at}.job`, `${at}.expected`, `${at}.json`];
    writeJob(files[0], { ...batch, limit: LIMIT });
    fs.writeFileSync(files[1], Buffer.concat(expected));
    const about = {
      ...{ id, step: this.step, name: nth > 0 ? `${name} (${nth + 1})` : name },
      ...{ ...more, mark, files, picture: null },
      sha: crypto
        .createHash("sha256")
        .update(fs.readFileSync(files[0]))
        .digest("hex"),
    };
    fs.writeFileSync(files[2], JSON.stringify({ ...about, shaders }));
    return about;
  }
}

/** All that a batch can reach, as it is now. */
const piecesOf = (gpu) =>
  [...gpu.bound].map(([address, b]) => ({
    ...{ address, size: b.size, pat: b.pat, write: b.write, back: 0 },
    system: gpu.buffers.get(b.buffer).where === "system",
    bytes: Buffer.from(gpu.at(address)),
  }));
/** Has so much from an address on be given back by the card. */
function want(pieces, address, size) {
  const p = pieces.find(
    (p) => address >= p.address && address < p.address + p.size,
  );
  p.back = Math.max(p.back, address + size - p.address);
}
