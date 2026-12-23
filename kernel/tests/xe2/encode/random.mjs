// Instructions at random: any there could be, sensible or not. What's of the
// hardware's is refuses()'s to say.
const TYPES = ["ub", "b", "uw", "w", "ud", "d", "uq", "q", "hf", "f", "df"];
const IMMEDIATES = ["uw", "w", "ud", "d", "hf", "f", "uv", "v", "vf"];
const REGIONS = [
  [0, 1, 0],
  [1, 1, 0],
  [1, 1, 0],
  [2, 1, 0],
  [4, 1, 0],
  [8, 8, 1],
  [16, 16, 1],
  [16, 8, 2],
  [4, 4, 1],
  [8, 4, 2],
  [4, 2, 2],
  [2, 2, 1],
  [32, 8, 4],
  [8, 2, 4],
  [1, 4, 0],
  [2, 8, 0],
  [8, 8, 0],
  [0, 4, 1],
];
const ONE = ["frc", "rndu", "rndd", "rnde", "rndz", "lzd", "fbh", "fbl"].concat(
  ["cbit", "mov", "not", "bfrev", "sync"],
);
const TWO = ["add", "mul", "avg", "mac", "mach", "addc", "subb", "macl"].concat(
  ["srnd", "sel", "movi", "and", "or", "xor", "shr", "shl", "asr", "ror"],
  ["rol", "cmp", "cmpn", "bfi1", "math"],
);
const THREE = ["add3", "dp4a", "mad", "bfn", "csel", "bfe", "bfi2"];
export const OPS = [...ONE, ...TWO, ...THREE, "send", "sendc", "nop"];

