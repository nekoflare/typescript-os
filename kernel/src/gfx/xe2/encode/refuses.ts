// What the hardware doesn't have: Mesa's gen_validate.cpp, for Xe2 (20.01),
// with the names of its functions where there's one for one of these. Without
// what's of bfloats, dpas, the scalar register, 2D blocks, 256 registers and
// all but the simplest operands by address, none of which we have; and with a few more things that it leaves to others,
// or that have no place in the instruction's words.
import {
  ARF,
  GRF,
  GRFS,
  isNothing,
  SBIDS,
  SFID,
  SIZE,
  type Inst,
  type Operand,
  type RegType,
} from "../machine";
import {
  BFN_CONDITIONS,
  DESC,
  EX,
  EX_EXTRA,
  formatOf,
  isFloat,
  strideCode,
} from "./layout";
import type { Format, Pieces } from "./layout";
import { isLsc, LSC_OP } from "./messages";
import { lengthIsHere, strideIn, ternary } from "./words";

// (Every instruction goes through all of this, and few of them are refused: so
// it goes over operands by loops, and makes nothing on its way.)
type Why = string | null;

/** A value's bytes: an immediate of several numbers counts as one of them. */
const sizeOf = (t: RegType) => (t === "uv" || t === "v" ? 2 : SIZE[t]);
const isInt = (t: RegType) => !isFloat(t);
const isDword = (t: RegType) => t === "d" || t === "ud";
const isVector = (t: RegType) => t === "uv" || t === "v" || t === "vf";
const signless = (t: RegType): RegType =>
  t === "ub"
    ? "b"
    : t === "uw"
      ? "w"
      : t === "ud"
        ? "d"
        : t === "uq"
          ? "q"
          : t === "uv"
            ? "v"
            : t;

/** An operand, with what's known of where it is. */
type Placed = {
  o: Operand;
  type: RegType;
  size: number;
  /** An immediate, or nothing at all, has no place. */
  register: boolean;
  grf: boolean;
  /**
   * The byte of its register that it begins at, and how far that is known:
   * a virtual register's place isn't yet, but for its alignment. With 4 all
   * that's known is what's left when it's divided by 4.
   */
  sub: number;
  known: number;
  vstride: number;
  width: number;
  hstride: number;
};
function placed(o: Operand): Placed {
  // (By address it can be anywhere.)
  let sub = o.address < 0 ? o.byte : 0;
  let known = o.address < 0 ? GRF : SIZE[o.type];
  if (o.file === "virtual") {
    const v = o.virtual!;
    if (v.at < 0) known = Math.min(v.align, GRF);
    else sub += v.at;
  }
  return {
    o,
    type: o.type,
    size: sizeOf(o.type),
    register: o.file !== "imm" && !isNothing(o),
    grf: (o.file === "grf" || o.file === "virtual") && o.address < 0,
    sub: sub % known,
    known,
    vstride: o.vstride,
    width: o.width,
    hstride: strideIn(o),
  };
}
/** It certainly doesn't begin at a multiple of `by`. */
const isOff = (p: Placed, by: number) => p.sub % Math.min(by, p.known) !== 0;
/** The two certainly don't begin at the same byte of a register. */
const isElsewhere = (a: Placed, b: Placed) => {
  const known = Math.min(a.known, b.known);
  return a.sub % known !== b.sub % known;
};
const isOne = (o: Operand) =>
  o.vstride === 0 && o.width === 1 && strideIn(o) === 0;
const isScalar = (p: Placed) => isOne(p.o);
/** Values as far from each other everywhere. */
const isLinear = (p: Placed) =>
  p.vstride === p.width * p.hstride || (p.hstride === 0 && p.width === 1);
const isAccumulator = (o: Operand | undefined) =>
  o !== undefined && o.file === "arf" && (o.nr & 0xf0) === ARF.ACCUMULATOR;
const modified = (o: Operand) => o.negate || o.abs;

// ---------------------------------------------------------------- what has a place at all

function fits(pieces: Pieces, value: number): boolean {
  let room = 0;
  for (const piece of pieces)
    room += (2 ** (piece[0] - piece[1] + 1) - 1) * 2 ** piece[2];
  return ((value & ~room) | 0) === 0;
}

