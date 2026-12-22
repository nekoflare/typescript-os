// A TGSI shader as it's made: instructions on as many registers as whoever
// makes them likes (values), then what's no use taken out, values given
// registers they share, and all of it written as text, as virglrenderer
// (vrend_shader.c) reads it. It makes GLSL of that, an instruction a line,
// and the host's compiler does the rest: so there's nothing clever here, but
// for how long a value's register is its own.
//
// Some of what virglrenderer does with an instruction isn't TGSI's meaning:
// what NOT, INEG, UBFE and a few more write to .y is the .x of what they
// come to. So a destination is one component, whose sources have it in all
// four of theirs, or begins with x.
import { toBits } from "./wgsl-types";
import type { Scalar } from "./wgsl-types";

/** A buffer or a texture, which has a number once it's known which are used. */
export type Resource = {
  kind: "uniform" | "storage" | "texture";
  group: number;
  binding: number;
  slot: number;
  /** A uniform's size in registers. */
  size: number;
  /** A texture's, as TGSI has them. */
  target: string;
  type: string;
  /** The sampler it's used with: its group and binding, -1 if it's only loaded from. */
  samplerGroup: number;
  samplerBinding: number;
  used: boolean;
};

export type File =
  "TEMP" | "IMM" | "CONST" | "BUFFER" | "SAMP" | "IN" | "OUT" | "SV" | "ADDR";

/** What an instruction reads: a scalar or a vector, in components of a register, or constant. */
export class Operand {
  /** By ADDR[0], from `index` on. */
  indirect = false;
  resource: Resource | null = null;
  negative = false;
  /** A constant's. */
  values: number[] | null = null;
  /** The variable whose register that is, which may be another value later. */
  owner: { gone: boolean } | null = null;
  /** Whose register nobody else knows of: it may be made a variable's. */
  fresh = false;

  constructor(
    readonly file: File,
    /** A value's number, or that of what's declared. */
    readonly index: number,
    /** Which component each of its is. */
    readonly comps: number[],
    readonly scalar: Scalar,
  ) {}

  get n(): number {
    return this.values !== null ? this.values.length : this.comps.length;
  }
  private like(comps: number[], scalar: Scalar): Operand {
    const o = new Operand(this.file, this.index, comps, scalar);
    o.indirect = this.indirect;
    o.resource = this.resource;
    o.negative = this.negative;
    o.owner = this.owner;
    return o;
  }
  pick(which: number[]): Operand {
    const { values, comps } = this;
    if (values !== null)
      return constant(
        this.scalar,
        which.map((c) => values[c]),
      );
    return this.like(
      which.map((c) => comps[c]),
      this.scalar,
    );
  }
  /** The nth of a vector, or the scalar it is. */
  one(c: number): Operand {
    return this.n === 1 ? this : this.pick([c]);
  }
  as(scalar: Scalar): Operand {
    return this.like(this.comps, scalar);
  }
  negated(): Operand {
    const o = this.like(this.comps, this.scalar);
    o.negative = !this.negative;
    return o;
  }
  /** Whether it may be something else once more is done. */
  get changes(): boolean {
    return this.owner !== null && !this.owner.gone;
  }
}
export function constant(scalar: Scalar, values: number[]): Operand {
  const o = new Operand("IMM", 0, [], scalar);
  o.values = values;
  return o;
}

export type Destination = {
  file: File;
  index: number;
  /** The first component, and how many: from x, unless it's one. */
  comp: number;
  n: number;
  indirect: boolean;
};

type Instruction = {
  op: string;
  to: Destination | null;
  from: Operand[];
  /** A texture's target. */
  target: string;
};

const XYZW = "xyzw";
const MASKS = ["", ".x", ".y", ".xy", ".z", ".xz", ".yz", ".xyz", ".w"].concat([
  ".xw",
  ".yw",
  ".xyw",
  ".zw",
  ".xzw",
  ".yzw",
  "",
]);
/** How many components of each source these read, whatever they write; -1: as many as they write. */
const READS: Record<string, number> = { DP2: 2, DP3: 3, DP4: 4 };

