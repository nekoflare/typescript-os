// Every message the desktop's shaders need, asked for as their programs (as
// front/ makes them) have it, against Mesa's for the same shader (mesa.txt):
// the same textures by the same samplers, the same buffers, the same end, in
// the same slots. Nothing's run; registers are any.
import fs from "node:fs";
import path from "node:path";
import { counting, load } from "../load.mjs";

const mod = await load(`
  export * as m from "./src/gfx/xe2/machine";
  export { shaders } from "./tests/xe2/shaders";
  export { lower } from "./src/gfx/xe2/front";
  export { surfacesOf, samplersOf } from "./src/gfx/xe2/compiled";
  export { Emitter } from "./src/gfx/xe2/emit";
  export * as memory from "./src/gfx/xe2/messages/memory";
  export * as texture from "./src/gfx/xe2/messages/texture";
  export * as payload from "./src/gfx/xe2/messages/payload";
  export { finish } from "./src/gfx/xe2/messages/finish";`);
const { m, memory, texture, payload } = mod;
const { ok, done } = counting("shaders' messages");

const mesa = new Map();
let current;
const text = fs.readFileSync(
  path.join(import.meta.dirname, "mesa.txt"),
  "utf8",
);
for (const line of text.trim().split("\n"))
  if (line.startsWith("= ")) mesa.set(line.slice(2), (current = []));
  else {
    const [op, , , lengths, ex, desc, , ...what] = line.split(" ");
    const parts = lengths.split("+").map(Number);
    current.push({ op, parts, ex, desc: Number(desc), what: what.join(" ") });
  }

const TYPES = { f32: "f", i32: "d", u32: "ud", bool: "d" };
/** All of a program's messages, in the order it has them. */
function messages(program) {
  const e = new mod.Emitter();
  const start = payload.begin(e, program);
  const surfaces = mod.surfacesOf(program);
  const samplers = mod.samplersOf(program);
  const same = (b) => (s) => s.group === b.group && s.binding === b.binding;
  const slot = (b) => surfaces.findIndex(same(b));
  const operand = (v) =>
    v.k === "const"
      ? m.imm(TYPES[v.type], v.bits)
      : m.lanes(e.lanes(`${v.id}`), TYPES[v.type]);
  const wanted = (dst) => dst.reduce((all, t, n) => all | (t ? 1 << n : 0), 0);
  const walk = (block) => {
    for (const n of block)
      if (n.k === "input") payload.readInput(e, start, program, n.input);
      else if (n.k === "load") {
        const [at, offset] = [slot(n.binding), operand(n.offset)];
        if (n.offset.k === "const")
          memory.loadPacked(e, at, offset, n.dst.length);
        else memory.loadLanes(e, at, offset, n.dst.length);
      } else if (n.k === "sample")
        texture.sample(
          e,
          slot(n.texture),
          samplers.findIndex(same(n.sampler)),
          ...[n.u, n.v, n.level].map(operand),
          wanted(n.dst),
        );
      else if (n.k === "fetch")
        texture.fetch(
          e,
          slot(n.texture),
          n.texture.multisampled,
          ...[n.x, n.y, n.level].map(operand),
          wanted(n.dst),
        );
      else if (n.k === "size") texture.textureSize(e, slot(n.texture));
      else if (n.k === "peek")
        memory.peek(e, start, n.stack, 0, operand(n.at), n.dst.length);
      else if (n.k === "poke")
        memory.poke(e, start, n.stack, 0, operand(n.at), n.values.map(operand));
      else if (n.k === "if") (walk(n.then), walk(n.else));
      else if (n.k === "loop") walk(n.body);
      else if (n.k === "finish")
        mod.finish(
          e,
          start,
          program,
          n.alive === null ? null : operand(n.alive),
          n.outputs.map(operand),
        );
  };
  walk(program.body);
  return e.insts.filter((i) => i.send !== null);
}

const set = (all) => [...new Set(all)].sort().join(" ");
const hex = (x) => `0x${x.toString(16)}`;
/**
 * What a sampler's message is of: which, the slot and the sampler, without how
 * much comes back. One of a level that isn't seen to be 0 (yet) counts as one
 * that is.
 */
const asks = (desc) => {
  const plain = (desc & ~((31 << 20) | (15 << 25))) >>> 0;
  const LZ = 26 - 7;
  return hex(((plain >>> 12) & 31) === 7 ? plain + LZ * 4096 : plain);
};
/** What's in a shader as it's written, but can't be reached: Mesa has seen that. (With one sample `one` is false.) */
const DEAD = { "triangles1-reflected": "0x3a009" };
let [compared, unwritten] = [0, false];
for (const s of mod.shaders()) {
  let program;
  try {
    program = mod.lower(s.module, s.entryPoint, s.samples);
  } catch (err) {
    if (!/ (is|are)n't written/.test(err.message)) throw err;
    unwritten = true;
    break;
  }
  // (Pipelines have a fragment shader's name; a vertex shader may be in many.)
  const module = s.name.slice(0, s.name.lastIndexOf("-"));
  const stage = s.stage === "vertex" ? "vs" : "fs";
  const theirs = mesa.get(`${s.name} ${stage}`);
  if (theirs === undefined) {
    ok(stage === "vs" || module === "hal", `Mesa has no ${s.name}`);
    continue;
  }
  compared++;
  const ours = messages(program);
  const of = (sfid) => ours.filter((i) => i.send.sfid === sfid);
  const unit = (name) => theirs.filter((t) => t.op.endsWith(name));
  const samplers = set(
    of(m.SFID.SAMPLER)
      .map((i) => asks(i.send.desc))
      .filter((x) => x !== DEAD[s.name]),
  );
  // Mesa's textureSample has derivatives, and it asks for an MCS.
  const right = set(
    unit("smpl")
      .filter((t) => !t.what.startsWith("ld_mcs"))
      .map((t) =>
        asks(t.what.startsWith("sample:") ? t.desc | (24 << 12) : t.desc),
      ),
  );
  ok(
    samplers === right,
    () => `${s.name} ${s.samples}: ${samplers}\n not ${right}`,
  );
  const slots = (all) => set(all.map(hex));
  const buffers = of(m.SFID.UGM).filter((i) => i.send.exFrom === null);
  const [has, wants] = [
    slots(buffers.map((i) => i.send.ex >>> 24)),
    slots(
      unit("ugm")
        .filter((t) => t.what.includes("bti["))
        .map((t) => Number(t.ex) >>> 24)
        // (One after all that the shader has is Mesa's own, with constants.)
        .filter((slot) => slot < mod.surfacesOf(program).length),
    ),
  ];
  ok(
    has === wants,
    () => `${s.name} ${s.samples}: buffers ${has}, not ${wants}`,
  );
  if (stage === "fs") {
    const ends = of(m.SFID.RENDER).map((i) => i.send);
    const targets = (all) => set(all.map((x) => hex(x & 0x1fffff)));
    ok(
      targets(ends.map((x) => x.desc)) ===
        targets(unit("render").map((t) => t.desc)),
      `${s.name}: its targets`,
    );
  }
}
ok(unwritten || compared === 25, `${compared} shaders compared`);
if (unwritten) console.log("(front/ isn't written.)");
done();
