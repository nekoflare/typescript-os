// Registers given out to random code, run before and after (run.ts): whatever
// a lane reads has to be the same. SEED and COUNT in the environment: another
// beginning, and how many programs.
import { counting, load, random } from "../load.mjs";

const {
  m,
  r,
  checkPlaces,
  spill,
  fill,
  randomCode,
  run,
  compare,
  inst,
  Emitter,
} = await load(`
  export * as m from "./src/gfx/xe2/machine";
  export * as r from "./src/gfx/xe2/registers";
  export { checkPlaces } from "./src/gfx/xe2/registers/check";
  export { spill, fill } from "./src/gfx/xe2/messages/memory";
  export { instruction as inst, Emitter } from "./src/gfx/xe2/emit";
  export { randomCode } from "./tests/xe2/registers/random";
  export { run, compare } from "./tests/xe2/registers/run";`);
const { ok, done } = counting("registers");
const { GRF, HIGH } = m;
const seed = Number(process.env.SEED ?? 1);
const count = Number(process.env.COUNT ?? 200);

/** A spill and a fill that write all that they may, a0's first word included. */
const one = { exec: 1, noMask: true };
const mine = (kind) => (first, n, at, spare) => {
  const [temp, r0] = [m.scalar(m.grf(spare, "ud")), m.scalar(m.grf(0, "ud"))];
  const own = m.grf(first, "ud");
  const send = {
    sfid: m.SFID.UGM,
    desc: 0,
    descFrom: null,
    ex: 0,
    exFrom: m.address(0),
    exExtra: 0,
    bindless: true,
    lengths: kind === "spill" ? [1, n, 0] : [1, 0, n],
    eot: false,
    pure: false,
    what: kind,
  };
  return [
    inst("and", m.to(temp), [r0, m.imm("ud", 0xfc00)], one),
    inst("mov", m.to(m.address(0)), [temp], one),
    inst(
      "send",
      kind === "spill" ? m.nothing() : m.to(own),
      [temp, kind === "spill" ? own : m.nothing()],
      { ...one, send },
    ),
  ];
};
/** They note what they were asked for, for run(). */
function noting(memory) {
  const moves = new Map();
  const note = (kind) => (first, n, at, spare) => {
    const made = memory[kind](first, n, at, spare);
    made.forEach((i, k) =>
      moves.set(
        i,
        k === made.length - 1 ? { kind, first, count: n, at, spare } : null,
      ),
    );
    return made;
  };
  return { moves, spill: note("spill"), fill: note("fill") };
}

const copyOf = (insts) =>
  insts.map((i) => ({
    ...i,
    src: i.src.slice(),
    send: i.send && { ...i.send },
  }));

/** What the hardware or the contract doesn't let be, whoever reads what. */
function shapes(before, code, registers, scratch, moves) {
  const wrong = [];
  code.insts.forEach((i, at) => {
    const all = [i.dst, ...i.src, i.send?.exFrom, i.send?.descFrom];
    if (all.some((o) => o?.file === "virtual"))
      wrong.push(`${at}: a virtual register is left`);
    const used = [];
    const note = (t) => t.file === "grf" && used.push([t.from, t.to]);
    m.reads(i, note);
    const read = used.length;
    m.writes(i, note);
    for (const [from, to] of used)
      if (from < 0 || to > 128 * GRF) wrong.push(`${at}: beyond the last one`);
    if (i.send !== null)
      used.forEach(([a, b], n) =>
        used.forEach(([c, d], k) => {
          if (n < k && a < d && c < b)
            wrong.push(`${at}: ${k < read ? "both payloads" : "its result"}`);
        }),
      );
    // No lane may read what another one writes, in what isn't read at once.
    if (i.send === null && i.dst?.file === "grf")
      for (const o of i.src) {
        if (o.file !== "grf") continue;
        const place = (x, value) =>
          x.nr * GRF + x.byte + value * m.SIZE[x.type];
        for (let a = 0; a < i.exec; a++)
          for (let b = 0; b < i.exec; b++) {
            const to = place(i.dst, a * i.dst.hstride);
            const row = Math.floor(b / o.width) * o.vstride;
            const from = place(o, row + (b % o.width) * o.hstride);
            const apart =
              to + m.SIZE[i.dst.type] <= from || from + m.SIZE[o.type] <= to;
            if (a !== b && !apart) wrong.push(`${at}: lane ${b} reads ${a}'s`);
          }
      }
    if (i.send?.eot && i.src[0].nr < HIGH) wrong.push(`${at}: the end's low`);
  });
  for (const v of before) {
    const now = code.virtuals[v.id];
    if (v.fixed && now.at !== v.at) wrong.push(`${v.name} was moved`);
    if (v.fixed || now.at < 0) continue;
    const align = v.shape === "lanes" ? GRF : v.align;
    if (now.at % align !== 0) wrong.push(`${v.name} is at ${now.at}`);
    const end = Math.ceil((now.at + v.bytes) / GRF);
    if (v.high ? now.at < HIGH * GRF || end > 128 : end > registers)
      wrong.push(`${v.name} is in r${end - 1}`);
  }
  const taken = [];
  for (const move of moves.values())
    if (move !== null) {
      const { at, count: n, first, spare } = move;
      if (at < scratch || at % GRF !== 0 || at + n * GRF > code.scratch)
        wrong.push(`scratch memory at ${at}`);
      if (![1, 2, 4].includes(n) || Math.max(first + n, spare + 1) > 128)
        wrong.push(`${n} registers from r${first}`);
      taken.push(move);
    }
  return wrong;
}

