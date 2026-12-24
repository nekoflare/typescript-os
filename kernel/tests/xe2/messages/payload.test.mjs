// What messages/ puts into registers around its messages: run by little.ts,
// with numbers in the registers a thread begins with, and what's sent looked
// at. And whether Mesa's gentool takes every instruction, if it's there
// (../YARDSTICK.md).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { counting, load, random } from "../load.mjs";

const { m, ir, Emitter, memory, texture, payload, finish, little } =
  await load(`
  export * as m from "./src/gfx/xe2/machine";
  export * as ir from "./src/gfx/xe2/ir";
  export { Emitter } from "./src/gfx/xe2/emit";
  export * as memory from "./src/gfx/xe2/messages/memory";
  export * as texture from "./src/gfx/xe2/messages/texture";
  export * as payload from "./src/gfx/xe2/messages/payload";
  export { finish } from "./src/gfx/xe2/messages/finish";
  export * as little from "./tests/xe2/messages/little";`);
const { ok, done } = counting("payload");
const { GRF, lanes, packed, imm } = m;
const next = random(4);
const LANES = [...Array(16).keys()];
const near = (a, b) => Math.abs(a - b) <= 1e-5 * Math.max(1, Math.abs(b));
const { bitsOf, floatOf } = ir;

const program = (stage, inputs, outputs = [], more = {}) => ({
  stage,
  entryPoint: "it",
  inputs,
  outputs,
  bindings: [],
  cells: [],
  stacks: [],
  body: [{ k: "finish", alive: null, outputs: [], line: 1 }],
  next: 0,
  ...more,
});
const varying = (location, comp, how, type = "f32") => ({
  kind: "varying",
  location,
  comp,
  how,
  type,
});
const position = (comp) => ({ kind: "position", comp, type: "f32" });

/** What an instruction names has to be within its register, and written if it isn't there from the start. */
const lists = [];
function looked(e, insts = e.insts) {
  for (const i of insts)
    for (const which of ["reads", "writes"])
      m[which](i, (t) => {
        if (t.file !== "virtual") return;
        const v = e.virtuals[t.nr];
        ok(
          t.from >= 0 && t.to <= v.bytes,
          () => `${i.op} ${which} ${v.name} ${t.from}-${t.to} of ${v.bytes}`,
        );
      });
  little.placed(e);
  lists.push(little.written(insts));
}
/** Runs what was made, with registers as `set` says. */
function ran(e, set = () => {}, { mask = 0xffff, answer } = {}) {
  looked(e);
  const eu = new little.Little(mask);
  set(eu);
  if (answer !== undefined) eu.answer = answer;
  eu.run(e.insts);
  return eu;
}
/** An operand's value in each lane, as a float or as bits. */
const of = (eu, o) =>
  LANES.map((lane) => {
    const at = o.virtual.at + o.byte + lane * 4 * (o.vstride ? 1 : 0);
    return o.type === "f" ? eu.bytes.getFloat32(at, true) : eu.word(at);
  });

// ---------------------------------------------------------------- where a pixel is

{
  const inputs = [0, 1, 2, 3].map(position);
  const p = program("fragment", inputs);
  const e = new Emitter();
  const start = payload.begin(e, p);
  const got = inputs.map((_, n) => payload.readInput(e, start, p, n));
  ok(start.payload.start === 3 && start.payload.registers === 3, "z and w");
  const squares = [10, 20, 12, 20, 65534, 4, 0, 9998];
  const eu = ran(e, (eu) => {
    squares.forEach((x, n) => eu.bytes.setUint16(40 + n * 2, x, true));
    for (const lane of LANES) {
      eu.setFloat(1 * GRF + lane * 4, lane / 16);
      eu.setFloat(2 * GRF + lane * 4, 2 ** (lane - 5));
    }
  });
  const [x, y, z, w] = got.map((o) => of(eu, o));
  for (const lane of LANES) {
    const square = (lane >> 2) * 2;
    ok(x[lane] === squares[square] + (lane & 1) + 0.5, `x ${x}`);
    ok(y[lane] === squares[square + 1] + ((lane >> 1) & 1) + 0.5, `y ${y}`);
    ok(z[lane] === lane / 16, `z ${z}`);
    ok(near(w[lane], 2 ** (5 - lane)), `w ${w}`);
  }
}

