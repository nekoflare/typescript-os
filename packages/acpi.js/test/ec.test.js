// The embedded controller: its protocol over two ports, against one
// scripted here, and installRegionHandler's _REG.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EmbeddedController,
  SPACE_EC,
  evaluate,
  initialize,
  installRegionHandler,
  u64ToNumber,
} from "../dist/index.js";
import {
  BYTE_ACC,
  arg,
  buf,
  device,
  field,
  iff,
  int,
  loadedWith,
  method,
  name,
  op,
  opRegion,
  path,
  pkgLength,
  store,
  str,
  table as tableOf,
} from "./aml.js";

const LEQUAL = 0x93;

/** An EC on ports 0x62 (data) and 0x66 (command, status), with 256 bytes and a queue of query events. */
function scriptedEc() {
  const ram = new Uint8Array(256);
  const events = [];
  const log = [];
  let cmd = null;
  let addr = null;
  let out = null;
  const readIo = (port) => {
    if (port === 0x66)
      return (out !== null ? 1 : 0) | (events.length ? 0x20 : 0);
    if (port === 0x62) {
      const v = out ?? 0;
      out = null;
      return v;
    }
    return 0xff;
  };
  const writeIo = (port, _w, v) => {
    if (port === 0x66) {
      cmd = v;
      addr = null;
      if (v === 0x84) out = events.shift() ?? 0;
      log.push(["cmd", v]);
    } else if (port === 0x62) {
      if (addr === null) {
        addr = v;
        if (cmd === 0x80) out = ram[addr];
      } else if (cmd === 0x81) {
        ram[addr] = v;
        log.push(["wrote", addr, v]);
        cmd = null;
      }
    }
  };
  return { ram, events, log, readIo, writeIo };
}

// Name (QHIT, 0)
// Device (EC0) {
//   Name (_HID, "PNP0C09")
//   Name (_CRS, ResourceTemplate () { IO (Decode16, 0x62, 0x62, 0, 1)
//                                     IO (Decode16, 0x66, 0x66, 0, 1) })
//   Name (_GPE, 0x17)
//   Name (ECOK, 0)
//   Method (_REG, 2) { If (Arg0 == 3) { ECOK = Arg1 } }
//   OperationRegion (ECOR, EmbeddedControl, 0, 0xFF)
//   Field (ECOR, ByteAcc, NoLock, Preserve) { Offset (0x10), BTST, 8, WRD, 16 }
//   Method (_Q0A) { QHIT = BTST }
// }
function table() {
  const io = (port) => [0x47, 0x01, ...[port, 0], ...[port, 0], 0, 1];
  return loadedWith([
    ...name("QHIT", int(0)),
    ...device("EC0_", [
      ...name("_HID", str("PNP0C09")),
      ...name("_CRS", buf([...io(0x62), ...io(0x66), 0x79, 0])),
      ...name("_GPE", int(0x17)),
      ...name("ECOK", int(0)),
      ...method(
        "_REG",
        2,
        iff(op(LEQUAL, arg(0), int(3)), store(arg(1), path("ECOK"))),
      ),
      ...opRegion("ECOR", SPACE_EC, int(0), int(0xff)),
      ...field("ECOR", BYTE_ACC, [
        [0x00, ...pkgLength(0x80)],
        ["BTST", 8],
        ["WRD_", 16],
      ]),
      ...method("_Q0A", 0, store(path("BTST"), path("\\QHIT"))),
    ]),
  ]);
}

test("the EC's space, by its protocol; _REG once it's installed", () => {
  const { aml, host } = table();
  const ec = scriptedEc();
  host.readIo = ec.readIo;
  host.writeIo = ec.writeIo;
  initialize(aml);
  const dev = aml.find("\\EC0_");
  const v = (p) => u64ToNumber(evaluate(aml, p));
  // No handler yet: _REG wasn't run.
  assert.equal(v("\\EC0_.ECOK"), 0);
  const e = EmbeddedController.fromDevice(aml, dev);
  assert.equal(e.dataPort, 0x62);
  assert.equal(e.commandPort, 0x66);
  assert.deepEqual(e.gpe(), { gpe: 0x17, block: null });
  installRegionHandler(aml, SPACE_EC, e);
  assert.equal(v("\\EC0_.ECOK"), 1);

  ec.ram[0x10] = 0x5a;
  assert.equal(v("\\EC0_.BTST"), 0x5a);
  // A 16-bit value: two bytes, low first.
  ec.log.length = 0;
  e.write(null, 0x11, 16, 0x1234);
  assert.deepEqual([ec.ram[0x11], ec.ram[0x12]], [0x34, 0x12]);
  assert.equal(v("\\EC0_.WRD_"), 0x1234);
  assert.deepEqual(
    ec.log.filter((x) => x[0] === "wrote"),
    [
      ["wrote", 0x11, 0x34],
      ["wrote", 0x12, 0x12],
    ],
  );

  // Query events: _Q0A runs; 0x0B has no method; then nothing's pending.
  ec.events.push(0x0a, 0x0b);
  assert.equal(e.eventPending(), true);
  assert.deepEqual(e.handleEvents(), [0x0a, 0x0b]);
  assert.equal(v("\\QHIT"), 0x5a);
  assert.equal(e.eventPending(), false);
});

