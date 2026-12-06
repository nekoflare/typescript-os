// disassemble(): AML to ASL, against definition blocks assembled here. The
// corpus's tables are checked by compiling what it gives with iasl and
// comparing the bytes (not here: iasl isn't a dependency).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Interpreter, disassemble } from "../dist/index.js";
import {
  BYTE_ACC,
  SYSTEM_IO,
  arg,
  buf,
  device,
  field,
  iff,
  int,
  local,
  method,
  mockHost,
  name,
  op,
  opRegion,
  path,
  pkgLength,
  pkgOf,
  ret,
  scope,
  store,
  str,
  table,
  tableBytes,
} from "./aml.js";

const ADD = 0x72;
const LEQUAL = 0x93;
const LNOT = 0x92;

/** The block's lines inside DefinitionBlock's braces, trimmed. */
const body = (asl) =>
  asl
    .trim()
    .split("\n")
    .slice(2, -1)
    .map((l) => l.trim());

test("a definition block's header, and what it declares", () => {
  const asl = disassemble(
    tableBytes("SSDT", 2, [
      ...name("NUM0", int(0x1234)),
      ...name("STR0", str('a"\\\x01')),
      ...name("PKG0", pkgOf(int(1), path("\\NUM0"), str("x"))),
      ...name("BUF0", buf([1, 2])),
      ...opRegion("REG0", SYSTEM_IO, int(0x80), int(2)),
      ...field("REG0", BYTE_ACC, [
        ["FLD0", 8],
        [0x00, ...pkgLength(4)],
        ["FLD1", 4],
      ]),
      ...device("DEV0", [...name("_HID", str("ACPI0001"))]),
    ]),
  );
  assert.equal(
    asl.split("\n")[0],
    'DefinitionBlock ("", "SSDT", 2, "JSOS  ", "TEST    ", 0x00000000)',
  );
  assert.deepEqual(body(asl), [
    "Name (NUM0, 0x1234)",
    'Name (STR0, "a\\"\\\\\\x01")',
    // A name in a package is a reference, not a call.
    'Name (PKG0, Package (0x03) {One, \\NUM0, "x"})',
    "Name (BUF0, Buffer (0x02) {0x01, 0x02})",
    "OperationRegion (REG0, SystemIO, 0x80, 0x02)",
    "Field (REG0, ByteAcc, NoLock, Preserve)",
    "{",
    "FLD0, 8,",
    ", 4,",
    "FLD1, 4",
    "}",
    "Device (DEV0)",
    "{",
    'Name (_HID, "ACPI0001")',
    "}",
  ]);
});

test("a method's calls take as many arguments as it does, defined before or after", () => {
  const asl = disassemble(
    tableBytes("DSDT", 2, [
      ...method("CALR", 0, [
        // FOO (Local0, 3) + Arg-less BAR, into Local1
        ...store(
          op(ADD, [...path("FOO_"), ...local(0), ...int(3)], path("BAR_"), [0]),
          local(1),
        ),
        ...ret(local(1)),
      ]),
      ...method("FOO_", 2, ret(op(ADD, arg(0), arg(1), [0]))),
      ...method("BAR_", 0, ret(int(1))),
      // LNot (LEqual ()) is LNotEqual
      ...iff([LNOT, LEQUAL, ...local(0), ...int(1)], []),
    ]),
  );
  const lines = body(asl);
  assert.ok(
    lines.includes("Store (Add (FOO_ (Local0, 0x03), BAR_ ()), Local1)"),
    asl,
  );
  assert.ok(lines.includes("If (LNotEqual (Local0, One))"), asl);
});

test("an interpreter's namespace says how many arguments another table's methods take", () => {
  const host = mockHost(true);
  const aml = new Interpreter(host);
  aml.load(table("DSDT", 2, [...method("EXT0", 1, ret(arg(0)))]));
  const ssdt = tableBytes("SSDT", 2, [
    ...method("USE0", 0, [...path("\\EXT0"), ...int(5), ...ret(local(0))]),
  ]);
  assert.ok(body(disassemble(ssdt, { aml })).includes("\\EXT0 (0x05)"));
  // Without it, the call takes nothing, and 0x05 is a statement of its own.
  assert.deepEqual(body(disassemble(ssdt)).slice(2, 4), ["\\EXT0 ()", "0x05"]);
});

