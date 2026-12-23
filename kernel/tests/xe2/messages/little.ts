// Runs the few instructions messages/ makes besides messages, and writes them
// down for Mesa's gentool to judge: enough to see that payloads have what they
// should. It knows nothing of what a message does; it keeps what was sent.
// (The whole of the machine is ../eu/.)
import type { Emitter } from "../../../src/gfx/xe2/emit";
import type { Inst, Operand, RegType } from "../../../src/gfx/xe2/machine";
import { ARF, GRF, GRFS, SIZE } from "../../../src/gfx/xe2/machine";

/** Gives each virtual register a place: no two the same, whatever they'd allow. */
export function placed(e: Emitter): void {
  let next = 24 * GRF;
  let high = 112 * GRF;
  for (const v of e.virtuals) {
    if (v.fixed) continue;
    const bytes = Math.ceil(v.bytes / GRF) * GRF;
    v.at = v.high ? high : next;
    if (v.high) high += bytes;
    else next += bytes;
  }
  if (next > 112 * GRF || high > GRFS * GRF) throw new Error("too many");
}

export type Sent = {
  inst: Inst;
  /** What its payload's registers had, a word at a time. */
  payload: [Uint32Array, Uint32Array];
  /** Lanes that send it. */
  lanes: number;
  a0: number;
};
const ARFS = GRFS * GRF;
const place = (o: Operand): number =>
  o.file === "virtual"
    ? o.virtual!.at + o.byte
    : o.file === "grf"
      ? o.nr * GRF + o.byte
      : ARFS + (o.nr - ARF.ADDRESS) * GRF + o.byte;

export class Little {
  /** The register file, and then what's needed of ARFs. */
  readonly bytes = new DataView(new ArrayBuffer(ARFS + 64 * GRF));
  readonly sent: Sent[] = [];
  /** What comes back for a message, by words from its first register on. */
  answer: (s: Sent, word: number) => number | null = () => null;
  constructor(public mask = 0xffff) {}

  word(at: number): number {
    return this.bytes.getUint32(at, true);
  }
  setWord(at: number, x: number): void {
    this.bytes.setUint32(at, x, true);
  }
  setFloat(at: number, x: number): void {
    this.bytes.setFloat32(at, x, true);
  }

  private read(o: Operand, lane: number): number {
    let x: number;
    const width = Math.max(1, o.width);
    const step =
      Math.floor(lane / width) * o.vstride + (lane % width) * o.hstride;
    if (o.file === "imm") {
      const view = new DataView(new ArrayBuffer(4));
      view.setUint32(0, o.bits);
      if (o.type === "uv") x = (o.bits >>> ((lane % 8) * 4)) & 15;
      else if (o.type === "f") x = view.getFloat32(0);
      else if (o.type === "d") x = view.getInt32(0);
      else x = o.bits;
    } else {
      const at = place(o) + step * SIZE[o.type];
      if (o.type === "f") x = this.bytes.getFloat32(at, true);
      else if (o.type === "uw") x = this.bytes.getUint16(at, true);
      else if (o.type === "d") x = this.bytes.getInt32(at, true);
      else if (o.type === "ud") x = this.bytes.getUint32(at, true);
      else throw new Error(`a source of ${o.type}`);
    }
    if (o.abs) x = Math.abs(x);
    return o.negate ? -x : x;
  }
  private write(o: Operand, lane: number, x: number): void {
    if (o.file === "arf" && o.nr === ARF.NULL) return;
    const at = place(o) + lane * o.hstride * SIZE[o.type];
    if (o.type === "f") this.bytes.setFloat32(at, x, true);
    else if (o.type === "uw") this.bytes.setUint16(at, x, true);
    else if (o.type === "ud" || o.type === "d")
      this.bytes.setInt32(at, x | 0, true);
    else throw new Error(`a result of ${o.type}`);
  }

