// Every instruction there is, in random forms: bytes, and which of the
// flags it leaves mean something.

export const CF = 1,
  PF = 4,
  AF = 16,
  ZF = 64,
  SF = 128,
  OF = 2048;
const ALL = CF | PF | AF | ZF | SF | OF;

/** An instruction's bytes: prefixes, REX as needed, opcode, ModRM (a register, or memory at rbx and thereabouts), immediates. */
export function encode({
  prefix = [],
  w = 0,
  op,
  reg = 0,
  rm = null,
  mem = null,
  imm = [],
  byte = false,
}) {
  let rex = w ? 0x48 : 0;
  if (reg > 7) rex |= 0x44;
  const tail = [];
  if (rm !== null) {
    if (rm > 7) rex |= 0x41;
    tail.push(0xc0 | ((reg & 7) << 3) | (rm & 7));
  } else if (mem !== null) {
    const { base, index = null, scale = 0, disp } = mem;
    if (base > 7) rex |= 0x41;
    if (index !== null && index > 7) rex |= 0x42;
    const small = disp >= -128 && disp < 128;
    const sib = index !== null || (base & 7) === 4;
    tail.push((small ? 0x40 : 0x80) | ((reg & 7) << 3) | (sib ? 4 : base & 7));
    if (sib)
      tail.push(
        (scale << 6) | ((index === null ? 4 : index & 7) << 3) | (base & 7),
      );
    tail.push(disp & 255);
    if (!small)
      tail.push((disp >> 8) & 255, (disp >> 16) & 255, (disp >> 24) & 255);
  }
  // (A byte register from 4 on is spl and so on with a REX, ah without one.)
  if (byte && rex === 0) rex = 0x40;
  return [...prefix, ...(rex ? [rex] : []), ...op, ...tail, ...imm];
}

const SIZES = [2, 4, 8];
/** What an operand size is made of. */
const sized = (size) => ({
  prefix: size === 2 ? [0x66] : [],
  w: size === 8 ? 1 : 0,
});
const bytes = (r, n) => Array.from({ length: n }, () => r.below(256));
const immediate = (r, size) => {
  const n = Math.min(size, 4);
  return r.below(3) === 0
    ? bytes(r, n)
    : r
        .pick([
          [0, 0, 0, 0],
          [1, 0, 0, 0],
          [255, 255, 255, 255],
          [128, 0, 0, 0],
          [0, 128, 255, 255],
          [127, 0, 0, 0],
        ])
        .slice(0, n);
};
/** r/m: a register, or memory (rbx points to the middle, rsi is a small number). */
export function place(r, onlyMemory = false) {
  if (!onlyMemory && r.below(2)) return { rm: r.below(16) };
  const disp = r.below(200) - 100;
  return r.below(3)
    ? { mem: { base: 3, disp } }
    : {
        mem: {
          base: 3,
          index: 6,
          scale: r.below(4),
          disp: r.below(2) ? disp : disp * 2 + 1,
        },
      };
}

/** Name, and what makes one: its bytes (or null), and the flags that count. */
export const INTEGER = {};
const def = (name, f) => (INTEGER[name] = f);

["add", "or", "adc", "sbb", "and", "sub", "xor", "cmp"].forEach((name, n) =>
  def(name, (r) => {
    const flags = [1, 4, 6].includes(n) ? ALL & ~AF : ALL;
    const form = r.below(6);
    const byte = r.below(3) === 0;
    const size = byte ? 1 : r.pick(SIZES);
    if (form < 2)
      return [
        encode({
          ...sized(size),
          op: [(n << 3) | (byte ? 0 : 1)],
          reg: r.below(16),
          ...place(r),
          byte: r.below(2) === 0 && byte,
        }),
        flags,
      ];
    if (form < 4)
      return [
        encode({
          ...sized(size),
          op: [(n << 3) | (byte ? 2 : 3)],
          reg: r.below(16),
          ...place(r),
        }),
        flags,
      ];
    if (form === 4)
      return [
        encode({
          ...sized(size),
          op: [(n << 3) | (byte ? 4 : 5)],
          imm: immediate(r, size),
        }),
        flags,
      ];
    const short = !byte && r.below(2);
    return [
      encode({
        ...sized(size),
        op: [byte ? 0x80 : short ? 0x83 : 0x81],
        reg: n,
        ...place(r),
        imm: immediate(r, short ? 1 : size),
      }),
      flags,
    ];
  }),
);
def("test", (r) => {
  const byte = r.below(2) === 0;
  const size = byte ? 1 : r.pick(SIZES);
  return [
    r.below(2)
      ? encode({
          ...sized(size),
          op: [byte ? 0x84 : 0x85],
          reg: r.below(16),
          ...place(r),
        })
      : encode({
          ...sized(size),
          op: [byte ? 0xf6 : 0xf7],
          reg: 0,
          ...place(r),
          imm: immediate(r, size),
        }),
    ALL & ~AF,
  ];
});
def("mov", (r) => {
  const byte = r.below(3) === 0;
  const size = byte ? 1 : r.pick(SIZES);
  if (r.below(4) === 0)
    return [
      encode({
        ...sized(size),
        op: [byte ? 0xc6 : 0xc7],
        ...place(r),
        imm: immediate(r, size),
      }),
      ALL,
    ];
  if (r.below(4) === 0) {
    const reg = r.below(8);
    return [
      [
        ...(size === 2 ? [0x66] : []),
        ...(size === 8 ? [0x48] : []),
        (byte ? 0xb0 : 0xb8) | reg,
        ...bytes(r, size),
      ],
      ALL,
    ];
  }
  return [
    encode({
      ...sized(size),
      op: [(byte ? 0x88 : 0x89) | (r.below(2) << 1)],
      reg: r.below(16),
      ...place(r),
      byte: r.below(2) === 0 && byte,
    }),
    ALL,
  ];
});
def("lea", (r) => [
  encode({
    ...sized(r.pick(SIZES)),
    op: [0x8d],
    reg: r.below(16),
    mem: {
      base: r.pick([0, 1, 2, 3, 5, 9, 13]),
      index: r.pick([null, 0, 1, 2, 8, 15]),
      scale: r.below(4),
      disp: r.below(2) ? r.below(256) - 128 : r.u32() | 0,
    },
  }),
  ALL,
]);
def("lea32", (r) => [
  encode({
    prefix: [0x67],
    w: r.below(2),
    op: [0x8d],
    reg: r.below(16),
    mem: {
      base: r.below(4),
      index: r.pick([null, 0, 1]),
      scale: r.below(4),
      disp: r.below(256) - 128,
    },
  }),
  ALL,
]);
def("movzx", (r) => [
  encode({
    ...sized(r.pick(SIZES)),
    op: [0x0f, 0xb6 | r.below(2)],
    reg: r.below(16),
    ...place(r),
  }),
  ALL,
]);
def("movsx", (r) => [
  encode({
    ...sized(r.pick(SIZES)),
    op: [0x0f, 0xbe | r.below(2)],
    reg: r.below(16),
    ...place(r),
  }),
  ALL,
]);
def("movsxd", (r) => [
  encode({ w: 1, op: [0x63], reg: r.below(16), ...place(r) }),
  ALL,
]);
def("xchg", (r) => {
  const byte = r.below(3) === 0;
  if (r.below(4) === 0)
    return [encode({ ...sized(r.pick(SIZES)), op: [0x91 + r.below(3)] }), ALL];
  return [
    encode({
      ...sized(byte ? 1 : r.pick(SIZES)),
      op: [byte ? 0x86 : 0x87],
      reg: r.below(16),
      ...place(r),
    }),
    ALL,
  ];
});
const lock = (r, p) => ("mem" in p && r.below(2) ? [0xf0] : []);
const two = (name, op, flags) =>
  def(name, (r) => {
    const byte = r.below(3) === 0;
    const s = sized(byte ? 1 : r.pick(SIZES));
    const p = place(r);
    return [
      encode({
        ...s,
        prefix: [...lock(r, p), ...s.prefix],
        op: [0x0f, op | (byte ? 0 : 1)],
        reg: r.below(16),
        ...p,
      }),
      flags,
    ];
  });
