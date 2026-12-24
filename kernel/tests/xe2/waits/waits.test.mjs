// waits/ of the compiler: what it says for single cases; and for programs by
// chance, that a checker that goes another way (check.ts) finds nothing that
// isn't waited for. Then waits are taken away, one after another, to see that
// the checker would have found it.
import { counting, load, random } from "../load.mjs";

const { addWaits, m, c, p, instruction, ONE } = await load(`
  export { addWaits } from "./src/gfx/xe2/waits";
  export * as m from "./src/gfx/xe2/machine";
  export * as c from "./tests/xe2/waits/check";
  export * as p from "./tests/xe2/waits/programs";
  export { instruction, ONE } from "./src/gfx/xe2/emit";`);
const { ok, done } = counting("waits");

const annotate = (insts, how = "needed") => {
  const code = { insts: insts.map((i) => ({ ...i })) };
  addWaits(code, how);
  return code.insts;
};
const STRICT = { branches: true, strict: true };

// ---------------------------------------------------------------- single cases

const r = (nr, type = "f", byte = 0) => m.grf(nr, type, byte);
const one = (nr, type, word) => m.scalar(r(nr, type, word * 4));
const mov = (dst, src, more) => instruction("mov", m.to(dst), [src], more);
const add = (dst, a, b, more) =>
  instruction("add", m.to(dst), [a, b ?? m.imm(a.type, 1)], more);
const inv = (dst, a) =>
  instruction("math", m.to(dst), [a, m.nothing("f")], { math: "inv" });
const cmp = (flag, a) =>
  instruction("cmp", m.nothing(a.type), [a, m.imm(a.type, 0)], {
    condition: "l",
    flag,
  });
const load4 = (dst, src, more) =>
  p.message(m.to(r(dst, "ud")), [r(src, "ud"), m.nothing()], [1, 0, 4], more);
const store = (src, data, more) =>
  p.message(null, [r(src, "ud"), r(data, "ud")], [1, 1, 0], more);
const last = (src) =>
  p.message(null, [r(src, "ud"), m.nothing()], [4, 0, 0], { eot: true });
const when = (flag) => ({
  predicate: { flag, inverse: false, how: "normal" },
});
const op = (name, more) => instruction(name, null, [], more);
const other = (n) => Array.from({ length: n }, () => mov(r(99), m.imm("f", 0)));
const otherInt = (n) =>
  Array.from({ length: n }, () => mov(r(98, "d"), m.imm("d", 0)));

/** `right`: what each waits for; a sync has its name before that. */
const is = (what, insts, right) => {
  const made = annotate(insts);
  const got = made
    .map((i) => {
      const mask = i.src[0]?.file === "imm" ? i.src[0].bits.toString(2) : "";
      return i.op !== "sync"
        ? c.said(i.wait)
        : i.sync === "nop"
          ? `sync ${c.said(i.wait)}`
          : `${i.sync} ${mask}`;
    })
    .join(", ");
  ok(got === right, () => `${what}: ${got}\n      not ${right}`);
};