/** How many sources there's room for. */
const SOURCES: Record<Format, number> = {
  one: 1,
  two: 2,
  three: 3,
  send: 2,
  branch: 0,
  nop: 0,
  illegal: 0,
};
function noPlace(i: Inst, format: Format): Why {
  if (strideCode(i.exec) < 1 || i.exec > 32)
    return `there are no ${i.exec} lanes`;
  if (i.first % 8 !== 0 || i.first < 0 || i.first > 24)
    return "the first lane has to be 0, 8, 16 or 24";
  if (i.first % i.exec !== 0)
    return "the first lane has to be a multiple of how many there are";
  const p = i.predicate;
  if (p !== null && !(p.flag >= 0 && p.flag < 8))
    return `there's no flag ${p.flag}`;
  if (i.condition !== "") {
    if (!(i.flag >= 0 && i.flag < 8)) return `there's no flag ${i.flag}`;
    if (p !== null && p.flag !== i.flag)
      return "there's room for one flag: the predicate's and the condition's have to be the same";
    if (!["one", "two", "three"].includes(format))
      return "it can't have a condition";
    if (i.op === "math" || i.op === "sync") return "it can't have a condition";
    if (
      format === "one" &&
      i.src[0]?.file === "imm" &&
      SIZE[i.src[0].type] === 8
    )
      return "there's no room for a condition besides 64 bits";
  }
  if (
    i.saturate &&
    (!["one", "two", "three"].includes(format) || i.op === "bfn")
  )
    return "it can't saturate";
  if ((i.op === "math") !== (i.math !== null)) return "which function of math?";
  if ((i.op === "sync") !== (i.sync !== null)) return "which kind of sync?";
  if ((format === "send") !== (i.send !== null))
    return "a message has to have a descriptor, and nothing else has one";

  if (format === "branch") {
    if (i.dst !== null || i.src.length > 0) return "a branch has no operands";
    return null;
  }
  const count = SOURCES[format];
  const fewer =
    i.op === "math" || i.op === "sync" || format === "send" ? count - 1 : count;
  if (i.src.length > count || i.src.length < fewer)
    return `it has ${count} sources, not ${i.src.length}`;
  const hasDst = i.op !== "sync" && count > 0;
  if (hasDst !== (i.dst !== null))
    return hasDst ? "it has to have a destination" : "it has no destination";
  if (format === "send") return null;

  for (let n = -1; n < i.src.length; n++) {
    const o = n < 0 ? i.dst : i.src[n];
    if (o === null || o.file === "imm") continue;
    if (o.type === "bf") return "we have no bfloats";
    if (isVector(o.type)) return `only an immediate can be ${o.type}`;
    if (o.address >= 0) {
      // (Mesa's brw has these. What else there could be nobody has.)
      if (i.op !== "mov" || o === i.dst || !isOne(o))
        return "by address only a mov reads, one value for all lanes";
      if (o.address > 15) return `a0 has no word ${o.address}`;
      if (o.byte < -1024 || o.byte > 1023)
        return "an address is at most 1023 bytes away";
      if (o.byte % 2 !== 0) return "it can't begin at an odd byte";
      continue;
    }
    if (o.file !== "virtual" && (o.byte < 0 || o.byte >= GRF))
      return `a register has no byte ${o.byte}`;
    // (The validator doesn't look, and its assembler can't say it. Of flags jay reads some so.)
    if (o.file !== "arf" && o.byte % SIZE[o.type] !== 0)
      return `${o.type} can't begin at byte ${o.byte}`;
    // (There's room for that bit with bytes only: they are what needs it.)
    if ((format === "three" || o === i.src[1]) && o.byte % 2 !== 0)
      return "it can't begin at an odd byte";
  }
  if (i.dst !== null) {
    if (i.dst.file === "imm") return "nothing can be written to an immediate";
    if (modified(i.dst)) return "a destination has no - or abs";
  }
  for (let n = 0; n < i.src.length; n++) {
    const s = i.src[n];
    if (s.file === "imm") {
      if (modified(s)) return "an immediate has no - or abs";
      if (s.type === "b" || s.type === "ub")
        return "an immediate can't be a byte";
      if (s.type === "bf") return "we have no bfloats";
      if (format === "two" && n === 0)
        return "of two sources only the second can be an immediate";
      if (format === "two" && SIZE[s.type] === 8)
        return "there's room for 64 bits only if there's one source";
      if (format === "three") {
        if (n === 1) return "the second of three sources can't be an immediate";
        if (SIZE[s.type] !== 2)
          return "of three sources an immediate has 16 bits";
      }
    } else if (format === "three") {
      if (ternary(s, n === 2) === null)
        return `source ${n}: a region that three sources can't have`;
    } else {
      if (strideCode(s.vstride) < 0 || s.vstride > 32)
        return `source ${n}: there's no vertical stride ${s.vstride}`;
      if (strideCode(s.width) < 1 || s.width > 16)
        return `source ${n}: there's no width ${s.width}`;
      const h = strideIn(s);
      if (strideCode(h) < 0 || h > 4)
        return `source ${n}: there's no horizontal stride ${h}`;
    }
  }
  return null;
}