// ---------------------------------------------------------------- varyings

{
  // Three with regard to the perspective, a flat one between, one without: 20
  // components, in four registers.
  const inputs = [];
  const hows = { 7: "linear", 0: "perspective", 2: "flat", 3: "perspective" };
  for (const location of [7, 0, 2, 3, 5])
    for (let comp = 0; comp < 4; comp++)
      inputs.push(
        varying(
          location,
          comp,
          hows[location] ?? "perspective",
          location === 2 ? "u32" : "f32",
        ),
      );
  const p = program("fragment", inputs);
  const { fragment } = payload.factsOf(p);
  ok(
    fragment.inputs.map((i) => `${i.location}${i.flat ? "f" : ""}`).join() ===
      "0,2f,3,5,7",
    () => JSON.stringify(fragment.inputs),
  );
  const e = new Emitter();
  const start = payload.begin(e, p);
  ok(start.payload.start === 5 && start.payload.registers === 9, "20 of them");
  const got = inputs.map((_, n) => payload.readInput(e, start, p, n));
  const planes = Array.from({ length: 20 }, () => [next(), next(), next()]);
  const b = Array.from({ length: 4 }, () => LANES.map(() => next()));
  const eu = ran(e, (eu) => {
    planes.forEach((plane, n) =>
      plane.forEach((x, k) => {
        const at = (5 + Math.floor(n / 5)) * GRF + ((n % 5) * 3 + k) * 4;
        eu.setFloat(at, x);
      }),
    );
    b.forEach((all, n) =>
      all.forEach((x, lane) => eu.setFloat((1 + n) * GRF + lane * 4, x)),
    );
  });
  inputs.forEach((i, n) => {
    const slot = [0, 2, 3, 5, 7].indexOf(i.location);
    const [a0, a1, a2] = planes[slot * 4 + i.comp];
    const [b1, b2] = i.how === "linear" ? [b[2], b[3]] : [b[0], b[1]];
    const values = of(eu, got[n]);
    for (const lane of LANES)
      if (i.how === "flat")
        ok(values[lane] === bitsOf(a0), `flat ${i.comp}: ${values[lane]}`);
      else {
        const right = a0 + a1 * b1[lane] + a2 * b2[lane];
        ok(near(values[lane], right), `${i.location}.${i.comp}: ${values}`);
      }
  });
}

// ---------------------------------------------------------------- vertices