two("cmpxchg", 0xb0, ALL);
two("xadd", 0xc0, ALL);
def("cmpxchg8b", (r) => [
  encode({ op: [0x0f, 0xc7], reg: 1, ...place(r, true) }),
  ALL,
]);
const one = (name, op, reg, flags) =>
  def(name, (r) => {
    const byte = r.below(3) === 0;
    return [
      encode({
        ...sized(byte ? 1 : r.pick(SIZES)),
        op: [op | (byte ? 0 : 1)],
        reg,
        ...place(r),
      }),
      flags,
    ];
  });
one("inc", 0xfe, 0, ALL);
one("dec", 0xfe, 1, ALL);
one("not", 0xf6, 2, ALL);
one("neg", 0xf6, 3, ALL);
one("mul", 0xf6, 4, CF | OF);
one("imul1", 0xf6, 5, CF | OF);
one("div", 0xf6, 6, 0);
one("idiv", 0xf6, 7, 0);
def("imul2", (r) => [
  encode({
    ...sized(r.pick(SIZES)),
    op: [0x0f, 0xaf],
    reg: r.below(16),
    ...place(r),
  }),
  CF | OF,
]);
def("imul3", (r) => {
  const size = r.pick(SIZES);
  const short = r.below(2);
  return [
    encode({
      ...sized(size),
      op: [short ? 0x6b : 0x69],
      reg: r.below(16),
      ...place(r),
      imm: immediate(r, short ? 1 : size),
    }),
    CF | OF,
  ];
});
["rol", "ror", "rcl", "rcr", "shl", "shr", "sal", "sar"].forEach((name, n) =>
  def(name, (r) => {
    const byte = r.below(3) === 0;
    const size = byte ? 1 : r.pick(SIZES);
    const bits = 8 * size;
    const s = sized(size);
    const once = r.below(3) === 0;
    // (By a count that's known, as what's undefined depends on it.)
    const count = r.below(2) ? r.below(256) : r.below(bits);
    const n2 = count & (size === 8 ? 63 : 31);
    const rotate = n < 4;
    let flags = ALL & ~AF;
    if (rotate) flags = ALL;
    if (!once && n2 !== 0) {
      if (n2 !== 1) flags &= ~OF;
      if (!rotate && n2 >= bits) flags &= ~CF;
    }
    if (!once && n2 === 0) flags = ALL;
    return [
      once
        ? encode({ ...s, op: [byte ? 0xd0 : 0xd1], reg: n, ...place(r) })
        : encode({
            ...s,
            op: [byte ? 0xc0 : 0xc1],
            reg: n,
            ...place(r),
            imm: [count],
          }),
      flags,
    ];
  }),
);
def("shift by cl", (r) => {
  const size = r.pick([1, 2, 4, 8]);
  const how = r.pick([0, 1, 2, 3, 4, 5, 7]);
  return [
    [
      0xb1,
      r.below(size === 8 ? 64 : 32),
      ...encode({
        ...sized(size),
        op: [size === 1 ? 0xd2 : 0xd3],
        reg: how,
        ...place(r),
      }),
    ],
    0,
  ];
});
for (const [name, op] of [
  ["shld", 0xa4],
  ["shrd", 0xac],
])
  def(name, (r) => {
    const size = r.pick(SIZES);
    const n = r.below(size === 8 ? 64 : size === 4 ? 32 : 16);
    return [
      encode({
        ...sized(size),
        op: [0x0f, op],
        reg: r.below(16),
        ...place(r),
        imm: [n],
      }),
      n === 0 ? ALL : n === 1 ? ALL & ~AF : ALL & ~AF & ~OF,
    ];
  });
