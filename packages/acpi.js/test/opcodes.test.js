// Operators, conversions and errors, each in a method of its own: \MAIN,
// whose body is what a test gives, evaluated in a DSDT of its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUFFER,
  INTEGER,
  Interpreter,
  PACKAGE,
  STRING,
  evaluate,
} from "../dist/index.js";
import {
  DEBUG,
  NONE,
  arg,
  buf,
  device,
  elsee,
  iff,
  int,
  local,
  loadedWith,
  mockHost,
  method,
  name,
  op,
  path,
  pkg,
  pkgOf,
  ret,
  store,
  str,
  table,
  tableBytes,
} from "./aml.js";

const ONES = 0xffffffffffffffffn;

const Divide = 0x78;
const Mod = 0x85;
const Multiply = 0x77;
const ShiftLeft = 0x79;
const ShiftRight = 0x7a;
const NAnd = 0x7c;
const NOr = 0x7e;
const Not = 0x80;
const FindSetLeftBit = 0x81;
const FindSetRightBit = 0x82;
const FromBCD = [0x5b, 0x28];
const ToBCD = [0x5b, 0x29];
const Match = 0x89;
const Concatenate = 0x73;
const Mid = 0x9e;
const DerefOf = 0x83;
const Index = 0x88;
const LEqual = 0x93;
const LLess = 0x95;
const Add = 0x72;
const ToBuffer = 0x96;
const XOr = 0x7f;
const CopyObject = 0x9d;
const External = 0x15;
const Load = [0x5b, 0x20];
const Unload = [0x5b, 0x2a];
const Revision = [0x5b, 0x30];
const Alias = 0x06;
const Subtract = 0x74;
const RefOf = 0x71;
const [MTR, MEQ, MLE, MLT, MGE, MGT] = [0, 1, 2, 3, 4, 5];

/** An AML object as plain JavaScript: Integers as BigInts, Buffers as arrays. */
function plain(o) {
  switch (o.type) {
    case INTEGER:
      return (BigInt(o.v.hi) << 32n) | BigInt(o.v.lo);
    case STRING:
      return o.s;
    case BUFFER:
      return [...o.data];
    case PACKAGE:
      return o.items.map(plain);
  }
  return o;
}

/** \MAIN with `body`, after `decls`, evaluated: what it returned (null if it failed). */
function run(body, { decls = [], ...options } = {}) {
  const m = loadedWith([...decls, ...method("MAIN", 0, body)], options);
  assert.equal(m.aml.loadErrors, 0, m.log.join("\n"));
  return { ...m, v: evaluate(m.aml, "\\MAIN") };
}

/** What \MAIN returns, as plain(). */
function value(body, options) {
  const { v, log } = run(body, options);
  assert.notEqual(v, null, log.join("\n"));
  return plain(v);
}

/** The error \MAIN fails with. */
function failure(body, options) {
  const { v, log } = run(body, options);
  assert.equal(v, null, "it should fail");
  return log.at(-1);
}

const returns = (expr, options) => value(ret(expr), options);
const rev1 = { revision: 1 };

test("Divide returns the quotient, and stores the remainder and quotient", () => {
  const divide = [...op(Divide, int(100), int(7), local(0), local(1))];
  assert.equal(value([...divide, ...ret(local(0))]), 2n);
  assert.equal(value([...divide, ...ret(local(1))]), 14n);
  assert.equal(returns(op(Divide, int(100), int(7), NONE, NONE)), 14n);
});

test("Divide and Mod by zero fail", () => {
  assert.match(
    failure(ret(op(Divide, int(1), int(0), NONE, NONE))),
    /Divide by zero/,
  );
  assert.match(failure(ret(op(Mod, int(1), int(0), NONE))), /Mod by zero/);
  assert.equal(returns(op(Mod, int(100), int(7), NONE)), 2n);
});

test("ConcatenateResTemplate keeps each template up to its end tag, and refuses what isn't one", () => {
  const ConcatenateResTemplate = 0x84;
  // IO (Decode16, 0x60, 0x60, 1, 1), an end tag, and a byte past it.
  const io = [0x47, 0x01, 0x60, 0x00, 0x60, 0x00, 0x01, 0x01];
  const concat = (a, b) => ret(op(ConcatenateResTemplate, a, b, NONE));
  assert.deepEqual(value(concat(buf([...io, 0x79, 0x00, 0xff]), buf([]))), [
    ...io,
    0x79,
    0x00,
  ]);
  // A method that returns nothing, as a Dell G3's SPIM can: an Integer 0,
  // 8 zero bytes as a Buffer, which aren't a template.
  assert.match(
    failure(concat(int(0), buf([0x79, 0x00]))),
    /a descriptor of reserved type 0/,
  );
  assert.match(failure(concat(buf(io), buf([0x79, 0x00]))), /no end tag/);
  assert.match(
    failure(concat(buf([0x86, 0x09, 0x00]), buf([0x79, 0x00]))),
    /a descriptor runs past the end/,
  );
});