/** Elements of an array: values that are next to each other. */
type Range = { first: number; count: number; register: number; array: number };

export class Emitter {
  private code: Instruction[] = [];
  /** What comes before all of it. */
  private before: Instruction[] = [];
  private values = 0;
  private readonly ranges: Range[] = [];
  private readonly rangeOf = new Map<number, Range>();
  private declarations: string[] = [];
  /** An upper bound of the tokens of what's declared. */
  private tokens = 2;

  // -------------------------------------------------------------- making it

  value(): number {
    return this.values++;
  }
  /** An array's values, in registers one after the other; the number of the first. */
  array(count: number): number {
    const first = this.values;
    this.values += count;
    const range = { first, count, register: 0, array: 0 };
    this.ranges.push(range);
    for (let i = 0; i < count; i++) this.rangeOf.set(first + i, range);
    return first;
  }

  emit(op: string, to: Destination | null, from: Operand[], target = ""): void {
    this.code.push({ op, to, from, target });
  }
  /** Has what's done meanwhile come before everything else. */
  first(what: () => void): void {
    const { code } = this;
    this.code = this.before;
    what();
    this.code = code;
  }
  declare(text: string, tokens = 6): void {
    this.declarations.push(text);
    this.tokens += tokens;
  }

  // -------------------------------------------------------------- what's no use

  /** Which components of a register a source is. */
  private static mask(i: Instruction, o: Operand): number {
    if (o.file !== "TEMP") return 0;
    const n = Math.min(READS[i.op] ?? 4, o.comps.length);
    let m = 0;
    for (let c = 0; c < n; c++) m |= 1 << o.comps[c];
    return m;
  }

  /** Takes out what makes values nobody reads. (Arrays are looked at as a whole.) */
  private prune(): void {
    const { code } = this;
    const reads = new Int32Array(this.values * 4);
    const makers: number[][] = [];
    for (let v = 0; v < this.values; v++) makers.push([]);
    const slotOf = (index: number): number =>
      this.rangeOf.get(index)?.first ?? index;
    const count = (i: Instruction, by: number): void => {
      for (const o of i.from) {
        let m = Emitter.mask(i, o);
        if (m === 0) continue;
        const at = slotOf(o.index) * 4;
        if (this.rangeOf.has(o.index)) m = 1;
        for (let c = 0; c < 4; c++)
          if ((m & (1 << c)) !== 0) reads[at + c] += by;
      }
    };
    const unread = (to: Destination): boolean => {
      if (to.file !== "TEMP") return false;
      const at = slotOf(to.index) * 4;
      if (this.rangeOf.has(to.index)) return reads[at] === 0;
      for (let c = 0; c < to.n; c++)
        if (reads[at + to.comp + c] !== 0) return false;
      return true;
    };
    const gone = new Uint8Array(code.length);
    const work: number[] = [];
    code.forEach((i, at) => {
      count(i, 1);
      if (i.to === null || i.to.file !== "TEMP") return;
      makers[slotOf(i.to.index)].push(at);
      work.push(at);
    });
    while (work.length > 0) {
      const at = work.pop()!;
      const i = code[at];
      if (gone[at] !== 0 || !unread(i.to!)) continue;
      gone[at] = 1;
      count(i, -1);
      for (const o of i.from)
        if (o.file === "TEMP") work.push(...makers[slotOf(o.index)]);
    }
    let out: Instruction[] = [];
    code.forEach((i, at) => {
      if (gone[at] !== 0) return;
      out.push(i);
      const { to } = i;
      if (i.op !== "LOAD" || to === null) return;
      // Of a buffer no more is got than what's read.
      const from = to.index * 4 + to.comp;
      while (reads[from + to.n - 1] === 0) to.n--;
      let skip = 0;
      while (reads[from + skip] === 0) skip++;
      to.comp += skip;
      to.n -= skip;
    });
    // An address nobody uses, and an `if` with nothing in it.
    out = out.filter((i, at) => {
      if (i.op !== "UARL") return true;
      const next = out[at + 1];
      return (
        next !== undefined &&
        (next.to?.indirect === true || next.from.some((o) => o.indirect))
      );
    });
    const kept: Instruction[] = [];
    for (const i of out) {
      kept.push(i);
      if (i.op !== "ENDIF") continue;
      if (kept[kept.length - 2].op === "ELSE") kept.splice(-2, 1);
      if (kept[kept.length - 2].op === "UIF") kept.length -= 2;
    }
    this.code = kept;
  }