["bt", "bts", "btr", "btc"].forEach((name, n) =>
  def(name, (r) => {
    const size = r.pick(SIZES);
    if (r.below(2))
      return [
        encode({
          ...sized(size),
          op: [0x0f, 0xba],
          reg: 4 + n,
          ...place(r),
          imm: [r.below(256)],
        }),
        CF | ZF,
      ];
    const inMemory = r.below(2) === 1;
    // (In memory the bit may be far off: by rsi, a small number.)
    return [
      encode({
        ...sized(size),
        op: [0x0f, 0xa3 | (n << 3)],
        reg: inMemory ? 6 : r.below(16),
        ...(inMemory ? place(r, true) : { rm: r.below(16) }),
      }),
      CF | ZF,
    ];
  }),
);
def("bsf", (r) => [
  encode({
    ...sized(r.pick(SIZES)),
    op: [0x0f, 0xbc],
    reg: r.below(16),
    ...place(r),
  }),
  ZF,
]);
def("bsr", (r) => [
  encode({
    ...sized(r.pick(SIZES)),
    op: [0x0f, 0xbd],
    reg: r.below(16),
    ...place(r),
  }),
  ZF,
]);
def("bswap", (r) => [
  encode({ w: r.below(2), op: [0x0f, 0xc8 | r.below(8)] }),
  ALL,
]);
def("push", (r) => [
  r.pick([
    [0x50 | r.below(8)],
    [0x41, 0x50 | r.below(8)],
    [0x6a, r.below(256)],
    [0x68, ...bytes(r, 4)],
    [0x66, 0x50 | r.below(8)],
    encode({ op: [0xff], reg: 6, ...place(r) }),
  ]),
  ALL,
]);
def("pop", (r) => [
  r.pick([
    [0x58 | r.below(8)],
    [0x41, 0x58 | r.below(8)],
    [0x66, 0x58 | r.below(8)],
    encode({ op: [0x8f], ...place(r) }),
  ]),
  ALL,
]);
def("pushf", (r) => [r.pick([[0x9c], [0x9c, 0x9d], [0x9c, 0x58]]), ALL]);
def("leave", () => [[0xc9], ALL]);
def("enter", (r) => [[0xc8, r.below(100), 0, 0], ALL]);
def("cbw", (r) => [encode({ ...sized(r.pick(SIZES)), op: [0x98] }), ALL]);
def("cwd", (r) => [encode({ ...sized(r.pick(SIZES)), op: [0x99] }), ALL]);
def("flag", (r) => [[r.pick([0xf5, 0xf8, 0xf9, 0xfc, 0xfd])], ALL]);
def("lahf", (r) => [[r.pick([0x9e, 0x9f])], ALL]);
def("setcc", (r) => [
  encode({ op: [0x0f, 0x90 | r.below(16)], ...place(r) }),
  ALL,
]);
def("cmov", (r) => [
  encode({
    ...sized(r.pick(SIZES)),
    op: [0x0f, 0x40 | r.below(16)],
    reg: r.below(16),
    ...place(r),
  }),
  ALL,
]);
// (Over an instruction that tells whether it jumped.)
def("jcc", (r) => [[0x70 | r.below(16), 2, 0xb0, 77], ALL]);
def("jcc after cmp", (r) => [
  [
    ...encode({
      ...sized(r.pick(SIZES)),
      op: [0x39],
      reg: r.below(16),
      rm: r.below(16),
    }),
    0x0f,
    0x80 | r.below(16),
    2,
    0,
    0,
    0,
    0xb0,
    77,
  ],
  ALL,
]);
def("loop", (r) => [[0xe0 | r.below(4), 2, 0xb0, 77], ALL]);
def("call", (r) => [
  r.pick([
    [0xe8, 2, 0, 0, 0, 0xb0, 77],
    [0xe8, 1, 0, 0, 0, 0xcc, 0xc3],
  ]),
  ALL,
]);
def("string", (r) => [
  [
    ...(r.below(2) ? [] : []),
    ...sized(r.pick(SIZES)).prefix,
    ...(r.below(3) ? [] : [0x48]),
    r.pick([0xa4, 0xa5, 0xa6, 0xa7, 0xaa, 0xab, 0xac, 0xad, 0xae, 0xaf]),
  ],
  ALL,
]);
def("rep string", (r) => [
  [
    0xb9,
    r.below(12),
    0,
    0,
    0,
    ...(r.below(6) ? [0xfc] : [0xfd]),
    r.pick([0xf2, 0xf3]),
    ...(r.below(3) ? [] : [0x48]),
    r.pick([0xa4, 0xa5, 0xa6, 0xa7, 0xaa, 0xab, 0xac, 0xad, 0xae, 0xaf]),
  ],
  ALL,
]);
def("xlat", () => [[0x0f, 0xb6, 0xc0, 0xd7], ALL]);
def("movnti", (r) => [
  encode({
    w: r.below(2),
    op: [0x0f, 0xc3],
    reg: r.below(16),
    ...place(r, true),
  }),
  ALL,
]);
def("fault", (r) => [
  r.pick([
    [0x48, 0x8b, 0x04, 0x25, 0, 0, 0, 0],
    [0x0f, 0x0b],
    [0xf4],
    [0xff, 0x34, 0x25, 0, 0, 0, 0],
    [0x0f, 0x29, 0x43, 1],
  ]),
  ALL,
]);

/** SSE's: with a prefix, whether their memory must be aligned, whether they have an immediate. */
export const VECTOR = {};
const vdef = (name, f) => (VECTOR[name] = f);
const P = { ps: [], pd: [0x66], ss: [0xf3], sd: [0xf2] };
/** Memory at rbx (16-byte aligned here), or a register. */
const vplace = (r) =>
  r.below(2)
    ? { rm: r.below(16) }
    : { mem: { base: 3, disp: 16 * (r.below(12) - 6) } };