  run(insts: readonly Inst[]): void {
    for (const i of insts) this.step(i);
  }
  private step(i: Inst): void {
    let lanes = i.noMask ? 0xffffffff : this.mask;
    if (i.exec < 32) lanes &= (1 << i.exec) - 1;
    if (i.predicate !== null)
      lanes &= this.bytes.getUint16(
        ARFS + (ARF.FLAG + (i.predicate.flag >> 1) - ARF.ADDRESS) * GRF,
        true,
      );
    if (i.send !== null) return this.message(i, lanes);
    const results: number[] = [];
    for (let lane = 0; lane < i.exec; lane++) {
      const [a, b, c] = i.src.map((s) => this.read(s, lane));
      if (i.op === "mov") results.push(a);
      else if (i.op === "add") results.push(a + b);
      else if (i.op === "and") results.push((a & b) >>> 0);
      else if (i.op === "shr") results.push(a >>> b);
      else if (i.op === "shl") results.push((a << b) >>> 0);
      else if (i.op === "mul") results.push(a * b);
      // (Rounded twice; what's tried has room for that.)
      else if (i.op === "mad") results.push(a + b * c);
      else if (i.op === "math" && i.math === "inv") results.push(1 / a);
      else if (i.op === "cmp" && i.condition === "nz")
        results.push(a !== b ? 1 : 0);
      else throw new Error(`no ${i.op}`);
    }
    if (i.op === "cmp") {
      const at = ARFS + (ARF.FLAG + (i.flag >> 1) - ARF.ADDRESS) * GRF;
      let bits = this.bytes.getUint16(at, true);
      results.forEach((x, lane) => {
        if ((lanes >>> lane) & 1)
          bits = x !== 0 ? bits | (1 << lane) : bits & ~(1 << lane);
      });
      this.bytes.setUint16(at, bits, true);
      return;
    }
    results.forEach((x, lane) => {
      if ((lanes >>> lane) & 1) this.write(i.dst!, lane, x);
    });
  }
  private message(i: Inst, lanes: number): void {
    const { lengths, exFrom } = i.send!;
    const half = (n: 0 | 1): Uint32Array =>
      Uint32Array.from({ length: lengths[n] * 16 }, (_, word) =>
        this.word(place(i.src[n]) + word * 4),
      );
    const s: Sent = {
      inst: i,
      payload: [half(0), half(1)],
      lanes,
      a0: exFrom === null ? 0 : this.word(place(exFrom)),
    };
    this.sent.push(s);
    for (let word = 0; word < lengths[2] * 16; word++) {
      const x = this.answer(s, word);
      if (x !== null) this.setWord(place(i.dst!) + word * 4, x);
    }
  }
}

// ---------------------------------------------------------------- as text

const UNITS: Record<number, string> = {
  2: "smpl",
  5: "render",
  6: "urb",
  15: "ugm",
};
const hex = (x: number): string =>
  `0x${(x >>> 0).toString(16).padStart(8, "0")}`;
function name(o: Operand): string {
  if (o.file === "arf") {
    const nr = o.nr & 15;
    if (o.nr === ARF.NULL) return "null";
    const kind = o.nr >= ARF.FLAG ? "f" : "a";
    return `${kind}${nr}.${o.byte / SIZE[o.type]}`;
  }
  const at = place(o);
  return `r${Math.floor(at / GRF)}.${(at % GRF) / SIZE[o.type]}`;
}
function source(o: Operand): string {
  if (o.file === "imm") return `${hex(o.bits)}:${o.type}`;
  const sign = `${o.negate ? "-" : ""}${o.abs ? "(abs)" : ""}`;
  // (With one to a row it's all the same how far apart they are in it.)
  const region = `<${o.vstride};${o.width},${o.width === 1 ? 0 : o.hstride}>`;
  return `${sign}${name(o)}${region}:${o.type}`;
}
const result = (o: Operand): string => `${name(o)}<${o.hstride}>:${o.type}`;
const FLAGS = (f: number): string => `f${f >> 1}.${f & 1}`;
const CONDITIONS: Record<string, string> = { nz: "ne" };

/** For gentool asm, which doesn't take what isn't one. */
export function written(insts: readonly Inst[]): string {
  return insts
    .map((i) => {
      const how = [
        i.noMask ? "W" : "",
        i.predicate === null ? "" : FLAGS(i.predicate.flag),
      ].filter((x) => x !== "");
      const front = how.length > 0 ? `(${how.join("&")})` : "";
      if (i.send === null) {
        const op = i.math === null ? i.op : `${i.op}.${i.math}`;
        const three = i.op === "mad";
        const condition =
          i.condition === ""
            ? ""
            : ` (${CONDITIONS[i.condition]})${FLAGS(i.flag)}`;
        const from = i.src.map((s) => {
          if (!three) return source(s);
          return `${name(s)}<${s.vstride}${s === i.src[2] ? "" : `;0`}>:${s.type as RegType}`;
        });
        if (i.math !== null && from.length === 1) from.push("null");
        return `${front} ${op} (${i.exec})${condition} ${result(i.dst!)} ${from.join(" ")}`;
      }
      const s = i.send;
      const register = (o: Operand): string =>
        name(o).replace(/^(r\d+)\.0$/, "$1");
      const inside = s.sfid === 15 ? 0 : s.lengths[1] << 6;
      const ex =
        s.exFrom === null
          ? hex(s.ex | inside)
          : `${s.exExtra === 0 ? "" : `${hex(s.exExtra)}:`}${name(s.exFrom)}`;
      return (
        `${front} ${i.op}.${UNITS[s.sfid]} (${i.exec}) ${register(i.dst!)} ` +
        `${register(i.src[0])} ${register(i.src[1])}:${s.lengths[1]} ` +
        `${ex} ${hex(s.desc)}${s.eot ? " {EOT}" : ""}`
      );
    })
    .join("\n");
}
