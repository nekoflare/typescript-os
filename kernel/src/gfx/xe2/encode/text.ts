// Instructions as text: gen_print.cpp's, with everything it says when it's
// asked to be verbose. Mesa's assembler takes it (gentool asm -p bmg).
import {
  ARF,
  isNothing,
  SFID,
  SIZE,
  type Inst,
  type MathFunction,
  type Operand,
} from "../machine";
import { SIZE_OF_ONE } from "./flow";
import { formatOf, TWO_TARGETS } from "./layout";
import type { Format } from "./layout";
import { SFIDS } from "./messages";
import { lengthIsHere, strideIn, ternary } from "./words";

const CONDITION_NAMES = {
  "": "",
  z: "eq",
  nz: "ne",
  g: "gt",
  ge: "ge",
  l: "lt",
  le: "le",
  o: "ov",
  u: "un",
};
const MATH_NAMES: Partial<Record<MathFunction, string>> = {
  sqrt: "sqt",
  idiv_both: "intdiv_qr",
  idiv_quotient: "intdiv_q",
  idiv_remainder: "intdiv_r",
};
const ARF_NAMES: Partial<Record<number, string>> = {
  [ARF.ADDRESS]: "a",
  [ARF.ACCUMULATOR]: "acc",
  [ARF.FLAG]: "f",
  [ARF.MASK]: "mask",
  [ARF.SCALAR]: "s",
  [ARF.STATE]: "sr",
  [ARF.CONTROL]: "cr",
  [ARF.NOTIFICATION]: "n",
  [ARF.TDR]: "tdr",
  [ARF.TIMESTAMP]: "tm",
};

const hex = (value: number, digits = 8) =>
  `0x${(value >>> 0).toString(16).padStart(digits, "0")}`;
const flagName = (f: number) => `f${f >> 1}.${f & 1}`;

function register(o: Operand): string {
  if (o.address >= 0) {
    const away =
      o.byte === 0 ? "" : ` ${o.byte < 0 ? "-" : "+"} ${Math.abs(o.byte)}`;
    return `r[a0.${o.address}${away}]`;
  }
  if (o.file === "virtual") {
    const v = o.virtual!;
    if (v.at < 0) return `%${v.id}.${o.byte}`;
    const at = v.at + o.byte;
    return `r${at >> 6}.${(at & 63) / SIZE[o.type]}`;
  }
  if (o.file === "grf") return `r${o.nr}.${o.byte / SIZE[o.type]}`;
  const kind = o.nr & 0xf0;
  if (kind === ARF.NULL) return "null";
  if (kind === ARF.IP) return "ip";
  const name = ARF_NAMES[kind];
  if (name === undefined) return `arf${o.nr}`;
  // (Bytes, as the assembler reads them; but for these. The last three are
  // only whole.)
  const part = {
    [ARF.STATE]: o.byte / 4,
    [ARF.NOTIFICATION]: o.byte / SIZE[o.type],
    [ARF.MASK]: 0,
    [ARF.TDR]: 0,
    [ARF.TIMESTAMP]: 0,
  }[kind];
  return `${name}${o.nr & 15}.${part ?? o.byte}`;
}

function immediate({ type, bits, high }: Operand): string {
  switch (type) {
    case "uq":
    case "q":
    case "df":
      return `${hex(high)}${hex(bits).slice(2)}:${type}`;
    case "d":
      return `${bits | 0}:d`;
    case "w":
      return `${(bits << 16) >> 16}:w`;
    case "uw":
      return `${bits & 0xffff}:uw`;
    case "hf":
    case "bf":
      return `${hex(bits & 0xffff, 4)}:${type}`;
    default:
      return `${hex(bits)}:${type}`;
  }
}