const v = (name, prefix, op, { imm = null, most = 256, reg = 16 } = {}) =>
  vdef(name, (r) => [
    encode({
      prefix,
      op: [0x0f, op],
      reg: r.below(reg),
      ...vplace(r),
      imm: imm ? [r.below(most)] : [],
    }),
    ALL,
  ]);
for (const [name, op] of [
  ["add", 0x58],
  ["mul", 0x59],
  ["sub", 0x5c],
  ["min", 0x5d],
  ["div", 0x5e],
  ["max", 0x5f],
  ["sqrt", 0x51],
])
  for (const kind of ["ps", "pd", "ss", "sd"]) v(name + kind, P[kind], op);
for (const kind of ["ps", "pd", "ss", "sd"])
  v("cmp" + kind, P[kind], 0xc2, { imm: true, most: 8 });
for (const [name, op] of [
  ["and", 0x54],
  ["andn", 0x55],
  ["or", 0x56],
  ["xor", 0x57],
  ["unpckl", 0x14],
  ["unpckh", 0x15],
])
  for (const kind of ["ps", "pd"]) v(name + kind, P[kind], op);
for (const [name, p, op] of [
  ["cvtps2pd", "ps", 0x5a],
  ["cvtpd2ps", "pd", 0x5a],
  ["cvtss2sd", "ss", 0x5a],
  ["cvtsd2ss", "sd", 0x5a],
  ["cvtdq2ps", "ps", 0x5b],
  ["cvtps2dq", "pd", 0x5b],
  ["cvttps2dq", "ss", 0x5b],
  ["cvttpd2dq", "pd", 0xe6],
  ["cvtdq2pd", "ss", 0xe6],
  ["cvtpd2dq", "sd", 0xe6],
])
  v(name, P[p], op);
v("shufps", [], 0xc6, { imm: true });
v("shufpd", [0x66], 0xc6, { imm: true });
v("pshufd", [0x66], 0x70, { imm: true });
v("pshuflw", [0xf2], 0x70, { imm: true });
v("pshufhw", [0xf3], 0x70, { imm: true });
for (let op = 0x60; op <= 0xfe; op++)
  if (
    (op < 0x6e || (op >= 0x74 && op <= 0x76) || op > 0xd0) &&
    ![0xd6, 0xd7, 0xe6, 0xe7, 0xf0, 0xf7].includes(op) &&
    op !== 0xd0
  )
    v(`66 0f ${op.toString(16)}`, [0x66], op);
for (const [op, reg] of [
  [0x71, 2],
  [0x71, 4],
  [0x71, 6],
  [0x72, 2],
  [0x72, 4],
  [0x72, 6],
  [0x73, 2],
  [0x73, 3],
  [0x73, 6],
  [0x73, 7],
])
  vdef(`shift ${op.toString(16)}/${reg}`, (r) => [
    encode({
      prefix: [0x66],
      op: [0x0f, op],
      reg,
      rm: r.below(16),
      imm: [r.below(2) ? r.below(256) : r.below(20)],
    }),
    ALL,
  ]);
for (const [name, p, op] of [
  ["movups", "ps", 0x10],
  ["movupd", "pd", 0x10],
  ["movss", "ss", 0x10],
  ["movsd", "sd", 0x10],
  ["movaps", "ps", 0x28],
  ["movdqa", "pd", 0x6f],
  ["movdqu", "ss", 0x6f],
  ["movq", "ss", 0x7e],
  ["movups to", "ps", 0x11],
  ["movss to", "ss", 0x11],
  ["movsd to", "sd", 0x11],
  ["movaps to", "ps", 0x29],
  ["movdqa to", "pd", 0x7f],
  ["movdqu to", "ss", 0x7f],
  ["movq to", "pd", 0xd6],
  ["movhlps", "ps", 0x12],
  ["movlhps", "ps", 0x16],
])
  v(name, P[p], op);
for (const [name, p, op] of [
  ["movlps", "ps", 0x12],
  ["movlps to", "ps", 0x13],
  ["movhps", "ps", 0x16],
  ["movhps to", "ps", 0x17],
  ["movhpd", "pd", 0x16],
  ["movntdq", "pd", 0xe7],
  ["movntps", "ps", 0x2b],
])
  vdef(name, (r) => [
    encode({
      prefix: P[p],
      op: [0x0f, op],
      reg: r.below(16),
      mem: { base: 3, disp: 16 * (r.below(12) - 6) },
    }),
    ALL,
  ]);
vdef("movdqu unaligned", (r) => [
  encode({
    prefix: [0xf3],
    op: [0x0f, r.pick([0x6f, 0x7f])],
    reg: r.below(16),
    mem: { base: 3, disp: r.below(200) - 100 },
  }),
  ALL,
]);
vdef("movd", (r) => [
  encode({
    prefix: [0x66],
    w: r.below(2),
    op: [0x0f, r.pick([0x6e, 0x7e])],
    reg: r.below(16),
    ...place(r),
  }),
  ALL,
]);
for (const [name, op] of [
  ["cvtsi2", 0x2a],
  ["cvtt2si", 0x2c],
  ["cvt2si", 0x2d],
])
  for (const kind of ["ss", "sd"])
    vdef(name + kind, (r) => [
      encode({
        prefix: P[kind],
        w: r.below(2),
        op: [0x0f, op],
        reg: r.below(16),
        ...(r.below(2) ? { rm: r.below(16) } : place(r, true)),
      }),
      ALL,
    ]);
