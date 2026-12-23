// Our messages' descriptors, field by field, against those in Mesa's code for
// the same shaders (mesa.txt, which mesa.mjs makes): each of Mesa's that's of
// a kind we have is asked for with the same arguments, which are read from
// what gentool says of it.
import fs from "node:fs";
import path from "node:path";
import { counting, load } from "../load.mjs";

const { m, Emitter, memory, texture, payload, finish, samples } = await load(`
  export * as m from "./src/gfx/xe2/machine";
  export { Emitter } from "./src/gfx/xe2/emit";
  export * as memory from "./src/gfx/xe2/messages/memory";
  export * as texture from "./src/gfx/xe2/messages/texture";
  export * as payload from "./src/gfx/xe2/messages/payload";
  export { finish } from "./src/gfx/xe2/messages/finish";
  export { samples } from "./tests/xe2/samples";`);
const { ok, done } = counting("descriptors");

const UNITS = { render: 5, smpl: 2, urb: 6, ugm: 15 };
const shaders = new Map();
let current;
const mesa = path.join(import.meta.dirname, "mesa.txt");
for (const line of fs.readFileSync(mesa, "utf8").trim().split("\n")) {
  if (line.startsWith("= ")) {
    shaders.set(line.slice(2), (current = []));
    continue;
  }
  const [op, exec, how, lengths, ex, desc, end, ...what] = line.split(" ");
  const [instruction, unit] = op.split(".");
  const [first, second, back] = lengths.split("+").map(Number);
  // (Only UGM's haven't the second half's length in the extended one.)
  const own = unit === "ugm" ? 0 : second << 6;
  const indirect = ex.endsWith("a0");
  current.push({
    text: what.join(" "),
    fields: {
      op: instruction,
      sfid: UNITS[unit],
      exec: Number(exec),
      noMask: how === "all",
      payload: first + second,
      split: first,
      back,
      // Without the payload's length, which split and payload have.
      desc: (Number(desc) & ~(15 << 25)) >>> 0,
      indirect,
      ex: indirect
        ? Number(ex.split(":")[ex.includes(":") ? 0 : 1] ?? 0)
        : (Number(ex) - own) >>> 0,
      eot: end === "end",
    },
  });
}
ok(shaders.size === 54, `${shaders.size} shaders`);

const fieldsOf = (i) => ({
  op: i.op,
  sfid: i.send.sfid,
  exec: i.exec,
  noMask: i.noMask,
  payload: i.send.lengths[0] + i.send.lengths[1],
  split: i.send.lengths[0],
  back: i.send.lengths[2],
  desc: (i.send.desc & ~(15 << 25)) >>> 0,
  indirect: i.send.exFrom !== null,
  ex: i.send.exFrom === null ? i.send.ex : i.send.exExtra,
  eot: i.send.eot,
});
const show = (x) => (typeof x === "number" ? `0x${x.toString(16)}` : x);
/** Mesa's two compilers cut payloads in two differently, or not: `split` counts only where they don't. */
function same(what, ours, theirs, but = []) {
  for (const [field, right] of Object.entries(theirs)) {
    if (but.includes(field)) continue;
    ok(
      ours[field] === right,
      () => `${what}: ${field} is ${show(ours[field])}, not ${show(right)}`,
    );
  }
}
/** That of one message, made by `make`; its lengths have to be in its descriptor, too. */
function made(make) {
  const e = new Emitter();
  const given = make(e);
  const list = Array.isArray(given) ? given : e.insts;
  const sends = list.filter((i) => i.send !== null);
  for (const { send } of sends) {
    const { desc, lengths } = send;
    const said = [(desc >>> 25) & 15, lengths[1], (desc >>> 20) & 31];
    ok(said.join() === lengths.join(), `${send.what}: ${said}, ${lengths}`);
  }
  return sends;
}
const one = (make) => fieldsOf(made(make)[0]);