is("a read, same pipe", [mov(r(1), r(2)), add(r(3), r(1))], ", F@1");
is("a read, other pipe", [mov(r(1), r(2)), add(r(3, "d"), r(1, "d"))], ", F@1");
is("written again, same pipe", [mov(r(1), r(2)), mov(r(1), r(3))], ", ");
is("other pipe", [mov(r(1), r(2)), mov(r(1, "d"), r(3, "d"))], ", F@1");
is(
  "written after a read",
  [mov(r(1), r(2)), mov(r(2, "d"), r(3, "d"))],
  ", F@1",
);
is("same pipe", [mov(r(1), r(2)), mov(r(2), r(3))], ", ");
is("math", [inv(r(1), r(2)), add(r(3), r(1))], ", M@1");
is(
  "two pipes",
  [mov(r(1), r(2)), mov(r(4, "d"), r(5, "d")), add(r(3), r(1), r(4))],
  ", , A@1",
);
is(
  "far",
  [mov(r(1), r(2)), ...other(8), add(r(3), r(1))],
  `${", ".repeat(9)}F@7`,
);
is(
  "so far that it's done",
  [mov(r(1), r(2)), ...other(11), add(r(3), r(1))],
  ", ".repeat(12),
);
is(
  "but not from another pipe",
  [mov(r(1), r(2)), ...otherInt(20), add(r(3, "d"), r(1, "d"))],
  `${", ".repeat(21)}F@1`,
);
is(
  "waited for already",
  [mov(r(1), r(2)), add(r(3), r(1)), add(r(4), r(1))],
  ", F@1, ",
);
is(
  "by one with a predicate",
  [
    mov(r(1), r(2)),
    add(r(3, "d"), r(1, "d"), null, when(0)),
    add(r(4, "d"), r(1, "d")),
  ],
  ", F@1, F@1",
);
is(
  "uniform values next to each other",
  [
    mov(one(1, "f", 0), one(2, "f", 0), ONE),
    mov(one(1, "d", 1), one(3, "d", 0), ONE),
  ],
  ", ",
);
is("a flag, same pipe", [cmp(0, r(1)), mov(r(2), r(3), when(0))], ", ");
is("other pipe", [cmp(0, r(1)), mov(r(2, "d"), r(3, "d"), when(0))], ", F@1");
is("a branch", [cmp(0, r(1)), op("if", when(0)), op("endif")], ", F@1, ");
is("of ints", [cmp(0, r(1, "d")), op("if", when(0)), op("endif")], ", , ");
is(
  "a flag that a branch read",
  [op("if", when(0)), cmp(0, r(1)), op("endif")],
  ", I@1, ",
);
is(
  "the accumulator",
  [
    mov(m.accumulator(0, "f"), r(1)),
    instruction("mac", m.to(r(2)), [r(3), r(4)]),
    instruction("macl", m.to(r(5, "ud")), [r(6, "ud"), r(7, "ud")]),
  ],
  ", , F@1",
);
is(
  "state",
  [
    mov(r(1), r(2)),
    mov(one(3, "ud", 0), m.operand({ nr: 0x70, byte: 8 }), ONE),
    mov(r(4), r(5)),
    mov(r(6), r(5)),
  ],
  ", A@1, A@1, ",
);
is("a payload", [mov(r(1), r(2)), load4(4, 1)], ", F@1 $0");
is("by math", [inv(r(1), r(2)), load4(4, 1)], ", A@1 $0");
is("what comes back", [load4(4, 1), add(r(9), r(7))], "$0, $0.dst");
is("it's written over", [load4(4, 1), mov(r(7), r(8))], "$0, $0.dst");
is("a payload written over", [load4(4, 1), mov(r(1), r(8))], "$0, $0.src");
is("a store", [store(1, 2), mov(r(2), r(8)), mov(r(1), r(8))], "$0, $0.src, ");
is(
  "a predicate takes no token",
  [load4(4, 1), add(r(9), r(7), null, when(0))],
  "$0, sync $0.dst, ",
);
is(
  "token and distance",
  [load4(4, 1), mov(r(2), r(3)), add(r(9), r(7), r(2))],
  "$0, , F@1 $0.dst".replace("F@1", "@1"),
);
is(
  "token and another pipe",
  [load4(4, 1), mov(r(2, "d"), r(3, "d")), add(r(9), r(7), r(2))],
  "$0, , sync $0.dst, I@1",
);
is(
  "token and all pipes",
  [
    load4(4, 1),
    mov(r(2, "d"), r(3, "d")),
    mov(r(10), r(3)),
    instruction("mad", m.to(r(9)), [r(7), r(2), r(10)]),
  ],
  "$0, , , A@1 $0.dst",
);
is(
  "two messages",
  [load4(4, 1), load4(10, 1), add(r(9), r(7), r(11))],
  "$0, $1, allwr 11, ",
);
is("one message for another", [load4(4, 1), load4(10, 4)], "$0, $0");
is(
  "one for two others",
  [load4(4, 1), load4(10, 1), store(4, 10)],
  "$0, $1, sync $1.dst, $0",
);
is(
  "one that may not run",
  [load4(4, 1), load4(10, 4, when(0)), add(r(9), r(5))],
  "$0, sync $0.dst, $0, ",
);
is(
  "a0, that a message reads",
  [
    mov(m.address(0), one(1, "ud", 0), ONE),
    load4(4, 1, { exFrom: m.address(0) }),
    mov(m.address(0), one(1, "ud", 1), ONE),
  ],
  ", I@1 $0, $0.src",
);
is("the last", [mov(r(1), r(2)), last(1)], ", F@1");
is("with a message on its way", [load4(9, 1), last(1)], "$0, sync $0.dst, ");
is("what it sends", [load4(1, 9), last(1)], "$0, sync $0.dst, ");
is("another's payload", [store(1, 2), last(1)], "$0, ");
is(
  "a loop",
  [
    op("do"),
    add(r(9), r(5)),
    op("break", when(0)),
    load4(4, 1),
    op("while"),
    mov(r(2), r(3)),
  ],
  ", $0.dst, , F@1 $0, , ",
);

