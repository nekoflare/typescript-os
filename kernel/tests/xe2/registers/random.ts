// Code on virtual registers that nobody would write, but select/ and messages/
// could: for registers/ to give places to. What it computes means nothing;
// each instruction's `line` is its own, so that it's known again afterwards.
import { Emitter, ONE } from "../../../src/gfx/xe2/emit";
import type { More } from "../../../src/gfx/xe2/emit";
import {
  accumulator,
  address,
  as,
  GRF,
  imm,
  lanes,
  negated,
  nothing,
  packed,
  SFID,
  to,
} from "../../../src/gfx/xe2/machine";
import type { Code, Operand, Virtual } from "../../../src/gfx/xe2/machine";
import { samples } from "../samples";

export type Shape = {
  /** About how many instructions. */
  size: number;
  /** About how many values are kept to be read again. */
  live: number;
  /** How deep ifs and loops go. */
  depth: number;
  /** a0's first word is kept from the beginning to the end, for messages, as if there were stacks. */
  stacks: boolean;
};

/** What can be read: a register of each lane's, or 4 bytes for all. */
type Value = { v: Virtual; n: number };

export function randomCode(random: () => number, shape: Shape): Code {
  const e = new Emitter();
  const chance = (p: number) => random() < p;
  const below = (n: number) => Math.floor(random() * n);
  const pick = <T>(all: readonly T[]): T => all[below(all.length)];

  // What a thread begins with; the last of it begins in the middle of one.
  const header = e.fixed("header", "packed", 0, GRF);
  const start = 1 + below(5);
  const fixed: Virtual[] = [];
  for (let n = 1; n <= start; n++)
    fixed.push(e.fixed(`payload ${n}`, "lanes", n * GRF, GRF));
  const pair = e.fixed("pair", "lanes", (start + 1) * GRF, 2 * GRF);
  const setup = e.fixed("setup", "packed", (start + 3) * GRF + 16, 80);

  let left = shape.size;
  // Values by the block they're of; what's in outer ones can be read, too.
  let each: Value[] = [...fixed, pair].map((v) => ({ v, n: 0 }));
  each.push({ v: pair, n: 1 });
  let one: Value[] = [];
  for (let n = 0; n < 20; n++) one.push({ v: setup, n });
  // These can be written again, anywhere, and read when they never were.
  const cells: Value[] = [];
  for (let n = below(shape.live) + 2; n > 0; n--)
    cells.push({ v: e.lanes(`cell ${n}`), n: 0 });
  const counts: Value[] = [];
  for (let k = below(shape.live) + 1; k > 0; k--) {
    const v = e.packed(`count ${k}`, pick([1, 1, 3, 12]));
    for (let n = 0; n < v.bytes / 4; n++) counts.push({ v, n });
  }

  const recent = (all: Value[]): Value =>
    all[Math.max(0, all.length - 1 - below(Math.min(all.length, shape.live)))];
  const anyLane = (): Value => (chance(0.35) ? pick(cells) : recent(each));
  const anyOne = (): Value => (chance(0.2) ? pick(counts) : recent(one));
  const source = (): Operand => {
    const r = random();
    if (r < 0.12) return imm("f", below(1000));
    if (r < 0.35) {
      const { v, n } = anyOne();
      return packed(v, "f", n);
    }
    const { v, n } = anyLane();
    const o = lanes(v, "f", n);
    return chance(0.2) ? negated(o) : o;
  };
  const scalarSource = (): Operand => {
    const { v, n } = anyOne();
    return chance(0.2) ? imm("ud", below(1000)) : packed(v, "ud", n);
  };
  /** The mask of an instruction, or none. */
  const maybe = (p: number): More =>
    chance(p)
      ? {
          predicate: {
            flag: below(6),
            inverse: chance(0.5),
            how: pick(["normal", "normal", "normal", "any", "all"]),
          },
        }
      : {};
  const compare = (flag: number) =>
    e.emit("cmp", nothing("f"), [source(), source()], { condition: "l", flag });
  const target = (): Value => {
    if (chance(0.3)) return pick(cells);
    return { v: e.lanes("temp"), n: 0 };
  };
  const made = (t: Value) => {
    if (!cells.includes(t)) each.push(t);
  };

  const sends = (dst: Virtual | null, of: Virtual, more: More = {}) => {
    const last = more.send?.eot ?? false;
    const second = !last && chance(0.3) ? recent(each).v : null;
    const count = second === null ? 0 : second.bytes / GRF;
    const split = second !== null && second.at % GRF <= 0 && second !== of;
    const by = shape.stacks ? 0 : pick([0, 0, 4]);
    if (!shape.stacks && !last) {
      e.emit("mov", to(address(by)), [scalarSource()], ONE);
      if (chance(0.4)) arithmetic();
    }
    e.emit(
      "send",
      dst === null ? nothing() : to(as(lanes(dst, "ud"), "ud")),
      [lanes(of, "ud"), split ? lanes(second, "ud") : nothing()],
      {
        ...more,
        send: {
          sfid: SFID.UGM,
          desc: 0,
          descFrom: null,
          ex: 0,
          exFrom: last ? null : address(by),
          exExtra: 0,
          bindless: true,
          lengths: [
            of.bytes / GRF,
            split ? count : 0,
            dst === null ? 0 : dst.bytes / GRF,
          ],
          eot: last,
          pure: dst !== null,
          what: "random",
        },
      },
    );
  };
  /** A message's payload: some of it moved there, some made there. */
  const payload = (count: number, high = false): Virtual => {
    const p = e.lanes(high ? "last payload" : "payload", count, high);
    for (let n = 0; n < count; n++) {
      if (chance(0.7)) {
        const { v, n: c } = anyLane();
        if (chance(0.5) && !v.fixed && v !== p)
          v.hint = { of: p, byte: (n - c) * GRF };
        e.emit("mov", to(lanes(p, "f", n)), [lanes(v, "f", c)]);
      } else
        e.emit("mad", to(lanes(p, "f", n)), [source(), source(), source()]);
      if (chance(0.3)) arithmetic();
    }
    return p;
  };

  function arithmetic(): void {
    left--;
    const r = random();
    if (r < 0.2) {
      // For all lanes.
      const t = chance(0.2)
        ? pick(counts)
        : { v: e.packed("one", 1 + below(3)), n: 0 };
      const [low, high] = counts.includes(t)
        ? [t.n, t.n + 1]
        : [0, t.v.bytes / 4];
      for (let n = low; n < high; n++) {
        const op = pick(["mov", "add"] as const);
        const src = [scalarSource(), scalarSource()].slice(
          op === "mov" ? 1 : 0,
        );
        e.emit(op, to(packed(t.v, "ud", n)), src, ONE);
        if (!counts.includes(t)) one.push({ v: t.v, n });
      }
      return;
    }
    const t = target();
    const dst = to(lanes(t.v, "f", t.n));
    const more = maybe(cells.includes(t) ? 0.4 : 0.05);
    if (r < 0.35) {
      const { v, n } = anyLane();
      if (chance(0.3) && !t.v.fixed) t.v.hint = { of: v, byte: n * GRF };
      e.emit("mov", dst, [lanes(v, "f", n)], more);
    } else if (r < 0.45) {
      const [a, b] = [anyLane(), anyLane()];
      const factor = { ...lanes(b.v, "uw", b.n), vstride: 2, hstride: 2 };
      const x = lanes(a.v, "ud", a.n);
      e.emit("mul", to(accumulator(0, "ud")), [x, { ...factor, width: 1 }]);
      e.emit("macl", as(dst, "ud"), [x, lanes(b.v, "ud", b.n)]);
    } else if (r < 0.52) {
      // Half of each lane's; then the other.
      const { v, n } = anyLane();
      const half = { ...as(dst, "uw"), hstride: 2 };
      e.emit("mov", half, [as(lanes(v, "ud", n), "ud")], more);
      if (chance(0.7))
        e.emit("mov", { ...half, byte: half.byte + 2 }, [imm("uw", 7)], more);
    } else if (r < 0.6) {
      // Close together in the lower half, and back to where they should be.
      const small = e.lanes("small");
      const { v, n } = anyLane();
      e.emit("mov", to(lanes(small, "uw")), [lanes(v, "ud", n)]);
      e.emit("mov", as(dst, "ud"), [lanes(small, "uw")], more);
    } else if (r < 0.8) e.emit("add", dst, [source(), source()], more);
    else e.emit("mad", dst, [source(), source(), source()], more);
    made(t);
  }

  function message(): void {
    left -= 3;
    const p = payload(1 + below(4));
    if (chance(0.3)) return sends(null, p, maybe(0.2));
    if (chance(0.25)) {
      // A block of values for all lanes.
      const count = pick([4, 16, 32]);
      const address = e.packed("address", 16, GRF);
      e.emit("mov", to(packed(address, "ud")), [scalarSource()], ONE);
      const block = e.packed("block", Math.max(16, count), GRF);
      const at = lanes(address, "ud");
      e.emit("send", to(lanes(block, "ud")), [at, nothing()], {
        ...ONE,
        send: {
          sfid: SFID.UGM,
          desc: 0,
          descFrom: null,
          ex: 0,
          exFrom: null,
          exExtra: 0,
          bindless: false,
          lengths: [1, 0, block.bytes / GRF],
          eot: false,
          pure: true,
          what: "random block",
        },
      });
      for (let n = 0; n < count; n++)
        if (chance(0.5)) one.push({ v: block, n });
      return;
    }
    const got = e.lanes("result", 1 + below(4));
    sends(got, p);
    for (let n = 0; n < got.bytes / GRF; n++)
      if (chance(0.7)) each.push({ v: got, n });
  }

  /** What's made in it is nobody's afterwards. */
  function block(depth: number, inLoop: boolean, most: number): void {
    const [e0, o0] = [each, one];
    [each, one] = [each.slice(), one.slice()];
    for (let n = 1 + below(most); n > 0 && left > 0; n--) {
      const r = random();
      if (r < 0.62 || depth >= shape.depth) arithmetic();
      else if (r < 0.74) message();
      else if (r < 0.88) {
        const flag = below(6);
        compare(flag);
        if (chance(0.5)) arithmetic();
        const predicate = {
          flag,
          inverse: chance(0.3),
          how: "normal",
        } as const;
        e.emit("if", null, [], { predicate });
        block(depth + 1, inLoop, 6);
        if (inLoop && chance(0.3))
          e.emit(pick(["break", "cont"]), null, [], maybe(0.3));
        if (chance(0.5)) {
          e.emit("else", null, []);
          block(depth + 1, inLoop, 6);
          if (inLoop && chance(0.2)) e.emit(pick(["break", "cont"]), null, []);
        }
        e.emit("endif", null, []);
      } else if (r < 0.96 || !inLoop) {
        e.emit("do", null, []);
        block(depth + 1, true, 10);
        const flag = below(6);
        compare(flag);
        const predicate = { flag, inverse: false, how: "normal" } as const;
        if (chance(0.3)) e.emit("while", null, [], { predicate });
        else {
          // (There's always a way out: what's after none is never run.)
          e.emit("break", null, [], { predicate });
          if (chance(0.5)) block(depth + 1, true, 5);
          e.emit("while", null, []);
        }
      } else e.emit(pick(["break", "cont"]), null, [], maybe(1));
    }
    [each, one] = [e0, o0];
  }

  if (shape.stacks)
    e.emit("and", to(address(0)), [packed(header, "ud", 5), imm("ud", 1)], ONE);
  for (const c of [...cells, ...counts])
    if (chance(0.6))
      if (c.v.shape === "lanes")
        e.emit("mov", to(lanes(c.v, "f")), [imm("f", 1)]);
      else e.emit("mov", to(packed(c.v, "ud", c.n)), [imm("ud", 1)], ONE);
  while (left > 0) {
    // (Outside of all blocks, for the values to be there for longer.)
    if (chance(0.5)) arithmetic();
    else if (chance(0.3)) message();
    else block(0, false, 12);
  }
  const end = payload(1 + below(6), true);
  sends(null, end, {
    send: {
      sfid: SFID.RENDER,
      desc: 0,
      descFrom: null,
      ex: 0,
      exFrom: null,
      exExtra: 0,
      bindless: false,
      lengths: [0, 0, 0],
      eot: true,
      pure: false,
      what: "",
    },
  });

  e.insts.forEach((i, n) => (i.line = n + 1));
  return {
    program: samples()[0],
    insts: e.insts,
    virtuals: e.virtuals,
    payload: { virtuals: [header, ...fixed, pair, setup], start, registers: 0 },
    scratch: pick([0, 0, 100, 1024]),
  };
}