function source(o: Operand, format: Format, n: number): string {
  if (o.file === "imm") return immediate(o);
  const sign = `${o.negate ? "-" : ""}${o.abs ? "(abs)" : ""}`;
  if (format !== "three" && isNothing(o)) return `${sign}null`;
  const h = strideIn(o);
  let region = `${o.vstride < 0 ? "VxH" : o.vstride};${o.width},${h}`;
  if (format === "three") {
    const [vertical, across] = ternary(o, n === 2) ?? ["?", "?"];
    region = n === 2 ? `${across}` : `${vertical};${across}`;
  }
  return `${sign}${register(o)}<${region}>:${o.type}`;
}

/** Whole registers: of a message. */
function payload(o: Operand | undefined): string {
  if (o === undefined || isNothing(o)) return "null";
  const at = o.file === "virtual" ? o.virtual!.at : 0;
  if (o.file === "grf") return `r${o.nr}`;
  return o.file === "virtual" && at >= 0
    ? `r${(at + o.byte) >> 6}`
    : register(o);
}

function options(i: Inst): string {
  const all: string[] = [];
  if (i.atomic) all.push("Atomic");
  if (i.send?.eot) all.push("EOT");
  if (i.send !== null && (i.send.bindless || i.send.sfid === SFID.UGM))
    all.push("ExBSO");
  const { distance, pipe, token, mode } = i.wait;
  if (distance !== 0) all.push(`${pipe}@${distance}`);
  if (mode !== "") all.push(`$${token}${mode === "set" ? "" : `.${mode}`}`);
  return all.length === 0 ? "" : `{${all.join(",")}}`;
}

type Target = (bytes: number) => string;

/** An instruction in columns; and what's to be said of it besides. */
function line(i: Inst, target: Target): [string, string] {
  if (i.op === "do") return ["", "do"];
  if (i.op === "illegal") return [`${"".padEnd(7)} illegal (1|M0)`, ""];
  const format = formatOf(i.op);
  const before: string[] = [];
  if (i.noMask) before.push("W");
  if (i.predicate !== null) {
    const { flag, inverse, how } = i.predicate;
    const all = how === "normal" ? "" : `.${how}`;
    before.push(`${inverse ? "~" : ""}${flagName(flag)}${all}`);
  }
  let op: string = i.op === "cont" ? "continue" : i.op;
  if (i.send !== null) op += `.${SFIDS[i.send.sfid]}`;
  if (i.math !== null) op += `.${MATH_NAMES[i.math] ?? i.math}`;
  if (i.sync !== null) op += `.${i.sync}`;
  if (i.op === "bfn") op += `.${hex(i.table, 2)}`;
  if (i.branchControl) op += ".b";
  if (i.saturate) op += ".sat";
  op += ` (${i.exec}|M${i.first})`;

  const parts: string[] = [];
  if (i.send !== null) {
    const { lengths, descFrom, desc, exFrom, ex, exExtra } = i.send;
    parts.push(payload(i.dst ?? undefined).padEnd(6));
    parts.push(payload(i.src[0]).padEnd(6));
    const length = lengthIsHere(i.send) ? `:${lengths[1]}` : "";
    parts.push((payload(i.src[1]) + length).padEnd(8));
    if (exFrom === null) parts.push(hex(ex + lengths[1] * 64));
    else
      parts.push(
        `${exExtra === 0 ? "" : `${hex(exExtra)}:`}a0.${exFrom.byte / 2}`,
      );
    parts.push(descFrom === null ? hex(desc) : "a0.0");
  } else if (format === "branch") {
    const two = TWO_TARGETS.has(i.op);
    // (0: nobody has found out yet.)
    if (i.jip !== 0 || i.uip !== 0) {
      parts.push(`${two ? "jip:" : ""}${target(i.jip)}`.padEnd(12));
      if (two) parts.push(`uip:${target(i.uip)}`);
    }
  } else {
    if (i.dst !== null)
      parts.push(
        `${register(i.dst)}<${i.dst.hstride}>:${i.dst.type}`.padEnd(13),
      );
    i.src.forEach((s, n) => parts.push(source(s, format, n).padEnd(17)));
    // (What there's room for has to be there.)
    if (i.src.length === 0 && i.op === "sync") parts.push("null");
    if (i.src.length === 1 && i.op === "math") parts.push("null");
  }
  const condition =
    i.condition === ""
      ? ""
      : `(${CONDITION_NAMES[i.condition]})${flagName(i.flag)}`;
  const predicate = before.length === 0 ? "" : `(${before.join("&")})`;
  const columns = [
    predicate.padEnd(7),
    op.padEnd(17),
    condition.padEnd(8),
    ...parts,
    options(i),
  ];
  return [columns.join(" ").trimEnd(), i.send?.what ?? ""];
}