// Some made by hand, for what's rare in those made at random.
{
  const { lanes, packed, to, nothing, imm } = m;
  /** What `build` makes, on registers. */
  const small = (build) => {
    const e = new Emitter();
    const start = e.fixed("header", "packed", 0, GRF);
    const made = build(e, start);
    e.insts.forEach((i, n) => (i.line = n + 1));
    const code = { insts: e.insts, virtuals: e.virtuals, scratch: 0 };
    const used = r.allocate(code, 128, true);
    return { ...made, code, used };
  };
  const set = (e, v, ...src) =>
    e.emit("add", to(lanes(v, "f")), [
      ...src.map((s) => lanes(s, "f")),
      ...[imm("f", 1), imm("f", 2)].slice(src.length),
    ]);
  const flag = (e) =>
    e.emit("cmp", nothing("f"), [imm("f", 0), imm("f", 1)], { condition: "l" });
  const predicate = { flag: 0, inverse: false, how: "normal" };
  const leave = (e) => (flag(e), e.emit("break", null, [], { predicate }));

  // A lane that leaves the inner loop at once reads what the turn before left.
  let s = small((e) => {
    const [v, w, all] = ["v", "w", "all"].map((n) => e.lanes(n));
    set(e, all);
    e.emit("do", null, []);
    e.emit("do", null, []);
    leave(e);
    set(e, v);
    e.emit("while", null, []);
    set(e, all, all, v);
    set(e, w);
    set(e, all, all, w);
    leave(e);
    e.emit("while", null, []);
    set(e, all, all);
    return { v, w };
  });
  ok(s.v.at !== s.w.at, "a value kept from turn to turn is overwritten");

  // One that's written in each turn before it's read isn't kept; nor is what
  // dies in an instruction kept from its result.
  s = small((e) => {
    const [v, w, all] = ["v", "w", "all"].map((n) => e.lanes(n));
    set(e, all);
    e.emit("do", null, []);
    set(e, v);
    set(e, w, v);
    set(e, all, all, w);
    leave(e);
    e.emit("while", null, []);
    set(e, all, all);
    return {};
  });
  ok(s.used.registers === 2, `${s.used.registers} registers, not 2`);

  // What the other side of an if needs stays.
  s = small((e) => {
    const [v, w, all] = ["v", "w", "all"].map((n) => e.lanes(n));
    set(e, all);
    set(e, v);
    flag(e);
    e.emit("if", null, [], { predicate });
    set(e, w);
    set(e, all, all, w);
    e.emit("else", null, []);
    set(e, all, all, v);
    e.emit("endif", null, []);
    set(e, all, all);
    return { v, w };
  });
  ok(s.v.at !== s.w.at, "an if's one side overwrites what's the other's");

  // Four values that go into a last message are made where it wants them.
  s = small((e) => {
    const values = [0, 1, 2, 3].map((n) => e.lanes(`value ${n}`));
    for (const v of values) set(e, v);
    const all = e.lanes("all", 4, true);
    values.forEach((v, n) =>
      e.emit("mov", to(lanes(all, "f", n)), [lanes(v, "f")]),
    );
    e.emit("add", nothing("f"), [lanes(all, "f"), lanes(all, "f", 3)]);
    return { all };
  });
  ok(
    s.code.insts.length === 5 && s.all.at >= HIGH * GRF,
    `${s.code.insts.length} instructions, not 5`,
  );
}