function waitRestrictions(i: Inst, format: Format): Why {
  const { distance, pipe, token, mode } = i.wait;
  if (!(distance >= 0 && distance <= 7))
    return `it can't wait for what's ${distance} before it`;
  if (mode === "") return null;
  if (!(token >= 0 && token < SBIDS)) return `there's no token ${token}`;
  if (mode === "set" && format !== "send")
    return "only a message can be waited for by a token";
  if (distance === 0) return null;
  if (format === "send") {
    if (mode !== "set")
      return "a message that waits for a distance can't wait for a token";
    if (!["A", "F", "I"].includes(pipe))
      return "a message with a token can only wait for A, F or I";
  } else if (pipe !== "" && !(pipe === "A" && mode === "dst"))
    return "with a token's, only a distance in its own pipe can be waited for, or, with dst, in all";
  return null;
}

// ---------------------------------------------------------------- what the validator says

/** What of the register file (or of a virtual register) a region touches is there. */
function isThere(o: Operand, extent: number): Why {
  if (isNothing(o) || o.address >= 0) return null;
  if (o.file === "grf" && o.nr * GRF + o.byte + extent > GRFS * GRF)
    return `there are only ${GRFS} registers`;
  if (o.file !== "virtual") return null;
  const v = o.virtual!;
  if (o.byte < 0 || o.byte + extent > v.bytes)
    return `bytes ${o.byte} to ${o.byte + extent} are more than ${v.name} has (${v.bytes})`;
  if (v.at >= 0 && v.at + o.byte + extent > GRFS * GRF)
    return `there are only ${GRFS} registers`;
  return null;
}

function threeSources(i: Inst, dst: Placed): Why {
  const d = dst.o;
  if (d.file === "arf" && !isNothing(d) && !isAccumulator(d))
    return "of three sources the result can't go to that register";
  if (d.hstride !== 1 && d.hstride !== 2)
    return "the result of three sources has stride 1 or 2";
  for (const s of i.src)
    if (isFloat(s.type) !== isFloat(d.type))
      return "three sources and what comes of them have to be all floats or all integers";
  if (i.op === "bfi2" && i.src.some((s) => s.file === "imm"))
    return "bfi2 can't have immediates";
  if (
    i.op === "add3" &&
    i.src.some((s) => s.file === "imm" && s.type !== "w" && s.type !== "uw")
  )
    return "add3's immediates have to be w or uw";
  if (i.op === "mad" && isDword(d.type))
    if (i.src[2].type !== "w" && i.src[2].type !== "uw")
      return "mad's third source has to be w or uw if the result is d or ud";
  if (SIZE[i.src[1].type] === 1 || SIZE[i.src[2].type] === 1)
    return "only the first source can be bytes";
  return null;
}

const mixed = (a: string, b: string) =>
  (a === "f" && b === "hf") || (a === "hf" && b === "f");
const widened = (t: RegType): RegType =>
  t === "vf"
    ? "f"
    : isFloat(t)
      ? t
      : SIZE[t] === 8
        ? "q"
        : isDword(t)
          ? "d"
          : "w";
/** The type it's calculated in. */
function executionType(dst: RegType, src: readonly Placed[]): RegType {
  const a = widened(src[0].type);
  if (src.length === 1) return a === "hf" ? dst : a;
  const b = widened(src[1].type);
  if (mixed(a, b) || mixed(a, dst) || mixed(b, dst)) return "f";
  if (a === b) return a;
  return (["q", "d", "w"] as const).find((t) => t === a || t === b) ?? "df";
}

