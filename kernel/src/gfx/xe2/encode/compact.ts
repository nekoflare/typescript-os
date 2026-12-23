// Instructions of 8 bytes (compacted ones): Mesa makes them, we don't. Most
// of what's in one is a number of a line in one of these tables, each of
// which is bits of the whole instruction: Mesa's gen_compact.cpp.
import { BY_CODE, F, get, IMMEDIATE_TYPES, set } from "./layout";
import type { Range } from "./layout";

type Table = { readonly bits: readonly Range[]; readonly lines: number[] };

const CONTROL: Table = {
  bits: [
    [95, 92],
    [34, 34],
    [32, 31],
    [28, 18],
  ],
  lines: [
    0x4, 0x800, 0x84, 0x0, 0x804, 0x10004, 0x14004, 0x802, 0x5, 0x803, 0xc800,
    0x2004, 0x4004, 0x801, 0xc004, 0x4800, 0x14802, 0x10800, 0x10802, 0x14800,
    0x8004, 0x124, 0x14803, 0x11c, 0x10803, 0x10c, 0x114, 0x134, 0x13c, 0x12c,
    0x104, 0x14024,
  ],
};
const TYPES: Table = {
  bits: [
    [98, 98],
    [91, 88],
    [66, 66],
    [50, 46],
    [43, 35],
  ],
  lines: [
    0xd6954, 0xd4954, 0x6954, 0x6844, 0x56d54, 0xd2954, 0xbe8ee, 0x800, 0x56954,
    0x2a44, 0x2eccc, 0xd0954, 0x54954, 0x54d54, 0x2b54, 0x68cc, 0x2ecee, 0x6866,
    0x50954, 0xb68cc, 0x52954, 0x7044, 0x36cce, 0x2cccc, 0xde976, 0x52d54,
    0x96844, 0x2844, 0xec44, 0x2aac, 0x50d54, 0x4844,
  ],
};
const SUBREGISTERS: Table = {
  bits: [
    [87, 87],
    [71, 67],
    [55, 51],
    [33, 33],
  ],
  lines: [
    0x0, 0x80, 0x4, 0x400, 0x200, 0x8, 0x100, 0x500, 0x600, 0x180, 0x10, 0x680,
    0x300, 0x700, 0x580, 0x480,
  ],
};
const SRC0: Table = {
  bits: [
    [86, 80],
    [65, 64],
    [45, 44],
  ],
  lines: [0x100, 0x0, 0x200, 0x102, 0x300, 0x101, 0x2, 0x240],
};
const SRC1: Table = {
  bits: [
    [121, 120],
    [118, 112],
    [103, 99],
    [97, 96],
  ],
  lines: [
    0x800, 0x0, 0x8800, 0x10, 0x8, 0x18, 0x50, 0x40, 0x20, 0x78, 0x38, 0x28,
    0x58, 0x48, 0x70, 0x30,
  ],
};
const T_CONTROL: Table = {
  bits: [
    [95, 92],
    [90, 88],
    [82, 80],
    [50, 48],
    [42, 36],
    [34, 34],
    [32, 31],
    [28, 18],
  ],
  lines: [
    0x128a8004, 0x120a8004, 0x128a8804, 0x120a8804, 0x1b8ec004, 0x1b8ec084,
    0x1b0ec004, 0x128a8005, 0x120a8005, 0x120aa004, 0x128aa004, 0x1b0ec084,
    0x128a8800, 0x12888004, 0x36998005, 0x1b0ec003,
  ],
};
const T_SOURCES: Table = {
  bits: [
    [114, 112],
    [98, 96],
    [91, 91],
    [87, 83],
    [66, 64],
    [47, 43],
    [35, 35],
  ],
  lines: [
    0x160301, 0x160201, 0x120300, 0x120201, 0x120301, 0x100300, 0x100301,
    0x160b01, 0x140301, 0x140201, 0x100201, 0x120100, 0x120101, 0x160a01,
    0x122301, 0x122201,
  ],
};
const T_SUBREGISTERS: Table = {
  bits: [
    [119, 115],
    [103, 99],
    [71, 67],
    [55, 51],
  ],
  lines: [
    0x0, 0x20000, 0x80000, 0x10000, 0xe0000, 0x50000, 0xb0000, 0x400c0, 0x60000,
    0xa0000, 0xc0000, 0x40000, 0x70180, 0xa0240, 0xd0300, 0x70000, 0xf0000,
    0x90000, 0x30000, 0x20080, 0x10040, 0x300c0, 0xd0000, 0x40, 0x5800, 0x4000,
    0x80, 0x300, 0x340, 0x6800, 0x200, 0x3c0,
  ],
};

function put(w: Uint32Array, t: Table, line: number): void {
  let rest = t.lines[line];
  for (const [high, low] of t.bits.slice().reverse()) {
    const room = 2 ** (high - low + 1);
    set(w, [high, low], rest % room);
    rest = Math.floor(rest / room);
  }
}

/** The 16 bytes that these 8 stand for; null if there's no such instruction. */
export function uncompact(c: Uint32Array): Uint32Array | null {
  const known = BY_CODE.get(get(c, F.OPCODE));
  if (known === undefined) return null;
  const { format } = known;
  const w = new Uint32Array(4);
  set(w, F.OPCODE, get(c, F.OPCODE));
  set(w, F.DEBUG, get(c, [7, 7]));
  set(w, F.WAIT, get(c, [17, 8]));
  // (The registers' numbers are the higher bits of what says where an operand is.)
  const register = ([high, low]: Range, from: Range) =>
    set(w, [high, low + 6], get(c, from));
  const five = get(c, [31, 30]) * 8 + get(c, [28, 26]);
  if (format === "three") {
    put(w, T_CONTROL, get(c, [21, 18]));
    put(w, T_SOURCES, get(c, [25, 22]));
    put(w, T_SUBREGISTERS, five);
    register(F.DST, [39, 32]);
    register(F.SRC0, [47, 40]);
    register(F.SRC1, [63, 56]);
    register(F.T_SRC2, [55, 48]);
    return w;
  }
  if (format !== "one" && format !== "two" && format !== "nop") return null;
  put(w, CONTROL, get(c, [22, 18]));
  if (format === "nop") return w;
  put(w, TYPES, five);
  put(w, SUBREGISTERS, get(c, [51, 48]));
  put(w, SRC0, get(c, [25, 23]));
  const zero = get(w, F.SRC0_IMM) === 1;
  if (zero || get(w, F.SRC1_IMM) === 1) {
    const type = IMMEDIATE_TYPES[get(w, zero ? F.SRC0_TYPE : F.SRC1_TYPE)];
    const imm = get(c, [63, 52]);
    const signed = (imm << 20) >> 20;
    if (type === "f") set(w, F.IMM, (imm << 20) >>> 0);
    else if (type === "hf") set(w, F.IMM, ((imm << 20) | (imm << 4)) >>> 0);
    else if (type === "d") set(w, F.IMM, signed >>> 0);
    else if (type === "uw") set(w, F.IMM, imm * 0x10001);
    else if (type === "w") set(w, F.IMM, (signed & 0xffff) * 0x10001);
    else if (type === "ud" || type === "v" || type === "uv" || type === "vf")
      set(w, F.IMM, imm);
    else return null;
  } else {
    put(w, SRC1, get(c, [55, 52]));
    register(F.SRC1, [63, 56]);
  }
  register(F.DST, [39, 32]);
  register(F.SRC0, [47, 40]);
  return w;
}