test("Integers stored into buffer fields and read from them, at every alignment", () => {
  const CreateField = [0x5b, 0x13];
  const created = {
    1: 0x8d, // CreateBitField: a bit index
    8: 0x8c, // CreateByteField, and the rest: a byte index
    16: 0x8b,
    32: 0x8a,
    64: 0x8f,
  };
  const BYTES = 16;
  const pattern = Array.from(
    { length: BYTES },
    (_, i) => (i * 37 + 0xa5) & 0xff,
  );
  const asBig = (bytes) =>
    bytes.reduceRight((v, b) => (v << 8n) | BigInt(b), 0n);
  const mask = (n) => (1n << BigInt(n)) - 1n;
  // A generator of its own, so that a failure is the same every time.
  let seed = 12345;
  const next = (n) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const value64 = () =>
    (BigInt(next(2 ** 31)) << 33n) ^
    (BigInt(next(2 ** 31)) << 2n) ^
    BigInt(next(4));
  for (let t = 0; t < 200; t++) {
    // Writes: any offset and length (past 64 bits, the rest is zeros);
    // whole bytes one time in four, which are written a byte at a time.
    const bytes = t % 4 === 0;
    const len = bytes ? 8 * (1 + next(12)) : 1 + next(100);
    const off = bytes
      ? 8 * next((BYTES * 8 - len) / 8 + 1)
      : next(BYTES * 8 - len + 1);
    const v = value64();
    const field = [
      ...CreateField,
      ...local(0),
      ...int(off),
      ...int(len),
      ...path("FLD"),
    ];
    const got = value([
      ...store(buf(pattern), local(0)),
      ...field,
      ...store(int(v), path("FLD")),
      ...ret(local(0)),
    ]);
    const before = asBig(pattern);
    const want =
      (before & ~(mask(len) << BigInt(off))) |
      ((v & mask(Math.min(len, 64))) << BigInt(off));
    assert.equal(asBig(got), want, `CreateField (${off}, ${len}) = ${v}`);
    // Reads, as Integers: a bit anywhere, the others at a byte.
    const size = [1, 8, 16, 32, 64][next(5)];
    const at = size === 1 ? next(BYTES * 8) : next(BYTES - size / 8 + 1);
    const bit = size === 1 ? at : at * 8;
    const read = value([
      ...store(buf(pattern), local(0)),
      created[size],
      ...local(0),
      ...int(at),
      ...path("FLD"),
      ...ret(path("FLD")),
    ]);
    assert.equal(
      read,
      (before >> BigInt(bit)) & mask(size),
      `${size} bits at ${bit}`,
    );
  }
});

test("Multiply wraps at the integer's width", () => {
  assert.equal(
    returns(op(Multiply, int(0x100000000), int(0x10), NONE)),
    0x1000000000n,
  );
  assert.equal(returns(op(Multiply, int(ONES), int(2), NONE)), ONES - 1n);
  assert.equal(
    returns(op(Multiply, int(0xffffffff), int(2), NONE), rev1),
    0xfffffffen,
  );
});

test("shifts of the width or more give zero", () => {
  assert.equal(returns(op(ShiftLeft, int(1), int(63), NONE)), 1n << 63n);
  assert.equal(returns(op(ShiftLeft, int(1), int(64), NONE)), 0n);
  assert.equal(returns(op(ShiftLeft, int(1), int(0x100), NONE)), 0n);
  assert.equal(returns(op(ShiftRight, int(1n << 63n), int(63), NONE)), 1n);
  assert.equal(returns(op(ShiftRight, int(ONES), int(64), NONE)), 0n);
  assert.equal(returns(op(ShiftLeft, int(1), int(31), NONE), rev1), 1n << 31n);
  assert.equal(returns(op(ShiftLeft, int(1), int(32), NONE), rev1), 0n);
});

test("NAnd, NOr and Not are of every bit of the width", () => {
  assert.equal(returns(op(NAnd, int(0xf0), int(0x3c), NONE)), ONES ^ 0x30n);
  assert.equal(returns(op(NOr, int(0xf0), int(0x0f), NONE)), ONES ^ 0xffn);
  assert.equal(returns(op(Not, int(0), NONE)), ONES);
  assert.equal(returns(op(Not, int(0), NONE), rev1), 0xffffffffn);
  assert.equal(
    value([...op(Not, int(0xff), local(0)), ...ret(local(0))]),
    ONES ^ 0xffn,
  );
});

test("FindSetLeftBit and FindSetRightBit count from 1; 0 for none", () => {
  const left = (n) => returns(op(FindSetLeftBit, int(n), NONE));
  const right = (n) => returns(op(FindSetRightBit, int(n), NONE));
  assert.deepEqual(
    [left(0), left(0x80), left(0x81), left(1n << 63n)],
    [0n, 8n, 8n, 64n],
  );
  assert.deepEqual(
    [right(0), right(0x80), right(6), right(1n << 63n)],
    [0n, 8n, 2n, 64n],
  );
});

test("FromBCD and ToBCD", () => {
  assert.equal(returns(op(FromBCD, int(0x1234), NONE)), 1234n);
  assert.equal(returns(op(ToBCD, int(1234), NONE)), 0x1234n);
  assert.equal(returns(op(ToBCD, int(0), NONE)), 0n);
  const max = 9999999999999999n;
  assert.equal(returns(op(FromBCD, int(0x9999999999999999n), NONE)), max);
  assert.equal(returns(op(ToBCD, int(max), NONE)), 0x9999999999999999n);
  assert.equal(
    value([...op(ToBCD, int(12), local(0)), ...ret(local(0))]),
    0x12n,
  );
});