/** One instruction as text, as Mesa's gentool has it: so that its assembler takes it. Virtual registers are %ID.byte. */
export function shown(i: Inst): string {
  const [columns, comment] = line(i, (bytes) => hex(bytes, 1));
  const code = columns.trimStart();
  if (comment === "") return code;
  return `${code}${code === "" ? "" : "  "}// ${comment}`;
}

/**
 * All of them, a line each, with blocks indented, where each is and WGSL's
 * lines; with the words if they're given. It's all comments but for the
 * instructions and labels, so the assembler takes it as well.
 */
export function text(insts: readonly Inst[], words?: Uint32Array): string {
  // Where each is, and which it is that's there.
  const at: number[] = [];
  let bytes = 0;
  for (const i of insts) {
    at.push(bytes);
    if (i.op === "do") continue;
    const short = words !== undefined && (words[bytes / 4] >>> 29) & 1;
    bytes += short ? SIZE_OF_ONE / 2 : SIZE_OF_ONE;
  }
  const targets = new Set<number>();
  const begins = new Map<number, number>();
  const marked = insts.some((i) => i.op === "do");
  insts.forEach((i, n) => {
    if (formatOf(i.op) !== "branch") return;
    if (i.jip !== 0) targets.add(at[n] + i.jip);
    if (i.uip !== 0) targets.add(at[n] + i.uip);
    if (i.op !== "while" || i.jip === 0 || marked) return;
    const to = at[n] + i.jip;
    begins.set(to, (begins.get(to) ?? 0) + 1);
  });
  const places = new Set([...at, bytes]);
  const labels = new Map(
    [...targets]
      .filter((t) => places.has(t))
      .sort((a, b) => a - b)
      .map((t, n) => [t, `L${n}`]),
  );
  const out: string[] = [];
  let depth = 0;
  let wgsl = 0;
  let last = -1;
  insts.forEach((i, n) => {
    const label = labels.get(at[n]);
    if (label !== undefined && at[n] !== last) out.push(`${label}:`);
    if (at[n] !== last) depth += begins.get(at[n]) ?? 0;
    last = at[n];
    if (i.op === "endif" || i.op === "else" || i.op === "while")
      depth = Math.max(depth - 1, 0);
    if (i.line !== wgsl && i.line !== 0) out.push(`// line ${i.line}`);
    if (i.line !== 0) wgsl = i.line;
    const [columns, comment] = line(
      i,
      (away) => labels.get(at[n] + away) ?? hex(away, 1),
    );
    const code = "  ".repeat(depth) + columns;
    if (i.op === "do" || i.op === "if" || i.op === "else") depth++;
    if (i.op === "do") {
      out.push(`${"  ".repeat(depth - 1)}// do`);
      return;
    }
    const notes = [hex(at[n], 4)];
    if (words !== undefined) {
      const its = words.subarray(at[n] / 4, (at[n + 1] ?? bytes) / 4);
      notes.push([...its].map((w) => hex(w).slice(2)).join(" "));
    }
    if (comment !== "") notes.push(comment);
    out.push(`${code.padEnd(96)} // ${notes.join("  ")}`);
  });
  const end = labels.get(bytes);
  if (end !== undefined && bytes !== last) out.push(`${end}:`);
  return `${out.join("\n")}\n`;
}
