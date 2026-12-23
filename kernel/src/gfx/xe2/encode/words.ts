// One instruction to its four words, and back: gen_encoding.cpp's gen_encoder
// and gen_decoder, for "xe2". Whether there is such an instruction at all is
// refuses.ts's to say, before.
import { isNothing, NO_WAIT, nothing, operand, SFID, SIZE } from "../machine";
import type { Inst, Op, Operand, RegType, Send, Wait } from "../machine";
import {
  BFN_CONDITIONS,
  BY_CODE,
  CONDITIONS,
  DESC,
  EX,
  EX_EXTRA,
  F,
  gather,
  get,
  IMMEDIATE_TYPES,
  isFloat,
  JOIN,
  MATH,
  OPCODES,
  PIPES,
  PREDICATES,
  REGISTER_TYPES,
  scatter,
  set,
  SHORT_FLOATS,
  SHORT_INTEGERS,
  strideCode,
  strideOf,
  SYNC,
  TWO_TARGETS,
  TYPES,
} from "./layout";
import type { Range } from "./layout";
import { describe, onlyReads } from "./messages";

/** A source's region as it's written: a row of one value has no distance from one to the next. */
export const strideIn = (o: Operand): number => (o.width === 1 ? 0 : o.hstride);
/**
 * Where there are three sources, what's written of one's region: the vertical
 * stride and the horizontal one; the width isn't written, but follows (it's
 * the vertical one if the other is 0, and 1 if both are). Only a
 * few strides can be. Of the last source only the horizontal one is there,
 * which goes from each value to the next. null: it can't be written.
 */
export function ternary(o: Operand, last: boolean): [number, number] | null {
  const h = strideIn(o);
  const v = o.vstride;
  // How far it is from each value to the next, if it's always as far.
  const step = o.width === 1 ? v : v === o.width * h ? h : -1;
  if (last) return step >= 0 && step <= 4 ? [0, step] : null;
  // (As they are, if they can be: Mesa's come out as they went in.)
  const width = v === 0 ? 1 : h === 0 ? v : v / h;
  if ([0, 1, 4, 8].includes(v) && width === o.width && h <= 4) return [v, h];
  if (step === 0) return [0, 0];
  if (step === 1) return [1, 0];
  // (<4;4,2> and <8;2,4>. <4;0> isn't <4;1,0>, but <4;4,0>.)
  if (step === 2) return [4, 2];
  if (step === 4) return [8, 4];
  return null;
}
const T_VSTRIDES = [0, 1, 4, 8];

/** Has src1's length in the instruction, not in the register that the extended descriptor is from. */
export const lengthIsHere = (s: Send): boolean =>
  s.exFrom === null || s.bindless || s.sfid === SFID.UGM;

export function waitCode(w: Wait, send: boolean): number {
  if (w.mode === "")
    return w.distance === 0 ? 0 : (PIPES.indexOf(w.pipe) << 3) | w.distance;
  if (w.distance === 0)
    return { set: 0xc0, dst: 0x80, src: 0xa0 }[w.mode] | w.token;
  const how = send
    ? { A: 1, F: 2, I: 3, "": 0, L: 0, M: 0 }[w.pipe]
    : w.pipe === "A"
      ? 3
      : w.mode === "src"
        ? 2
        : 1;
  return (how << 8) | (w.distance << 5) | w.token;
}
function waitOf(code: number, send: boolean): Wait | null {
  const token = code & 31;
  const how = code >> 8;
  if (how !== 0) {
    const distance = (code >> 5) & 7;
    if (distance === 0) return null;
    if (send)
      return {
        distance,
        pipe: how === 1 ? "A" : how === 2 ? "F" : "I",
        token,
        mode: "set",
      };
    return {
      distance,
      pipe: how === 3 ? "A" : "",
      token,
      mode: how === 2 ? "src" : "dst",
    };
  }
  const kind = code >> 5;
  if (kind >= 4) {
    const mode = ([, , , , "dst", "src", "set"] as const)[kind];
    return mode === undefined ? null : { distance: 0, pipe: "", token, mode };
  }
  const distance = code & 7;
  const pipe = PIPES[code >> 3];
  if (pipe === undefined || (distance === 0 && pipe !== "")) return null;
  return distance === 0 ? NO_WAIT : { distance, pipe, token: 0, mode: "" };
}