for (const locations of [[], [1], [4, 2, 3]]) {
  const attribute = (location, comp) => ({
    kind: "attribute",
    location,
    comp,
    type: "f32",
  });
  const inputs = [
    attribute(3, 1),
    { kind: "vertex_index", type: "u32" },
    { kind: "instance_index", type: "u32" },
    attribute(0, 0),
  ];
  const outputs = [0, 1, 2, 3].map(position);
  for (const location of locations)
    for (let comp = 0; comp < (location === 3 ? 2 : 4); comp++)
      outputs.push({ kind: "varying", location, comp, type: "f32" });
  const p = program("vertex", inputs, outputs);
  const { vertex } = payload.factsOf(p);
  ok(vertex.attributes.join() === "0,3" && vertex.system, "attributes");
  ok(vertex.entrySlots === 2 + locations.length, "slots");
  const e = new Emitter();
  const start = payload.begin(e, p);
  ok(start.payload.start === 2 && start.payload.registers === 14, "elements");
  const got = inputs.map((_, n) => payload.readInput(e, start, p, n));
  // Of every kind there may be: lanes', uniform, negated, a number.
  const uniform = e.packed("uniform", 3);
  const values = outputs.map((_, n) =>
    n % 5 === 0
      ? got[0]
      : n % 5 === 1
        ? packed(uniform, "f", 2)
        : n % 5 === 2
          ? m.negated(got[3])
          : n % 5 === 3
            ? imm("f", bitsOf(n))
            : got[1],
  );
  finish(e, start, p, null, values);
  const eu = ran(e, (eu) => {
    for (const lane of LANES) {
      eu.setWord(1 * GRF + lane * 4, 0x1000 * (lane + 1));
      eu.setFloat(2 * GRF + lane * 4, 100 + lane);
      eu.setFloat(7 * GRF + lane * 4, 200 + lane);
      eu.setWord(10 * GRF + lane * 4, 1000);
      eu.setWord(11 * GRF + lane * 4, 5000);
      eu.setWord(12 * GRF + lane * 4, lane * 3);
      eu.setWord(13 * GRF + lane * 4, 7);
    }
    eu.setFloat(uniform.at + 8, 0.75);
  });
  ok(of(eu, got[2])[9] === 5007, "the instance");
  // The URB, by lane and word.
  const urb = LANES.map(() => []);
  eu.sent.forEach((s, n) => {
    const { ex, eot, lengths } = s.inst.send;
    ok(eot === (n === eu.sent.length - 1), "the end");
    const high = [0, 1].every((k) => s.inst.src[k].virtual.high);
    ok(!eot || high, "the last one's registers");
    for (const lane of LANES) {
      ok(s.payload[0][lane] === 0x1000 * (lane + 1), "handles");
      for (let word = 0; word < lengths[1]; word++)
        urb[lane][ex / 4096 / 4 + word] = s.payload[1][word * 16 + lane];
    }
  });
  const order = [...locations].sort((a, b) => a - b);
  for (const lane of LANES) {
    const right = new Array(vertex.entrySlots * 4).fill(0);
    right[0] = 0x3c003c00;
    outputs.forEach((o, n) => {
      const slot = o.kind === "position" ? 1 : 2 + order.indexOf(o.location);
      right[slot * 4 + o.comp] = [
        bitsOf(200 + lane),
        bitsOf(0.75),
        bitsOf(-(100 + lane)),
        bitsOf(n),
        1000 + lane * 3,
      ][n % 5];
    });
    ok(urb[lane].join() === right.join(), () => `${lane}: ${urb[lane]}`);
  }
}

// ---------------------------------------------------------------- pixels

const color = (location, comp) => ({
  kind: "color",
  location,
  comp,
  type: "f32",
});
for (const targets of [0, 1, 2])
  for (const mask of [null, "lanes", "imm"])
    for (const alive of [null, "lanes", "packed", "true", "false"]) {
      const outputs = [];
      for (let n = 0; n < targets * 4; n++) outputs.push(color(n >> 2, n & 3));
      if (mask !== null) outputs.push({ kind: "sample_mask", type: "u32" });
      const p = program("fragment", [], outputs);
      const e = new Emitter();
      const start = payload.begin(e, p);
      const four = e.lanes("four", 4);
      const others = e.lanes("others", 4);
      const samples = e.lanes("samples");
      const [each, one] = [e.lanes("alive"), e.packed("alive")];
      const values = outputs.map((o, n) =>
        o.kind === "sample_mask"
          ? mask === "imm"
            ? imm("ud", 0xf)
            : lanes(samples, "ud")
          : lanes(n < 4 ? four : others, "f", n & 3),
      );
      const which = {
        lanes: lanes(each, "d"),
        packed: packed(one, "d"),
        true: imm("d", 0xffffffff),
        false: imm("d", 0),
      };
      finish(e, start, p, alive === null ? null : which[alive], values);
      const run = 0xf7ff;
      const eu = ran(
        e,
        (eu) => {
          for (let n = 0; n < 64; n++) {
            eu.setWord(four.at + n * 4, 0x100 + n);
            eu.setWord(others.at + n * 4, 0x200 + n);
          }
          for (const lane of LANES) {
            eu.setWord(samples.at + lane * 4, lane);
            eu.setWord(each.at + lane * 4, lane % 3 === 0 ? 0 : 0xffffffff);
          }
          eu.setWord(one.at, 0xffffffff);
        },
        { mask: run },
      );
      const what = `${targets} targets, ${mask}, ${alive}`;
      ok(eu.sent.length === Math.max(1, targets), what);
      // The last one's could be made in place; the other's are taken from where they are.
      if (targets > 0) {
        const [last, first] = targets === 1 ? [four, null] : [others, four];
        ok(last.hint?.byte === 0 && last.hint.of.high, `${what}: a hint`);
        ok(first === null || first.hint === null, `${what}: no copy`);
      }
      eu.sent.forEach((s, n) => {
        const { send } = s.inst;
        ok(s.inst.op === "sendc", what);
        ok(send.eot === (n === eu.sent.length - 1), `${what}: the end`);
        ok(((send.desc >> 12) & 1) === (send.eot ? 1 : 0), "the last target");
        ok((send.desc & 0xff) === n && send.ex >>> 21 === n, "which target");
        ok(
          ((send.ex >>> 20) & 1) === (targets === 0 && mask === null ? 1 : 0),
          "none",
        );
        ok(((send.ex >>> 12) & 1) === (mask === null ? 0 : 1), "a mask");
        const right = LANES.filter(
          (lane) =>
            (run >> lane) & 1 &&
            alive !== "false" &&
            (alive !== "lanes" || lane % 3 !== 0),
        );
        const lanesOf = LANES.filter((lane) => (s.lanes >> lane) & 1);
        ok(right.join() === lanesOf.join(), () => `${what}: ${lanesOf}`);
        const colors = s.payload[mask === null ? 0 : 1];
        ok(colors.length === 64, what);
        for (const lane of right) {
          for (let c = 0; c < 4; c++) {
            const value = targets === 0 ? 0 : (n + 1) * 0x100 + c * 16 + lane;
            ok(colors[c * 16 + lane] === value, () => `${what}: ${colors}`);
          }
          if (mask === null) continue;
          const pair = s.payload[0][lane >> 1];
          const got = lane & 1 ? pair >>> 16 : pair & 0xffff;
          ok(got === (mask === "imm" ? 0xf : lane), `${what}: samples ${got}`);
        }
      });
    }