  // -------------------------------------------------------------- registers

  /** Gives values registers: a value has its own from where it's first made to where it's last used, or to the end of the loop that comes round to that again. */
  private allocate(): number[] {
    const { code } = this;
    const first = new Int32Array(this.values).fill(-1);
    const last = new Int32Array(this.values);
    // Each loop's end, and the loop it's in; and each instruction's loop.
    const begins: number[] = [];
    const ends: number[] = [];
    const parents: number[] = [];
    const loops: number[] = [];
    let loop = -1;
    code.forEach((i, at) => {
      if (i.op === "BGNLOOP") {
        parents.push(loop);
        begins.push(at);
        ends.push(0);
        loop = begins.length - 1;
      }
      loops.push(loop);
      if (i.op === "ENDLOOP") {
        ends[loop] = at;
        loop = parents[loop];
      }
    });
    const touch = (index: number, at: number): void => {
      const v = this.rangeOf.get(index)?.first ?? index;
      if (first[v] < 0) first[v] = at;
      let until = at;
      for (let l = loops[at]; l >= 0 && begins[l] > first[v]; l = parents[l])
        until = ends[l];
      if (until > last[v]) last[v] = until;
    };
    code.forEach((i, at) => {
      for (const o of i.from) if (o.file === "TEMP") touch(o.index, at);
      if (i.to?.file === "TEMP") touch(i.to.index, at);
    });

    const order: number[] = [];
    for (let v = 0; v < this.values; v++)
      if (first[v] >= 0 && !this.rangeOf.has(v)) order.push(v);
    order.sort((a, b) => first[a] - first[b]);
    const registers = new Array<number>(this.values).fill(0);
    const free: number[] = [];
    // (Those in use, by when they no longer are.)
    const done: number[][] = [];
    for (let i = 0; i <= code.length; i++) done.push([]);
    let total = 0;
    let at = 0;
    for (const v of order) {
      for (; at <= first[v]; at++) free.push(...done[at]);
      const r = free.pop() ?? total++;
      registers[v] = r;
      // (It's read before anything's written where it's read last.)
      done[Math.max(last[v], at)].push(r);
    }
    if (total > 0) this.declare(`DCL TEMP[0..${total - 1}], LOCAL`);
    // Arrays go after them; one goes where another of its size was.
    const arrays: { count: number; until: number; range: Range }[] = [];
    const used = this.ranges.filter((r) => first[r.first] >= 0);
    used.sort((a, b) => first[a.first] - first[b.first]);
    for (const r of used) {
      let a = arrays.find(
        (x) => x.count === r.count && x.until < first[r.first],
      );
      if (a === undefined) {
        a = { count: r.count, until: 0, range: r };
        arrays.push(a);
        r.register = total;
        r.array = arrays.length;
        total += r.count;
        this.declare(
          `DCL TEMP[${r.register}..${total - 1}], ARRAY(${r.array}), LOCAL`,
        );
      } else {
        r.register = a.range.register;
        r.array = a.range.array;
      }
      a.until = last[r.first];
      for (let i = 0; i < r.count; i++) registers[r.first + i] = r.register + i;
    }
    return registers;
  }