// ---------------------------------------------------------------- operands

/** `low`: where the lowest bit of its byte is, if there is room for it. */
function putPlace(
  w: Uint32Array,
  o: Operand,
  [, at]: Range,
  indirect: Range | null,
  low: Range | null,
): void {
  if (low !== null) set(w, low, o.byte & 1);
  if (o.address >= 0) {
    if (indirect === null) throw new Error("xe2: an address where none can be");
    set(w, indirect, 1);
    set(w, [at + 9, at], (o.byte >> 1) & 0x3ff);
    set(w, [at + 13, at + 10], o.address);
    return;
  }
  if (o.file === "virtual" && o.virtual!.at < 0)
    throw new Error(`xe2: ${o.virtual!.name} has no register yet`);
  const place =
    o.file === "virtual" ? o.virtual!.at + o.byte : o.nr * 64 + o.byte;
  set(w, [at, at], o.file === "arf" ? 0 : 1);
  set(w, [at + 5, at + 1], (place & 63) >> 1);
  set(w, [at + 13, at + 6], place >> 6);
}
function placeAt(
  w: Uint32Array,
  [, at]: Range,
  indirect: Range | null,
  low: Range | null,
): Partial<Operand> {
  const odd = low === null ? 0 : get(w, low);
  if (indirect !== null && get(w, indirect) === 1) {
    const byte = (get(w, [at + 9, at]) << 1) | odd;
    return {
      file: "grf",
      address: get(w, [at + 13, at + 10]),
      byte: (byte << 21) >> 21,
    };
  }
  return {
    file: get(w, [at, at]) === 1 ? "grf" : "arf",
    nr: get(w, [at + 13, at + 6]),
    byte: get(w, [at + 5, at + 1]) * 2 + odd,
  };
}
/** 16 bits are written twice (the hardware wants them so). */
const putImmediate = (w: Uint32Array, o: Operand) => {
  const two = SIZE[o.type] === 2;
  set(w, F.IMM, two ? (o.bits & 0xffff) * 0x10001 : o.bits >>> 0);
  if (SIZE[o.type] === 8) set(w, F.IMM_HIGH, o.high >>> 0);
};
function immediateAt(w: Uint32Array, type: RegType): Operand {
  const bits = get(w, F.IMM);
  return operand({
    file: "imm",
    type,
    bits: SIZE[type] === 2 ? bits & 0xffff : bits,
    high: SIZE[type] === 8 ? get(w, F.IMM_HIGH) : 0,
  });
}

type Source = {
  imm: Range;
  type: Range;
  abs: Range;
  negate: Range;
  place: Range;
  low: Range | null;
  indirect: Range;
  vstride: Range;
  width: Range;
  hstride: Range;
};
const SOURCES: readonly [Source, Source] = [
  {
    imm: F.SRC0_IMM,
    type: F.SRC0_TYPE,
    abs: F.SRC0_ABS,
    negate: F.SRC0_NEGATE,
    place: F.SRC0,
    low: F.SRC0_LOW,
    indirect: F.SRC0_INDIRECT,
    vstride: F.SRC0_VSTRIDE,
    width: F.SRC0_WIDTH,
    hstride: F.SRC0_HSTRIDE,
  },
  {
    imm: F.SRC1_IMM,
    type: F.SRC1_TYPE,
    abs: F.SRC1_ABS,
    negate: F.SRC1_NEGATE,
    place: F.SRC1,
    low: null,
    indirect: F.SRC1_INDIRECT,
    vstride: F.SRC1_VSTRIDE,
    width: F.SRC1_WIDTH,
    hstride: F.SRC1_HSTRIDE,
  },
];
/** Of <VxH> and <Vx1>. */
const ONE_DIMENSIONAL = 7;