/** general_restrictions_based_on_operand_types */
function types(i: Inst, dst: Placed, src: readonly Placed[]): Why {
  if (src.length > 1 && src[1].size === 1)
    return "only the first source can be bytes";
  if (i.op === "srnd")
    if (dst.type !== "hf" || src.some((s) => s.type !== "f"))
      return "srnd makes hf of two f";
  if (i.exec === 1) return null;
  if (
    i.op === "math" &&
    src.some((s) => s.type === "hf" && s.register && isScalar(s))
  )
    return "math can't have one hf for all lanes (workaround 22016140776)";

  const stride = dst.o.hstride;
  const raw =
    i.op === "mov" &&
    !i.saturate &&
    !isVector(src[0].type) &&
    !modified(src[0].o) &&
    signless(dst.type) === signless(src[0].type);
  if (dst.size === 1 && stride === 1 && !raw)
    return "only a mov that changes nothing can write bytes next to each other";
  // Whether any source is of one byte, of eight, hf, an integer, or of another type than the result.
  let bytes = false;
  let wide = false;
  let halves = false;
  let integers = false;
  let others = false;
  for (let n = 0; n < src.length; n++) {
    const s = src[n];
    if (s.size === 1) bytes = true;
    if (s.size === 8) wide = true;
    if (s.type === "hf") halves = true;
    if (isInt(s.type)) integers = true;
    if (s.type !== dst.type) others = true;
  }
  if ((dst.size === 1 && wide) || (dst.size === 8 && bytes))
    return "there's no way from 64 bits to a byte, or back";
  if ((dst.type === "hf" && wide) || (dst.size === 8 && halves))
    return "there's no way from 64 bits to hf, or back";
  const mix = isMixed(dst, src);
  if (others && (dst.type === "hf" || halves)) {
    if ((dst.type === "hf" && integers) || (isInt(dst.type) && halves)) {
      if (stride * dst.size !== 4 || isOff(dst, 4))
        return "between hf and integers, each result has 4 bytes, and begins at a multiple of 4";
    } else if (dst.type === "hf")
      if (stride !== 2 && !(mix && stride === 1 && !isOff(dst, 16)))
        return "hf have to be 4 bytes apart, or next to each other from a multiple of 16 bytes on";
  }
  const size = sizeOf(executionType(dst.type, src));
  if (!mix && size > dst.size) {
    if (!(dst.size === 1 && raw) && stride * dst.size !== size)
      return `it's calculated with ${size} bytes: results have to be as far from each other`;
    if (isOff(dst, size))
      if (dst.size !== 1 || dst.sub % size !== 1)
        return `it's calculated with ${size} bytes: the result has to begin at a multiple of that`;
  }
  return null;
}
function isMixed(dst: Placed, src: readonly Placed[]): boolean {
  for (let n = 0; n < src.length; n++)
    if (mixed(src[n].type, dst.type)) return true;
  return src.length > 1 && mixed(src[0].type, src[1].type);
}

/** general_restrictions_on_region_parameters, and region_alignment_rules */
function regions(i: Inst, dst: Placed, src: readonly Placed[]): Why {
  for (let n = 0; n < src.length; n++) {
    const s = src[n];
    if (!s.register) continue;
    const { vstride: v, width: w, hstride: h } = s;
    if (i.exec < w)
      return `source ${n}: its rows are wider than there are lanes`;
    if (i.exec === w && h !== 0 && v !== w * h)
      return `source ${n}: the vertical stride of one row has to be its length`;
    if (i.exec === 1 && w === 1 && v !== 0)
      return `source ${n}: one lane reads <0;1,0>`;
    if (v === 0 && h === 0 && w !== 1)
      return `source ${n}: one value for all lanes is <0;1,0>`;
    if (!s.grf) continue;
    if (s.known === GRF) {
      for (let y = 0; y < i.exec / w; y++) {
        const row = s.sub + y * v * s.size;
        const last = row + (w - 1) * h * s.size + s.size - 1;
        if (row >> 6 !== last >> 6)
          return `source ${n}: a row goes over a register's end`;
      }
    }
    if (last(i.exec, s) + s.sub >= 2 * GRF)
      return `source ${n}: it's in more than two registers`;
  }
  if (dst.o.hstride === 0) return "a destination can't have stride 0";
  if (!dst.grf) return null;
  const step = dst.o.hstride * dst.size;
  if ((i.exec - 1) * step + dst.sub >= 2 * GRF)
    return "the result is in more than two registers";
  if (i.op === "math" && dst.known === GRF) {
    let lower = 0;
    for (let n = 0; n < i.exec; n++) if (dst.sub + n * step < GRF) lower++;
    if (lower !== i.exec && lower * 2 !== i.exec)
      return "math has to write as much to one register as to the other";
  }
  return null;
}
/** Where the last value of a region begins, from where the first does. */
function last(exec: number, s: Placed): number {
  const width = Math.min(s.width, exec);
  return ((exec / width - 1) * s.vstride + (width - 1) * s.hstride) * s.size;
}