test("Match finds the first element that passes both tests, from where it starts", () => {
  const p = pkgOf(int(1), int(5), int(7), int(9), int(5));
  const match = (op1, v1, op2, v2, start) =>
    returns(op(Match, p, [op1], int(v1), [op2], int(v2), int(start)));
  assert.equal(match(MEQ, 5, MTR, 0, 0), 1n);
  assert.equal(match(MEQ, 5, MTR, 0, 2), 4n);
  assert.equal(match(MGT, 5, MLT, 9, 0), 2n);
  assert.equal(match(MLE, 1, MTR, 0, 0), 0n);
  assert.equal(match(MGE, 9, MTR, 0, 0), 3n);
  assert.equal(match(MLT, 1, MTR, 0, 0), ONES);
  assert.equal(match(MTR, 0, MTR, 0, 5), ONES);
  // An element that isn't an Integer, String or Buffer passes only MTR.
  const nested = pkgOf(pkgOf(), int(5));
  const first = (op1) =>
    returns(op(Match, nested, [op1], int(5), [MTR], int(0), int(0)));
  assert.equal(first(MTR), 0n);
  assert.equal(first(MEQ), 1n);
  assert.match(
    failure(ret(op(Match, buf([1]), [MTR], int(0), [MTR], int(0), int(0)))),
    /Match on a Buffer/,
  );
});

test("Match converts each element to the match object's type", () => {
  // An integer match object: "1A" is 0x1A, as LEqual (0x1A, "1A") has it.
  const strings = pkgOf(str("10"), str("1A"));
  assert.equal(
    returns(op(Match, strings, [MEQ], int(0x1a), [MTR], int(0), int(0))),
    1n,
  );
  // And a string one: 0x1A is "000000000000001A", not "1A".
  const ints = pkgOf(int(0x1a), str("1A"));
  assert.equal(
    returns(op(Match, ints, [MEQ], str("1A"), [MTR], int(0), int(0))),
    1n,
  );
  // The comparison is the element's against the match object's.
  assert.equal(
    returns(op(Match, strings, [MGT], int(0x10), [MTR], int(0), int(0))),
    1n,
  );
});

test("Concatenate of an Integer makes a Buffer of both, each the integer's width", () => {
  const bytes = (n, w) =>
    Array.from({ length: w }, (_, i) =>
      Number((BigInt(n) >> BigInt(8 * i)) & 0xffn),
    );
  assert.deepEqual(returns(op(Concatenate, int(0x1122), int(0x33), NONE)), [
    ...bytes(0x1122, 8),
    ...bytes(0x33, 8),
  ]);
  assert.deepEqual(
    returns(op(Concatenate, int(0x1122), buf([0xaa, 0xbb]), NONE)),
    [...bytes(0x1122, 8), 0xaa, 0xbb, 0, 0, 0, 0, 0, 0],
  );
  assert.deepEqual(returns(op(Concatenate, int(1), str("0x10"), NONE)), [
    ...bytes(1, 8),
    ...bytes(0x10, 8),
  ]);
  assert.deepEqual(returns(op(Concatenate, int(1), int(2), NONE), rev1), [
    ...bytes(1, 4),
    ...bytes(2, 4),
  ]);
});

test("Concatenate of a String takes what follows as text", () => {
  assert.equal(returns(op(Concatenate, str("ab"), int(0x1f), NONE)), "ab1f");
  assert.equal(
    returns(op(Concatenate, str("ab"), pkgOf(), NONE)),
    "ab[Package Object]",
  );
});

test("comparisons convert the second operand to the first's type", () => {
  const eq = (a, b, options) => returns(op(LEqual, a, b), options);
  // An Integer as a String: hex, all of the width's digits.
  assert.equal(eq(str("00000000000000AB"), int(0xab)), ONES);
  assert.equal(eq(str("000000AB"), int(0xab), rev1), 0xffffffffn);
  assert.equal(eq(str("AB"), int(0xab)), 0n);
  // A Buffer as a String: its bytes in hex, a space between.
  assert.equal(eq(str("AB 01"), buf([0xab, 0x01])), ONES);
  // An Integer as a Buffer: the width's bytes. A shorter buffer that's the
  // same as far as it goes is less.
  assert.equal(eq(buf([1, 0, 0, 0, 0, 0, 0, 0]), int(1)), ONES);
  assert.equal(returns(op(LLess, buf([1, 0]), int(1))), ONES);
  // Buffers byte by byte, whether their bytes are still the table's (a
  // literal's) or their own (an operator's result).
  const less = (a, b) => returns(op(LLess, a, b));
  const own = (bytes) =>
    op(Concatenate, buf(bytes.slice(0, 1)), buf(bytes.slice(1)), NONE);
  assert.equal(eq(buf([1, 2, 3]), buf([1, 2, 3])), ONES);
  assert.equal(eq(buf([1, 2, 3]), own([1, 2, 3])), ONES);
  assert.equal(eq(own([1, 2, 3]), buf([1, 2, 4])), 0n);
  assert.equal(less(buf([1, 2, 3]), own([1, 3, 0])), ONES);
  assert.equal(less(own([1, 3, 0]), buf([1, 2, 3])), 0n);
  assert.equal(less(buf([1, 2]), buf([1, 2, 0])), ONES);
  assert.equal(less(buf([1, 2, 0]), buf([1, 2])), 0n);
  assert.equal(eq(buf([1, 2]), buf([1, 2, 0])), 0n);
  assert.match(
    failure(ret(op(LEqual, pkgOf(), int(1)))),
    /comparing a Package/,
  );
  assert.match(
    failure(ret(op(LEqual, str("a"), pkgOf()))),
    /a Package where a string was wanted/,
  );
});

test("operands of the wrong type fail", () => {
  assert.match(
    failure(ret(op(Add, pkgOf(), int(1), NONE))),
    /a Package where an integer was wanted/,
  );
  assert.match(
    failure(ret(op(ToBuffer, pkgOf(), NONE))),
    /a Package where a buffer was wanted/,
  );
});