function putSource(w: Uint32Array, o: Operand, f: Source): void {
  set(w, f.type, TYPES[o.type]);
  if (o.file === "imm") {
    set(w, f.imm, 1);
    putImmediate(w, o);
    return;
  }
  putPlace(w, o, f.place, f.indirect, f.low);
  set(w, f.negate, +o.negate);
  set(w, f.abs, +o.abs);
  set(w, f.vstride, o.vstride < 0 ? ONE_DIMENSIONAL : strideCode(o.vstride));
  set(w, f.width, strideCode(o.width) - 1);
  set(w, f.hstride, strideCode(strideIn(o)));
}
function sourceAt(w: Uint32Array, f: Source): Operand | null {
  const code = get(w, f.type);
  if (get(w, f.imm) === 1) {
    const type = IMMEDIATE_TYPES[code];
    return type === undefined ? null : immediateAt(w, type);
  }
  const type = REGISTER_TYPES[code];
  const width = get(w, f.width);
  if (type === undefined || width > 4) return null;
  const v = get(w, f.vstride);
  return operand({
    ...placeAt(w, f.place, f.indirect, f.low),
    type,
    negate: get(w, f.negate) === 1,
    abs: get(w, f.abs) === 1,
    vstride: v === ONE_DIMENSIONAL ? -1 : strideOf(v),
    width: 1 << width,
    hstride: strideOf(get(w, f.hstride)),
  });
}
/** A destination has only one stride. */
const written = (o: Partial<Operand>, type: RegType, hstride: number) =>
  operand({ ...o, type, vstride: 0, width: 0, hstride });

// ---------------------------------------------------------------- one, two and three sources

function putBasic(w: Uint32Array, i: Inst, sources: number): void {
  if (i.dst !== null) {
    set(w, F.DST_TYPE, TYPES[i.dst.type]);
    putPlace(w, i.dst, F.DST, F.DST_INDIRECT, F.DST_LOW);
  }
  // (sync has none, but the validator wants a stride all the same.)
  set(w, F.DST_HSTRIDE, i.dst === null ? 1 : strideCode(i.dst.hstride));
  for (let n = 0; n < sources; n++)
    putSource(w, i.src[n] ?? nothing(), SOURCES[n]);
}
function basicAt(w: Uint32Array, i: Inst, sources: number): boolean {
  if (i.op !== "sync") {
    const type = REGISTER_TYPES[get(w, F.DST_TYPE)];
    if (type === undefined) return false;
    i.dst = written(
      placeAt(w, F.DST, F.DST_INDIRECT, F.DST_LOW),
      type,
      strideOf(get(w, F.DST_HSTRIDE)),
    );
  }
  for (let n = 0; n < sources; n++) {
    const s = sourceAt(w, SOURCES[n]);
    if (s === null) return false;
    i.src.push(s);
  }
  // Those that have fewer than there's room for.
  if ((i.op === "math" || i.op === "sync") && isNothing(i.src[sources - 1]))
    i.src.pop();
  return true;
}