let [spilled, moved, gone, fewest, most, plain] = [0, 0, 0, 128, 0, 0];
const caught = [1, 2].map(() => ({ run: 0, check: 0, both: 0, none: 0 }));
for (let n = 0; n < count; n++) {
  const own = seed * 100000 + n;
  const dice = random(own);
  const below = (k) => Math.floor(dice() * k);
  const shape = {
    size: [20, 60, 150, 400][n % 4],
    live: [3, 8, 20, 45][below(4)],
    depth: 1 + below(4),
    // (Not with a spill() that writes the same part of a0.)
    stacks: n % 3 === 0,
  };
  // As many as there are, or hardly enough: 11 are taken at the start already.
  const registers = [128, 128, 64, 40, 28, 24][below(6)];
  const memory = noting(
    shape.stacks
      ? { spill, fill }
      : { spill: mine("spill"), fill: mine("fill") },
  );
  const code = randomCode(dice, shape);
  const scratch = code.scratch;
  const before = code.virtuals.map((v) => ({ ...v }));
  const virtual = copyOf(code.insts);
  const what = `program ${own}, ${registers} registers`;
  let used;
  try {
    // (What's packed hardly ever has to go by itself, being so small.)
    const away = code.virtuals.filter(
      (v) => n % 5 === 0 && !v.high && !(v.fixed && v.at < GRF) && dice() < 0.4,
    );
    used = r.allocateWith(code, registers, true, memory, new Set(away));
  } catch (e) {
    ok(false, `${what}: ${process.env.STACK ? e.stack : e}`);
    continue;
  }
  // (It was asked for one of each to see what they're like, too.)
  const there = new Set(code.insts);
  for (const i of memory.moves.keys())
    if (!there.has(i)) memory.moves.delete(i);
  const wrong = shapes(before, code, registers, scratch, memory.moves);
  ok(wrong.length === 0, () => `${what}: ${wrong[0]}`);
  const left = new Set(
    code.insts.filter((i) => !memory.moves.has(i)).map((i) => i.line),
  );
  const missing = virtual.filter((i) => !left.has(i.line));
  ok(
    missing.every((i) => i.op === "mov"),
    `${what}: an instruction is gone that's no mov`,
  );
  const lines = new Set(missing.map((i) => i.line));
  for (const s of [1, 2]) {
    const right = run(virtual, before, null, own + s);
    const got = run(
      code.insts,
      before.filter((v) => v.fixed),
      memory.moves,
      own + s,
    );
    const bad = compare(right, got, lines);
    ok(bad === "", () => `${what}: ${bad}`);
  }
  if (used.spilled > 0) spilled++;
  if (registers === 128 && used.spilled === 0) plain++;
  moved += used.spilled;
  gone += missing.length;
  fewest = Math.min(fewest, used.registers);
  most = Math.max(most, used.registers);
}
console.log(
  `${count} programs, ${spilled} with ${moved} values in scratch memory; ${gone} mov's gone; ${fewest} to ${most} registers`,
);

// The same, and then something's made wrong: one is moved to where it
// shouldn't be; or, of others that have hardly enough registers, a spill or a
// fill is left out. check() has to see all that run() does.
for (let n = 0; n < 2 * count; n++) {
  const own = seed * 100000 + 50000 + n;
  const dice = random(own);
  const below = (k) => Math.floor(dice() * k);
  const less = n % 2 === 1;
  const shape = { size: 60, live: 12, depth: 3, stacks: false };
  const code = randomCode(dice, shape);
  const before = code.virtuals.map((v) => ({ ...v }));
  const virtual = copyOf(code.insts);
  const memory = noting({ spill: mine("spill"), fill: mine("fill") });
  const registers = less ? 24 : 128;
  const away = new Set(
    code.virtuals.filter((v) => less && !v.high && !v.fixed && dice() < 0.3),
  );
  const made = r.giveOut(code, registers, r.besides(memory), away);
  const { steps, stay } = made;
  memory.moves.clear();
  let what = "";
  if (less) {
    const moves = [...steps.keys()].filter((k) => steps[k].kind !== "inst");
    if (moves.length === 0) continue;
    const [gone] = steps.splice(moves[below(moves.length)], 1);
    what = `that a ${gone.kind} of ${gone.of.name} isn't there`;
  } else {
    const some = code.virtuals.filter((v) => !v.fixed && !v.high && v.at >= 0);
    const v = some[below(some.length)];
    const other = some[below(some.length)];
    v.at = Math.floor(other.at / GRF) * GRF;
    if (v.at + v.bytes > 128 * GRF) continue;
    what = `${v.name} at ${v.at}`;
  }
  let seen = false;
  try {
    checkPlaces(steps, code.virtuals, registers, stay);
  } catch (e) {
    if (e.name !== "CompilerError") throw e;
    seen = true;
  }
  code.insts = r.toReal(steps, memory);
  const left = new Set(
    code.insts.filter((i) => !memory.moves.has(i)).map((i) => i.line),
  );
  const lines = new Set(
    virtual.filter((i) => !left.has(i.line)).map((i) => i.line),
  );
  let how = "";
  const bad = [1, 2, 3].some((s) => {
    const right = run(virtual, before, null, own + s);
    const fixed = before.filter((o) => o.fixed);
    const got = run(code.insts, fixed, memory.moves, own + s);
    return (how = compare(right, got, lines)) !== "";
  });
  caught[n % 2][bad ? (seen ? "both" : "run") : seen ? "check" : "none"]++;
  ok(!bad || seen, `program ${own}: check() misses ${what}: ${how}`);
}
caught.forEach((c, n) => {
  console.log(
    `${n === 0 ? "one moved" : "one left out"}: ${c.both} seen by both, ${c.check} by check() alone, ${c.none} harmless`,
  );
  ok(c.both > count / 5, "hardly any of them are wrong");
});
done();