// Pipes: by what's written, whatever is read.
const df = (nr) => r(nr, "df");
const eight = { exec: 8 };
is("floats to ints", [mov(r(1, "d"), r(2)), add(r(3), r(1))], ", I@1");
is("ints to floats", [mov(r(1), r(2, "d")), add(r(3), r(1))], ", F@1");
is("words", [mov(r(1, "uw"), r(2)), add(r(3), r(1))], ", I@1");
is(
  "a comparison that's written as ints",
  [
    instruction("cmp", m.to(r(1, "d")), [r(2), r(3)], {
      ...{ condition: "l", flag: 0 },
    }),
    mov(r(4), r(5), when(0)),
  ],
  ", I@1",
);
is(
  "64 bits",
  [
    mov(df(1), r(9, "d"), eight),
    mov(df(3), df(1), eight),
    mov(r(4), r(1), eight),
  ],
  ", L@1, L@2",
);
is(
  "two pipes, the nearer one counts",
  [
    mov(r(1), r(2)),
    ...other(2),
    mov(r(4, "d"), r(5, "d")),
    add(r(3), r(1), r(4)),
  ],
  ", , , , A@1",
);
is(
  "A is for all of them",
  [
    mov(r(1), r(2)),
    inv(r(6), r(2)),
    mov(r(4, "d"), r(5, "d")),
    add(r(3), r(1), r(4)),
    add(r(7, "d"), r(6, "d")),
  ],
  ", , , A@1, ",
);
// So many of a pipe back that it's done.
is(
  "ints, far",
  [mov(r(1, "d"), r(2, "d")), ...otherInt(10), add(r(3, "d"), r(1, "d"))],
  `${", ".repeat(11)}I@7`,
);
is(
  "farther",
  [mov(r(1, "d"), r(2, "d")), ...otherInt(11), add(r(3, "d"), r(1, "d"))],
  ", ".repeat(12),
);
const otherMath = (n) => Array.from({ length: n }, () => inv(r(97), r(96)));
is(
  "math, far",
  [inv(r(1), r(2)), ...otherMath(17), inv(r(3), r(1))],
  `${", ".repeat(18)}M@7`,
);
is(
  "farther",
  [inv(r(1), r(2)), ...otherMath(18), inv(r(3), r(1))],
  ", ".repeat(19),
);
// Flags, accumulators, a0.
is("a flag's other half", [cmp(0, r(1)), cmp(1, r(2, "d"))], ", F@1");
is("another flag", [cmp(0, r(1)), cmp(2, r(2, "d"))], ", ");
is(
  "a flag, read as a value",
  [
    cmp(0, r(1)),
    mov(one(2, "ud", 0), p.flagRegister(0, "ud"), ONE),
    mov(p.flagRegister(0, "ud"), one(3, "ud", 0), ONE),
  ],
  ", F@1, ",
);
// (And if it didn't run, it didn't wait for who wrote the flag.)
is(
  "a flag that a message goes by",
  [cmp(0, r(3)), store(1, 2, when(0)), cmp(0, r(4, "d"))],
  ", F@1 $0, sync $0.src, F@1",
);
is(
  "an accumulator that's read by another pipe (Wa_22012725308)",
  [
    instruction("mac", m.to(r(2)), [r(3), r(4)]),
    mov(m.accumulator(0, "d"), r(1, "d")),
  ],
  ", F@1",
);
is(
  "and written by it",
  [mov(m.accumulator(0, "f"), r(3)), mov(m.accumulator(0, "d"), r(1, "d"))],
  ", F@1",
);
is(
  "of ints two are one",
  [mov(m.accumulator(0, "ud"), r(3, "ud")), mov(r(2), m.accumulator(1, "f"))],
  ", I@1",
);
is(
  "what macl leaves there",
  [
    instruction("macl", m.to(r(5, "ud")), [r(6, "ud"), r(7, "ud")]),
    mov(r(2), m.accumulator(0, "f")),
  ],
  ", I@1",
);
const toA0 = (word, from) => mov(m.address(word), one(1, "ud", from), ONE);
is(
  "a0, in its own pipe",
  [toA0(0, 0), mov(one(2, "ud", 0), m.address(0), ONE)],
  ", I@1",
);
is(
  "all of a0 is one",
  [toA0(0, 0), toA0(4, 1), load4(4, 1, { exFrom: m.address(0) }), toA0(4, 2)],
  ", , I@1 $0, $0.src",
);
// What nobody keeps account of.
const state = mov(one(3, "ud", 0), m.operand({ nr: 0x70, byte: 8 }), ONE);
const running = mov(one(3, "ud", 0), m.operand({ nr: 0x40 }), ONE);
is("which lanes run", [running, mov(r(4), r(5))], "A@1, A@1");
is("a nop in between", [state, op("nop"), mov(r(4), r(5))], "A@1, , A@1");
is(
  "one that may not run",
  [state, mov(r(4), r(5), when(0)), mov(r(6), r(5)), mov(r(7), r(5))],
  "A@1, A@1, A@1, ",
);
is("a message after it", [state, load4(4, 1)], "A@1, A@1 $0");
// Messages and pipes.
is(
  "a message writes what was read, and what was written",
  [mov(r(1), r(7)), load4(4, 20), mov(r(5), r(2)), load4(4, 20)],
  ", F@1 $0, $0.dst, F@1 $1",
);
is(
  "one writes what another reads",
  [store(1, 2), load4(1, 9)],
  "$0, sync $0.src, $1",
);
is("or writes", [load4(4, 1), load4(4, 1)], "$0, $0");
is(
  "several payloads",
  [
    store(1, 2),
    store(3, 4),
    instruction("mov", m.to(df(3)), [r(20, "d")]),
    mov(df(1), r(20, "d")),
  ],
  "$0, $1, $1.src, $0.src",
);
is(
  "at once",
  [
    load4(20, 1),
    store(2, 3),
    store(4, 5),
    p.message(m.to(r(3, "ud")), [r(30, "ud"), m.nothing()], [1, 0, 2]),
  ],
  "$0, $1, $2, allrd 110, $3",
);
is(
  "sources of two kinds don't say which pipe",
  [
    load4(4, 1),
    mov(r(2), r(3)),
    instruction("csel", m.to(r(9)), [r(7), r(2), r(8, "d")]),
  ],
  "$0, , sync $0.dst, F@1",
);
is(
  "a payload, and all pipes",
  [
    load4(4, 1),
    mov(r(2), r(3)),
    mov(r(20, "d"), r(3, "d")),
    add(r(1), r(20), r(2)),
  ],
  "$0, , , sync $0.src, A@1",
);
is(
  "for 8 lanes",
  [load4(4, 1), mov(r(9), r(7), eight), mov(r(10), r(7))],
  "$0, sync $0.dst, , ",
);
// Where control flow goes: Mesa's own cases are loop1 to 3 and conditional1
// to 8 of test_lower_scoreboard.cpp. Its brw takes distances back around
// loops, and counts branches; jay and ours do as Intel's compiler: a branch
// that's taken waits for all pipes, so only what's before it in memory counts.
const x = (type = "f") => add(r(1, type), r(2, type), r(3, type));
const reading = (type = "d") => add(r(9, type), r(1, type));
const [If, Else, Endif] = [op("if", when(0)), op("else"), op("endif")];
const [Do, While] = [op("do"), op("while", when(0))];
is("over an if", [x(), If, reading(), Endif, reading()], ", , F@1, , ");
is("from the if's block to after it", [If, x(), Endif, reading()], ", , , F@1");
is(
  "from one block to the other, as they are in memory",
  [x(), ...other(3), If, x(), Else, reading(), Endif, reading()],
  `${", ".repeat(7)}F@1, , `,
);
is(
  "not around a loop",
  [Do, reading(), x(), While, reading()],
  ", , I@1, , F@1",
);
is(
  "but into one, and out",
  [x(), Do, reading(), While, x(), reading()],
  ", , F@1, , I@1, F@1",
);
// Messages, though, take whatever way there is.
is(
  "in one block only",
  [If, load4(4, 1), Endif, add(r(9), r(7))],
  ", $0, , $0.dst",
);
is(
  "waited for in one block only",
  [load4(4, 1), If, add(r(9), r(7)), Else, Endif, add(r(9), r(7))],
  "$0, , $0.dst, , , $0.dst",
);
is(
  "in both",
  [
    load4(4, 1),
    ...[If, add(r(9), r(7)), Else, add(r(9), r(7)), Endif],
    add(r(9), r(7)),
  ],
  "$0, , $0.dst, , $0.dst, , ",
);
is(
  "past a loop that nobody may stay in",
  [Do, op("break", when(0)), load4(4, 1), While, add(r(9), r(7))],
  ", , $0, , $0.dst",
);
is(
  "with a break from inside of an if",
  [
    Do,
    load4(4, 1),
    ...[If, op("break"), Endif],
    ...[add(r(9), r(7)), While, add(r(9), r(7))],
  ],
  ", $0, , , , $0.dst, , $0.dst",
);
is(
  "a payload that's written in the next turn",
  [Do, mov(r(1), r(8)), store(1, 2), While, mov(r(1), r(8))],
  ", $0.src, F@1 $0, , $0.src",
);
is(
  "from one loop to the next",
  [Do, load4(4, 1), While, Do, add(r(9), r(7)), While],
  ", $0, , , $0.dst, ",
);
is(
  "a loop's end that goes by what's compared",
  [Do, cmp(0, r(2)), op("nop"), While],
  ", , , F@1",
);