test("Mid of a String", () => {
  const mid = (s, at, n) => returns(op(Mid, str(s), int(at), int(n), NONE));
  assert.equal(mid("hello", 1, 3), "ell");
  assert.equal(mid("hello", 3, 99), "lo");
  assert.equal(mid("hello", 9, 2), "");
});

test("DerefOf a String is the object it names, as an operand and a target", () => {
  const decls = name("FOO", int(5));
  assert.equal(returns(op(DerefOf, str("FOO")), { decls }), 5n);
  assert.equal(
    value([...store(int(7), op(DerefOf, str("FOO"))), ...ret(path("FOO"))], {
      decls,
    }),
    7n,
  );
  assert.match(
    failure(ret(op(DerefOf, str("NOPE")))),
    /DerefOf\("NOPE"\): no such object/,
  );
  assert.match(
    failure(store(int(1), op(DerefOf, str("NOPE")))),
    /DerefOf\("NOPE"\): no such object/,
  );
  assert.match(failure(ret(op(DerefOf, int(5)))), /DerefOf a Integer/);
});

test("Index past the end, or into what has no elements, fails", () => {
  assert.match(
    failure(ret(op(Index, pkgOf(int(1), int(2)), int(2), NONE))),
    /Index 2 past the end of a package of 2/,
  );
  assert.match(
    failure(ret(op(Index, buf([1]), int(1), NONE))),
    /Index 1 past the end of a buffer of 1/,
  );
  assert.match(
    failure(ret(op(Index, int(5), int(0), NONE))),
    /Index into a Integer/,
  );
});

test("what's stored or copied to Debug is logged", () => {
  const { log } = run([
    ...store(str("hi"), DEBUG),
    ...op(CopyObject, int(5), DEBUG),
    ...ret(int(0)),
  ]);
  assert.deepEqual(log.slice(-2), ['Debug = "hi"', "Debug = 0x5"]);
});

test("External declares nothing, Revision is the interpreter's, an Else without an If is skipped", () => {
  // Every form of name: what follows each is run.
  const externals = [
    "EXT0",
    "\\EXT0",
    "^^EXT0",
    "\\_SB.EXT0",
    "^_SB.PCI0.EXT0",
    "\\",
  ].flatMap((p) => op(External, path(p), [0x08, 0x00]));
  assert.equal(value([...externals, ...ret(int(3))]), 3n);
  assert.equal(returns(Revision), 1n);
  assert.equal(value([...elsee(ret(int(1))), ...ret(int(2))]), 2n);
});

test("Unload is refused, and logged", () => {
  const { v, log } = run([...op(Unload, local(0)), ...ret(int(3))]);
  assert.equal(plain(v), 3n);
  assert.match(log.join("\n"), /Unload of a table refused/);
});