/** special_restrictions_for_mixed_float_mode */
function mixedFloats(i: Inst, dst: Placed, src: readonly Placed[]): Why {
  if (i.op === "srnd" || !isMixed(dst, src)) return null;
  if (src.some((s) => s.o.address >= 0))
    return "f and hf can't be mixed by address";
  const toHalf = dst.type === "hf";
  if (toHalf && dst.o.hstride === 1) {
    if (isOff(dst, 16)) return "hf made of f have to begin at a multiple of 16";
    if (i.exec > 8) return "hf made of f, next to each other, are 8 at most";
    if (src.some((s) => isAccumulator(s.o) && s.sub !== 0))
      return "of the accumulator hf can only be made from its beginning on";
  }
  if (i.op === "math")
    if (src.some((s) => s.type === "hf" && s.hstride <= 1))
      return "math of f and hf wants the hf 4 bytes apart";
  if (toHalf && dst.o.hstride !== 2)
    if (usesAccumulator(i))
      return "hf made with the accumulator are 4 bytes apart";
  return null;
}
const usesAccumulator = (i: Inst) =>
  ["mac", "mach", "macl"].includes(i.op) || i.src.some(isAccumulator);

/** vector_immediate_restrictions */
function severalNumbers(dst: Placed, src: readonly Placed[]): Why {
  for (let n = 0; n < src.length; n++) {
    const { type } = src[n];
    if (!isVector(type)) continue;
    if (isOff(dst, 16))
      return `${type}: the result has to begin at a multiple of 16`;
    const apart = type === "vf" ? 4 : 2;
    if (dst.size * dst.o.hstride !== apart)
      return `${type}: results have to be ${apart} bytes apart`;
  }
  return null;
}

/** special_requirements_for_handling_double_precision_data_types: it's of all floats, too */
function lanesStay(i: Inst, dst: Placed, src: readonly Placed[]): Why {
  const wide = dst.size === 8 || sizeOf(executionType(dst.type, src)) === 8;
  const multiplied = i.op === "mul" && src.every((s) => isDword(s.type));
  if (!isFloat(dst.type) && !wide && !multiplied) return null;
  for (let n = 0; n < src.length; n++) {
    const s = src[n];
    if (!s.register) continue;
    if (!isScalar(s)) {
      const stride = (s.hstride || s.vstride) * s.size;
      if (!isLinear(s) || stride !== dst.o.hstride * dst.size)
        return `source ${n}: with floats and 64 bits, each lane's value has to be where its result goes`;
      if (isElsewhere(s, dst))
        return `source ${n}: with floats and 64 bits, it has to begin at the same byte of a register as the result`;
    }
    if (isSpecial(s.o) || isSpecial(dst.o))
      return "floats and 64 bits can't be in that register";
  }
  return null;
}
const isSpecial = (o: Operand) =>
  o.file === "arf" && !isNothing(o) && !isAccumulator(o);

/** register_region_special_restrictions: for what's smaller than 4 bytes, on both sides */
function smallValues(i: Inst, dst: Placed, src: readonly Placed[]): Why {
  if (dst.size >= 4) return null;
  for (let n = 0; n < Math.min(src.length, 2); n++) {
    const s = src[n];
    if (!s.register || s.o.file === "arf" || s.size >= 4) continue;
    const { vstride: v, width: w, hstride: h } = s;
    const stride = dst.o.hstride;
    if (dst.size === 2 ? stride > 1 : stride > 2) continue;
    const step = w === 1 ? v : h;
    // (Where they are matters from here on, but for one value.)
    if (step !== 0 && (dst.known < GRF || s.known < GRF)) continue;
    const even = w === 1 || h * w === v;
    const to = dst.sub / dst.size;
    const from = s.sub / s.size;
    let fine = false;
    if (even || to % (4 / dst.size) === 0) {
      const at = (apart: number, right: boolean) =>
        step === apart && even && right;
      if (s.size === 2 && dst.size === 2)
        fine = step < 2 || at(2, to % 16 === from >> 1);
      else if (s.size === 2)
        fine = stride === 2 && (step < 2 || at(2, to % 32 === from));
      else if (n > 0) fine = false;
      else if (dst.size === 2)
        fine =
          step < 4 ||
          at(4, (2 * to) % 16 === from >> 1) ||
          at(8, (2 * to) % 8 === from >> 2);
      else if (stride === 2)
        fine =
          step < 4 ||
          at(4, to % 32 === from >> 1) ||
          at(8, to % 16 === from >> 2);
      else if (w !== 2)
        fine =
          step < 2 ||
          at(2, to % 32 === from >> 1) ||
          at(4, to % 16 === from >> 2);
      else
        fine =
          (h <= 1 && v < 4) ||
          (h === 2 && v < 2) ||
          (h === 1 &&
            v === 4 &&
            to % 32 === 2 * (from >> 2) &&
            from % 2 === 0) ||
          (h === 2 && v === 4 && to % 32 === from >> 1) ||
          (h === 4 && v === 8 && to % 16 === from >> 2);
    }
    if (!fine)
      return `source ${n}: small values can't go from there to there (the special restrictions of regions)`;
  }
  return null;
}