{
  const many = Array.from({ length: 17 }, (_, n) => load4(10 + 4 * n, 1));
  const got = annotate(many).map((i) => i.wait.token);
  ok(got.join() === [...Array(16).keys(), 0].join(), `17 messages: ${got}`);
}
const all = annotate([load4(4, 1), add(r(9), r(7)), last(1)], "all");
ok(
  all.map((i) => c.said(i.wait)).join() === "A@1 $0,$0.dst,A@1,A@1",
  () => `all: ${all.map((i) => c.said(i.wait))}`,
);
let threw = "";
try {
  annotate([{ ...op("goto"), line: 7 }]);
} catch (e) {
  threw = `${e}`;
}
ok(/line 7/.test(threw), `goto: ${threw}`);

// ---------------------------------------------------------------- by chance

const none = { distance: 0, pipe: "", token: 0, mode: "" };
const count = {
  programs: 0,
  instructions: 0,
  messages: 0,
  events: 0,
  bare: 0,
  taken: 0,
  missed: 0,
};
/** With one wait less: a token to be set stays, as otherwise it would be another program. */
const without = (program, n, which) =>
  program.map((x, at) => {
    if (at !== n) return x;
    if (which < 0) {
      const { token, mode } = x.wait;
      return { ...x, wait: mode === "set" ? { ...none, token, mode } : none };
    }
    return { ...x, before: x.before.filter((_, k) => k !== which) };
  });

