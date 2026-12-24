// Puts instructions together: what select/ and messages/ make them with, and
// registers/ and waits/ the few they add.
import type {
  Condition,
  Flag,
  Inst,
  MathFunction,
  Op,
  Operand,
  Predicate,
  Send,
  SyncFunction,
  Virtual,
} from "./machine";
import { GRF, LANES, NO_WAIT } from "./machine";

/** What of an instruction isn't as it mostly is. */
export type More = {
  exec?: number;
  noMask?: boolean;
  predicate?: Predicate | null;
  condition?: Condition;
  flag?: Flag;
  saturate?: boolean;
  math?: MathFunction;
  sync?: SyncFunction;
  send?: Send;
  line?: number;
};

const USUAL: More = {};
export function instruction(
  op: Op,
  dst: Operand | null,
  src: Operand[],
  more: More = USUAL,
): Inst {
  return {
    op,
    exec: more.exec ?? LANES,
    first: 0,
    noMask: more.noMask ?? false,
    predicate: more.predicate ?? null,
    condition: more.condition ?? "",
    flag: more.flag ?? 0,
    saturate: more.saturate ?? false,
    dst,
    src,
    math: more.math ?? null,
    sync: more.sync ?? null,
    table: 0,
    send: more.send ?? null,
    wait: NO_WAIT,
    jip: 0,
    uip: 0,
    atomic: false,
    branchControl: false,
    line: more.line ?? 0,
  };
}

export class Emitter {
  readonly insts: Inst[] = [];
  /** By their ids. */
  readonly virtuals: Virtual[] = [];
  /** What's made is given this line. */
  line = 0;

  /**
   * For the 16 lanes that run. One for a uniform value is
   * `{ exec: 1, noMask: true }` (ONE), and writes to a packed register.
   */
  emit(op: Op, dst: Operand | null, src: Operand[], more?: More): Inst {
    const i = instruction(op, dst, src, more);
    i.line = more?.line ?? this.line;
    this.insts.push(i);
    return i;
  }

  private virtual(
    shape: Virtual["shape"],
    bytes: number,
    align: number,
    name: string,
    at: number,
    high: boolean,
  ): Virtual {
    const id = this.virtuals.length;
    const fixed = at >= 0;
    const hint = null;
    const made = { shape, bytes, align, name, at, fixed, high, id, hint };
    this.virtuals.push(made);
    return made;
  }
  /** `count` registers, one after the other: a value of each lane, or a vector's or a message's. */
  lanes(name: string, count = 1, high = false): Virtual {
    return this.virtual("lanes", count * GRF, GRF, name, -1, high);
  }
  /** `count` values for all lanes; `align` is 64 if it's a message's, or read by a region. */
  packed(name: string, count = 1, align = 4): Virtual {
    return this.virtual("packed", count * 4, align, name, -1, false);
  }
  /** What's there from the start, from byte `at` of the register file on. */
  fixed(
    name: string,
    shape: Virtual["shape"],
    at: number,
    bytes: number,
  ): Virtual {
    return this.virtual(shape, bytes, 4, name, at, false);
  }
}
/** An instruction for a uniform value. */
export const ONE: More = { exec: 1, noMask: true };