const MACROS =
  "it's of the macros for exact division, whose operands have a part we don't write";
// What some don't have though there's room for it, and the hardware ignores
// it: as Intel's own disassembler (IGA) knows them. The validator doesn't say.
const ops = (names: string): ReadonlySet<string> => new Set(names.split(" "));
const NO_CONDITION = ops(
  "bfe bfi1 bfi2 bfrev cbit fbh fbl mach macl movi srnd",
);
const NO_SATURATE = ops(
  "addc and bfe bfi1 bfi2 bfrev cbit cmp cmpn fbh fbl frc lzd mach macl not or rol ror srnd xor",
);
const NO_MODIFIERS = ops(
  "addc bfe bfi1 bfi2 bfn bfrev cbit dp4a fbh fbl lzd rol ror srnd subb",
);
const WORDS: readonly RegType[] = ["d", "ud", "w", "uw"];
const HALVES: readonly RegType[] = ["f", "hf"];
const DWORDS: readonly RegType[] = ["d", "ud"];
/** Whether the result and all sources are of those types. */
const only = (
  dst: Placed,
  src: readonly Placed[],
  allowed: readonly RegType[],
): boolean =>
  allowed.includes(dst.type) && src.every((s) => allowed.includes(s.type));
/** instruction_restrictions */
function ofItself(i: Inst, dst: Placed, src: readonly Placed[]): Why {
  if (i.condition !== "" && NO_CONDITION.has(i.op))
    return `${i.op} has no condition`;
  if (i.saturate && NO_SATURATE.has(i.op)) return `${i.op} doesn't saturate`;
  if (NO_MODIFIERS.has(i.op) && src.some((s) => modified(s.o)))
    return `${i.op} has no - or abs`;
  switch (i.op) {
    case "mul": {
      const [a, b] = src;
      const exec = executionType(dst.type, src);
      if (isInt(exec) && sizeOf(exec) === 4)
        if (
          src.some((s) => s.size !== 4 && s.o.file !== "imm" && modified(s.o))
        )
          return "the smaller of two integers can't have - or abs";
      if (isFloat(dst.type) && src.some((s) => isInt(s.type)))
        return "a product of integers can't be a float";
      if (src.some((s) => isInt(s.type) && isAccumulator(s.o)))
        return "integers can't be multiplied from the accumulator";
      if (isInt(b.type) && a.size < 4 && b.size === 4)
        return "the smaller of two integers has to be the second";
      if (src.some((s) => isDword(s.type)) && WORDS.includes(dst.type))
        if (i.saturate || i.condition !== "")
          return "a product of d can't saturate or have a condition";
      // (Not the validator's. On Xe2 there's no such multiplier, and Mesa
      // never has two of 32 bits: not to the accumulator, nor immediates.)
      if (isDword(a.type) && isDword(b.type) && dst.size !== 8)
        return "the second of two integers has 16 bits: 32 take the accumulator (with the lower uw of it), and macl";
      return null;
    }
    case "cmp":
    case "cmpn":
      return i.condition === "" ? "what's compared for?" : null;
    case "sel":
      return (i.condition === "") === (i.predicate === null)
        ? "sel goes by a predicate or by a condition, one of the two"
        : null;
    case "csel":
      if (i.predicate !== null) return "csel can't have a predicate";
      if (i.condition === "") return "csel has to have a condition";
      if (!only(dst, src, [...HALVES, ...WORDS]))
        return "csel has no such types";
      if (src.some((s) => s.size !== dst.size))
        return "csel's types have to have the same size";
      return null;
    case "math": {
      const f = i.math!;
      if (f.startsWith("idiv") || f === "pow") return `Xe2's math has no ${f}`;
      if (f === "invm" || f === "rsqrtm") return MACROS;
      if (src.length !== 1) return `${f} has one source`;
      if (!only(dst, src, HALVES)) return "math is for floats";
      if (src.some((s) => s.type !== dst.type))
        return "math's types have to be the same";
      if (!dst.grf) return "math's result has to go to a GRF";
      if (src.some((s) => isAccumulator(s.o)))
        return "math can't read the accumulator";
      return null;
    }
    case "madm":
      return MACROS;
    case "macl":
      // (Intel's own disassembler knows no other, though the validator does.)
      return only(dst, src, DWORDS) ? null : "macl is for d and ud";
    case "dp4a":
      return isAccumulator(src[0].o) && isAccumulator(src[1].o)
        ? "dp4a can't have the accumulator twice"
        : null;
    case "bfn":
      if (!BFN_CONDITIONS.includes(i.condition))
        return "bfn has z, g and l only";
      if (!(i.table >= 0 && i.table < 256)) return "bfn's table has 8 bits";
      if (src.some((s) => s.type !== "ud" && s.type !== "uw"))
        return "bfn is for ud and uw";
      return null;
    case "avg":
      return [dst, ...src].some((p) => isFloat(p.type) || p.size > 4)
        ? "avg is for integers of up to 32 bits"
        : null;
    case "add":
      return isInt(src[0].type) !== isInt(src[1].type)
        ? "a float and an integer can't be added"
        : null;
    case "rol":
    case "ror":
      if (dst.type !== "ud" && dst.type !== "uw") return "it makes ud or uw";
      return src[0].type !== dst.type ? "it makes what it's given" : null;
    case "and":
    case "or":
    case "xor":
    case "not":
      if (src.some((s) => s.o.abs)) return "logic has no abs";
      if (src.some((s) => s.o.negate && isAccumulator(s.o)))
        return "logic can't have ~ of the accumulator";
      return i.condition === "o" || i.condition === "u"
        ? "logic has no such condition"
        : null;
    case "bfi2":
      if (!isDword(dst.type) || src.some((s) => s.type !== dst.type))
        return "bfi2 is for d, or for ud";
      return null;
    case "add3":
      return only(dst, src, WORDS)
        ? null
        : "add3 is for integers of 16 and 32 bits";
    default:
      return null;
  }
}

