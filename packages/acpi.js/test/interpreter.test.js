// The interpreter on the host, against a DSDT assembled here and a host
// that records what's done to the hardware.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUFFER,
  INTEGER,
  Interpreter,
  PACKAGE,
  REGION,
  decodeResources,
  describe,
  deviceStatus,
  evaluate,
  hardwareId,
  initialize,
  integer,
  sleepType,
  u64ToNumber,
} from "../dist/index.js";

const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
// A package: its PkgLength (one or two bytes) counts itself.
function pkg(body) {
  const n = body.length + 1;
  if (n < 0x40) return [n, ...body];
  const m = body.length + 2;
  return [0x40 | (m & 0x0f), m >> 4, ...body];
}
const method = (name, args, body) => [
  0x14,
  ...pkg([...ascii(name), args, ...body]),
];
const name = (n, value) => [0x08, ...ascii(n), ...value];

function table(signature, revision, body) {
  const b = new Uint8Array(36 + body.length);
  b.set(ascii(signature), 0);
  new DataView(b.buffer).setUint32(4, b.length, true);
  b[8] = revision;
  b.set(ascii("JSOS  "), 10);
  b.set(ascii("TEST    "), 16);
  b.set(body, 36);
  let sum = 0;
  for (const x of b) sum += x;
  b[9] = (256 - (sum & 0xff)) & 0xff;
  return {
    signature,
    oemId: "JSOS  ",
    oemTableId: "TEST    ",
    address: 0,
    bytes: b,
  };
}

// OperationRegion (name, space, offset, length): the offset and length as
// their encodings (a BytePrefix and a byte, a WordPrefix and a word, ...).
const opRegion = (n, space, offset, length) => [
  ...[0x5b, 0x80],
  ...ascii(n),
  space,
  ...offset,
  ...length,
];
// Field (region, flags) { name, bits; ... }, each field's bits under 0x40.
const field = (region, flags, fields) => [
  ...[0x5b, 0x81],
  ...pkg([
    ...ascii(region),
    flags,
    ...fields.flatMap(([n, bits]) => [...ascii(n), bits]),
  ]),
];
const device = (n, body) => [0x5b, 0x82, ...pkg([...ascii(n), ...body])];
const scope = (path, body) => [0x10, ...pkg([...path, ...body])];
const SYSTEM_MEMORY = 0x00;
const SYSTEM_IO = 0x01;
const BYTE_ACC = 0x01;
const DWORD_ACC = 0x03;

const DSDT = table("DSDT", 2, [
  ...name("_S5_", [0x12, ...pkg([0x02, 0x0a, 0x05, 0x0a, 0x07])]),
  ...name("INIT", [0x00]),
  // Method (FOO, 1) { Return (Arg0 + 1) }
  ...method("FOO_", 1, [0xa4, 0x72, 0x68, 0x01, 0x00]),
  // OperationRegion (REG0, SystemMemory, 0x1000, 4)
  // Field (REG0, DWordAcc, NoLock, Preserve) { FLD0, 32 }
  ...opRegion("REG0", SYSTEM_MEMORY, [0x0b, 0x00, 0x10], [0x0a, 0x04]),
  ...field("REG0", DWORD_ACC, [["FLD0", 32]]),
  ...method("RDF_", 0, [0xa4, ...ascii("FLD0")]),
  ...method("WRF_", 1, [0x70, 0x68, ...ascii("FLD0")]),
  // OperationRegion (PRT0, SystemIO, 0x80, 1)
  // Field (PRT0, ByteAcc, NoLock, Preserve) { P80, 8 }
  ...opRegion("PRT0", SYSTEM_IO, [0x0a, 0x80], [0x0a, 0x01]),
  ...field("PRT0", BYTE_ACC, [["P80_", 8]]),
  ...method("POST", 1, [0x70, 0x68, ...ascii("P80_")]),
  ...scope(
    [0x5c, ...ascii("_SB_")],
    [
      // Device (DEV0) {
      //   Name (_HID, EisaId ("PNP0A03"))
      //   Name (_CRS, ResourceTemplate () { IO (Decode16, 0x60, 0x60, 1, 1) })
      //   Method (_INI) { INIT = 1 }
      // }
      ...device("DEV0", [
        ...name("_HID", [0x0c, 0x41, 0xd0, 0x0a, 0x03]),
        ...name("_CRS", [
          0x11,
          ...pkg([
            ...[0x0a, 0x0a],
            ...[0x47, 0x01, 0x60, 0x00, 0x60, 0x00, 0x01, 0x01],
            ...[0x79, 0x00],
          ]),
        ]),
        ...method("_INI", 0, [0x70, 0x01, ...ascii("INIT")]),
      ]),
      // Device (DEV1) { Name (_STA, 0); Method (_INI) { INIT = 2 } }: not
      // present, so not initialised.
      ...device("DEV1", [
        ...name("_STA", [0x00]),
        ...method("_INI", 0, [0x70, 0x0a, 0x02, ...ascii("INIT")]),
      ]),
    ],
  ),
]);

