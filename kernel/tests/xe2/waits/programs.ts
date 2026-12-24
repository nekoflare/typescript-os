// Programs that mean nothing, with as many hazards as fit in: a few registers
// for all pipes, messages and branches.
import { instruction } from "../../../src/gfx/xe2/emit";
import type { More } from "../../../src/gfx/xe2/emit";
import type {
  Inst,
  Op,
  Operand,
  RegType,
  Send,
} from "../../../src/gfx/xe2/machine";
import {
  ARF,
  SFID,
  accumulator,
  address,
  grf,
  imm,
  nothing,
  operand,
  scalar,
  to,
} from "../../../src/gfx/xe2/machine";

export function message(
  dst: Operand | null,
  src: Operand[],
  lengths: [number, number, number],
  more: More & Partial<Send> = {},
): Inst {
  return instruction("send", dst ?? nothing(), src, {
    ...more,
    send: {
      sfid: SFID.UGM,
      desc: 0,
      descFrom: null,
      ex: 0,
      exFrom: more.exFrom ?? null,
      exExtra: 0,
      bindless: false,
      lengths,
      eot: more.eot ?? false,
      pure: false,
      what: "",
    },
  });
}
export const flagRegister = (nr: number, type: RegType, byte = 0): Operand =>
  operand({ nr: ARF.FLAG + nr, byte, type });

/** `size`: instructions, more or less; `few`: registers that there are. */
export function program(
  random: () => number,
  size: number,
  few: number,
): Inst[] {
  const out: Inst[] = [];
  const below = (n: number) => Math.floor(random() * n);
  const one = <T>(...of: T[]): T => of[below(of.length)];
  const chance = (p: number) => random() < p;
  // Some programs have more messages than there are tokens.
  const messages = one(0.05, 0.15, 0.4);

  const type = (): RegType => one("f", "f", "d", "ud", "ud");
  const register = (n = 1) => below(Math.max(1, few - n));
  const source = (t: RegType, exec: number): Operand => {
    const o = grf(register(2), t);
    const by = random();
    if (exec === 1 || by < 0.3) return scalar({ ...o, byte: below(16) * 4 });
    if (by < 0.4) return imm(t, below(99));
    if (by < 0.5) return accumulator(below(4), t);
    if (by < 0.55 && t !== "f")
      return { ...o, type: "uw", vstride: 16, width: 8, hstride: 2 };
    return o;
  };
  const target = (t: RegType, exec: number): Operand => {
    if (exec > 1 && chance(0.15)) return to(accumulator(below(4), t));
    return to({ ...grf(register(), t), byte: exec > 1 ? 0 : below(16) * 4 });
  };
  const predicate = () =>
    ({
      flag: below(6),
      inverse: chance(0.5),
      how: "normal",
    }) as const;

  const arithmetic = (): void => {
    const uniform = chance(0.25);
    const exec = uniform ? 1 : chance(0.05) ? 8 : 16;
    const more: More = { exec, noMask: uniform || chance(0.05) };
    if (chance(0.12)) more.predicate = predicate();
    const t = type();
    // (Conversions: the target's type says the pipe.)
    const d = chance(0.15) ? type() : t;
    const by = random();
    const emit = (op: Op, count: number, m = more, dst = target(d, exec)) =>
      out.push(
        instruction(
          op,
          dst,
          Array.from({ length: count }, () => source(t, exec)),
          m,
        ),
      );
    if (by < 0.15) {
      out.push(
        instruction(
          "math",
          to({ ...grf(register(), "f"), byte: uniform ? 4 * below(16) : 0 }),
          [source("f", exec), nothing("f")],
          { ...more, math: one("inv", "sqrt", "rsq") },
        ),
      );
    } else if (by < 0.3) {
      const cmp = { ...more, condition: "l", flag: below(6) } as const;
      emit("cmp", 2, cmp, chance(0.7) ? nothing(t) : target(t, exec));
    } else if (by < 0.38) emit("mac", 2, more, target("f", exec));
    else if (by < 0.42 && exec === 16) {
      const dst = to(accumulator(0, "ud"));
      out.push(
        instruction("mul", dst, [source("ud", 16), source("ud", 16)], more),
        instruction(
          "macl",
          to(grf(register(), "ud")),
          [source("ud", 16), source("ud", 16)],
          more,
        ),
      );
    } else if (by < 0.46)
      out.push(
        instruction(
          "mov",
          to(
            chance(0.5) ? address(below(4) * 2) : flagRegister(below(4), "ud"),
          ),
          [source("ud", 1)],
          { exec: 1, noMask: true },
        ),
      );
    else if (by < 0.48)
      out.push(
        instruction(
          "mov",
          to(scalar(grf(register(), "ud"))),
          [
            one(
              address(below(4) * 2),
              flagRegister(below(3), "uw", 2),
              operand({ nr: ARF.STATE, byte: 8 }),
            ),
          ],
          { exec: 1, noMask: true },
        ),
      );
    else if (by < 0.5)
      out.push(
        instruction("mov", to(grf(register(2), "df")), [source("d", 8)], {
          exec: 8,
        }),
      );
    else
      emit(
        ...one<[Op, number]>(["mov", 1], ["add", 2], ["mul", 2], ["mad", 3]),
      );
  };

  const send = (): void => {
    const lengths: [number, number, number] = [
      1 + below(3),
      below(3),
      chance(0.25) ? 0 : 1 + below(4),
    ];
    const uniform = chance(0.3);
    const at = (n: number) => grf(register(n), "ud");
    out.push(
      message(
        lengths[2] === 0 ? null : to(at(4)),
        [at(3), lengths[1] === 0 ? nothing() : at(3)],
        lengths,
        {
          exec: uniform ? 1 : 16,
          noMask: uniform,
          predicate: chance(0.2) ? predicate() : null,
          exFrom: chance(0.3) ? address(below(4) * 2) : null,
        },
      ),
    );
  };

  const branch = (op: Op, more: More = {}) =>
    out.push(instruction(op, null, [], more));
  const nop = () => out.push(instruction("nop", null, []));
  const block = (depth: number, loops: number): void => {
    const most = out.length + 2 + below(size / 4);
    while (out.length < most) {
      const by = random();
      if (by < 0.06 && depth < 4) {
        branch("if", { predicate: predicate() });
        block(depth + 1, loops);
        if (chance(0.5)) {
          branch("else");
          block(depth + 1, loops);
        }
        branch("endif");
      } else if (by < 0.09 && depth < 4) {
        branch("do");
        if (chance(0.7)) block(depth + 1, loops + 1);
        branch("break", { predicate: predicate() });
        block(depth + 1, loops + 1);
        branch("while", chance(0.3) ? { predicate: predicate() } : {});
      } else if (by < 0.11 && loops > 0)
        branch("break", { predicate: predicate() });
      else if (by < 0.13) nop();
      else if (chance(messages)) send();
      else arithmetic();
    }
  };
  while (out.length < size) block(0, 0);
  out.push(
    message(null, [grf(register(4), "ud"), nothing()], [4, 0, 0], {
      eot: true,
    }),
  );
  return out;
}