v("ucomiss", [], 0x2e);
v("ucomisd", [0x66], 0x2e);
v("comiss", [], 0x2f);
v("comisd", [0x66], 0x2f);
vdef("movmsk", (r) => [
  encode({
    prefix: r.pick([[], [0x66]]),
    op: [0x0f, 0x50],
    reg: r.below(16),
    rm: r.below(16),
  }),
  ALL,
]);
vdef("pmovmskb", (r) => [
  encode({
    prefix: [0x66],
    op: [0x0f, 0xd7],
    reg: r.below(16),
    rm: r.below(16),
  }),
  ALL,
]);
vdef("pextrw", (r) => [
  encode({
    prefix: [0x66],
    op: [0x0f, 0xc5],
    reg: r.below(16),
    rm: r.below(16),
    imm: [r.below(256)],
  }),
  ALL,
]);
vdef("pinsrw", (r) => [
  encode({
    prefix: [0x66],
    op: [0x0f, 0xc4],
    reg: r.below(16),
    ...place(r),
    imm: [r.below(256)],
  }),
  ALL,
]);
vdef("maskmovdqu", (r) => [
  encode({
    prefix: [0x66],
    op: [0x0f, 0xf7],
    reg: r.below(16),
    rm: r.below(16),
  }),
  ALL,
]);

/** SSE3's to SSE4.2's: 66 0F 38 and 0F 3A. */
export const LATER = {};
const memory16 = (r) => ({ mem: { base: 3, disp: 16 * (r.below(12) - 6) } });
const anywhere = (r, size) => ({
  mem: { base: 3, disp: r.below(224 - size) - 112 },
});
/** What of FLAGS pcmpistri and the like leave: all (AF and PF 0). */
for (const [name, p, op] of [
  ["addsubps", "sd", 0xd0],
  ["addsubpd", "pd", 0xd0],
  ["haddps", "sd", 0x7c],
  ["haddpd", "pd", 0x7c],
  ["hsubps", "sd", 0x7d],
  ["hsubpd", "pd", 0x7d],
  ["movddup", "sd", 0x12],
  ["movsldup", "ss", 0x12],
  ["movshdup", "ss", 0x16],
])
  LATER[name] = (r) => [
    encode({ prefix: P[p], op: [0x0f, op], reg: r.below(16), ...vplace(r) }),
    ALL,
  ];
LATER.lddqu = (r) => [
  encode({
    prefix: P.sd,
    op: [0x0f, 0xf0],
    reg: r.below(16),
    ...anywhere(r, 16),
  }),
  ALL,
];
for (const op of [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0x10, 0x14, 0x15, 0x17, 0x1c, 0x1d,
  0x1e, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x28, 0x29, 0x2b, 0x30, 0x31, 0x32,
  0x33, 0x34, 0x35, 0x37, 0x38, 0x39, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f, 0x40,
  0x41,
])
  LATER[`66 0f 38 ${op.toString(16)}`] = (r) => [
    encode({
      prefix: [0x66],
      op: [0x0f, 0x38, op],
      reg: r.below(16),
      ...vplace(r),
    }),
    ALL,
  ];
for (const op of [
  8, 9, 10, 11, 12, 13, 14, 15, 0x14, 0x15, 0x16, 0x17, 0x20, 0x21, 0x22, 0x40,
  0x41, 0x42, 0x60, 0x61, 0x62, 0x63,
])
  LATER[`66 0f 3a ${op.toString(16)}`] = (r) => {
    const small = op >= 0x14 && op < 0x23 && op !== 0x21;
    return [
      encode({
        prefix: [0x66],
        w:
          op === 0x16 || op === 0x22 || op === 0x60 || op === 0x61
            ? r.below(2)
            : 0,
        op: [0x0f, 0x3a, op],
        reg: r.below(16),
        ...(small ? place(r) : vplace(r)),
        imm: [op < 12 ? r.below(8) : r.below(256)],
      }),
      ALL,
    ];
  };
for (const [name, p, op, flags] of [
  ["popcnt", 0xf3, 0xb8, ALL],
  ["tzcnt", 0xf3, 0xbc, CF | ZF],
  ["lzcnt", 0xf3, 0xbd, CF | ZF],
])
  LATER[name] = (r) => {
    const s = sized(r.pick(SIZES));
    return [
      encode({
        ...s,
        prefix: [...s.prefix, p],
        op: [0x0f, op],
        reg: r.below(16),
        ...place(r),
      }),
      flags,
    ];
  };
LATER.movbe = (r) => [
  encode({
    ...sized(r.pick(SIZES)),
    op: [0x0f, 0x38, 0xf0 + r.below(2)],
    reg: r.below(16),
    ...place(r, true),
  }),
  ALL,
];
LATER.crc32 = (r) => {
  const byte = r.below(2);
  const s = byte ? { prefix: [], w: 0 } : sized(r.pick(SIZES));
  return [
    encode({
      ...s,
      prefix: [...s.prefix, 0xf2],
      op: [0x0f, 0x38, 0xf0 + 1 - byte],
      reg: r.below(16),
      ...place(r),
      byte: byte === 1,
    }),
    ALL,
  ];
};
LATER.cmpxchg16b = (r) => [
  encode({
    prefix: r.below(2) ? [0xf0] : [],
    w: 1,
    op: [0x0f, 0xc7],
    reg: 1,
    mem: { base: 3, disp: 16 * (r.below(8) - 4) + (r.below(8) ? 0 : 8) },
  }),
  ALL,
];

/** With VEX: AVX, AVX2, FMA, F16C, BMI. `other` is its second source; null: there's none. */
export const AVX = {};
export function vexed({
  map = 1,
  pp = 0,
  w = 0,
  long = 0,
  op,
  reg = 0,
  other = null,
  rm = null,
  mem = null,
  imm = [],
  sib = null,
}) {
  // (What encode makes of it but for the prefix.)
  const tail = [];
  let x = 0;
  let b = 0;
  if (rm !== null) {
    b = rm >> 3;
    tail.push(0xc0 | ((reg & 7) << 3) | (rm & 7));
  } else {
    const { base, index = null, scale = 0, disp } = mem;
    b = base >> 3;
    const small = disp >= -128 && disp < 128;
    const has = index !== null || (base & 7) === 4;
    tail.push((small ? 0x40 : 0x80) | ((reg & 7) << 3) | (has ? 4 : base & 7));
    if (index !== null) x = index >> 3;
    if (has)
      tail.push(
        (scale << 6) | ((index === null ? 4 : index & 7) << 3) | (base & 7),
      );
    tail.push(disp & 255);
    if (!small)
      tail.push((disp >> 8) & 255, (disp >> 16) & 255, (disp >> 24) & 255);
  }
  const last = ((~(other ?? 0) & 15) << 3) | (long << 2) | pp;
  const R = reg >> 3;
  const head =
    map === 1 && !w && !x && !b
      ? [0xc5, ((R ^ 1) << 7) | last]
      : [
          0xc4,
          ((R ^ 1) << 7) | ((x ^ 1) << 6) | ((b ^ 1) << 5) | map,
          (w << 7) | last,
        ];
  return [...head, op, ...tail, ...imm];
}
/** A register, or memory wherever: VEX's needn't be aligned. */
const vexPlace = (r, size = 32) =>
  r.below(2) ? { rm: r.below(16) } : anywhere(r, size);