function mockHost(withIo) {
  const memory = new Map();
  const log = [];
  const accesses = [];
  const host = {
    now: () => 0,
    log: (m) => log.push(m),
    readMemory: (a, w) => {
      accesses.push(["read", a, w]);
      return memory.get(a) ?? 0;
    },
    writeMemory: (a, w, v) => {
      accesses.push(["write", a, w, v]);
      memory.set(a, v);
    },
  };
  if (withIo) {
    host.readIo = (p, w) => 0;
    host.writeIo = (p, w, v) => accesses.push(["out", p, w, v]);
  }
  return { host, memory, log, accesses };
}

function loaded(withIo = true) {
  const m = mockHost(withIo);
  const aml = new Interpreter(m.host);
  aml.load(DSDT);
  return { aml, ...m };
}

test("loads a table and calls methods", () => {
  const { aml, log } = loaded();
  assert.equal(aml.loadErrors, 0, log.join("\n"));
  assert.equal(aml.wide, true);
  const v = evaluate(aml, "\\FOO", [integer(41)]);
  assert.equal(v.type, INTEGER);
  assert.equal(u64ToNumber(v.v), 42);
  assert.equal(evaluate(aml, "\\NOPE"), null);
});

test("sleep types", () => {
  const { aml } = loaded();
  assert.deepEqual(sleepType(aml, 5), [5, 7]);
  assert.equal(sleepType(aml, 3), null);
});

test("fields reach memory through the host", () => {
  const { aml, memory, accesses } = loaded();
  memory.set(0x1000, 0xdeadbeef);
  assert.equal(u64ToNumber(evaluate(aml, "\\RDF").v), 0xdeadbeef);
  evaluate(aml, "\\WRF", [integer(0x12345678)]);
  assert.equal(memory.get(0x1000), 0x12345678);
  assert.deepEqual(accesses, [
    ["read", 0x1000, 32],
    ["write", 0x1000, 32, 0x12345678],
  ]);
});

test("SystemIO without ports fails, and is logged", () => {
  const { aml, log } = loaded(false);
  assert.equal(evaluate(aml, "\\POST", [integer(1)]), null);
  assert.match(log.at(-1), /no handler for SystemIO/);
  const io = loaded(true);
  evaluate(io.aml, "\\POST", [integer(0x42)]);
  assert.deepEqual(io.accesses, [["out", 0x80, 8, 0x42]]);
});

test("initialize runs the _INI of present devices only", () => {
  const { aml } = loaded();
  const r = initialize(aml);
  assert.deepEqual(r, { initialized: 1, errors: 0 });
  assert.equal(u64ToNumber(evaluate(aml, "\\INIT").v), 1);
  assert.equal(deviceStatus(aml, aml.find("\\_SB.DEV1")), 0);
});