const short = (o: Operand) => TYPES[o.type] & 7;
function putThree(w: Uint32Array, i: Inst): void {
  const dst = i.dst!;
  const [a, b, c] = i.src;
  set(w, F.T_FLOAT, +isFloat(dst.type));
  set(w, F.T_DST_TYPE, short(dst));
  putPlace(w, dst, F.DST, null, null);
  set(w, F.T_DST_HSTRIDE, dst.hstride - 1);
  const region = (o: Operand, last: boolean) => {
    const r = ternary(o, last);
    if (r === null) throw new Error("xe2: a region three sources can't have");
    return r;
  };
  set(w, F.T_SRC0_TYPE, short(a));
  set(w, F.T_SRC1_TYPE, short(b));
  set(w, F.T_SRC2_TYPE, short(c));
  if (a.file === "imm") {
    set(w, F.SRC0_IMM, 1);
    set(w, F.T_SRC0_IMM, a.bits & 0xffff);
  } else {
    const [v, h] = region(a, false);
    putPlace(w, a, F.SRC0, null, null);
    set(w, F.T_SRC0_VSTRIDE_HIGH, T_VSTRIDES.indexOf(v) >> 1);
    set(w, F.T_SRC0_VSTRIDE_LOW, T_VSTRIDES.indexOf(v) & 1);
    set(w, F.SRC0_HSTRIDE, strideCode(h));
  }
  const [v, h] = region(b, false);
  putPlace(w, b, F.SRC1, null, null);
  set(w, F.T_SRC1_VSTRIDE_HIGH, T_VSTRIDES.indexOf(v) >> 1);
  set(w, F.T_SRC1_VSTRIDE_LOW, T_VSTRIDES.indexOf(v) & 1);
  set(w, F.SRC1_HSTRIDE, strideCode(h));
  if (c.file === "imm") {
    set(w, F.T_SRC2_IS_IMM, 1);
    set(w, F.T_SRC2_IMM, c.bits & 0xffff);
  } else {
    putPlace(w, c, F.T_SRC2, null, null);
    set(w, F.T_SRC2_HSTRIDE, strideCode(region(c, true)[1]));
  }
  if (i.op === "bfn") {
    set(w, F.BFN_TABLE_HIGH, i.table >> 4);
    set(w, F.BFN_TABLE_LOW, i.table & 15);
    return;
  }
  set(w, F.SRC0_NEGATE, +a.negate);
  set(w, F.SRC0_ABS, +a.abs);
  set(w, F.T_SRC1_NEGATE, +b.negate);
  set(w, F.T_SRC1_ABS, +b.abs);
  set(w, F.T_SRC2_NEGATE, +c.negate);
  set(w, F.T_SRC2_ABS, +c.abs);
}
function threeAt(w: Uint32Array, i: Inst): boolean {
  const names = get(w, F.T_FLOAT) === 1 ? SHORT_FLOATS : SHORT_INTEGERS;
  const [d, t0, t1, t2] = [
    F.T_DST_TYPE,
    F.T_SRC0_TYPE,
    F.T_SRC1_TYPE,
    F.T_SRC2_TYPE,
  ].map((f) => names[get(w, f)]);
  if (d === null || t0 === null || t1 === null || t2 === null) return false;
  i.dst = written(
    placeAt(w, F.DST, null, null),
    d,
    get(w, F.T_DST_HSTRIDE) + 1,
  );
  const two = (
    type: RegType,
    place: Range,
    high: Range,
    low: Range,
    h: Range,
  ) => {
    const vstride = T_VSTRIDES[get(w, high) * 2 + get(w, low)];
    const hstride = strideOf(get(w, h));
    const width =
      vstride === 0 ? 1 : hstride === 0 ? vstride : vstride / hstride;
    return operand({
      ...placeAt(w, place, null, null),
      type,
      vstride,
      width,
      hstride,
    });
  };
  const half = (type: RegType, f: Range) =>
    operand({ file: "imm", type, bits: get(w, f) });
  let a =
    get(w, F.SRC0_IMM) === 1
      ? half(t0, F.T_SRC0_IMM)
      : two(
          t0,
          F.SRC0,
          F.T_SRC0_VSTRIDE_HIGH,
          F.T_SRC0_VSTRIDE_LOW,
          F.SRC0_HSTRIDE,
        );
  let b = two(
    t1,
    F.SRC1,
    F.T_SRC1_VSTRIDE_HIGH,
    F.T_SRC1_VSTRIDE_LOW,
    F.SRC1_HSTRIDE,
  );
  let c =
    get(w, F.T_SRC2_IS_IMM) === 1
      ? half(t2, F.T_SRC2_IMM)
      : operand({
          ...placeAt(w, F.T_SRC2, null, null),
          type: t2,
          vstride: strideOf(get(w, F.T_SRC2_HSTRIDE)),
        });
  // (Widths below 1: a region that says nothing.)
  if (a.width < 1 || b.width < 1) return false;
  if (i.op === "bfn") {
    i.table = get(w, F.BFN_TABLE_HIGH) * 16 + get(w, F.BFN_TABLE_LOW);
  } else {
    const is = (f: Range) => get(w, f) === 1;
    a = { ...a, negate: is(F.SRC0_NEGATE), abs: is(F.SRC0_ABS) };
    b = { ...b, negate: is(F.T_SRC1_NEGATE), abs: is(F.T_SRC1_ABS) };
    c = { ...c, negate: is(F.T_SRC2_NEGATE), abs: is(F.T_SRC2_ABS) };
  }
  i.src = [a, b, c];
  return true;
}

// ---------------------------------------------------------------- messages