// ---------------------------------------------------------------- stacks

{
  const [small, big] = [
    { id: 0, name: "small", size: 68 },
    { id: 1, name: "big", size: 1001 },
  ];
  const p = program("fragment", [], [], { stacks: [small, big, small] });
  ok(memory.stackBytes(big) === 1001 * 4, "a stack's bytes");
  const each = 2 * memory.stackBytes(small) + memory.stackBytes(big);
  const surface = 0x12345400;
  const taken = new Map();
  for (const stack of [small, big])
    for (const base of [0, 64, 0xffc0, 0x10000, 0x123440])
      for (const kind of ["lanes", "packed", "imm"])
        for (const count of [1, 2, 3, 4]) {
          const e = new Emitter();
          const start = payload.begin(e, p);
          const index = kind === "packed" ? e.packed("at") : e.lanes("at");
          const at =
            kind === "imm"
              ? imm("ud", 37)
              : (kind === "packed" ? packed : lanes)(index, "ud");
          const values = e.lanes("values", 4);
          const some = [3, 1, 2, 0].slice(0, count);
          memory.poke(
            e,
            start,
            stack,
            base,
            at,
            some.map((n) => lanes(values, "f", n)),
          );
          const back = memory.peek(e, start, stack, base, at, count);
          const run = 0xbfff;
          const scratch = new Map();
          const eu = ran(
            e,
            (eu) => {
              eu.setWord(20, surface | 0x2a5);
              for (const lane of LANES)
                if (kind === "lanes") eu.setWord(index.at + lane * 4, lane * 4);
              if (kind === "packed") eu.setWord(index.at, 37);
              for (let n = 0; n < 64; n++)
                eu.setWord(values.at + n * 4, 0x5000 + n);
            },
            {
              mask: run,
              answer(s, word) {
                const lane = word & 15;
                if (!((s.lanes >> lane) & 1)) return null;
                const extra = s.inst.send.exExtra;
                const more = ((extra >>> 19) << 4) | ((extra >>> 12) & 15);
                const from = s.payload[0][lane] + more + (word >> 4) * 4;
                return scratch.get(from) ?? 0xdead;
              },
            },
          );
          // (little.ts keeps what's sent: here's what a store does.)
          const [store, fetch] = eu.sent;
          ok(eu.sent.length === 2 && store.a0 === surface >>> 4, "the surface");
          ok(fetch.a0 === surface >>> 4, "the surface again");
          const extra = store.inst.send.exExtra;
          const more = ((extra >>> 19) << 4) | ((extra >>> 12) & 15);
          ok(more <= 0xffff, `${more}`);
          for (const lane of LANES) {
            const n = kind === "lanes" ? lane * 4 : 37;
            const right = base + lane * each + n * 4;
            for (const s of [store, fetch])
              ok(
                !((run >> lane) & 1) || s.payload[0][lane] + more === right,
                () =>
                  `${stack.name} at ${base}, ${kind}: lane ${lane} has ` +
                  `${s.payload[0][lane] + more}, not ${right}`,
              );
            ok(right % 4 === 0 && right >= base, "an address");
            const own = right - base - lane * each;
            ok(own + count * 4 <= memory.stackBytes(stack), "its end");
            some.forEach((v, k) => {
              if (!((run >> lane) & 1)) return;
              const got = store.payload[1][k * 16 + lane];
              ok(got === 0x5000 + v * 16 + lane, `what's stored: ${got}`);
            });
          }
          ok(back.bytes === count * GRF, "what comes back");
          taken.set(`${stack.name} ${kind}`, e.insts.length);
        }
  // A place that's known takes no instruction of its own.
  ok(taken.get("small imm") < taken.get("small lanes"), "a known place");
}