/** `m`: machine.ts; `rand`: from 0 to 1. */
export function generator(m, instruction, rand) {
  const int = (n) => Math.floor(rand() * n);
  const pick = (all) => all[int(all.length)];
  const often = (p) => rand() < p;
  const bits = () => Math.floor(rand() * 2 ** 32);

  const register = (type, reach) => {
    const kind = rand();
    const size = m.SIZE[type];
    const byte = often(0.5) ? 0 : int(64 / size) * size;
    if (kind < 0.85)
      return { file: "grf", nr: int(often(0.98) ? 126 : 128), byte };
    if (kind < 0.92)
      return { nr: 0x20 + int(4), byte: often(0.8) ? 0 : byte & 62 };
    if (kind < 0.94) return { nr: 0 };
    if (kind < 0.96) return { nr: 0x30 + int(4), byte: int(2) * 2 };
    if (kind < 0.98) return { nr: 0x10, byte: int(16) * 2 };
    const away = int(2 * reach) - reach;
    return { file: "grf", address: int(16), byte: away & -size };
  };
  const dst = (type) =>
    m.operand({
      ...register(type, 1024),
      type,
      width: 0,
      hstride: pick([1, 1, 1, 1, 2, 4]),
    });
  const src = (type, exec, exact) => {
    const regions = exec === 1 && often(0.95) ? [[0, 1, 0]] : REGIONS;
    let [vstride, width, hstride] = pick(regions);
    const place = register(type, 1024);
    if (place.address >= 0 && often(0.3)) vstride = -1;
    return m.operand({
      ...place,
      // (To where the result goes, or few instructions of floats would do.)
      ...(exact !== null && place.file === "grf" && !(place.address >= 0)
        ? { byte: exact }
        : {}),
      type,
      vstride,
      width,
      hstride,
      negate: often(0.15),
      abs: often(0.1),
    });
  };
  const imm = (types) => {
    const type = pick(types);
    const wide = m.SIZE[type] === 8;
    const value = m.SIZE[type] === 2 ? bits() & 0xffff : bits();
    return { ...m.imm(type, value), high: wide ? bits() : 0 };
  };
  const wait = (send) => {
    const token = int(16);
    const distance = 1 + int(7);
    return pick([
      m.NO_WAIT,
      m.NO_WAIT,
      {
        distance,
        pipe: pick(["", "F", "I", "L", "M", "A"]),
        token: 0,
        mode: "",
      },
      { distance: 0, pipe: "", token, mode: pick(["dst", "src", "set"]) },
      {
        distance,
        pipe: pick(["", "F", "I", "A"]),
        token,
        mode: send ? "set" : pick(["dst", "src"]),
      },
    ]);
  };

  function message(op, i) {
    const lengths = [1 + int(4), int(5), int(9)];
    const sfid = pick([2, 5, 6, 13, 14, 15, 15, 15]);
    const last = often(0.2);
    if (last) lengths[2] = 0;
    // (Not bit 31: the assembler takes that for the thread's end.)
    let desc = (bits() & 0x601fffff) >>> 0;
    if (m.SFID.RENDER === sfid || sfid === 2) desc &= 0x601fffff & ~(1 << 20);
    desc =
      ((desc & 0x600fffff) | (lengths[0] << 25) | (lengths[2] << 20)) >>> 0;
    const from = often(0.25);
    const start = int(100);
    const whole = (nr) => m.grf(nr, "ud");
    i.dst = lengths[2] === 0 ? m.to(m.nothing()) : m.to(whole(int(120)));
    i.src = [
      whole(start),
      lengths[1] === 0 ? m.nothing() : whole(start + lengths[0] + int(8)),
    ];
    const ugm = sfid === m.SFID.UGM;
    i.send = {
      sfid,
      desc: often(0.05) ? 0 : desc,
      descFrom: null,
      ex: from ? 0 : (bits() & 0xfffff800) >>> 0,
      exFrom: from ? m.address(2 * int(8)) : null,
      exExtra: from && ugm && often(0.5) ? (bits() & 0xfff8f000) >>> 0 : 0,
      bindless: from,
      lengths,
      eot: last,
      pure: false,
      what: "",
    };
    if (i.send.desc === 0) i.send.descFrom = m.address(0);
    i.wait = wait(true);
    return i;
  }

  return function any(op) {
    const exec = pick([16, 16, 16, 16, 1, 1, 8, 4, 2, 32]);
    const i = instruction(op, null, [], { exec, noMask: often(0.4) });
    i.first = often(0.95) ? 0 : 8 * int(4);
    i.atomic = often(0.03);
    const flag = int(8);
    if (often(0.2))
      i.predicate = {
        flag,
        inverse: often(0.5),
        how: pick(["normal", "normal", "any", "all"]),
      };
    i.wait = wait(false);
    if (op === "nop") return i;
    if (op === "send" || op === "sendc") return message(op, i);
    if (op === "sync") {
      i.sync = pick(["nop", "allrd", "allwr", "fence", "bar", "host"]);
      if (often(0.5)) i.src = [m.imm("ud", bits())];
      return i;
    }
    const asks = ["cmp", "cmpn", "csel"].includes(op) || often(0.15);
    if (asks || (op === "sel" && i.predicate === null)) {
      i.condition = pick(["z", "nz", "g", "ge", "l", "le", "o", "u"]);
      i.flag = flag;
    }
    i.saturate = often(0.1);
    // Mostly of one type, as most are.
    const type = op === "math" ? pick(["f", "f", "hf"]) : pick(TYPES);
    const same = often(0.7);
    const other = () => (same || often(0.6) ? type : pick(TYPES));
    i.dst = dst(op === "srnd" ? "hf" : other());
    const { file, byte, address } = i.dst;
    const exact = file === "grf" && address < 0 && often(0.8) ? byte : null;
    const count = THREE.includes(op) ? 3 : TWO.includes(op) ? 2 : 1;
    for (let n = 0; n < count; n++) i.src.push(src(other(), exec, exact));
    if (op === "srnd") i.src = i.src.map((s) => ({ ...s, type: "f" }));
    if (count === 3) {
      if (op === "bfn") i.table = int(256);
      const small = type === "f" || type === "hf" ? ["hf"] : ["w", "uw"];
      if (op === "mad" && often(0.7))
        i.src[2] = { ...i.src[2], type: pick(small) };
      if (often(0.2)) i.src[0] = imm(small);
      if (often(0.2)) i.src[2] = imm(small);
    } else if (often(0.3)) {
      i.src[count - 1] = imm(
        often(0.5) && IMMEDIATES.includes(type)
          ? [type]
          : count === 1
            ? [...IMMEDIATES, "uq", "q", "df"]
            : IMMEDIATES,
      );
    }
    if (op === "math") {
      i.math = pick(
        ["inv", "log", "exp", "sqrt", "rsq", "sin", "cos"].concat([
          "pow",
          "invm",
          "rsqrtm",
        ]),
      );
      if (i.math !== "pow") i.src.pop();
    }
    return i;
  };
}