const [stage, stack] = [samples()[3], { id: 0, name: "stack", size: 68 }];
stage.stacks = [stack];
const number = (x) => (x === undefined ? 0 : Number(x.slice(2)));
const ud = (x) => m.imm("ud", x);
const each = (e, type) => m.lanes(e.lanes("value"), type);

/** By what gentool says: what of ours it is, and which fields are Mesa's own choice. */
const KINDS = [
  [
    /^load\.ugm\.d32(?:x(\d+))?t\.a32\.bti\[(\d+)\](\[A\+\w+\])?$/,
    ([, count, slot, more]) =>
      one(
        (e) =>
          void memory.loadPacked(
            e,
            +slot,
            ud(number(more?.slice(1, -1))),
            +count,
          ),
      ),
  ],
  [
    // (An offset that's in the message we add before.)
    /^load\.ugm\.d32(?:x(\d+))?\.a32\.bti\[(\d+)\](\[A\+\w+\])?$/,
    ([, count = 1, slot, more]) => {
      const f = one(
        (e) => void memory.loadLanes(e, +slot, each(e, "ud"), +count),
      );
      return { ...f, ex: f.ex + number(more?.slice(1, -1)) * 4096 };
    },
  ],
  [
    /^(load|store)\.ugm\.d32\.a32\.ss\[a0\](\[A\+\w+\])?$/,
    ([, which, more]) =>
      one((e) => {
        const start = payload.begin(e, stage);
        const at = number(more?.slice(1, -1));
        // As much of it by the stack's beginning as there can be, and the rest by the index.
        const [base, index] = [at - (at % 64), ud((at % 64) / 4)];
        if (which === "load") memory.peek(e, start, stack, base, index, 1);
        else memory.poke(e, start, stack, base, index, [each(e, "f")]);
      }),
    // brw spills whole registers so, too, where we have a block's message.
    (f) => (f.noMask ? ["noMask"] : []),
  ],
  [
    /^load\.ugm\.d32x(\d+)t\.a32\.ss\[a0\]$/,
    ([, count]) => one(() => memory.fill(40, count / 16, 128, 30)),
  ],
  [
    /^sample_lz:u,v,r,ai \(16\) bti\((\d+)\) using sampler index (\d+)$/,
    ([, slot, sampler], back) =>
      one((e) => {
        const [u, v] = [each(e, "f"), each(e, "f")];
        const wanted = (1 << back) - 1;
        texture.sample(e, +slot, +sampler, u, v, m.imm("f", 0), wanted);
      }),
  ],
  [
    /^(ld_lz:u,v,r|ld:u,v,lod,r|ld2dms_w:\S+) \(16\) bti\((\d+)\) using/,
    ([, which, slot], back) =>
      one((e) => {
        const [x, y] = [each(e, "d"), each(e, "d")];
        const level = which.startsWith("ld_lz") ? m.imm("d", 0) : each(e, "d");
        const several = which.startsWith("ld2dms");
        const wanted = 1 << (back - 1);
        texture.fetch(e, +slot, several, x, y, level, wanted);
      }),
    // jay: three registers and four.
    (f) => (f.split === 3 ? ["split"] : []),
  ],
  [
    /^resinfo:lod \((1|16)\) bti\((\d+)\)/,
    ([, , slot]) => one((e) => void texture.textureSize(e, +slot)),
    // brw asks for all lanes.
    (f) => (f.exec === 16 ? ["exec", "noMask"] : []),
  ],
];
/** What we don't have: textureSample's own, with derivatives; and what an MCS says. */
const NOT_OURS = [/^sample:/, /^ld_mcs:/];