test("what the table declares comes before a nearer method of another table's", () => {
  const aml = new Interpreter(mockHost(true));
  aml.load(
    table("DSDT", 2, [
      ...scope("\\_SB_", [
        ...device("DEV1", [...method("FOO_", 1, ret(arg(0)))]),
      ]),
    ]),
  );
  const ssdt = tableBytes("SSDT", 2, [
    // External (\_SB.FOO_, MethodObj), of two arguments
    0x15,
    ...path("\\_SB_.FOO_"),
    0x08,
    0x02,
    ...scope("\\_SB_.DEV1", [
      ...method("USE2", 0, [...path("FOO_"), ...int(1), ...int(2)]),
    ]),
  ]);
  const lines = body(disassemble(ssdt, { aml }));
  assert.ok(lines.includes("FOO_ (One, 0x02)"), lines.join("\n"));
});

test("a call of a method found nowhere takes the operands left alone after it", () => {
  const aml = new Interpreter(mockHost(true));
  const ssdt = tableBytes("SSDT", 2, [
    ...method("USE0", 1, [
      // MDBG isn't anywhere: CondRefOf guards it, as firmware's debug calls are.
      ...iff(
        [0x5b, 0x12, ...path("MDBG"), 0x00],
        [0xa4, ...path("MDBG"), ...arg(0)],
      ),
      ...path("MDBG"),
      ...str("x"),
    ]),
  ]);
  const lines = body(disassemble(ssdt, { aml }));
  assert.ok(lines.includes("Return (MDBG (Arg0))"), lines.join("\n"));
  // The count guessed is the name's other calls' too.
  assert.ok(lines.includes('MDBG ("x")'), lines.join("\n"));
});

test("a name that isn't a method, alone after a call of a method found nowhere, is its argument", () => {
  const aml = new Interpreter(mockHost(true));
  const ssdt = tableBytes("SSDT", 2, [
    ...name("NUM1", int(7)),
    ...method("USE1", 0, [...path("XDBG"), ...path("NUM1"), ...int(2)]),
  ]);
  const lines = body(disassemble(ssdt, { aml }));
  assert.ok(lines.includes("XDBG (NUM1, 0x02)"), lines.join("\n"));
});

test("_OSI is a method of one argument, and an access attribute that isn't SMBus's is a byte", () => {
  const asl = disassemble(
    tableBytes("SSDT", 2, [
      ...method("OSI0", 0, [
        ...iff([...path("\\_OSI"), ...str("Windows 2009")], ret(int(1))),
      ]),
      ...opRegion("REG1", SYSTEM_IO, int(0x80), int(2)),
      ...field("REG1", BYTE_ACC, [
        [0x01, 0x05, 0x01],
        ["FLD2", 8],
      ]),
    ]),
  );
  const lines = body(asl);
  assert.ok(lines.includes('If (\\_OSI ("Windows 2009"))'), asl);
  assert.ok(lines.includes("AccessAs (BufferAcc, 0x01),"), asl);
});

test("iasl's If (Zero) of Externals is left for iasl to make again", () => {
  const external = [0x15, ...path("\\EXT1"), 0x08, 0x01];
  const lines = body(
    disassemble(
      tableBytes("SSDT", 2, [
        ...iff([0x00], external),
        // One with anything else in it stays.
        ...iff([0x00], [...external, ...name("NUM2", int(2))]),
      ]),
    ),
  );
  assert.equal(lines[0], "External (\\EXT1, MethodObj)    // 1 Arguments");
  assert.equal(lines[1], "If (Zero)");
});

test("what can't be parsed is a comment of its bytes, and the rest of its block is skipped", () => {
  const asl = disassemble(
    tableBytes("SSDT", 2, [
      ...scope("\\_SB_", [0x5b, 0xee, 0x01]),
      ...name("AFTR", int(1)),
    ]),
  );
  const lines = body(asl);
  assert.ok(
    lines.some((l) => l.startsWith("/* no term starts with 0x5B 0xEE")),
    asl,
  );
  assert.ok(lines.includes("/* 0x5B 0xEE 0x01 */"), asl);
  assert.ok(lines.includes("Name (AFTR, One)"), asl);
  assert.throws(() => disassemble(new Uint8Array(10)), RangeError);
});