test("names that aren't there fail at run time", () => {
  assert.match(failure(ret(path("NOPE"))), /NOPE doesn't exist/);
  assert.match(failure(store(int(1), path("NOPE"))), /NOPE doesn't exist/);
  assert.match(
    failure(name("\\NOPE.FOO", int(1))),
    /can't create \\NOPE.FOO_?: its scope doesn't exist/,
  );
  // Scope (NOPE) {} in a method
  assert.match(
    failure([0x10, 0x05, ...path("NOPE")]),
    /Scope \(NOPE\): no such scope/,
  );
});

test("a name whose scope isn't there is skipped while loading", () => {
  const { aml, log } = loadedWith([
    ...name("\\NOPE.FOO", int(1)),
    ...name("BAR", int(2)),
  ]);
  assert.equal(aml.loadErrors, 1);
  assert.match(log.join("\n"), /its scope doesn't exist, skipped/);
  assert.equal(plain(evaluate(aml, "\\BAR")), 2n);
});

test("an If at load time whose predicate reads a name that isn't there is skipped, and only it", () => {
  // An ASUS Q325's SSDT: If (SGMD != 2) { ... }, SGMD declared External
  // and defined nowhere, then Scopes that add to devices the DSDT has.
  const { aml, log } = loadedWith([
    ...iff([LEqual, ...path("SGMD"), ...int(2)], name("FOO", int(1))),
    ...name("BAR", int(2)),
  ]);
  assert.equal(aml.loadErrors, 1);
  assert.match(log.join("\n"), /SGMD doesn't exist/);
  assert.equal(aml.find("\\FOO"), null);
  assert.equal(plain(evaluate(aml, "\\BAR")), 2n);
});

test("load() refuses a table shorter than its header or than it says", () => {
  const aml = new Interpreter({ now: () => 0, log() {} });
  const t = table("SSDT", 2, []);
  assert.throws(
    () => aml.load({ ...t, bytes: t.bytes.subarray(0, 20) }),
    /SSDT: 20 bytes is too short for a table/,
  );
  const long = new Uint8Array(t.bytes);
  long[4] = 100;
  assert.throws(
    () => aml.load({ ...t, bytes: long }),
    /its length \(100\) isn't that of its 36 bytes/,
  );
});

// DefinitionBlock ("", "SSDT", 2, ...) { Name (LDED, 42) }
const ssdt = tableBytes("SSDT", 2, name("LDED", int(42)));

test("Load from a Buffer loads the table in it", () => {
  const { aml, v } = run(
    [...op(Load, path("TBL"), local(0)), ...ret(local(0))],
    { decls: name("TBL", buf([...ssdt])) },
  );
  assert.equal(plain(v), ONES);
  assert.equal(plain(evaluate(aml, "\\LDED")), 42n);
});

test("Load from a SystemMemory region loads the table there, mapping the region once", () => {
  const decls = [
    0x5b,
    0x80,
    ...path("RGN"),
    0x00,
    ...int(0x2000),
    ...int(0x100),
  ];
  const m = loadedWith([
    ...decls,
    ...method("MAIN", 0, [
      ...op(Load, path("RGN"), local(0)),
      ...ret(local(0)),
    ]),
  ]);
  const maps = [];
  m.host.mapMemory = (...a) => maps.push(a);
  ssdt.forEach((b, i) => m.memory.set(0x2000 + i, b));
  assert.equal(plain(evaluate(m.aml, "\\MAIN")), ONES, m.log.join("\n"));
  assert.equal(plain(evaluate(m.aml, "\\LDED")), 42n);
  assert.deepEqual(maps, [[0x2000, 0x100, true]]);
});

test("Load returns 0 when the host refuses the table", () => {
  const m = loadedWith([
    ...name("TBL", buf([...ssdt])),
    ...method("MAIN", 0, [
      ...op(Load, path("TBL"), local(0)),
      ...ret(local(0)),
    ]),
  ]);
  m.host.installTable = () => null;
  assert.equal(plain(evaluate(m.aml, "\\MAIN")), 0n);
  assert.match(m.log.join("\n"), /Load: the host refused the table/);
  assert.equal(evaluate(m.aml, "\\LDED"), null);
});

test("Load of what can't hold a table fails", () => {
  const load = (src, decls = []) => failure(op(Load, src, NONE), { decls });
  assert.match(
    load(buf([1, 2, 3])),
    /Load: the buffer is too small \(3 bytes\)/,
  );
  const lying = [...ssdt, 0, 0, 0, 0];
  lying[4] = 100;
  assert.match(
    load(buf(lying)),
    new RegExp(`Load: a table of 100 bytes in a buffer of ${lying.length}`),
  );
  assert.match(load(int(5)), /Load of a Integer/);
  const region = (n, space, length) => [
    0x5b,
    0x80,
    ...path(n),
    space,
    ...int(0x2000),
    ...int(length),
  ];
  assert.match(
    load(path("IO0"), region("IO0", 0x01, 0x100)),
    /Load: the region isn't SystemMemory/,
  );
  assert.match(
    load(path("SMAL"), region("SMAL", 0x00, 16)),
    /Load: the region is too small \(16 bytes\)/,
  );
  // The region's memory reads as 0: a table of 0 bytes.
  assert.match(
    load(path("RGN"), region("RGN", 0x00, 0x40)),
    /Load: a table of 0 bytes in a region of 64/,
  );
});

test("a store through an Alias is the name's, and the other way round", () => {
  const decls = [
    ...name("INT0", int(5)),
    Alias,
    ...path("INT0"),
    ...path("ALS0"),
  ];
  // ALS0 = 7; INT0 += 2; Return (INT0 * 100 + ALS0)
  const body = [
    ...store(int(7), path("ALS0")),
    ...op(Add, path("INT0"), int(2), path("INT0")),
    ...ret(
      op(Add, op(Multiply, path("INT0"), int(100), NONE), path("ALS0"), NONE),
    ),
  ];
  assert.equal(value(body, { decls }), 909n);
});

test("an Alias of a Device finds its children", () => {
  const decls = [
    ...device("DEV0", name("VAL0", int(42))),
    Alias,
    ...path("DEV0"),
    ...path("ALSD"),
  ];
  assert.equal(value(ret(path("\\ALSD.VAL0")), { decls }), 42n);
});

test("a store into one place an Integer is in leaves the others as they were", () => {
  // Integers are shared (a constant's, a small one's): a store makes a new one.
  const decls = [...name("NUM0", int(5)), ...name("PKG0", pkgOf(int(5)))];
  const body = [
    // Through a reference to a local.
    ...store(int(5), local(0)),
    ...store([RefOf, ...local(0)], local(1)),
    ...store(int(6), local(1)),
    // Into a name.
    ...store(int(7), path("NUM0")),
    // Through a reference to a package's element.
    ...store([Index, ...path("PKG0"), ...int(0), ...NONE], local(2)),
    ...store(int(8), local(2)),
    // Local0 * 1000 + NUM0 * 100 + PKG0[0] * 10 + 5
    ...ret(
      op(
        Add,
        op(
          Add,
          op(Multiply, local(0), int(1000), NONE),
          op(Multiply, path("NUM0"), int(100), NONE),
          NONE,
        ),
        op(
          Add,
          op(
            Multiply,
            [DerefOf, Index, ...path("PKG0"), ...int(0), ...NONE],
            int(10),
            NONE,
          ),
          int(5),
          NONE,
        ),
        NONE,
      ),
    ),
  ];
  assert.equal(value(body, { decls }), 6785n);
});

test("a reference to a local outlives the call it was made in", () => {
  // Frames are used again: GETR's Local0 mustn't be OTHR's.
  const decls = [
    ...method("GETR", 0, [
      ...store(int(5), local(0)),
      ...ret([RefOf, ...local(0)]),
    ]),
    ...method("OTHR", 0, [...store(int(9), local(0)), ...ret(int(0))]),
  ];
  const body = [
    ...store(path("GETR"), local(1)),
    ...path("OTHR"),
    ...ret([DerefOf, ...local(1)]),
  ];
  assert.equal(value(body, { decls }), 5n);
});

test("calls in calls' arguments, and recursion, get their own arguments", () => {
  const decls = [
    ...method("ADD2", 2, ret(op(Add, arg(0), arg(1), NONE))),
    ...method("MUL2", 2, ret(op(Multiply, arg(0), arg(1), NONE))),
    // FACT (n): n < 2 ? 1 : n * FACT (n - 1)
    ...method("FACT", 1, [
      ...iff(op(LLess, arg(0), int(2)), ret(int(1))),
      ...ret(
        op(
          Multiply,
          arg(0),
          [...path("FACT"), ...op(Subtract, arg(0), int(1), NONE)],
          NONE,
        ),
      ),
    ]),
  ];
  // ADD2 (MUL2 (3, 4), ADD2 (5, MUL2 (6, 7))) + FACT (10)
  const body = ret(
    op(
      Add,
      [
        ...path("ADD2"),
        ...[...path("MUL2"), ...int(3), ...int(4)],
        ...[
          ...path("ADD2"),
          ...int(5),
          ...[...path("MUL2"), ...int(6), ...int(7)],
        ],
      ],
      [...path("FACT"), ...int(10)],
      NONE,
    ),
  );
  assert.equal(value(body, { decls }), 59n + 3628800n);
});

test("a call whose arguments fail leaves the calls after it their own", () => {
  const m = loadedWith([
    ...method("ADD2", 2, ret(op(Add, arg(0), arg(1), NONE))),
    // An argument that fails, under one that was evaluated.
    ...method(
      "FAIL",
      0,
      ret([
        ...path("ADD2"),
        ...int(1),
        ...path("ADD2"),
        ...int(2),
        ...path("UNDF"),
      ]),
    ),
    ...method("GOOD", 0, ret([...path("ADD2"), ...int(10), ...int(20)])),
  ]);
  assert.equal(evaluate(m.aml, "\\FAIL"), null);
  assert.equal(plain(evaluate(m.aml, "\\GOOD")), 30n);
});

test("names found from a method: searched up, with ^ and \\, and of several segments", () => {
  const CondRefOf = [0x5b, 0x12];
  const LOr = 0x91;
  const times = (a, n) => op(Multiply, a, int(n), NONE);
  const sum = (...xs) => xs.reduce((a, b) => op(Add, a, b, NONE));
  const m = loadedWith([
    ...device("DEV0", [
      ...name("VAL0", int(1)),
      ...device("SUB0", [
        ...name("VAL1", int(2)),
        // A method's scope is the method: ^ is SUB0, ^^ DEV0.
        ...method(
          "GET",
          0,
          ret(
            sum(
              times(path("VAL0"), 10000),
              times(path("^VAL1"), 1000),
              times(path("^^VAL0"), 100),
              times(path("\\DEV0.SUB0.VAL1"), 10),
              path("^^SUB0.VAL1"),
            ),
          ),
        ),
        // Not there: a segment missing midway, and ^ past the root.
        ...method(
          "NONE",
          0,
          ret(
            op(
              LOr,
              op(CondRefOf, path("\\DEV0.NONE.VAL1"), NONE),
              op(CondRefOf, path("^^^^^^VAL0"), NONE),
            ),
          ),
        ),
      ]),
    ]),
  ]);
  assert.equal(plain(evaluate(m.aml, "\\DEV0.SUB0.GET")), 12122n);
  assert.equal(plain(evaluate(m.aml, "\\DEV0.SUB0.NONE")), 0n);
});

test("a Buffer from a table is its own: writes reach neither the table nor its copies", () => {
  const m = loadedWith([
    ...name("BUF0", buf([1, 2, 3])),
    // A copy of BUF0 before it's written, then BUF0 written and copied again.
    ...method("TWO", 0, [
      ...store(path("BUF0"), local(0)),
      ...store(int(9), [Index, ...path("BUF0"), ...int(0), ...NONE]),
      ...store(path("BUF0"), local(1)),
      ...ret(op(Concatenate, local(0), local(1), NONE)),
    ]),
    // A Buffer in a method, written each time it's run.
    ...method("ONE", 0, [
      ...store(buf([1, 2]), local(0)),
      ...store(
        op(
          Add,
          [DerefOf, Index, ...local(0), ...int(0), ...NONE],
          int(6),
          NONE,
        ),
        [Index, ...local(0), ...int(0), ...NONE],
      ),
      ...ret(local(0)),
    ]),
  ]);
  assert.deepEqual(plain(evaluate(m.aml, "\\TWO")), [1, 2, 3, 9, 2, 3]);
  assert.deepEqual(plain(evaluate(m.aml, "\\ONE")), [7, 2]);
  assert.deepEqual(plain(evaluate(m.aml, "\\ONE")), [7, 2]);
});

test("a method's string constant is the same each time it runs, whatever was done to it", () => {
  // Each method reads its constant (or a character of it), and then
  // changes it: run again, it would read what it changed.
  const Z = int(0x5a);
  const m = loadedWith([
    // Through Index into the constant itself.
    ...method("IDX", 0, [
      ...store([Index, ...str("abc"), ...int(0), ...NONE], local(1)),
      ...store([DerefOf, ...local(1)], local(2)),
      ...store(Z, local(1)),
      ...ret(local(2)),
    ]),
    // As an argument, stored into through a reference to it.
    ...method("SET", 1, [
      ...store(arg(0), local(0)),
      ...store([RefOf, ...arg(0)], local(1)),
      ...store(str("xyz"), local(1)),
      ...ret(local(0)),
    ]),
    ...method("ARG", 0, ret([...path("SET"), ...str("abc")])),
    // In a package a method names (a store would copy it), its element
    // stored into through a reference to it.
    ...method("PKG", 0, [
      ...name("PKG0", pkgOf(str("abc"))),
      ...store([DerefOf, Index, ...path("PKG0"), ...int(0), ...NONE], local(2)),
      ...store([Index, ...path("PKG0"), ...int(0), ...NONE], local(1)),
      ...store(str("xyz"), local(1)),
      ...ret(local(2)),
    ]),
    // A Name a method makes, stored into.
    ...method("NAM", 0, [
      ...name("STR0", str("abc")),
      ...store(path("STR0"), local(0)),
      ...store(str("xyz"), path("STR0")),
      ...ret(local(0)),
    ]),
  ]);
  const want = { IDX: 0x61n, ARG: "abc", PKG: "abc", NAM: "abc" };
  for (const [f, v] of Object.entries(want)) {
    for (let i = 0; i < 2; i++) {
      assert.equal(plain(evaluate(m.aml, `\\${f}`)), v, `${f}, run ${i + 1}`);
    }
  }
});

test("ToBuffer of a Buffer is a copy; of a String or an Integer, its bytes", () => {
  const decls = [...name("BUF0", buf([1, 2, 3]))];
  // Index (ToBuffer (BUF0), 0) = 9: written into what ToBuffer gave (not
  // stored anywhere, so not copied by a store).
  const body = [
    ...store(int(9), [
      Index,
      ...op(ToBuffer, path("BUF0"), NONE),
      ...int(0),
      ...NONE,
    ]),
    ...ret(path("BUF0")),
  ];
  assert.deepEqual(value(body, { decls }), [1, 2, 3]);
  assert.deepEqual(value(ret(op(ToBuffer, str("AB"), NONE))), [0x41, 0x42, 0]);
  assert.deepEqual(
    value(ret(op(ToBuffer, int(0x0102), NONE))),
    [2, 1, 0, 0, 0, 0, 0, 0],
  );
});

test("what an operator gives is shared by none of the places it's stored to", () => {
  // Local0 = Concatenate (BUF0, BUF0, Local1): Local0 and Local1 both get
  // it, and writing one leaves the other as it was.
  const decls = [...name("BUF0", buf([1, 2]))];
  const both = (op) => [
    ...store(op, local(0)),
    ...store(int(9), [Index, ...local(0), ...int(0), ...NONE]),
    ...ret([Concatenate, ...local(0), ...local(1), ...NONE]),
  ];
  assert.deepEqual(
    value(both([Concatenate, ...path("BUF0"), ...path("BUF0"), ...local(1)]), {
      decls,
    }),
    [9, 2, 1, 2, 1, 2, 1, 2],
  );
  assert.deepEqual(
    value(both([Mid, ...path("BUF0"), ...int(0), ...int(2), ...local(1)]), {
      decls,
    }),
    [9, 2, 1, 2],
  );
  assert.deepEqual(
    value(both([ToBuffer, ...path("BUF0"), ...local(1)]), { decls }),
    [9, 2, 1, 2],
  );
  // A package stored twice.
  const pkg = [
    ...store(pkgOf(int(1)), local(1)),
    ...store(local(1), local(0)),
    ...store(int(9), [Index, ...local(0), ...int(0), ...NONE]),
    ...ret([DerefOf, Index, ...local(1), ...int(0), ...NONE]),
  ];
  assert.equal(value(pkg), 1n);
});

test("DerefOf (Index ()) and Store into Index (), with Index's target and without", () => {
  const decls = [
    ...name("BUF0", buf([1, 2, 3])),
    ...name("PKG0", pkgOf(int(7), str("s"))),
  ];
  const at = (x, i, t = NONE) => [Index, ...x, ...int(i), ...t];
  // An Integer's low byte, bit 7 too.
  assert.deepEqual(
    value([...store(int(0x1a5), at(path("BUF0"), 1)), ...ret(path("BUF0"))], {
      decls,
    }),
    [1, 0xa5, 3],
  );
  // A String's last character (not an Integer: by the reference).
  assert.deepEqual(
    value([...store(str("xy"), at(path("BUF0"), 0)), ...ret(path("BUF0"))], {
      decls,
    }),
    [0x79, 2, 3],
  );
  // Index's target gets the reference, both ways, and the store or read
  // is done too.
  assert.deepEqual(
    value(
      [
        ...store(int(9), at(path("BUF0"), 2, local(1))),
        ...store(int(8), local(1)),
        ...ret([
          Concatenate,
          ...path("BUF0"),
          ...[DerefOf, ...at(path("BUF0"), 0, local(2))],
          ...NONE,
        ]),
      ],
      { decls },
    ),
    [1, 2, 8, 1, 0, 0, 0, 0, 0, 0, 0],
  );
  assert.equal(
    value(
      [
        ...store([DerefOf, ...at(path("PKG0"), 0, local(2))], local(0)),
        ...ret([DerefOf, ...local(2)]),
      ],
      {
        decls,
      },
    ),
    7n,
  );
  assert.equal(value(ret([DerefOf, ...at(path("PKG0"), 1)]), { decls }), "s");
  // Past the end: as Index fails.
  failure(ret([DerefOf, ...at(path("BUF0"), 3)]), { decls });
  failure(store(int(0), at(path("BUF0"), 3)), { decls });
});

test("an operator's result stored to Index (), with Index's target and without", () => {
  const decls = [...name("BUF0", buf([1, 2, 3]))];
  const at = (i, t = NONE) => [Index, ...path("BUF0"), ...int(i), ...t];
  // XOr (0x100, 0xA5, BUF0[0]); Add (1, 1, Index (BUF0, 1, Local1));
  // a Buffer's last byte to BUF0[2]; then 7 through Local1.
  const body = [
    ...op(XOr, int(0x100), int(0xa5), at(0)),
    ...op(Add, int(1), int(1), at(1, local(1))),
    ...op(ToBuffer, str("xy"), at(2)),
    ...ret(path("BUF0")),
  ];
  assert.deepEqual(value(body, { decls }), [0xa5, 2, 0]);
  const through = [
    ...op(Add, int(1), int(1), at(1, local(1))),
    ...store(int(7), local(1)),
    ...ret(path("BUF0")),
  ];
  assert.deepEqual(value(through, { decls }), [1, 7, 3]);
});

test("a statement that fails while loading is skipped, and only it, as ACPICA does", () => {
  // CreateDWordField (BUF0, 4, FLD0): past the end of a 2-byte buffer.
  const bad = [0x8a, ...path("BUF0"), ...int(4), ...path("FLD0")];
  const body = [
    ...name("BUF0", buf([0, 0])),
    ...device("DEV0", [...bad, ...name("BAR0", int(2))]),
    ...iff(int(1), [...bad, ...name("BAR1", int(3))]),
    ...name("BAR2", int(4)),
  ];
  const m = mockHost(true);
  const aml = new Interpreter(m.host);
  // The table loads: what failed was skipped.
  assert.equal(aml.load(table("DSDT", 2, body)), true);
  assert.equal(aml.loadErrors, 2, m.log.join("\n"));
  assert.equal(aml.find("\\FLD0"), null);
  assert.equal(aml.find("\\DEV0.FLD0"), null);
  assert.equal(plain(evaluate(aml, "\\DEV0.BAR0")), 2n);
  assert.equal(plain(evaluate(aml, "\\BAR1")), 3n);
  assert.equal(plain(evaluate(aml, "\\BAR2")), 4n);
});

test("a Load, LoadTable or Unload that fails while loading is skipped, and only it", () => {
  const body = [
    ...name("TINY", buf([1, 2, 3])),
    // Load (TINY, Local0): a buffer too small for a table.
    ...device("DEV0", [
      ...Load,
      ...path("TINY"),
      ...local(0),
      ...name("BAR0", int(2)),
    ]),
    // LoadTable (1, "", "", "", "", 0): its signature isn't a string.
    ...device("DEV1", [
      ...[0x5b, 0x1f],
      ...int(1),
      ...str(""),
      ...str(""),
      ...str(""),
      ...str(""),
      ...int(0),
      ...name("BAR1", int(3)),
    ]),
    // Return (1/0) at the top level: Divide (1, 0) fails.
    ...[0xa4, 0x78, ...int(1), ...int(0), ...NONE, ...NONE],
    ...name("BAR2", int(4)),
  ];
  const m = mockHost(true);
  const aml = new Interpreter(m.host);
  assert.equal(aml.load(table("DSDT", 2, body)), true, m.log.join("\n"));
  assert.equal(aml.loadErrors, 3, m.log.join("\n"));
  assert.equal(plain(evaluate(aml, "\\DEV0.BAR0")), 2n);
  assert.equal(plain(evaluate(aml, "\\DEV1.BAR1")), 3n);
  assert.equal(plain(evaluate(aml, "\\BAR2")), 4n);
});

test("a load error where the statement's end can't be found skips the rest of its scope, and fails the load", () => {
  // 0x02 is no opcode: where what it starts ends isn't known.
  const body = [
    ...device("DEV0", [0x02, ...name("BAR0", int(2))]),
    ...name("BAR1", int(3)),
  ];
  const m = mockHost(true);
  const aml = new Interpreter(m.host);
  assert.equal(aml.load(table("DSDT", 2, body)), false);
  assert.equal(aml.loadErrors, 1, m.log.join("\n"));
  assert.equal(aml.find("\\DEV0.BAR0"), null);
  assert.equal(plain(evaluate(aml, "\\BAR1")), 3n);
});

test("a table that loads itself stops where calls nested too deep would", () => {
  // An SSDT whose top level is Load (\TBL0): itself, each time.
  const self = tableBytes("SSDT", 2, [...Load, ...path("\\TBL0"), ...NONE]);
  const m = loadedWith([
    ...name("TBL0", buf([...self])),
    ...method("MAIN", 0, [
      ...Load,
      ...path("TBL0"),
      ...local(0),
      ...ret(local(0)),
    ]),
  ]);
  // The deepest fails; those above it go on (a load error skips only the
  // statement it's in), as the outermost does.
  assert.notEqual(evaluate(m.aml, "\\MAIN"), null, m.log.join("\n"));
  assert.ok(
    m.log.some((l) => l.includes("tables loaded nested too deep")),
    m.log.at(-1),
  );
  assert.ok(!m.log.some((l) => l.includes("call stack")), "the stack ran out");
});

test("a Buffer, Package or Concatenate past 16 MiB fails, as AML", () => {
  const big = (n) => [0x11, ...pkg([...int(n)])];
  const varPackage = (n) => [0x13, ...pkg([...int(n)])];
  assert.match(
    failure(ret(big(0xffffffffffffffffn))),
    /a Buffer of .*, past the most/,
  );
  assert.match(
    failure(ret(big(0x1000001))),
    /a Buffer of 16777217, past the most/,
  );
  assert.match(
    failure(ret(varPackage(0x1000001))),
    /a Package of 16777217, past the most/,
  );
  // The most is allowed.
  assert.equal(
    value([...store(big(0x1000000), local(0)), ...ret([0x87, ...local(0)])]),
    16777216n,
  );
  assert.match(
    failure([
      ...store(big(0x800001), local(0)),
      ...ret([Concatenate, ...local(0), ...local(0), ...NONE]),
    ]),
    /a Buffer of 16777218, past the most/,
  );
});