const counted = new Map();
const count = (kind) => counted.set(kind, (counted.get(kind) ?? 0) + 1);
const nothingOf = (kind, comp) => ({ kind, comp, type: "f32" });
for (const [shader, messages] of shaders) {
  const last = [];
  for (const { text, fields } of messages) {
    if (fields.sfid === UNITS.render || fields.sfid === UNITS.urb) {
      last.push(fields);
      continue;
    }
    if (NOT_OURS.some((r) => r.test(text))) {
      count("not ours");
      continue;
    }
    const kind = KINDS.find(([r]) => r.test(text));
    if (!ok(kind !== undefined, `${shader}: ${text} isn't known`)) continue;
    const ours = kind[1](kind[0].exec(text), fields.back);
    same(`${shader}, ${text}`, ours, fields, kind[2]?.(fields) ?? []);
    count(text.split(/[ :[]/)[0].replace(/\d+(?=t?\.a32)/, "N"));
  }
  // The end, as a whole: a program with as many outputs, and all it sends.
  const outputs = [];
  const program = { ...samples()[1], outputs, inputs: [], bindings: [] };
  program.stage = shader.endsWith(" vs") ? "vertex" : "fragment";
  if (program.stage === "vertex") {
    for (let i = 0; i < 4; i++) outputs.push(nothingOf("position", i));
    // (Each has one varying, or none.)
    if (last.some((f) => f.ex !== 0))
      outputs.push({ ...nothingOf("varying", 0), location: 0 });
  } else {
    const masked = last.some((f) => f.ex & (1 << 12));
    const targets = Math.max(...last.map((f) => f.desc & 0xff)) + 1;
    for (let i = 0; i < targets * 4; i++)
      outputs.push({ ...nothingOf("color", i & 3), location: i >> 2 });
    if (masked) outputs.push({ kind: "sample_mask", type: "u32" });
  }
  const sends = made((e) => {
    const start = payload.begin(e, program);
    const values = outputs.map((o) => each(e, o.type === "u32" ? "ud" : "f"));
    finish(e, start, program, null, values);
  }).map(fieldsOf);
  for (const theirs of last) {
    const ours = sends.find((f) => f.ex === theirs.ex);
    if (!ok(ours !== undefined, `${shader}: nothing for ${show(theirs.ex)}`))
      continue;
    // jay: a color in two halves.
    const but = theirs.split === 2 ? ["split"] : [];
    same(`${shader}, the end`, ours, theirs, but);
    count(program.stage);
  }
  const different = new Set(last.map((f) => f.ex)).size;
  ok(sends.length === different, `${shader}: ${sends.length} at the end`);
  ok(sends.at(-1).eot && sends.filter((f) => f.eot).length === 1, "one end");
}
console.log(
  [...counted].map(([kind, n]) => `${kind.padEnd(24)} ${n}`).join("\n"),
);

// What Mesa's code for these shaders has none of, as Intel's own compiler
// (ocloc, for bmg) has it, for 16 lanes and a slot instead of an offset.
const hexes = (make) =>
  made(make).map((i) => `${show(i.send.desc)} ${show(i.send.exExtra)}`);
for (const [n, count, store, load] of [
  [0, 1, 0x4200d504, 0x4210d500],
  [1, 2, 0x4200e504, 0x4220e500],
  [2, 4, 0x4200f504, 0x4240f500],
]) {
  const [out] = made(() => memory.spill(40, count, 64 * n, 30));
  const [back] = made(() => memory.fill(40, count, 64 * n, 30));
  ok(out.send.desc === store, `spill x${count}: ${show(out.send.desc)}`);
  ok(back.send.desc === load, `fill x${count}: ${show(back.send.desc)}`);
}
const sampled = hexes((e) => {
  const [u, v, level] = [each(e, "f"), each(e, "f"), each(e, "f")];
  texture.sample(e, 5, 3, u, v, level, 15);
});
ok(sampled[0] === "0x2422305 0x0", `sample_l: ${sampled}`);
// Its extended immediate for A-0x10000 and A-0xFF80.
const { stateAt } = await load(
  `export { stateAt } from "./src/gfx/xe2/messages/send"`,
);
ok(stateAt(-0x10000) === 0x80000000, show(stateAt(-0x10000)));
ok(stateAt(-0xff80) === 0x80400000, show(stateAt(-0xff80)));
ok(stateAt(0x3a40) === 0x1d200000, show(stateAt(0x3a40)));
done();
