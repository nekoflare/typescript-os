// Operation regions and fields: how they reach the host, and the field list's
// elements. Also what's left of the namespace's helpers and the decoder.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ATTRIB_BYTES,
  ATTRIB_RAW_BYTES,
  ATTRIB_WORD,
  BUFFER,
  INTEGER,
  Integer,
  Interpreter,
  Node,
  SPACE_EC,
  SPACE_GPIO,
  SPACE_GSB,
  SPACE_PRM,
  SPACE_SMBUS,
  decodeResources,
  describe,
  evaluate,
  initialize,
  sleepType,
  U64,
  u64,
  u64ToNumber,
  walk,
} from "../dist/index.js";
import {
  ANY_ACC,
  BUFFER_ACC,
  BYTE_ACC,
  CMOS,
  DWORD_ACC,
  SYSTEM_IO,
  SYSTEM_MEMORY,
  buf,
  device,
  field,
  int,
  local,
  loadedWith,
  method,
  mockHost,
  name,
  opRegion,
  path,
  pkg,
  pkgLength,
  pkgOf,
  ret,
  store,
  str,
  table,
} from "./aml.js";

const WORD_ACC = 0x02;
const QWORD_ACC = 0x04;
const PCI_CONFIG = 0x02;
const SMBUS = 0x04;
const EMBEDDED_CONTROL = 0x03;
const Index = 0x88;
const RefOf = 0x71;
const CopyObject = 0x9d;
const Divide = 0x78;
const LoadTable = [0x5b, 0x1f];
const RTC_INDEX = 0x70;
const RTC_DATA = 0x71;

const numberOf = (o) => {
  assert.equal(o?.type, INTEGER);
  return u64ToNumber(o.v);
};

// OperationRegion (REG0, SystemMemory, 0x1000, length)
const memoryRegion = (length) =>
  opRegion("REG0", SYSTEM_MEMORY, int(0x1000), int(length));

test("a field past the end of its region fails", () => {
  const { aml, log } = loadedWith([
    ...memoryRegion(4),
    ...field("REG0", DWORD_ACC, [
      ["F0__", 32],
      ["F1__", 32],
    ]),
  ]);
  assert.equal(evaluate(aml, "\\F1"), null);
  assert.match(
    log.at(-1),
    /access at 4 \(4 bytes\) is past the end of \\REG0 \(4 bytes\)/,
  );
});

test("an AnyAcc field is read a byte at a time, as NT reads it", () => {
  // A Surface Laptop's DSDT has a DWord field at byte 643 of a 647-byte
  // region: as a DWord it would be read from 644, past the end.
  const { aml, memory, accesses } = loadedWith([
    ...memoryRegion(7),
    ...field("REG0", ANY_ACC, [
      [0x00, ...pkgLength(24)],
      ["F0__", 32],
    ]),
  ]);
  for (let i = 0; i < 7; i++) memory.set(0x1000 + i, 0x10 + i);
  assert.equal(numberOf(evaluate(aml, "\\F0")), 0x16151413);
  assert.deepEqual(accesses, [
    ["read", 0x1003, 8],
    ["read", 0x1004, 8],
    ["read", 0x1005, 8],
    ["read", 0x1006, 8],
  ]);
});