const a = (
  name,
  about,
  {
    two = true,
    imm = 0,
    longs = [0, 1],
    ws = [0],
    memory = null,
    flags = ALL,
  } = {},
) =>
  (AVX[name] = (r) => [
    vexed({
      ...about,
      w: r.pick(ws),
      long: r.pick(longs),
      reg: r.below(16),
      other: two ? r.below(16) : null,
      ...(memory === true
        ? anywhere(r, 32)
        : memory === false
          ? { rm: r.below(16) }
          : vexPlace(r)),
      imm: imm ? [r.below(imm)] : [],
    }),
    flags,
  ]);
const PP = { ps: 0, pd: 1, ss: 2, sd: 3 };
for (const [name, op] of [
  ["add", 0x58],
  ["mul", 0x59],
  ["sub", 0x5c],
  ["min", 0x5d],
  ["div", 0x5e],
  ["max", 0x5f],
  ["sqrt", 0x51],
])
  for (const k of ["ps", "pd", "ss", "sd"])
    a(
      `v${name}${k}`,
      { pp: PP[k], op },
      {
        two: name !== "sqrt" || k[0] === "s",
        longs: k[0] === "p" ? [0, 1] : [0],
      },
    );
for (const k of ["ps", "pd", "ss", "sd"])
  a(
    `vcmp${k}`,
    { pp: PP[k], op: 0xc2 },
    { imm: 32, longs: k[0] === "p" ? [0, 1] : [0] },
  );
for (const op of [0x14, 0x15, 0x54, 0x55, 0x56, 0x57])
  for (const pp of [0, 1]) a(`v ${pp} 0f ${op.toString(16)}`, { pp, op });
for (const op of [0x7c, 0x7d, 0xd0])
  for (const pp of [1, 3]) a(`v ${pp} 0f ${op.toString(16)}`, { pp, op });
for (const [pp, op] of [
  [0, 0x5a],
  [1, 0x5a],
  [0, 0x5b],
  [1, 0x5b],
  [2, 0x5b],
  [1, 0xe6],
  [2, 0xe6],
  [3, 0xe6],
  [2, 0x12],
  [3, 0x12],
  [2, 0x16],
])
  a(`v ${pp} 0f ${op.toString(16)}`, { pp, op }, { two: false });
for (const pp of [2, 3]) a(`v ${pp} 0f 5a`, { pp, op: 0x5a }, { longs: [0] });
for (const pp of [0, 1]) a(`v ${pp} 0f c6`, { pp, op: 0xc6 }, { imm: 256 });
for (const pp of [1, 2, 3])
  a(`v ${pp} 0f 70`, { pp, op: 0x70 }, { two: false, imm: 256 });
for (let op = 0x60; op <= 0xfe; op++)
  if (
    (op < 0x6e || (op >= 0x74 && op <= 0x76) || op > 0xd0) &&
    ![0xd6, 0xd7, 0xe6, 0xe7, 0xf0, 0xf7].includes(op)
  )
    a(`v 1 0f ${op.toString(16)}`, { pp: 1, op });
for (const [op, reg] of [
  [0x71, 2],
  [0x71, 4],
  [0x71, 6],
  [0x72, 2],
  [0x72, 4],
  [0x72, 6],
  [0x73, 2],
  [0x73, 3],
  [0x73, 6],
  [0x73, 7],
])
  AVX[`v shift ${op.toString(16)}/${reg}`] = (r) => [
    vexed({
      pp: 1,
      long: r.below(2),
      op,
      reg,
      other: r.below(16),
      rm: r.below(16),
      imm: [r.below(2) ? r.below(256) : r.below(20)],
    }),
    ALL,
  ];
for (const [pp, op] of [
  [0, 0x10],
  [1, 0x10],
  [0, 0x11],
  [1, 0x11],
  [1, 0x6f],
  [2, 0x6f],
  [1, 0x7f],
  [2, 0x7f],
  [0, 0x28],
  [1, 0x29],
])
  a(`v ${pp} 0f ${op.toString(16)}`, { pp, op }, { two: false });
for (const pp of [2, 3])
  for (const op of [0x10, 0x11]) {
    a(
      `v ${pp} 0f ${op.toString(16)} r`,
      { pp, op },
      { memory: false, longs: [0] },
    );
    a(
      `v ${pp} 0f ${op.toString(16)} m`,
      { pp, op },
      { two: false, memory: true, longs: [0] },
    );
  }
for (const op of [0x12, 0x16])
  a(`v 0 0f ${op.toString(16)}`, { op }, { longs: [0] });
for (const op of [0x13, 0x17])
  a(
    `v 0 0f ${op.toString(16)}`,
    { op },
    { two: false, memory: true, longs: [0] },
  );
a("vmovq", { pp: 2, op: 0x7e }, { two: false, longs: [0] });
a("vmovq to", { pp: 1, op: 0xd6 }, { two: false, longs: [0] });
for (const op of [0x6e, 0x7e])
  a(
    `vmovd ${op.toString(16)}`,
    { pp: 1, op },
    { two: false, longs: [0], ws: [0, 1] },
  );