function putSend(w: Uint32Array, i: Inst): void {
  const s = i.send!;
  set(w, F.EOT, +s.eot);
  set(w, F.CONDITION, s.sfid);
  // (Whole registers: what's in the lower bits is the descriptor's.)
  const whole = (o: Operand | undefined, f: Range) => {
    const at = f[1];
    if (o === undefined || isNothing(o)) return;
    if (o.file === "virtual" && o.virtual!.at < 0)
      throw new Error(`xe2: ${o.virtual!.name} has no register yet`);
    set(w, [at, at], o.file === "arf" ? 0 : 1);
    const first = o.file === "virtual" ? o.virtual!.at + o.byte : o.nr * 64;
    set(w, [at + 13, at + 6], first >> 6);
  };
  whole(i.dst ?? undefined, F.DST);
  whole(i.src[0], F.SRC0);
  whole(i.src[1], F.SRC1);
  if (s.descFrom !== null) set(w, F.DESC_REG, 1);
  else scatter(w, DESC, s.desc >>> 0);
  if (lengthIsHere(s)) set(w, F.SRC1_LENGTH, s.lengths[1]);
  if (s.exFrom === null) {
    scatter(w, EX, s.ex >>> 0);
    return;
  }
  set(w, F.EX_REG, 1);
  set(w, F.EX_FROM, s.exFrom.byte >> 2);
  scatter(w, EX_EXTRA, s.exExtra >>> 0);
  // (Messages to UGM have no such bit: theirs always are.)
  if (s.bindless && s.sfid !== SFID.UGM) set(w, F.BINDLESS, 1);
}
function sendAt(w: Uint32Array, i: Inst): void {
  const whole = (at: number) =>
    get(w, [at, at]) === 1
      ? operand({
          file: "grf",
          nr: get(w, [at + 13, at + 6]),
          vstride: 1,
        })
      : operand({ nr: get(w, [at + 13, at + 6]), vstride: 1 });
  const sfid = get(w, F.CONDITION);
  const byRegister = get(w, F.DESC_REG) === 1;
  const exByRegister = get(w, F.EX_REG) === 1;
  const desc = byRegister ? 0 : gather(w, DESC);
  const s = {
    sfid,
    desc,
    descFrom: byRegister ? operand({ nr: 0x10 }) : null,
    ex: exByRegister ? 0 : gather(w, EX),
    exFrom: exByRegister
      ? operand({ nr: 0x10, byte: get(w, F.EX_FROM) * 4 })
      : null,
    exExtra: 0,
    bindless: exByRegister && (sfid === SFID.UGM || get(w, F.BINDLESS) === 1),
    lengths: [0, 0, 0] as [number, number, number],
    eot: get(w, F.EOT) === 1,
    pure: false,
    what: "",
  };
  // (Bit 15 of it and `bindless` are the same one.)
  if (exByRegister && sfid === SFID.UGM) s.exExtra = gather(w, EX_EXTRA);
  s.lengths = [
    (desc >>> 25) & 15,
    lengthIsHere(s) ? get(w, F.SRC1_LENGTH) : 0,
    (desc >>> 20) & 31,
  ];
  s.pure = onlyReads(s);
  s.what = describe(s, i.exec);
  i.send = s;
  const dst = whole(F.DST[1]);
  i.dst = written(dst, "ud", 1);
  i.src = [whole(F.SRC0[1]), whole(F.SRC1[1])];
}

// ---------------------------------------------------------------- all

/** What it is with no operands: what decode() begins with, and has for what it doesn't know. */
export const blank = (op: Op): Inst => ({
  op,
  exec: 1,
  first: 0,
  noMask: false,
  predicate: null,
  condition: "",
  flag: 0,
  saturate: false,
  dst: null,
  src: [],
  math: null,
  sync: null,
  table: 0,
  send: null,
  wait: NO_WAIT,
  jip: 0,
  uip: 0,
  atomic: false,
  branchControl: false,
  line: 0,
});