  // -------------------------------------------------------------- as text

  /** The shader, and an upper bound of its tokens. `declare` declares what's only known once what's no use is gone: it's given whether something's still read. */
  finish(
    stage: "VERT" | "FRAG",
    declare: (reads: (file: File, index: number) => boolean) => void,
  ): { text: string; tokens: number } {
    this.code = this.before.concat(this.code);
    this.before = [];
    this.prune();
    const read = new Set<string>();
    let indirect = false;
    for (const i of this.code)
      for (const o of i.from) {
        if (o.resource !== null) o.resource.used = true;
        else if (o.file !== "TEMP" && o.values === null)
          read.add(`${o.file}${o.index}`);
        if (o.file === "ADDR" || i.op === "UARL") indirect = true;
      }
    declare((file, index) => read.has(`${file}${index}`));
    const registers = this.allocate();
    if (indirect) this.declare("DCL ADDR[0]");

    // Constants: a vector of four for any that fit in it.
    const constants: number[][] = [];
    const where = new Map<string, string>();
    const place = (bits: number[]): string => {
      const key = bits.join();
      let text = where.get(key);
      if (text !== undefined) return text;
      const wanted = [...new Set(bits)];
      let at = constants.findIndex((c) => {
        let room = 4 - c.length;
        for (const b of wanted) if (!c.includes(b)) room--;
        return room >= 0;
      });
      if (at < 0) {
        at = constants.length;
        constants.push([]);
      }
      const c = constants[at];
      for (const b of wanted) if (!c.includes(b)) c.push(b);
      text = `IMM[${at}].`;
      for (let i = 0; i < 4; i++)
        text += XYZW[c.indexOf(bits[Math.min(i, bits.length - 1)])];
      where.set(key, text);
      return text;
    };
    const register = (index: number, isIndirect: boolean): string => {
      if (!isIndirect) return `TEMP[${registers[index]}]`;
      const { array } = this.rangeOf.get(index)!;
      return `TEMP[ADDR[0].x+${registers[index]}](${array})`;
    };

    const lines: string[] = [];
    let { tokens } = this;
    for (const i of this.code) {
      let text = i.op;
      tokens += i.target === "" && i.op !== "LOAD" ? 1 : 2;
      const { to } = i;
      if (to !== null) {
        tokens += to.indirect ? 2 : 1;
        text +=
          to.file === "TEMP"
            ? ` ${register(to.index, to.indirect)}`
            : ` ${to.file}[${to.index}]`;
        text += MASKS[((1 << to.n) - 1) << to.comp];
      }
      i.from.forEach((o, nth) => {
        tokens += 1 + (o.indirect ? 1 : 0) + (o.file === "CONST" ? 1 : 0);
        text += nth > 0 || to !== null ? ", " : " ";
        if (o.values !== null) {
          text += place(o.values.map((x) => toBits(o.scalar, x)));
          return;
        }
        if (o.negative) text += "-";
        if (o.file === "TEMP") text += register(o.index, o.indirect);
        else if (o.file === "CONST")
          text += `CONST[${o.resource!.slot}][${o.indirect ? "ADDR[0].x+" : ""}${o.index}]`;
        else text += `${o.file}[${o.resource?.slot ?? o.index}]`;
        if (o.file === "BUFFER" || o.file === "SAMP") return;
        text += ".";
        for (let c = 0; c < 4; c++)
          text += XYZW[o.comps[Math.min(c, o.comps.length - 1)]];
      });
      if (i.target !== "") text += `, ${i.target}`;
      lines.push(text);
    }
    const all = [stage, ...this.declarations];
    constants.forEach((c, i) => {
      while (c.length < 4) c.push(0);
      all.push(`IMM[${i}] UINT32 {${c.join(", ")}}`);
      tokens += 5;
    });
    all.push(...lines, "END", "");
    return { text: all.join("\n"), tokens: tokens + 1 };
  }
}