for (const pp of [2, 3]) {
  a(`vcvtsi2 ${pp}`, { pp, op: 0x2a }, { longs: [0], ws: [0, 1] });
  a(`vcvtt2si ${pp}`, { pp, op: 0x2c }, { two: false, longs: [0], ws: [0, 1] });
}
for (const pp of [0, 1])
  a(`vucomi ${pp}`, { pp, op: 0x2e }, { two: false, longs: [0] });
for (const pp of [0, 1])
  a(`vmovmsk ${pp}`, { pp, op: 0x50 }, { two: false, memory: false });
a("vpmovmskb", { pp: 1, op: 0xd7 }, { two: false, memory: false });
a(
  "vpextrw",
  { pp: 1, op: 0xc5 },
  { two: false, memory: false, imm: 256, longs: [0] },
);
a("vpinsrw", { pp: 1, op: 0xc4 }, { imm: 256, longs: [0] });
AVX.vzero = (r) => [[0xc5, 0xf8 | (r.below(2) << 2), 0x77], ALL];
for (const op of [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0x28, 0x29, 0x2b, 0x37, 0x38, 0x39,
  0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f, 0x40, 0x0c, 0x0d,
])
  a(`v38 ${op.toString(16)}`, { map: 2, pp: 1, op });
for (const op of [
  0x1c, 0x1d, 0x1e, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x30, 0x31, 0x32, 0x33,
  0x34, 0x35, 0x17, 0x0e, 0x0f, 0x13, 0x18, 0x58, 0x59, 0x78, 0x79,
])
  a(`v38 ${op.toString(16)}`, { map: 2, pp: 1, op }, { two: false });
a("vbroadcastsd", { map: 2, pp: 1, op: 0x19 }, { two: false, longs: [1] });
for (const op of [0x1a, 0x5a])
  a(
    `v38 ${op.toString(16)}`,
    { map: 2, pp: 1, op },
    { two: false, longs: [1], memory: true },
  );
a("vphminposuw", { map: 2, pp: 1, op: 0x41 }, { two: false, longs: [0] });
for (const op of [0x16, 0x36])
  a(`v38 ${op.toString(16)}`, { map: 2, pp: 1, op }, { longs: [1] });
for (const op of [0x45, 0x47])
  a(`v38 ${op.toString(16)}`, { map: 2, pp: 1, op }, { ws: [0, 1] });
a("vpsravd", { map: 2, pp: 1, op: 0x46 });
for (const op of [0x2c, 0x2d, 0x2e, 0x2f])
  a(`vmaskmov ${op.toString(16)}`, { map: 2, pp: 1, op }, { memory: true });
for (const op of [0x8c, 0x8e])
  a(
    `vpmaskmov ${op.toString(16)}`,
    { map: 2, pp: 1, op },
    { memory: true, ws: [0, 1] },
  );
for (const form of [0x90, 0xa0, 0xb0])
  for (let op = form + 6; op < form + 16; op++)
    a(
      `vfma ${op.toString(16)}`,
      { map: 2, pp: 1, op },
      { ws: [0, 1], longs: (op & 15) >= 9 && op & 1 ? [0] : [0, 1] },
    );
for (const op of [8, 9])
  a(`v3a ${op}`, { map: 3, pp: 1, op }, { two: false, imm: 8 });
for (const op of [10, 11])
  a(`v3a ${op.toString(16)}`, { map: 3, pp: 1, op }, { imm: 8, longs: [0] });
for (const op of [0x0c, 0x0d, 0x0e, 0x0f, 0x40, 0x42, 0x4a, 0x4b, 0x4c, 0x02])
  a(`v3a ${op.toString(16)}`, { map: 3, pp: 1, op }, { imm: 256 });
for (const op of [0x21, 0x41])
  a(`v3a ${op.toString(16)}`, { map: 3, pp: 1, op }, { imm: 256, longs: [0] });
for (const op of [0x20, 0x22])
  a(
    `v3a ${op.toString(16)}`,
    { map: 3, pp: 1, op },
    { imm: 256, longs: [0], ws: op === 0x20 ? [0] : [0, 1] },
  );
for (const op of [0x14, 0x15, 0x16, 0x17])
  a(
    `v3a ${op.toString(16)}`,
    { map: 3, pp: 1, op },
    { two: false, imm: 256, longs: [0], ws: op === 0x16 ? [0, 1] : [0] },
  );
for (const op of [4, 5])
  a(`v3a ${op}`, { map: 3, pp: 1, op }, { two: false, imm: 256 });
for (const op of [0, 1])
  a(
    `v3a ${op}`,
    { map: 3, pp: 1, op },
    { two: false, imm: 256, longs: [1], ws: [1] },
  );
for (const op of [6, 0x46, 0x18, 0x38])
  a(`v3a ${op.toString(16)}`, { map: 3, pp: 1, op }, { imm: 256, longs: [1] });
for (const op of [0x19, 0x39])
  a(
    `v3a ${op.toString(16)}`,
    { map: 3, pp: 1, op },
    { two: false, imm: 256, longs: [1] },
  );
a("vcvtps2ph", { map: 3, pp: 1, op: 0x1d }, { two: false, imm: 8 });
for (const op of [0x60, 0x61, 0x62, 0x63])
  a(
    `v3a ${op.toString(16)}`,
    { map: 3, pp: 1, op },
    { two: false, imm: 128, longs: [0] },
  );