test("an EC that doesn't answer times out, and the AML fails", () => {
  const { aml, host } = table();
  let t = 0;
  host.now = () => (t += 100);
  host.readIo = (port) => (port === 0x66 ? 2 : 0); // IBF never clears
  host.writeIo = () => {};
  initialize(aml);
  const e = EmbeddedController.fromDevice(aml, aml.find("\\EC0_"));
  installRegionHandler(aml, SPACE_EC, e);
  assert.throws(() => e.readByte(0), /timed out/);
  assert.equal(evaluate(aml, "\\EC0_.BTST"), null);
});

test("an ECDT's EC: its device by its path, or none", () => {
  const { aml } = table();
  const ecdt = (path) => ({
    control: {
      space: 1,
      address: 0x66,
      bitWidth: 8,
      bitOffset: 0,
      accessSize: 1,
    },
    data: { space: 1, address: 0x62, bitWidth: 8, bitOffset: 0, accessSize: 1 },
    uid: 0,
    gpe: 0x17,
    path,
  });
  const e = EmbeddedController.fromEcdt(aml, ecdt("\\EC0_"));
  assert.equal(e.device, aml.find("\\EC0_"));
  assert.deepEqual([e.commandPort, e.dataPort], [0x66, 0x62]);
  // An empty path, one that isn't there, and one that isn't a device: none.
  for (const p of ["", "\\NONE", "\\QHIT"]) {
    assert.equal(EmbeddedController.fromEcdt(aml, ecdt(p)).device, null, p);
  }
});

test("an EC with _GLK takes the global lock through \\_GL, which AML may hold", () => {
  const { aml, host } = table();
  const ec = scriptedEc();
  host.readIo = ec.readIo;
  host.writeIo = ec.writeIo;
  // Firmware's lock: asking again while we own it would never be given.
  let owned = false;
  const asked = [];
  host.acquireGlobalLock = () => {
    asked.push("acquire");
    if (owned) return false;
    return (owned = true);
  };
  host.releaseGlobalLock = () => {
    asked.push("release");
    owned = false;
  };
  initialize(aml);
  const e = EmbeddedController.fromDevice(aml, aml.find("\\EC0_"));
  e.useGlobalLock = true;
  installRegionHandler(aml, SPACE_EC, e);
  ec.ram[0x10] = 0x77;
  // A transaction alone: the lock around it.
  asked.length = 0;
  assert.equal(e.readByte(0x10), 0x77);
  assert.deepEqual(asked, ["acquire", "release"]);
  // Method (GLRD) { Acquire (\_GL, 0xFFFF); Local0 = BTST; Release (\_GL); Return (Local0) }
  aml.load(
    tableOf("SSDT", 2, [
      ...method("GLRD", 0, [
        0x5b,
        0x23,
        ...path("\\_GL_"),
        0xff,
        0xff,
        ...store(path("\\EC0_.BTST"), [0x60]),
        0x5b,
        0x27,
        ...path("\\_GL_"),
        0xa4,
        0x60,
      ]),
    ]),
  );
  asked.length = 0;
  assert.equal(u64ToNumber(evaluate(aml, "\\GLRD")), 0x77);
  assert.deepEqual(asked, ["acquire", "release"]);
});

test("an EC whose _CRS is malformed isn't one (null), and that's logged", () => {
  const { aml, log } = loadedWith([
    ...device("EC1_", [
      ...name("_HID", str("PNP0C09")),
      // An I/O descriptor cut after three of its seven bytes.
      ...name("_CRS", buf([0x47, 0x01, 0x62])),
    ]),
  ]);
  assert.equal(EmbeddedController.fromDevice(aml, aml.find("\\EC1_")), null);
  assert.match(log.at(-1), /^\\EC1_\._CRS: resource template: /);
});