/** send_restrictions, and send_descriptor_restrictions */
function message(i: Inst): Why {
  const s = i.send!;
  const [a, b] = i.src;
  const dst = i.dst!;
  for (let n = -1; n < i.src.length; n++) {
    const o = n < 0 ? dst : i.src[n];
    if (o.address >= 0) return "a message can't be by address";
    if (o.file === "imm" || (o.file === "arf" && !isNothing(o)))
      return "a message is in GRFs";
    if (isNothing(o)) continue;
    const unaligned =
      o.file === "virtual" && o.virtual!.at < 0
        ? o.virtual!.align % GRF !== 0
        : o.file === "virtual" && o.virtual!.at % GRF !== 0;
    if (o.byte % GRF !== 0 || unaligned) return "a message is whole registers";
  }
  if (isNothing(a)) return "a message has to have a payload";
  if (!(s.sfid >= 0 && s.sfid < 16)) return `there's no unit ${s.sfid}`;
  const [m, more, back] = s.lengths;
  const second = b === undefined || isNothing(b);
  if (
    !(m >= 0 && m < 16) ||
    !(more >= 0 && more < 32) ||
    !(back >= 0 && back < 32)
  )
    return "a message has up to 15 registers, and 31, and 31 come back";
  if (second && more !== 0)
    return "the second payload has a length, but isn't there";
  // (Mesa has it, for messages whose descriptor says it.)
  if (!second && more === 0 && lengthIsHere(s))
    return "the second payload has no length";
  if (isNothing(dst) && back !== 0) return "what comes back has nowhere to go";
  const beyond =
    isThere(a, m * GRF) ??
    (second ? null : isThere(b, more * GRF)) ??
    isThere(dst, back * GRF);
  if (beyond !== null) return beyond;
  if (!second && a.file === b.file) {
    const from = (o: Operand) =>
      o.file === "grf" ? o.nr : (Math.max(o.virtual!.at, 0) + o.byte) / GRF;
    const known =
      a.file === "grf" ||
      a.virtual === b.virtual ||
      (a.virtual!.at >= 0 && b.virtual!.at >= 0);
    const [x, y] = [from(a), from(b)];
    if (known && ((x <= y && y < x + m) || (y <= x && x < y + more)))
      return "a message's two payloads can't share registers";
  }
  if (s.eot && !isNothing(dst))
    return "nothing comes back to a thread that's over";
  if (s.descFrom === null) {
    if (((s.desc >>> 25) & 15) !== m || ((s.desc >>> 20) & 31) !== back)
      return "the descriptor says other lengths";
    if (!fits(DESC, s.desc)) return "the descriptor has bits with no place";
    if (isLsc(s.sfid)) {
      const op = s.desc & 63;
      if (op === 3 || op === 7) return "we have no 2D blocks";
      if (op === LSC_OP.LOAD || op === LSC_OP.STORE)
        if ((s.desc >>> 15) & 1 && i.exec !== 1)
          return "a transposed message is for one lane";
    }
  } else if (!isAddress(s.descFrom) || s.descFrom.byte !== 0)
    return "a descriptor can only be from a0.0";
  if (s.exFrom === null) {
    if (!fits(EX, s.ex) || s.exExtra !== 0)
      return "the extended descriptor has bits with no place";
    return s.bindless ? "a bindless surface is one from a0" : null;
  }
  if (s.ex !== 0) return "an extended descriptor is in a0, or it isn't";
  if (!isAddress(s.exFrom) || s.exFrom.byte % 4 !== 0 || s.exFrom.byte > 28)
    return "an extended descriptor can only be from a0.0, a0.2, up to a0.14";
  if (!fits(EX_EXTRA, s.exExtra) || (s.exExtra !== 0 && s.sfid !== SFID.UGM))
    return "the extended descriptor has bits with no place";
  if (more !== 0 && !lengthIsHere(s))
    return "the second payload's length is in a0, where nobody can see it";
  return null;
}
const isAddress = (o: Operand) => o.file === "arf" && o.nr === ARF.ADDRESS;