/** Throws if something has no place: that's for refuses() to find before. */
export function toWords(i: Inst, w: Uint32Array): void {
  const { code, format } = OPCODES.get(i.op)!;
  w.fill(0);
  set(w, F.OPCODE, code);
  if (format === "illegal") return;
  set(w, F.WAIT, waitCode(i.wait, format === "send"));
  set(w, F.EXEC, strideCode(i.exec) - 1);
  set(w, F.FIRST, i.first / 8);
  set(w, F.NO_MASK, +i.noMask);
  set(w, F.ATOMIC, +i.atomic);
  if (i.predicate !== null) {
    set(w, F.PREDICATE, PREDICATES.indexOf(i.predicate.how));
    set(w, F.INVERSE, +i.predicate.inverse);
    set(w, F.FLAG, i.predicate.flag);
  } else if (i.condition !== "") set(w, F.FLAG, i.flag);
  if (i.saturate) set(w, F.SATURATE, 1);
  if (i.op === "bfn")
    set(w, F.BFN_CONDITION, BFN_CONDITIONS.indexOf(i.condition));
  else if (i.condition !== "")
    set(w, F.CONDITION, CONDITIONS.indexOf(i.condition));
  if (format === "one") putBasic(w, i, 1);
  else if (format === "two") putBasic(w, i, 2);
  else if (format === "three") putThree(w, i);
  else if (format === "send") putSend(w, i);
  else if (format === "branch") {
    if (i.op !== JOIN) set(w, F.BRANCH_CONTROL, +i.branchControl);
    set(w, F.SRC0_IMM, 1);
    set(w, F.IMM, i.jip >>> 0);
    if (TWO_TARGETS.has(i.op)) {
      set(w, F.SRC1_IMM, 1);
      set(w, F.IMM_HIGH, i.uip >>> 0);
    }
  }
  if (i.op === "math") set(w, F.CONDITION, MATH.indexOf(i.math));
  if (i.op === "sync")
    for (const [number, name] of SYNC)
      if (name === i.sync) set(w, F.CONDITION, number);
}

/** null: there's something of it that isn't known. */
export function fromWords(w: Uint32Array): Inst | null {
  const known = BY_CODE.get(get(w, F.OPCODE));
  if (known === undefined) return null;
  const { op, format } = known;
  const i = blank(op);
  if (format === "illegal") return i;
  const exec = get(w, F.EXEC);
  const wait = waitOf(get(w, F.WAIT), format === "send");
  if (exec > 5 || wait === null || get(w, F.DEBUG) === 1) return null;
  i.exec = 1 << exec;
  i.wait = wait;
  i.first = get(w, F.FIRST) * 8;
  i.noMask = get(w, F.NO_MASK) === 1;
  i.atomic = get(w, F.ATOMIC) === 1;
  const flag = get(w, F.FLAG);
  const how = PREDICATES[get(w, F.PREDICATE)];
  if (how !== null)
    i.predicate = { flag, inverse: get(w, F.INVERSE) === 1, how };
  if (format === "nop") return i;
  let fine = true;
  if (format === "one") fine = basicAt(w, i, 1);
  else if (format === "two") fine = basicAt(w, i, 2);
  else if (format === "three") fine = threeAt(w, i);
  else if (format === "send") sendAt(w, i);
  else {
    // (A register to go by: only calls have that, and we have none.)
    if (get(w, F.SRC0_IMM) === 0) return null;
    i.branchControl = op !== JOIN && get(w, F.BRANCH_CONTROL) === 1;
    i.jip = get(w, F.IMM) | 0;
    if (TWO_TARGETS.has(op)) i.uip = get(w, F.IMM_HIGH) | 0;
  }
  if (!fine) return null;
  if (format === "one" || format === "two" || format === "three")
    if (op !== "bfn") i.saturate = get(w, F.SATURATE) === 1;
  const code = get(w, F.CONDITION);
  let condition: Inst["condition"] | null | undefined = "";
  if (op === "math") {
    i.math = MATH[code];
    if (i.math === null) return null;
  } else if (op === "sync") {
    i.sync = SYNC.get(code) ?? null;
    if (i.sync === null) return null;
  } else if (op === "bfn") condition = BFN_CONDITIONS[get(w, F.BFN_CONDITION)];
  else if (format === "three" || format === "two") condition = CONDITIONS[code];
  // (64 bits of an immediate are where the condition would be.)
  else if (
    format === "one" &&
    !(i.src[0].file === "imm" && SIZE[i.src[0].type] === 8)
  )
    condition = CONDITIONS[code];
  if (condition === null || condition === undefined) return null;
  i.condition = condition;
  if (condition !== "") i.flag = flag;
  return i;
}