test("a field of a reserved access type is refused", () => {
  const { aml, log } = loadedWith([
    ...memoryRegion(4),
    ...field("REG0", 0x06, [["F0__", 8]]),
  ]);
  assert.equal(aml.find("\\F0"), null);
  assert.match(log.join("\n"), /F0__'s access type 6/);
});

test("a SystemMemory region is mapped once, when it's first used", () => {
  const { aml, host } = loadedWith([
    ...memoryRegion(4),
    ...field("REG0", DWORD_ACC, [["F0__", 32]]),
  ]);
  const maps = [];
  host.mapMemory = (...a) => maps.push(a);
  evaluate(aml, "\\F0");
  evaluate(aml, "\\F0");
  assert.deepEqual(maps, [[0x1000, 4, true]]);
});

test("a QWordAcc field is read and written as two DWords, the low one first", () => {
  const { aml, memory, accesses } = loadedWith([
    ...memoryRegion(8),
    ...field("REG0", QWORD_ACC, [["Q0__", 64]]),
    ...method("WRQ_", 0, store(int(0x1122334455667788n), path("Q0"))),
  ]);
  memory.set(0x1000, 0x11111111);
  memory.set(0x1004, 0x22222222);
  const v = evaluate(aml, "\\Q0");
  assert.equal(v.v.hi, 0x22222222);
  assert.equal(v.v.lo, 0x11111111);
  evaluate(aml, "\\WRQ");
  assert.deepEqual(accesses, [
    ["read", 0x1000, 32],
    ["read", 0x1004, 32],
    ["write", 0x1000, 32, 0x55667788],
    ["write", 0x1004, 32, 0x11223344],
  ]);
});

test("a field list's AccessAs, ExtendedAccessAs and Connection", () => {
  const { aml, accesses, log } = loadedWith([
    ...memoryRegion(8),
    ...name("GPIO", int(0)),
    ...field("REG0", DWORD_ACC, [
      // AccessAs (ByteAcc, 0)
      [0x01, BYTE_ACC, 0x00],
      ["F1__", 8],
      // Offset (2), ExtendedAccessAs (WordAcc, 0, 0)
      [0x00, 8],
      [0x03, WORD_ACC, 0x00, 0x00],
      ["F2__", 16],
      // Connection (GPIO), then one by a resource template
      [0x02, ...path("GPIO")],
      ["F3__", 8],
      [0x02, ...buf([0x79, 0x00])],
      [0x00, 8],
      ["F4__", 16],
    ]),
  ]);
  assert.equal(aml.loadErrors, 0, log.join("\n"));
  for (const f of ["\\F1", "\\F2", "\\F3", "\\F4"]) evaluate(aml, f);
  assert.deepEqual(accesses, [
    ["read", 0x1000, 8],
    ["read", 0x1002, 16],
    ["read", 0x1004, 16],
    ["read", 0x1006, 16],
  ]);
});

test("SystemCMOS goes through the RTC's index and data ports, a byte at a time", () => {
  const decls = [
    ...opRegion("RTC_", CMOS, int(0x10), int(4)),
    ...field("RTC_", WORD_ACC, [
      ["W0__", 16],
      ["W1__", 16],
    ]),
    ...method("WRW_", 0, store(int(0xbeef), path("W1"))),
  ];
  const { aml, memory, accesses } = loadedWith(decls);
  memory.set(`io${RTC_DATA}`, 0x12);
  assert.equal(numberOf(evaluate(aml, "\\W0")), 0x1212);
  evaluate(aml, "\\WRW");
  assert.deepEqual(accesses, [
    ["out", RTC_INDEX, 8, 0x10],
    ["in", RTC_DATA, 8],
    ["out", RTC_INDEX, 8, 0x11],
    ["in", RTC_DATA, 8],
    ["out", RTC_INDEX, 8, 0x12],
    ["out", RTC_DATA, 8, 0xef],
    ["out", RTC_INDEX, 8, 0x13],
    ["out", RTC_DATA, 8, 0xbe],
  ]);
  const none = loadedWith(decls, { withIo: false });
  assert.equal(evaluate(none.aml, "\\W0"), null);
  assert.match(none.log.at(-1), /no handler for SystemCMOS/);
});

test("LoadTable loads a table as it is in memory now", () => {
  // The host found an empty SSDT at 0x5000; AML has since written one that
  // declares LDED there (as through a DataTableRegion), longer than it was.
  const now = table("SSDT", 2, name("LDED", int(42))).bytes;
  const m = mockHost(false);
  const found = {
    ...table("SSDT", 2, []),
    oemTableId: "DYNAMIC ",
    address: 0x5000,
  };
  m.host.findTable = (sig, oem, oemTable) =>
    sig === "SSDT" && oemTable === "DYNAMIC" ? found : null;
  now.forEach((b, i) => m.memory.set(0x5000 + i, b));
  const aml = new Interpreter(m.host);
  aml.load(
    table(
      "DSDT",
      2,
      // Method (MAIN) { Return (LoadTable ("SSDT", "", "DYNAMIC", "", "", 0)) }
      method(
        "MAIN",
        0,
        ret([
          ...LoadTable,
          ...str("SSDT"),
          ...str(""),
          ...str("DYNAMIC"),
          ...str(""),
          ...str(""),
          ...int(0),
        ]),
      ),
    ),
  );
  assert.equal(
    numberOf(evaluate(aml, "\\MAIN")),
    2 ** 64 - 1,
    m.log.join("\n"),
  );
  assert.equal(numberOf(evaluate(aml, "\\LDED")), 42);
});

test("a Field declared in a method on a region that isn't there fails", () => {
  const { aml, log } = loadedWith(
    method("MAIN", 0, field("NOPE", BYTE_ACC, [["F0__", 8]])),
  );
  assert.equal(evaluate(aml, "\\MAIN"), null);
  assert.match(log.at(-1), /NOPE doesn't exist/);
});

test("Store and CopyObject through Index into a Buffer change that byte", () => {
  const { aml, log } = loadedWith(
    method("MAIN", 0, [
      ...store(buf([1, 2, 3]), local(0)),
      ...store(int(9), [Index, ...local(0), ...int(1), 0x00]),
      ...[CopyObject, ...int(8), Index, ...local(0), ...int(2), 0x00],
      ...ret(local(0)),
    ]),
  );
  const v = evaluate(aml, "\\MAIN");
  assert.notEqual(v, null, log.join("\n"));
  assert.deepEqual([...v.data], [1, 9, 8]);
});

test("a region in a space the host has no handler for fails when it's used", () => {
  const { aml, log } = loadedWith([
    ...opRegion("SMB0", SMBUS, int(0), int(0x100)),
    ...field("SMB0", BYTE_ACC, [["F0__", 8]]),
  ]);
  assert.equal(evaluate(aml, "\\F0"), null);
  assert.match(log.at(-1), /no handler for SMBus/);
});

test("a Package can't be stored into a field", () => {
  const { aml, log } = loadedWith([
    ...memoryRegion(4),
    ...field("REG0", DWORD_ACC, [["F0__", 32]]),
    ...method("MAIN", 0, store(pkgOf(), path("F0"))),
  ]);
  assert.equal(evaluate(aml, "\\MAIN"), null);
  assert.match(
    log.at(-1),
    /a Package can't be stored into something with a type/,
  );
});

test("a reference can't be made to refer to itself", () => {
  // Name (A); Name (B); CopyObject (RefOf (B), A); CopyObject (RefOf (A), B)
  const { aml, log } = loadedWith([
    ...name("A___", int(0)),
    ...name("B___", int(0)),
    ...method("MAIN", 0, [
      ...[CopyObject, RefOf, ...path("B"), ...path("A")],
      ...[CopyObject, RefOf, ...path("A"), ...path("B")],
      ...store(int(1), path("A")),
      ...ret(int(0)),
    ]),
  ]);
  evaluate(aml, "\\MAIN");
  assert.match(log.at(-1), /the store would make a reference cycle/);
});

test("a _REG that fails is logged, and the rest goes on", () => {
  const m = mockHost(false);
  m.host.regionHandlers = {
    [SPACE_EC]: { read: () => 0, write() {} },
  };
  const aml = new Interpreter(m.host);
  aml.load(
    table(
      "DSDT",
      2,
      device("EC0", [
        ...name("_HID", str("PNP0C09")),
        ...opRegion("ECOR", EMBEDDED_CONTROL, int(0), int(0x10)),
        ...method("_REG", 2, [Divide, ...int(1), ...int(0), 0x00, 0x00]),
      ]),
    ),
  );
  initialize(aml);
  assert.match(
    m.log.join("\n"),
    /\\EC0_\._REG \(3, 1\) failed: .*Divide by zero/,
  );
});

test("a device whose _HID fails isn't a PCI root bridge", () => {
  // Device (PCI0) { _HID; Name (_BBN, 5); Device (DEV1) { Name (_ADR,
  // 0x00030001); a PCI_Config region and field } }: under a root bridge,
  // DEV1 is on bus 5; under none, on bus 0.
  const busOf = (hid) => {
    const m = mockHost(false);
    const reads = [];
    m.host.readPciConfig = (address, offset, width) => {
      reads.push(address);
      return 0x1234;
    };
    m.host.writePciConfig = () => {};
    const aml = new Interpreter(m.host);
    aml.load(
      table(
        "DSDT",
        2,
        device("PCI0", [
          ...hid,
          ...name("_BBN", int(5)),
          ...device("DEV1", [
            ...name("_ADR", int(0x00030001)),
            ...opRegion("PCFG", PCI_CONFIG, int(0), int(4)),
            ...field("PCFG", WORD_ACC, [["VID_", 16]]),
          ]),
        ]),
      ),
    );
    assert.equal(
      numberOf(evaluate(aml, "\\PCI0.DEV1.VID")),
      0x1234,
      m.log.join("\n"),
    );
    assert.deepEqual(
      reads.map(({ device, fn }) => [device, fn]),
      [[3, 1]],
    );
    return reads[0].bus;
  };
  assert.equal(busOf(name("_HID", str("PNP0A03"))), 5);
  assert.equal(
    busOf(method("_HID", 0, [Divide, ...int(1), ...int(0), 0x00, 0x00])),
    0,
  );
});

test("describe() says what a method, a region and a field are", () => {
  const { aml } = loadedWith([
    ...memoryRegion(4),
    ...field("REG0", DWORD_ACC, [["F0__", 32]]),
    ...method("FOO", 2, ret(int(0))),
  ]);
  assert.equal(describe(aml.find("\\FOO").obj), "Method (2 arguments)");
  assert.equal(
    describe(aml.find("\\REG0").obj),
    "OperationRegion (space 0, 0x1000, 4)",
  );
  assert.equal(describe(aml.find("\\F0").obj), "FieldUnit (bit 0, 32 bits)");
});

test("sleepType reads names in \\_Sx's package", () => {
  const { aml } = loadedWith([
    ...name("SLPA", int(5)),
    ...name("SLPB", int(7)),
    ...name("_S5_", pkgOf(path("SLPA"), path("SLPB"))),
  ]);
  assert.deepEqual(sleepType(aml, 5), [5, 7]);
});

test("a large descriptor whose header runs past the end throws", () => {
  assert.throws(
    () => decodeResources(new Uint8Array([0x86, 0x09])),
    /a descriptor runs past the end/,
  );
});

test("Integers into and out of fields of every width, update rule and alignment", () => {
  const BYTES = 32;
  const widths = [BYTE_ACC, WORD_ACC, DWORD_ACC, QWORD_ACC];
  const PRESERVE = 0;
  const ONES = 1;
  const ZEROS = 2;
  const mask = (n) => (1n << BigInt(n)) - 1n;
  // A generator of its own, so that a failure is the same every time.
  let seed = 4321;
  const next = (n) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const value64 = () =>
    (BigInt(next(2 ** 31)) << 33n) ^
    (BigInt(next(2 ** 31)) << 2n) ^
    BigInt(next(4));
  for (let t = 0; t < 300; t++) {
    const access = widths[next(4)];
    const update = [PRESERVE, ONES, ZEROS][next(3)];
    const unitBits = 8 << (access - 1);
    const len = 1 + next(100);
    const off = next(BYTES * 8 - len + 1);
    // Whole units only: the field's units have to be in the region.
    const first = Math.floor(off / unitBits) * unitBits;
    const last = Math.ceil((off + len) / unitBits) * unitBits;
    if (last > BYTES * 8) continue;
    const v = value64();
    const memory = new Uint8Array(BYTES).map(() => next(256));
    const before = memory.reduceRight((a, b) => (a << 8n) | BigInt(b), 0n);
    const at = (a) => a - 0x1000;
    const host = {
      now: () => 0,
      log() {},
      readMemory: (a, w) => {
        let x = 0;
        for (let i = 0; i < w / 8; i++) x |= memory[at(a) + i] << (8 * i);
        return x >>> 0;
      },
      writeMemory: (a, w, x) => {
        for (let i = 0; i < w / 8; i++) memory[at(a) + i] = x >>> (8 * i);
      },
    };
    const aml = new Interpreter(host);
    aml.load(
      table("DSDT", 2, [
        ...memoryRegion(BYTES),
        ...field("REG0", access | (update << 5), [
          [0x00, ...pkgLength(off)],
          ["FLD_", len],
        ]),
        ...method("WR__", 1, store([0x68], path("FLD"))),
      ]),
    );
    const read = evaluate(aml, "\\FLD");
    const want = (before >> BigInt(off)) & mask(len);
    const got =
      len <= 64
        ? (BigInt(read.v.hi) << 32n) | BigInt(read.v.lo)
        : read.data.reduceRight((a, b) => (a << 8n) | BigInt(b), 0n);
    assert.equal(got, want, `read (${off}, ${len}) of access ${access}`);
    evaluate(aml, "\\WR", [
      new Integer(new U64(Number(v >> 32n), Number(v & 0xffffffffn))),
    ]);
    const units = mask(last - first) << BigInt(first);
    const bits = mask(len) << BigInt(off);
    const filler =
      update === ONES ? units : update === ZEROS ? 0n : before & units;
    const expected =
      (before & ~units) |
      (filler & ~bits) |
      ((v & mask(Math.min(len, 64))) << BigInt(off));
    const after = memory.reduceRight((a, b) => (a << 8n) | BigInt(b), 0n);
    assert.equal(
      after,
      expected,
      `write ${v} to (${off}, ${len}) of access ${access}, update ${update}`,
    );
  }
});

test("a node's children: found, in order, and removed, few of them or many", () => {
  for (const count of [3, 32, 33, 80]) {
    const root = new Node("", null);
    const names = Array.from(
      { length: count },
      (_, i) => `N${String(i).padStart(3, "0")}`,
    );
    const nodes = names.map((n) => root.add(n));
    // Found, before and after the index (past 32) is made.
    for (let i = 0; i < count; i++)
      assert.equal(root.child(names[i]), nodes[i]);
    assert.equal(root.child("NONE"), undefined);
    // Removed: the first, one in the middle, the last; then one made again.
    const gone = new Set([0, count >> 1, count - 1]);
    for (const i of gone) nodes[i].remove();
    for (let i = 0; i < count; i++) {
      assert.equal(root.child(names[i]), gone.has(i) ? undefined : nodes[i]);
    }
    const again = root.add(names[0]);
    assert.equal(root.child(names[0]), again);
    const order = [...names.filter((_, i) => !gone.has(i)), names[0]];
    const walked = [];
    walk(root, (n) => (n !== root && walked.push(n.name), true));
    assert.deepEqual(walked, order, `walked, of ${count}`);
    assert.deepEqual([...root.children.keys()], order, `children, of ${count}`);
    // children is as the node is now: it follows what was added and removed.
    const extra = root.add("XTRA");
    assert.equal(root.children.get("XTRA"), extra);
    extra.remove();
    assert.equal(root.children.has("XTRA"), false);
    assert.equal(root.child("XTRA"), undefined);
  }
});

test("a BankField selects its bank with all of its value, in a 64-bit bank register", () => {
  // Field (MEM0, QWordAcc) { BNK0, 64 }
  // BankField (MEM0, BNK0, 0x1122334455667788, DWordAcc) { Offset (0x10), B0, 32 }
  const bankField = [
    ...[0x5b, 0x87],
    ...pkg([
      ...path("MEM0"),
      ...path("BNK0"),
      ...int(0x1122334455667788n),
      DWORD_ACC,
      ...[0x00, ...pkgLength(0x80)],
      ...[..."B0__"].map((c) => c.charCodeAt(0)),
      ...pkgLength(32),
    ]),
  ];
  const m = loadedWith([
    ...opRegion("MEM0", SYSTEM_MEMORY, int(0x1000), int(0x100)),
    ...field("MEM0", QWORD_ACC, [["BNK0", 64]]),
    ...bankField,
    ...method("RD", 0, ret(path("B0__"))),
  ]);
  m.accesses.length = 0;
  evaluate(m.aml, "\\RD");
  assert.deepEqual(m.accesses, [
    ["write", 0x1000, 32, 0x55667788],
    ["write", 0x1004, 32, 0x11223344],
    ["read", 0x1010, 32],
  ]);
});

test("SystemIO stops at port 0xFFFF", () => {
  // OperationRegion (IOR0, SystemIO, 0xFFF0, 0x100)
  // Field (IOR0, ByteAcc, NoLock, Preserve) { Offset (0x0F), P0, 8, P1, 16 }
  const { aml, accesses, log } = loadedWith([
    ...opRegion("IOR0", SYSTEM_IO, int(0xfff0), int(0x100)),
    ...field("IOR0", BYTE_ACC, [
      [0x00, ...pkgLength(0x78)],
      ["P0__", 8],
      ["P1__", 16],
    ]),
    ...method("WP0_", 0, store(int(1), path("P0"))),
    ...method("WP1_", 0, store(int(0x201), path("P1"))),
  ]);
  evaluate(aml, "\\WP0");
  assert.deepEqual(accesses, [["out", 0xffff, 8, 1]]);
  // Its first byte is 0x10000: nothing's done, and the method fails.
  accesses.length = 0;
  assert.equal(evaluate(aml, "\\WP1"), null);
  assert.deepEqual(accesses, []);
  assert.match(log.at(-1), /I\/O port 0x10000 \(1 bytes\) is past 0xFFFF/);
});

test("an access to a huge field that runs past loopTimeoutMs fails", () => {
  // OperationRegion (IOR0, SystemIO, 0x70, 2)
  // Field (IOR0, ByteAcc, NoLock, Preserve) { IDX0, 8, DAT0, 8 }
  // IndexField (IDX0, DAT0, ByteAcc, NoLock, Preserve) { BIG0, 100000 }
  const { aml, host, log } = loadedWith([
    ...opRegion("IOR0", SYSTEM_IO, int(0x70), int(2)),
    ...field("IOR0", BYTE_ACC, [
      ["IDX0", 8],
      ["DAT0", 8],
    ]),
    ...[0x5b, 0x86],
    ...pkg([
      ...path("IDX0"),
      ...path("DAT0"),
      BYTE_ACC,
      ...[..."BIG0"].map((c) => c.charCodeAt(0)),
      // 100000 bits: a PkgLength of four bytes.
      ...[
        0xc0 | (100000 & 0xf),
        (100000 >> 4) & 0xff,
        (100000 >> 12) & 0xff,
        100000 >> 20,
      ],
    ]),
    ...method("RBIG", 0, ret(path("BIG0"))),
  ]);
  // A port access takes 10 us: its 12500 units' 25000 take 250 ms.
  let t = 0;
  host.now = () => t;
  const out = host.writeIo;
  host.writeIo = (p, w, v) => {
    t += 0.01;
    out(p, w, v);
  };
  aml.loopTimeoutMs = 1000;
  const whole = evaluate(aml, "\\RBIG");
  assert.equal(whole.data.length, 12500, log.at(-1));
  aml.loopTimeoutMs = 50;
  assert.equal(evaluate(aml, "\\RBIG"), null);
  assert.match(
    log.join("\n"),
    /an access to a field of 100000 bits ran for 50 ms \(\d+ bits done\)/,
  );
});

test("a field read as a Buffer past 16 MiB fails, as a Buffer that big does", () => {
  // OperationRegion (MEM0, SystemMemory, 0, 0x2000000)
  // Field (MEM0, ByteAcc, NoLock, Preserve) { BIG0, 0x8000008 }: 16 MiB and a byte.
  const bits = 0x8000008;
  const { aml, log, accesses } = loadedWith([
    ...opRegion("MEM0", SYSTEM_MEMORY, int(0), int(0x2000000)),
    ...[0x5b, 0x81],
    ...pkg([
      ...path("MEM0"),
      BYTE_ACC,
      ...[..."BIG0"].map((c) => c.charCodeAt(0)),
      ...[
        0xc0 | (bits & 0xf),
        (bits >> 4) & 0xff,
        (bits >> 12) & 0xff,
        bits >> 20,
      ],
    ]),
    ...method("RBIG", 0, ret(path("BIG0"))),
  ]);
  assert.equal(evaluate(aml, "\\RBIG"), null);
  assert.match(
    log.join("\n"),
    /a Buffer of a field of 16777217, past the most/,
  );
  // Nothing was read.
  assert.deepEqual(accesses, []);
});

test("a region whose address names a later table's object is evaluated when the namespace is initialized", () => {
  // DSDT: OperationRegion (RGN0, SystemMemory, XBAS + 0x10, 4)
  //       Field (RGN0, DWordAcc, NoLock, Preserve) { FLD0, 32 }
  //       OperationRegion (RGN1, SystemMemory, NOPE, 4)
  //       Method (RFLD) { Return (FLD0) }
  // SSDT: Name (XBAS, 0x1000)
  const m = mockHost(true);
  const aml = new Interpreter(m.host);
  assert.equal(
    aml.load(
      table("DSDT", 2, [
        ...opRegion(
          "RGN0",
          SYSTEM_MEMORY,
          [0x72, ...path("XBAS"), ...int(0x10), 0x00],
          int(4),
        ),
        ...field("RGN0", DWORD_ACC, [["FLD0", 32]]),
        ...opRegion("RGN1", SYSTEM_MEMORY, path("NOPE"), int(4)),
        ...method("RFLD", 0, ret(path("FLD0"))),
      ]),
    ),
    true,
  );
  // Nothing was skipped: the regions are there, their address put off.
  assert.equal(aml.loadErrors, 0, m.log.join("\n"));
  assert.equal(aml.find("\\RGN0").obj.type, 10);
  assert.notEqual(aml.find("\\FLD0"), null);
  aml.load(table("SSDT", 2, name("XBAS", int(0x1000))));
  initialize(aml);
  const r = aml.find("\\RGN0").obj;
  assert.deepEqual([u64ToNumber(r.offset), r.length], [0x1010, 4]);
  m.memory.set(0x1010, 0x12345678);
  assert.equal(u64ToNumber(evaluate(aml, "\\RFLD")), 0x12345678);
  // NOPE is never there: said once, at initialize().
  assert.match(
    m.log.join("\n"),
    /\\RGN1: its address and length can't be evaluated: NOPE doesn't exist/,
  );
});

test("a region put off settles when it's first used, before initialize()", () => {
  const m = mockHost(true);
  const aml = new Interpreter(m.host);
  aml.load(
    table("DSDT", 2, [
      ...opRegion("RGN0", SYSTEM_MEMORY, path("XBAS"), int(4)),
      ...field("RGN0", DWORD_ACC, [["FLD0", 32]]),
      ...method("RFLD", 0, ret(path("FLD0"))),
    ]),
  );
  // Used before XBAS is there: the access fails, and it's still put off.
  assert.equal(evaluate(aml, "\\RFLD"), null);
  assert.equal(
    describe(aml.find("\\RGN0").obj),
    "OperationRegion (space 0, its address and length not evaluated yet)",
  );
  aml.load(table("SSDT", 2, name("XBAS", int(0x2000))));
  m.memory.set(0x2000, 7);
  assert.equal(u64ToNumber(evaluate(aml, "\\RFLD")), 7);
  assert.equal(u64ToNumber(aml.find("\\RGN0").obj.offset), 0x2000);
  assert.equal(
    describe(aml.find("\\RGN0").obj),
    "OperationRegion (space 0, 0x2000, 4)",
  );
});

// A field list's elements besides names: Offset (as reserved bits), AccessAs
// (and its extended form) and Connection.
const reserved = (bits) => [0x00, ...pkgLength(bits)];
const accessAs = (type, attrib) => [0x01, type, attrib];
const extendedAccess = (type, attrib, length) => [0x03, type, attrib, length];
const connection = (c) => [0x02, ...c];
const bytesOf = (o) => (o.type === BUFFER ? [...o.data] : o);

test("a PRM field is a message: what's stored is sent, and the Store gives the reply", () => {
  const m = mockHost(false);
  const sent = [];
  m.host.regionHandlers = {
    [SPACE_PRM]: {
      transfer(t) {
        sent.push({
          ...t,
          region: t.region.node.path(),
          buffer: [...t.buffer],
        });
        t.buffer[0] = 3; // as Linux's prmt.c: the handler's GUID wasn't found
      },
    },
  };
  const aml = new Interpreter(m.host);
  // OperationRegion (PRMR, PlatformRtMechanism, 0, 1); Field (PRMR,
  // BufferAcc) { PRMF, 8 }; MAIN stores a 10-byte buffer to it and
  // returns what the Store gives; READ reads it.
  aml.load(
    table("DSDT", 2, [
      ...opRegion("PRMR", 0x0b, int(0), int(1)),
      ...field("PRMR", BUFFER_ACC, [["PRMF", 8]]),
      ...method("MAIN", 0, [
        ...store(
          [0x70, ...buf([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xaa]), ...path("PRMF")],
          local(0),
        ),
        ...ret(local(0)),
      ]),
      ...method("READ", 0, ret(path("PRMF"))),
    ]),
  );
  initialize(aml);
  const reply = bytesOf(evaluate(aml, "\\MAIN"));
  assert.equal(reply.length, 26);
  assert.deepEqual(reply.slice(0, 11), [3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xaa]);
  assert.equal(sent.length, 1);
  assert.deepEqual(
    { ...sent[0], buffer: sent[0].buffer.length },
    {
      region: "\\PRMR",
      write: true,
      command: 0,
      buffer: 26,
      attribute: 0,
      accessLength: 0,
      connection: null,
    },
  );
  assert.equal(sent[0].buffer[10], 0xaa);
  assert.equal(evaluate(aml, "\\READ"), null);
  assert.match(m.log.at(-1), /a PlatformRtMechanism field can only be written/);
});

test("GenericSerialBus and SMBus fields: their attribute, length, connection and command", () => {
  const m = mockHost(false);
  const sent = [];
  const transfer = (t) => {
    sent.push({
      ...t,
      region: undefined,
      buffer: [...t.buffer],
      connection: t.connection && [...t.connection],
    });
    t.buffer[0] = 0; // the status
    t.buffer[1] = 2; // the length
    t.buffer[2] = 0x12;
    t.buffer[3] = 0x34;
  };
  m.host.regionHandlers = {
    [SPACE_GSB]: { transfer },
    [SPACE_SMBUS]: { transfer },
  };
  const aml = new Interpreter(m.host);
  // GenericSerialBus at 0x100: Connection (a template), Offset (0x10),
  // AccessAs (BufferAcc, AttribBytes (4)) REG1; Connection (RES0, a
  // name), AccessAs (BufferAcc, AttribWord) REG2. SMBus: ExtendedAccess
  // (BufferAcc, AttribRawBytes, 7) REG3.
  aml.load(
    table("DSDT", 2, [
      ...name("RES0", buf([0x8e, 2, 0, 1, 2, 0x79, 0])),
      ...opRegion("I2CR", 0x09, int(0x100), int(0x100)),
      ...field("I2CR", BUFFER_ACC, [
        connection(buf([0x8e, 1, 0, 9, 0x79, 0])),
        reserved(0x80),
        accessAs(0x45, 4),
        ["REG1", 8],
        connection(path("RES0")),
        accessAs(0x05, ATTRIB_WORD),
        ["REG2", 8],
      ]),
      ...opRegion("SMBR", SMBUS, int(0), int(0x100)),
      ...field("SMBR", BUFFER_ACC, [
        reserved(0x18),
        extendedAccess(0x85, 9, 7),
        ["REG3", 8],
      ]),
      ...method("RD1", 0, ret(path("REG1"))),
      ...method("WR2", 0, ret([0x70, ...int(0x5678), ...path("REG2")])),
      ...method("RD3", 0, ret(path("REG3"))),
    ]),
  );
  initialize(aml);
  assert.deepEqual(bytesOf(evaluate(aml, "\\RD1")), [0, 2, 0x12, 0x34, 0, 0]);
  assert.deepEqual(sent[0], {
    region: undefined,
    write: false,
    command: 0x110,
    buffer: [0, 0, 0, 0, 0, 0],
    attribute: ATTRIB_BYTES,
    accessLength: 4,
    connection: [0x8e, 1, 0, 9, 0x79, 0],
  });
  // An Integer stored: its bytes, as the message (2 + a word).
  assert.deepEqual(bytesOf(evaluate(aml, "\\WR2")), [0, 2, 0x12, 0x34]);
  assert.deepEqual(sent[1], {
    region: undefined,
    write: true,
    command: 0x111,
    buffer: [0x78, 0x56, 0, 0],
    attribute: ATTRIB_WORD,
    // AccessAs without a length keeps the last one (as uACPI does).
    accessLength: 4,
    connection: [0x8e, 2, 0, 1, 2, 0x79, 0],
  });
  // ExtendedAccess's length replaces AttribRawBytes's.
  assert.equal(bytesOf(evaluate(aml, "\\RD3")).length, 2 + 255);
  assert.deepEqual(
    { ...sent[2], buffer: sent[2].buffer.length },
    {
      region: undefined,
      write: false,
      command: 3,
      buffer: 257,
      attribute: ATTRIB_RAW_BYTES,
      accessLength: 7,
      connection: null,
    },
  );
});

test("GeneralPurposeIO fields are their Connection's pins, read and written whole", () => {
  const m = mockHost(false);
  const calls = [];
  const pins = new Map();
  m.host.regionHandlers = {
    [SPACE_GPIO]: {
      readGpio(a) {
        calls.push(["read", a.connection[0], a.pinOffset, a.pins]);
        return u64(pins.get(a.connection[0] * 100 + a.pinOffset) ?? 0);
      },
      writeGpio(a, v) {
        calls.push([
          "write",
          a.connection[0],
          a.pinOffset,
          a.pins,
          u64ToNumber(v),
        ]);
        pins.set(a.connection[0] * 100 + a.pinOffset, u64ToNumber(v));
      },
    },
  };
  const aml = new Interpreter(m.host);
  // Two connections (their templates told apart by their first byte):
  // PIN0 (1 pin) and PIN1 (2) of the first, a reserved pin, PIN2 (1) of
  // the second.
  aml.load(
    table("DSDT", 2, [
      ...opRegion("GPOR", 0x08, int(0), int(1)),
      ...field("GPOR", BYTE_ACC, [
        connection(buf([0x11, 0x79, 0])),
        ["PIN0", 1],
        ["PIN1", 2],
        connection(buf([0x22, 0x79, 0])),
        reserved(1),
        ["PIN2", 1],
      ]),
      ...method("MAIN", 0, [
        ...store(int(1), path("PIN0")),
        ...store(int(3), path("PIN1")),
        ...store(int(1), path("PIN2")),
        ...ret([0x72, ...path("PIN1"), ...path("PIN2"), 0x00]), // Add
      ]),
    ]),
  );
  initialize(aml);
  assert.equal(numberOf(evaluate(aml, "\\MAIN")), 4);
  assert.deepEqual(calls, [
    ["write", 0x11, 0, 1, 1],
    ["write", 0x11, 1, 2, 3],
    ["write", 0x22, 1, 1, 1],
    ["read", 0x11, 1, 2],
    ["read", 0x22, 1, 1],
  ]);
});

test("a handler without read() and write() can't be reached but through what it has", () => {
  const m = mockHost(false);
  m.host.regionHandlers = { [SPACE_EC]: { transfer() {} } };
  const aml = new Interpreter(m.host);
  aml.load(
    table("DSDT", 2, [
      ...opRegion("ECOR", EMBEDDED_CONTROL, int(0), int(0x10)),
      ...field("ECOR", BYTE_ACC, [["ECF0", 8]]),
      ...method("MAIN", 0, ret(path("ECF0"))),
    ]),
  );
  initialize(aml);
  assert.equal(evaluate(aml, "\\MAIN"), null);
  assert.match(m.log.at(-1), /no handler for EmbeddedControl/);
});