test("hardware IDs and resources", () => {
  const { aml } = loaded();
  assert.equal(hardwareId(evaluate(aml, "\\_SB.DEV0._HID")), "PNP0A03");
  const crs = evaluate(aml, "\\_SB.DEV0._CRS");
  assert.equal(crs.type, BUFFER);
  assert.deepEqual(decodeResources(crs.data), [
    { kind: "io", base: 0x60, size: 1, window: false },
  ]);
  assert.equal(evaluate(aml, "\\_S5").type, PACKAGE);
  assert.equal(describe(evaluate(aml, "\\_S5")), "Package [0x5, 0x7]");
});

test("DataTableRegion finds a table as LoadTable does: OEM IDs padded with NULs match", () => {
  const ssdt = table("SSDT", 2, []);
  ssdt.oemId = "ABC\0\0\0";
  ssdt.address = 0x5000;
  // DataTableRegion (DTR0, "SSDT", "ABC", "")
  const dsdt = table("DSDT", 2, [
    0x5b,
    0x88,
    ...ascii("DTR0"),
    0x0d,
    ...ascii("SSDT"),
    0x00,
    0x0d,
    ...ascii("ABC"),
    0x00,
    0x0d,
    0x00,
  ]);
  const { host, log } = mockHost(false);
  const aml = new Interpreter(host);
  aml.load(ssdt);
  aml.load(dsdt);
  assert.equal(aml.loadErrors, 0, log.join("\n"));
  assert.equal(aml.find("\\DTR0").obj.type, REGION);
});

test("sleepType of a package holding a reference that isn't to a name is null", () => {
  // Method (_S3) { Local0 = 5; Return (Package () { RefOf (Local0) }) }
  const dsdt = table(
    "DSDT",
    2,
    method("_S3_", 0, [
      0x70,
      0x0a,
      0x05,
      0x60,
      0xa4,
      0x12,
      ...pkg([0x01, 0x71, 0x60]),
    ]),
  );
  const aml = new Interpreter(mockHost(false).host);
  aml.load(dsdt);
  assert.equal(sleepType(aml, 3), null);
});

test("Processor and PowerResource keep what they declare", () => {
  // Processor (CPU0, 1, 0x810, 6) {}
  const cpu = [0x5b, 0x83, ...pkg([...ascii("CPU0"), 1, 0x10, 0x08, 0, 0, 6])];
  // PowerResource (PWR0, 3, 0x0102) {}
  const pwr = [0x5b, 0x84, ...pkg([...ascii("PWR0"), 3, 0x02, 0x01])];
  const dsdt = table("DSDT", 2, [...cpu, ...pwr]);
  const aml = new Interpreter(mockHost(false).host);
  aml.load(dsdt);
  assert.deepEqual(aml.find("\\CPU0").obj.processor, {
    id: 1,
    pblkAddress: 0x810,
    pblkLength: 6,
  });
  assert.deepEqual(aml.find("\\PWR0").obj.powerResource, {
    systemLevel: 3,
    resourceOrder: 0x102,
  });
});

test("find refuses what can't be a path, call more than seven arguments", () => {
  const { aml } = loaded();
  assert.equal(aml.find("\\_SB.DEV0").path(), "\\_SB_.DEV0");
  assert.equal(aml.find("\\_SB.NOPE"), null);
  assert.throws(() => aml.find("\\_sb.DEV0"), /"_sb" isn't a name/);
  assert.throws(() => aml.find("\\_SB..DEV0"), /"" isn't a name/);
  assert.throws(() => aml.find("\\_SB.DEVICE0"), /"DEVICE0" isn't a name/);
  const eight = Array.from({ length: 8 }, () => integer(0));
  assert.throws(
    () => aml.call(aml.find("\\FOO"), eight),
    /8 arguments, past 7/,
  );
});