AVX.vgather = (r) => {
  // (Its three registers are different ones; the index's elements are made small ones first.)
  const [reg, other, index] = r.pick([
    [1, 2, 3],
    [9, 4, 12],
    [0, 15, 4],
    [7, 8, 9],
  ]);
  const small = vexed({
    pp: 1,
    long: 1,
    op: 0x72,
    reg: 2,
    other: index,
    rm: index,
    imm: [26],
  });
  const wide = r.below(2);
  const op = 0x90 + (wide ? 2 * r.below(2) : 1 + 2 * r.below(2));
  // (Of 8 bytes: the upper halves go, too.)
  const shorter =
    op & 1
      ? vexed({
          pp: 1,
          long: 1,
          op: 0x73,
          reg: 2,
          other: index,
          rm: index,
          imm: [32],
        })
      : [];
  return [
    [
      ...small,
      ...shorter,
      ...vexed({
        map: 2,
        pp: 1,
        w: r.below(2),
        long: r.below(2),
        op,
        reg,
        other,
        mem: { base: 3, index, scale: r.below(3), disp: r.below(60) - 100 },
      }),
    ],
    ALL,
  ];
};
const bmi = (name, about, flags, two = true) =>
  a(name, { map: 2, ...about }, { two, longs: [0], ws: [0, 1], flags });
bmi("andn", { op: 0xf2 }, ALL & ~(AF | PF));
for (const reg of [1, 2, 3])
  AVX[`bls ${reg}`] = (r) => [
    vexed({
      map: 2,
      op: 0xf3,
      w: r.below(2),
      reg,
      other: r.below(16),
      ...place(r),
    }),
    ALL & ~(AF | PF),
  ];
bmi("bzhi", { op: 0xf5 }, ALL & ~(AF | PF));
bmi("pext", { pp: 2, op: 0xf5 }, ALL);
bmi("pdep", { pp: 3, op: 0xf5 }, ALL);
bmi("mulx", { pp: 3, op: 0xf6 }, ALL);
bmi("bextr", { op: 0xf7 }, ALL & ~(AF | PF | SF));
bmi("shlx", { pp: 1, op: 0xf7 }, ALL);
bmi("sarx", { pp: 2, op: 0xf7 }, ALL);
bmi("shrx", { pp: 3, op: 0xf7 }, ALL);
a(
  "rorx",
  { map: 3, pp: 3, op: 0xf0 },
  { two: false, imm: 256, longs: [0], ws: [0, 1] },
);

/** The x87's: after two or three numbers were loaded. */
export const X87 = {};
const xdef = (name, f) => (X87[name] = f);
/** fld of doubles (or a long double, or an integer) from the window. */
const load = (r) =>
  r.pick(
    [
      [0xdd, 0x43, 8 * (r.below(20) - 10)],
      [0xd9, 0x43, 4 * (r.below(40) - 20)],
      [0xdb, 0x6b, 8 * (r.below(20) - 10)],
      [0xdf, 0x6b, 8 * (r.below(20) - 10)],
      [0xdb, 0x43, 4 * (r.below(40) - 20)],
      [0xdf, 0x43, 2 * (r.below(40) - 20)],
    ].map((x) => x.map((b) => b & 255)),
  );
const x = (name, make) =>
  xdef(name, (r) => [
    [
      0xdb,
      0xe3,
      ...(r.below(3) ? [] : [0xd9, 0x6b, 0x70]),
      ...load(r),
      ...load(r),
      ...load(r),
      ...make(r),
    ],
    ALL,
  ]);
x("fld", () => []);
for (const [name, op] of [
  ["fadd", 0xc0],
  ["fmul", 0xc8],
  ["fcom", 0xd0],
  ["fcomp", 0xd8],
  ["fsub", 0xe0],
  ["fsubr", 0xe8],
  ["fdiv", 0xf0],
  ["fdivr", 0xf8],
]) {
  x(name, (r) => [0xd8, op | r.below(3)]);
  if (!name.startsWith("fcom")) {
    x(name + " to", (r) => [0xdc, op | r.below(3)]);
    x(name + "p", (r) => [0xde, op | r.below(3)]);
  }
  x(name + " mem", (r) => [
    r.pick([0xd8, 0xdc, 0xda, 0xde]),
    0x43 | (op & 0x38),
    (8 * (r.below(20) - 10)) & 255,
  ]);
}
for (const [name, ...b] of [
  ["fchs", 0xd9, 0xe0],
  ["fabs", 0xd9, 0xe1],
  ["ftst", 0xd9, 0xe4],
  ["fxam", 0xd9, 0xe5],
  ["fsqrt", 0xd9, 0xfa],
  ["frndint", 0xd9, 0xfc],
  ["fprem", 0xd9, 0xf8, 0xdf, 0xe0, 0x9e, 0x7a, 0xf9, 0x66, 0x25, 0xcd, 0xfd],
  ["fprem1", 0xd9, 0xf5, 0xdf, 0xe0, 0x9e, 0x7a, 0xf9, 0x66, 0x25, 0xcd, 0xfd],
  ["fcompp", 0xde, 0xd9],
  ["fucompp", 0xda, 0xe9],
  ["fxtract", 0xd9, 0xf4],
  ["fscale", 0xd9, 0xfd],
])
  x(name, () => b);
x("constants", (r) => [0xd9, 0xe8 | r.below(7)]);
x("fxch", (r) => [0xd9, 0xc8 | r.below(3)]);
x("fucomi", (r) => [r.pick([0xdb, 0xdf]), r.pick([0xe8, 0xf0]) | r.below(3)]);
x("fcmov", (r) => [
  r.pick([0xda, 0xdb]),
  0xc0 | (r.below(4) << 3) | r.below(3),
]);
// (And what of it the comparison leaves out goes.)
x("fnstsw", () => [0xd8, 0xd1, 0xdf, 0xe0, 0x66, 0x25, 0xcd, 0xfd]);
x("fst", (r) => [
  ...r.pick([
    [0xd9, 0x5b],
    [0xdd, 0x5b],
    [0xdb, 0x7b],
    [0xdb, 0x5b],
    [0xdf, 0x5b],
    [0xdf, 0x7b],
    [0xd9, 0x53],
    [0xdd, 0x53],
    [0xdb, 0x4b],
    [0xdd, 0x4b],
    [0xdf, 0x4b],
  ]),
  (8 * (r.below(20) - 10)) & 255,
]);