// ---------------------------------------------------------------- spilling

for (const count of [1, 2, 4]) {
  const insts = [
    ...memory.spill(40, count, 0x4c0, 30),
    ...memory.fill(50, count, 0x4c0, 30),
  ];
  lists.push(little.written(insts));
  const eu = new little.Little(0);
  let kept = null;
  eu.setWord(20, 0xabcdefff);
  for (let n = 0; n < count * 16; n++) eu.setWord(40 * GRF + n * 4, 77 * n);
  eu.answer = (s, word) => {
    kept ??= eu.sent[0].payload[1];
    return kept[word];
  };
  eu.run(insts);
  const [out, back] = eu.sent;
  ok(out.payload[0][0] === 0x4c0 && back.payload[0][0] === 0x4c0, "the place");
  ok(out.a0 === 0xabcdec0 && back.a0 === 0xabcdec0, `a0 ${out.a0}`);
  ok(out.lanes === 1 && back.lanes === 1, "whatever lanes run");
  for (let n = 0; n < count * 16; n++)
    ok(eu.word(50 * GRF + n * 4) === 77 * n, "what comes back");
  // Nothing but these registers, and a0's words that peek() hasn't.
  const touched = new Set();
  for (const i of insts)
    m.writes(i, (t) => {
      if (t.file === "arf") ok(t.from >= 8, "a0's own words");
      else
        for (let at = t.from; at < t.to; at += GRF)
          touched.add(Math.floor(at / GRF));
    });
  const right = [
    30,
    ...Array(count)
      .keys()
      .map((n) => 50 + n),
  ];
  ok([...touched].sort().join() === right.join(), `${[...touched]}`);
}

// ---------------------------------------------------------------- textures and buffers

