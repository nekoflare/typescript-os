// The interpreter on the host, against a DSDT assembled here and a host
// that records what's done to the hardware.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUFFER,
  INTEGER,
  Interpreter,
  METHOD,
  Method,
  PACKAGE,
  REGION,
  decodeResources,
  describe,
  errorMethods,
  deviceStatus,
  evaluate,
  hardwareId,
  initialize,
  integer,
  sleepType,
  u64ToNumber,
} from "../dist/index.js";
import {
  BYTE_ACC,
  DWORD_ACC,
  SYSTEM_IO,
  SYSTEM_MEMORY,
  ascii,
  device,
  field,
  method,
  mockHost,
  name,
  opRegion,
  int,
  loadedWith,
  path,
  pkg,
  ret,
  scope,
  store,
  str,
  table,
} from "./aml.js";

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
  ...scope("\\_SB", [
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
  ]),
]);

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

test("a hardware ID ends at a NUL, as a shorter one stored into it leaves one", () => {
  // A Huawei's Store ("SIL6150", _HID), where _HID was "GDIX51C0".
  const aml = new Interpreter(mockHost(false).host);
  aml.load(
    table("DSDT", 2, [
      ...name("_HID", str("GDIX51C0")),
      ...method("SET_", 0, store(str("SIL6150"), path("_HID"))),
    ]),
  );
  evaluate(aml, "\\SET");
  const hid = evaluate(aml, "\\_HID");
  assert.equal(hid.s, "SIL6150\0");
  assert.equal(hardwareId(hid), "SIL6150");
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

test("a Method keeps its argument count, Serialized and sync level, and refuses what AML can't have", () => {
  for (const [args, serialized, sync] of [
    [0, false, 0],
    [7, true, 15],
    [3, true, 0],
    [5, false, 9],
  ]) {
    const m = new Method(args, serialized, sync);
    assert.equal(m.type, METHOD);
    assert.deepEqual(
      [m.argCount, m.serialized, m.syncLevel],
      [args, serialized, sync],
    );
  }
  assert.throws(() => new Method(8, false, 0), RangeError);
  assert.throws(() => new Method(-1, false, 0), RangeError);
  assert.throws(() => new Method(0, false, 16), RangeError);
});

test("busyMs: kept only while timing is set, Sleep left out", () => {
  // Sleep (10), Return (One).
  const body = method("MAIN", 0, [0x5b, 0x22, 0x0a, 10, 0xa4, 0x01]);
  const run = (timing) => {
    let clock = 0;
    let reads = 0;
    const { host } = mockHost(false);
    host.now = () => {
      reads++;
      return ++clock;
    };
    host.sleep = (ms) => {
      clock += ms;
    };
    const aml = new Interpreter(host);
    aml.timing = timing;
    aml.load(table("DSDT", 2, body));
    assert.equal(u64ToNumber(evaluate(aml, "\\MAIN").v), 1);
    return { busy: aml.busyMs, reads };
  };
  // Without it, the clock isn't read at all.
  assert.deepEqual(run(false), { busy: 0, reads: 0 });
  // The load 1 ms (1 to 2), the call 11 (3 to 14) less the Sleep's 10.
  assert.deepEqual(run(true), { busy: 2, reads: 4 });
});

test("jit: a method called often is compiled, and does what the interpreter does", () => {
  const run = (jit) => {
    const { aml } = loaded();
    aml.jit = jit;
    let sum = 0;
    // Past JIT_AT (1000) calls.
    for (let i = 0; i < 1100; i++) {
      sum += u64ToNumber(evaluate(aml, "\\FOO", [integer(i)]).v);
    }
    const foo = aml.find("\\FOO").obj;
    return { sum, ops: aml.ops, compiled: typeof foo.compiled === "function" };
  };
  const interpreted = run(false);
  const compiled = run(true);
  assert.equal(interpreted.compiled, false);
  assert.equal(compiled.compiled, true);
  assert.equal(compiled.sum, interpreted.sum);
  assert.equal(compiled.sum, (1100 * 1101) / 2);
  assert.equal(compiled.ops, interpreted.ops);
});

test("jit: a compiled method finds a name made nearer than the one it found", () => {
  const m = mockHost(false);
  const aml = new Interpreter(m.host);
  aml.jit = true;
  aml.load(
    table("DSDT", 2, [
      ...name("VAL_", int(1)),
      ...device("DEV_", [...method("GET_", 0, ret(path("VAL_")))]),
    ]),
  );
  const get = () => u64ToNumber(evaluate(aml, "\\DEV_.GET_").v);
  for (let i = 0; i < 1100; i++) assert.equal(get(), 1);
  assert.equal(typeof aml.find("\\DEV_.GET_").obj.compiled, "function");
  aml.load(table("SSDT", 2, [...scope("\\DEV_", [...name("VAL_", int(2))])]));
  assert.equal(get(), 2);
});

test("\\_GL: Acquire's timeout goes to the host, which can say it timed out", () => {
  const acquire = (timeout) => [
    0x5b,
    0x23,
    ...path("\\_GL_"),
    timeout & 0xff,
    timeout >> 8,
  ];
  const release = [0x5b, 0x27, ...path("\\_GL_")];
  const { aml, host } = loadedWith([
    // Method (TRY5) { Return (Acquire (\_GL, 5)) }, and with 0xFFFF; Method (FREE) { Release (\_GL) }
    ...method("TRY5", 0, ret(acquire(5))),
    ...method("EVER", 0, ret(acquire(0xffff))),
    ...method("FREE", 0, release),
    // Method (TWO_) { Acquire (\_GL, 0xFFFF); Acquire (\_GL, 5); Release (\_GL); Return (Zero) }
    ...method("TWO_", 0, [
      ...acquire(0xffff),
      ...acquire(5),
      ...release,
      ...ret(int(0)),
    ]),
    ...opRegion("MEM_", SYSTEM_MEMORY, int(0x1000), int(4)),
    // Field (MEM, ByteAcc, Lock, Preserve) { LKD, 8 }
    ...field("MEM_", BYTE_ACC | 0x10, [["LKD_", 8]]),
  ]);
  const asked = [];
  let give = false;
  host.acquireGlobalLock = (ms) => {
    asked.push(ms);
    return give;
  };
  let released = 0;
  host.releaseGlobalLock = () => released++;
  const v = (p) => u64ToNumber(evaluate(aml, p));
  // Not given: timed out (Ones), and not held.
  assert.equal(v("\\TRY5"), 2 ** 64 - 1);
  assert.deepEqual(asked, [5]);
  evaluate(aml, "\\FREE");
  assert.equal(released, 0);
  // A field that says Lock: it fails.
  assert.equal(evaluate(aml, "\\LKD_"), null);
  assert.deepEqual(asked, [5, Infinity]);
  // Given (true, or nothing, as hosts that can't time out return): held
  // till it's let go of, or the evaluation ends.
  give = undefined;
  assert.equal(v("\\EVER"), 0);
  assert.deepEqual(asked, [5, Infinity, Infinity]);
  assert.equal(released, 1);
  // Held twice, let go of once: the host's asked and told once.
  assert.equal(v("\\TWO"), 0);
  assert.deepEqual(asked, [5, Infinity, Infinity, Infinity]);
  assert.equal(released, 2);
  // Not held: Release does nothing.
  evaluate(aml, "\\FREE");
  assert.equal(released, 2);
  assert.equal(v("\\LKD_"), 0);
  assert.equal(released, 3);
});

test("a failed evaluation's log says which methods the error left", () => {
  // AAA calls BBB, which calls CCC, whose DerefOf (Zero) fails.
  const { aml, log } = loadedWith([
    ...method("CCC_", 0, [0xa4, 0x83, 0x00]),
    ...method("BBB_", 0, [0xa4, ...ascii("CCC_")]),
    ...method("AAA_", 0, [0xa4, ...ascii("BBB_")]),
  ]);
  assert.equal(evaluate(aml, "\\AAA"), null);
  assert.match(
    log.at(-1),
    /^\\AAA_ failed: .* \(in \\CCC_, called from \\BBB_\)$/,
  );
  // Failing in the method evaluated: no trail.
  assert.equal(evaluate(aml, "\\CCC"), null);
  assert.doesNotMatch(log.at(-1), /\(in /);
  // And the trail itself, for hosts.
  try {
    aml.call(aml.find("\\AAA"), []);
    assert.fail("it should throw");
  } catch (e) {
    assert.deepEqual(
      errorMethods(e).map((n) => n.path()),
      ["\\CCC_", "\\BBB_", "\\AAA_"],
    );
  }
  assert.deepEqual(errorMethods(new Error("not AML's")), []);
  assert.deepEqual(errorMethods("a string"), []);
});

test("Wait on an event nobody signals times out after its timeout", () => {
  const { aml, host, log } = loadedWith([
    // Event (EVT0)
    0x5b,
    0x02,
    ...ascii("EVT0"),
    // Method (WAIT, 1) { Return (Wait (EVT0, Arg0)) }
    ...method("WAIT", 1, [0xa4, 0x5b, 0x25, ...ascii("EVT0"), 0x68]),
    // Method (SIGN) { Signal (EVT0) }
    ...method("SIGN", 0, [0x5b, 0x24, ...ascii("EVT0")]),
  ]);
  const slept = [];
  host.sleep = (ms) => slept.push(ms);
  const wait = (ms) => u64ToNumber(evaluate(aml, "\\WAIT", [integer(ms)]).v);
  // Timed out (nonzero), once its 50 ms have passed.
  assert.notEqual(wait(50), 0);
  assert.deepEqual(slept, [50]);
  // Signalled: at once.
  evaluate(aml, "\\SIGN");
  assert.equal(wait(50), 0);
  assert.deepEqual(slept, [50]);
  // For ever would never end: it times out at once, and says so.
  assert.notEqual(wait(0xffff), 0);
  assert.deepEqual(slept, [50]);
  assert.match(log.at(-1), /Wait for ever/);
});

test("mutexes are held in SyncLevel order, and let go of when the evaluation ends", () => {
  const mutex = (n, level) => [0x5b, 0x01, ...ascii(n), level];
  const acquire = (n) => [0x5b, 0x23, ...n, 0xff, 0xff];
  const release = (n) => [0x5b, 0x27, ...n];
  const M1 = ascii("MTX1");
  const M5 = ascii("MTX5");
  const GL = [0x5c, ...ascii("_GL_")];
  const { aml, host, log } = loadedWith([
    ...mutex("MTX1", 1),
    ...mutex("MTX5", 5),
    // Method (ORD0) { Acquire (MTX5); Local0 = Acquire (MTX1); Release (MTX5); Return (Local0) }
    ...method("ORD0", 0, [
      ...acquire(M5),
      0x70,
      ...acquire(M1),
      0x60,
      ...release(M5),
      0xa4,
      0x60,
    ]),
    // Method (REL0) { Acquire (MTX1); Acquire (MTX5); Release (MTX1); Release (MTX5); Release (MTX1) }
    ...method("REL0", 0, [
      ...acquire(M1),
      ...acquire(M5),
      ...release(M1),
      ...release(M5),
      ...release(M1),
    ]),
    // Method (GLE0) { Acquire (\_GL); Return (DerefOf (Zero)) }
    ...method("GLE0", 0, [...acquire(GL), 0xa4, 0x83, 0x00]),
    // Method (SER1, 0, Serialized, 1) {}
    ...method("SER1", 0x18, []),
    // Method (CAL5) { Acquire (MTX5); SER1 () }
    ...method("CAL5", 0, [...acquire(M5), ...ascii("SER1")]),
  ]);
  let locked = 0;
  host.acquireGlobalLock = () => (locked++, true);
  host.releaseGlobalLock = () => locked--;
  // Below what's held: refused, as a timeout.
  assert.notEqual(u64ToNumber(evaluate(aml, "\\ORD0").v), 0);
  assert.match(log.join("\n"), /SyncLevel 1 refused: 5 is held/);
  // Out of order: ignored; in order, let go of.
  log.length = 0;
  assert.notEqual(evaluate(aml, "\\REL0"), null);
  assert.deepEqual(log, [
    "Release of a mutex of SyncLevel 1 ignored: the last held is 5",
  ]);
  // Left held by an error: let go of at the end, the firmware's lock too.
  assert.equal(evaluate(aml, "\\GLE0"), null);
  assert.equal(locked, 0);
  assert.match(log.join("\n"), /1 mutex\(es\) left held, released/);
  // A serialized method below what's held is an error.
  log.length = 0;
  assert.equal(evaluate(aml, "\\CAL5"), null);
  assert.match(
    log.join("\n"),
    /\\SER1: SyncLevel 1 is below the 5 of what's held/,
  );
  // And MTX5 isn't held after it: REL0 gets MTX1, as before.
  log.length = 0;
  assert.notEqual(evaluate(aml, "\\REL0"), null);
  assert.deepEqual(log, [
    "Release of a mutex of SyncLevel 1 ignored: the last held is 5",
  ]);
});

test("Sleep is two seconds at most, and Stall 255 us, as uACPI clamps them", () => {
  // Method (SLP, 1) { Sleep (Arg0) }, Method (STL, 1) { Stall (Arg0) }
  const { aml, host } = loadedWith([
    ...method("SLP_", 1, [0x5b, 0x22, 0x68]),
    ...method("STL_", 1, [0x5b, 0x21, 0x68]),
  ]);
  const done = [];
  host.sleep = (ms) => done.push(["sleep", ms]);
  host.stall = (us) => done.push(["stall", us]);
  for (const n of [10, 2000, 2001, 0xffffffff]) {
    evaluate(aml, "\\SLP", [integer(n)]);
  }
  for (const n of [10, 255, 256, 100000]) {
    evaluate(aml, "\\STL", [integer(n)]);
  }
  assert.deepEqual(done, [
    ["sleep", 10],
    ["sleep", 2000],
    ["sleep", 2000],
    ["sleep", 2000],
    ["stall", 10],
    ["stall", 255],
    ["stall", 255],
    ["stall", 255],
  ]);
});