const seeds = Number(process.env.SEEDS ?? 120);
for (let seed = 1; seed <= seeds; seed++) {
  const chance = random(seed);
  const insts = p.program(chance, 20 + (seed % 7) * 40, 8 + (seed % 5) * 10);
  const ways = [];
  for (let k = 0; k < 6; k++) ways.push(c.way(insts, chance, k % 2 === 1));
  count.programs++;
  count.instructions += insts.length;
  count.messages += insts.filter((i) => i.send !== null).length;
  const bare = insts.map((inst) => {
    const token = inst.send !== null && !inst.send.eot;
    return { inst, before: [], wait: token ? { ...none, mode: "set" } : none };
  });
  count.bare += c.hazards(bare, ways[0], STRICT).length;
  for (const how of ["needed", "all"]) {
    const made = annotate(insts, how);
    const program = c.apart(made);
    ok(
      program.length === insts.length &&
        program.every((x, n) => x.inst.op === insts[n].op),
      `${how}, ${seed}: other instructions`,
    );
    for (const i of made) {
      const why = i.op === "do" ? null : c.noRoom(i, i.wait);
      ok(why === null, () => `${how}, ${seed}: ${i.op} ${why}`);
    }
    for (const events of ways) {
      count.events += events.length;
      for (const branches of [true, false]) {
        const found = c.hazards(program, events, { branches, strict: true });
        ok(found.length === 0, () => {
          const { n, on, what } = found[0];
          return `${how}, ${seed}: ${found.length}; the ${insts[n].op} at ${n} ${what} by the ${insts[on].op} at ${on}`;
        });
      }
    }
    if (how === "all" || seed % 10 !== 0) continue;
    program.forEach((x, n) => {
      const tries = x.before.map((_, k) => k);
      if (x.wait.distance > 0 || ["dst", "src"].includes(x.wait.mode))
        tries.push(-1);
      for (const which of tries) {
        count.taken++;
        const less = without(program, n, which);
        const wrong = (w) => c.hazards(less, w, STRICT).length > 0;
        if (ways.some(wrong)) continue;
        // (Perhaps nobody came by there.)
        let more = 40;
        while (more > 0 && !wrong(c.way(insts, chance, more % 2 === 1))) more--;
        if (more === 0) count.missed++;
      }
    });
  }
}
console.log(
  `${count.programs} programs, ${count.instructions} instructions, ${count.messages} messages, ${count.events} came by; ${count.bare} hazards without waits`,
);
const seen = count.taken - count.missed;
console.log(
  `${count.taken} waits taken away, one at a time: ${seen} times that's found`,
);
ok(count.bare > count.programs * 10, "too few hazards to be a test");
// (The rest is where waits/ is on the safe side: a flag's two halves are one,
// a message with a predicate, all that's still out at the end.)
ok(seen > count.taken * 0.7, "the checker is blind, or there's too much");
done();