{
  const e = new Emitter();
  const [x, y, s] = ["x", "y", "s"].map((n) => e.lanes(n));
  const made = [lanes(x, "d"), lanes(y, "d"), lanes(s, "d")];
  texture.fetch(e, 3, true, ...made, 15);
  texture.fetch(e, 3, true, made[0], m.negated(made[1]), imm("d", 2), 1);
  texture.fetch(e, 3, false, ...made, 15);
  texture.fetch(e, 3, false, made[0], made[1], imm("d", 0), 15);
  const uniform = e.packed("uniform", 2);
  const two = e.lanes("uv", 2);
  const [u, v] = [lanes(two, "f"), lanes(two, "f", 1)];
  const before = e.insts.length;
  texture.sample(e, 3, 1, u, v, imm("f", 0x80000000), 15);
  ok(e.insts.length === before + 1, "coordinates are taken where they are");
  texture.sample(e, 3, 1, u, v, packed(uniform, "f", 1), 15);
  texture.sample(e, 3, 1, packed(uniform, "f"), v, imm("f", 0), 15);
  const size = texture.textureSize(e, 3);
  const block = memory.loadPacked(e, 2, packed(uniform, "ud"), 32);
  memory.loadPacked(e, 2, imm("ud", 2048), 4);
  memory.loadPacked(e, 2, imm("ud", 2044), 1);
  memory.loadLanes(e, 2, packed(uniform, "ud"), 3);
  memory.loadLanes(e, 2, imm("ud", 12), 1);
  ok(size.shape === "packed" && size.bytes === 128, "a size");
  ok(block.shape === "packed" && block.bytes === 128, "a block");
  const eu = ran(e, (eu) => {
    for (const lane of LANES) {
      eu.setWord(x.at + lane * 4, lane - 2);
      eu.setWord(y.at + lane * 4, lane * 100);
      eu.setWord(s.at + lane * 4, lane & 3);
      eu.setFloat(two.at + lane * 4, lane / 8);
      eu.setFloat(two.at + 64 + lane * 4, lane / 4);
    }
    eu.setWord(uniform.at, 0x40);
    eu.setFloat(uniform.at + 4, 0.5);
  });
  const halves = (s) => {
    const all = [...s.payload[0], ...s.payload[1]];
    return (n, lane) => {
      const word = all[n * 16 + (lane >> 1)];
      return lane & 1 ? word >>> 16 : word & 0xffff;
    };
  };
  const [several, other, level, plain, , sampled, flat, asked, ...loads] =
    eu.sent;
  const slices = [0xe4, 0, 0, 0];
  for (const lane of LANES) {
    const first = halves(several);
    const second = halves(other);
    const right = [lane & 3, ...slices, (lane - 2) & 0xffff, lane * 100];
    right.forEach((r, n) =>
      ok(first(n, lane) === r, `${n}: ${first(n, lane)}`),
    );
    ok(second(0, lane) === 2, "a sample that's known");
    ok(second(6, lane) === ((-lane * 100) & 0xffff), `-y ${second(6, lane)}`);
    ok(level.payload[1][lane] === lane * 100, "y");
    ok(level.payload[1][16 + lane] === (lane & 3), "the level is last");
    ok(plain.payload[0][lane] === (lane - 2) >>> 0, "x");
    ok(floatOf(sampled.payload[0][lane]) === 0.5, "the level is first");
    ok(floatOf(sampled.payload[1][lane]) === lane / 8, "u");
    ok(floatOf(sampled.payload[1][16 + lane]) === lane / 4, "v");
    ok(flat.payload[0][lane] === 0x40, "u, the same for all");
  }
  ok(asked.payload[0][0] === 0 && asked.lanes === 1, "of the first level");
  const [a, b, c, d, k] = loads;
  ok(a.payload[0][0] === 0x40 && a.inst.send.ex === 0x02000000, "a block");
  ok(b.payload[0][0] === 2048 && b.inst.send.ex === 0x02000000, "far away");
  ok(c.payload[0][0] === 0 && c.inst.send.ex === 0x027fc000, "near");
  ok(d.payload[0][5] === 0x40 && k.payload[0][5] === 12, "each lane's own");
}

// ---------------------------------------------------------------- what gentool says

const gentool = path.join(
  process.env.XE2_MESA ??
    path.join(os.homedir(), ".cache/jsos-staged/xe2-mesa"),
  "build/src/intel/compiler/gen/gentool",
);
if (fs.existsSync(gentool)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xe2-messages-"));
  const [asm, code] = ["asm", "code"].map((x) => path.join(dir, x));
  const lines = [...new Set(lists.join("\n").split("\n"))];
  // (One that has nothing after it in the program is as good as any here.)
  fs.writeFileSync(asm, `${lines.join("\n")}\n`);
  const r = spawnSync(gentool, ["asm", "-p", "bmg", asm, "-o", code], {
    encoding: "utf8",
  });
  const all = `${r.stdout}${r.stderr}`.split("\n");
  const bad = all.flatMap((l, n) =>
    /ERROR|rror:/.test(l) ? [`${all[n - 1]}\n  ${l}`] : [],
  );
  ok(r.status === 0, () => `gentool: ${bad.slice(0, 5).join("\n") || all[0]}`);
  if (process.env.SHOW) console.log(all.join("\n"));
  console.log(`gentool looked at ${lines.length} instructions`);
  fs.rmSync(dir, { recursive: true });
} else console.log("(There's no gentool here.)");
done();
