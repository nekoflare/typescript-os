// What instructions read and write (reads() and writes() of
// src/gfx/xe2/machine.ts), which registers/ and waits/ go by.
import { counting, load } from "./load.mjs";

const { m, Emitter, ONE, instruction } = await load(`
  export * as m from "./src/gfx/xe2/machine";
  export { Emitter, ONE, instruction } from "./src/gfx/xe2/emit";`);
const { ok, done } = counting("machine");

const all = (which, i) => {
  const out = [];
  m[which](i, (t) => out.push(`${t.file}${t.nr}:${t.from}-${t.to}`));
  return out.join(" ");
};
const is = (what, got, right) => ok(got === right, () => `${what}: ${got}`);

const e = new Emitter();
const [a, b] = [e.lanes("a", 4), e.packed("b", 8)];
const add = e.emit("add", m.to(m.lanes(a, "f", 2)), [
  m.lanes(a, "f", 1),
  m.packed(b, "f", 3),
]);
is("lanes and packed", all("reads", add), "virtual0:64-128 virtual1:12-16");
is("a component", all("writes", add), "virtual0:128-192");
const one = e.emit("mov", m.to(m.packed(b, "f")), [m.imm("f", 0)], ONE);
is("an immediate", all("reads", one), "");
is("one value", all("writes", one), "virtual1:0-4");

const region = (vstride, width, hstride, type) => ({
  ...m.grf(2, type, 8),
  vstride,
  width,
  hstride,
});
const of = (src) => all("reads", instruction("mov", null, [src]));
is("<16;8,2>:uw", of(region(16, 8, 2, "uw")), "grf0:136-198");
is("<0;1,0>:uw", of(region(0, 1, 0, "uw")), "grf0:136-138");
is("<4;4,1>:ub", of(region(4, 4, 1, "ub")), "grf0:136-152");
const wide = { ...m.grf(4, "uw"), vstride: 0, width: 0, hstride: 2 };
is("dst<2>:uw", all("writes", instruction("mov", wide, [])), "grf0:256-318");

const cmp = instruction("cmp", m.nothing("d"), [m.grf(1, "f"), m.imm("f", 0)], {
  condition: "l",
  flag: 3,
  predicate: { flag: 0, inverse: false, how: "normal" },
});
is("a predicate", all("reads", cmp), "grf0:64-128 arf48:0-2");
is("a flag", all("writes", cmp), "arf49:2-4");
const sel = instruction("sel", m.grf(1, "f"), [], { condition: "ge" });
is("sel has no flag", all("writes", sel), "grf0:64-128");

const send = instruction(
  "send",
  m.grf(10, "ud"),
  [m.grf(3, "ud"), m.grf(7, "ud")],
  {
    send: {
      sfid: m.SFID.UGM,
      desc: 0,
      descFrom: null,
      ex: 0,
      exFrom: m.address(4),
      exExtra: 0,
      bindless: true,
      lengths: [1, 2, 4],
      eot: false,
      pure: true,
      what: "",
    },
  },
);
is("a payload", all("reads", send), "grf0:192-256 grf0:448-576 arf16:8-12");
is("what comes back", all("writes", send), "grf0:640-896");
is(
  "macl's accumulator",
  all("reads", instruction("macl", m.grf(1, "ud"), [])),
  "arf32:0-64",
);

const list = "do if break else endif while"
  .split(" ")
  .map((op) => instruction(op, null, []));
ok([...m.nesting(list)].join() === "1,4,0,5", "nesting");
let threw = false;
try {
  m.nesting(list.slice(1));
} catch {
  threw = true;
}
ok(threw, "a while without its do");
done();
