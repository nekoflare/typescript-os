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

/** A string's bytes and its NUL. */
const cstr = (s) => [...Array.from(s, (c) => c.charCodeAt(0)), 0];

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

test("a head's operand left alone first in its block is its call's argument", () => {
  const aml = new Interpreter(mockHost(true));
  // If (LEqual (UNKN (Local0), 5)) { Return (One) }
  const ssdt = tableBytes("SSDT", 2, [
    ...method("USE3", 0, [
      ...iff([LEQUAL, ...path("UNKN"), ...local(0), ...int(5)], ret(int(1))),
    ]),
  ]);
  const lines = body(disassemble(ssdt, { aml }));
  assert.ok(
    lines.includes("If (LEqual (UNKN (Local0), 0x05))"),
    lines.join("\n"),
  );
  assert.ok(!lines.includes("0x05"), lines.join("\n"));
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

test("a Buffer that's a resource template is written as one, if iasl would compile it to the same bytes", () => {
  // iasl's bytes for an I2cSerialBusV2, a GpioInt, an Interrupt and a QWordMemory.
  // prettier-ignore
  const template = [
    0x8e, 0x19, 0x00, 0x02, 0x00, 0x01, 0x02, 0x00, 0x00, 0x01, 0x06, 0x00,
    0x80, 0x1a, 0x06, 0x00, 0x15, 0x00, ...cstr("\\_SB.I2C1"),
    0x8c, 0x20, 0x00, 0x01, 0x00, 0x01, 0x00, 0x12, 0x00, 0x01, 0x00, 0x00,
    0x00, 0x00, 0x17, 0x00, 0x00, 0x19, 0x00, 0x23, 0x00, 0x00, 0x00, 0x12,
    0x00, ...cstr("\\_SB.GPI0"),
    0x89, 0x06, 0x00, 0x09, 0x01, 0x14, 0x00, 0x00, 0x00,
    0x8a, 0x2b, 0x00, 0x00, 0x0c, 0x03, ...new Array(8).fill(0),
    0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00,
    0xff, 0xff, 0xff, 0xff, 0x01, 0x00, 0x00, 0x00, ...new Array(8).fill(0),
    0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00,
    0x79, 0x00,
  ];
  const asl = disassemble(
    tableBytes("SSDT", 2, [...name("RT3_", buf(template))]),
  );
  assert.deepEqual(body(asl), [
    "Name (RT3_, ResourceTemplate ()",
    "{",
    'I2cSerialBusV2 (0x0015, ControllerInitiated, 0x00061A80, AddressingMode7Bit, "\\\\_SB.I2C1", 0x00, ResourceConsumer, , Exclusive, )',
    'GpioInt (Level, ActiveLow, ExclusiveAndWake, PullUp, 0x0000, "\\\\_SB.GPI0", 0x00, ResourceConsumer, , )',
    "{0x0012}",
    "Interrupt (ResourceConsumer, Level, ActiveHigh, Shared, , , )",
    "{0x00000014}",
    "QWordMemory (ResourceProducer, PosDecode, MinFixed, MaxFixed, Cacheable, ReadWrite, 0x0000000000000000, 0x0000000100000000, 0x00000001FFFFFFFF, 0x0000000000000000, 0x0000000100000000, , , , AddressRangeMemory, TypeStatic)",
    "})",
  ]);
  // A reserved bit set (IO's information byte), an end tag's checksum
  // that isn't zero, a GpioInt's pull configuration of 0x04 to 0x7F: iasl
  // couldn't make them, so they stay Buffers.
  const io = [0x47, 0x03, 0x60, 0x00, 0x60, 0x00, 0x01, 0x01];
  const gpioInt = template.slice(28, 63);
  for (const b of [
    [...gpioInt.slice(0, 9), 0x10, ...gpioInt.slice(10), 0x79, 0x00],
    [...io, 0x79, 0x00],
    [0x47, 0x01, 0x60, 0x00, 0x60, 0x00, 0x01, 0x01, 0x79, 0x12],
  ]) {
    const lines = body(
      disassemble(tableBytes("SSDT", 2, [...name("RT4_", buf(b))])),
    );
    assert.ok(lines[0].startsWith("Name (RT4_, Buffer ("), lines[0]);
  }
});

test("pin, ClockInput and CSI-2 descriptors are written as their macros", () => {
  // iasl's bytes for PinFunction, PinConfig, PinGroup, PinGroupFunction and
  // PinGroupConfig (each without and with vendor data), ClockInput (with a
  // source and without) and Csi2Bus.
  // prettier-ignore
  const template = [
    0x8d, 0x1d, 0x00, 0x01, 0x00, 0x00, 0x01, 0x34, 0x12, 0x12, 0x00, 0x00, 0x16, 0x00, 0x20, 0x00, 0x00, 0x00, 0x02, 0x00, 0x03, 0x00, 0x5c, 0x5f, 0x53, 0x42, 0x2e, 0x47, 0x50, 0x49, 0x30, 0x00,
    0x8d, 0x1d, 0x00, 0x01, 0x01, 0x00, 0x00, 0x05, 0x00, 0x12, 0x00, 0x01, 0x14, 0x00, 0x1e, 0x00, 0x02, 0x00, 0x10, 0x00, 0x5c, 0x5f, 0x53, 0x42, 0x2e, 0x47, 0x50, 0x49, 0x30, 0x00, 0xaa, 0xbb,
    0x8f, 0x1f, 0x00, 0x01, 0x02, 0x00, 0x01, 0x10, 0x27, 0x00, 0x00, 0x14, 0x00, 0x00, 0x18, 0x00, 0x22, 0x00, 0x00, 0x00, 0x02, 0x00, 0x03, 0x00, 0x5c, 0x5f, 0x53, 0x42, 0x2e, 0x47, 0x50, 0x49, 0x30, 0x00,
    0x8f, 0x1e, 0x00, 0x01, 0x01, 0x00, 0x80, 0x78, 0x56, 0x34, 0x12, 0x14, 0x00, 0x00, 0x16, 0x00, 0x20, 0x00, 0x01, 0x00, 0x07, 0x00, 0x5c, 0x5f, 0x53, 0x42, 0x2e, 0x47, 0x50, 0x49, 0x30, 0x00, 0x01,
    0x90, 0x16, 0x00, 0x01, 0x00, 0x00, 0x0e, 0x00, 0x12, 0x00, 0x19, 0x00, 0x00, 0x00, 0x02, 0x00, 0x03, 0x00, 0x67, 0x72, 0x6f, 0x75, 0x70, 0x31, 0x00,
    0x90, 0x12, 0x00, 0x01, 0x00, 0x00, 0x0e, 0x00, 0x10, 0x00, 0x13, 0x00, 0x02, 0x00, 0x09, 0x00, 0x67, 0x32, 0x00, 0x10, 0x20,
    0x91, 0x1f, 0x00, 0x01, 0x02, 0x00, 0x04, 0x00, 0x00, 0x11, 0x00, 0x1b, 0x00, 0x22, 0x00, 0x00, 0x00, 0x5c, 0x5f, 0x53, 0x42, 0x2e, 0x47, 0x50, 0x49, 0x30, 0x00, 0x67, 0x72, 0x6f, 0x75, 0x70, 0x31, 0x00,
    0x91, 0x1c, 0x00, 0x01, 0x03, 0x00, 0x06, 0x00, 0x02, 0x11, 0x00, 0x1b, 0x00, 0x1e, 0x00, 0x01, 0x00, 0x5c, 0x5f, 0x53, 0x42, 0x2e, 0x47, 0x50, 0x49, 0x30, 0x00, 0x67, 0x32, 0x00, 0xcc,
    0x92, 0x22, 0x00, 0x01, 0x02, 0x00, 0x0b, 0x01, 0x00, 0x00, 0x00, 0x00, 0x14, 0x00, 0x1e, 0x00, 0x25, 0x00, 0x00, 0x00, 0x5c, 0x5f, 0x53, 0x42, 0x2e, 0x47, 0x50, 0x49, 0x30, 0x00, 0x67, 0x72, 0x6f, 0x75, 0x70, 0x31, 0x00,
    0x92, 0x20, 0x00, 0x01, 0x03, 0x00, 0x05, 0x00, 0x10, 0x00, 0x00, 0x00, 0x14, 0x00, 0x1e, 0x00, 0x21, 0x00, 0x02, 0x00, 0x5c, 0x5f, 0x53, 0x42, 0x2e, 0x47, 0x50, 0x49, 0x30, 0x00, 0x67, 0x32, 0x00, 0xdd, 0xee,
    0x93, 0x14, 0x00, 0x01, 0x00, 0x00, 0x01, 0x00, 0x80, 0x96, 0x98, 0x00, 0x00, 0x5c, 0x5f, 0x53, 0x42, 0x2e, 0x47, 0x50, 0x49, 0x30, 0x00,
    0x93, 0x0a, 0x00, 0x01, 0x05, 0x00, 0x03, 0x00, 0x32, 0x00, 0x00, 0x00, 0x00,
    0x8e, 0x13, 0x00, 0x01, 0x00, 0x04, 0x02, 0x09, 0x00, 0x01, 0x00, 0x00, 0x5c, 0x5f, 0x53, 0x42, 0x2e, 0x47, 0x50, 0x49, 0x30, 0x00,
    0x8e, 0x15, 0x00, 0x01, 0x00, 0x04, 0x01, 0x17, 0x00, 0x01, 0x02, 0x00, 0x01, 0x02, 0x5c, 0x5f, 0x53, 0x42, 0x2e, 0x47, 0x50, 0x49, 0x30, 0x00,
    0x79, 0x00,
  ];
  const asl = disassemble(
    tableBytes("SSDT", 2, [...name("RT5_", buf(template))]),
  );
  assert.deepEqual(body(asl), [
    "Name (RT5_, ResourceTemplate ()",
    "{",
    'PinFunction (Exclusive, PullUp, 0x1234, "\\\\_SB.GPI0", 0x00, ResourceConsumer, , )',
    "{0x0002, 0x0003}",
    'PinFunction (Shared, PullDefault, 0x0005, "\\\\_SB.GPI0", 0x01, ResourceConsumer, , RawDataBuffer (0x02) {0xAA, 0xBB})',
    "{0x0010}",
    'PinConfig (Exclusive, 0x01, 0x00002710, "\\\\_SB.GPI0", 0x00, ResourceConsumer, , )',
    "{0x0002, 0x0003}",
    'PinConfig (Shared, 0x80, 0x12345678, "\\\\_SB.GPI0", 0x00, ResourceProducer, , RawDataBuffer (0x01) {0x01})',
    "{0x0007}",
    'PinGroup ("group1", ResourceProducer, , )',
    "{0x0002, 0x0003}",
    'PinGroup ("g2", ResourceProducer, , RawDataBuffer (0x02) {0x10, 0x20})',
    "{0x0009}",
    'PinGroupFunction (Exclusive, 0x0004, "\\\\_SB.GPI0", 0x00, "group1", ResourceConsumer, , )',
    'PinGroupFunction (Shared, 0x0006, "\\\\_SB.GPI0", 0x02, "g2", ResourceConsumer, , RawDataBuffer (0x01) {0xCC})',
    'PinGroupConfig (Exclusive, 0x0B, 0x00000001, "\\\\_SB.GPI0", 0x00, "group1", ResourceConsumer, , )',
    'PinGroupConfig (Shared, 0x05, 0x00001000, "\\\\_SB.GPI0", 0x00, "g2", ResourceConsumer, , RawDataBuffer (0x02) {0xDD, 0xEE})',
    'ClockInput (0x00989680, 0x0001, Hz, Fixed, "\\\\_SB.GPI0", 0x00)',
    "ClockInput (0x00000032, 0x0003, MHz, Variable, )",
    'Csi2Bus (ControllerInitiated, 0x01, 0x02, "\\\\_SB.GPI0", 0x00, ResourceConsumer, , )',
    'Csi2Bus (DeviceInitiated, 0x03, 0x05, "\\\\_SB.GPI0", 0x00, ResourceProducer, , RawDataBuffer (0x02) {0x01, 0x02})',
    "})",
  ]);
  // What iasl doesn't make stays a Buffer: a PinFunction's flags with a
  // bit it doesn't set, or a pull configuration of 0x04 to 0x7F; a
  // PinConfig's type of 0x0E to 0x7F; a ClockInput's source index without
  // a source; a resource source with a byte past ASCII.
  const pinFunction = template.slice(0, 32);
  const pinConfig = template.slice(64, 98);
  const at = (d, i, v) => [...d.slice(0, i), v, ...d.slice(i + 1), 0x79, 0x00];
  for (const b of [
    at(pinFunction, 4, 0x02),
    at(pinFunction, 6, 0x10),
    at(pinFunction, 24, 0xc1),
    at(pinConfig, 6, 0x20),
    [
      0x93, 0x0a, 0x00, 0x01, 0x05, 0x00, 0x03, 0x00, 0x32, 0x00, 0x00, 0x00,
      0x07, 0x79, 0x00,
    ],
  ]) {
    const lines = body(
      disassemble(tableBytes("SSDT", 2, [...name("RT6_", buf(b))])),
    );
    assert.ok(lines[0].startsWith("Name (RT6_, Buffer ("), lines[0]);
  }
});

test("a field's Connection that's one descriptor is its macro", () => {
  // iasl's bytes for GpioIo (Exclusive, PullDefault, 0, 0, IoRestrictionNone, "\\_SB.GPI0", 0, ResourceConsumer, , ) {3}
  // prettier-ignore
  const gpioIo = [
    0x8c, 0x20, 0x00, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x17, 0x00, 0x00, 0x19, 0x00, 0x23, 0x00, 0x00, 0x00, 0x03,
    0x00, ...cstr("\\_SB.GPI0"),
  ];
  const lines = body(
    disassemble(
      tableBytes("SSDT", 2, [
        ...opRegion("GSB0", 0x09, int(0), int(0x100)),
        ...field("GSB0", 0x05, [
          [0x02, ...buf(gpioIo)],
          ["FLD3", 8],
        ]),
      ]),
    ),
  );
  assert.ok(
    lines.includes(
      'Connection (GpioIo (Exclusive, PullDefault, 0x0000, 0x0000, IoRestrictionNone, "\\\\_SB.GPI0", 0x00, ResourceConsumer, , ) {0x0003}),',
    ),
    lines.join("\n"),
  );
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