/**
 * Why there's no such instruction on Xe2, or null if there is: operands'
 * types, regions, immediates and modifiers, as Mesa's validator
 * (gen_validate.cpp) has the rules. Of virtual registers all is said that can
 * be told before their places are known.
 */
export function refuses(i: Inst): string | null {
  if (i.op === "do") return null;
  const format = formatOf(i.op);
  if (format === "illegal") return "it's illegal";
  const early = noPlace(i, format) ?? waitRestrictions(i, format);
  if (early !== null || format === "branch" || format === "nop") return early;
  if (format === "send") return message(i);
  if (i.dst === null) {
    // sync: which tokens, all or none, or null.
    if (i.predicate !== null) return "sync has no predicate";
    const [which] = i.src;
    if (which === undefined || isNothing(which)) return null;
    if (which.file !== "imm") return "sync goes by an immediate";
    // (Intel's own disassembler says so, not the validator.)
    return i.sync === "allrd" || i.sync === "allwr"
      ? null
      : `sync.${i.sync} goes by nothing`;
  }
  const dst = placed(i.dst);
  // (Two sources of which the second isn't there are one.)
  const src: Placed[] = [];
  for (let n = 0; n < i.src.length; n++)
    if (n === 0 || !isNothing(i.src[n])) src.push(placed(i.src[n]));
  if (src.length < i.src.length && i.op !== "math")
    return "a source can't be null";
  if (isNothing(i.src[0]) && format !== "three")
    return "a source can't be null";
  let why: Why = null;
  if (format === "three") {
    why = threeSources(i, dst);
  } else {
    why =
      types(i, dst, src) ??
      regions(i, dst, src) ??
      mixedFloats(i, dst, src) ??
      severalNumbers(dst, src) ??
      lanesStay(i, dst, src);
  }
  why ??= ofItself(i, dst, src) ?? smallValues(i, dst, src);
  if (why !== null) return why;
  for (let n = -1; n < src.length; n++) {
    const p = n < 0 ? dst : src[n];
    if (!p.register) continue;
    const extent =
      p === dst ? (i.exec - 1) * p.o.hstride * p.size : last(i.exec, p);
    why = isThere(p.o, extent + p.size);
    if (why !== null) return why;
  }
  return null;
}
